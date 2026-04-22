import { Audiences, generatorsYml, SNIPPET_TEMPLATES_JSON_FILENAME } from "@fern-api/configuration";
import { ContainerRunner } from "@fern-api/core-utils";
import { AbsoluteFilePath, streamObjectToFile } from "@fern-api/fs-utils";
import { ApiDefinitionSource, IntermediateRepresentation, SourceConfig } from "@fern-api/ir-sdk";
import { TaskContext } from "@fern-api/task-context";
import { FernWorkspace, IdentifiableSource } from "@fern-api/workspace-loader";
import { FernGeneratorExec } from "@fern-fern/generator-exec-sdk";
import { GeneratorConfig } from "@fern-fern/generator-exec-sdk/serialization";
import { mkdir, writeFile } from "fs/promises";
import * as path from "path";
import { join } from "path";
import tmp, { DirectoryResult } from "tmp-promise";
import { AutoVersioningCache } from "./AutoVersioningCache.js";
import { ContainerExecutionEnvironment } from "./ContainerExecutionEnvironment.js";
import {
    CODEGEN_OUTPUT_DIRECTORY_NAME,
    CONTAINER_CODEGEN_OUTPUT_DIRECTORY,
    CONTAINER_GENERATOR_CONFIG_PATH,
    CONTAINER_PATH_TO_IR,
    CONTAINER_PATH_TO_SNIPPET,
    CONTAINER_PATH_TO_SNIPPET_TEMPLATES,
    CONTAINER_SOURCES_DIRECTORY,
    GENERATOR_CONFIG_FILENAME,
    IR_FILENAME
} from "./constants.js";
import { ExecutionEnvironment } from "./ExecutionEnvironment.js";
import { getGeneratorConfig, getLicensePathFromConfig } from "./getGeneratorConfig.js";
import { getIntermediateRepresentation } from "./getIntermediateRepresentation.js";
import { LocalTaskHandler } from "./LocalTaskHandler.js";
import { extractLanguageFromGeneratorName, mapMagicVersionForLanguage } from "./VersionUtils.js";

export interface GeneratorRunResponse {
    ir: IntermediateRepresentation;
    generatorConfig: FernGeneratorExec.GeneratorConfig;
    absolutePathToIr: AbsoluteFilePath;
    absolutePathToConfigJson: AbsoluteFilePath;
}

function extractLicenseFilePath(
    generatorInvocation: generatorsYml.GeneratorInvocation,
    absolutePathToFernConfig?: AbsoluteFilePath
): AbsoluteFilePath | undefined {
    const licenseConfig = getLicensePathFromConfig(generatorInvocation);

    if (licenseConfig?.type === "custom") {
        const licensePath = licenseConfig.value;
        const baseDir = absolutePathToFernConfig ? path.dirname(absolutePathToFernConfig) : process.cwd();
        const absoluteLicensePath = path.isAbsolute(licensePath) ? licensePath : path.resolve(baseDir, licensePath);
        return AbsoluteFilePath.of(absoluteLicensePath);
    }

    return undefined;
}

