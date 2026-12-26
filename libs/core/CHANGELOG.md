# @agentmonitors/core

## 0.18.0

### Minor Changes

- 8187478: `doctor` now fails a monitor whose latest observation errored and shows the error. A `command-poll` command that cannot run, times out or is ended by a signal is recorded as `errored` in history, so `monitor explain` reports it. A non-zero exit that still gives a result (`grep` with no match) is not a failure: `doctor` warns and `monitor explain` shows the exit status. A run cancelled by daemon shutdown records nothing. `monitors-directory` now counts monitor files that fail to parse.
- 03fe288: Make wiring a host by hand fail loudly instead of silently:
  - `daemon run --detach` records its socket in `.claude/agentmonitors.local.md`, so `hook deliver` finds it.
  - `hook claim` with an unknown session id exits 1 with `Session not found` instead of printing `null`; `AgentMonitorRuntime.claimDelivery` throws the same error. A host session id is answered with the AgentMon id to use.
  - `session start` and `session end` report a missing or unreadable stdin payload on stderr (stdout and exit code are unchanged), and their help shows the payload.
  - `Session not found` errors point to `agentmonitors session list`, and every `hook` subcommand has a description.

- 54c89c7: A delivered event now says when it is not the latest for its object. If a file is deleted and recreated before the high-urgency deletion is delivered, the agent sees `File deleted` together with `Not the latest: a newer change to the same object is recorded: File created`. Delivery events carry this as the optional `newerEvent` field. Which events are delivered, and when, does not change.
- 26c3d4a: A change made right after `agentmonitors session start` is now delivered. The command waits up to
  5 seconds for each monitor's first baseline, and says on stderr which monitors are still pending or
  failed their first observation. Its stdout and exit status are unchanged.
  `AgentMonitorRuntime.pendingBaselines()` reports the same state to library users.
- 88e0b90: Changes that could not be saved and wait for a retry are now kept by `@agentmonitors/events`. The first open upgrades the database and keeps every waiting retry in order. Each gets a new id, and a retry that had stopped is tried again. Stop daemons of older versions before upgrading: an older process can no longer queue retries in the upgraded database.

  Retry times are now exact instead of rounded up to a second, and `monitor retry rearm` keeps the last error. In `@agentmonitors/core`, `RuntimeStore.attemptMaterializationRetry` replaces `completeMaterializationRetry`, `markMaterializationRetryFailed` and `rearmMaterializationRetry`, and a `dueAt` query returns only each monitor's oldest retry.

- ff6ff18: Make schedule and throttle timing visible. `throttle` still discards changes observed during its
  cooldown; `monitor explain` now says so and reports how many were discarded.
  `monitor test` on a cron-scheduled monitor shows the next fire time and reports no observation when
  it is not due (`--ignore-schedule` previews the source anyway). `init --type schedule` prints a `verify` command that runs and no longer hardcodes a
  label. Core adds `forecastCronCadence`.
- f579589: A monitor with an unknown source is now skipped instead of stopping every monitor in the workspace. `daemon once` lists every monitor file the tick drops, with its reason, and `daemon status` reports when the last tick failed or skipped monitors.
- 27bc752: `AgentMonitorRuntime` gains `close()`, which closes its workspace database, so one process can host a workspace and later let it go. The daemon now closes its database when it stops.

### Patch Changes

- 61ca2d1: Decide debounce, throttle and rollup timing with the shared rules in the new `@agentmonitors/events` package, which core now depends on. Delivery timing and stored data do not change.
- e920a19: `doctor` verdicts and hints match what it found. The verdict mentions warnings only when a check warns, and names monitors that may never fire. Advisory `Warning:` checks have status `warn` (previously `idle`; the exit code is unchanged). Projects that are not enabled are told to enable monitoring first instead of being promised an automatic daemon start. Missing Codex hooks in a workspace that uses Codex are a warning that names `agentmonitors init --host codex`. `last-observed` shows the time of an errored run.
- 9bf299b: A slow or hanging monitor no longer delays the others. A tick now evaluates up to eight monitors at the same time, and `daemon run` starts its next check without waiting for a source that has not answered. Cron monitors keep their minute, and rollup windows and debounce deadlines are met, even while the monitor's own source is slow. A source is never called again while its previous call is still open.

  A refresh can no longer bring back the hook-state directory of an ended session that `verify` just removed.

- 61a26a9: The `normal`/`low` hook reminder now suggests `events ack` with `--event-ids <ids>`, to be filled in from the listing it asks for first. The old command also acknowledged unread events of other urgency bands and any that arrived after the agent listed them. `monitor explain` and `hook deliver --debug` now suggest `--event-ids` too.
- 5cc4354: `verify` now fails in a workspace that is not enabled, says which delivery lifecycle a pass proved
  (and what an ordinary turn delivers for `normal`/`low` monitors), labels the delivered text as a
  sample, and removes the directories it created. The runtime no longer recreates the hook-state file
  of a dormant session after it has been removed, recreates any other session's removed directory, and
  no longer lets one session's failed refresh leave other sessions stale.
- Updated dependencies [94484d7]
  - @agentmonitors/events@0.1.0

## 0.17.0

### Minor Changes

- 6ccf217: Start poll debounce and high-urgency delivery windows when the source returns, preserving the acquisition time across restarts and retries.

  Expose the recorded acquisition time in machine-readable event output.

- fbebde6: `api-poll` now honours UTF-8 and UTF-16 byte-order marks, decodes a response that is not valid UTF-8 with its declared charset, and detects changes between integers above 2^53, including distinct large collection ids. Core adds `parseJsonExactIntegers`. A collection keyed by a very large id now reports that id's exact digits in its object key.
- 94bdbe8: The Claude Code channel opens the session transcript before reserving work. Once the channel prepares a delivery, it attempts the send even if the transcript is lost. The send and confirmation share a five-second deadline. The channel commits monitor claims when it finds the host's channel-origin user entry for the exact configured host server identity and the push's `delivery_id`. The shipped plugin configures its plugin-qualified identity explicitly. An unconfirmed push leaves monitor work eligible for installed hooks and stops delivery through that channel process. Claude's `session start` and `hook deliver` handlers supply the transcript path.

  `doctor` reports the channel route and counts a channel as listening while the route is confirmed. If a previously confirmed process loses its transcript, `doctor` calls for a restart. `verify` reports the route as unavailable if it cannot read the registry or a channel record and has no readable confirmation.

  `@agentmonitors/core` adds `scanClaudeTranscriptForChannelPush`, `isClaudeTranscriptPathForSession`, `isChannelDeliveryId`, and `CHANNEL_DELIVERY_ID_META_KEY` for matching Claude Code transcript evidence.

- 07ac70e: Add `codexAdapter`, a built-in host adapter for Codex sessions that maps the lifecycle hooks Codex fires and shares the hook-state path rules with the Claude Code adapter. Sessions can now carry a verified `TransportBinding` (control socket and thread id) that survives restarts and is cleared when the workspace changes or the binding is invalidated. Monitors accept a `wake-on-delivery` frontmatter boolean (default `false`); each materialized event records the value from the monitor revision that produced it. Adapter lifecycle maps may now omit points a host does not provide.
- 354cf6e: Failing `command-poll` commands are now visible. `monitor test` shows the exit status and output and exits non-zero when the command fails, `doctor` no longer passes a monitor whose command is failing, `validate` warns about shell syntax in the argv, and the default scaffold now runs `ls`, which works in any directory.
- ccc02dc: The runtime now orders explicit session registration against explicit session end itself. `OpenSessionInput.registeredAt` and the new `endedAt` argument of `closeSession` carry host times; an ended session (`AgentSessionRecord.endedAt`) reopens only for a registration later than its end, an open without `registeredAt` never reopens it, and an end older than the latest registration is ignored. Delivery activity now returns a dormant session to `active`, but never an ended one. Schema migration 5 adds the two time columns; older releases refuse the migrated database.
- 49d232b: Make daemon lifecycle visible. Enabling a project now names a daemon still running for it on the
  old socket (`daemon run` refuses when it has the same database open), a monitor interval the
  daemon's poll cannot meet is reported by `daemon run` and
  `doctor` (`doctorReport` accepts `pollMs` and reports `pollLimit`), and `daemon stop` with nothing
  running prints `No daemon running.` and exits 0.
- 8e4d666: Add `daemon once --force` for testing monitors without waiting: it observes monitors that are not yet due and releases held debounce batches on the same tick. `AgentMonitorRuntime.tick()` accepts a new optional `RuntimeTickOptions` argument with `force`.
- e8c644c: `events ack` without `--event-ids` now clears every event `events list --unread` shows, including superseded ones.
  `hook deliver --debug` no longer reports work it just delivered as held.
  A high-urgency `command-poll` or `api-poll` delivery with no diff now includes the new value (`DeliveryEventSummary.currentValue`), capped at 4096 characters and rendered with each line prefixed `| `.
- a35a733: Add direct session messages with optional required acknowledgement. Unacknowledged messages can
  resurface on a configurable schedule and remain visible as needs-attention when the budget is spent.
- 03b4d20: `events list` and `events ack` now fail for an unknown session id, and `events ack` fails, acknowledging nothing, when `--event-ids` names events that are not the session's. `events ack` reports how many events it acknowledged, and `acknowledgeSession` returns that count.
- 4835da7: Expose the versioned source-neutral external-event envelope and its JSON value types, strict
  validator, semantic identity helpers, immutable limits, and structured validation errors.
  The validator returns canonical JSON; general encoding remains internal. The v1 schema is
  an additive interoperability contract; durable receipt and runtime ingestion APIs remain target behavior.
- 0e1d8a2: Add `RuntimeStore.externalEventReceiptStatus()` and `RuntimeStore.externalObjectSequence()` for
  exact-workspace, read-only lookups. Both refuse corrupt stored rows. The sequence query returns a
  validated `ExternalObjectSequenceRecord` from one SQLite snapshot.
  The shared receipt decoder checks stored UTF-8 bytes and ULID fields before returning a record
  or using it for acceptance.
- f354da1: Workspace database migration 4 adds storage for external event receipts and per-object sequence
  high-water marks. Both tables and their unique indexes commit together with the migration record.
  Existing workspace data is preserved, and source checkpoints remain independent of receipt storage.

  External envelope identifiers now require well-formed Unicode so SQLite preserves receipt and
  sequence keys exactly. Lone surrogates in an identifier return `invalid_envelope`.

- a9c4754: Add `RuntimeStore.withExternalEventReceipt()` and its public types. It commits an external event's
  receipt, object-sequence mark, and synchronous durable work together. Replays return the stored
  receipt, conflicting identities leave storage unchanged, and stale sequences skip durable work.
  Sequence marks must agree with their associated receipt or a live enclosing reservation. Receipt
  reads reject invalid SQLite numeric values, and matching replays verify the stored envelope fields.
- bd540fe: Listing or acknowledging a session’s events now counts as that session’s activity, so a headless consumer that polls its own session no longer goes dormant and lets the daemon stop. `session open` notes the inactivity bound on stderr. Core exports `DEFAULT_SESSION_DORMANCY_MS`.
- 71d6428: Record durable counts for accepted notify work discarded when an ephemeral monitor is cancelled or its session retires. Show terminal dispositions in doctor and monitor explain after restart.

  Serialize notify admission with declaration and owner retirement so outstanding observations cannot recreate held work. Keep existing holds visible in diagnostics even beside an older disposition.

- 88162f9: Return unacknowledged claims to pending after a restart-safe claim TTL, defaulting to 30 minutes. Configure the shipped runtime with claim-ttl-ms in the workspace coordination file, or use RuntimeStore's claimTtlMs constructor option. Preserve first-surfaced history, recipient cursors and independent delivery reservations.

  Keep lifecycle coordination independent of unapplied claim policy, and resolve offline history policy from its storage workspace without changing audit query scope.

  Preserve the complete claim policy field line, including whitespace, across coordination rewrites.

- e990339: Suspend a session's ephemeral watches when its host process is gone, on verified host surfaces only. A resume of the same session re-arms the watches; a suspension that is never resumed expires after 7 days, and `session list` and `doctor` show the expiry. The verified-surface list is empty today, so no session is suspended yet, and every session whose liveness cannot be verified keeps the existing 30-minute inactivity retirement. `doctor` warns when a suspended session shows activity. `AgentSessionStatus` gains `suspended`, `RuntimeStatus` gains `suspendedSessions`, `HostProcessEvidence` gains an optional `surface`, `HeldNotifyBarrier` gains `owner-suspended`, and the runtime gains a `hostLiveness` option. This is schema version 7.
- d8b84f8: Record host-process evidence on Claude Code sessions. The `SessionStart` hook stores the identity of the session's host process, or `unknown` with a reason, in a new schema migration. Detection stays off for every Claude surface until it is verified, so sessions record `unknown` and session lifecycle is unchanged. `session list` shows the evidence, and `@agentmonitors/core` exports `detectHostProcess`, `hostProcessLiveness`, `readHostAncestryEntry`, `detectClaudeCodeHostProcess`, `claudeCodeSurface` and the `HostAncestryEntry`, `HostAncestryLookup`, `HostAncestryReader`, `HostArgumentsReader`, `HostProcessEvidence`, `HostProcessLiveness`, `HostProcessSignature` and `ClaudeCodeSurface` types. The migration is schema version 6.
- a333d93: Use a top-level `cadence` block to configure an interval or cron for any source. Existing
  `watch.interval` and legacy schedule settings continue to work.

  The runtime coordinates acquisition across processes and tracks a separate cadence for each
  source scope a monitor selects. Pull-driven watchers stop when their target is edited or removed.
  Pull-driven plugins can declare `watchMode: 'pull'` to use the monitor's cadence. Existing push
  plugins continue delivering events from `watch()` as they arrive and can declare `watchMode: 'push'`
  explicitly. IANA timezone validation applies to every source that declares a `timezone` property.
  On upgrade, older observation timestamps preserve the full first interval before the next source call.

