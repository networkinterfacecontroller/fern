import { z } from "zod";
import { AiConfigSchema } from "./schemas/AiConfigSchema.js";
import { ApiDefinitionSchema } from "./schemas/ApiDefinitionSchema.js";
import { ApisSchema } from "./schemas/ApisSchema.js";
import { CliSchema } from "./schemas/CliSchema.js";
import { DocsSchema } from "./schemas/docs/DocsSchema.js";
import { FernYmlSchema } from "./schemas/FernYmlSchema.js";
import { SdksSchema } from "./schemas/SdksSchema.js";
import { SdkTargetSchema } from "./schemas/SdkTargetSchema.js";

/**
 * Payload accepted by `fern sdk add --input`. Names the target and supplies
 * its configuration separately so the caller doesn't need to know that
 * targets are stored as a keyed record in fern.yml.
 */
export const SdkAddInputSchema = z.object({
    name: z.string(),
    target: SdkTargetSchema
});

export type SdkAddInputSchema = z.infer<typeof SdkAddInputSchema>;

/**
 * Name of a named JSON Schema exported by this package.
 *
 * Each name corresponds to a top-level or frequently referenced section of
 * `fern.yml`. Agents can introspect these via `fern schema <name>`.
 */
export type JsonSchemaName =
    | "fern-yml"
    | "api"
    | "apis"
    | "sdks"
    | "sdk-target"
    | "sdk-add-input"
    | "docs"
    | "ai"
    | "cli";

type SchemaEntry = {
    name: JsonSchemaName;
    description: string;
    // biome-ignore lint/suspicious/noExplicitAny: zod schemas have heterogeneous shapes; we only convert them to JSON Schema.
    schema: z.ZodType<any>;
};

const SCHEMA_ENTRIES: readonly SchemaEntry[] = [
    {
        name: "fern-yml",
        description: "The full fern.yml configuration schema.",
        schema: FernYmlSchema
    },
    {
        name: "api",
        description: "A single API definition (the `api:` block in fern.yml).",
        schema: ApiDefinitionSchema
    },
    {
        name: "apis",
        description: "A map of named API definitions (the `apis:` block in fern.yml).",
        schema: ApisSchema
    },
    {
        name: "sdks",
        description: "The `sdks:` block in fern.yml, including defaultGroup, targets, and readme.",
        schema: SdksSchema
    },
    {
        name: "sdk-target",
        description: "A single SDK target (a value inside `sdks.targets`).",
        schema: SdkTargetSchema
    },
    {
        name: "sdk-add-input",
        description: "Payload accepted by `fern sdk add --input`: a target name plus its SdkTargetSchema config.",
        schema: SdkAddInputSchema
    },
    {
        name: "docs",
        description: "The `docs:` block in fern.yml (documentation configuration).",
        schema: DocsSchema
    },
    {
        name: "ai",
        description: "The `ai:` block in fern.yml (AI-powered example generation config).",
        schema: AiConfigSchema
    },
    {
        name: "cli",
        description: "The `cli:` block in fern.yml (CLI version pinning).",
        schema: CliSchema
    }
] as const;

/**
 * A short, machine-readable description of every schema available via
 * `getJsonSchemaByName`. Intended for `fern schema list`.
 */
export const JSON_SCHEMA_ENTRIES: readonly { name: JsonSchemaName; description: string }[] = SCHEMA_ENTRIES.map(
    ({ name, description }) => ({ name, description })
);

/**
 * Convert a named Fern config schema to a JSON Schema object.
 *
 * Returns `undefined` if `name` is not a recognized schema.
 */
export function getJsonSchemaByName(name: string): Record<string, unknown> | undefined {
    const entry = SCHEMA_ENTRIES.find((e) => e.name === name);
    if (entry == null) {
        return undefined;
    }
    return z.toJSONSchema(entry.schema) as Record<string, unknown>;
}

/**
 * Returns the list of all recognized schema names.
 */
export function getJsonSchemaNames(): readonly JsonSchemaName[] {
    return SCHEMA_ENTRIES.map((e) => e.name);
}
