# @agentmonitors/source-incoming-changes

## 0.6.0

### Minor Changes

- 7bcf781: `validate`, `monitor test` and `doctor` warn when an incoming-changes monitor still has the
  placeholder path or matches no tracked file. `init --host codex` prints numbered next steps and adds
  a `.codex/hooks.json` it created to `.gitignore`; bare `init` mentions `--host codex`. The
  incoming-changes source exports `hasIncomingChangesMatches`.

### Patch Changes

- Updated dependencies [61ca2d1]
- Updated dependencies [e920a19]
- Updated dependencies [8187478]
- Updated dependencies [9bf299b]
- Updated dependencies [03fe288]
- Updated dependencies [54c89c7]
- Updated dependencies [26c3d4a]
- Updated dependencies [61a26a9]
- Updated dependencies [88e0b90]
- Updated dependencies [ff6ff18]
- Updated dependencies [f579589]
- Updated dependencies [5cc4354]
- Updated dependencies [27bc752]
  - @agentmonitors/core@0.18.0

## 0.5.0

### Minor Changes

- 354cf6e: Failing `command-poll` commands are now visible. `monitor test` shows the exit status and output and exits non-zero when the command fails, `doctor` no longer passes a monitor whose command is failing, `validate` warns about shell syntax in the argv, and the default scaffold now runs `ls`, which works in any directory.
- 430b8c5: `incoming-changes` events are now titled `Git ref change: <path>` (they fire on your own commits,
  resets and checkouts too), and their summaries and payloads list the commits that touched the file.
  The unresolvable-ref error names the configured ref and repository path. `init --type
incoming-changes` no longer hard-codes `branch: main` and uses a placeholder path to replace.

### Patch Changes

- a333d93: Use a top-level `cadence` block to configure an interval or cron for any source. Existing
  `watch.interval` and legacy schedule settings continue to work.

  The runtime coordinates acquisition across processes and tracks a separate cadence for each
  source scope a monitor selects. Pull-driven watchers stop when their target is edited or removed.
  Pull-driven plugins can declare `watchMode: 'pull'` to use the monitor's cadence. Existing push
  plugins continue delivering events from `watch()` as they arrive and can declare `watchMode: 'push'`
  explicitly. IANA timezone validation applies to every source that declares a `timezone` property.
  On upgrade, older observation timestamps preserve the full first interval before the next source call.

- 1c4677c: Restore source-specific observation intervals for monitors without an authored cadence. File,
  command, and incoming-change monitors check every 30 seconds. API polls and
  sources without a valid `defaultPollMs` use five minutes. Plugins can declare a finite, positive
  default interval, which the runtime rounds up to whole milliseconds. An authored cadence takes
  precedence, and `verify` uses the same interval as the runtime. `resolveMonitorCadence` retains its
  single-argument signature. Call `resolveMonitorCadenceForSource` to include source metadata.

  When `verify` attaches to a workspace daemon, it budgets for that daemon's effective monitor
  interval and wake interval. Each phase keeps the earlier conservative budget as its minimum.

- Updated dependencies [6ccf217]
- Updated dependencies [fbebde6]
- Updated dependencies [fbebde6]
- Updated dependencies [d95bbb9]
- Updated dependencies [94bdbe8]
- Updated dependencies [fbebde6]
- Updated dependencies [07ac70e]
- Updated dependencies [e964ce0]
- Updated dependencies [354cf6e]
- Updated dependencies [fbebde6]
- Updated dependencies [ccc02dc]
- Updated dependencies [49d232b]
- Updated dependencies [8e4d666]
- Updated dependencies [69febbf]
- Updated dependencies [e8c644c]
- Updated dependencies [fbebde6]
- Updated dependencies [e023a28]
- Updated dependencies [2983eb9]
- Updated dependencies [a35a733]
- Updated dependencies [03b4d20]
- Updated dependencies [258a26d]
- Updated dependencies [f235e53]
- Updated dependencies [4835da7]
- Updated dependencies [0e1d8a2]
- Updated dependencies [f354da1]
- Updated dependencies [a9c4754]
- Updated dependencies [bd540fe]
- Updated dependencies [fbebde6]
- Updated dependencies [71d6428]
- Updated dependencies [88162f9]
- Updated dependencies [fbebde6]
- Updated dependencies [e990339]
- Updated dependencies [d8b84f8]
- Updated dependencies [53a532e]
- Updated dependencies [fbebde6]
- Updated dependencies [fbebde6]
- Updated dependencies [30b9416]
- Updated dependencies [a333d93]
- Updated dependencies [2d023f5]
- Updated dependencies [a35a733]
- Updated dependencies [643286b]
- Updated dependencies [a35a733]
- Updated dependencies [7b978c6]
- Updated dependencies [e375797]
- Updated dependencies [53a532e]
- Updated dependencies [4f5ec0d]
- Updated dependencies [747d8e8]
- Updated dependencies [5d9bc19]
- Updated dependencies [8b74209]
- Updated dependencies [87ee701]
- Updated dependencies [afc9a6f]
- Updated dependencies [8c2e8b1]
- Updated dependencies [fbebde6]
- Updated dependencies [fbebde6]
- Updated dependencies [1c89cb9]
- Updated dependencies [1dba02c]
- Updated dependencies [1c4677c]
- Updated dependencies [a35a733]
- Updated dependencies [fc877a5]
- Updated dependencies [cdbae7e]
- Updated dependencies [fbebde6]
- Updated dependencies [0558f3d]
- Updated dependencies [e840d56]
- Updated dependencies [fbebde6]
- Updated dependencies [57d97bd]
- Updated dependencies [921a16e]
- Updated dependencies [49e54f1]
- Updated dependencies [f78b887]
  - @agentmonitors/core@0.17.0