- 643286b: Deliver settled high-urgency work into verified Codex lead sessions during an active turn. Reserve work through the shared delivery lifecycle so failed pushes leave monitor events available to hooks. Doctor reports Codex control binding status, and reservations carry their expiry and the wake permission of the entire batch.
- 4f5ec0d: Remove the legacy `agentmonitors inbox` command and core inbox APIs. With the daemon running,
  find your session ID with `agentmonitors session list`, then use
  `agentmonitors events list --session <id> --unread` to review pending deliveries and
  `agentmonitors events ack --session <id> --event-ids <ids>` to acknowledge selected events.

  Core consumers can import `RuntimeDb` for the return type of `createDb`. On upgrade, rows written
  through the former `InboxService` API stay in the database in `legacy_inbox_items`, including
  their acknowledgement timestamps. Open the upgraded database in SQLite to read them:

  ```sql
  SELECT * FROM legacy_inbox_items;
  ```

  If a table, index, or view already uses the reserved name `legacy_inbox_items`, the upgrade
  reports the database path and each conflicting name and type. Rename or recreate each
  conflicting object under a different name, preserving any dependents, then reopen the database.

- 747d8e8: Remove exports that nothing in Agent Monitors uses: `createImmediateNotifier`, `createDebounceNotifier`, `createThrottleNotifier`, `Notifier`, `NotifyCallback`, `fingerprintText`, `SessionEventFilter`, `schedulingDefaults.fileFingerprintPollMs` and `schedulingDefaults.apiPollMs`.

  The runtime applies `notify` timing itself and stores held work, so the in-memory notifiers have no replacement. To query events, use `EventQuery`. A source's own default gives its poll cadence.

  The CLI package description no longer mentions the removed inbox command.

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

- fc877a5: `validate`, `scan` and `doctor` now warn about unknown or misspelled frontmatter and `watch` keys. A `schedule` monitor with neither a cron expression nor an explicit interval is now rejected; add `cadence: { cron: "..." }` or `cadence: { interval: "..." }`. A cron expression that can never fire is rejected. `init <name> --enable-only` now exits non-zero.

### Patch Changes

- fbebde6: Resume a monitor whose daemon was killed while starting a poll, even when its process ID is in use again. This also recovers monitors that an earlier version left stopped.
- d95bbb9: Commit delivery bookkeeping atomically, including the deadline clear for a presented truncated post.
  Count net-suppressed projections separately in doctor and monitor explain for sessions whose current role is lead.
  Doctor marks delivery counts unavailable when an older daemon omits the suppressed count.
- fbebde6: Keep monitors running when the system clock steps back. Polls, held events, throttle windows, retries and high-urgency deliveries no longer wait for the clock to catch up. The newest state is still delivered last, even when it was observed at an earlier clock time or by a slow poll.
- e964ce0: Support Codex hook session registration and advisory delivery.
- fbebde6: Committing a delivery no longer fails when one of its events was retracted while it was in flight, so the other events are not delivered a second time. If the retracted event was the only one shown for its object, the older events for that object are delivered next.
- 69febbf: Allow delivery eligibility to use an injected decision clock while keeping reservation expiry on wall time.
- fbebde6: Compute each delivered diff from what the session was last shown, so a delivery never repeats a change the session has already seen, `incremental` monitors show each single step, and a revert is shown as a revert.
- e023a28: `doctor` and `monitor explain` no longer interfere with a running daemon tick when a monitor holds work under `notify`. `doctor` could make the tick's database writes fail with "This database connection is busy executing a query", and both commands could report a valid definition as rejected.
- 2983eb9: Record a tick whose retry drain completes retained work as `triggered` in monitor history. The tick's single history row now counts the drained events in `emitted`, so `agentmonitors monitor history` shows that a retried event was eventually emitted instead of `no-change`. When the source matched no files or rebaselined on that tick, the row keeps that outcome as `sourceOutcome`, and `agentmonitors monitor explain` still reports it.
- 258a26d: `monitor explain` no longer reports a recorded loss or a retry-drain report as a failed source call. Right after a terminal retry is skipped, after a span whose only observations a hold refused, after a failed retry attempt, or while a monitor is paused behind a terminal retry, the Observation stage now says which stage owns the row, and the verdict falls on Materialization. Materialization's retained-work reasons end with the oldest retry's last error. A genuine source failure still fails the Observation stage.
- f235e53: `monitor explain` reports rows suppressed by the net collapse under their own `netSuppressed`
  delivery count instead of folding them into `claimed` or `acknowledged`, so the counts match what
  a session was actually shown. The net collapse no longer marks rows an earlier claim already
  surfaced as suppressed when a later recap folds them into a newer endpoint; those rows stay
  unread until acknowledged. A recap that re-shows an already-claimed endpoint keeps its delta
  instead of rendering it with no diff.
- fbebde6: Store a held high-urgency event before a newer event from the same monitor. On a monitor with an urgency range such as `normal..high` and no `notify`, a deleted and quickly recreated file is no longer recorded as deleted last.
- fbebde6: A hook-state file that cannot be written no longer makes a claim disappear or stops the daemon from updating other sessions. The claim is returned as usual, and the failure is reported as a process warning.
- 53a532e: Isolate daemon monitor discovery, definition revalidation, and channel binding lookups in child processes. Progress keeps healthy discovery running, and stalled children release their live slots without blocking unrelated directories. Fresh channel heartbeats with unresolved bindings remain eligible for protection. The runtime revalidates the definition after arming a source reservation, preserves cadence on refused starts, and retries pull watchers at their next eligible minute.

  Filesystem lookup deadlines use elapsed time independently of monitor scheduling. Established pull watchers keep their execution snapshot and wait for notify reconciliation before pulling under an edited policy. They recheck with exponential backoff so they can resume after a reverted edit without waiting for a tick.

- fbebde6: `payload.transform` with `language: jq` now works in the CLI and the published core package. Before, every expression was rejected as malformed and the monitor never ran.
- fbebde6: A session with more than about 32,000 pending events can claim and acknowledge them again instead of failing with `too many SQL variables`. Schema migration 10 adds an index so delivering a large backlog stays fast; older releases refuse the migrated database.
- 30b9416: Stop a still-running older release from overwriting events committed by a newer one. CLI 0.9 through 0.11 (core 0.11 through 0.13) lose their SQLite locks after opening the workspace database. Once the database is upgraded, their writes, and those of any tool built with SQLite 3.49 or older, fail with a message to restart on the newer release. Stop older daemons before upgrading. `daemon once` also keeps its database locks when a monitor's globs match the database file.
- 2d023f5: A recipient's per-object cursor no longer moves backward when a claim surfaces only events older than one it was already shown, such as a normal event claimed after a newer high event or a recap of older unread rows. The next delta now always starts from the newest event the recipient has seen. A repeat claim keeps the projection's first claim time and updates only the last-claim fields. Existing databases gain two cursor columns on open, filled from each cursor's baseline event.
- a35a733: Prioritize due posts in bounded recaps and recover committed post IDs after interrupted replies with workspace-scoped request keys.

  Keep post retries on the original workspace and daemon endpoint, including when the recipient moves.

- a35a733: Keep direct posts eligible when a bounded recap omits them. Return the committed event ID and warn separately when hook-state refresh fails.
- 7b978c6: High-urgency interrupts no longer become eligible before their full settle window has elapsed since the recorded observation time; they may become eligible up to a second later than before.
- e375797: Scope reminder diagnostics to the requested workspace while retaining global events.
  Explain and doctor require live workspace confirmation and request a daemon restart when it is
  unavailable. If the initial request is sent and the selected daemon does not reply, both commands
  exit with a connection error. Hook debug reports workspace and global events without delaying
  delivery output.
- 53a532e: Reject FIFO monitor files without waiting for a writer.
- 5d9bc19: The daemon's restart sweep is now safe when another daemon writes the same command journal at the same time. It no longer kills a daemon that registered after the sweep started, and it no longer loses or orphans recorded command PIDs when two sweeps overlap. A daemon started in the background from inside a monitor command is no longer killed when the daemon that ran the command restarts.
- 8b74209: The daemon's restart sweep no longer reports a SIGKILLed leftover command as failed when the process simply had not run yet to act on the signal. It re-reads targets that still look running, within a single 2-second budget for the whole sweep, before recording the outcome.
- 87ee701: Keep attempting the pending materialization retries of a cancelled or reaped ephemeral monitor. Before, they were never attempted again and `monitor retry` refused them, so `doctor` failed permanently. The events they produce are delivered to the declaring session, or only recorded if that session has ended or expired. A retry that keeps failing becomes terminal and is reported once, so `agentmonitors monitor retry rearm|skip` can clear it.
- afc9a6f: Apply workspace scope to both events and recipients in monitor explain and doctor delivery diagnostics.
- 8c2e8b1: Report malformed persisted notify state with its monitor and workspace. `doctor` keeps reporting valid held batches alongside the diagnostic, and `monitor explain` reports a failure at the notify stage. The stored state stays intact. Event tag filters require exact membership in a valid JSON string array.

  Isolate malformed notify state to its owner during inactivity retirement. Delivery can claim valid siblings when an event has malformed tags, and `doctor` reports the affected event in its workspace diagnostics.

  Report malformed tags on individual history results and acknowledge unread projections independently of tag decoding. Preserve the chosen event set when committing a reservation. Keep persisted history visible in `monitor explain` and continue sibling work when a later notify read encounters corruption.

  Drain eligible outbox retries before refusing malformed notify state. Validate held observations and their captured monitor before replacing a batch with a retirement receipt.

- fbebde6: Sessions closed before upgrading now report the time they ended instead of a date in January 1970, and an older registration no longer reopens them. Schema migration 9 repairs databases that already stored the wrong value.
- 1c89cb9: Run channel delivery through a shared driver that sizes each reservation and commits only after host confirmation.
  Allow strict-cap transports to reserve selected events. Report an uncertain channel commit result.
  Apply direct-post eligibility before choosing a delivery. Measure standalone reminders before leasing them and decline the lease if the claim changes.
  Keep idle channel sessions active and preserve delivery with older running daemons. Include the pending-work marker on a reminder when it fits.
