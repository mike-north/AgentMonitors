# @agentmonitors/source-command-poll

## 0.9.0

### Minor Changes

- 8187478: `doctor` now fails a monitor whose latest observation errored and shows the error. A `command-poll` command that cannot run, times out or is ended by a signal is recorded as `errored` in history, so `monitor explain` reports it. A non-zero exit that still gives a result (`grep` with no match) is not a failure: `doctor` warns and `monitor explain` shows the exit status. A run cancelled by daemon shutdown records nothing. `monitors-directory` now counts monitor files that fail to parse.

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

## 0.8.0

### Minor Changes

- 354cf6e: Failing `command-poll` commands are now visible. `monitor test` shows the exit status and output and exits non-zero when the command fails, `doctor` no longer passes a monitor whose command is failing, `validate` warns about shell syntax in the argv, and the default scaffold now runs `ls`, which works in any directory.

### Patch Changes

- a333d93: Use a top-level `cadence` block to configure an interval or cron for any source. Existing
  `watch.interval` and legacy schedule settings continue to work.

  The runtime coordinates acquisition across processes and tracks a separate cadence for each
  source scope a monitor selects. Pull-driven watchers stop when their target is edited or removed.
  Pull-driven plugins can declare `watchMode: 'pull'` to use the monitor's cadence. Existing push
  plugins continue delivering events from `watch()` as they arrive and can declare `watchMode: 'push'`
  explicitly. IANA timezone validation applies to every source that declares a `timezone` property.
  On upgrade, older observation timestamps preserve the full first interval before the next source call.

- fbebde6: Editing a poll monitor's URL, method, command, `cwd` or collection settings no longer reports a change that did not happen: the first successful call for the new target records a new baseline. State saved by earlier versions is compared as before.
- fbebde6: `command-poll`'s "Command failing" and "Command recovered" signals are no longer rendered by `shape.render: rendered` or evaluated by a `payload` transform. They can no longer hide an earlier output change or be dropped by a CEL gate.

  A source can set the new optional `Observation.health` field (`'failing'` or `'recovered'`) to mark such a signal.

- 1dba02c: Export `canonicalizeJson` from core so API and command polling share one implementation for comparing parsed JSON. Object key order is ignored recursively, and array order remains significant.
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

## 0.7.0

### Minor Changes

- 2090673: Bound macOS and Linux command groups with a watchdog armed before command execution, so timeout cleanup survives daemon death and closed output streams. Release remaining background work when a finite observation completes. Preserve command ownership for restart reconciliation and terminate in-flight command groups on graceful daemon shutdown. The command source factory accepts an optional shutdown signal.

### Patch Changes

- 2090673: Preserve kernel executable-path traversal and authored environment values during command admission, retain failing health and the previous baseline on exec failure, reject unrepresentable NUL bytes without truncating argv or environment values, restore native signal dispositions and masks, report ordinary exec errno without native crashes, isolate helpers from authored and inherited Node options while preserving them for the command, keep native binding lookup relative to each published module format, and release settled callers while independent watchdog deadlines remain armed.

  Write admission status frames completely and reject incomplete or invalid status without replacing a successful baseline. Match platform spawn PATH search, relative executable spelling and errno precedence, including glibc's executable-format fallback. Explain platform native-support load failures with underlying detail. Ship Koffi 3.3.7 JavaScript, MIT license and macOS arm64/x64 and Linux glibc arm64/x64 prebuilds inside both packages, so CLI installation no longer requires `koffi` or `@koromix/*` from the user's registry. Load the selected binary relative to our package; unsupported platforms (including Windows and musl), missing or corrupt binaries refuse commands without plain-spawn or source-build fallback. Refresh with `node scripts/vendor-koffi.mjs`, verifying registry SHA-512 integrity and committed per-file SHA-256 hashes.

  Use absolute runtime paths and start helpers with only the command-life mark in their environment, delivering the complete command environment through the configuration pipe so helper startup does not reduce the environment budget accepted by plain spawn. Keep initialization failures distinct from native-module load failures. Reparent the watchdog through a successfully reaped intermediate before exec, so commands can wait for all their own children without waiting for the watchdog. Preserve its process group, independent deadline, mark and restart accounting.

  Restore blocking I/O on stdin, stdout and stderr before native execution. Clear only
  `O_NONBLOCK` with the platform's variadic `fcntl` ABI, preserve unrelated status flags,
  and verify each read-back. Refuse execution and retain the previous baseline if any status
  operation fails or nonblocking mode survives.