export async function writeFilesToDiskAndRunGenerator({
    organization,
    absolutePathToFernConfig,
    workspace,
    generatorInvocation,
    absolutePathToLocalOutput,
    absolutePathToLocalSnippetJSON,
    absolutePathToLocalSnippetTemplateJSON,
    audiences,
    version,
    workspaceTempDir,
    keepDocker,
    context,
    irVersionOverride,
    outputVersionOverride,
    writeUnitTests,
    generateOauthClients,
    generatePaginatedClients,
    includeOptionalRequestPropertyExamples,
    inspect,
    executionEnvironment,
    runner,
    whiteLabel,
    publishToRegistry,
    ir,
    ai,
    autoVersioningCache,
    absolutePathToSpecRepo,
    skipFernignore,
    disableTelemetry
}: {
    organization: string;
    absolutePathToFernConfig: AbsoluteFilePath | undefined;
    workspace: FernWorkspace;
    generatorInvocation: generatorsYml.GeneratorInvocation;
    version: string | undefined;
    absolutePathToLocalOutput: AbsoluteFilePath;
    absolutePathToLocalSnippetJSON: AbsoluteFilePath | undefined;
    absolutePathToLocalSnippetTemplateJSON: AbsoluteFilePath | undefined;
    audiences: Audiences;
    workspaceTempDir: tmp.DirectoryResult;
    keepDocker: boolean;
    context: TaskContext;
    irVersionOverride: string | undefined;
    outputVersionOverride: string | undefined;
    writeUnitTests: boolean;
    generateOauthClients: boolean;
    generatePaginatedClients: boolean;
    includeOptionalRequestPropertyExamples: boolean;
    inspect: boolean;
    executionEnvironment?: ExecutionEnvironment;
    runner: ContainerRunner | undefined;
    whiteLabel?: boolean;
    publishToRegistry?: boolean;
    ir: IntermediateRepresentation;
    ai: generatorsYml.AiServicesSchema | undefined;
    autoVersioningCache?: AutoVersioningCache;
    absolutePathToSpecRepo: AbsoluteFilePath | undefined;
    skipFernignore?: boolean;
    disableTelemetry?: boolean;
}): Promise<{
    ir: IntermediateRepresentation;
    generatorConfig: FernGeneratorExec.GeneratorConfig;
    shouldCommit: boolean;
    autoVersioningCommitMessage?: string;
    autoVersioningChangelogEntry?: string;
    autoVersioningPrDescription?: string;
    autoVersioningVersionBumpReason?: string;
    autoVersioningVersionBump?: string;
    autoVersioningNewVersion?: string;
    autoVersioningPreviousVersion?: string;
}> {
    const t0 = Date.now();

    // Strip examples from IR before migration — v1 doesn't use them and they account
    // for ~97% of IR size (52MB of 57MB for Square API). Stripping before migration
    // means jsonOrThrow processes 5MB instead of 57MB, saving ~1.1s.
    const strippedIr = stripExamplesFromIr(ir);
    context.logger.info(`[perf] stripExamples: ${Date.now() - t0}ms`);

    // Strip ir.dynamic (4.78MB, 53% of the 9MB stripped IR) — v1 never reads it.
    // v2 needs dynamic for snippet generation and reads it from FULL_IR_PATH instead.
    const v1Ir = stripFieldFromIr(strippedIr, "dynamic");

    const t1 = Date.now();
    const { migrated } = await getIntermediateRepresentation({
        workspace,
        audiences,
        generatorInvocation,
        context,
        irVersionOverride,
        packageName: generatorsYml.getPackageName({ generatorInvocation }),
        version: version ?? outputVersionOverride,
        sourceConfig: getSourceConfig(workspace, executionEnvironment?.usesContainerPaths ?? true),
        includeOptionalRequestPropertyExamples,
        ir: v1Ir as IntermediateRepresentation
    });
    context.logger.info(`[perf] getIntermediateRepresentation: ${Date.now() - t1}ms`);

    // Write migrated IR for v1 (no examples — v1 doesn't use them)
    const t2 = Date.now();
    const absolutePathToIr = await writeIrToFile({
        workspaceTempDir,
        filename: IR_FILENAME,
        context,
        ir: migrated
    });
    context.logger.info(`[perf] writeV1IR: ${Date.now() - t2}ms`);

    // Reserve path for full IR (v2 will poll for this file)
    const fullIrFilename = "ir-full.json";
    const absolutePathToFullIr = AbsoluteFilePath.of(join(workspaceTempDir.path, fullIrFilename));

    const configJsonFile = join(workspaceTempDir.path, GENERATOR_CONFIG_FILENAME);
    const absolutePathToWriteConfigJson = AbsoluteFilePath.of(configJsonFile);
    await writeFile(configJsonFile, "");
    context.logger.debug("Will write config.json to: " + absolutePathToWriteConfigJson);

    const tmpOutputDirectory = join(workspaceTempDir.path, CODEGEN_OUTPUT_DIRECTORY_NAME);
    const absolutePathToTmpOutputDirectory = AbsoluteFilePath.of(tmpOutputDirectory);
    await mkdir(tmpOutputDirectory, { recursive: true });
    context.logger.debug("Will write output to: " + absolutePathToTmpOutputDirectory);

    let absolutePathToTmpSnippetJSON = undefined;
    if (absolutePathToLocalSnippetJSON != null) {
        const snippetJsonFile = join(workspaceTempDir.path, "snippet.json");
        absolutePathToTmpSnippetJSON = AbsoluteFilePath.of(snippetJsonFile);
        await writeFile(snippetJsonFile, "");
        context.logger.debug("Will write snippet.json to: " + absolutePathToTmpSnippetJSON);
    }

    let absolutePathToTmpSnippetTemplatesJSON = undefined;
    if (absolutePathToLocalSnippetTemplateJSON != null) {
        const snippetTemplatesJsonFile = join(workspaceTempDir.path, SNIPPET_TEMPLATES_JSON_FILENAME);
        absolutePathToTmpSnippetTemplatesJSON = AbsoluteFilePath.of(snippetTemplatesJsonFile);
        await writeFile(snippetTemplatesJsonFile, "");
        context.logger.debug("Will write snippet-templates.json to: " + absolutePathToTmpSnippetTemplatesJSON);
    }

    const environment =
        executionEnvironment ??
        new ContainerExecutionEnvironment({
            containerImage: generatorInvocation.containerImage
                ? `${generatorInvocation.containerImage}:${generatorInvocation.version}`
                : `${generatorInvocation.name}:${generatorInvocation.version}`,
            keepContainer: keepDocker,
            disableTelemetry
        });

    const paths = environment.usesContainerPaths
        ? ({
              outputDirectory: AbsoluteFilePath.of(CONTAINER_CODEGEN_OUTPUT_DIRECTORY),
              irPath: AbsoluteFilePath.of(CONTAINER_PATH_TO_IR),
              configPath: AbsoluteFilePath.of(CONTAINER_GENERATOR_CONFIG_PATH),
              snippetPath: AbsoluteFilePath.of(CONTAINER_PATH_TO_SNIPPET),
              snippetTemplatePath: AbsoluteFilePath.of(CONTAINER_PATH_TO_SNIPPET_TEMPLATES)
          } as const)
        : ({
              outputDirectory: absolutePathToTmpOutputDirectory,
              configPath: absolutePathToWriteConfigJson,
              irPath: absolutePathToIr,
              snippetPath: absolutePathToTmpSnippetJSON,
              snippetTemplatePath: absolutePathToTmpSnippetTemplatesJSON
          } as const);

    // Map the magic version to language-specific format before passing to generator.
    // E.g., Go gets "v0.0.0-fern-placeholder", Python gets "0.0.0.dev0" (PEP 440 compatible).
    const generatorLanguage =
        generatorInvocation.language ?? extractLanguageFromGeneratorName(generatorInvocation.name);
    const mappedVersion = version != null ? mapMagicVersionForLanguage(version, generatorLanguage) : version;
    const mappedOutputVersionOverride =
        outputVersionOverride != null
            ? mapMagicVersionForLanguage(outputVersionOverride, generatorLanguage)
            : outputVersionOverride;

    const config = getGeneratorConfig({
        generatorInvocation,
        customConfig: generatorInvocation.config,
        workspaceName: workspace.definition.rootApiFile.contents.name,
        outputVersion: mappedOutputVersionOverride,
        organization,
        absolutePathToSnippet: absolutePathToTmpSnippetJSON,
        absolutePathToSnippetTemplates: absolutePathToTmpSnippetTemplatesJSON,
        absolutePathToFernConfig,
        writeUnitTests,
        generateOauthClients,
        generatePaginatedClients,
        whiteLabel,
        publishToRegistry,
        paths
    });

    await writeFile(
        absolutePathToWriteConfigJson,
        JSON.stringify(await GeneratorConfig.jsonOrThrow(config), undefined, 4)
    );

    // Extract LICENSE file path for Docker mounting
    const absolutePathToLicenseFile = extractLicenseFilePath(generatorInvocation, absolutePathToFernConfig);

    const sourceMounts = workspace
        .getSources()
        .filter((source): source is IdentifiableSource & { type: "protobuf" } => source.type === "protobuf")
        .map((source) => ({
            hostPath: source.absoluteFilePath,
            containerPath: `${CONTAINER_SOURCES_DIRECTORY}/${source.id}`
        }));

    const t4 = Date.now();

    // Write the full IR (with ir.dynamic) for v2 which reads via FULL_IR_PATH.
    // Docker: write strippedIr (camelCase, no examples, has dynamic) — ~9MB
    // Native: write original ir (camelCase, with examples + dynamic) — ~57MB
    const t3 = Date.now();
    if (environment.usesContainerPaths) {
        await writeFile(absolutePathToFullIr, JSON.stringify(strippedIr));
    } else {
        await writeFile(absolutePathToFullIr, JSON.stringify(ir));
    }
    context.logger.info(`[perf] writeFullIR: ${Date.now() - t3}ms`);

    await environment.execute({
        generatorName: generatorInvocation.name,
        irPath: absolutePathToIr,
        fullIrPath: absolutePathToFullIr,
        configPath: absolutePathToWriteConfigJson,
        outputPath: absolutePathToTmpOutputDirectory,
        snippetPath: absolutePathToTmpSnippetJSON,
        snippetTemplatePath: absolutePathToTmpSnippetTemplatesJSON,
        licenseFilePath: absolutePathToLicenseFile,
        sourceMounts,
        context,
        inspect,
        runner
    });
    context.logger.info(`[perf] execute: ${Date.now() - t4}ms`);
    context.logger.info(`[perf] total orchestration: ${Date.now() - t0}ms`);

    const taskHandler = new LocalTaskHandler({
        context,
        absolutePathToLocalOutput,
        absolutePathToTmpOutputDirectory,
        absolutePathToLocalSnippetJSON,
        absolutePathToLocalSnippetTemplateJSON,
        absolutePathToTmpSnippetJSON,
        absolutePathToTmpSnippetTemplatesJSON,
        version: mappedVersion,
        ai,
        isWhitelabel: ir.readmeConfig?.whiteLabel ?? false,
        autoVersioningCache,
        generatorLanguage,
        absolutePathToSpecRepo,
        skipFernignore
    });
    const generatedFilesResult = await taskHandler.copyGeneratedFiles();

    return {
        ir,
        generatorConfig: config,
        ...generatedFilesResult
    };
}

