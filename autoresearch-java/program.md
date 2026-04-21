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
4. **Verify build works**: `cd generators/java && ./gradlew :sdk:distTar`
5. **Verify benchmark works**: `./autoresearch-java/benchmark.sh 1 --quick`
6. **Confirm and go**: Confirm setup looks good with the user.

Once you get confirmation, kick off the experimentation.

## Experimentation

Each experiment optimizes the Java SDK generator and benchmarks against Square's OpenAPI spec.

**The benchmark command**: `./autoresearch-java/benchmark.sh`
- Compiles Java v1 via Gradle (incremental), Java v2 via pnpm/turbo, and seed CLI
- Runs `pnpm seed:local run --generator java-sdk --path benchmarks/fern/apis/square --skip-scripts --local --skip-build` multiple times
- Reports median duration in milliseconds
- Validates correctness against baseline SHA-256 manifest

**What you CAN do:**
- Modify any file under `generators/java/` — Java v1 generator code, IR deserialization, file I/O, JavaPoet usage, everything.
- Modify any file under `generators/java-v2/` — TypeScript v2 generator code (README, reference, snippets, wire tests).
- Modify `packages/seed/` — seed runner optimizations (local execution, IR generation, file copying).
- Modify the benchmark harness (`autoresearch-java/benchmark.sh`) — to improve measurement accuracy.
- Architecture changes, algorithmic optimizations, I/O improvements, caching, parallelization — all fair game.

**What you CANNOT do:**
- Modify `packages/cli/`, `packages/ir-sdk/`, `benchmarks/`, `.github/`.
- Install new Java dependencies or add Maven/Gradle dependencies.
- Break the generated output — the SDK must still compile with `./gradlew compileJava`.

**The goal is simple: get the lowest median_e2e_ms.** The primary metric is the full `pnpm seed:local run` wall-clock time. The seed-reported "Generation Time" is tracked as a secondary metric for deeper insight. Everything is fair game within the generator code.

**Current baseline**: TBD (to be established on first run)

**Correctness is a hard constraint.** If the generated output changes, it must still compile with `./gradlew compileJava`. If the file structure changes (files added/removed), investigate carefully. Identical output to baseline is always safe.

**Simplicity criterion**: All else being equal, simpler is better. A small improvement that adds ugly complexity is not worth it. Removing code and getting equal or better results is a great outcome.

## Architecture Understanding

The Java SDK generator pipeline has three phases:

### Phase 1: IR Deserialization (AbstractGeneratorCli.java)
```
AbstractGeneratorCli.run(args)
  -> getGeneratorConfig(pluginPath)        # JSON config deserialization
  -> getIr(generatorConfig)                # IR file loading:
     -> ObjectMappers.JSON_MAPPER.readTree(irFile)      # Parse 30MB+ JSON to tree
     -> IntegerOverflowProcessor.processNodeInPlace()   # In-place tree mutation
     -> Create custom Name deserializers (casingsConfig) # Mix-in annotations
     -> irMapper.treeToValue(rootNode, IR.class)        # Full IR object creation
```

### Phase 2: Code Generation (Cli.java)
```
Cli.generateClient(context, ir)
  -> ObjectMappersGenerator              # singleton ObjectMapper class
  -> TypesGenerator                      # types + interfaces (iterates all IR types)
  -> EnvironmentGenerator                # environment enum
  -> ErrorGenerators                     # API error + base error classes
  -> ClientOptionsGenerator              # HTTP client configuration
  -> Auth generators                     # auth providers, OAuth token suppliers
  -> SyncRootClientGenerator             # sync root client
  -> AsyncRootClientGenerator            # async root client
  -> SubpackageClientGenerators          # per-subpackage clients (iterates services)
  -> RequestTypeGenerators               # request wrapper types
  -> WebSocket generators                # if present
  -> TestGenerators                      # unit test classes
  -> GradleGenerator                     # build.gradle, settings.gradle
  -> Supplementary files                 # .gitignore, gradle wrapper
```

### Phase 3: File Writing (GeneratedFile.write())
```
For each GeneratedFile:
  -> AbstractGeneratedJavaFile:
     -> JavaPoet javaFile.toString()    # AST → Java source text
     -> JavaFileWriter.write(path)      # Files.createDirectories() + Files.writeString()
  -> RawGeneratedFile:
     -> Files.writeString(path)         # Direct write
```

### Phase 4: v2 Invocation (JavaV2Adapter)
```
JavaV2Adapter.run()
  -> Runtime.exec(["node", "/path/to/cli.cjs", configPath])
  -> Stream stdout/stderr
  -> waitFor() exit code
  -> v2 generates: README.md, reference.md, snippets.json, wire tests
```

## Optimization Categories (Ranked by Expected Impact)