- 413db36: Refuse Linux native execution before loading the binding when mapped libraries do not establish glibc or include musl. Unreadable or ambiguous evidence fails closed without diagnostic reports or subprocesses.
- 90a76c7: Require real glibc evidence before loading native command support on Linux. Synthetic or synthetic-looking mappings cannot establish glibc; musl-shaped path or label segments always refuse, including harmless synthetic labels beside real glibc. Ambiguous names deliberately cause refusal rather than admitting a non-glibc host.
- 8e5723a: Reap known adopted watchdog zombies when bounded command observations run as Linux PID 1 or a child subreaper, preserving libuv child exit statuses.
- 4249d1f: Refuse non-regular command life tokens promptly before execution and recover command admission after a failed journal commit, preserving committed ownership and unrelated replacement files.
- b798ae8: Preserve exact parent open-file limits when starting bounded commands, including finite
  values above 2^53 and unlimited. Read the native soft/hard pair directly through the
  vendored binding without diagnostic reports or filesystem writes. After watchdog arming,
  verify the inherited hard field, restore the soft value and read back the full pair.
  Report an execution error and retain the prior baseline if capture or restoration fails.
- 4249d1f: Reap orphaned stock macOS shell and curl commands after a daemon restart using each process's own inherited, journaled vnode. Preserve fail-closed ownership checks, watchdog bounds, and authored-command resource limits.
- e1331c8: Identify watchdog roles in command ownership evidence. Preserve a command group's watchdog when restart cleanup cannot verify a group member. Record why the group bound remains active and retain per-process ownership checks for fully verified cleanup.

  Keep per-process cleanup for groups without verified watchdogs, reconcile late forks beside terminal identities, and bound restart terminal scans and durable receipt writes.

  Commit preservation decisions before awaiting unrelated terminal evidence, keeping receipt writes bounded. Persist invalid stored PID diagnostics before further identity queries.

  Keep blocking receipt writes after every signal has used the final identity snapshot, before terminal queries begin.

- Updated dependencies [a66ccec]
- Updated dependencies [f01f2da]
- Updated dependencies [3a00022]
- Updated dependencies [4249d1f]
- Updated dependencies [c425397]
- Updated dependencies [4249d1f]
- Updated dependencies [e1331c8]
  - @agentmonitors/core@0.16.0

## 0.6.0

### Minor Changes

- 74543ad: Reconcile orphaned command-poll processes when the daemon starts on Linux, and record conservative ownership abstentions on macOS. Persist command ownership before spawning, verify boot and process identity before cleanup, and retain diagnostics for reaped processes and conservative abstentions, including detached descendants that keep their ownership marks.

  Identify unreadable ownership marks by PID without attributing those processes to a command, and preserve those discovery abstentions before later identity queries.
  Do not reclassify an already confirmed terminal incarnation as new unreadable work; reused identifiers with different process identities remain subject to discovery.

  Require actual environment evidence for ownership: macOS system process listings mix argv and environment, so the shipped reader leaves same-user processes untouched with an explicit unproven-ownership reason. Linux retains environment-only ownership checks. A zombie/dead owner no longer suppresses reconciliation, and unavailable owner-state evidence withholds cleanup. Ownership queries are restricted to requested PIDs without per-survivor host-wide environment scans.

  Record unchanged per-PID ownership uncertainty once and stop discovery when no signal was sent and no target was observed vanishing.

  Apply one disappearance rule during initial discovery, gone batching, anchor confirmation, the signal gate and delivery ESRCH: retain the life and group suspicion and allow bounded rediscovery for marked late forks through the existing boot, mark and start-time gates. Remember a marked anchor's group before confirmation can lose it. Retire ownership only after fresh readable absence of its nonce, recorded group members and occupied recorded PIDs. Keep PID-only occupancy as a numeric suspicion during admission and restart, including reuse in another group, with no signal authority.

  Retain original-group suspicion after direct-child exit so unmarked survivors receive conservative abstentions without numeric group signal authority. Continue verified late-fork cleanup despite unrelated unreadable ownership, preserving incomplete receipts and retryable lives.

  Deduplicate unchanged unreadable-PID abstentions across post-signal snapshots. Retain original-group suspicion after a confirmed parent reap across journal reopenings, and retire the life only after no group member remains.

  Batch gone-PID restart accounting and retire empty group hints at subsequent command admissions so completed commands do not accumulate unbounded restart work. Preserve possible-survivor suspicions and the life nonce for detached marked work when retiring empty hints. A hint refreshed during an admission read remains retained until a later snapshot confirms it empty; unrelated bookkeeping does not block empty-hint retirement. Persist newly discovered marked groups before signalling their anchors, retaining unmarked-survivor abstentions across journal reopenings. Keep distinct unreadable PIDs and changed uncertainty reasons as separate diagnostic outcomes.

### Patch Changes

- Updated dependencies [f071830]
- Updated dependencies [85cce73]
- Updated dependencies [17e29aa]
- Updated dependencies [74543ad]
- Updated dependencies [17e29aa]
- Updated dependencies [17e29aa]
  - @agentmonitors/core@0.15.0

