# Autoresearch: Java SDK Generator Performance

This is an experiment to have an LLM autonomously optimize the Fern Java SDK generator's performance.

## Setup

To set up a new experiment, work with the user to:

1. **Agree on a run tag**: propose a tag based on today's date (e.g. `apr21`). The branch `autoresearch/<tag>` must not already exist.
2. **Create the branch**: `git checkout -b autoresearch/<tag>` from current main (or use worktree).
3. **Read the in-scope files**: The Java generator is a tandem v1 (Java) + v2 (TypeScript) system. Read these for full context:
   - `autoresearch-java/program.md` — this file, your strategy document.
   - `autoresearch-java/results.tsv` — experiment history.
   - **Java v1 (primary optimization target)**:
     - `generators/java/sdk/src/main/java/com/fern/java/client/Cli.java` — main orchestrator (~500 lines). THE primary generation entry point.
     - `generators/java/generator-utils/src/main/java/com/fern/java/AbstractGeneratorCli.java` — base CLI with IR deserialization, file writing, and lifecycle management.
     - `generators/java/generator-utils/src/main/java/com/fern/java/output/` — file I/O (GeneratedFile, AbstractGeneratedJavaFile, RawGeneratedFile).
     - `generators/java/generator-utils/src/main/java/com/fern/java/utils/JavaFileWriter.java` — direct file writes (Files.createDirectories + Files.writeString per file).
     - `generators/java/generator-utils/src/main/java/com/fern/java/JavaV2Adapter.java` — v1→v2 bridge (spawns Node.js subprocess).
   - **Java v2 (secondary target)**:
     - `generators/java-v2/sdk/src/SdkGeneratorCli.ts` — v2 entry point (README, reference, snippets, wire tests).
   - **CLI orchestration (tertiary target)**:
     - `packages/cli/generation/local-generation/local-workspace-runner/src/runGenerator.ts` — writes IR, config, invokes Docker container.
     - `packages/cli/generation/local-generation/local-workspace-runner/src/GenerationRunner.ts` — generates IR, calls writeFilesToDiskAndRunGenerator.
     - `packages/cli/generation/ir-generator/src/generateIntermediateRepresentation.ts` — IR generation from workspace (includes example injection).
4. **Verify build works**: `cd generators/java && ./gradlew :sdk:distTar`
5. **Verify benchmark works**: `./autoresearch-java/benchmark.sh 1 --quick`
6. **Confirm and go**: Confirm setup looks good with the user.

Once you get confirmation, kick off the experimentation.

## Benchmark Harness

The benchmark runs the **same Docker-based flow as CI** (`pnpm seed:local run`). This ensures experiments that improve local benchmarks also improve CI benchmarks.

**The benchmark command**: `./autoresearch-java/benchmark.sh`

**Flow**:
1. **Build phase (one-time)**: Gradle distTar → TypeScript v2 CLI → Docker image → seed CLI
2. **Benchmark phase (N runs)**: `seed run --generator java-sdk --path benchmarks/fern/apis/square --skip-scripts --skip-build`
   - Docker mode (no `--local` flag) → `ContainerExecutionEnvironment` → `docker run`
   - Each run creates a fresh Docker container, matching CI behavior
   - `--skip-build` reuses pre-built Docker image
   - `--skip-scripts` matches CI generator-only benchmark mode
3. **Validation**: compare generated output SHA-256 manifest against baseline

**What is timed**:
- `e2e_ms`: Full wall-clock time including seed CLI overhead, IR generation, Docker container lifecycle, and generation
- `gen_ms`: Seed-reported generation time (Docker container execution only)

**Key difference from previous native harness**: The previous harness used `--local` which ran generators as native Node.js/Java processes. This Docker harness matches CI exactly, ensuring experiments translate to real production improvements.

## Experimentation

Each experiment optimizes the Java SDK generator and benchmarks against Square's OpenAPI spec.

**What you CAN modify:**
- `generators/java/` — Java v1 generator code, IR deserialization, file I/O, JavaPoet usage
- `generators/java-v2/` — TypeScript v2 generator code (README, reference, snippets, wire tests)
- `packages/cli/generation/` — CLI orchestration (IR generation, serialization, migration)
- `packages/seed/` — seed runner optimizations
- `autoresearch-java/benchmark.sh` — measurement accuracy improvements

**What you CANNOT modify:**
- `packages/ir-sdk/`, `benchmarks/`, `.github/`
- Install new Java dependencies or add Maven/Gradle dependencies

**The goal is simple: get the lowest median_e2e_ms.** The primary metric is the full `seed run` wall-clock time (Docker mode). The seed-reported "Generation Time" is tracked as a secondary metric for deeper insight.

**Current baseline**: TBD (to be established on first Docker-mode run)

