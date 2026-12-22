# 008 — Reliability & Process Hygiene

> **Status:** Draft
> **Depends on:** [000-principles.md](./000-principles.md), [002-runtime-delivery.md](./002-runtime-delivery.md), [003-source-plugins.md](./003-source-plugins.md), [005-cli-reference.md](./005-cli-reference.md), [006-agent-integration.md](./006-agent-integration.md)
> **Covers:** the containment boundary, spawned-process lifecycle bounds, crash-survival and
> the restart sweep, identity-verified cleanup, the abstention/escape taxonomy and the
> abstention warning surface, the containment capability probe and achieved-guarantee
> reporting, the daemon's power posture, and the cross-cutting durable-state-truthfulness
> and verification-gate commitments

---

> **Every normative section below carries its own explicit current/target marking** (this
> banner is orientation, not classification). This document makes the commitments of the
> [reliability & process-hygiene posture](../product/reliability-and-process-hygiene.md)
> normative. The posture doc is the non-normative _why_; this document is the testable _what_.
> Most rules here are **target**, each citing the tracking issue that closes its gap
> ([#469](https://github.com/mike-north/AgentMonitors/issues/469),
> [#470](https://github.com/mike-north/AgentMonitors/issues/470),
> [#478](https://github.com/mike-north/AgentMonitors/issues/478),
> [#479](https://github.com/mike-north/AgentMonitors/issues/479),
> [#480](https://github.com/mike-north/AgentMonitors/issues/480),
> [#507](https://github.com/mike-north/AgentMonitors/issues/507),
> [#426](https://github.com/mike-north/AgentMonitors/issues/426), and the durable-state and
> verification set cited in §9–§10, tracked in milestones M0, M1 and M3). Rules marked **current**
> are already enforced and cite their proving tests. When a target rule ships, move it to
> _current_ with `verified:` references, and add a
> entry file under `docs/specs/changelog/`
> ([004 §5–§6](./004-validation-testing.md)).

## 1. Overview

Agent Monitors is a process the user leaves running (the posture doc's one-line thesis). A
long-running local daemon that spawns other processes loses trust through erosion — leaked
children, warm laptops, strays found in Activity Monitor — so this document specifies the
contract that makes the system **accountable for everything it starts that remains within the
containment boundary**: bounded lifecycles (§3), self-healing restarts (§4), identity-verified
cleanup (§5), honest failure modes (§6), honest capability reporting (§7), and a quiet idle
posture (§8).

Scope: the hygiene of **Agent Monitors' own process tree** — the daemon, channel servers, and
everything monitors cause it to spawn. The user's own workloads are out of scope (§11). These
are reliability guarantees, not a security boundary (§11; the security trust boundary is
[BP4](./000-principles.md)).

## 2. The Containment Boundary

### 2.1 Definition (normative; the vocabulary is in force now — the states it references land with their cited trackers)

A process is **within the containment boundary** iff Agent Monitors spawned it (directly, or
transitively through a monitored command) and it has **not** done both of the following:

- (a) deliberately detached itself into an independent session (daemonized away from the
  spawned process tree), **and**
- (b) erased the marks that identify it as Agent Monitors' (its position in the spawned tree,
  its process group/session lineage, and any platform identity marks the containment
  mechanism of §7 applies).

Every guarantee in this document is scoped to the boundary. A process that does (a) but not
(b) — detached but still identifiable — remains within the boundary and MUST be caught by the
restart sweep (§4.2). A process that does both has **escaped** (§6.2).

**Why this definition matters:** it is what lets §3–§5 be stated without hedges. "No orphans"
is unfalsifiable as an absolute; "no orphans within the boundary, and boundary exits are
either swept (identity kept) or plainly documented as escapes (identity erased)" is testable.

### 2.2 Exhaustiveness (current vocabulary; restart reconciliation and durable abstention diagnostics are current on POSIX; full-boundary deadline reporting and active warnings remain target — #480, #507)

For any process Agent Monitors spawned, exactly one of the following MUST hold at all times —
there is no sixth state:

1. **Live and bounded** — running inside its allowed window (§3).
2. **Cleaned up** — reaped by normal completion, timeout escalation (§3.1), or a sweep (§4.2).
3. **Deferred-reconciliation** — in-boundary but beyond the selected containment rung's
   deadline reach (a re-sessioned, identity-kept descendant on a lower §7.1 rung, §3.2);
   attributable, reported, and reaped at the next daemon start — explicitly **not** bounded
   in the interim, and never silently unaccounted.
4. **Abstained** — suspected ours but unconfirmed; left alone, recorded in diagnostics, and warned about where a current warning surface exists (§6.1; the active warning surface remains #507).
5. **Escaped** — identity erased, outside the boundary; documented limit, not a silent state
   (§6.2).

(States 3–4 are visible, reported non-bounded states; state 5 is the only one invisible to
the system, and the only one the system does not claim to account for.)

## 3. Lifecycle Bounds — "nothing we start outlives its purpose"

### 3.1 Time-bounded execution with platform tree termination (current)

A monitored command MUST run only within its configured window. Escalation begins at the
configured timeout; the hard bound is that timeout plus the fixed **5-second kill grace**,
subject to ordinary OS scheduling. On POSIX, an independent in-group watchdog enforces that
bound even if the command ignores SIGTERM, exits before a descendant, closes inherited
stdio, or the daemon disappears (§3.3). Descendants that leave the original process group
are outside this deadline mechanism and require §4.2 reconciliation (§3.2).

The daemon also retains its identity-verified SIGTERM → SIGKILL escalation (§5). Its readings
at leader exit and every 250 ms during the grace confirm late forks. Those daemon-origin
steps may abstain when the process table is unreadable or continuity cannot be established
across a hand-off between readings. That conservative abstention does not cancel the
watchdog: its own continued group membership supplies uninterrupted identity evidence and
its self-group signals require no process-table read. The daemon's table-read latency no
longer extends the POSIX watchdog deadline.

Windows admission is unsupported and fails closed before spawn. Its retained cleanup
path invokes `taskkill /PID <pid> /T /F` at timeout and repeats the forceful tree
kill after the grace as a defensive retry, only while the direct child remains unreaped.
The independent POSIX watchdog does not provide a Windows daemon-death guarantee.

**Verified:** timeout/no-orphan cases in `plugins/source-command-poll/src/index.test.ts`;
`identity-verified-cleanup.test.ts` and `identity-verified-cleanup.read-window.test.ts` in that
directory retain all daemon-gate assertions while injecting late watchdog scheduling and loss
of its SIGTERM protection, so the
independent deadline cannot mask a broken identity gate. Unmodified real watchdogs are
exercised by `apps/cli/src/commands/daemon-restart-sweep.integration.test.ts`.

### 3.2 Full-boundary bounds (target — #480, with #478 as reconciliation)

An in-boundary descendant that leaves the original process group/session while keeping its
identity (§2.1) MUST be either **bounded at the deadline** or placed in the **reported
deferred-reconciliation state** (§2.2 state 3) — never silently unaccounted. Which of the
two applies is a property of the selected §7.1 rung: on a rung whose containment mechanism
tracks descendants across re-grouping/re-sessioning, timeout termination reaches it directly
at the deadline (a true lifetime bound); on lower rungs it enters deferred-reconciliation —
attributable and reported in diagnostics, reaped by the restart sweep (§4.2), and **not
bounded in the interim** (a daemon start that never happens leaves it running; the report is
what keeps that honest). Only rungs that enforce the deadline may describe themselves as
providing a lifetime bound for this class (§7.2's report MUST reflect the distinction).
Until [#480](https://github.com/mike-north/AgentMonitors/issues/480) lands this is a **known
current gap**: such a descendant survives the §3.1 escalation without even the
deferred-reconciliation reporting.

**Test implication:** a command that re-sessions a child (keeping its identity marks) MUST —
on a kernel-containment rung — see that child terminated at the deadline; on the fallback
rung, the child MUST be reaped by the next daemon start (regression for the
detached-descendant survival reproduced during this spec's review).

### 3.3 Bounds must not require a live daemon (current on macOS/Linux — #470)

Every POSIX command admission starts a detached launcher and an in-group watchdog using the
running Node executable. The watchdog registers referenced timers for the absolute timeout
and timeout-plus-grace, then acknowledges arming through a short-lived intermediate. The launcher
waits for that acknowledgement, reaps the intermediate's successful exit and drains its IPC
channel before native exec, regardless of which readiness event arrives first.
The watchdog is thereby reparented without changing its group, so it is never a waitable child
of the authored command; a command may reap all its own children without waiting on the bound.
Only then does the launcher replace itself with the authored command. The command retains the recorded PID,
original group and inherited life mark. Missing launcher support, failed watchdog startup,
failed timer registration or an elapsed admission deadline fails closed: authored work does
not run, and observation health reports an execution failure.

The launcher uses the packaged native binding to retain the PID without Node's abort-on-exec-error
path. Linux uses libc `execvpe`, matching glibc's ENOEXEC shell fallback; musl admission is unsupported.
macOS uses `execve` with libuv's ordered search: retry EINTR, continue EACCES/ENOENT/ENOTDIR, stop
on other errnos, and prefer EACCES at exhaustion, otherwise the last errno. Slash-containing names
bypass search; empty PATH components use the bare filename. Authored relative paths and symlink/`..`
components stay intact, resolved by the command cwd set before exec. Arguments and environment
strings containing NUL are rejected before the native call, preserving normal spawn's failure
semantics. It restores every catchable signal to its default and clears the signal mask before exec,
matching normal spawn. A private close-on-exec status pipe carries arming/errno diagnostics and
closes on successful replacement; settlement consumes its complete status before classifying an
exit. Writers retry short writes; missing frames, trailing incomplete bytes, unknown kinds and
invalid schemas fail closed, while fragmented valid frames are accepted. If error status cannot be
written at all, the helper exits by signal rather than allowing a normal exit to masquerade as a
command result. Ordinary exec errors name the program and errno, preserve failing health and the
previous baseline, and create no abort/core/crash report. All Node helpers, including the
intermediate, use absolute Node and native-module paths and need only the command-life mark in
their startup environment. They exclude authored and inherited variables, including `PATH`,
`HOME`, `TMPDIR` and `NODE_OPTIONS`. The command receives the complete intended environment through a separate
asynchronous configuration pipe, with only the deliberate ownership-mark override. Native exec
receives it as envp; Linux installs the authored PATH just before `execvpe` for libc lookup.
Helper argv does not consume the authored environment's plain-spawn admission budget. Private
descriptors close at exec; standard input/output/error and the explicit macOS life-token descriptor below survive. Admission clears their
close-on-exec flags with a variadic `fcntl` call and verifies each with `F_GETFD`. It also
reads status with `F_GETFL`, clears only `O_NONBLOCK` through `F_SETFL`, and verifies blocking
mode with another `F_GETFL`. Access mode, append mode and unrelated flags remain intact.
This restores native spawn I/O semantics after Node helper startup; ordinary stdin is still
`/dev/null`. Failed calls, failed read-backs, a remaining `O_NONBLOCK` or
a remaining `FD_CLOEXEC` fail closed with `Could not retain command stdio`, retaining the baseline
without running authored work. On macOS, durable ownership admission also supplies the journal's
private life-token tuple (§4.2). The asynchronous launcher opens the token with `O_NOFOLLOW | O_NONBLOCK`, then
requires a regular file with the committed device/inode from fstat before starting authored
work. FIFO, directory, socket and symlink replacements refuse promptly even after control EOF;
token opening cannot wait for a FIFO writer before watchdog arming. `O_NONBLOCK` remains set
on the validated regular-file descriptor, where it has no I/O effect. After watchdog
arming and resource-limit restoration, it clears only that descriptor's `FD_CLOEXEC` and verifies
the flag is clear. Missing/replaced files, failed flag calls or failed read-back refuse authored
exec with a life-token diagnostic and preserve the previous baseline. The watchdog never inherits
that vnode: it retains its existing readable environment ownership. Ordinary shell fork/exec
children inherit the token; commands that close extra descriptors can remain unprovable.
Missing native binding support
fails closed with a platform-support explanation and the underlying loader error. Other startup
or native-initialization failures preserve their own detail without a module-loading label.

**Current Linux adopted-watchdog lifecycle:** a PID 1 observer or an existing child subreaper
MUST reap its own adopted watchdog zombies without consuming exit statuses belonging to libuv.
The watchdog directly reports its PID, current parent and kernel birth time over a separate
Linux-only pipe. Partial writes MUST complete and that descriptor MUST close before any timer
is armed: an already elapsed watchdog deadline cannot kill the messengers before registration.
That pinned lifetime may remain pending while its reported intermediate is still the parent,
but cannot be waited on yet. On registration or arming failure the Linux intermediate drains
and reaps its own unarmed watchdog before reporting failure. Reaping MUST use only positive, specifically reported PIDs
with `WNOHANG`, after a fresh synchronous `/proc/<pid>/stat` read verifies zombie state, this
observer as parent, the pinned birth time, and the original launcher's group and session. A live
child, a PID with another parent, a recycled PID, or unreadable identity MUST never be waited on.
No wildcard wait, process signal, general SIGCHLD handler, or automatic subreaper enablement is
permitted. Ordinary Linux observers and macOS perform no reaping. A transient outstanding
watchdog is polled with an unreferenced timer; the timer stops when no reported lifetimes remain.
For example, a libuv-spawned authored command keeps its real exit code while an adopted watchdog
is reaped. This wait-only identity does not extend the ownership/signal rules in §4. The watchdog
still cannot be waited on by authored work and retains its independent self-group deadline across
observer death. Verified by `plugins/source-command-poll/src/watchdog-reaper.test.ts`,
`watchdog-registration.test.ts` (before-timer registration and unarmed failure),
`watchdog-reaping.test.ts` (native Linux subreaper, authored and unrelated libuv exit codes), and
`watchdog-reaping.docker.test.ts` (12 real observations as PID 1 without an init).

Koffi 3.3.7 is vendored into both `@agentmonitors/source-command-poll` and
`@agentmonitors/cli`; neither published manifest depends on `koffi` or `@koromix/*`.
Each tarball carries the JavaScript wrapper, MIT license, integrity/hash manifest and
unmodified prebuilt `koffi.node` files for `darwin-arm64`, `darwin-x64`, `linux-x64`
and `linux-arm64` (glibc only). Refresh with `node scripts/vendor-koffi.mjs` (also
`pnpm fix:vendor-koffi`). The single version constant controls all five downloads;
the script verifies each registry `dist.integrity` SHA-512 before extraction and
records each shipped file's SHA-256 and source. Offline script tests verify these
bytes and reject tampering.

Our module resolves `../vendor/koffi/load.cjs` relative to its own ESM URL or CJS
filename, identically in the source package and CLI bundle. The daemon loads it
lazily for resource-limit capture and Linux watchdog reaping through one shared parent-side
binding and libc handle; the asynchronous launcher loads its own binding in its own process. The
loader allowlists the platform/architecture and, on Linux, synchronously reads
`/proc/self/maps` once before loading exactly that package's binary. Admission
requires an exact file-backed `libc.so.6` or older `libc-2.N.so` basename,
including deleted real files. Positive evidence must have an absolute filesystem
pathname. Kernel synthetic or synthetic-looking names (`/memfd:…`, `/dmabuf:…`,
`/SYSV` plus eight hex digits, `/dev/zero`, `/anon_hugepage`, `/secretmem`, and
bracketed pseudo-mappings such as `/[aio]` or `[anon:…]`) and nonabsolute/pathless
records never establish glibc. This also excludes `anon_inode:…`. Device numbers
do not determine eligibility: container overlays can use anonymous devices for
real files. Every musl-shaped name (`ld-musl-*.so.1` or `libc.musl-*`) still
refuses before native loading, even beside real glibc and on synthetic mappings.
Classification checks every slash-delimited segment and every colon/bracket-delimited
label segment, including direct `memfd:`, `dmabuf:`, `anon_inode:` and `[anon:…]`
labels. Wildcards may span these delimiters too, so punctuation inside a legal
musl name cannot hide it. Musl wildcards include CR, U+2028 and U+2029 retained in names.
Maps text cannot reliably distinguish caller labels from real paths under a
synthetic-looking root directory. Such paths cannot establish glibc, but they
cannot hide musl either. Harmless musl-shaped labels or directory segments cause
needless refusal by design; ambiguous names must never admit a non-glibc host.
Unreadable, empty, malformed or unrecognized libc evidence refuses
with `glibc is required`, including static Node builds without a mapped libc.
Neither diagnostic reports nor subprocesses supply evidence. After admission,
the native `gnu_get_libc_version` symbol provides a second consistency check.
Non-Linux platforms never read maps. `scripts/koffi-loader.test.ts` verifies
these admission and no-native-load refusals with injected mappings;
`scripts/vendor-koffi.test.ts` verifies both packaged copies and digests. Koffi's indirect entry point has
no explicit-native hook, so the refresh script makes a minimal checked shim: replace
its detect/load stanza with a factory argument, return its exports and close the
factory. This retains upstream wrapping/version checks while bypassing its native
search. The watchdog and intermediate need no native binding; they inherit the
launcher's group and already use embedded programs. Unsupported platforms or
architectures (including Windows and musl), missing or corrupt binaries fail closed
with the platform name and underlying error; no unbounded plain spawn or source
build is attempted. Koffi's build-from-source fallback does not link on macOS 27.3
with CMake 4.3.4 and Apple clang 21 (`napi_*` undefined), so nothing may rely on it;
we never trigger it.

Arming uses asynchronous spawn and pipe acknowledgements; it never waits on a
synchronous subprocess or blocking IPC open. Linux native admission performs the single
synchronous procfs maps read described above. The watchdog ignores SIGTERM/SIGINT and signals
its **current group** with `kill(0, SIGTERM)` and `kill(0, SIGKILL)`. It never changes group;
its continued membership prevents that group ID being recycled. Neither daemon EOF, command
exit, nor closure of inherited command descriptors cancels its timers. No Linux-only
parent-death facility or PATH utility is required.

After direct-command output has settled, a normally completed finite observation sends an
explicit completion request over a private descriptor. The watchdog ends its entire current
group, including itself and any remaining background work. It never cancels the deadline on
an apparently empty process-table snapshot: a fork-and-exit hand-off can evade such a read.
Timeout failures instead retain the full kill grace. EOF alone leaves both referenced timers
armed. This uses no additional process-table subprocess or idle polling. A shutdown request
can also end the group after the leader has exited while output capture remains in flight.

Restart reconciliation MUST preserve the original group's verified watchdog when any member's
ownership or identity is uncertain (§4.2). Groups without a verified watchdog retain
per-process cleanup rather than claiming preservation of a nonexistent bound. It withholds cleanup for that recorded group
and records a per-PID `abstained` outcome explaining that the group bound was preserved
and why. The watchdog retains its original timeout and kill grace after restart; a
new daemon cannot extend them. Fully verified groups are still reaped, including the
watchdog, through each process's own signal gate. No other member's evidence authorizes
a watchdog signal.

Deadlines use the shared OS monotonic clock: launcher startup consumes the configured window,
and wall-clock corrections cannot extend it. Capturing that native clock keeps host scheduling
clock virtualization from changing the execution epoch. Timer segments are capped at Node's maximum
delay, including the maximum configured timeout plus the grace, without integer overflow.

**Verified:** `plugins/source-command-poll/src/self-bound.test.ts` covers ordering, injected
arming failure, near-limit environment admission compared with plain spawn, helper environment
isolation, child-reaping command compatibility, reparenting/group membership, intermediate-exit
failures, native standard-stream close-on-exec and nonblocking clearing, preservation of other
status flags, flag-operation/read-back failures,
restricted PATH, literal argv, preserved PID/mark, event-loop progress and
absence of synchronous arming APIs. `stdio-semantics.test.ts` uses Perl native I/O to verify
8 MiB stdout/stderr writes and a blocking stdin read with delayed input at the admission seam
without a C compiler. `exec-semantics.test.ts` compares all native signal
dispositions/mask bits with plain spawn on macOS/Linux, verifies errno diagnostics and absence
of owned crash artifacts, and covers authored/inherited Node preload and module options. `watchdog-program.test.ts` covers self-group targeting,
referenced timers after EOF, completion/shutdown self-group termination, clock correction and
maximum-delay arithmetic. `global-state.test.ts` forces an actual nested test timeout and
proves that the successor sees the original PATH and instrumentation.
`apps/cli/src/commands/daemon-restart-sweep.integration.test.ts` SIGKILLs a real daemon running
a hanging command and descendant, with both ordinary and closed command stdio, and proves
the whole original group terminates without another daemon.

Re-sessioned descendants remain §3.2/§4.2 reconciliation work. Windows daemon-death bounds
remain unimplemented; this guarantee is specifically for macOS/Linux.

### 3.4 Daemon filesystem lookup isolation (current — #775)

The daemon MUST run monitor discovery, file reads and revalidation, and native
workspace and socket lookups for channel heartbeat matching in child processes.
A stalled lookup for one workspace leaves other workspace ticks runnable and
cannot keep the daemon process open on shutdown. The daemon also runs the bundled
`file-fingerprint` source's whole `observe()` in a child (#790), as described below; so does
`daemon once` ([002 §10.1](./002-runtime-delivery.md)).

Monitor work uses up to four reusable children. Admission groups jobs by the requested scan
directory or the parent directory of a file or metadata lookup. It accepts at most 32 pending
jobs per directory and 128 across the pool. Directory keys use the requested absolute spelling.
For example, a scan stalled through a symlink leaves scans of sibling directories eligible.

**Start-up and inactivity limits (_current_, issue #873).** The daemon starts each child with an
argument asking it to report, in its first message, that it has started. A child started without
the argument, as by a daemon of an earlier release still running after an in-place package upgrade,
sends nothing but what its requests ask for. A job assigned to a child that has not sent it has a separate 30-second start-up
limit, and its inactivity deadline starts at that message. A job assigned to a started child starts
its one-second inactivity deadline at assignment. Starting a Node process on a loaded or
CPU-throttled host therefore does not count as a stalled lookup, while a stalled lookup is still
bounded by the inactivity deadline. Both limits apply to every pool. The inactivity deadline
uses elapsed time independently of monitor cadence, debounce, and the daemon wake interval. Monitor
discovery reports progress as directory entries, file reads, and parses complete, and streams
parsed results with backpressure. A scan is accepted in full when its child completes, including
duplicate-ID detection. A progressing scan can exceed one second of total elapsed time.
A failed scan publishes no partial results. An unavailable definition cannot authorize new work,
and failed metadata lookup cannot prove absence. Monitor intake opens nonblocking and accepts
regular descriptors ([001 monitor input admission](./001-monitor-definition.md#monitor-input-admission-current)).

Heartbeat alias resolution has a separate child and an independent idle check. A batch admits
at most 256 records and 256 distinct native lookups, with a 50 ms time budget inside the child
and a one-second parent inactivity deadline. Each check submits one batch. Exact bindings
require no filesystem lookup. A fresh heartbeat with an unresolved binding remains eligible,
including when the pool refuses the batch. A registry-directory read failure retains its
existing lease treatment ([006 §12.8](./006-agent-integration.md)).

At expiry or shutdown, the daemon disconnects the child and sends SIGKILL through its verified
live handle. A heartbeat batch also retires its child when native calls remain outstanding.
Retirement releases the live slot immediately. An uninterruptible kernel wait can keep a retired
child unreaped. New monitor jobs for its directory are refused until it exits.
The monitor pool reserves space for up to 16 unreaped jobs and the heartbeat pool for up to
eight. Each running job reserves room to retire, and admission fails when the pool has used its
full unreaped allowance. Shutdown releases IPC and gives the signal without waiting for child exit.

**Bundled source observation (current — #790).** The daemon registers `file-fingerprint` with
its own name, scope schema, cadence and statefulness, but sends each `observe()` call, with its
scope, previous checkpoint, time and workspace path, to a separate pool of up to four reusable
children that run the same source package. The child does the source's glob expansion, `stat`
calls and file reads. Admission keys each observation by the static base directory of every glob
and ignore pattern: the pattern's longest prefix of segments without glob syntax, resolved
against the source's glob directory (the resolved `cwd`, else the workspace path). A pattern with
no glob syntax is keyed by its file's parent directory, and a relative pattern with no glob
directory is not keyed. Two observations conflict when they share any key, with the
per-directory, pending, unreaped and retirement rules above (16 unreaped jobs). An absolute
pattern into another mount is therefore keyed by that mount's path: a child stalled there, even
unreaped, does not hold sibling monitors of the same workspace. The child reports progress after
each glob or ignore expansion, each matched file's sample and each departed file's existence
check, at most every 100 ms. An observation fails after 10 seconds without progress, measured
from assignment (or from a new child's first message, above) and reset by each report. There is no total elapsed bound, since each report is a
completed step over a finite match set; one glob expansion or one file read must still finish
within the window. A timeout, refused admission, child failure or source error rejects the call;
a source error keeps its message, `code` and stack. The runtime treats
that as an errored observation ([002 §2.1](./002-runtime-delivery.md)): it records the error,
keeps the previous source checkpoint, materializes no event, and consumes the attempt, so the next
eligible poll retries from the old baseline. Other workspaces' ticks and shutdown proceed as for
monitor lookups. `daemon once`, `monitor test` and other in-process callers still run the source
in process. No bundled source does filesystem work on configured paths in `watch()`. Third-party
or embedder-registered sources still run `observe()` and `watch()` in the hosting process; the
source contract (003 §2) is unchanged.

A child exits by SIGKILLing itself when its IPC channel closes. This covers a daemon that dies
without cleanup (SIGKILL, OOM): `process.exit()` would wait for a threadpool thread blocked in
`open()`, leaving an orphan.

**Verified by:** `apps/cli/src/daemon-filesystem.test.ts` (directory scopes, glob-base keys,
replacement, incremental discovery, inactivity deadlines with progress, and error codes),
`apps/cli/src/commands/daemon-filesystem.integration.test.ts`
(FIFO isolation and SIGTERM, including a `file-fingerprint` read stalled in a FIFO open, and a
helper blocked in a FIFO open exiting after its daemon is SIGKILLed),
`plugins/source-file-fingerprint/src/index.test.ts` (progress reports), `apps/cli/src/transport-heartbeat.test.ts` (binding budgets),
`apps/cli/src/commands/daemon.test.ts` (fresh unresolved leases), and
`libs/core/src/runtime/monitor-cadence.test.ts` (overlap, post-arm edits, and cron rollover).

## 4. Crash Survival — "it survives its own death without leaving a mess"

### 4.1 In-flight work stays bounded across daemon death (current on macOS/Linux — #470)

§3.3 enforces the original-group bound independently of daemon liveness. Graceful SIGTERM,
SIGINT and IPC stop additionally abort new command admissions and actively SIGKILL each
in-flight command group through the daemon's existing identity gate before the observation
settles and the daemon exits. If the command leader has already exited, its still-live
watchdog accepts a shutdown request on the private channel and kills its own group; command
output capture does not discard this remaining cleanup responsibility. Shutdown does not wait for a long command timeout. Real SIGTERM
and SIGINT cases in `apps/cli/src/commands/daemon-restart-sweep.integration.test.ts` assert
both parent and descendant termination at daemon exit. A late ownership admission cannot
spawn after cancellation (`plugins/source-command-poll/src/self-bound.test.ts`).

### 4.1.1 A dead daemon is restarted or reported by the next hook (current — #536)

A daemon that dies mid-session — a crash, `SIGKILL`, an out-of-memory kill — does not stall
delivery silently. The next delivery hook (`hook deliver`) for the workspace pings the daemon once
and, finding none, starts or joins a replacement through the shared start-or-join path
([002 §10.2](./002-runtime-delivery.md#102-daemon-run--continuous-loop--unix-socket-server)) and
delivers in the same hook, or tells the agent exactly why it cannot: `pending`, `backoff`,
`refused`, `failed` or `uncertain` ([006 §5.2](./006-agent-integration.md#52-behavior)). The bound
is one hook: there is no supervisor, so a session that fires no hooks (an idle channel-only
session) stays without a daemon until its next prompt; its channel reports the loss on stderr.

Automatic restart applies only to a workspace on its derived default socket and database, and is
rate-limited by the start-attempt record's backoff (5 s doubling to 10 min), so a daemon that
keeps failing produces at most one spawn per backoff interval. A replacement reuses the workspace
database: unread events, cursors and source state survive (§4.2 sweeps the dead life's commands at
its start). An explicitly ended session is never reopened by a restart
([002 §6.1](./002-runtime-delivery.md#61-session-identity)). With a reachable daemon, a hook does no
recovery work.

Proven through real processes by `apps/cli/src/commands/delivery-liveness.integration.test.ts`.

### 4.1.2 Visible daemons (current — #857)

A daemon left on the global socket by enabling its workspace is reported with its stop command
([002 §10.3](./002-runtime-delivery.md#103-socket-path-resolution)). `daemon stop` with nothing
listening is a success, and a hand-started daemon still idle-reaps unless `--reap-after-ms 0`
([005 §9](./005-cli-reference.md)).

### 4.2 The restart sweep (current Linux and macOS cleanup for command-poll; adjacent hygiene remains target — #426)

Before its first tick, the daemon reconciles command work from dead previous lives in its
workspace. The owner-only workspace database contains `command_lives`, `command_pids`, and
`restart_sweeps`. The journal uses its own connection with `synchronous = FULL` and commits a
random daemon-life nonce, boot identity, workspace and daemon
`(pid, pgid, startTime)` at the first awaited command admission, before any command can spawn. The command source applies that nonce as
`AGENTMONITORS_COMMAND_LIFE` after the authored environment and synchronously records the direct
PID before returning to the event loop. Ownership admission is awaited before spawn: the life row is
created only when a command actually needs its mark. A sweep with readable journals and no previous admitted
lives records a complete empty pass without boot, process-table or environment queries. Pending
old lives are still reconciled before IPC readiness and the first tick; this is not deferred
cleanup. No command timeout or test timeout is extended. A SIGKILL during spawn still leaves the precommitted nonce
available for discovery. Normal direct-child exit retains both the life nonce and the numeric
original-group suspicion: it cannot discard accounting for surviving descendants. At subsequent
awaited admissions, a readable process-table snapshot retires hints with neither a PID nor group
member present, preventing completed empty groups from accumulating throughout a daemon life.
Unavailable discovery retains hints. Spawn/exit bookkeeping during a read retains that refreshed
hint; older unchanged empty hints can still retire under continuous unrelated admissions. An
earlier snapshot cannot retire refreshed work. The life nonce remains available for marked detached work.

Another daemon can write the same journal while a sweep runs: process sampling is asynchronous and
happens outside any journal transaction. The sweep therefore re-validates the journal inside a
short write transaction (`BEGIN IMMEDIATE`) at each irreversible act, and never holds the write
lock while it samples processes:

- **Signals.** After the final identity reading and before a signal (or one batch of signals), the
  sweep locks the workspace journal and any open legacy journal, and reads the lives admitted since
  its snapshot. It holds the locks only until those synchronous signals have been sent. An owner
  admitted since the snapshot MUST NOT be signalled, even when its process carries a stale life's
  mark, and MUST NOT anchor its group. An admission therefore commits either before the check, which
  protects its owner, or after the signals. Signals are withheld, with a recorded reason, if a
  journal stays locked by another writer for 50 ms, if a new life has no known owner identity, or if
  a legacy journal appeared after the snapshot.
- **Retirement.** A life is retired only if every PID hint it has at that moment was accounted for
  by this sweep. Otherwise the life and its hints stay for a later sweep, with an abstention.
  Discharging hints during discovery likewise deletes only the hints the sweep considered.
- **PID hints.** A sweep records a hint only while its life row exists, in the same statement, so it
  cannot leave a hint that no later sweep enumerates. A live daemon commits its own life row, if
  another daemon retired it, together with the hint, so its commands are always recorded. Retiring a
  life also removes hints without a life row that earlier releases left in that journal.

A daemon that Agent Monitors starts in the background does not inherit the marks of a monitor
command that started it, so a sweep in any workspace leaves it alone (`detached-spawn.test.ts`).
A daemon that a command runs directly (`daemon run` without `--detach`) still carries that command's
mark. It is protected only once it is a registered owner in the journal being swept; until then, or
in another workspace, it is cleaned up like the rest of the command's work.

**Verified:** `libs/core/src/process/command-journal-concurrency.test.ts` runs these interleavings
against both the workspace and the legacy journal.

Migration 3 creates the workspace journal tables (002 §3.2). Opening the workspace performs no
legacy journal I/O. New lives and sweep receipts go to the workspace journal. Each sweep looks up
`<configured-db>.commands.sqlite` from the working directory captured at open. It verifies the
legacy table definitions through a read-only catalog probe before opening the file writable for
SQLite's rollback recovery. The writable connection reads the legacy schema and lives in a single
SQLite snapshot. An uncheckpointed WAL whose catalog cannot be verified produces an incomplete pass.
A sidecar that appears after open is visible to a later sweep. An older daemon can continue writing
to its own journal. The sweep applies the same owner and signal checks to both stores, and it
writes PID hints and retires lives in the store that already contains them. Legacy rows and
historical receipts are never copied. Once its lives are retired, the old file stays in place.
The sweep recognizes the workspace database only once if the sidecar is an alias of that file.
Migration 3 adopts compatible tables already installed through that alias. Tokens for those lives
may still use the legacy alias's token directory.
A life recorded in two distinct journals gets one abstention and makes the sweep incomplete.
Both copies and their hints are retained, and neither copy authorizes cleanup for that life.
If the legacy journal cannot be read or opened for writes, or its records are exposed through views,
the sweep records an incomplete receipt and withholds cleanup because it cannot account for
every owner.

On macOS, that same pre-spawn admission commits the canonical path, unsigned device and inode
of a fresh, exclusively created `0600` regular file in the journal's owner-only
`<canonical-db>.commands.sqlite.tokens` directory for new lives. Legacy lives retain the
`<configured-db>.commands.sqlite.tokens` directory used by the earlier journal. File and
directory reservations are synchronized before
the FULL-synchronous life-row commit returns. Resource-limit capture and other pre-spawn refusals
occur after this admission. A crash between file creation and row commit leaves an inert orphan
file: the sweep MUST NOT discover authority by scanning token files or reconstructing missing
metadata. A handled admission failure confirms row absence before releasing only the exact
device/inode reserved by that attempt; a retained row or unreadable commit state preserves
the reservation. It rotates the uncommitted life nonce so the next admission on the same journal uses
a fresh pathname even if release failed or the pathname was replaced. A leftover file has no
committed row and remains inert. This failure path never rotates or removes a committed life.
Old rows without vnode metadata retain only their original environment-based behavior.
The file stays reserved until existing life-retirement conditions discharge pending attribution
and occupied suspicions; retirement revokes the row before removing the exact recorded file.
A missing/replaced token is never recreated for an old life. In-memory journals do not create
persistent vnode ownership.

The sweep reads the platform process table and inherited ownership marks, independently of current
parent, group or session membership. A marked live member also confirms the identities of its
current process-group members, including children that cleared their environment while staying
in that group; their recorded start times carry that confirmation after the marked anchor exits.
A bare stored PGID never confirms a group, and a registered live daemon owner is never an anchor.
An exited or sweep-reaped direct child's numeric identifier remains an original-group suspicion until
reconciliation: an unmarked survivor in that group must receive an abstention and retain its
life when no marked anchor can confirm membership. Direct-child exit alone cannot erase that
accounting obligation. A confirmed reap cannot erase it either: the suspicion survives journal
reopenings until the group has no remaining members, when its life can retire. Numeric suspicion
alone never authorizes a signal. Every newly confirmed marked group, including a detached group
with no recorded direct child, gains a durable numeric suspicion before its anchor is signalled.
An unmarked survivor discovered only after that signal receives an abstention and keeps the life
retryable across journal reopenings. Empty recorded groups retire their hints in a batch.
Marker discovery is bracketed by process-table readings: a group anchor must keep its start time
and group across the readings before it can confirm any members. A recycled PID cannot transfer
a marker from its new process onto unrelated members of its former group. Changed anchors are
recorded as abstentions and are not retried during that startup. This includes a re-sessioned descendant that kept its mark.
A process that detached and erased the mark before discovery is an escape: it is never guessed at
or warned about. A positively running recorded daemon owner is left alone. PID/start-time equality alone does
not prove liveness: a zombie/dead owner no longer supervises work and does not suppress
reconciliation or enter the protected live-owner set. Unavailable terminal evidence withholds
reconciliation with a recorded reason. Missing owner identity on
the same boot is an abstention, not permission to assume the owner died.

Every candidate is signalled individually through `sendVerifiedSignal` with a recorded-process
target. Inside that gate, fresh process identity and boot are checked again, along with the inherited
mark for a candidate discovered through that mark. A group-confirmed candidate instead carries
its positively observed membership and immutable process identity. A changed/missing boot, changed
start time, missing/unreadable required mark or unavailable process table withholds cleanup. The
process-identity reading follows boot and mark checks, so identifier recycling during either
earlier query cannot leave stale identity evidence. Linux performs those queries separately
for each candidate. When several marked candidates are present, Linux retains per-PID
ownership reads but collects their vetoes before a final shared identity reading, including
across groups. macOS batches the fresh boot, required environment marks and final identity
reading for each pass, then invokes the same per-PID signal gates in one microtask turn, before
terminal queries or later discovery can age that snapshot. Stored numeric PIDs are suspicions
only; the sweep never signals a stored PGID.
A recorded group's bound MUST survive any member's abstention when the group contains
a verified watchdog. Discovery identifies that role from
`AGENTMONITORS_COMMAND_ROLE=watchdog` beside the unchanged life nonce in kernel envp,
with confirmed incarnation and group membership. Only the watchdog receives the role from
the launcher. The role never authorizes a signal, and cannot lend another PID ownership.
If that watchdog's own mark becomes unreadable at the final gate, its verified discovery
identity still makes the group possibly bounded: withhold signals and record the unreadability
reason. Without any readable role/ownership evidence, an unreadable process alone cannot
identify a watchdog. Older no-role groups and re-sessioned descendants with no verified
watchdog retain ordinary per-process cleanup: reap verified members and abstain on the rest.
If the final identity snapshot proves every known watchdog absent or replaced, the group
no longer has a verified bound and retains per-process cleanup. Multiple verified watchdogs
are all retained when a group is uncertain; one surviving matching identity suffices. Authored code may set
the role itself; a matching life/identity can then cause withholding (a leak), never a wrong kill.

Discovery, anchor confirmation and final signal-time readings retain uncertainty across
bounded discovery passes; it applies whenever a verified watchdog is found in that group.
Readable mark-erased members still use existing group continuity and are considered first.
A newly appearing unverified incarnation can withhold the remaining signals of a bounded
group. A confirmed terminal identity is carried into later membership checks while its zombie
row remains visible; a recycled PID with a different identity is still new uncertainty.
A terminal watchdog no longer supplies a bound. Fully verified groups, including late forks,
remain eligible. Every target retains its own boot, required mark and start-time checks,
and all restart signals remain positive per-PID SIGKILL, never a stored or negative PGID.

All preservation abstentions from a signal batch are committed together after its per-PID
signal gates settle and before any terminal query or later asynchronous evidence query.
The gates use only the already-read final snapshot; their resolved-Promise handoff issues
no additional process evidence query. Receipt and hint writes MUST NOT run between that final identity
snapshot and the signal batch: a FULL-sync save can age the identity evidence while the kernel
recycles a PID. The only journal operation in that interval is the admission check above, which
writes nothing and waits at most 50 ms for each journal's lock. Linux post-signal terminal queries remain serialized, retaining the
process-table reader's 32-descriptor bound independently of survivor count. macOS retains
shared bounded terminal evidence queries.

**Verified:** injected-reader group-bound cases in
`libs/core/src/process/command-process-journal.test.ts`, and native stock-shell deadline
survival when vnode metadata is unavailable, restricted-command cleanup and fully verified watchdog reaping in
`apps/cli/src/commands/daemon-restart-sweep.integration.test.ts`.

Ownership MUST come from the candidate's own environment or, only on macOS when that environment
is unreadable, its own exact journaled vnode. Matching argv text never supplies ownership.
Linux reads `/proc/<pid>/environ` for exactly the requested identifiers. macOS first reads kernel
`KERN_PROCARGS2`: argc determines exactly how many NUL-terminated argv entries to skip,
then only envp supplies ownership. Nonce-shaped arguments never become ownership. Empty or
padded argv entries, including process-title rewrites, and an unproven envp boundary are
unreadable for that PID; they MUST NOT be reported as readable and unmarked. The reader
skips exactly `(8 - ((execPathByteLength + 1) % 8)) % 8` NUL bytes after the
executable path terminator, as established by XNU's target-pointer alignment on
64-bit Intel and Apple silicon. The separately returned four-byte argc is excluded
from that calculation. Every expected padding byte MUST be NUL; missing/non-NUL
padding or any extra NUL at argv[0] makes that PID unreadable. It MUST NOT scan for
a mark or skip an unbounded NUL run. XNU copies the process's live string area;
process-title rewrites do not update the saved argc or provide a new envp boundary.
Every counted argv entry must be nonempty. The helper parses only the byte count
returned by each successful sysctl call, never the unused remainder of its reused
allocation; a short reply or failed call cannot borrow an earlier PID's evidence.
The reader requires a nonempty, structurally valid envp before accepting its terminator and rejects
duplicate reserved keys and malformed/truncated buffers.

For unreadable macOS envp only, the same stock helper enumerates that PID's descriptors using
`proc_pidinfo(PROC_PIDLISTFDS)` and reads its vnode descriptors with
`proc_pidfdinfo(PROC_PIDFDVNODEPATHINFO)`. A complete detail reply must match all three journaled
fields: canonical pathname, device and inode. Inode values remain exact unsigned 64-bit decimal
strings across JXA. Native replies are copied in bounded bulk reads so pathname length does
not multiply Objective-C pointer accesses. Canonical Unicode paths round-trip through ASCII-escaped
JSON requests. The helper's existing deadline is unchanged. Descriptor enumeration is bounded to 4096 entries; empty, partial, saturated,
failed or malformed replies are uncertainty. An unmatched descriptor, argv-only nonce, readable
conflicting/absent life mark, sibling or watchdog MUST NOT supply fallback ownership. Token files
are revalidated before every ownership request. Discovery and the final signal-time gate each
read the candidate's own vnode; boot and final start-time/group checks remain mandatory, with
identity read last. A vnode holder cannot anchor group-continuity authority for a different
process, including a readable unmarked sibling; only the existing envp-marked anchors retain
their unchanged readable-member path. A fallback failure records its PID and bounded reason. It never authorizes
an unreadable same-group member through group continuity, and any unresolved member continues
to preserve a verified watchdog under the existing veto rule.

**Current command coverage:** readable Node/user binaries retain the original envp path. Stock
`/bin/sh`, `/bin/bash`, `/bin/sleep`, `/usr/bin/curl`, and shell scripts run by `/bin/sh` can now be
reconciled when they retain the admitted descriptor. Ordinary shell children inherit it; each
child still needs its own proof. Commands that explicitly close inherited descriptors remain
unprovable when envp is withheld. Native SIGKILL/restart tests cover a retained `sh -c` plus its
sleep child and curl against a local listener; byte-level tests enforce full-size libproc replies,
exact tuple matching and 64-bit decoding. Admission, uncommitted-file, missing-metadata,
same-group/argv-only and signal-time proof-loss regressions enforce the fail-closed boundaries.
Linux ownership behavior is unchanged. The boundaries are exercised by
`libs/core/src/process/command-life-token.test.ts`,
`libs/core/src/process/command-process-vnode.test.ts`,
`libs/core/src/process/darwin-vnode-proof.test.ts`,
`libs/core/src/process/darwin-command-vnode.integration.test.ts`, and
`plugins/source-command-poll/src/life-token-admission.test.ts`.

One asynchronous `/usr/bin/osascript -l JavaScript` helper is owned by the entire sweep,
accepts batched PID requests over stdin and returns only reserved marks or per-PID uncertainty.
Discovery and fresh signal-time checks reuse that helper; no subprocess starts per survivor.
The helper calls system libc through JXA's Objective-C bridge with Foundation-owned MIB,
output and size buffers. It needs only stock macOS, with no developer tools, Homebrew,
native addon or shipped binary. The daemon never invokes Python or developer-tool probes.
A helper startup failure (synchronous or emitted), timeout or invalid evidence makes the sweep
incomplete with a reason. An unreadable process environment (including protected executables,
another user's processes, exit races and ambiguous argv/envp layouts) without its own valid
vnode fallback records a PID-specific abstention with a reason, never an unmarked/owned guess.
Boot and identity still use bounded system `sysctl` and `ps` calls. macOS terminal evidence
is also batched, and synchronous receipt writes are committed together before the next
asynchronous discovery query. Signal-time ownership queries read only the requested candidate
PIDs; neither platform scans all host environments separately for each survivor. Discovery
remains bounded by the pass limit below.
Neither platform persists or prints process environments. These marks are reliability evidence
within the same-user trust boundary, not protection against deliberate impersonation by code
running as that user.

Diagnostics are durable `restart_sweeps.result` receipts in the journal: `running`, `complete` or
`incomplete`, start timestamp and per-life/per-PID `reaped`, `abstained`, `gone`, `failed` or
`owner-alive` outcomes. A reap includes PID, start-time/group evidence, boot and daemon life;
abstentions include the reason. An empty complete receipt proves the pass ran with nothing to do;
unreadable discovery is incomplete, and an interrupted pass stays running. Each unreadable
same-user ownership mark records an abstention with its PID, without claiming that PID belongs to
the command. An incomplete pass may still reap positively confirmed work. A readable detached
mark-erased escape has no outcome even when an unrelated unreadable PID makes the pass incomplete.
Decisions are saved incrementally, including discovery obstacles before later identity queries.
Gone-PID decisions from one snapshot are committed as a batch before further asynchronous work;
there is no per-gone-PID rewrite of the growing receipt. This keeps empty-hint reconciliation
close to linear without extending startup deadlines. The most recent 20 receipts per workspace
are retained. `reaped` additionally requires
terminal evidence (absence, a different start-time incarnation, or a zombie/dead state), not just
an accepted signal. kill(2) only queues SIGKILL, so a target can still read as running until the
kernel schedules it; the sweep re-reads only such running targets, sending no further signal,
within one confirmation budget per sweep: a single 2-second deadline, set by the sweep's first
confirmation and shared by every later signal batch, PID and discovery pass. A pending SIGKILL (for
example on an uninterruptible process) can stay pending, and the sweep runs before the daemon socket
opens, so the shared deadline keeps the sweep well inside SessionStart's boot wait however many
targets are stuck. After the deadline, each later target gets a single terminal read. A sent signal
whose termination is still unconfirmed at that point is `failed` with a reason.
Later discovery omits ownership reads for the exact PID/group/start-time incarnation already
confirmed terminal; a reused PID with a different identity remains subject to discovery.
Abstained lives remain for later reconciliation. This is the input for #507; no new active warning surface ships here.

Discovery records unchanged ownership uncertainty once per PID and reason per sweep, including across
post-signal snapshots, instead of duplicating it for a numeric suspicion or later snapshot.
When no signal was sent and no target was observed vanishing, it stops rather than
rescanning that same uncertainty. Every observed disappearance follows one rule: preserve the
life and its numeric group suspicion and allow bounded rediscovery from a fresh snapshot.
This includes absence during initial discovery or gone batching, disappearance during anchor
confirmation, absence at the signal gate, and ESRCH during delivery. Record a discovered marked
anchor's group suspicion before confirmation can lose the anchor; that suspicion supplies no
signal authority. Groups first discovered by the final bounded snapshot also gain durable
numeric suspicions, even though no confirmation pass remains. A life admitted before a crash
prevented PID recording requires a second readable snapshot to confirm an initially empty
nonce search. Unavailable or unreadable confirmation retains the life; unchanged ownership
uncertainty does not trigger repeated scans. Natural exit cannot erase a marked late fork.
Retire the life only when a fresh readable snapshot contains neither its nonce nor a member of its recorded groups, and
no recorded PID remains occupied (including reuse by an unmarked process in another group).
One observation of absence earns rediscovery, not repeated scans of an unchanged occupied
hint. Discharge requires pending disappearance, readable ownership, no process carrying the
nonce, and no occupied numeric suspicion. A confirmed reap alone cannot discharge its group
in the same sweep. Anchor-confirmation disappearance decisions are committed before the next
rediscovery query can suspend reconciliation. Identity disagreement and unavailable ownership
still withhold signals.

**Verified:** nonce-only missed-fork, ninth-group retention, ownership/nonce discharge guards,
anchor-disappearance receipt and reap-hint retention regressions in
`libs/core/src/process/command-process-journal.test.ts`.
After signalling or observing a target vanish, discovery takes another snapshot to catch late forks. It processes readable
positive evidence even when unrelated unreadable ownership makes the snapshot
incomplete; that uncertainty is saved before further identity queries and cannot discard the
late fork's cleanup or outcome. The same boot, mark and start-time signal gates still apply.
Discovery considers each PID
only once per startup and takes at most eight discovery passes per old life; if work keeps
appearing, the pass is incomplete and each still-discovered PID gets an abstention reason. This
bounds startup work without guessing at identifiers or repeatedly signalling a disputed PID.

The launcher preserves the recorded command PID and group; the watchdog and authored descendants
inherit the same life mark. A leftover watchdog is owned work: Linux reconciliation records
and reaps its exact PID/start-time/group identity through the same inherited-mark gate as
the command and marked descendants. A command, one descendant and its watchdog therefore
produce three reaped outcomes, including terminal evidence for the watchdog. It never
changes group and cannot survive the group’s self-directed SIGKILL; restart cleanup can end
it sooner. The sweep is reconciliation, not the live lifetime bound of #470. Commands from releases before
ownership journaling cannot be safely attributed and are not heuristically collected. Windows
currently records unavailable discovery rather than claiming a successful sweep. Stray daemons,
channel servers and stale sockets remain the separate #426 scope.

**Verified:** `apps/cli/src/commands/daemon-restart-sweep.integration.test.ts` runs real daemon
SIGKILL/restarts and asserts Linux and macOS direct/descendant cleanup, detached mark-kept cleanup, Linux mark-erased
escape silence, argv-only nonce survival, responsive unrelated PID/PGID survival with diagnostic abstention, previous-boot
recycling despite a retained nonce, and an empty-start receipt. Every owned process is stopped in
cleanup, including assertion failures. `libs/core/src/process/darwin-command-marks.integration.test.ts`
proves envp-only reads with empty/marker-shaped argv and Homebrew off PATH. The marker-reader
integration suite also requires owned evidence or a durable discovery abstention for real
empty-first-argument and retitled workers. `libs/core/src/process/darwin-procargs.test.ts`
rejects initial padding with or without empty arguments and rewritten argv storage.
`libs/core/src/process/darwin-command-marks.test.ts` executes the exact embedded bridge
against full, shorter, failed and differently marked sysctl replies to reject stale-buffer evidence.
The marker-reader
suites cover unavailable tools, malformed/partial responses, per-process unreadability, bounded
helper lifetime, batch reuse and the fresh boot/mark/start-time gates.
`libs/core/src/process/command-process-journal.test.ts`
asserts discovery without a recorded child PID, signal-time mark loss/start-time reuse, unavailable
evidence, live-owner exclusion, group membership, late forks, malformed records, bounded discovery
the distinction between signal acceptance and proven termination, anchor-PID recycling between
discovery readings, reuse of an old daemon PID by the current daemon, and recycling during the
signal-time marker query, zombie-owner reconciliation and unavailable owner-state abstention.
`libs/core/src/process/command-process-marks.test.ts` rejects argv-only nonce ownership, records
an abstention without signalling, bounds queries to requested PIDs, and asserts at most two
host-wide environment scans for startup with 100 survivors (the macOS reader performs zero).
`plugins/source-command-poll/src/command-ownership.test.ts` verifies that failed optional numeric
bookkeeping cannot abandon live command supervision or override the mandatory inherited life mark.

### 4.3 Hardware failure is reconciled, not defeated (current for the §4.2 POSIX command sweep)

A power loss leaves the OS to reap. On the next start, a changed boot identity prohibits signalling
stale identifiers even if their current start ticks or nonce happen to match. This does not promise
survival of physical storage corruption or defeat hardware failure (§11).

## 5. Identity-Verified Cleanup — "we only ever kill what is ours" (current for live signal paths and the POSIX restart sweep — #479, #478; `gc` remains target — #426)

Before sending **any** cleanup signal on **any** path — live reaping, timeout escalation
follow-ups, the restart sweep, `gc` — the daemon MUST positively verify at signal time that
the target process is the one it believes it is. Identifier recycling MUST be safe: a stored
pid (or pgid/session id) whose identity marks no longer match — because the OS recycled the
identifier onto unrelated work — MUST NOT be signalled.

Verification failure is never an error path that escalates to force; it is an **abstention**
(§6.1). The bias is normative: **prefer a leak to a wrong kill.** Killing an unrelated process
is prohibited in every failure mode; a missed cleanup is recoverable and reportable.

**Example (identifier recycling):** the daemon recorded pid 4242 for a poll command, then
crashed; by restart, the OS has given 4242 to the user's dev server. The sweep MUST compare
identity marks (start time, lineage, containment marks per §7's mechanism), find a mismatch,
and abstain — recording a §6.1 diagnostic that names pid 4242 and why confirmation failed (active warning surface: #507) —
rather than kill the dev server. **This example is the promise:** the worst case is a warning,
never collateral damage.

### 5.1 The verification gate (current)

Every daemon-origin cleanup or enforcement signal goes through one shared gate,
`sendVerifiedSignal` in `libs/core/src/process/process-identity.ts`, which verifies and then
signals, or withholds the signal and reports an abstention. No shipped code signals a stored
pid or pgid any other way. The standalone watchdog instead signals only its own current group
with literal target `0`: its uninterrupted membership is identity evidence by construction,
without a recorded numeric target or a process-table race. Identity evidence for daemon signals:

- **Live child handle.** While Node still holds an unreaped `ChildProcess` for a pid, the OS
  cannot reuse that pid, nor the process-group id of a group that child leads (a POSIX
  session/group leader cannot leave its group). Signals sent while the handle is unreaped are
  confirmed. Once Node has reaped the child, the handle proves nothing about whoever holds the
  number now: a reaped single process is treated as gone and never signalled by pid.
- **Recorded identity `(pid, pgid, start time)`**, read from the platform process table
  (`libs/core/src/process/process-table.ts`). A pid paired with its start time names one
  process for that process's whole life. A recorded single process is confirmed only if the
  pid's current start time equals the recorded one.
- **Group continuity.** A process-group id cannot be reused while any member of the group
  exists, so a membership reading taken while the group is provably ours confirms every member
  in it, and every such member is within the boundary (§2.1). A reading is taken while the group
  is provably ours when it:
  - **started** while the leader was still unreaped, even if the leader is reaped before it
    completes;
  - started in the leader's `exit` event, which Node emits in the callback that reaps it (once
    a signal has been aimed at the group, the gate starts this read synchronously from that
    event, which confirms processes forked after the previous step, such as work a SIGTERM
    trap starts before exiting); or
  - finds a member confirmed by an earlier reading still in the group.

  Confirmed members accumulate across the escalation. After the leader is reaped, a step
  signals the group if any confirmed member is still in it; an empty group needs no signal.
  Only a group none of whose current members was ever confirmed (continuity lost) or an
  unreadable table makes the step abstain. Lost continuity has two causes the gate cannot tell
  apart: the group emptied and its id was reused, or a member handed the group to a process no
  reading saw beside a confirmed member (below).

- **Grace-period membership tracking.** A step may ask the gate (`trackMembership`) to keep
  reading the group's membership after it signals, until the next step against the same group
  starts. The command-poll SIGTERM step does. Readings run every 250 ms, one at a time (the next
  is scheduled only after the previous one lands), and each reading that is provably ours by
  the rule above confirms every member it lists. A member that forks a process and later exits
  therefore passes continuity to it as long as the member is alive at some reading after the
  process exists. Tracking stops when the next step starts (which first lets a reading still in
  flight land), when a reading shows the group empty, when a reading shows continuity already
  lost (no later reading can restore it), when its `untilMs` backstop elapses, or when the
  caller's abort signal fires. A reading that fails or is unsupported confirms nothing and does
  not stop tracking; if every reading fails, the next step decides from earlier readings alone.
  Its timers never keep the process alive. The interval trades the hand-off window against
  cost: on macOS each reading spawns `/bin/ps` (about 40–50 ms), so 250 ms keeps `ps` running
  for at most about a sixth of a 5-second grace (about 20 readings); on Linux a reading is a
  pass over `/proc`.

Platform evidence comes from what the platform ships, plus Node: on **Linux**,
`/proc/<pid>/stat` (`pgrp` and `starttime`); on **macOS**, `/bin/ps -A -o pid=,pgid=,lstart=`
(start time to the second). Environment-variable marks were rejected because macOS hides the
environment of platform binaries such as `/bin/sh` from other processes. On any other platform,
including Windows, the table is reported as unsupported: signals rest on the live child handle
alone, and anything needing recorded identity abstains.

**Residual window:** the evidence is a process-table read, which takes time (tens of
milliseconds normally; on macOS up to its 5-second `ps` timeout), and `kill(2)` follows it as a
separate system call. A target that empties and is replaced during that read, or between the
read and the signal, is not detected. Replacement requires the pid space to wrap within that
window, and no portable POSIX primitive closes it for process groups. The same window applies
to the reading that starts while the leader is unreaped, to the one started at its exit, and to
each grace-period reading.

**Hand-off residual:** continuity is re-established only at a reading. After the leader has exited
(before then, the read at its exit confirms every member), a member that forks and exits between
two consecutive readings (one tracking interval plus one read, which grows under load up to the 5 s `ps` cap), while no other
confirmed member is alive, leaves the group to a process no reading confirmed; the next step
abstains and that process escapes the bound (§3.1's stated exception). This needs no pid reuse
and is reproducible with ordinary processes, for example `trap '' TERM; sleep 2; sleep 30 &
exit 0` run as the only surviving member. Without tracking (a caller that does not request it),
the window is the whole gap between steps.

### 5.2 Signal-send inventory (current)

Every place shipped code (`libs/`, `apps/`, `plugins/`) sends a signal, and its disposition.
Keep this table current when a signal site is added.

| Site                                                                                                                                                                                                                                     | Signal and target                                                                                | Identity evidence                                                                                                                                                                                                                                                   | Disposition                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `command-poll` timeout, POSIX (`plugins/source-command-poll/src/index.ts`, `killProcessTree`)                                                                                                                                            | `SIGTERM` to the command's process group                                                         | the read starts while the leader is unreaped (the timeout only fires while the command runs); the members it lists are confirmed, a read at the leader's exit confirms later forks, and readings every 250 ms until the follow-up confirm hand-offs between members | verified; if the leader exits during the read, the reading's members still confirm the group; an empty group needs no signal                                      |
| `command-poll` grace follow-up, POSIX (same)                                                                                                                                                                                             | `SIGKILL` to the process group, 5s later (after the `SIGTERM` step's read)                       | the leader is unreaped, or a member confirmed earlier (at the `SIGTERM` step, the leader's exit or a grace-period reading) is still in the group                                                                                                                    | verified; an empty group needs no signal; abstains (§6.1) only when continuity is lost (a reused id, or the hand-off residual of §5.1) or the table is unreadable |
| `command-poll` timeout and follow-up, Windows (same)                                                                                                                                                                                     | `taskkill /PID <pid> /T /F`                                                                      | live child handle                                                                                                                                                                                                                                                   | verified; the follow-up is skipped once the direct child has been reaped                                                                                          |
| `daemon run --detach` failure cleanup (`apps/cli/src/commands/daemon.ts`, `terminateSpawnedDetachedDaemon`)                                                                                                                              | `SIGTERM`, then `SIGKILL`, to the daemon child it spawned                                        | live child handle                                                                                                                                                                                                                                                   | verified; a child that has already exited is never signalled by pid                                                                                               |
| Daemon filesystem lookup timeout and shutdown (`apps/cli/src/daemon-filesystem.ts`)                                                                                                                                                      | `SIGKILL` to the lookup child                                                                    | live child handle                                                                                                                                                                                                                                                   | verified through the shared gate                                                                                                                                  |
| Daemon filesystem helper channel loss (`apps/cli/src/daemon-filesystem-worker.ts`, `stop`)                                                                                                                                               | `SIGKILL` to itself (`process.kill(process.pid, …)`) when its IPC channel closes or a send fails | its own live pid                                                                                                                                                                                                                                                    | identity-safe by construction; no stored PID target; `process.exit()` would wait for a threadpool thread blocked in `open()`                                      |
| `verify` isolated-daemon teardown (`apps/cli/src/commands/verify.ts`)                                                                                                                                                                    | `SIGTERM`, then `SIGKILL`, to its daemon child                                                   | live child handle                                                                                                                                                                                                                                                   | verified                                                                                                                                                          |
| Node-internal timeouts: `verify --trigger-cmd` (`execSync` `timeout`), the interpret adapter (`execFile` `timeout`, `libs/core/src/adapter/interpret.ts`), the legacy-socket probe (`spawnSync` `timeout`, `apps/cli/src/daemon-ipc.ts`) | `SIGKILL`/`SIGTERM` to the child Node is running                                                 | Node signals through its own child before reaping it                                                                                                                                                                                                                | identity-safe by construction; not routed through the gate                                                                                                        |
| Restart command sweep (`libs/core/src/process/command-process-journal.ts`, `CommandProcessJournal.sweep`)                                                                                                                                | `SIGKILL` to each confirmed process PID                                                          | committed daemon-life nonce (or group membership observed beside a marked anchor), matching boot, dead owner, no owner admitted since the snapshot, and fresh start-time identity; required nonce and boot checked again inside the gate                            | verified; uncertainty is a durable abstention, never a group signal                                                                                               |
| Ownership readers (`libs/core/src/process/command-process-marks.ts`, `systemRead`)                                                                                                                                                       | Node's `execFile` timeout sends `SIGKILL` to its own `ps` or `sysctl` child                      | unreaped child handle held internally by Node                                                                                                                                                                                                                       | identity-safe by construction; not a cleanup of stored identifiers                                                                                                |
| Self-bounding POSIX watchdog (`plugins/source-command-poll/src/self-bound.ts`, `WATCHDOG_PROGRAM`)                                                                                                                                       | `SIGTERM`, then `SIGKILL`, or immediate shutdown `SIGKILL`, to its current group (`kill(0, …)`)  | own uninterrupted group membership; the program never changes group                                                                                                                                                                                                 | identity-safe by construction; no stored PID/PGID target                                                                                                          |
| Command shutdown (`plugins/source-command-poll/src/index.ts`, `cancel`)                                                                                                                                                                  | `SIGKILL` to each in-flight group (Windows: `taskkill /T /F`)                                    | live command target through the existing verification gate                                                                                                                                                                                                          | verified; no unverified numeric kill                                                                                                                              |
| macOS environment helper (`libs/core/src/process/darwin-command-marks.ts`, `DarwinCommandMarkReader.close`)                                                                                                                              | `SIGKILL` to its own JXA child on completion, failure or timeout                                 | unreaped spawned child handle                                                                                                                                                                                                                                       | verified through the shared gate; a reaped helper is never signalled                                                                                              |
| `daemon stop`                                                                                                                                                                                                                            | none sent: an IPC request; the daemon exits itself                                               | —                                                                                                                                                                                                                                                                   | not a signal site                                                                                                                                                 |

Classified as not signal sends: `process.kill(pid, 0)` liveness probes (the startup-lock check
in `apps/cli/src/daemon-ipc.ts`; signal 0 delivers nothing), `process.on('SIGTERM' | 'SIGINT')`
handlers (receiving, not sending), and test fixtures under `apps/cli/src/commands/fixtures/`
(test support, not shipped behavior). The restart sweep uses the recorded-process gate; `gc` (#426) remains target and MUST use the same gate when it lands.
`libs/core/src/process/signal-inventory.test.ts` guards the sweep inventory and gate disposition.

**Verified:** gate unit cases (match, recycled pid, missing process, continuity lost through a
reused group id and through an unseen hand-off, unreadable/unsupported table, leader reaped during
a read, a late fork confirmed by the read at the leader's exit, grace-period tracking: a hand-off
confirmed by a reading, no overlapping reads, stopping on an empty reading, on lost continuity, at
the next step after an in-flight reading lands, on abort and at `untilMs`, unreadable or failing
readings, unref'd timers; Linux `/proc` read errors and bounded concurrency) in
`libs/core/src/process/process-identity.test.ts`; the `command-poll` TERM-trap late-fork SIGKILL,
the hand-off from a TERM-ignoring member during the grace period, TERM → KILL escalation and
clean-exit cases in `plugins/source-command-poll/src/identity-verified-cleanup.test.ts`; the command
exiting during the SIGTERM step's read in
`plugins/source-command-poll/src/identity-verified-cleanup.read-window.test.ts`; the
reaped-child/recycled-pid case for detach cleanup in `apps/cli/src/commands/daemon.test.ts`. A
reused group id cannot be produced with real processes without wrapping the pid space, so that
cause of lost continuity is proven against a fabricated process table only. The hand-off cause
can be produced with real processes (§5.1's example) but depends on landing inside one tracking
interval, so it too is asserted against a fabricated table, which pins the abstention
deterministically.

**Test implication (per #479's acceptance criteria):** a recycled-identifier fixture MUST
produce abstention, not a signal; every live signal path (not only the sweep) MUST route
through the same verification.

### 5.3 Lock and launch owners carry the same identity (current — #536)

The daemon's bind lock (`<socket>.lock.d`) and the start-or-join spawn lock
(`<socket>.spawn.lock.d`) name their owner by PID **and** process start identity
(`readProcessStartIdentity`: boot id and start time on Linux, `ps` start time on macOS), never by
PID alone. An owner whose PID is gone, or now names a process with a different start identity, is
stale, so a recycled PID never holds a lock. The lock directory appears atomically with one
uniquely named owner entry; a stale owner is displaced by removing that entry and renaming a new,
populated directory over the emptied one, so two contenders cannot both take it over. Where the
start identity cannot be read, and for a bare `pid` file left by an older release, liveness falls
back to the PID. The spawn lock is also stale after 30 seconds, whatever its owner. Proven by
`apps/cli/src/owner-lock.test.ts`. An armed source reservation names its process the same way, with
its own fallback ([002 §2.2](./002-runtime-delivery.md), #886).

A launched starter that never reaches the spawn lock holds no lock to go stale. The launching hook
records the launch in the start-attempt record, and a launch unclaimed after 8 seconds counts as a
failed start, so stalled starters back off instead of being relaunched on every prompt (002 §10.8;
#794). Losing a bind to another daemon is contention and never counts as a failed start (#813).

## 6. The Two Leak Classes

### 6.1 Abstention — visible, warned about (target — #507)

**Current interim surface (#479):** each live-path abstention is written as one warning line to
the stderr of the process that withheld the signal — the daemon log for a background daemon —
naming the target, the members observed, the reason and the uncertainty, in the calibrated
wording below. It is not yet durable, deduplicated, or delivered through `doctor` or sessions;
that remains #507.

An **abstention** (a suspected-ours process left alone because identity could not be
confirmed, §4.2/§5) MUST produce an **active, durable, user-visible warning** — not merely a
diagnostics record:

- **Surfaces:** retrievable via `agentmonitors doctor`, and delivered into the next active
  lead session through the normal delivery machinery
  ([006](./006-agent-integration.md)).
- **No-session case is first-class:** an abstention with no session open (typical for a
  startup sweep) MUST persist — surviving daemon restarts — and surface when a user surface
  next exists. It MUST NOT silently expire.
- **Calibrated honesty:** the warning names what was left alone (pid, observed identity
  marks, why confirmation failed) and states uncertain confidence plainly — "this looks like
  ours, but we could not confirm it" — never presenting a suspicion as a certainty. It tells
  the user what they can do (inspect or kill it themselves).
- **Deduplicated:** the same abstained process observed across N ticks/sweeps yields one
  warning, re-raised only on meaningful change.

**Expected warning shape (informative example):**

> ⚠ Left one process alone during the startup sweep: pid 4242 (`sh -c poll.sh`) **looks like
> it may be ours** — it matches the spawn lineage of a previous daemon life — but its
> identity marks could not be confirmed, so it was not touched. If it is stray, you can end
> it yourself; see `agentmonitors doctor` for details.

**Test implications (per #507):** live-path abstention → warning via doctor **and**
session delivery; no-session sweep abstention → persists across a daemon restart and
surfaces on next session open; warning text asserts uncertainty (a certainty phrasing for an
abstention is a test failure); N observations → one warning.

### 6.2 Escape — outside the boundary, documented, never guessed at (current — a standing prohibition: nothing reaps heuristically today, and nothing ever may)

A process that both detached and erased its identity (§2.1) has left the boundary. The system
MUST NOT claim visibility of it (it cannot), MUST NOT attempt to reap it by guessing (that
violates §5), and the documented posture — here and in user-facing docs — MUST state plainly
that recovery is the user's ordinary OS tooling. Closing this gap by heuristic reaping is
prohibited; it converts the safe failure mode into the fatal one.

## 7. Capability Probe & Achieved-Guarantee Reporting (target — #480)

### 7.1 Automatic strongest-mechanism selection

On startup the daemon MUST probe the containment mechanisms the platform actually exposes and
select the **strongest available** automatically. There MUST NOT be a user-facing reliability
tier or configuration surface for this choice — disclosure is a report, never a knob. Probing
MUST NOT trigger user-facing permission prompts. Where the strongest platform primitive
requires an optional component, its absence MUST NOT gate a working install: the strongest
available fallback runs, and the component is detected and used automatically if present.

**The capability ladder (normative ordering).** "Strongest" is adjudicated against this
ordering — a rung is defined by the guarantee it enforces, and selection MUST pick the
highest rung whose probe succeeds on this machine:

1. **Kernel-enforced group containment** — an OS primitive that tracks, and can terminate,
   every descendant regardless of re-grouping or re-sessioning (a kernel-managed process
   group / job / container construct with tree-kill). Guarantee: §3.2's deadline bound holds
   for every in-boundary descendant; escape requires identity erasure _plus_ leaving the
   primitive, which the kernel prevents for ordinary processes.
2. **Group/session escalation + self-bounding watchdog** — the two-step original-group
   termination of §3.1 plus the daemon-death-independent watchdog of §3.3. Guarantee:
   deadline bound for group-resident descendants; re-sessioned descendants enter the
   reported deferred-reconciliation state (§2.2 state 3, §3.2) until the next start's sweep
   (§4.2).
3. **Bookkeeping fallback** — direct-child termination plus the identity-marked sweep at
   next start. Guarantee: bounded direct child; every other in-boundary process sits in the
   reported deferred-reconciliation state until restart.

The concrete per-platform inventory — which OS facilities implement each rung on each
supported platform, and each rung's probe — is design work owned by
[#480](https://github.com/mike-north/AgentMonitors/issues/480); per its acceptance criteria
that inventory MUST be recorded in this section when it lands, moving §7 to _current_ with
the platform table filled in.

### 7.2 Honest reporting of the achieved level

The daemon MUST be able to answer, accurately and per-machine, what containment guarantee is
in effect — surfaced at minimum via `agentmonitors doctor`
([005](./005-cli-reference.md)). The report names the mechanism selected and the guarantee
level achieved, and never advertises a level the current environment cannot enforce.

**Expected report shape (informative example):**

> containment: process-group escalation + self-bounding watchdog (strongest available on this
> platform without optional kernel containment; escapes limited to identity-erasing
> detachment — see docs).

**Test implications (per #480's acceptance criteria):** capability-probe fixtures MUST
select the highest succeeding rung with no prompt; each rung's guarantee is asserted
behaviorally (rung 1: deadline-kill of a re-sessioned descendant; rung 2: group deadline-kill
plus sweep of the re-sessioned case; rung 3: direct-child kill plus sweep); the reported
guarantee MUST match the selected rung; an environment downgrade (mechanism unavailable)
MUST change the report, not silently keep the old claim.

## 8. Power Posture — "our machinery is gentle" (target — #469)

The daemon's **own machinery** — tick loop, scheduling, bookkeeping, transports — MUST be
power-friendly by design: no busy-spinning, wakes coalesced, event-driven paths preferred
over polling where sources support them ([NP4](./000-principles.md)), network polling using
conditional requests where the source protocol allows, intervals battery-aware where the
platform exposes power state, and sleep/wake reconciled without a thundering catch-up
([BP1](./000-principles.md): missed windows are not replayed). Idle monitors MUST cost close
to nothing.

A **monitored command** is the user's own program: the contract governs its
**time-boundedness** (§3), not its frugality — the system MUST NOT throttle or govern how
hard a user's command works (§11).

**Test implication (measurement protocol):** an integration harness counts daemon wakeups —
poll-loop iterations and timer fires, logged at debug level — over a window of N tick
intervals with monitors present but nothing due, and asserts the count is O(N) with a small
constant (no busy-spinning: the count must not scale with wall-clock resolution), and that a
due tick performs no intermediate wakeups between its observation and the next scheduled
one. The exact numeric budget per interval is set by #469's design work; the protocol above
is normative now so #469's budget lands as a number in an existing assertion, not a new test
design.

## 9. Durable-State Truthfulness (target — milestones M1 and M3)

Process hygiene is one half of "a process you can leave running"; the other half is that the
daemon never lies about durable state. The mechanisms are owned by
[002](./002-runtime-delivery.md) (persistence, projection, delivery); this section owns the
cross-cutting commitment level required by #504:

- **Atomic, truthful ingest.** An observation is either fully persisted or truthfully
  reported as failed — never silently partial. Materialization failures are reported
  truthfully ([#295](https://github.com/mike-north/AgentMonitors/issues/295)); an emitted
  span is persisted before any optional Interpret adapter is awaited
  ([#294](https://github.com/mike-north/AgentMonitors/issues/294)); validation runs before
  side effects ([#301](https://github.com/mike-north/AgentMonitors/issues/301),
  [#306](https://github.com/mike-north/AgentMonitors/issues/306)); an unavailable upstream
  is distinguished from a successful empty baseline
  ([#305](https://github.com/mike-north/AgentMonitors/issues/305)).
- **Monotonic per-recipient state.** Per-recipient cursors never move backwards, including
  across out-of-order urgency claims
  ([#298](https://github.com/mike-north/AgentMonitors/issues/298)).
- **Truthful delivery decisions.** A reminder whose unread set emptied before delivery is
  suppressed, not delivered (target,
  [#473](https://github.com/mike-north/AgentMonitors/issues/473)); channel claims follow
  reserve → push → commit/release, committing only after a successful push (**current** —
  verified: [006 §4.5.1](./006-agent-integration.md), status implemented, Refs #300); a
  failed or completed watcher is released so polling fallback resumes (**current** —
  verified: [002 §2.3–§2.4](./002-runtime-delivery.md), Refs #296); editing a monitor never
  retroactively rewrites already-materialized events (target,
  [#451](https://github.com/mike-north/AgentMonitors/issues/451)); transport-health
  surfaces report the truth (target,
  [#462](https://github.com/mike-north/AgentMonitors/issues/462)–[#465](https://github.com/mike-north/AgentMonitors/issues/465)).

(The section heading's "target" applies per-clause: the two clauses marked **current** above
are implemented and regression-tested; their still-open trackers #296/#300 are flagged for
reconciliation.)

**Test implications:** each cited issue's regression test is its acceptance bar; the shared
scenario is crash-into-restart — kill the daemon at any point in
ingest → materialize → project → deliver and assert on restart that durable state is either
complete or truthfully marked failed, never silently partial
([002](./002-runtime-delivery.md)'s restart-safety discipline).

## 10. Verification-Gate Trust (target — milestone M0)

The claims above are only as credible as the gate that verifies them, so the gate itself
carries commitments (#504's verification-gate expectations):

- **Local gate ≡ CI gate.** What the workspace verification scripts run locally MUST match
  what CI enforces; a suite that runs only in CI (or only locally) is drift
  ([#458](https://github.com/mike-north/AgentMonitors/issues/458)). Files that exist only
  because a tool is running on this machine are drift too: `.agentmonitors/` runtime state
  ([002](./002-runtime-delivery.md) §11.3) and the worktrees nested under `.claude/worktrees/`
  MUST NOT reach a workspace check.
- **No masked flakes.** Retry budgets absorb the environment, never hide defects: a test
  that consumes its full retry budget on every run is a defect
  ([#452](https://github.com/mike-north/AgentMonitors/issues/452)), and a nondeterministic
  failure on an unrelated diff is a tracked defect with an owner, never re-rolled as routine
  ([#509](https://github.com/mike-north/AgentMonitors/issues/509),
  [#475](https://github.com/mike-north/AgentMonitors/issues/475),
  [#477](https://github.com/mike-north/AgentMonitors/issues/477);
  [#548](https://github.com/mike-north/AgentMonitors/issues/548) is the fixed exemplar: #506
  first widened an assertion to accept the symptom, which hid a test's descriptor double close
  until the same defect surfaced as `spawn EBADF`).
- **Failures are diagnosable from artifacts.** A CI-only failure MUST capture enough state
  (spawned daemon/subprocess logs) to be root-caused without re-running (#509's acceptance
  criterion).

**Test implications (executable, not historical):** a gate-parity check asserting the CI
workflow's test commands are derivable from the workspace scripts (#458's acceptance bar); a
guard asking git and Prettier whether the adapter's hook-state path is ignored, which fails in CI
even though CI never has such a file (`scripts/runtime-state-ignored.test.ts`); a guard asking git,
Prettier and ESLint the same about a nested worktree path (`scripts/nested-worktrees-ignored.test.ts`);
a retry-budget assertion that the guarded suite passes with retries disabled (`--retry=0`) so a
budget-exhausting test fails loudly instead of masking (#452); a suite-teardown guard
asserting `PATH` (and equivalent mutated global state) is restored even when a test times out
(#477); and a forced-failure test per instrumented subprocess harness asserting its
diagnostic dump actually renders (the docker-smoke forced-failure cases shipped with #509's
fix are the pattern).

## 11. Non-Goals

- **Not a process manager/supervisor** for the user's own workloads (no `pm2`/systemd role).
- **Not a resource governor** — no CPU/memory quotas or scheduling policy surface; §8 governs
  our machinery, not the user's commands.
- **Not a security boundary.** Process hygiene protects the user from _our_ mess; it is not a
  sandbox against hostile code ([BP4](./000-principles.md) defines the actual local trust
  boundary).
- **Not zero-orphans-through-hardware-failure** — §4.3: the next start reconciles.

## 12. Success Criteria & Validation Summary

The posture holds when, scoped to the containment boundary:

| Criterion                                                                   | Governing § | Tracked                                                  |
| --------------------------------------------------------------------------- | ----------- | -------------------------------------------------------- |
| Weeks of continuous running accumulate zero unintended processes            | §3          | #470                                                     |
| Hard kill + restart leaves a clean process list with no manual intervention | §3.3, §4    | #470, #478, #426                                         |
| No report, ever, of signalling a process that was not ours                  | §5          | #479 (live paths, current), #478                         |
| Every abstention produces a durable, honest, user-visible warning           | §6.1        | #507                                                     |
| The tool answers accurately what guarantee is in effect on this machine     | §7          | #480                                                     |
| The monitoring machinery is never why the machine is warm, slow, or loud    | §8          | #469                                                     |
| Durable state is atomic, truthful, and restart-safe                         | §9          | #294–#298, #300, #301, #305, #306, #451, #462–#465, #473 |
| The verification gate is trustworthy (parity, no masked flakes)             | §10         | #452, #458, #509                                         |

The per-rule test implications are the acceptance bars for the cited issues, per the posture
doc's "how we will know we got it right" — with two implications explicitly deferred to their
owners' design work rather than claimed complete here: §8's wake-rate budget carries a
measurement protocol (below) but its numeric budget is set by #469, and §7's per-rung
fixtures depend on #480's platform inventory. Scenario-level coverage requirements join
[004 §3](./004-validation-testing.md) as each rule moves to _current_.