### A. IR Deserialization (~20-30% of time)
**Current**: Two-pass deserialization — first `readTree()` for preprocessing (integer overflow, casings config extraction), then `treeToValue()` for full object creation. The IR JSON is 30MB+ for Square's API.
**Ideas**:
- Streaming Jackson deserialization instead of tree model (avoid building full JsonNode tree in memory)
- Single-pass deserialization with custom deserializers that handle integer overflow inline
- Pre-compute or cache the casings config extraction
- Use `JsonParser` directly with streaming tokens for large arrays (types, services, errors)
- Parallelize IR sections — types, services, errors can be deserialized independently

### B. File I/O — write phase (~15-25% of time)
**Current**: Each file writes sequentially: `Files.createDirectories(parent)` + `Files.writeString(path)`. No batching, no parallelism.
**Ideas**:
- Parallel file writes with virtual threads (Java 21) or thread pool
- Pre-create directory tree in one pass, then write files without mkdir per-file
- Buffer all file contents in memory, then write in a single batch
- Use `FileChannel` with pre-allocated buffers for large files
- Skip redundant `createDirectories()` calls when parent already created

### C. JavaPoet toString() — AST to source text (~10-20% of time)
**Current**: Every `GeneratedJavaFile.toString()` calls JavaPoet's code printer, which does formatting, line wrapping, import collection. Called once per generated file.
**Ideas**:
- For template-like files (ObjectMappers, Environment enum), use raw string templates instead of JavaPoet AST
- Cache common type name strings (e.g., `String`, `Optional<T>`, `List<T>`)
- Reduce AST node creation for repetitive patterns (builder methods, getters, equals/hashCode)
- Pre-compute import lists during generation, skip JavaPoet's import collection pass

### D. Code Generation Loops (~10-15% of time)
**Current**: Each generator type (TypesGenerator, ClientGenerator, ErrorGenerator) iterates the IR independently and sequentially.
**Ideas**:
- Parallelize independent generators (types and errors are independent)
- Batch-process types that share the same structure (e.g., all object types together)
- Lazy initialization — only create generators when needed
- Pre-compute type→package mapping once, share across all generators
- Reduce allocations in inner loops (ClassNameFactory, TypeNameMapper lookups)

### E. v1→v2 Handoff (~5-10% of time)
**Current**: v1 completes fully, then spawns v2 as subprocess. v2 re-reads the IR JSON independently.
**Ideas**:
- Start v2 earlier — overlap v2 with v1's file writing phase
- Pass pre-computed data from v1 to v2 to avoid duplicate IR parsing
- If v2 work is small for this API, consider if it can be skipped or optimized

### F. Seed Runner Overhead (~5-10% of time)
**Current**: `pnpm seed:local run` has overhead from workspace loading, IR generation from OpenAPI, and result formatting.
**Ideas**:
- Cache the generated IR file between runs (OpenAPI → IR conversion is deterministic)
- Eliminate duplicate workspace loading (if applicable, as done in TS exp-077)
- Skip unnecessary result formatting

### G. Gradle Build (compile step, not measured in gen_ms)
**Current**: `./gradlew :sdk:distTar` is the compile step. Gradle has incremental compilation, but may rebuild more than necessary.
**Ideas**:
- Ensure Gradle daemon is running and warm
- Check if incremental compilation is configured correctly
- Consider compile-avoidance (API vs implementation dependencies)

## The Experiment Loop

LOOP FOREVER:

1. Look at the git state: the current branch/commit
2. Decide on an optimization idea based on the categories above and past results
3. Implement the change in `generators/java/` or `generators/java-v2/` or `packages/seed/`
4. `git commit -m "exp-NNN: <description>"`
5. Run the benchmark: `./autoresearch-java/benchmark.sh > /tmp/autoresearch-java-result.log 2>&1`
6. Read the results: `grep "^median_\|^status:\|^validation:" /tmp/autoresearch-java-result.log`
7. If status is not "ok", the run crashed. Read `tail -50 /tmp/autoresearch-java-result.log` for the error and attempt a fix. If you can't fix after 2 attempts, give up on this idea.
8. Record the results in `autoresearch-java/results.tsv`
9. If median_e2e_ms improved (lower), KEEP: advance the branch
10. If median_e2e_ms is equal or worse, DISCARD: `git reset --hard HEAD~1`

**Timeout**: Each benchmark run should complete within 10 minutes (Java build is heavier than TS). If it hangs, kill it and treat as a failure.

**Crashes**: If a run crashes (compile error, runtime error), use judgment: fix typos/imports and re-run, or skip the idea entirely.

**NEVER STOP**: Once the experiment loop has begun, do NOT pause to ask the human. The human might be asleep. You are autonomous. If you run out of ideas, think harder — re-read the source files, look for patterns in what worked, try combining near-misses, try more radical changes. The loop runs until the human interrupts you.