## 0.4.2

### Patch Changes

- Updated dependencies [a66ccec]
- Updated dependencies [f01f2da]
- Updated dependencies [3a00022]
- Updated dependencies [4249d1f]
- Updated dependencies [c425397]
- Updated dependencies [4249d1f]
- Updated dependencies [e1331c8]
  - @agentmonitors/core@0.16.0

## 0.4.1

### Patch Changes

- Updated dependencies [f071830]
- Updated dependencies [85cce73]
- Updated dependencies [17e29aa]
- Updated dependencies [74543ad]
- Updated dependencies [17e29aa]
- Updated dependencies [17e29aa]
  - @agentmonitors/core@0.15.0

## 0.4.0

### Minor Changes

- 2380ebe: Commit each finite poll span, its ordered retry suffix, and source/notify checkpoints together before optional interpretation. Preserve committed recipient-cache state when admission rolls back.

  When the retry outbox cannot hold a failed observation's whole ordered suffix, because the monitor's outbox is full or a value cannot be stored (such as a BigInt payload), that observation is recorded as `errored` with the reason. Its siblings still materialize and the source checkpoint advances, so the monitor keeps making progress. A rollup window clears its held batch only in the same commit as the flushed observations. A flush that fails leaves the window held and reports the error.

  Breaking source-plugin migration (pre-1.0): `watch()` now yields finite `ObservationResult` batches,
  not individual observations, and `ObservationContext.checkpoint` is removed. Yield
  `{ observations: [...], nextState }` so all covered observations and the source checkpoint commit
  together before interpretation or the next iterator pull. Empty batches support baseline-only
  updates. Failed admission stops the iterator and preserves the old baseline; legacy bare yields
  are rejected. Poll signatures are unchanged.

  The five bundled source packages publish the same source contracts through their exported types and
  default source values. Their minor releases carry this breaking type migration too, even though
  their own implementations use polling and require no runtime changes.

### Patch Changes

- d6c56a3: Report unavailable incoming-changes repositories and refs as recoverable source errors instead of successful empty baselines. Resolve authored revision expressions unchanged, then verify the resolved object ID peels to a commit; reject blob paths without changing valid commit-search semantics in SHA-1 or SHA-256 repositories. Capture Git stderr and retain the last-good source state for recovery. Source consumers must now handle observation rejection for unavailable inputs through the existing error contract.

  Require initial state before monitor test claims a baseline. Include source errors in history text and explain using bounded single-line display, without rewriting stored audit data. Existing source-error retry cadence and held-notification deferral remain unchanged.

- Updated dependencies [ab9b6ad]
- Updated dependencies [71c44fa]
- Updated dependencies [2380ebe]
- Updated dependencies [65351d0]
- Updated dependencies [cb92b95]
- Updated dependencies [d30c9a1]
- Updated dependencies [3b205ed]
- Updated dependencies [57e2878]
- Updated dependencies [3b205ed]
- Updated dependencies [f194a12]
- Updated dependencies [e9f3fdf]
- Updated dependencies [aa5b437]
- Updated dependencies [820c190]
- Updated dependencies [36307ad]
- Updated dependencies [587d0a9]
- Updated dependencies [caa2452]
- Updated dependencies [2380ebe]
- Updated dependencies [7265259]
- Updated dependencies [d6c56a3]
- Updated dependencies [ae08f21]
- Updated dependencies [587d0a9]
- Updated dependencies [1cbef80]
- Updated dependencies [2380ebe]
- Updated dependencies [8ce3139]
- Updated dependencies [587d0a9]
- Updated dependencies [28e6e00]
- Updated dependencies [7c30c92]
- Updated dependencies [d1649cf]
- Updated dependencies [2380ebe]
  - @agentmonitors/core@0.14.0

