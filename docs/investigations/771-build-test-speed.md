# Build and test performance (issue #771)

The serial daemon job was the longest required CI job in 23 of 25 sampled runs. Keep serial execution on each runner and split its files across two runners. Replaying the observed job durations puts the expected reduction at **152–165 seconds (20–22%)** for the required gate, assuming the larger shard gets 55–65% of serial test work. The largest duplicated cost is a second execution of the entire script suite in the publish job, averaging **282 seconds of runner time**.

Coverage and first-attempt expectations stay the same under each proposal. [Spec 004 §2.9](../specs/004-validation-testing.md#29-test-run-build-ownership-and-first-attempt-launcher-gate) assigns the CLI bundle to Nx's build target, and [§2.14](../specs/004-validation-testing.md#214-nx-cache-contract-current) ties eligible cache results to their complete inputs. #654 added cross-project and host inputs and disabled the Nx daemon so the runtime fingerprints are evaluated on every invocation. The proposals preserve that behavior and the existing process and filesystem boundaries.

## Ranked proposals

### 1. Partition the serial daemon suite across two CI runners

Balance whole files from the canonical [serial file list](../../apps/cli/src/serial-test-files.test-support.ts) using successful CI file timings. Run both partitions with the existing [serial configuration](../../apps/cli/vitest.serial.config.ts), one fork and zero retries per runner. Have the required gate check both results, and run the live Docker smoke once. The calculation puts Docker after the heavier partition.

- **Expected saving.** CI cold, 228–293 s (30–39%) on the serial job path and 152–165 s (20–22%) on the required gate. CI with build artifacts already warm in each job, the same absolute savings under the same assumptions (approximately 31–40% of the serial path and 20–22% of the gate). CI currently starts each job with an empty Nx cache. Local cold and warm, 0 s (0%) with the single-machine serial command retained.
- **Evidence and confidence.** The 667.7 s serial step includes an estimated 16.3 s of builds, leaving about 651 s of test work. The calculation applies the 55–65% heavier-shard assumption separately to each of the 25 CI rows and recomputes the maximum of the three required job durations. High confidence in the bottleneck. Medium confidence in the estimated saving until successful CI file timings establish balance. The split adds roughly one runner's checkout, toolchain, dependency install, build, and Vitest startup, so the total runner time may rise by about 40 s.
- **Isolation and effort.** Keep every fault sequence within a file and every partition on a separate runner. Check that the union is exactly the canonical set, with no duplicates, empty partitions, or missing results. Retain the existing readiness, cleanup, process termination, and timeout assertions. Build on each runner before test execution. Update the gate wiring and partition tests under [§2.8–2.10](../specs/004-validation-testing.md#28-suite-discovery-integrity-zero-test-guard). **2–4 days**, including first-attempt runs on hosted runners.

### 2. Give publish validation one authoritative run of the script suite

Use the required Build Script Tests result for the script coverage now repeated in Publish Dry-Run Guard. Keep the publish build and registry dry-run on their existing schedule. Preserve the publish verdict’s dependency on script coverage by combining the two results after they complete. Apply this to PR, push, and manual runs.

- **Expected saving.** CI cold and warm, about 282 s per eligible run (84% of the current 335 s publish job, measured as runner time) before aggregation overhead. Across these 25 runs the savings to required-gate wall time would be 0 s (0%). Local cold and warm, 0 s (0%) because `verify` already invokes the suite once.
- **Evidence and confidence.** Both jobs ran the same `pnpm test:scripts` command on Ubuntu on all 25 sampled runs. Both first built the workspace. The required copy averaged 266.2 s and the publish copy 282.2 s. High confidence in the duplicate runner cost. [CI workflow](../../.github/workflows/ci.yml)
- **Isolation and effort.** Preserve fresh execution and the serial script worker. Ensure a failed, cancelled, or missing script run blocks the corresponding verdict, including on main. Exercise equivalent working directories, dependency inputs, and execution environments. **1–2 days.**

### 3. Run the Linux packaging checks in a separate required CI job

After the serial suite is split, run the standalone consumer and fresh-install hooks E2E commands in a separate job. Keep both packaging commands and their independent installs. Give the packaging job its own checkout and build prerequisites and require its result in Check And Test.

- **Expected saving.** CI cold and warm, about **87 s (15%)** on Workspace Checks and Tests. Before the serial split, the required gate gains about 4 s (0.5%) on average. After the split, the incremental gate saving is **54–71 s (9–12%)** of the post-split gate. The replay allows 42 s for setup and build in the new job. Local cold and warm, 0 s (0%) with the sequential `verify` path retained.
- **Evidence and confidence.** The observed steps averaged 33.4 and 53.7 s. Subtracting each run's measured packaging steps from its workspace job and putting them on a separate runner makes the workspace job shorter without changing the two install procedures. High confidence in the workspace time released and medium confidence in the gate estimate. The new runner has roughly 40 s of added setup and build work. [CI workflow](../../.github/workflows/ci.yml)
- **Isolation and effort.** Preserve the standalone registry's native-package denial, the fresh test's npm prefix and cache, and both commands' package-content assertions. Build and run the two install tests sequentially inside this job. A failed, missing, or cancelled packaging job blocks the gate. **1–2 days**, including gate-parity fixtures.

### 4. Reuse deterministic workspace check results locally

Make lint, formatting, test-extension validation, and changelog checks independently cacheable only after identifying the inputs each one reads. Prioritize lint and formatting, which account for nearly all the observed warm `pnpm check` time. Keep the existing commands as the authoritative work for a cache miss. Leave `check:aipm` on its existing path until its inputs have been validated.

- **Expected saving.** Local cold, approximately 0 s (0%) before lookup overhead. Local warm, **22–26 s** of the 28.29 s observed check attempt (78–92% of that attempt). For a full warm `verify`, the same absolute saving divided by its successful wall time. That percentage is unmeasured here. CI cold and warm under current policy, 0 s (0%) because the workspace checks run once per job and cross-run cache reuse is outside this proposal.
- **Evidence and confidence.** All 13 Nx check tasks were cache hits on the warm attempt. ESLint and Prettier still finished before the test-extension guard hit the host's subprocess restriction. Separate runs of lint and format took 16.48 s and 13.02 s under a higher load. Changelog and marketplace checks each took under one second. This isolates the opportunity to the uncached commands. Medium confidence on an identical-tree replay and lower confidence on edits because lint may depend on shared types. [Root commands](../../package.json)
- **Isolation and effort.** Hash paths and contents for tracked and eligible untracked inputs, file enumeration and ignore rules, shared TypeScript/ESLint/Prettier config, resolved dependencies, and relevant environment. Prove each newly added, deleted, ignored, or renamed file produces the same eligible scan and verdict as the full check. Test a deliberately malformed file, a format error, and invalidation under shared config changes. Require full completion before publishing a result, test cancellation behavior, and preserve the uncached fallback. **3–5 days.**

### 5. Advance time explicitly in in-process runtime tests

Start with `service.test.ts`. Advance the clock at explicit ticks where the asserted behavior is a due interval or settle window. Keep the same real SQLite state, restart/reopen sequence, source inputs, ordering, and assertions. For watcher or subprocess behaviors that require scheduling in real time, keep the real clock or synchronize on the existing observable phase.

- **Expected saving.** **25–32 s (59–75%)** on the 42.69 s service file, or 0–32 s on a cold `pnpm test` depending on whether core determines the last finish. Warm with the test target cached, 0 s (0%). Warm after a core cache miss, use the cold test-execution estimate. On CI, 0–32 s (0–8% of the fast-test step and 0–5% of its job) with cold or warm build artifacts. Gate movement depends on whether the workspace job determines completion. A successful local fast-suite percentage could not be measured on this host.
- **Evidence and confidence.** Eighteen explicit 1.1 s delays and a 15.1 s settle loop in the file account for up to 34.9 s. The file already uses a controlled clock for other scheduling cases. High confidence on the time in this file. Medium confidence in the eligible share and low confidence in the end-to-end saving until a clean fast-suite timeline identifies its critical path. [Service tests](../../libs/core/src/runtime/service.test.ts)
- **Isolation and effort.** Audit each case for real timers, async callbacks, date-dependent source behavior, and process lifetime. Keep explicit before/after boundary checks and actual wall-clock coverage where the OS timing contract is the subject. Re-run first-attempt under load to expose lingering real-time dependencies. **1–3 days.**

### 6. Tune cold build scheduling without changing output ownership

Measure five Nx build slots for the five independent source builds after core. Apply the concurrency setting to the build command and keep the existing target graph.

- **Expected saving.** Local cold, **2.08 s (18%)** in a four-run comparison. Local warm, 0 s (0%) when all outputs hit. CI cold, **0–3 s (0–18%)** per standalone Linux build step as an initial target, with runner CPU and memory determining whether it helps. CI warm, 0 s (0%) on valid cache hits. On the required gate the saving is at most the reduction in its critical job’s build prerequisite.
- **Evidence and confidence.** The local cold profile schedules five roughly 2 s plugin builds in two waves after a roughly 4.5 s core build, followed by about 1.2 s for CLI. Two clean builds at each concurrency yielded means of 11.65 s and 9.57 s. The generated file paths and hashes matched across all four. The CI script job's explicit build averages 16.3 s. Medium confidence on this local host. Low on hosted runners pending a paired run. [Nx configuration](../../nx.json)
- **Isolation and effort.** Apply concurrency only where a build is the sole writer of its target output. Validate declarations and package bytes and test CLI and launcher together after a from-empty build. Keep packaging and daemon-suite scheduling as specified. Check peak memory and CPU contention on Linux and Windows before changing defaults. **0.5–1 day** for the sweep and verification.

## CI measurements

The timing export (`scratch/ci-timings.tsv`) contains 25 successful `ci.yml` runs (14 PR, 5 push, 6 manual dispatch). Values are seconds, rounded to one decimal. Job totals include setup and teardown. Step totals below select the steps that explain the cost. Install is `pnpm install --frozen-lockfile` with the workflow's existing pnpm store cache. The sample records job and step run durations, so the maximum of required job durations is an approximation of elapsed gate time without runner queueing or different job start times. This estimate averages 760.9 s before the 3.4 s aggregate verdict. Two samples were workspace-limited, and none were script-limited. [CI workflow](../../.github/workflows/ci.yml)

| Job or step                                       |      Mean |  Median |     Min–max |
| ------------------------------------------------- | --------: | ------: | ----------: |
| **Workspace Checks and Tests**                    | **593.0** | **570** | **431–717** |
| Install dependencies                              |       6.3 |       6 |         5–8 |
| Check, including cold dependency builds           |      64.3 |      61 |       44–88 |
| API report drift, mostly warm build prerequisites |       9.4 |       8 |        5–24 |
| Test, mostly warm build prerequisites             |     412.7 |     401 |     292–502 |
| Standalone consumer                               |      33.4 |      33 |       26–41 |
| Fresh-install hooks E2E                           |      53.7 |      52 |       46–63 |
| **Serial Daemon Tests**                           | **756.8** | **745** | **604–961** |
| Install dependencies                              |       8.8 |       6 |        5–72 |
| Serial daemon-spawn, including cold builds        |     667.7 |     658 |     527–783 |
| Live Docker install smoke                         |      65.9 |      69 |       7–132 |
| **Build Script Tests**                            | **303.9** | **300** | **231–387** |
| Install dependencies                              |       5.8 |       6 |         4–7 |
| Build publishable packages                        |      16.3 |      16 |       11–22 |
| Script tests                                      |     266.2 |     264 |     202–342 |
| **Check And Test**                                |   **3.4** |   **3** |     **2–6** |
| **Publish Dry-Run Guard**                         | **334.8** | **349** | **231–410** |
| Install dependencies                              |       6.0 |       6 |         5–7 |
| Build publishable packages                        |      17.2 |      18 |       13–21 |
| Publish dry-run                                   |      14.5 |      15 |       10–18 |
| Script tests                                      |     282.2 |     290 |     191–349 |
| **Windows Install Check**                         | **195.6** | **189** | **148–288** |
| Install dependencies                              |      15.0 |      12 |        7–77 |
| Build publishable packages                        |      22.7 |      25 |       16–32 |
| Packed CLI and native module installation         |     120.3 |     111 |      90–235 |

CI has three distinct install costs. The frozen workspace install generally takes 6–12 s. The two Linux packaging tests total 87.1 s on the workspace job and exercise different installed layouts. The Windows install step takes 120.3 s and also verifies the native addon. Preserve the independent consumer installs and registry checks. The serial and workspace jobs embed builds in their Nx steps. Using the same-run standalone Build Script Tests build as a 16.3 s proxy gives about 651.4 s of serial test workload and roughly 48 s for the rest of the workspace Check step. The TSV cannot resolve project durations inside those steps. The API report step reuses earlier prerequisites where available, and rebuilds any remaining ones before comparing reports. The historical sample contains no cold/warm CI rerun pairs or per-file reports. Warm CI savings above are conditional estimates that reuse only current build outputs.

## Local measurements

Measured 2026-12-10 UTC at `94bdbe8` on Linux x86-64, AMD Ryzen 9 5900XT (32 logical CPUs), 31 GiB RAM, Node 24.23.0, pnpm 11.12.0, Nx 22.5.4, Vitest 4.0.18. The table records seconds and the 1-, 5-, and 15-minute load averages from `uptime` immediately before and after each attempt. Cold refers to Nx state. It removes the task cache after `pnpm nx reset` and keeps installed dependencies and the OS page cache. Warm repeats the same command immediately. A failed target must execute again on a warm attempt, while its successful prerequisites and peers can replay.

The environment denied registry access, socket binds, and some synchronous subprocess operations. The preinstalled dependency tree needed `pnpm_config_verify_deps_before_run=ignore` to avoid a pnpm reinstall against an unwritable store. Nx plugin loading ran in-process with `NX_ISOLATE_PLUGINS=false`, and Nx used its legacy invocation path with `NX_NATIVE_COMMAND_RUNNER=false`. Test isolation still ran through the repository configurations. The main repeat used dedicated Nx workspace data and task cache directories to keep cleanup independent of a stalled attempt. The diagnostic limits were 180 s for fast and serial test attempts and 240 s for script tests. Successful builds, successful per-file diagnostics, and historical CI success durations are the usable performance baselines. Failed and capped attempts identify where the environment prevented successful end-to-end timings.

### Raw commands

| Command             | Nx state | UTC start | Seconds | Exit or stopping point               | Load before → after               |
| ------------------- | -------- | --------- | ------: | ------------------------------------ | --------------------------------- |
| `pnpm build`        | cold     | 01:16:35  |   11.07 | 0, 7 targets executed                | `2.63/3.63/2.66 → 2.53/3.57/2.65` |
| `pnpm build`        | warm     | 01:16:46  |    3.42 | 0, 7 hits                            | `2.53/3.57/2.65 → 2.53/3.57/2.65` |
| `pnpm test`         | cold     | 01:29:28  |  180.01 | 124, diagnostic limit                | `0.68/1.96/2.39 → 2.71/4.50/3.50` |
| `pnpm test`         | warm     | 01:32:28  |   48.43 | 1, suite errors                      | `2.71/4.50/3.50 → 6.59/5.62/3.96` |
| `pnpm test:serial`  | cold     | 01:26:27  |  180.01 | 124, diagnostic limit                | `1.62/2.79/2.68 → 0.68/1.96/2.39` |
| `pnpm test:serial`  | warm     | 01:29:27  |    0.74 | 0, invalid interrupted-result replay | `0.68/1.96/2.39 → 0.68/1.96/2.39` |
| `pnpm test:scripts` | cold     | 01:18:26  |  240.01 | 124, diagnostic limit                | `2.70/3.28/2.64 → 3.75/3.14/2.70` |
| `pnpm test:scripts` | warm     | 01:22:26  |  240.04 | 124, diagnostic limit                | `3.75/3.14/2.70 → 1.62/2.79/2.68` |
| `pnpm check`        | cold     | 01:15:25  |   41.41 | 1, extension guard                   | `3.18/3.96/2.68 → 2.62/3.72/2.65` |
| `pnpm check`        | warm     | 01:16:06  |   28.29 | 1, extension guard                   | `2.62/3.72/2.65 → 2.77/3.67/2.67` |
| `pnpm verify`       | cold     | 01:17:10  |   45.39 | 1, check                             | `1.80/3.32/2.59 → 2.43/3.30/2.62` |
| `pnpm verify`       | warm     | 01:17:56  |   29.91 | 1, check                             | `2.43/3.30/2.62 → 2.70/3.28/2.64` |

Both `check` runs reached the extension guard and failed with `spawnSync git EPERM`, after successful package checks, ESLint, and Prettier. Both `verify` attempts ran build and check and stopped at the same guard. The API report, fast and serial tests, live Docker smoke, script tests, both installer tests, and publish dry-run are later in `verify` and were unmeasured through that entry point. A direct Docker smoke invocation reported one skip after 0.81 s, leaving live Docker coverage unverified. Six direct API report comparisons against the existing build output passed in 3.52 s. Neither timing comes from the full `verify` chain. Registry-dependent installation and publication checks need an online host. The earlier default Nx invocation failed during plugin graph construction. Its overlapping cache reset invalidated that attempt’s warm-test comparison. The table uses the independent cache runs. During the capped serial attempt, the outer command exited 124 while Nx recorded the serial task as successful at the deadline and the immediate repeat replayed that record. The 0.74 s exit-zero repeat is an interrupted-result cache replay and provides no successful warm baseline. This was observed with the legacy Nx invocation used here. The capped fast run similarly stored CLI and command-poll results at the deadline and the warm command replayed them. The fast warm run still re-executed the failed core, incoming-changes, and launcher targets. The trace marks the two interrupted entries below. Discard caches from interrupted profiling attempts before resuming normal validation.

### Nx target breakdown

Seconds per target from the Nx trace. Build and check columns use the dedicated cache runs. Test data marked failed or unavailable reflects the host restrictions. Task durations overlap. The raw command table gives the elapsed time of each entry point.

| Project                                  | Build cold / warm | Check cold / warm |                       Fast test cold / warm | Fast test files and aggregate seconds |
| ---------------------------------------- | ----------------: | ----------------: | ------------------------------------------: | ------------------------------------: |
| `@agentmonitors/core`                    | 4.456 / 0.029 hit | 2.569 / 0.021 hit |               46.313 failed / 47.663 failed |               123 / 324.83 (7 failed) |
| `@agentmonitors/source-api-poll`         | 2.271 / 0.012 hit | 1.099 / 0.006 hit |                           3.084 / 0.003 hit |                              2 / 0.35 |
| `@agentmonitors/source-command-poll`     | 2.444 / 0.012 hit | 1.191 / 0.004 hit | 166.593 interrupted / 0.002 interrupted hit |               18 / 402.73 (10 failed) |
| `@agentmonitors/source-file-fingerprint` | 2.229 / 0.007 hit | 1.124 / 0.005 hit |                           2.026 / 0.002 hit |                              3 / 0.24 |
| `@agentmonitors/source-incoming-changes` | 2.225 / 0.007 hit | 1.088 / 0.003 hit |                 8.650 failed / 5.301 failed |                   3 / 9.37 (3 failed) |
| `@agentmonitors/source-schedule`         | 2.318 / 0.012 hit | 1.029 / 0.004 hit |                           0.992 / 0.002 hit |                              1 / 0.01 |
| `@agentmonitors/cli`                     | 1.271 / 0.015 hit | 2.872 / 0.004 hit | 147.219 interrupted / 0.002 interrupted hit |              106 / 694.83 (31 failed) |
| `agentmonitors`                          |             — / — |             — / — |                 1.697 failed / 2.497 failed |                   1 / 0.73 (1 failed) |
| `@agentmonitors/website`                 |             — / — |             — / — |                           1.162 / 0.020 hit |                              4 / 0.08 |

The serial command ran the same seven build prerequisites. Its trace attributes 167.139 s to the CLI serial target before interruption. The warm trace reports eight cache hits, including the invalid suite entry described above. The script suite is a single uncached Vitest invocation.

The package check trace covered 7 TypeScript checks and 6 cold dependency builds. All 13 hit on the warm check. In a separate run, lint took 16.48 s and format took 13.02 s. The changelog and marketplace checks, reached independently, took 0.89 s and 0.64 s. The build sweeps used a private source copy with the installed dependency tree and workspace links pointing into the copy. All output paths and hashes matched across the four cold builds. Absolute CPU work rose with 5 slots (30.46 to 34.06 aggregate user + system seconds averaged within each slot count). The elapsed reduction came from overlap.

| Measurement                                | UTC start | Seconds | Exit | Load before → after               |
| ------------------------------------------ | --------- | ------: | ---: | --------------------------------- |
| First cold build                           | 01:12:35  |   10.90 |    0 | `1.26/1.51/1.62 → 1.29/1.51/1.62` |
| First warm build                           | 01:12:46  |    0.73 |    0 | `1.29/1.51/1.62 → 1.29/1.51/1.62` |
| 3 build slots, run 1                       | 01:19:38  |   11.60 |    0 | `1.45/2.79/2.51 → 2.48/2.96/2.57` |
| 5 build slots, run 1                       | 01:19:51  |    9.17 |    0 | `2.48/2.96/2.57 → 2.68/2.99/2.59` |
| 5 build slots, run 2                       | 01:20:01  |    9.97 |    0 | `2.87/3.03/2.60 → 4.19/3.31/2.69` |
| 3 build slots, run 2                       | 01:20:11  |   11.69 |    0 | `4.19/3.31/2.69 → 4.08/3.31/2.70` |
| `check:lint-ts`                            | 01:19:49  |   16.48 |    0 | `2.43/2.96/2.57 → 2.87/3.03/2.60` |
| `check:format`                             | 01:20:05  |   13.02 |    0 | `2.87/3.03/2.60 → 4.18/3.32/2.70` |
| `check:spec-changelog`                     | 01:20:18  |    0.89 |    0 | `4.18/3.32/2.70 → 4.18/3.32/2.70` |
| `check:aipm`                               | 01:20:19  |    0.64 |    0 | `4.18/3.32/2.70 → 4.18/3.32/2.70` |
| Focused service file                       | 01:21:29  |   42.54 |    0 | `2.13/2.91/2.61 → 2.78/2.92/2.62` |
| Focused script scheduling file             | 01:22:12  |    3.38 |    0 | `2.78/2.92/2.62 → 2.78/2.92/2.62` |
| Focused ingress fault file, capped         | 01:22:15  |   40.01 |  124 | `2.78/2.92/2.62 → 4.05/3.29/2.76` |
| Focused jq deadline file                   | 01:22:55  |    8.81 |    1 | `4.05/3.29/2.76 → 3.82/3.27/2.76` |
| Full script file discovery, capped         | 01:23:29  |   30.01 |  124 | `2.87/3.08/2.71 → 2.02/2.87/2.65` |
| Full serial file discovery, capped         | 01:23:59  |   30.01 |  124 | `2.02/2.87/2.65 → 2.90/2.98/2.70` |
| Six API report checks against built output | 01:27:34  |    3.52 |    0 | `1.73/2.61/2.63 → 1.67/2.58/2.62` |
| Focused API report regeneration fixture    | 01:27:38  |    1.03 |    1 | `1.67/2.58/2.62 → 1.67/2.58/2.62` |
| Docker smoke, one reported skip            | 01:27:39  |    0.81 |    0 | `1.67/2.58/2.62 → 1.67/2.58/2.62` |

### Test file breakdown

File execution times include test hooks and exclude repository builds. The fast-suite rows come from the Vitest result records for this checkout. Failure durations reflect IPC and subprocess errors and the associated waits, so they cannot predict successful CI file durations. These were the largest files observed in each area.

| File                                               |  Elapsed | Outcome | What runs in that time                                                                                               |
| -------------------------------------------------- | -------: | ------- | -------------------------------------------------------------------------------------------------------------------- |
| CLI `commands/cli.integration.test.ts`             | 242.41 s | Failed  | Repeated starts of the built CLI, process capture and cleanup, filesystem fixtures, IPC waits, and command timeouts. |
| CLI `retry-repair.test.ts`                         | 170.88 s | Failed  | Retry setup in SQLite, built CLI and daemon invocations, IPC, cleanup, and deliberate backoff/lease waits.           |
| CLI `commands/channel-poll-ms.integration.test.ts` |  80.07 s | Failed  | Real channel/daemon children, readiness and shutdown handling, and sync CLI commands.                                |
| Command-poll `index.test.ts`                       | 181.86 s | Failed  | Real command launches and process/stdio completion.                                                                  |
| Command-poll `self-bound.test.ts`                  |  99.70 s | Failed  | Process-group termination and timeout boundaries.                                                                    |
| Command-poll `exec-semantics.test.ts`              |  56.96 s | Failed  | Real command execution, output capture and termination.                                                              |
| Core `runtime/service.test.ts`                     |  42.69 s | Passed  | About 34.9 s of explicit timing waits, plus runtime and SQLite work.                                                 |
| Core `runtime/held-work-source-errors.test.ts`     |  23.07 s | Failed  | Held work, real source errors, and a spawned restart fixture.                                                        |
| Core `runtime/retry-repair.test.ts`                |  21.96 s | Passed  | Database setup and transitions, watcher/retry work, and bounded asynchronous operations.                             |

In the focused core profile, the same file passed all 80 tests in 42.54 s command wall time. Vitest reported 40.47 s in tests and hooks, 1.21 s collecting/importing the file, and 29 ms of setup. The 15.1 s settle loop and its preceding 1.1 s delay are in a delivery-summary assertion. This makes explicit time advancement a better target in that file than setup or startup.

In the serial profile, Vitest discovered 228 cases in 16 files. The preset file accounts for 96 cases, transport health for 20, and verify for 18. Balance using elapsed file times because case counts do not capture the fault suites’ process costs. The diagnostic run started `pr-alerting-presets.test.ts` and spent up to 10 s between successive preset cases before the cap. The separate ingress-fault run reached the module and produced no completed cases within 40 s. The failure profile cannot rank successful serial files. The crash/fault files run real daemon start, kill, reopen and verification cycles. The verify suite also has a deliberate 30 s delayed trigger against a 20 s scan interval to distinguish stale observations from later changes. These tests need their real process and timing contracts. A successful hosted profile should capture launch-to-ready, wait-to-event, and exit-to-owned-cleanup separately. [Serial file list](../../apps/cli/src/serial-test-files.test-support.ts) · [Verify integration](../../apps/cli/src/commands/verify.integration.test.ts)

The script profile discovered 54 files and entered `check-dependency-audit.test.ts` first. It ran lockfile checks and reached a case that starts a private loopback audit server before the diagnostic cap. The same host rejected loopback and Unix-socket binding probes with EPERM. The focused script-scheduling file passed with 2.49 s in tests, 36 ms setup and 28 ms collection. The jq deadline file recorded 8.03 s in tests, 32 ms setup and 22 ms collection. Its three cases ran for 1.45, 2.75 and 3.82 s, with an owned process-group termination failure in the third. It measures nested process startup, real 1 s command verdicts and bounded cleanup. The regeneration fixture stopped when Corepack could not reach the registry from its isolated directory, before the private build/regeneration phase. CI has the successful aggregate step time for the script suite. A successful per-file ranking needs a host with loopback, process inspection, and its packaging prerequisites. [Audit script tests](../../scripts/check-dependency-audit.test.ts) · [Jq deadline tests](../../scripts/jq-command-bounds.test.ts)

Nx owned the shared CLI build throughout these measurements. The serial and fast Nx targets schedule its build as a prerequisite. The API report regeneration test invokes Nx in a private fixture for its actual regenerate-and-preserve assertions. The dependency audit fixture runs tsup against copied packages and starts a private loopback server. The rollup admission test prepares its own temporary fixture once, then spawns competing processes. Standalone and fresh-install packaging have their own upfront `pnpm build` invocations, which can replay the build target after earlier work in the same CI job. [Build ownership](../specs/004-validation-testing.md#29-test-run-build-ownership-and-first-attempt-launcher-gate)

A separate 21-launch-per-condition trial of the built CLI's `--version` command measured median startup of 202 ms with Node's compilation cache disabled, 219 ms with an empty cache per launch, and 174 ms with a primed cache. Ranges were 198–216, 211–232, and 170–187 ms, respectively. Load moved from `1.80/3.01/2.57` to `2.06/3.03/2.58`. The 28 ms warm improvement would save about 2.8 s per 100 sequential launches. That leaves real daemon readiness, observation, and shutdown work to be measured separately on a socket-capable host. The trial puts process compilation below the main priorities.

## Reproduction

Use Node 24, the pinned pnpm, and a frozen install. Use a Linux host with local sockets, Docker, registry access, jq, Git, and Perl to measure a fully exercised gate. Keep the same host and worktree for each pair. Run one timed command at a time and take several pairs when measuring small differences. Install before timing. Capture machine load before and after every invocation.

```bash
mkdir -p scratch/perf
export NX_TUI=false NX_TASKS_RUNNER_DYNAMIC_OUTPUT=false
for target in build test test:serial test:scripts check verify; do
  tag=${target//:/-}
  pnpm nx reset || exit 1
  rm -rf -- .nx/cache
  test ! -e .nx/cache || exit 1
  for state in cold warm; do
    key="scratch/perf/$tag.$state"
    uptime > "$key.load.before"
    /usr/bin/time -o "$key.time" -f '%e %U %S %M %x' \
      pnpm "$target" > "$key.log" 2>&1
    uptime > "$key.load.after"
  done
done
```

For project task spans, set `NX_PROFILE=scratch/perf/<name>.nx.json` on each individual Nx-backed command in a separate profiling pass. Read trace events with `ph == "X"`, convert `dur` from microseconds to seconds, and use `args.status` to distinguish executed tasks and hits. Profile `verify` phases individually with separate filenames because `verify` runs several Nx commands. Use `--reporter=default --reporter=json --outputFile.json=<absolute-output-path>` for Vitest. Run the specified package's normal Vitest config with prerequisite outputs already built. CLI serial profiling uses `apps/cli/vitest.serial.config.ts`, and script profiling uses `scripts/vitest.config.ts`. The default footer breaks out transform, setup, collection, and test sums. Vitest's `TestModule.diagnostic()` provides those measurements per file. Timestamp owned subprocess launch, ready/IPC, the event under assertion, process exit and cleanup separately when profiling a slow file on CI. Keep timeout budgets unchanged.

For the build comparison, use the same installed dependency tree and clear the Nx state and generated package output in a disposable copy before each timed build. Run `NX_PARALLEL=3 pnpm build`, `NX_PARALLEL=5 pnpm build`, then repeat in reverse order. Compare the file list and SHA-256 hashes across builds.

For CI, group the timing export by workflow run ID, job, and step. Use the `(job)` row's `job_seconds` for jobs and `step_seconds` for steps. The table below gives the raw replay inputs in seconds. For the serial estimate, calculate `payload = serial step − script job build`, subtract 35% and 45% of that payload from the observed serial job, then compare the maximum of the three required jobs before and after. Average the per-run differences. For the packaging estimate, subtract that run's standalone and fresh-install durations from the workspace job and add a separate job with their sum plus 42 s. Compare this maximum against the original or sharded required path, as appropriate.

| Run ID      | Workspace job | Serial job | Serial step | Script job | Script job build | Publish script step | Standalone | Fresh install |
| ----------- | ------------: | ---------: | ----------: | ---------: | ---------------: | ------------------: | ---------: | ------------: |
| 48400461774 |           570 |        628 |         552 |        300 |               16 |                 334 |         30 |            50 |
| 48376125646 |           551 |        696 |         609 |        303 |               16 |                 266 |         32 |            51 |
| 48370960121 |           558 |        653 |         564 |        314 |               16 |                 309 |         33 |            51 |
| 48370804747 |           679 |        838 |         745 |        336 |               15 |                 325 |         35 |            55 |
| 48370649777 |           553 |        799 |         703 |        276 |               14 |                 329 |         32 |            52 |
| 48361194806 |           689 |        874 |         783 |        387 |               21 |                 269 |         37 |            56 |
| 48259409687 |           489 |        836 |         745 |        367 |               22 |                 206 |         28 |            46 |
| 48255571150 |           500 |        828 |         726 |        282 |               15 |                 349 |         27 |            47 |
| 47213127360 |           623 |        807 |         713 |        299 |               16 |                 335 |         34 |            57 |
| 47210842533 |           717 |        723 |         634 |        293 |               15 |                 290 |         41 |            63 |
| 47210491676 |           651 |        701 |         618 |        318 |               16 |                 226 |         35 |            56 |
| 47207724214 |           690 |        961 |         744 |        369 |               20 |                 331 |         39 |            59 |
| 47205397840 |           661 |        862 |         764 |        292 |               16 |                 256 |         37 |            58 |
| 47203846341 |           655 |        850 |         758 |        231 |               11 |                 331 |         36 |            57 |
| 47203180864 |           695 |        606 |         577 |        322 |               18 |                 339 |         37 |            60 |
| 47201018342 |           431 |        741 |         654 |        308 |               16 |                 330 |         26 |            48 |
| 47200752310 |           525 |        731 |         643 |        266 |               14 |                 328 |         33 |            52 |
| 47200185774 |           702 |        823 |         739 |        271 |               13 |                 242 |         38 |            58 |
| 47199518883 |           512 |        625 |         586 |        270 |               13 |                 240 |         30 |            49 |
| 47198574686 |           523 |        779 |         693 |        372 |               21 |                 343 |         31 |            51 |
| 47198267803 |           524 |        604 |         527 |        232 |               13 |                 234 |         31 |            52 |
| 47197195980 |           540 |        744 |         658 |        300 |               19 |                 217 |         30 |            51 |
| 47196187707 |           649 |        745 |         651 |        294 |               16 |                 233 |         37 |            56 |
| 47196179980 |           661 |        647 |         573 |        333 |               20 |                 191 |         36 |            57 |
| 47195159740 |           476 |        819 |         734 |        262 |               15 |                 203 |         30 |            50 |