- a35a733: Reject conflicting post keys, prevent duplicate presentation of a post offer after a restart, and preserve the claim timing of monitor events omitted from a recap. Keep truncated posts available in unread history and stop resurfacing them after successful output.
- cdbae7e: A session that is used or resumed while a daemon tick is retiring it, for inactivity or for an expired suspension, now keeps its ephemeral monitors and their held notify work. The suspension and expiry rules for held work are inert until a Claude Code host surface is verified (#831); no released build suspends a session today.
- fbebde6: Stop showing a partial diff when an object's first change and a later one arrive before a delivery. The delivery now carries no diff in that case, instead of one that leaves out the first change.
- 0558f3d: Monitor validation messages now name fields by their YAML path, echo short offending values, suggest a fix for type mismatches, and report YAML syntax errors with file, line, column and reason. `validate` also lists each invalid monitor's file path.
- e840d56: `verify` now writes a scratch file that matches the monitor's globs (for example `agentmonitors-verify-<token>.config.ts` for `*.config.ts`), says where it will write before it starts, and fails at once when no matching path can be derived. After upgrading, restart a running workspace daemon.
- fbebde6: Stop the watchers that `watchMonitors()` already started when it rejects part-way, for example on an unknown source. A later call can then watch the same monitors.
- 57d97bd: Store new command lives and sweep receipts in the workspace database. Reconcile legacy command lives in place through their original journal.
- 921a16e: Version workspace database schemas and commit each numbered upgrade atomically with its version. Refuse databases newer than the supported schema version.
- 49e54f1: Limit explicit-ID event retraction to the requesting workspace and global events when a workspace is supplied. Events in other workspaces are preserved and excluded from the removal count.
- f78b887: Security: parse monitor frontmatter only as YAML. A monitor file whose opening line names another language, including JSON, is rejected instead of being evaluated. Upgrade before opening sessions in repositories you don't trust.

## 0.16.0

### Minor Changes

- a66ccec: Report held debounce and rollup observations in monitor explain and doctor even
  when the current definition is rejected. Include counts, stored pacing and repair
  guidance, and keep downstream stages pending while earlier work awaits release.

  Distinguish definition rejection, source availability, owner inactivity and
  retired declarations with an additive release-barrier field derived from tick's
  read-only predicates. Describe retained retry and captured-data prerequisites
  without promising that an overdue batch must flush on the next tick.

### Patch Changes

- f01f2da: Keep net-collapse claims aligned with the rendered delivery. A high-urgency interrupt leaves
  newer normal versions of the same object pending, while independent monitor reminders still
  coalesce. Recaps claim only the net groups represented within their event limit, preserving
  unseen work for later delivery and across restarts.
- 3a00022: Reap orphaned command processes on macOS after a daemon restart using kernel environment evidence, with the same boot, ownership and process identity checks as Linux. Argument text never proves ownership. Batch discovery and signal verification through one asynchronous stock `/usr/bin/osascript -l JavaScript` helper per sweep, and batch terminal checks and durable receipt writes to keep startup bounded. No Homebrew tools or native addons are required.

  Use Foundation-owned buffers to call sysctl without developer tools. Record conservative abstentions with reasons when the helper is unavailable or a process environment cannot be read. Treat empty or padded argv entries, process-title rewrites and an unproven envp boundary as per-PID unreadability rather than silently reporting the process unmarked.

  Skip only the exact all-NUL executable-path alignment established by XNU for 64-bit macOS; any extra NUL still makes an empty first argument unreadable. Treat synchronous helper startup failures, including argument/environment size exhaustion, as unavailable evidence with a reason. Bound each parse to sysctl's returned byte count so shorter replies cannot inherit ownership evidence from a previous PID's buffer.

- 4249d1f: Refuse non-regular command life tokens promptly before execution and recover command admission after a failed journal commit, preserving committed ownership and unrelated replacement files.
- c425397: Retain command group attribution discovered at the restart sweep limit and confirm empty
  nonce-only lives before retiring them, preserving accountability for late descendants.
- 4249d1f: Reap orphaned stock macOS shell and curl commands after a daemon restart using each process's own inherited, journaled vnode. Preserve fail-closed ownership checks, watchdog bounds, and authored-command resource limits.
- e1331c8: Identify watchdog roles in command ownership evidence. Preserve a command group's watchdog when restart cleanup cannot verify a group member. Record why the group bound remains active and retain per-process ownership checks for fully verified cleanup.

  Keep per-process cleanup for groups without verified watchdogs, reconcile late forks beside terminal identities, and bound restart terminal scans and durable receipt writes.

  Commit preservation decisions before awaiting unrelated terminal evidence, keeping receipt writes bounded. Persist invalid stored PID diagnostics before further identity queries.

  Keep blocking receipt writes after every signal has used the final identity snapshot, before terminal queries begin.

## 0.15.0

### Minor Changes

- 17e29aa: Add `agentmonitors monitor retry rearm <monitorId> <retryId>` and `agentmonitors monitor retry skip <monitorId> <retryId> [--reason <text>]` to get a monitor stopped by a terminal materialization retry moving again. Re-arm returns the retry to automatic retry; once it completes, the monitor takes newer input in order. Skip records the retry's observation as an outstanding loss, like any other dropped observation, with the retry's last error followed by `Retry skipped after <n> failed attempts[: <reason>].`; `doctor` and `monitor explain` report it until a later event for the same object supersedes it, and the monitor resumes. Both name the retry as `monitor explain` and `doctor` list it, refuse a retry that is not terminal, and work through the daemon or, with no daemon running, directly against the workspace's store. A daemon that received the request but did not reply is reported as an unknown outcome, never repaired a second time from the CLI. A skip's `--reason` is at most 200 characters.

  When the retry's observation is a `verify` scratch artifact whose cleanup has taken effect, either command removes the retry as verify-artifact cleanup instead: no loss is recorded, `rearm` does not re-arm it, and the monitor resumes. The command says so, and its JSON output carries `outcome: "verify-artifact-cleanup"` (otherwise `"rearmed"` or `"skipped"`).

  The tick report, the `monitor explain` materialization reason and the `doctor` remediation for a stopped monitor now name both commands.

  Core adds `AgentMonitorRuntime.rearmMaterializationRetry()` and `skipMaterializationRetry()`, which return a `MaterializationRetryRepairResult` (`outcome`, a `MaterializationRetryRepairOutcome`, and the retry's safe metadata), with the `MaterializationRetryRepairInput` and `MaterializationRetrySkipInput` input types and the `MATERIALIZATION_RETRY_SKIP_REASON_MAX_LENGTH` bound.

- 74543ad: Reconcile orphaned command-poll processes when the daemon starts on Linux, and record conservative ownership abstentions on macOS. Persist command ownership before spawning, verify boot and process identity before cleanup, and retain diagnostics for reaped processes and conservative abstentions, including detached descendants that keep their ownership marks.

  Identify unreadable ownership marks by PID without attributing those processes to a command, and preserve those discovery abstentions before later identity queries.
  Do not reclassify an already confirmed terminal incarnation as new unreadable work; reused identifiers with different process identities remain subject to discovery.

  Require actual environment evidence for ownership: macOS system process listings mix argv and environment, so the shipped reader leaves same-user processes untouched with an explicit unproven-ownership reason. Linux retains environment-only ownership checks. A zombie/dead owner no longer suppresses reconciliation, and unavailable owner-state evidence withholds cleanup. Ownership queries are restricted to requested PIDs without per-survivor host-wide environment scans.

  Record unchanged per-PID ownership uncertainty once and stop discovery when no signal was sent and no target was observed vanishing.

  Apply one disappearance rule during initial discovery, gone batching, anchor confirmation, the signal gate and delivery ESRCH: retain the life and group suspicion and allow bounded rediscovery for marked late forks through the existing boot, mark and start-time gates. Remember a marked anchor's group before confirmation can lose it. Retire ownership only after fresh readable absence of its nonce, recorded group members and occupied recorded PIDs. Keep PID-only occupancy as a numeric suspicion during admission and restart, including reuse in another group, with no signal authority.

  Retain original-group suspicion after direct-child exit so unmarked survivors receive conservative abstentions without numeric group signal authority. Continue verified late-fork cleanup despite unrelated unreadable ownership, preserving incomplete receipts and retryable lives.

  Deduplicate unchanged unreadable-PID abstentions across post-signal snapshots. Retain original-group suspicion after a confirmed parent reap across journal reopenings, and retire the life only after no group member remains.

  Batch gone-PID restart accounting and retire empty group hints at subsequent command admissions so completed commands do not accumulate unbounded restart work. Preserve possible-survivor suspicions and the life nonce for detached marked work when retiring empty hints. A hint refreshed during an admission read remains retained until a later snapshot confirms it empty; unrelated bookkeeping does not block empty-hint retirement. Persist newly discovered marked groups before signalling their anchors, retaining unmarked-survivor abstentions across journal reopenings. Keep distinct unreadable PIDs and changed uncertainty reasons as separate diagnostic outcomes.

- 17e29aa: Preserve the retry workspace in repair commands printed by explain and runtime diagnostics so pasted commands address the reported retry from any directory. Share the POSIX shell argument helpers between core diagnostics and CLI suggestions, including paths with quotes and shell metacharacters.

  Place repair flags before `--` and monitor/retry IDs after it in explain, runtime diagnostics, and doctor suggestions so monitors whose names begin with `-` can be repaired by pasting the printed commands.

  Apply the same option terminator to every follow-up explain/history hint printed by retry repairs and doctor, including dropped observations, pending retries and orphan retained work. Core and CLI share an internal monitor command builder that owns shell quoting and flag/ID ordering without adding a public API or changing runtime repair diagnostic text.

### Patch Changes

- f071830: Bundle the CEL parser and its dependencies into the published build instead of installing them separately. A fresh install of `@agentmonitors/core` no longer pulls in `lodash-es@4.17.21` (GHSA-r5fr-rjxr-66jc) through `cel-js` and `chevrotain`. The bundled packages' license notices ship in `THIRD_PARTY_NOTICES.md`. CEL behavior is unchanged.

  Keep live advisory coverage for the exact bundled package versions by deriving actual bundled inputs from fresh build metafiles and checking their exact versions against the workspace lockfile, including default-inlined imports and injected shims. Production and bundled code share the same scoped, expiring advisory exceptions.

- 85cce73: Upgrade glob to 14.0.6 to fix moderate glob cancellation and minimatch pattern amplification advisories. Preserve monitor discovery and file-fingerprint matching for existing patterns, including directory filtering and default dotfile exclusion.
- 17e29aa: Wake a paused watcher when its host synchronously re-arms or skips terminal work from onError. Release the repair wait when the host callback throws, as well as on wake, timeout and watcher shutdown.

## 0.14.0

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

- 65351d0: Bound monitor files to 1 MiB through shared bounded reads in direct parsing and production scans, tags to 256 entries, and derive rules to 128 before element validation. Exported collection schemas now preprocess admission, and parse errors optionally carry INPUT_LIMIT_EXCEEDED. Bound daemon requests to 1 MiB, 1000 entries per collection, 10000 values, and depth 32 before schema validation or runtime mutation. Rejected requests return a structured wire error without affecting existing sessions.

  Integrate with Zod 4 while retaining native Shape rejection. Admission errors use only own envelope IDs, decoded traversal avoids copying container values, and raw-frame diagnostics describe bytes before decoding.

  Keep validation hints within the monitor read budget, including files that grow or are replaced after discovery, and expose the existing bounded synchronous reader for diagnostic consumers. Reject Promise and other non-array collection declarations before async preprocessing can unwrap them; preserve raw-array admission and ordinary type diagnostics.

- d30c9a1: Complete retained work before taking newer source input. A monitor whose observations are waiting in the retry outbox now retries them, oldest first, before its source is called again or a watcher pulls its next batch, so events are never materialized out of order. While a retry fails or backs off the monitor pauses and says so: each failed attempt is reported as an errored observation with an `errored` history row, a backing-off retry shows up as a skipped monitor with its next attempt time, and a retry that has stopped after its last attempt is reported on every tick until it is re-armed. Retained work left from before a restart drains first, in its original order, exactly once. Held notify work also waits behind retained work. Sessions now record their position in the event order when they are first registered (a new nullable `agent_sessions.registration_sequence` column, added on open), and a retry that completes late is delivered only to sessions that existed when its observation was accepted, even when a session was opened in the same second.
- 57e2878: Add a bounded durable outbox for retrying failed observation materialization.

  Reject values that JSON would silently normalize, including negative zero and customized observation timestamps, before persisting any retry batch member.

  Reject proxy envelopes and proxy prototypes before traps run, using intrinsic Date detection; validate route data before invoking property reads.

  Reject detectable intrinsic built-ins even after their prototypes are replaced. Document the caller-owned plain-data domain and the limits of detecting unobservable private state.

- 36307ad: Verify a process's identity immediately before every cleanup signal. Core adds `sendVerifiedSignal` and `readProcessTable`: a target is signalled only while its spawned child is still unreaped, when a recorded process (pid and start time, read from `/proc` on Linux or `/bin/ps` on macOS) is still present, or, for a process group, while the group can be shown to be the same one (a member confirmed earlier is still in it). Otherwise the signal is withheld and a warning names what was left alone and why.

  `sendVerifiedSignal` also accepts `trackMembership` (`GroupMembershipTracking`): after a step signals a process group, the gate keeps reading the group's membership every 250 ms, one read at a time, until the next step starts, so a member that forks a process and later exits passes the group on to it. Tracking stops on an empty group, on lost continuity, at `untilMs`, or when its abort signal fires, and its timers never keep the process alive.

  `command-poll` timeouts still escalate from SIGTERM to SIGKILL across the command's process group, including processes the command forks after the SIGTERM step, processes a member that ignores SIGTERM forks during the grace period before exiting, and commands that exit while the SIGTERM step is checking the group. The SIGKILL follow-up now skips a group that has emptied, and leaves a group alone, with a warning, only when none of its current members was ever confirmed as part of it or the process table cannot be read. One case still escapes the timeout's bound: after the command itself has exited, a member that forks a process and exits between two consecutive readings (within one 250 ms interval plus one read, and the read time grows under load, up to the 5 s `ps` cap), while no other confirmed member is alive, leaves that process unconfirmed, and it is left alone with a warning. `daemon run --detach` failure cleanup and `verify` teardown signal only their own unreaped child, never a pid left behind by a child that has already exited.

- 587d0a9: Expose workspace-isolated retry metadata in core explain and doctor reports, retaining actionable summaries for missing, invalid and ambiguous monitor definitions without exposing captured observations.
- caa2452: Add bounded retry backoff, terminal re-arm, summary, and atomic completion operations. Completion owns synchronous event materialization rather than accepting callbacks, rejects terminal work until rearmed, and preserves retained work on failure. Expose typed lifecycle errors, keep retry diagnostics single-line, and round persisted deadlines upward so delays never shorten.
- 7265259: Editing a monitor no longer leaves any doubt about already-pending events: they are delivered with
  the urgency, title and body they were observed under, and this is now covered by tests and stated in
  the delivery spec. `monitor explain` also reports how many pending events predate the monitor's
  current definition (urgency, body, name, source configuration, shape, payload or baseline strategy changed since they were observed), and
  `MonitorEventRecord` gains an optional `definitionFingerprint` field.
- ae08f21: Upgrade direct validation to patched Zod 4 and raise MCP SDK and TOON dependency floors. Exported schema objects now use Zod 4 schema types; parsed monitor fields and authored validation messages retain their contracts. Preserve historical Shape admission by rejecting Date (including YAML timestamps), Map, Set, and objects with callable then/catch before normalization or promise assimilation; synchronous and asynchronous validation return failures for these inputs while retaining other object controls; the exported Shape validator uses a preprocessing pipe with unchanged authored input and parsed output types. The MCP SDK v3 compatibility path and external cel-js lodash dependency remain separately documented security limitations.
- 1cbef80: Existing monitors with config rejected by their source schema now stop observing intentionally. Runtime ticks and continuous watcher startup validate before source effects; daemon output, monitor explain and doctor show the same diagnostic as validate. Correct the reported config to resume using the retained source baseline and pending notify work, including after restart.

  Tick `skippedMonitors` entries now include either `validationError` for invalid config or `nextDueAt` for a valid monitor that is not yet due. Consumers must check which field is present before reading a due time.

  Source-config validation uses a private schema copy so valid frozen source schemas work without mutation. Validator setup/evaluation exceptions now reject only the affected monitor with an explicit diagnostic, allowing healthy siblings, tick cleanup and watcher startup to proceed. Baselines, cursors and pending notify work are retained until the schema is corrected.

- d1649cf: Keep `verify --use-workspace-daemon` scratch files out of later sessions after any delay, restart or config repair.

  The run now registers exact ownership of its scratch file with the workspace daemon before creating it. Once the run finishes, or its session ends or is reaped, the daemon retracts the verified monitor's events for that file and drops that monitor's later observations of it, including held work and retained retries, with no expiry. A dropped retry never pauses the monitor, and a dropped scratch file never makes `doctor` keep reporting an observation a hold refused after a newer change to the same object has superseded it. Legitimate changes, other workspaces and real watched paths are unaffected, and sibling monitors that happen to watch the scratch path are not covered. Against an older daemon, verify falls back to the previous time-limited cleanup.

  Core adds `AgentMonitorRuntime.registerVerifyArtifact`, `requestVerifyArtifactCleanup` and `listVerifyArtifacts`, the `VerifyArtifactRecord`, `RegisterVerifyArtifactInput`, `VerifyArtifactCleanupResult` and `VerifyArtifactCleanupCause` types, and an additive `verify_artifacts` table. The session reaper no longer installs a time-limited suppression for scratch-named paths it did not see registered.

- 2380ebe: Keep an observation that was dropped because the retry outbox could not retain it visible until it is superseded. A drop with an object key stays reported until an event of the same monitor and workspace materializes for that key from an observation admitted after the drop (a retained retry admitted before the drop does not count, even when it completes later); a drop without one stays reported until a later observation span of that monitor materializes an event and drops nothing. Quiet ticks, notify holds, observe failures, events for other keys and daemon restarts no longer clear it. While it is outstanding, `monitor explain` fails at the materialization stage and `doctor` fails the monitor's check, naming the error. The doctor report and its JSON add `unretainedObservationLoss`. A drop whose definition was removed, fails to parse or is duplicated is reported in that id's `orphanedMonitorWork` entry, and doctor fails a `dropped-observation:<id>` check for it (also for a definition that fails validation). The doctor report's orphan groups are now `orphanedMonitorWork` (`OrphanedMonitorWork`): each carries `monitorId`, `monitorKind`, and `materializationRetries` or `unretainedObservationLoss` only when present. A live ephemeral monitor's drop and retained work are reported under that monitor in `ephemeralMonitorWork`; once it is cancelled or reaped they stay visible in `orphanedMonitorWork` as a retired ephemeral monitor, and doctor's checks name it as such instead of asking for a definition repair. While a live ephemeral monitor's persisted scope is rejected by its source, its `EphemeralMonitorWork` group (and its doctor JSON entry) carries `validationError` with the same reason the tick reports when it skips the watch, and its checks say that cancelling and re-declaring the watch restores observation but leaves this id's work reported under its retired id. The history row for a dropped observation records its position in the span, its `objectKey` and its `title`, as bounded, control-free text, and never its payload. The runtime database gains two nullable `observation_history` columns, a nullable admission column on `monitor_events` and on `materialization_retry_outbox`, and three indexes through the additive schema migration.

### Patch Changes

- ab9b6ad: Commit event rows, lead-session projections, recipient cursor seeds, and snapshots atomically.
  Preserve empty snapshots as valid diff baselines, including deletion deltas for late recipients.
- 71c44fa: Preserve pending rollup batches when a not-due window flush cannot commit its events, retry outbox, and notify state atomically.

  Read and decide each not-due rollup window under the same writer lock as admission, preserving concurrent source checkpoints and held work. Roll back non-emitting state failures and continue healthy sibling monitors.

  A notify-policy edit that drains held rollup work uses the same owned transaction: if the drain fails, every write and the recipient cache roll back together and the batch stays held.

- cb92b95: Open databases written by every released version. The rebuild that adds the private materialization order to stored events and snapshots now carries columns the current schema does not define, with their values, declared type and default, instead of dropping them. An index or trigger that reads such a column no longer makes every open fail. A rebuild that cannot complete names the table, and the column when one is identifiable, that stopped it and leaves the database unchanged. Expression defaults are carried intact, and a table with a UNIQUE, PRIMARY KEY, CHECK or REFERENCES constraint, or a STRICT declaration, the rebuild cannot recreate is refused instead of silently loosened, with a message saying how to proceed. A carried column's collation, and its NOT NULL when it has no default, are not reproduced.
- 3b205ed: Use durable materialization order to break equal observation-time event ties across processes. Keep net delivery previews, claims and recipient cursors aligned while preserving public event IDs and observation-time priority.
- 3b205ed: Select snapshot diff predecessors by durable SQLite materialization order across processes and clock changes. Preserve public snapshot IDs while migrating retained history to a private sequence. Preserve exact retained trigger SQL across coordinated event and snapshot rebuilds, including dependencies from other tables.
- f194a12: Allow fresh normal and low reminder batches while older events remain claimed and unacknowledged.
  Preserve same-band in-flight reservation holds and high-urgency settle coalescing, and update
  suppression diagnostics to distinguish no new work from a temporary reservation.

  Use the explicit `no-new-work` diagnostic for healthy claimed-only backlogs. Retain conservative
  health warnings for legacy daemon reasons whose policy can still block future batches.

- e9f3fdf: Changing a monitor's effective notify policy now flushes its already-held debounce or rollup work
  before observing new work. This deliberate early flush can occur before the old deadline or rollup
  window. Captured urgency, content and timestamps stay unchanged; the new policy applies to new work.
  Edit drains atomically commit events and hold removal. Failed drains retain the old work and defer
  that monitor's new observation until reconciliation succeeds.

  Escalation grants participate in effective policy edits even for immediate/throttle observations.
  A yielded watch batch rechecks admission in the same turn as its durable write; failed drains
  keep it waiting unadmitted, and the source is not pulled again until it is admitted. Startup drains
  refresh session hook state even when the source stays idle.

  Concurrent polling rechecks admission after observation and retains blocked results locally so a
  later tick can recover without advancing the old cursor. Watcher creation uses the latest admitted
  initial definition, and policy snapshots retire with their live admission instead of accumulating
  retired monitor instructions.

  A watcher retires its scoped ownership only after its admitted batch settles, so recovery polling
  or replacement watchers read that batch's baseline before advancing their own. Aborted and
  superseded watchers never admit a late batch, so they cannot rewind a newer cursor.

  Reporting an older poll's ingestion failure no longer releases a successor's active admission,
  preventing overlapping source observations and baseline regression during failure cleanup.

  Tick and watcher startup reread each authored definition immediately before policy reconciliation,
  so delayed discovery cannot restore obsolete pacing or drain newer holds. Deferred-result handoff
  releases its retained snapshot lease even when argument access fails before ingestion, preserving
  other live owners and reporting the already committed edit accurately.

  Unknown-source admission checks current scoped holds, including a watcher's first hold created while
  another monitor awaits, and blocks invalid-definition watch batches without skipping healthy
  siblings. A live same-ID/workspace definition moved between flat and folder forms remains usable
  when an older discovery or captured envelope still names its obsolete path. Current replacement
  files and source semantics are reread; invalid definitions and duplicate IDs remain rejected.

  A valid earlier location can replace an admitted path only when metadata proves that location
  absent (ENOENT/ENOTDIR). Permission and I/O failures retain the blocked gate, original holds and
  read diagnostic instead of being mistaken for deletion by a boolean existence check.

  Closing admission now retains the current admitted or blocked location within its existing live
  owner. Repeated unchanged discovery cannot reopen fallback while that location is still invalid
  or unreadable. The one pathname retires with the last live lease; new owners read fresh definitions
  and no historical paths or extra instruction snapshots are retained.

  Successful unchanged reconciliation learns missing private policy identity on existing legacy
  state without resetting clocks, holds or source baselines, so later effective edits retire old
  guards across restart. Watcher startup also reconciles existing scoped ownership before skipping
  a current source without a watch factory; it neither polls nor creates replacement watchers and
  leaves unowned observe-only state untouched.

  Effective policy adoption now preserves opaque source baselines, legacy fingerprints and observation
  clocks exactly while resetting guards or draining held work, so the next source call receives its
  original previous state across restart. Notify-only persistence remains in the same atomic drain.

- aa5b437: Flush held debounce and rollup work on time while a monitor's source keeps failing. A debounce batch now flushes at its original deadline, and a rollup batch at its matching window, even when every `observe()` rejects. The source baseline and scheduling time stay unchanged, the failure is still reported beside the flushed events and stays the newest history outcome, and a failed flush keeps the work held for the next tick. Schema-invalid and missing definitions still keep held work blocked.
- 820c190: An observation a debounce or rollup hold refuses because its payload can't be serialized is now
  tracked as outstanding loss, like an observation the retry outbox couldn't retain. `doctor` counts
  it and `monitor explain` keeps a failing materialization stage until it is superseded: by a later
  event for the same object key, or, with no object key, by a later span that materializes an event
  and drops nothing. Quiet ticks, holds and restarts no longer hide it. The refusal is still reported
  once on the tick result or through the watcher's `onError`, with the same message. Doctor's loss
  detail now reads `observation dropped (<count> outstanding; …)` and explain's reason
  `<count> observation(s) were dropped because the runtime could not keep them; …`, since the loss may
  come from either cause.
- 2380ebe: Preserve the complete source span and held work when SQLite aborts an admission transaction. Stop fallback retry and checkpoint writes after native rollback, retain prior committed events and recipient cache, and preserve the original failure for diagnosis. Route failed held observations through their captured source after a source-type edit.
- d6c56a3: Report unavailable incoming-changes repositories and refs as recoverable source errors instead of successful empty baselines. Resolve authored revision expressions unchanged, then verify the resolved object ID peels to a commit; reject blob paths without changing valid commit-search semantics in SHA-1 or SHA-256 repositories. Capture Git stderr and retain the last-good source state for recovery. Source consumers must now handle observation rejection for unavailable inputs through the existing error contract.

  Require initial state before monitor test claims a baseline. Include source errors in history text and explain using bounded single-line display, without rewriting stored audit data. Existing source-error retry cadence and held-notification deferral remain unchanged.

- 587d0a9: Fail retry diagnostic summaries explicitly on unsupported persisted lifecycle values, preserving retained rows and private envelopes.
- 2380ebe: Start the materialization retry backoff when the retry is queued rather than when the tick began, so a slow source no longer makes a newly failed observation retry immediately. Observation timestamps are unchanged. A retry row's `createdAt`/`updatedAt` record when it was enqueued.
- 8ce3139: Preserve SQLite locks by tightening existing database permissions before opening connections. This prevents stale reads and locking protocol errors across processes while keeping newly created files owner-only.
- 587d0a9: Read explain's retry summary after asynchronous definition discovery so retained work committed during the scan remains visible alongside later event and history reads.
- 28e6e00: A debounce or rollup monitor no longer stops when one observation's payload cannot be serialized (for example a BigInt or a cyclic reference). The hold refuses that observation and records it as an `errored` outcome naming the observation and the reason, in observation history and the tick's `erroredObservations` (or the watcher's `onError`). The other observations in the batch are held as usual, and later observations continue to materialize. The refusal commits atomically with the rest of its batch. A long observation title no longer hides the reason in history and explain, and a callback that throws while reporting a refusal can no longer lose a flushed batch.
- 7c30c92: Upgrade better-sqlite3 to 13.x, fixing a native crash (env != nullptr abort in Statement teardown) that could kill the daemon on Node 24.

## 0.13.0

### Minor Changes

- b474d10: Render the full event on the Claude Code channel surface. A high-urgency channel delivery previously
  rendered only the event **title** into the `<channel>` tag body; the monitor body (the author's
  instructions for what to do when the monitor fires) and the change summary never reached the agent,
  so a pushed event forced the receiving agent to already know what the monitor meant and separately
  run `events list` to see what changed — defeating push delivery.
  - The channel tag body now renders the **same per-event block the hook-deliver transport injects**:
    `### <monitor> (<urgency>)`, the title, the monitor body, and — when present — a `Changes:` section
    carrying a bounded change summary (per-event cap with an explicit elision marker). Both transports
    share one block builder, so the channel is a rendering surface over the same semantics, differing
    only in content sanitization. Normal/low reminder claims still render their generic coalesced
    message.
  - The delivery summary a transport receives (`DeliveryEventSummary`) now carries an optional
    `diffText` (the event's change summary), so a transport can surface _what changed_. This is an
    additive `@agentmonitors/core` public-API change (minor bump — precedent: `DeliveryEventSummary.body`
    in #60 and the `schedulingDefaults` export); existing consumers are unaffected. The surfaced
    `diffText` is each recipient's **per-recipient** change summary (its own baseline span), not the
    shared latest-snapshot delta — so two sessions at divergent cursors each receive the correct,
    complete evidence (session isolation).
  - The channel surface is now **bounded by packing WHOLE event blocks under a content ceiling before
    reserving**, not by cutting an already-claimed render: `channel serve` previews the settled
    high-urgency delivery, sizes how many whole blocks fit, and reserves/claims exactly that many —
    mirroring how the hook-deliver transport sizes its `additionalContext` cap. The claimed set still
    always equals the rendered set; any events that do not fit stay pending and re-deliver on a later
    poll (only the per-event change summary was ever bounded before this).
  - Two distinct situations can leave settled work out of a push, and each is now signposted with its
    own marker: some settled-high events genuinely did not fit and stay pending — they **will**
    re-deliver on a later poll (`... more monitor updates are pending; they will surface on a later
poll`). The other, rarer case is a single event whose own block still exceeds the content ceiling
    even alone; that one event is mid-truncated as PART OF the push, before the reservation is
    committed, so at that point it is genuinely unknown whether the redelivery-suppressing commit that
    follows will land — its marker stays outcome-neutral rather than promising a specific outcome
    either way. It names the exact, directly-runnable recovery command for that session and socket
    (`` `agentmonitors events list --session <id> --socket <path> --unread` `` — `events list` requires
    `--session`, so a bare `--unread` form would fail, and the explicit `--socket` guards against a stale
    `$AGENTMONITORS_SOCKET` silently querying the wrong workspace's daemon), pointing at the still-unread,
    un-truncated copy of the full event (claiming an event is never the same as acknowledging it).
  - A reminder tag's `event_count` now reports the pending unread total the reminder refers to, instead
    of the confusing `0`.
  - The hook-deliver transport's `additionalContext` blocks also grow by up to ~800 chars of change
    summary per event now that `diffText` is rendered there too, so `packEventsUnderCap` fits fewer
    events per delivery under the existing 4000-char cap than it did before this change — expected,
    not a regression: the deferred remainder still re-delivers at the next context event.
  - The hook-deliver transport uses the same **two distinct, session- and socket-scoped markers** as
    the channel side: a genuinely-deferred-remainder marker ("more monitor updates are pending; ...
    redeliver") and a claimed-unread marker for THIS claim's own content being cut (a single oversized
    event, or a truncated reminder message) — not other pending work being deferred. Rendering now
    happens BEFORE the reservation is committed, so the claimed-unread marker deliberately does not
    assert a specific claimed/redelivery outcome (it stated "will not redeliver automatically" in an
    earlier round, which was false whenever the following commit resolved null — and simply uncertain
    whenever it rejected instead); it instead reads "the full copy stays unread", true regardless of
    which of the three commit outcomes occurs. Both markers can now appear together in the same
    `additionalContext` when the sole reserved event is itself oversized AND further, different
    high-urgency work also stays genuinely pending beyond it — previously the claimed-unread marker
    alone silently suppressed that second, real signal. The channel transport has the identical mixed
    case and the identical fix: when the sole reserved event is itself oversized and further
    high-urgency work also stays genuinely pending, `renderChannelEvent` now appends its deferral marker
    alongside the truncation marker instead of the truncation marker alone, which previously silently
    dropped the "more work is pending" signal on the channel side.
  - Both transports now validate a `turn-interruptible` claim's fit against the SAME budget the renderer
    uses **before ever durably claiming it**: `hook deliver` reserves (leases, does not claim), re-checks
    the actual reserved claim's fit, and only then commits — closing a race where the sizing preview and
    the eventual claim are separate round-trips and a concurrent caller could substitute different,
    larger pending events into the same requested count, passing the count check but overflowing the
    cap on an already-(and now irreversibly-)claimed row.
  - `hook deliver` renders off the reservation's own (not-yet-committed) claim, writes it to stdout,
    and only commits AFTER that write **fully** completes — awaited through the write's own completion
    callback (or a stream `'error'` event, whichever fires first), never `stdout.write`'s synchronous
    return value, which only signals backpressure. A write can return `true` immediately and still fail
    asynchronously afterward (e.g. `EPIPE` once the reading end has closed); previously that async
    failure could arrive after the reservation was already committed, silently losing the delivery. A
    write failure (synchronous or asynchronous) now releases the reservation instead of committing.
  - `agentmonitors session start`'s `SessionStart` post-compact recap now follows the identical
    reserve → render → write → commit ordering: it reserves the `post-compact` delivery, renders it,
    writes it to stdout **awaiting the write's full completion**, and only then commits — instead of
    the prior direct `claimDelivery` call (the durable claim) made BEFORE anything was rendered or
    written. A write failure now releases the reservation instead of committing, so nothing is
    durably (re-)claimed when the recap never reached the agent.
  - A reminder claim raced down from a settled-high sizing preview no longer inherits that preview's
    stale `moreDeferred: true` — it is always reported `false` for an eventless reminder, mirroring the
    channel transport's identical handling of the same preview↔reserve race.
  - Both markers' `--socket <path>` clause is now rendered with a shared, transport-safe path escaper
    (bash/zsh ANSI-C quoting, hex-escaping any byte outside a conservative safe set) instead of a plain
    POSIX single-quote: a socket path is interpolated into the recovery command AFTER the surrounding
    content's own tag-safety sanitization has already run, so a path containing `<`/`>`/`[`/`]` (or a
    backtick / control character) could otherwise reintroduce those forbidden bytes into the pushed
    content raw. The new escaping is both tag-safe and shell-round-trip-safe.

  See docs/specs/006-agent-integration.md §4.2.1 and §5.5.

- dea1510: Fix two review-round-7 defects in the delivery-transport health surface (#425):
  - **`HookDeliveryHold.claimedEventIds` is now optional**, not required. The transport-health work
    in this release added it as a required field on this already-published `@agentmonitors/core`
    public interface with no accompanying changeset — a breaking addition that also didn't reflect
    reality: a `HookDeliveryDiagnosis` can arrive over the daemon IPC boundary from an older build
    that predates the field, serializing a hold with no `claimedEventIds` key at all despite the
    compile-time type.
  - **`doctor`'s reminders-suppressed remediation no longer treats a missing `claimedEventIds` as an
    ack-all fallback.** Previously, a suppressing hold with no `claimedEventIds` contributed a
    literal `undefined` into the ids list, which rendered as a malformed, blank
    `--event-ids  --socket ...` flag — worse than the documented "omit the flag" fallback for a
    genuinely empty `[]`, since it looks like a safe, scoped command while actually being broken. A
    session whose suppression evidence can't be trusted this way is now reported via the existing
    `delivery-diagnosis-unavailable` code (with an upgrade-the-daemon remediation) instead, and
    correctly blocks `deliverable` like every other diagnosis-unavailable case.

  See docs/specs/006-agent-integration.md §12 and docs/specs/spec-changelog.md.

- fde6b6a: Harden `parseOperationTimeoutMs`'s `timeout` scope-field validation (issue #304 review, second
  round): a present but non-string value (e.g. `timeout: 123` or `timeout: null`) is now rejected
  instead of silently falling back to the default like a genuinely omitted field; a leading-zero
  duration (`"01s"`) is now rejected, matching the JSON Schema `pattern`'s `[1-9]\d*` grammar (a
  deliberate validation tightening — `parseDuration`'s own digit group previously accepted it); and a
  duration exceeding Node's 32-bit `setTimeout` maximum (`2_147_483_647`ms, ~24.8 days — e.g. `"25d"`)
  is now rejected instead of silently overflowing to a near-instant timer. Also exports the new
  `MAX_OPERATION_TIMEOUT_MS` constant next to `DEFAULT_OPERATION_TIMEOUT_MS`.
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

- 9e6cf2f: Make delivered monitor text self-sufficient, and let each transport own its own attribution.

  The coalesced `normal`/`low` reminder used to read `AgentMon messages are available. Read the inbox.`
  — which named a product on a surface that already identified it, pointed at the non-authoritative
  legacy `inbox` model, and told the recipient nothing they could actually run. The runtime's own
  message is now just the transport/verb-neutral semantic sentence:

  ```
  Monitored changes are pending.
  ```

  Each transport appends its own concrete, session- (and where applicable socket-) scoped action step:
  the hook transport appends `agentmonitors events list --session <id> --unread` / `agentmonitors
events ack --session <id>`, and the channel transport points at listing the unread events followed
  by its `agentmon_ack` tool.
  - **Attribution is transport-owned.** The runtime emits an unattributed, semantic message; the
    hook transport prepends `AgentMon: ` (its injected context arrives unlabeled), and the channel
    transport prepends nothing (its `<channel source="agentmonitors">` tag already names the source,
    so the old prefix double-attributed every push). Adding a new delivery surface now means choosing
    its attribution in that transport, not editing the runtime.
  - **Deliveries that inject event bodies now say how to finish.** A high-urgency delivery and the
    `SessionStart` recap each carry a single per-batch line naming the acknowledge command for that
    session. Because claiming is not acknowledging, a session that handled its delivery but never
    acknowledged previously had that same band's own later reminder silently suppressed by the
    band-scoped coalesced-until-ack rule (an unacknowledged claim never suppresses a different,
    unrelated urgency band's reminder), with the remediation visible only in `monitor explain`.
  - **Acknowledging a whole session no longer risks a row an in-flight channel push is still
    mid-surfacing.** `AgentMonitorRuntime.acknowledgeSession(sessionId)` (no explicit `eventIds`) now
    excludes rows currently leased by an outstanding delivery reservation (issue #300). The reminder-
    suppression diagnosis (`monitor explain`, `hook deliver --debug`) also gains a `reserved-in-flight`
    `HookDeliveryHoldReason`/`ReminderSuppressionReason` for this case, so a live lease is never
    reported (or explained) as something `events ack` can or should clear.
  - No change to notify/debounce timing, urgency bands, coalescing behavior, or the
    unread/claimed/acknowledged model. The legacy `inbox` CLI surface is untouched.

  See docs/specs/002-runtime-delivery.md §9.2 and docs/specs/006-agent-integration.md §5.1.1.

- fde6b6a: Export `parseOperationTimeoutMs`, `DEFAULT_OPERATION_TIMEOUT_MS`, and `OPERATION_TIMEOUT_PATTERN`
  next to `parseDuration`, centralizing the `timeout` scope-field default/parse/pattern that
  `api-poll` and `command-poll` had each hand-maintained as an identical copy. The helper also
  rejects a zero-length duration (`"0s"`, `"0m"`, `"0h"`, `"0d"`) even though `parseDuration` itself
  accepts one — a zero-length request/command deadline is never a meaningful configuration.
- c8d16cd: Fix `diffText` for `change-detection.strategy: json-diff` objects to render a structural diff
  (added/removed/changed elements or key paths) instead of a compact-JSON line diff. Previously, a
  single-line JSON snapshot (e.g. `gh pr list --json` output) losing or gaining one array element
  rendered as a whole-line remove-all/add-all, since the line-based renderer saw the entire array
  serialized onto one line. `json-diff` objects now render via the new `buildJsonDiff`, which diffs
  arrays of objects by element identity (a stable-key heuristic, then deep-equality matching) with an
  index-based fallback for non-object arrays, bounded to 20 diff entries, each rendered value and path
  segment bounded and escaped, and a final total-output cap. New public exports: `buildDiff` and the
  `ChangeDetectionStrategy` type of its `strategy` parameter. `text-diff`/`exit-code`/omitted-strategy
  objects are unaffected.
- dea1510: `writePrivateFileAtomic` accepts an optional `tempSuffix` option, distinguishing the temp file used
  during the atomic write (default: none, same as before). `apps/cli`'s transport-heartbeat writer
  previously re-forked this exact atomic-write sequence (owner-only directory, `O_EXCL` temp file,
  rename) solely to use a `.<pid>` temp suffix instead of the fixed one, so two transports refreshing
  the same heartbeat record concurrently wouldn't race on the same temp path. It now calls the shared
  helper instead of maintaining its own copy.

### Patch Changes

- 81ac973: Fix a delivery-loss defect in the Claude Code channel transport: it no longer marks a delivery
  claimed before it has surfaced it. The channel now **reserves** the delivery, pushes it, and
  **commits** the claim only after a successful push — releasing the reservation on a rejected or
  disconnected push so the event stays unclaimed and re-delivers via the hook transport (or the next
  poll). Previously a transient MCP disconnect permanently consumed the delivery, because the rows were
  left claimed and the hook path suppressed them as cross-transport duplicates.
  - New core `reserveDelivery` / `commitDelivery` / `releaseDelivery` (with an in-memory reservation
    registry) and matching `hook.reserve` / `hook.commit` / `hook.release` daemon IPC. Reserving leases
    the rows so a concurrent hook claim can't double-surface them; committing marks them claimed ("was
    surfaced") — never acknowledged. `claimDelivery` is refactored into a shared decide + apply, leaving
    the hook transport's behavior unchanged.
  - If a push succeeds but the commit can't land (the lease lapsed mid-push, or the daemon restarted),
    the rows re-deliver rather than being lost — at-least-once, never at-most-once — and the transport
    reports that outcome distinctly instead of claiming success.
  - Diagnostics and the hook-state projection are lease-aware: while a push is in flight they exclude
    the reserved rows from "pending claimable work", staying consistent with the claim decision.
  - No change to notify/debounce timing, urgency bands, or the unread/claimed/acknowledged model.

  See docs/specs/006-agent-integration.md §4.5.1.

- 784e627: Fix cross-monitor delivery coalescing (issue #441): two monitors watching overlapping state (e.g. a
  high-urgency label monitor and a normal-urgency review-queue monitor both firing off the same
  underlying change) previously interrupted a session TWICE for one action — a settled high-urgency
  delivery in one `turn-interruptible` claim, then a separate normal-urgency reminder in a later one.

  When both a settled high-urgency batch and a due normal-urgency reminder are decided in the same
  `claimDelivery`/`reserveDelivery` call, they now fold into ONE `DeliveryClaim`: the `events` array
  and top-level `urgency: 'high'` are unchanged from a pure high delivery (never downgraded by the
  coalesced reminder), the normal reminder's generic prompt is appended to the message (never
  escalated into per-event detail), and both event sets are claimed together — so there is no leftover
  second interrupt for the same action. A normal-only reminder (no high-urgency event pending) is
  unaffected and still reports `urgency: 'normal'`.

  Also: a due normal reminder is now withheld (not fired standalone) while sibling high-urgency work
  is still pending but unsettled, so it coalesces into that delivery once it settles instead of
  preempting a separate, later high-urgency interrupt. `DeliveryClaim` gained an optional
  `coalescedReminder: string` field carrying the coalesced text explicitly — `events`/`message` alone
  were not enough for the hook-deliver/channel transports to notice it, which meant the coalesced
  normal rows were claimed but never rendered. Both transports now render it as a footer after the
  packed event block(s), and a new `previewCoalescedReminder`/`previewCoalescedReminderClient` lets a
  length-bounded transport reserve room for it before sizing how many event blocks fit.
  `diagnoseHookDelivery` (`hook deliver --debug`) also now reports this withheld state, and correctly
  reports the pre-existing coalesced-until-ack hold even when settled high-urgency work is
  simultaneously being delivered.

- 8084b10: Reject invalid IANA timezones on `schedule` monitors and the `rollup` notify strategy at authoring
  time (`validate`, `monitor test`, `watch declare`), and defensively isolate a runtime timezone
  failure to the affected monitor instead of aborting the whole daemon tick.

  Previously, a typo'd `timezone` (e.g. `America/New_Yrok`) on a `schedule` monitor made
  `Intl.DateTimeFormat` throw deep inside cron scheduling — and because that call happened outside the
  per-monitor error isolation, it aborted the **entire** tick, silently stopping every other monitor
  from running. Now:
  - `validate`, `monitor test`, and `watch declare` reject an invalid `schedule` `scope.timezone` with
    an actionable error naming the bad value (the `rollup` notify strategy's `timezone` was already
    validated this way).
  - If an invalid timezone reaches the runtime anyway (a hand-edited `MONITOR.md` that skipped
    `validate`), it is isolated to that one monitor — recorded as an `errored` observation, surfaced in
    `daemon once`/`daemon run` output, and reported by `monitor explain` as an observation-stage
    failure — instead of crashing the tick or the diagnostic command. Every other monitor keeps
    running unaffected.

- 518f610: Order snapshots deterministically when second-resolution timestamps tie.

  `monitor_snapshots.created_at` is stored at epoch-second precision, so several snapshots for one
  `(workspace, monitor, object)` written in the same second all tied on `created_at`.
  `latestSnapshot()` ordered only by `created_at DESC` and could return the **oldest** tied snapshot
  as "latest", corrupting the shared diff chain (choosing an older predecessor repeats or omits
  intermediate changes during bursts). A direct `v1, v2, v3` reproduction returned `v1`.

  Snapshots now carry a monotonic ULID `id` (strictly increasing in insertion order), and
  `latestSnapshot()` breaks ties with `ORDER BY created_at DESC, id DESC` — the same
  `(created_at, id)` tie-break the `monitor_events` table already uses. The observation-history audit
  trail and the newest-first event listings (`events list` / `monitor explain`) apply the same `id`
  tie-break so their within-second order is stable. No schema migration: `id` was already a ULID
  column.

## 0.12.0

### Minor Changes

- 2f0a9d3: `verify --use-workspace-daemon` no longer runs ~2× as long as plain `verify` (with a wrong ETA), and
  an interrupted run no longer leaves permanent stray state.

  The scratch-event cleanup added in the previous release WAITED a full extra poll interval + settle for
  the scratch file's deletion event to re-materialize before retracting it, so `--use-workspace-daemon`
  ran ~120s vs plain `verify`'s ~59s while still showing plain `verify`'s `~68s` ETA — reading as a hang
  and overrunning default 2-minute command/CI timeouts. A run killed mid-cleanup left a permanently
  `active` verify session plus dangling scratch events that `doctor` never flagged (issue #414).

  Verify now cleans up its own events using one of **two mechanisms with non-overlapping safe domains**,
  chosen by whether its trigger's object key is synthetic or a real watched path:
  - **Synthetic scratch file** (`…/agentmonitors-verify-<token><ext>`, a path no real object shares):
    verify deletes it and, in one **non-blocking** call, retracts the create event it already delivered
    AND installs a durable, self-expiring **object-event suppression** (tombstone). The daemon's tick
    sweeps the pending `File deleted: …/agentmonitors-verify-…` by object key on the tick it
    materializes — before any later session can see it — so the mode finishes in about the same time as
    plain `verify` and its ETA is honest. Safe precisely because the key is synthetic.
  - **Real watched path** (a literal single-file glob whose file verify created): a by-key sweep here
    would eat a **later genuine event at that same path** within the window, silently losing the user's
    change, so verify instead retracts **only its own observed event ids** (the id-scoped path). A
    literal file that pre-existed is only edited and restored, never erased.

  To keep this a defect-resistant invariant, `AgentMonitorRuntime.suppressObjectEvents` and the
  `events.suppressObject` IPC verb **reject a non-synthetic object key** outright — a real path can
  never reach the by-key sweep. An omitted `workspacePath` is normalized to the NULL scope for both the
  tombstone and its retraction, so it can no longer sweep other workspaces' events.

  An interrupted run leaves no permanent stray state: verify's `SIGINT`/`SIGTERM` handler runs the same
  object-appropriate cleanup best-effort before exiting, and — even on an uncatchable kill — the daemon
  tombstones + retracts a stale `agentmonitors-verify-*` session's scratch objects when it reaps that
  session to dormant (with a tombstone lifetime derived from the monitor's own cadence).

  This adds a new runtime capability, `AgentMonitorRuntime.suppressObjectEvents` (backed by a durable
  `object_event_suppressions` table, a key-scoped `retractObjectEventsByKey`, and a per-tick suppression
  sweep), exposed over the daemon socket as the `events.suppressObject` IPC verb; `isVerifyScratchObjectKey`
  is exported so the daemon boundary can enforce the synthetic-key invariant.

## 0.11.0

### Minor Changes

- 24e7685: Export `baselineStrategyValues` (backing `BaselineStrategy`) and `inboxItemState` (backing
  `InboxItemState`) from the package entry point.

  These consts already backed already-public types via `typeof X[number]`, but were not themselves
  reachable from `index.ts` — a real "forgotten export" gap surfaced by enabling API Extractor's
  report generation (issue #285), which otherwise embeds an `ae-forgotten-export` warning banner
  into the checked-in API report instead of a clean signature. No runtime behavior changes.

- a7b5729: Add ephemeral (agent-declared, session-scoped) monitors — the `agentmonitors watch` verb (spec 007
  §4 / 005 §14.4).

  An agent can now declare a session-scoped monitor at runtime — "tell me when _X_, and remind me of
  _this instruction_ when it does" — without authoring a `MONITOR.md` file:
  - `agentmonitors watch <source> --session <id> --scope <spec> [--urgency] [--instruction]` declares
    one; `watch list --session <id>` and `watch cancel <ephemeralId> --session <id>` manage them.
    `--scope` accepts `key=value,...` or a JSON object.
  - Ephemeral monitors flow the **same** daemon pipeline as persistent monitors (AP7):
    tick → notify → materialize → project → deliver. Their scope is validated by the **same** shared
    `validateWatchScope` path as `agentmonitors validate` (schema check plus the BP3
    `change-detection.collection` friendly wrapper), so an invalid scope is rejected with the identical
    diagnosis and they cannot express a config a persistent monitor could not.
  - **Binding:** a declaration must bind to a **lead** session; because projection is lead-only, a
    binding to a subagent session (which could never deliver) is rejected at declaration time.
  - **Projection isolation:** an ephemeral monitor's events project into the **declaring session
    only**, never a sibling lead session in the same workspace — and its private free-text instruction
    is never surfaced by an **unscoped** (session-less) read (`events list` without `--session`, or the
    unscoped observation-history enumeration); it is readable only through the declaring session's
    session-scoped read.
  - **Reap safety:** a `watch cancel` (or session close/dormancy) that races an in-flight tick never
    delivers for the reaped watch — delivery re-checks, at materialization time, that the monitor and
    its declaring session are still active; otherwise the observed event is retained but projected to
    nobody.
  - **Lifecycle:** active on declaration; reaped on session close, on `watch cancel`, and on a new
    per-session dormancy trigger (a session inactive past `DEFAULT_SESSION_DORMANCY_MS`). The
    definition and its durable state survive a daemon restart while the session lives, and a reaped
    monitor is never resurrected after the session ends. Already-materialized events are retained.
  - Ephemeral ids are the reserved-prefix form `ephemeral:<sessionId>/<ulid>`, structurally unable to
    collide with a directory-derived persistent monitor id.

  Public core surface: `AgentMonitorRuntime` gains `declareEphemeralMonitor`, `listEphemeralMonitors`,
  and `cancelEphemeralMonitor`, plus the exported `EphemeralMonitorRecord`, `EphemeralMonitorStatus`,
  and `DeclareEphemeralMonitorInput` types and an optional `sessionDormancyMs` constructor option. The
  scope-validation helpers `validateWatchScope` and `changeDetectionCollectionError` are exported so
  the CLI and the ephemeral declare path share one validation path.

- 89e705f: Export `schedulingDefaults` — the runtime's canonical scheduling and notify default timings
  (file-fingerprint poll, api-poll interval, schedule tick cadence, and the high-urgency claim-settle
  window) as a single frozen constant. The daemon's scheduler (`service.ts`) now reads these instead of
  its own local literals, and timing-aware consumers (the CLI `verify` command sizing its end-to-end
  delivery budget) can import the real values rather than re-declaring hand-mirrored copies that
  silently drift when a default changes.
- 36a2e48: Fix `agentmonitors verify` spuriously FAILing on the recommended default monitor configuration
  (`file-fingerprint` + `urgency: high`, no `notify:` block) on its very first invocation.

  `resolveSettleMs` (`apps/cli/src/verify-budget.ts`) returned `0` whenever a monitor declared no
  `notify` block, but the runtime still applies a default 15s debounce settle to a `high`-urgency
  observation with no explicit `notify` override before it materializes
  (`defaultNotifyConfigForUrgency`, `service.ts`). For the recommended default's 30s
  `file-fingerprint` interval, the auto-derived budget undershot real end-to-end delivery (~60s) by
  exactly that omitted 15s, FAILing at ~53s even though the same monitor passes with a larger
  `--timeout-ms`.

  `resolveSettleMs` now delegates to `defaultNotifyConfigForUrgency` (newly exported from
  `@agentmonitors/core`) instead of reading `monitor.frontmatter.notify` directly, so the budget can
  never drift from the engine's own notify-default resolution. The default settle value is now the
  named constant `schedulingDefaults.highUrgencyDefaultDebounceSettleMs` (15s) rather than a
  hand-mirrored literal. An explicit `notify.settle-for` still overrides the default outright; a
  non-high-urgency monitor with no `notify` still resolves `settleMs` to `0`.

- 9f141bb: `verify --use-workspace-daemon` no longer pollutes the workspace's event stream with a spurious
  event from its own teardown.

  That mode targets the persistent workspace daemon and leaves it running. Previously, verify's cleanup
  deleted its own scratch trigger file (`agentmonitors-verify-<hash>.<ext>`), the live daemon observed
  that deletion as a real change, and a later session's `hook deliver`/`events list` surfaced a spurious
  `File deleted: …/agentmonitors-verify-….md` **first**, ahead of the user's real change — a bad look
  for the "stakeholder-presentable proof" this mode targets (issue #407). The default isolated mode was
  never affected (its throwaway daemon/db are torn down).

  Verify now deletes the scratch file, waits for its own monitor to materialize the resulting deletion
  event, then retracts the exact events its own scratch file produced (the create AND the delete) across
  all sessions. The wait and retraction are scoped to the verified monitor, and the retraction deletes by
  the observed event ids — never a `(monitor, path)` sweep — so a real, pre-existing event at the same
  watched path survives and a second monitor also watching it is unaffected. Real monitored changes, and
  any pre-existing watched file verify merely edits and restores, are never touched.

  This adds a new runtime capability, `AgentMonitorRuntime.retractObjectEvents` (backed by the store),
  which removes a caller-supplied set of a monitor's events by id — plus their per-recipient
  `session_event_state` projections, snapshots, and the affected sessions' seeded cursors; it is exposed
  over the daemon socket as the `events.retractObject` IPC verb.

- 720d072: Add the watch-mode source-state checkpoint contract (spec 002 §2.4). `ObservationContext` gains an
  optional `checkpoint?: (nextState: unknown) => Promise<void>` callback, supplied only on the
  `watch()` path (never `observe()`). A long-lived `watch()` source calls it to durably write back its
  advancing change-detection state into the monitor's persisted `sourceState`, so a mid-watch daemon
  crash reconciles from the last checkpointed baseline rather than re-emitting already-delivered
  changes.

  The runtime serializes checkpoint writes with observation ingestion per-watcher: a checkpoint whose
  durable write is in flight when an observation arrives completes before that observation is ingested
  (the G14 durable-write-before-ingest ordering). A checkpoint is a state write only — it never
  materializes or delivers an observation — and a checkpoint whose write fails logs a warning and does
  not abort the watcher.

- 4e46c41: Namespace persisted monitor runtime state and observation history by workspace (P1
  durable-state / workspace-isolation fix).

  `monitor_state` was keyed by `monitorId` alone (its PRIMARY KEY, with no workspace column), and
  `observation_history` had no workspace column. Because the database is global and the same monitor
  id can exist in unrelated workspaces on one machine — the getting-started default `my-first-monitor`
  is the common collision — a second project reusing the id read the first project's `file-fingerprint`
  baseline and reported `descoped`/`deleted` changes for files that only ever existed in the other
  workspace.
  - **State is now keyed by `(monitorId, workspacePath)`.** A surrogate `id` primary key plus a UNIQUE
    index on `(monitor_id, COALESCE(workspace_path, ''))` keeps each scope single-rowed, including the
    global (`NULL`) scope. `RuntimeStore.getMonitorState`/`setMonitorState` now take the workspace
    scope, and `recordObservationHistory` records it; `ObservationHistoryRecord`/`ObservationHistoryQuery`
    carry `workspacePath`.
  - **Scoped diagnostics.** `monitor explain` and `doctor` scope observation history to their workspace;
    `agentmonitors monitor history` gains an opt-in `--workspace <path>` filter (unscoped still tails
    across all workspaces).
  - **Migration — one-time re-baseline.** A pre-namespacing `monitor_state` (keyed by `monitor_id`
    alone) is rebuilt under the surrogate `id` PK on the first daemon open after upgrade. Only
    `source_state` is reset — it cannot be safely attributed to a workspace — so every monitor
    re-baselines cleanly on its first post-upgrade tick (no spurious created/deleted/descoped events).
    The durable `notify_state` batch (`pendingDebounce`/`pendingRollup` — already-detected observations
    the runtime must redeliver) is preserved and attributed to its workspace, so no pending delivery is
    silently dropped. Legacy observation-history rows are migrated additively (they keep `NULL` and fall
    out of workspace-scoped queries). The rebuild runs in one immediate transaction so concurrent
    first-opens can't double-migrate.

### Patch Changes

- 8638936: Persist local data owner-only (P1 security/privacy). Agent Monitors stores private snapshot, event,
  diff, and source-state data — plus hook state and an unauthenticated IPC socket — on the local
  machine, previously created with umask-derived default modes. On a multi-user host with permissive
  home/XDG directory modes, another local user could read the database or connect to the socket to
  inspect/claim/ack events or stop the daemon.
  - The SQLite database and its WAL/SHM sidecars, hook-state files, the startup-lock pid file, and the
    `.claude/agentmonitors.local.md` coordination file are now owner-only (`0600`); the per-workspace
    data directory, session directories, socket directory, and startup-lock directory are owner-only
    (`0700`); the Unix domain socket is chmod'd `0600` and lives inside an owner-only directory.
  - The long-socket-path fallback now binds inside an owner-only per-uid directory
    (`/tmp/agentmonitors-<uid>/…`) instead of a predictable `/tmp/agentmonitors-<hash>.sock` other
    local users could connect to. During an in-flight upgrade, clients keep talking to a pre-upgrade
    daemon still listening at the old path (detected by a liveness probe) rather than starting a second
    daemon on the same database; one daemon restart completes the move.
  - Tightening is best-effort: if an artifact exists but is owned by another user (e.g. a hook-state
    path aimed into a shared directory), permission tightening logs one warning and continues instead
    of failing the write or crashing the daemon.
  - **Migration:** existing world-readable artifacts from an earlier version are tightened on the next
    daemon start. Tightening is symlink-safe (it never `chmod`s through an attacker-controlled
    symlink) and never re-modes a user-chosen (`--socket`/`AGENTMONITORS_SOCKET`) or shared system
    socket directory.
  - POSIX-only; on Windows the paths are created without mode enforcement.

- e201c48: Clear this repo's own `pnpm audit --prod` findings (13 high-severity advisories,
  down to 0). `@agentmonitors/core` now declares `drizzle-orm@^0.45.2` (previously
  `^0.45.1`, below the patched release). `@agentmonitors/cli`'s published bundle now
  embeds a patched `fast-uri` and `hono` (pinned forward via a workspace
  `pnpm-workspace.yaml` override on the `@modelcontextprotocol/sdk` dependency tree,
  since both were bundled at their previously-resolved, vulnerable versions). No
  public API or behavior changes.

  **Caveat:** the `lodash-es` advisory (GHSA-r5fr-rjxr-66jc, via `cel-js` ->
  `chevrotain`) is cleared for this repo's own audit/build, but **not** for an
  external `npm install @agentmonitors/core`: `cel-js` is a real, unbundled
  dependency of `@agentmonitors/core`, and its latest release (`0.8.2`) pins an
  exact `chevrotain@11.0.3`, whose own dependency on `lodash-es` stays below the
  patched `4.17.24` even at chevrotain's latest 11.x patch — only `chevrotain@12`
  (a breaking upstream release that drops `lodash-es` entirely) clears it for real
  consumers. That's outside what a workspace-level `pnpm` override can fix (it only
  affects this monorepo's own install), and is tracked as a known upstream-only
  gap rather than force-fixed here.

## 0.10.0

### Minor Changes

- a4c642f: Add `agentmonitors doctor` — a unified, diagnose-only workspace health check. It runs a named sequence of checks (project enabled, monitors directory found, every monitor validates, daemon reachable, lead session present, and per-monitor health) and prints a per-monitor rollup (id, source type, cadence, last-observed, next-due, last-event, and unread/claimed/acknowledged counts for the workspace's lead session — or an explicit never-observed / no-lead-session marker). Each check reports pass/fail/skip with an actionable remediation; doctor exits 0 only when every check passes. Like `monitor explain`, it reads persisted state in-process, so the per-monitor rollup still works (and says so) when the daemon is down. `--format json` emits a stable machine-readable shape documented in the CLI reference. The reusable durable-state diagnosis is exposed on the core runtime as `AgentMonitorRuntime.doctorReport()` (host-agnostic).
- 867f8b7: DX papercut sweep from a blind DX study batch (S1 F3, S2 F4/F5, S5 F3/F4/F5/F7): help-text
  precision, claimed-vs-unread clarity, branding consistency, and symmetric path-argument errors.
  - **`events list` reports each event's delivery state.** `--unread` matches an unacknowledged
    event (002 §7), which includes events already claimed at a delivery lifecycle but not yet
    acknowledged — a surprise for a debugger reading "unread" as "never seen". Each returned event
    now carries a `deliveryState: 'unread' | 'claimed' | 'acknowledged'` field (new optional field on
    `@agentmonitors/core`'s `MonitorEventRecord`, present for the session-scoped `events list`
    query), and the CLI's text output gained a visible `deliveryState` column.
  - **`session open --format id`** prints just the bare session id — no more hand-rolled
    JSON-parsing one-liner needed to pull `.id` out of a verification script.
  - **`monitor test` given a directory now redirects to `agentmonitors validate`**, symmetric with
    `validate`'s existing redirect to `monitor test` for a single-file argument — instead of a raw
    `EISDIR` read error.
  - **`agentmonitors init`'s bootstrap summary** no longer claims unconditionally that "monitoring
    starts automatically when you open a Claude Code session" — that's conditioned on the Claude Code
    plugin being present, with the manual `agentmonitors daemon run` alternative on the next line.
  - **Required CLI options are now marked `(required)`** in their own `--help` output
    (`session open --host-session-id`, `events list`/`ack --session`,
    `hook claim --session`/`--lifecycle`).
  - **The `agentmonitors doctor` banner** now reads `agentmonitors doctor`, matching the real
    invocation (and the same command's own remediation text elsewhere in its output), instead of the
    prose product name "AgentMon".

- 697b525: Redeliver hook events omitted by the 4000-char context cap (fixes silent high-urgency signal loss).

  A `turn-interruptible` high-urgency claim used to mark the **full** settled candidate set claimed before the length-bounded hook-deliver transport rendered and truncated it, so events truncated out of the 4000-char `additionalContext` were marked claimed yet never re-delivered at the next context event — durable signal that stayed unread but was never surfaced again.

  The claimed set now equals the rendered set: the transport previews the settled high-urgency delivery without mutating state (`AgentMonitorRuntime.previewSettledHighDelivery`), sizes how many whole event blocks fit under the cap, and claims exactly that many via the new `maxEvents` argument on `AgentMonitorRuntime.claimDelivery`. The deferred remainder stays pending and re-delivers in order at the next context event; every event remains unread until explicitly acknowledged (claiming ≠ acking). Uncapped callers (the channel transport) are unchanged.

- 77d9568: Add `hook deliver --debug` for diagnosing silent hook-delivery output (fixes indistinguishable "correctly idle" vs. "misconfigured" states).

  `agentmonitors hook deliver` emits empty stdout + exit 0 both when nothing is pending AND when the stdin payload is misconfigured (unknown session, workspace not enabled, urgency held) — a blind DX study surfaced these as indistinguishable failure modes for the command most often run by an invisible hook system.

  `--debug` writes a step-by-step diagnosis to **stderr only** — stdout stays byte-identical in every mode. It reports which resolution step in the stdin → session → workspace → daemon → session-match chain stopped (or succeeded), pending-event counts by urgency for the resolved session, and a per-band hold reason for anything not yet deliverable: `settle-window` (aging inside the 15s claim-time threshold), `already-claimed` / `coalesced-until-ack` (the same vocabulary `monitor explain`'s reminder-suppression diagnosis uses), or `deferred-by-cap` (deferred by the hook-deliver transport's 4000-char context cap).

  New in `@agentmonitors/core`: a pure, read-only `AgentMonitorRuntime.diagnoseHookDelivery(sessionId, lifecycle)` plus the `HookDeliveryDiagnosis` / `HookDeliveryHold` / `HookDeliveryHoldReason` types and `classifyReminderHold` / `classifySettleWindowHold` classifiers. It never claims or mutates state.

- 0504103: Make a suppressed normal/low-urgency inbox reminder explainable instead of silent. The generic
  `turn-interruptible` (normal) and `turn-idle` (low) reminders coalesce until acknowledgment: once an
  unread event of that band has been claimed but not yet acknowledged, the reminder is intentionally
  suppressed until the claimed events are acknowledged or a fresh unclaimed event arrives — so a
  repeated `hook claim` correctly returns `null`. Previously that `null` was indistinguishable from
  "nothing was ever pending." Now `monitor explain`'s projection-and-delivery stage reports a
  `reminderSuppression` finding per session-and-band naming the reason (`already-claimed` or
  `coalesced-until-ack`) and pointing at the remedy, so "why did nothing surface?" is answerable
  rather than a dead end. The delivery stage stays healthy — a paused reminder is expected behavior,
  not a fault — and no signal is lost (the events remain unread and durable).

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
- b7e2711: Fix `agentmonitors doctor` disagreeing with `session list`/`daemon status` about whether a lead session exists, when the daemon was started directly via `agentmonitors daemon run` (the Getting Started guide's own documented usage) rather than lazily booted by a Claude Code hook.

  A directly-invoked `daemon run`/`daemon once` — with no `--socket`/`AGENTMONITORS_DB`/`AGENTMONITORS_SOCKET` overrides — used to bind to the bare global default database and socket, while `doctor` already assumed an enabled workspace gets its own isolated, derived per-workspace database. `session open`, `session list`, and `daemon status` all talked to the live daemon directly and correctly showed an active lead session; `doctor` independently re-derived a different, empty database and reported no lead session at all.

  `daemon run`/`daemon once` now resolve their database and socket the same per-workspace-aware way `doctor` and `session start`'s lazy boot already do, so a directly-started daemon is visible to every other workspace-aware command. `daemon status`/`daemon stop` (previously socket-only) now share the same resolution too, so they keep agreeing after this fix. `session open --workspace` is now resolved to an absolute path (matching `doctor`), and doctor's `lead-session` failure now names the exact workspace path it searched so a future mismatch is self-diagnosing.

## 0.9.0

### Minor Changes

- dcb7ae9: Default `baseline-strategy` changed from `incremental` to `net` (per-object consolidation, Refs #110)

  The standard delivery contract is now **one before/after delta per changed object per notification
  window**: monitors that omit `baseline-strategy` now receive `net` behavior by default.

  **Before (old default):** omitting `baseline-strategy` yielded `incremental` — every observation in
  a recipient's catch-up span was delivered as its own ordered delta (play-by-play). A recipient that
  missed N saves received N events.

  **After (new default):** omitting `baseline-strategy` yields `net` — the catch-up span is collapsed
  per `(monitorId, objectKey)` to a single before/after delta (cursor → endpoint), with intermediate
  saves recorded claimed-but-suppressed. A recipient that missed N saves of one object receives one
  event carrying the net before/after change. Multiple objects changed in the same window each produce
  their own event in the claim envelope (per object, not per monitor).

  **Migration:** monitors that need the full ordered play-by-play history (e.g. comment threads where
  each reply is a discrete step) must now declare `baseline-strategy: incremental` explicitly.
  Monitors that want "where things stand now vs. my baseline" (the common case for spec docs, shared
  files, and any monitor where intermediate churn is noise) work correctly with the new default and
  need no change.

  No runtime logic was changed — only the schema default
  (`z.enum(['incremental', 'net']).default('incremental')` → `.default('net')`). The per-recipient
  `collapseNetForClaim` machinery (shipped in G10 PR-B) is unchanged.

- 0dd2223: Author-declared baseline strategy: `baseline-strategy: incremental | net` (roadmap G13)

  A monitor may now declare a `baseline-strategy` frontmatter field that controls how the
  per-recipient Diff stage spans a recipient's catch-up span (the observations that accumulated since
  its baseline):
  - `baseline-strategy: incremental` (**default**) — every observation in the span is delivered as its
    own ordered delta (play-by-play). This is the existing, backward-compatible behavior.
  - `baseline-strategy: net` — the span is collapsed per object to a **single** net delta (the last
    observation of each object's run, diffed against the prior snapshot baseline); intermediate churn
    is discarded.

  Omitting the field is equivalent to `incremental`, so existing monitors are unaffected.
  - **core**: new optional schema field (`z.enum(['incremental', 'net']).default('incremental')`),
    surfaced on `MonitorFrontmatter` as `baselineStrategy`; new exported `BaselineStrategy` type; the
    runtime `ingest()` collapses the emitted catch-up span for `net`.
  - **cli**: `agentmonitors validate` accepts `baseline-strategy: incremental | net` and rejects any
    other value.

- 19f2d8d: `file-fingerprint` project monitor globs now resolve relative paths from the runtime workspace/config root instead of the daemon process cwd.

  Core now passes `workspacePath` to source observation contexts and records a distinct `no-files-matched` observation outcome when a source can tell that a zero-observation run matched no files. The bundled `file-fingerprint` source uses that context for relative `globs` and relative `cwd`, while preserving absolute `cwd` values and absolute glob patterns. `agentmonitors monitor test` now derives the same config root from the supplied `MONITOR.md` path so dry-runs match daemon ticks.

- 3ecc9bb: Add the optional **Interpret** stage (roadmap G14): a cheap agentic digest + significance gate via the user's own AI tool

  A `payload.form: prose` monitor may now have its **per-recipient delta** read by the user's own
  installed AI tool to produce a cheap, natural-language digest and, optionally, an agentic
  significance gate that suppresses a not-substantive change (capabilities C10/C11/C38). The stage runs
  **after** the per-recipient Diff and before Deliver, and only for `prose` — the deterministic-floor
  forms (`structured` / `artifact` / `rendered`) skip it.

  The host-specific tool invocation lives behind a new public `InterpretAdapter` interface
  (`createClaudeInterpretAdapter` shells out to `claude -p`, argv-only, never a shell) — **never** in
  the runtime core (002 §11.1, 006 §2.1). **Agent Monitors ships no model and holds no credentials**
  (C45): Interpret is disabled unless an `InterpretAdapter` is injected into `AgentMonitorRuntime`, so
  the default behavior is fully backward compatible, and summarization inherits the user's existing
  data-governance and egress posture.

  The stage is **best-effort**: a tool failure (missing / errors / times out) falls back to delivering
  the deterministic `rendered` artifact and is recorded — delivery correctness never depends on a model
  call. Every per-recipient verdict (`deliver` / `suppress` / `failed`) is recorded on
  `session_event_state` and surfaced by `monitor explain` (§10.7), so "why nothing fired" is
  inspectable (C12). New public exports: `InterpretAdapter`, `InterpretInput`, `InterpretResult`,
  `ClaudeInterpretAdapterOptions`, `createClaudeInterpretAdapter`, `InterpretDecision`, and an optional
  fifth `interpretAdapter` constructor argument on `AgentMonitorRuntime`.

- 3e197fc: Rewire `net` collapse and Interpret onto the per-recipient seam (roadmap G10 PR-B, 002 §1.1.7/§1.1.8)

  The `net` baseline collapse and the Interpret stage now span **per recipient** off each recipient's
  own baseline cursor, completing the right-of-seam stages of the post-processing pipeline (G10
  complete).
  - **`net` is a per-recipient decision at claim time.** The shared `monitor_events` chain now records
    **every** observation in order, regardless of `baseline-strategy` (the incremental substrate). When
    a recipient claims its unclaimed catch-up span, a `net` monitor delivers only the **newest** event
    per `objectKey` — its delta recomputed against that recipient's cursor → endpoint — and records the
    older intermediates **claimed-but-suppressed**: retained and explainable via `monitor explain`,
    excluded from delivery, never a silent drop. `incremental` (default) delivers all in order. So a
    recipient that was away across several separate windows now gets the correct single net delta against
    **its own** baseline, where before it got one row per window.
  - **Interpret runs once per distinct per-recipient delta.** Two recipients at divergent baselines
    invoke the user's AI tool twice (one per distinct delta, verdict recorded per session); identical
    baselines invoke it once and fan the verdict.
  - **Public types.** `MonitorEventRecord` gains `baselineStrategy` and `MonitorDeliveryProjection`
    gains an optional `netSuppressed` flag. New durable columns (`monitor_events.baseline_strategy`,
    `session_event_state.net_suppressed_at`) migrate additively; legacy rows are treated as
    `incremental` / never-suppressed.

  Backward compatible: a `net` monitor with a single (or co-registered, never-missing) session behaves
  exactly as before — `net` ≡ `incremental` in the degenerate single-observation span. The shared event
  chain keeping every intermediate is the only externally-visible change (`events list` shows N rows for
  a `net` catch-up span; the per-recipient delivery still collapses to one).

- 8a9388c: Make `urgency` optional in monitor frontmatter, defaulting to `normal` (001 §3)

  `urgency` was a required field. It is now optional: an omitted `urgency` flattens to the degenerate
  band `normal..normal`, so the minimal valid monitor is just a `watch:` block and a body. This is the
  gradual-reveal floor — an author opts into mid-session interruption (`urgency: high`) or a `lo..hi`
  escalation band only when needed. Backward compatible: every monitor that already declares an
  `urgency` level or band is unchanged, and the parsed `MonitorFrontmatter` shape is identical
  (`urgency`/`urgencyMax` are still always present after parsing). The default is deliberately
  `normal`, not `high`.

- 7ab21d3: Per-recipient baseline seam + per-recipient Diff (roadmap G10 PR-A, 002 §1.1.2)

  The runtime now materializes **one** shared `monitor_events` row per observation and computes a
  **per-recipient** delta for each projected lead session — the shaped artifact diffed against **that
  session's own baseline cursor** — recorded on the new `session_event_state.diff_text`. Two sessions
  at divergent stored baselines each receive the correct span from one shared observation (capability
  C15). The shared object-level diff is retained on `monitor_events.diff_text` for `events
list`/history display.

  A new durable table `session_object_cursor` holds each recipient's per-object baseline cursor
  (unique on `(session_id, monitor_id, object_key, workspace_path)`, with `baseline_content`
  denormalized for prune-immunity). Cursor semantics: a recipient's first projection of an object
  seeds its cursor caught-up to the pre-event state (a late joiner hears only changes after it
  registered); the cursor advances at claim (`markClaimed`); cursors persist across dormancy and
  survive a daemon restart (BP1).

  New public API on `RuntimeStore`: `getSessionObjectCursor` / `seedSessionObjectCursor` /
  `advanceSessionObjectCursor` / `perRecipientDiffsForSession`, the `SessionObjectCursorRecord` type,
  and a `diffText` field on `MonitorDeliveryProjection`. `insertEvent` takes an optional `baseline`
  argument used to seed first-time cursors.

  Backward compatible: a single lead session (or sessions co-registered at the same point) reproduces
  the pre-G10 diff byte-for-byte; old DBs migrate additively (`CREATE TABLE IF NOT EXISTS` + a unique
  index + `addColumnIfMissing(session_event_state, diff_text)`); a legacy `NULL`
  `session_event_state.diff_text` falls back to the shared `monitor_events.diff_text`. The `net`
  baseline strategy (G13) and the Interpret stage (G14) are behaviorally unchanged — they keep
  operating over the shared baseline on top of this substrate (G10 PR-B rewires them per recipient).

- e0b52bd: Add the scheduled-rollup Pace mode (`notify.strategy: rollup`)

  A third notify strategy alongside `debounce` and `throttle`. A `rollup` monitor declares a required five-field cron `window` (and an optional IANA `timezone`, default `UTC`); the runtime accumulates every observation into a durable batch held in `monitor_state.notify_state` and delivers nothing between windows. On each tick it evaluates the `window` cron and, when the window fires with a non-empty batch, flushes the whole accumulation as a single composite delivery (one `monitor_events` row per accumulated observation) and clears the batch. An empty window produces no delivery. The accumulated batch survives a daemon restart.

  `agentmonitors validate` accepts a `rollup` monitor with a `window` and rejects `strategy: rollup` missing `window`. Public API additions: `PendingRollupState` (exported) and the `rollup` member of `NotifyStrategy`. See docs/specs/001 §3.6 and 002 §4.4–§4.5.

- 14c6b94: Add the deterministic **Shape** stage (roadmap G15): author-declared derived
  facts, render-then-diff, and payload form.
  - **New `shape` frontmatter** — `shape.derive` is an ordered list of named
    derived facts, each a CEL boolean predicate over `(snapshot, now)`; `shape.render`
    opts into rendering the shaped state to a stable, byte-identical text artifact.
    When `shape` is declared the runtime diffs **that artifact**, not the raw source
    (002 §1.1.4–§1.1.5).
  - **New `payload` frontmatter** — `payload.form` is one of `prose | structured |
artifact | rendered` (a stable contract the follow-on Interpret stage builds on).
    For `form: structured` a turnkey `payload.transform` runs over the canonical JSON
    snapshot: `jq` reshapes the delivered payload; a `cel` gate of `false` suppresses
    delivery entirely (002 §1.1.6). A malformed transform fails `validate`.
  - Derived facts are a pure function of `(snapshot, injected now)`; the only time
    input is the runtime-supplied tick clock, never an ambient `Date.now()`.

  **New public API:** `PayloadForm`, `PayloadEncoding`, `ShapeConfig`,
  `PayloadConfig`, `shapeSchema`, `payloadSchema`; `computeDerivedFacts`,
  `renderArtifact`, `renderShapeArtifact`, `validateCelPredicate`; `applyPayloadTransform`,
  `validatePayloadTransform`, `PayloadTransform`, `TransformLanguage`, `TransformOutcome`;
  `shapeObservation`, `ShapeStageConfig`, `ShapedObservation`; `DerivedFact`,
  `DerivedFactRule`.

  The transform evaluator is CSP/Workers-safe — both `cel-js` (Chevrotain-based) and
  `jq-in-the-browser` (a PEG parser-combinator) parse and interpret expressions
  without the `Function` constructor or `eval` (the same constraint that drove
  `@cfworker/json-schema` over `ajv`).

  Fully backward compatible: a monitor with no `shape`/`payload` block behaves
  exactly as before (raw `snapshotText` is the diff input).

### Patch Changes

- 8dbda37: `api-poll` change-detection robustness: non-2xx responses error instead of baselining, and `json-diff` warns on non-JSON bodies (Refs #219, #220)

  **Non-2xx responses are now errored observations, not silent baselines (#220).** Previously
  `api-poll` established its change-detection baseline from **any** HTTP response body, including a
  `401` from a missing/invalid bearer token or a `500` error page — so a misconfigured-auth monitor
  appeared to "work" while silently diffing error pages. For the `text-diff` and `json-diff` strategies,
  a non-2xx status now throws a status-bearing error (`api-poll received HTTP <status> from <url> —
check auth/url; not establishing a baseline on an error response`). The runtime records the tick as
  `errored` (no baseline advance, prior baseline preserved), `daemon once`/`run` report it,
  `monitor history` shows `errored`, and `monitor test` reports `Observation failed: … HTTP <status>`.
  2xx responses baseline/diff exactly as before. **Exception:** the `status-code` strategy still treats
  a non-2xx as a legitimate observed signal (the status is the watched object), so 200 → 5xx detection
  is unchanged.

  **`json-diff` against a non-JSON body now warns (#219).** When `change-detection.strategy: json-diff`
  is configured but the fetched body does not parse as JSON, the source attaches a non-fatal warning to
  the `ObservationResult` (the new optional `ObservationResult.warnings` field) and `agentmonitors
monitor test` prints it, steering the author to `text-diff` for HTML/plain-text pages instead of
  silently degrading to text comparison. The `api-poll` scaffold (`agentmonitors init`) and the
  authoring docs now state strategy-by-content-type inline: `text-diff` for HTML/plain pages, `json-diff`
  for JSON APIs.

- 33e2f0d: Add `skippedMonitors` field to `RuntimeTickResult`

  `RuntimeTickResult` now includes `skippedMonitors: SkippedMonitor[]`, populated from the same scheduling decision that gates evaluation. Each entry carries `monitorId` and `nextDueAt` (the earliest time the monitor will be due). `SkippedMonitor` is exported from the public API surface.

- 1836f04: DX polish (issue #153): validate output consistency, urgency error wording, api-poll feedback
  - **validate**: invalid monitors now display the monitor ID (matching valid-monitor output) instead of the full file path; passing a file path shows a `monitor test` pointer
  - **core**: inverted urgency range error no longer duplicates the field name (`urgency: range "high..normal" is inverted` instead of `urgency: urgency range …`)
  - **api-poll `monitor test`**: HTTP status and response body size are now printed after the baseline so authors can spot bad URLs immediately
  - **api-poll observe**: Node `fetch` errors now propagate the underlying network cause (ECONNREFUSED, ENOTFOUND, timeout) in the message, visible in `monitor explain` output

- 50db864: fix(explain): verdict selects highest-severity stage; materialization is pending during debounce

  `explainVerdict()` previously picked the _first_ stage whose status was not `'ok'`. After
  the `healthy` idle status was introduced in #98, a healthy Observation stage short-circuited
  the scan and masked downstream `failure` or `pending` stages (#149 regression).

  The verdict now selects the _highest-severity_ stage using the ranking
  `failure > pending > healthy > ok`. A healthy or idle observation stage can never mask a
  downstream fault.

  Also fixes the Materialization stage status for the debounce-pending case: when the Notify
  stage is holding a batch (`pending`), the Materialization stage now correctly reports
  `pending`/⏳ rather than `failure`/✗ — the absence of materialized events is expected
  behavior while the debounce settle window has not yet expired.

- 745b6fb: Fix: `collapseNetForClaim` now includes `workspacePath` in its object-identity key (regression #186)

  `collapseNetForClaim` grouped claim candidates by `(monitorId, objectKey)` without `workspacePath`.
  For a global (null-workspace) lead session — which receives projections from all workspaces — a
  `net` monitor with the same `(monitorId, objectKey)` materialized in two distinct workspaces had
  both events folded into one net group. Only the globally-newest event was delivered; the other
  workspace's newest event was wrongly recorded as `net_suppressed`, silently dropping a delivery and
  violating workspace isolation (002 §1.1.7).

  The grouping key in both the candidate-group pass and the newest-per-group pass is now the 3-tuple
  `[monitorId, objectKey, workspacePath ?? '']`, matching `advanceCursorsForClaimedEvents` and the
  `session_object_cursor` UNIQUE index. Single-workspace collapse behaviour is unchanged.

- 094fc2b: Fix: rollup not-due window flush now applies `net` baseline strategy and records audit history

  A `notify.strategy: rollup` monitor flushes its accumulated batch through two paths in the runtime
  tick. The **due** path (source poll interval elapsed) routes through `ingest()`, which applies the
  `baseline-strategy: net` collapse (002 §1.1.7) and records a `triggered` `observation_history` row
  (002 §10.7). The **not-due** path — the window fires on a tick where the source interval has _not_
  elapsed, which is the _normal_ operating mode for a rollup monitor with `watch.interval` relaxed to
  match the delivery window (002 §4.4) — was a separate, drifted re-implementation that did neither.

  Effect of the bug: a `rollup` + `net` daily-digest monitor delivered the full play-by-play (N
  events) instead of one net delta on every windowed flush, and the delivery was invisible to the
  audit trail (`monitor explain` / `agentmonitors … history` reported "nothing triggered").

  Both paths now route through a single shared span-materialization helper, so the `net` collapse and
  the `triggered` audit row are applied identically and can never drift again. `incremental` (default)
  behavior, the once-per-minute window guard, and the due-path behavior are unchanged.

## 0.8.0

### Minor Changes

- dfb124a: Monitor `urgency` frontmatter now accepts an authored band (`urgency: normal..high`); a bare scalar
  is the degenerate band `x..x`. A source observation may carry an optional `salience`, and the runtime
  resolves the effective urgency as `clamp(salience ?? band.lo, band.lo, band.hi)` — so a source can
  escalate a single observation only within the author's band, clamping outside it. An escalated
  observation arriving in a held debounce batch flushes the whole batch early (it is not split).

### Patch Changes

- 07f8cf7: Align the generated `urgency` JSON Schema pattern with the Zod parser's whitespace tolerance. The parser trims surrounding whitespace before validating (so `urgency: ' normal '` and `' normal .. high '` are accepted), but the generated editor-hint schema previously rejected leading/trailing whitespace. The pattern now allows it (`^\s*…\s*$`), so schema-based validation and the authoritative parser agree.

## 0.7.0

### Minor Changes

- 5c748a4: `daemon once` and the `daemon run` periodic tick log now report monitors whose `observe()` errored on a tick instead of printing a clean `emitted 0 event(s)`. The runtime tick result gains an `erroredObservations: { monitorId, message }[]` field (populated from the same path that records each `errored` row in `observation_history`), and the CLI surfaces a non-zero errored count plus each errored monitor's id and message without a verbose flag. A genuine no-change tick is unchanged, so an author can finally distinguish a broken source from a watched target that simply hasn't changed.