## 0.5.0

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

- 36307ad: Verify a process's identity immediately before every cleanup signal. Core adds `sendVerifiedSignal` and `readProcessTable`: a target is signalled only while its spawned child is still unreaped, when a recorded process (pid and start time, read from `/proc` on Linux or `/bin/ps` on macOS) is still present, or, for a process group, while the group can be shown to be the same one (a member confirmed earlier is still in it). Otherwise the signal is withheld and a warning names what was left alone and why.

  `sendVerifiedSignal` also accepts `trackMembership` (`GroupMembershipTracking`): after a step signals a process group, the gate keeps reading the group's membership every 250 ms, one read at a time, until the next step starts, so a member that forks a process and later exits passes the group on to it. Tracking stops on an empty group, on lost continuity, at `untilMs`, or when its abort signal fires, and its timers never keep the process alive.

  `command-poll` timeouts still escalate from SIGTERM to SIGKILL across the command's process group, including processes the command forks after the SIGTERM step, processes a member that ignores SIGTERM forks during the grace period before exiting, and commands that exit while the SIGTERM step is checking the group. The SIGKILL follow-up now skips a group that has emptied, and leaves a group alone, with a warning, only when none of its current members was ever confirmed as part of it or the process table cannot be read. One case still escapes the timeout's bound: after the command itself has exited, a member that forks a process and exits between two consecutive readings (within one 250 ms interval plus one read, and the read time grows under load, up to the 5 s `ps` cap), while no other confirmed member is alive, leaves that process unconfirmed, and it is left alone with a warning. `daemon run --detach` failure cleanup and `verify` teardown signal only their own unreaped child, never a pid left behind by a child that has already exited.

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

## 0.4.0

### Minor Changes

- 74db101: `cwd` now resolves against the runtime workspace/config root for a project monitor, matching `file-fingerprint`'s existing relative-`cwd`/`globs` resolution: an **absolute** `cwd` is unchanged, a **relative** `cwd` resolves against the workspace root instead of the daemon's own process working directory, and an **omitted** `cwd` now defaults to the workspace root instead of the daemon's own process working directory (a user-level monitor, with no workspace root available, keeps the prior default).

  This closes a portability gap: a scaffolded `MONITOR.md` that relied on an absolute `cwd:` baked in at authoring time broke the moment the project was relocated, cloned elsewhere, or shared to another checkout path. Omitting `cwd` (or writing a relative one) now keeps working, since the runtime resolves the workspace root fresh on every tick from wherever `MONITOR.md` was actually found.

### Patch Changes

- 14f4846: Fix a P1 correctness defect in `command-poll`: excess `stdout`/`stderr` no longer kills the child
  process. `stdout` is streamed and retains only its leading 1 MiB; `stderr` is streamed and retained
  independently of the stdout cap for failure diagnostics. Neither cap ever terminates the command —
  a command producing more than the cap on either stream still runs to its real completion (side
  effects included) and reports its actual exit code, instead of being killed mid-write and having its
  exit status silently fabricated as a truncated success.
- fde6b6a: Adopt core's shared `parseOperationTimeoutMs`/`OPERATION_TIMEOUT_PATTERN` for the `timeout` scope
  field instead of a hand-maintained copy of the default/parse/pattern. Behavior is unchanged except
  that a zero-length `timeout` (`"0s"`, `"0m"`, `"0h"`, `"0d"`) is now rejected — previously it
  silently aborted every execution instantly.
- fde6b6a: Tighten `timeout` scope-field validation via core's hardened `parseOperationTimeoutMs` (issue #304
  review, second round). Two compat-affecting changes: a leading-zero duration (`"01s"`) is now
  **rejected** — previously accepted by the parser even though the JSON Schema `pattern` already
  rejected it, a schema/parser mismatch this closes by tightening the parser to match the schema; and
  a present but non-string `timeout` (e.g. `timeout: 123` or `timeout: null`) is now rejected instead
  of silently falling back to the 30s default like a genuinely omitted field. Also rejects a duration
  exceeding Node's `setTimeout` maximum (`2_147_483_647`ms, ~24.8 days — e.g. `"25d"`), which
  previously would have silently overflowed to a near-instant timer instead of the author's intended
  deadline.
- c4a16fd: Fix `command-poll` timeout handling to terminate the entire process tree, not just the direct
  child. A command that backgrounds a worker via a shell (e.g. `['sh', '-c', 'sleep 30 & wait']`)
  previously left the backgrounded process running — and could hang the observation indefinitely
  waiting on its inherited stdout/stderr — after the shell itself was killed on timeout. Each command
  now runs as the leader of its own process group on POSIX (signaled as a group on timeout) and is
  torn down via `taskkill /T /F` on Windows; timeout resolution no longer waits on stdio stream
  closure, so an orphaned descendant can never hang the call.