**Correctness is a hard constraint.** If the generated output changes, it must still compile with `./gradlew compileJava`. Identical output to baseline is always safe.

**Simplicity criterion**: All else being equal, simpler is better.

## Architecture Understanding

### End-to-end Docker flow (what the benchmark measures)

```
seed CLI (Node.js)
  → Load workspace from benchmarks/fern/apis/square/
  → Parse OpenAPI spec → generate Fern IR
  → Inject autogenerated examples into IR
  → Populate ir.dynamic for v2 snippet generation
  → Migrate IR to generator's target version (v66)
  → Serialize IR to JSON file (~57MB for Square)
  → Write generator config JSON
  → docker run fernapi/fern-java-sdk:local /fern/config.json
    ├── Java v1: parse IR → generate SDK code → write files
    ├── Java v1 calls v2: node /bin/java-v2 <config>
    │   └── v2: parse IR → generate README, reference, snippets, wire tests
    └── Exit container
  → Copy output from Docker volume mount
  → Done
```

### Phase 1: CLI Orchestration (outside Docker)
- IR generation from OpenAPI workspace (~2s for Square)
  - `injectAutogeneratedExamples()` — ~1.1s, mutates IR in-place
  - `convertIrToDynamicSnippetsIr()` — populates `ir.dynamic` for v2
- IR migration to target version — applies `jsonOrThrow` which strips unrecognized keys
- IR serialization to JSON — `streamObjectToFile` or `JSON.stringify`

### Phase 2: Inside Docker Container
- **Java v1**: IR deserialization (Jackson), code generation (JavaPoet), file writing
- **Java v2**: IR parsing (Zod), README/reference/snippets/wire-tests generation
- v1 spawns v2 as subprocess via `JavaV2Adapter`

### Key Insight: `ir.dynamic` vs `endpoint.autogeneratedExamples`
- v1 reads examples from `endpoint.autogeneratedExamples` (services)
- v2 reads examples from `ir.dynamic.endpoints[id].examples` (separate field)
- `ir.dynamic` is populated by `convertIrToDynamicSnippetsIr()` DURING IR generation
- Stripping `endpoint.autogeneratedExamples` from the migrated IR is safe — v2 uses `ir.dynamic` independently

## Optimization Categories (Ranked by Expected Impact)

### A. CLI-side: IR Handling (outside Docker, ~2-4s)
Reducing the IR that enters Docker speeds up both container I/O and generator parsing.
- Strip unnecessary fields from migrated IR before writing (examples for v1 are unused for code generation)
- Faster IR serialization (JSON.stringify vs streaming)
- Reduce IR migration overhead

### B. Inside Docker: IR Deserialization (~20-30% of container time)
- Jackson: two-pass (readTree + treeToValue) → single-pass streaming
- Skip Zod parse in v2 — read raw JSON directly (camelCase IR from jsonOrThrow)

### C. Inside Docker: File I/O (~15-25% of container time)
- Parallel file writes
- Pre-create directory tree
- Buffer all files, batch write

### D. Inside Docker: Code Generation (~10-20% of container time)
- Parallelize independent generators
- Template-based generation for simple files
- Reduce JavaPoet AST overhead

### E. v1→v2 Handoff (~5-10% of container time)
- Start v2 earlier (overlap with v1 file writing)
- Share pre-computed data between v1 and v2

## The Experiment Loop

LOOP FOREVER:

1. Look at the git state: the current branch/commit
2. Decide on an optimization idea based on the categories above and past results
3. Implement the change
4. `git commit -m "exp-NNN: <description>"`
5. Run the benchmark: `./autoresearch-java/benchmark.sh > /tmp/autoresearch-java-result.log 2>&1`
6. Read the results: `grep "^median_\|^status:\|^validation:" /tmp/autoresearch-java-result.log`
7. If status is not "ok", the run crashed. Read `tail -50 /tmp/autoresearch-java-result.log` for the error and attempt a fix. If you can't fix after 2 attempts, give up on this idea.
8. Record the results in `autoresearch-java/results.tsv`
9. If median_e2e_ms improved (lower), KEEP: advance the branch
10. If median_e2e_ms is equal or worse, DISCARD: `git reset --hard HEAD~1`

**Timeout**: Each benchmark run should complete within 10 minutes. If it hangs, kill it and treat as a failure.

**Crashes**: If a run crashes (compile error, runtime error), use judgment: fix typos/imports and re-run, or skip the idea entirely.

**NEVER STOP**: Once the experiment loop has begun, do NOT pause to ask the human. The human might be asleep. You are autonomous. If you run out of ideas, think harder — re-read the source files, look for patterns in what worked, try combining near-misses, try more radical changes. The loop runs until the human interrupts you.