## 0.3.2

### Patch Changes

- Updated dependencies [81ac973]
- Updated dependencies [b474d10]
- Updated dependencies [784e627]
- Updated dependencies [dea1510]
- Updated dependencies [fde6b6a]
- Updated dependencies [97b0673]
- Updated dependencies [8084b10]
- Updated dependencies [9e6cf2f]
- Updated dependencies [fde6b6a]
- Updated dependencies [518f610]
- Updated dependencies [c8d16cd]
- Updated dependencies [dea1510]
  - @agentmonitors/core@0.13.0

## 0.3.1

### Patch Changes

- Updated dependencies [2f0a9d3]
  - @agentmonitors/core@0.12.0

## 0.3.0

### Minor Changes

- 24e7685: Re-export `ChangeKind`, `JsonSchema`, `Observation`, `ObservationContext`, `ObservationResult`,
  `ObservationSource`, and `Urgency` (all from `@agentmonitors/core`) from each package's own entry
  point.

  Every bundled source's default export is typed `ObservationSource`, but that type — and the core
  types its interface shape transitively references — were previously reachable only via
  `@agentmonitors/core` directly, not from the source package itself. Enabling API Extractor's report
  generation (issue #285) surfaced this as `ae-forgotten-export` warnings embedded in each package's
  checked-in API report; re-exporting resolves it with a clean signature. No runtime behavior changes.

### Patch Changes

- Updated dependencies [24e7685]
- Updated dependencies [a7b5729]
- Updated dependencies [8638936]
- Updated dependencies [e201c48]
- Updated dependencies [89e705f]
- Updated dependencies [36a2e48]
- Updated dependencies [9f141bb]
- Updated dependencies [720d072]
- Updated dependencies [4e46c41]
  - @agentmonitors/core@0.11.0

## 0.2.6

### Patch Changes

- fd2aeff: Declare the supported Node runtime and complete npm package metadata on every published package.
  Each package now declares `"engines": { "node": ">=24" }` — a floor at Node 24, the version CI tests — so
  an install on an unsupported Node release gets an actionable npm compatibility warning instead of
  an opaque runtime/native-addon failure. Each package also declares consistent
  `repository`/`bugs`/`homepage` metadata (pointing at its subdirectory of this repo) and ships a
  `README.md`, and the root README states the Node 24 requirement in its install instructions. The
  release-collateral validation run by `pnpm publish:packages:dry-run` (and CI's `publish-dry-run`
  job) now fails loudly if any published package is missing `engines.node`, `repository`, `bugs`,
  `homepage`, `README.md`, or `LICENSE`.
- d4299cf: Relicense the published packages under the MIT License. Each package now declares `"license": "MIT"` and ships a `LICENSE` file in its published tarball.
- Updated dependencies [a4c642f]
- Updated dependencies [867f8b7]
- Updated dependencies [fd2aeff]
- Updated dependencies [697b525]
- Updated dependencies [77d9568]
- Updated dependencies [d4299cf]
- Updated dependencies [0504103]
- Updated dependencies [b7e2711]
  - @agentmonitors/core@0.10.0

## 0.2.5

### Patch Changes

- Updated dependencies [8dbda37]
- Updated dependencies [dcb7ae9]
- Updated dependencies [0dd2223]
- Updated dependencies [33e2f0d]
- Updated dependencies [1836f04]
- Updated dependencies [19f2d8d]
- Updated dependencies [50db864]
- Updated dependencies [745b6fb]
- Updated dependencies [094fc2b]
- Updated dependencies [3ecc9bb]
- Updated dependencies [3e197fc]
- Updated dependencies [8a9388c]
- Updated dependencies [7ab21d3]
- Updated dependencies [e0b52bd]
- Updated dependencies [14c6b94]
  - @agentmonitors/core@0.9.0

## 0.2.4

### Patch Changes

- Updated dependencies [dfb124a]
- Updated dependencies [07f8cf7]
  - @agentmonitors/core@0.8.0

## 0.2.3

### Patch Changes

- Updated dependencies [5c748a4]
  - @agentmonitors/core@0.7.0