- 97b0673: Use the monitor's authored name as a delivered event's title, instead of the source's
  implementation detail. A `command-poll` monitor announced itself with its raw argv as both `title`
  and `summary` — a GitHub poller with a large `jq` program produced a ~400-character headline that
  was entirely its own implementation, on every delivery, while the author's perfectly good `name:`
  appeared nowhere.
  - The runtime now decides an event's `title` at materialization: the monitor's authored `name` when
    present, otherwise the source-provided title unchanged (the documented fallback). Because the
    choice happens once in the core, the hook and channel transports carry the identical headline.
  - The source's own per-object text is not lost — it remains the event `summary`, and the full source
    identity remains on `objectKey` and in `payload` for debugging and querying.
  - Sources that interpolate a **configuration-identity** `objectKey` — `command-poll`'s joined argv
    and `api-poll`'s URL — now bound it with the new `displayObjectKey` helper (unchanged at or below
    60 code units, otherwise a prefix ending in `…`, cut at a grapheme-cluster boundary so truncation
    never emits a lone surrogate or splits a flag/ZWJ sequence). Keyed-collection change detection
    bounds only the monitor-scope half of a `<scope>#<key>` identity, so the informative per-item key
    is always rendered whole. Path-like keys (`file-fingerprint`, `incoming-changes`) are deliberately
    NOT bounded: a path's informative part is its tail, so head-truncation would destroy it; those need
    a path-aware ellipsis, tracked separately. A nameless monitor's fallback title is therefore
    headline-sized for the configuration-identity sources, not universally.
  - Both injecting transports' shared per-event block now renders TWO possible detail lines beneath
    the title: the source's deterministic per-object detail (`DeliveryEventSummary.objectDetail`,
    never digest-replaced — omitted when identical to the title or the body), and, on its own
    additional line, the recipient-visible digest (`DeliveryEventSummary.summary`, an Interpret digest
    when one was produced — omitted when identical to the title, the body, OR the object-detail line).
    This keeps a per-object source's delivery self-sufficient AND preserves a successful Interpret
    summarization: a named multi-object `prose` monitor's delivery names which object moved without
    silently discarding the digest.
  - `api-poll` now redacts the URL in its observation title/summary (userinfo, query, and fragment
    stripped — the same redaction its warning text already used) before bounding it, so a polled URL
    carrying a token cannot leak into durably persisted, agent-delivered text. The exact URL remains on
    `objectKey` and `payload.url`. The same redaction is threaded through `diffKeyedCollection`'s new
    optional `displayScope` parameter, so a keyed-collection observation from a URL-scoped source gets
    the identical protection as the non-collection branch.
  - An ephemeral monitor's explicit `--display-name` now reaches the authored-name signal, so a named
    ephemeral watch headlines with its display name exactly as a persistent monitor's `name:` does —
    including after a daemon restart reconstructs the definition from its durable record. Both this
    and a persistent monitor's frontmatter `name` now reject a whitespace-only value.
  - `events list --format text` passes every source-/author-controlled field (`monitorId`, `title`,
    the `summary` suffix) through a control-safe single-line transform before interpolation: CR/LF and
    Unicode line/paragraph separators collapse to a space, and every other C0/C1 control character
    (DEL and TAB included) is escaped to a visible `\uXXXX` form — a hostile payload can no longer
    forge an extra row or emit a raw terminal escape sequence.
  - `displayObjectKey` and `DeliveryEventSummary.objectDetail` are additive `@agentmonitors/core`
    public API surface (minor bump); `diffKeyedCollection` gains an additive optional sixth parameter,
    `displayScope`. Existing consumers are unaffected.

  See docs/specs/002-runtime-delivery.md §5.4, §9.1 and docs/specs/003-source-plugins.md §2.8.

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

## 0.2.5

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

## 0.2.4

### Patch Changes

- c81e868: Teach the inline pipeline idiom for `command-poll` (003 §11.1)

  `command` remains argv-only (spawned with `shell: false` — no injection surface), but the common
  mistake of writing a shell pipeline as a bare string is now self-correcting: `parseScopeConfig`
  rejects a string `command` with a message that names the supported inline form,
  `['sh', '-c', '<pipeline>']`, and the `init --type command-poll` scaffold documents it in a comment.
  No behavior change for existing argv monitors; this only improves the error and the template.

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

## 0.2.3

### Patch Changes

- Updated dependencies [dfb124a]
- Updated dependencies [07f8cf7]
  - @agentmonitors/core@0.8.0

## 0.2.2

### Patch Changes

- Updated dependencies [5c748a4]
  - @agentmonitors/core@0.7.0