async function writeIrToFile({
    ir,
    workspaceTempDir,
    filename,
    context
}: {
    ir: unknown;
    workspaceTempDir: DirectoryResult;
    filename?: string;
    context: TaskContext;
}): Promise<AbsoluteFilePath> {
    context.logger.debug("Migrated IR");
    let absolutePathToIr: AbsoluteFilePath;
    if (filename) {
        absolutePathToIr = AbsoluteFilePath.of(join(workspaceTempDir.path, filename));
    } else {
        const irFile = await tmp.file({
            tmpdir: workspaceTempDir.path
        });
        absolutePathToIr = AbsoluteFilePath.of(irFile.path);
    }
    await streamObjectToFile(absolutePathToIr, ir, { pretty: false });
    context.logger.debug(`Wrote IR to ${absolutePathToIr}`);
    return absolutePathToIr;
}

function getSourceConfig(workspace: FernWorkspace, usesContainerPaths: boolean): SourceConfig {
    return {
        sources: workspace.getSources().map((source) => {
            if (source.type === "protobuf") {
                const protoRootUrl = usesContainerPaths
                    ? `file:///${getDockerDestinationForSource(source)}`
                    : `file:///${source.absoluteFilePath}`;
                return ApiDefinitionSource.proto({
                    id: source.id,
                    protoRootUrl
                });
            }
            return ApiDefinitionSource.openapi();
        })
    };
}

function getDockerDestinationForSource(source: IdentifiableSource): string {
    return `${CONTAINER_SOURCES_DIRECTORY}/${source.id}`;
}

/**
 * Strips autogeneratedExamples and userSpecifiedExamples from all endpoints in the IR.
 * Examples typically account for ~97% of the IR size (e.g., 52MB of 57MB for Square API)
 * but are not used by the v1 Java generator. The v2 generator reads examples from a
 * separate full IR file via the FULL_IR_PATH environment variable.
 */
function stripExamplesFromIr(ir: unknown): unknown {
    if (ir == null || typeof ir !== "object") {
        return ir;
    }
    const irObj = ir as Record<string, unknown>;
    const services = irObj.services;
    if (services == null || typeof services !== "object") {
        return ir;
    }
    const strippedServices: Record<string, unknown> = {};
    for (const [key, service] of Object.entries(services as Record<string, unknown>)) {
        if (service == null || typeof service !== "object") {
            strippedServices[key] = service;
            continue;
        }
        const svcObj = service as Record<string, unknown>;
        const endpoints = svcObj.endpoints;
        if (!Array.isArray(endpoints)) {
            strippedServices[key] = service;
            continue;
        }
        strippedServices[key] = {
            ...svcObj,
            endpoints: endpoints.map((ep: unknown) => {
                if (ep == null || typeof ep !== "object") {
                    return ep;
                }
                const epObj = ep as Record<string, unknown>;
                return {
                    ...epObj,
                    autogeneratedExamples: [],
                    userSpecifiedExamples: []
                };
            })
        };
    }
    return { ...irObj, services: strippedServices };
}

/**
 * Strips a top-level field from the IR object.
 * Used to remove ir.dynamic (4.78MB, 53% of IR) before v1 migration/parsing
 * since v1 never reads it.
 */
function stripFieldFromIr(ir: unknown, field: string): unknown {
    if (ir == null || typeof ir !== "object") {
        return ir;
    }
    const { [field]: _, ...rest } = ir as Record<string, unknown>;
    return rest;
}

