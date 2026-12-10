import path from 'node:path';
import type {
  HookDeliveryDiagnosis,
  HookDeliveryHold,
} from '@agentmonitors/core';
import {
  HEARTBEAT_FUTURE_TOLERANCE_MS,
  CODEX_PUSH_VERIFICATION_TTL_MS,
  heartbeatMatchesBinding,
  socketPathsMatch,
  isHeartbeatStale,
  type TransportHeartbeat,
  type TransportName,
} from './transport-heartbeat.js';
import type { ChannelRouteEvidence } from './channel-route.js';

/**
 * "What is the listening method for THIS session, and is it actually
 * healthy?" — computed as a pure function of the transport registry, the
 * daemon's reachability, this workspace's lead sessions, and the daemon's own
 * delivery diagnosis (issue #425).
 *
 * ## Why this surface exists
 *
 * Monitored changes have failed to reach an agent in three distinct ways, and
 * every one of them was silent — the monitor looked healthy, events were
 * materialized correctly, and the agent was simply never told:
 *
 * 1. **No daemon for the workspace.** A hook-lazy-booted daemon reaped while an
 *    idle listener fired no hooks to revive it. Nothing anywhere said "there is
 *    no daemon for this workspace".
 * 2. **A channel bound to the wrong workspace.** A session launched from `$HOME`
 *    resolved the home-directory workspace, so its channel server delivered
 *    events for a workspace whose monitors nobody was waiting on.
 * 3. **Reminders suppressed by coalesced-until-ack.** Events materialized on
 *    real transitions (including a CI failure) but every lead session's
 *    normal-urgency reminder was withheld because one earlier unread event was
 *    already claimed (002 §9.2/§9.3).
 *
 * The third case is the reason this is a *health* surface and not a *liveness*
 * surface: both transports were up, connected, and correctly configured. A
 * transport whose reminders are currently muted is **not healthy**, because the
 * only thing a user cares about — "will I be told?" — is false. Every failure
 * mode below is therefore reported with its own code and its own remediation,
 * and is never collapsed into a generic "unhealthy".
 *
 * ## Why this lives in the CLI, not core
 *
 * Core owns delivery semantics and is host-agnostic; it already computes the
 * suppression verdict this module consumes (`diagnoseHookDelivery`). What this
 * module adds is entirely host/process-level: which OS processes are listening,
 * which binary and `HOME` they resolved, which socket they bound. Those are CLI
 * and host-integration facts, so composing them here keeps core free of
 * process-topology concerns rather than inventing new delivery behavior (AP6).
 *
 * @see ../../../docs/specs/006-agent-integration.md §12 (transport health)
 * @see ../../../docs/specs/002-runtime-delivery.md §9 (delivery lifecycles)
 */

/**
 * A distinct, individually-remediable transport failure. Each code names one
 * concrete cause with one concrete fix — deliberately not a severity ladder,
 * because two of these (a misbound channel and muted reminders) look identical
 * from the outside yet need completely different actions.
 */
export type TransportProblemCode =
  /** (a) No daemon is reachable for this workspace: nothing can deliver. */
  | 'daemon-unreachable'
  /** (b) A transport for this host session is bound to a different workspace. */
  | 'workspace-mismatch'
  /** (b') A transport is bound to a different daemon socket than we resolve. */
  | 'socket-mismatch'
  /** (b'') A transport resolved a different HOME / data root than we did. */
  | 'environment-mismatch'
  /** The hook or channel ran a different executable from the diagnosed CLI. */
  | 'cli-path-mismatch'
  /** (c) Reminders are currently withheld by the coalesced-until-ack guard. */
  | 'reminders-suppressed'
  /** (d) A transport heartbeat exists but its lease has expired. */
  | 'heartbeat-stale'
  /** Hook invocations return before delivery when monitoring is disabled. */
  | 'hook-workspace-disabled'
  /** The current hook socket is absent or does not reach the diagnosed daemon. */
  | 'hook-socket-unavailable'
  /** A long-lived transport is running an older CLI than this one. */
  | 'version-skew'
  /** A registry entry uses an incompatible newer format; binding is unknown. */
  | 'heartbeat-newer-schema'
  /**
   * The channel server is running, but no push from it has been confirmed by
   * the host (006 §4.5.2): no push yet, no session transcript to confirm
   * against, or the host did not confirm a push. Disqualifies the channel as a
   * listening method. Hook coverage is determined independently.
   */
  | 'channel-route-unproven'
  /**
   * (c') Whether reminders are suppressed could not be determined for one or
   * more lead sessions — the daemon's `hook.diagnose` call failed (e.g. an
   * older daemon that rejects it as unsupported). Distinct from
   * `reminders-suppressed`: that code means the check ran and found an active
   * suppression; this one means the check never ran at all, so a suppression
   * could be silently active. `deliverable` must not read `true` while this is
   * present (issue #425 review, round 4).
   */
  | 'delivery-diagnosis-unavailable'
  /** Registry contents could not be inspected, so hook coverage is unknown. */
  | 'registry-unverified'
  /**
   * A channel heartbeat exists for this workspace, but it belongs to no ACTIVE
   * lead session — another session's server, a non-lead session's, or one whose
   * session has since ended. The record is still shown (the reader needs to know
   * a server is there), but it can never count as this session's listening
   * method.
   */
  | 'channel-session-unmatched'
  /**
   * At least one ACTIVE lead session in this workspace has NO channel
   * heartbeat matching it at all — a different active lead's channel is up,
   * but this one has nobody listening for it. Proving "at least one active
   * lead is covered" is not the same as proving every one of them is (issue
   * #425 review, round 5): with two active leads and a healthy channel for
   * only one, the workspace-wide aggregate previously reported `deliverable:
   * true` for the whole workspace, silently hiding that the other lead has no
   * channel listener whatsoever.
   */
  | 'channel-lead-uncovered'
  /**
   * At least one ACTIVE lead session in this workspace has NO evidence the
   * hook transport has ever fired for it (issue #425 review, round 6). Like
   * `channel`, `hook` now keys its record by host session id when one is
   * known (`heartbeatKey`, round 6 follow-up), so each active lead's own
   * invocation leaves its own record rather than overwriting one shared
   * workspace-wide file. With active leads `a` and `b` and a hook heartbeat
   * only for `a`, the record is real evidence that hooks are wired up in this
   * workspace, but it is silent on whether `b`'s hook has EVER fired: a
   * freshly opened or script-registered `b` can have no hook invocation at
   * all while `a`'s activity makes the workspace-wide aggregate read
   * `deliverable: true`.
   */
  | 'hook-lead-uncovered';

/**
 * Findings that belong to the registry or delivery pipeline as a whole rather
 * than to one transport. They are attached to EVERY configured transport — a down daemon or
 * a muted reminder blocks the hook and channel paths alike, and reporting
 * either against a single transport would imply the other one still works — but
 * a renderer must report them ONCE, at the verdict, instead of repeating them
 * per row. {@link isSharedProblem} is that filter.
 */
const SHARED_PROBLEM_CODES: readonly TransportProblemCode[] = [
  'heartbeat-newer-schema',
  'daemon-unreachable',
  'reminders-suppressed',
  'delivery-diagnosis-unavailable',
  'registry-unverified',
];

/** Whether a problem is pipeline-wide (report once) or transport-owned. */
export function isSharedProblem(code: TransportProblemCode): boolean {
  return SHARED_PROBLEM_CODES.includes(code);
}

/**
 * Advisory codes that are reported but never count against `healthy` or the
 * listening method: informational facts, not defects (see the doc comments on
 * `heartbeatProblems` for why each one specifically must not cry wolf).
 */
const ADVISORY_PROBLEM_CODES: readonly TransportProblemCode[] = [
  'version-skew',
  'channel-session-unmatched',
  'heartbeat-newer-schema',
];

/**
 * Whether a problem disqualifies a transport from counting as a **listening
 * method** for `deliveryWillReachThisSession` (issue #425 review, round 5) —
 * neither a pipeline-wide fact reported once at the verdict instead
 * ({@link isSharedProblem} — a down daemon or muted reminders don't mean the
 * transport itself isn't listening) nor an advisory (informational, never a
 * defect). Distinct from `healthy`, whose `blocking` filter deliberately DOES
 * count pipeline-wide problems (a transport is not `healthy` while the daemon
 * behind it is down), because `healthy` and "is a listening method" answer
 * different questions — see the file's own docstring on why `reach` and
 * `deliverable` are kept separate.
 * `channelGapsCoveredByHooks` requires valid hook evidence for every recipient
 * without a channel record; callers without that evidence keep gaps blocking.
 */
export function disqualifiesFromListening(
  code: TransportProblemCode,
  channelGapsCoveredByHooks = false,
): boolean {
  return (
    !isSharedProblem(code) &&
    !isAdvisoryProblem(code, channelGapsCoveredByHooks)
  );
}

/**
 * Informational findings never change health or exit status. Channel coverage
 * is optional only where a valid hook route covers the gap.
 * @internal
 */
export function isAdvisoryProblem(
  code: TransportProblemCode,
  channelGapsCoveredByHooks = false,
): boolean {
  return (
    ADVISORY_PROBLEM_CODES.includes(code) ||
    (code === 'channel-lead-uncovered' && channelGapsCoveredByHooks)
  );
}

/**
 * Whether a problem fails its transport's own `doctor` check. Every problem
 * that disqualifies a transport from listening does, except
 * `channel-route-unproven`: an unproven route is the ordinary state of a
 * session started without a channel listener (006 §4.5.2). It removes the
 * channel from the reach, so if no
 * other transport listens the delivery verdict fails instead; it never fails
 * the channel row by itself.
 */
export function failsTransportCheck(code: TransportProblemCode): boolean {
  return disqualifiesFromListening(code) && code !== 'channel-route-unproven';
}

export interface TransportProblem {
  code: TransportProblemCode;
  /** Provenance mismatch that fails the check even with idle or alternate delivery. */
  blocksDoctor?: true;
  /** What is wrong, naming the concrete conflicting values. */
  detail: string;
  /** The exact next step — always a command or a specific action. */
  remediation: string;
}

/** What a transport is bound to, as the transport itself reported it. */
export interface TransportBinding {
  workspacePath: string;
  socketPath: string;
  home: string;
  dataRoot: string;
  pid: number;
  cliPath: string;
  hostSessionId?: string;
}

export interface TransportStatus {
  name: TransportName;
  /** Whether this transport has ever reported in for this workspace/session. */
  configured: boolean;
  /** Whether it is currently within its heartbeat lease. */
  running: boolean;
  /** `configured && running` with no problems that would block delivery. */
  healthy: boolean;
  boundTo?: TransportBinding;
  version?: string;
  /** ISO 8601, or `null` when this transport has never delivered. */
  lastDelivery: string | null;
  /**
   * Channel only: whether the channel's pushes are confirmed to reach the
   * session, from host evidence (006 §4.5.2). `unreported` means the server
   * predates host confirmation and cannot prove its route.
   */
  route?: ChannelRouteReport;
  problems: TransportProblem[];
}

/** The channel route as `doctor`/`verify` report it (006 §4.5.2). */
export interface ChannelRouteReport {
  state: 'confirmed' | 'unproven';
  evidence: ChannelRouteEvidence | 'unreported';
  lastConfirmedAt?: string;
}

/** The route a channel heartbeat reports, treating an absent field as unproven. */
export function channelRouteOf(
  heartbeat: TransportHeartbeat,
): ChannelRouteReport {
  const route = heartbeat.channelRoute;
  if (!route) return { state: 'unproven', evidence: 'unreported' };
  return {
    state: route.state,
    evidence: route.evidence,
    ...(route.lastConfirmedAt
      ? { lastConfirmedAt: route.lastConfirmedAt }
      : {}),
  };
}

/**
 * The channel route as one `key=value` token for a transport line, e.g.
 * `route=confirmed(2026-11-23T17:05:48.034Z)` or `route=unproven(unconfirmed-push)`.
 */
export function channelRouteLabel(route: ChannelRouteReport): string {
  return route.state === 'confirmed'
    ? `route=confirmed(${route.lastConfirmedAt ?? 'unknown'})`
    : `route=unproven(${route.evidence})`;
}

/** Why an unproven route is unproven, in one clause. */
function unprovenReason(evidence: ChannelRouteReport['evidence']): string {
  switch (evidence) {
    case 'no-push-yet':
    case 'confirmed-push':
      return 'no push has been confirmed by the host yet';
    case 'no-transcript':
      return 'the session transcript is unknown or unreadable, so no push can be confirmed and the channel is not pushing';
    case 'unconfirmed-push':
      return 'the host did not confirm a push, which is what a host that loaded the channel without a listener does';
    case 'push-failed':
      return 'a push to the host failed';
    case 'unreported':
      return 'this channel server predates host confirmation and cannot prove its pushes arrive';
  }
}

/** Which listening method will actually reach this session right now. */
export type DeliveryReach =
  | 'hook'
  | 'channel'
  | 'both'
  | 'codex'
  | 'mixed'
  | 'unverified'
  | 'none';

/** @internal The current route is backed by live push verification or a matching hook lease. */
export interface CodexRoute {
  hostSessionId: string;
  route:
    | 'app-server push'
    | 'hook fallback'
    | 'nothing delivering'
    | 'unverified';
  degraded: boolean;
  /** Codex push can interrupt active turns; idle work needs the hook. */
  pushScope: 'active-turn-only';
  reason?: string;
  remediation?: string;
}

export interface DeliveryTransportHealth {
  registryUnverified: boolean;
  codexRoutes: CodexRoute[];
  /** Remediation scoped to each active lead with no usable route. */
  uncoveredRemediation: string[];
  transports: TransportStatus[];
  /**
   * Problems that belong to the pipeline rather than to any transport (a down
   * daemon, muted reminders).
   *
   * Surfaced here as well as on each configured transport because they must
   * stay visible when NO transport is configured — otherwise the single worst
   * case disappears: reminders muted on a workspace whose transports have not
   * reported in would render as a bland "nothing is listening", hiding the fact
   * that acknowledging the claimed events is also required before anything can
   * arrive. A renderer should read this list; `transports[].problems[]` carries
   * the same entries for consumers inspecting one transport in isolation.
   */
  pipelineProblems: TransportProblem[];
  /**
   * The listening method(s) currently able to reach this session. This names
   * the *method*, so it stays `hook`/`channel`/`both` even while delivery is
   * muted by suppression — a muted transport is still the listening method.
   * Read it together with {@link DeliveryTransportHealth.deliverable}, which is
   * the "will I actually be told?" answer.
   */
  deliveryWillReachThisSession: DeliveryReach;
  /**
   * `false` when nothing would reach the agent right now — no transport, no
   * daemon, or every reminder currently suppressed. This is the field that
   * makes case (3) above visible; `deliveryWillReachThisSession` alone would
   * have reported a cheerful `both` throughout that incident.
   */
  deliverable: boolean;
  /** One human-readable line stating the verdict. */
  verdict: string;
  /** De-duplicated remediation steps across every transport, in report order. */
  remediation: string[];
}

const CHANNEL_DEV_FLAG =
  '--dangerously-load-development-channels plugin:agentmonitors@agentmonitors';

/**
 * Inputs the health verdict is derived from. Every value is passed in rather
 * than read here so the whole computation stays pure and directly testable —
 * each failure mode can be constructed exactly, without a live daemon.
 */
export interface TransportHealthInput {
  /** Hooks only reach the daemon while monitoring is enabled for this workspace. */
  workspaceEnabled: boolean;
  /** Socket selected by the standard hook command, independently of doctor's socket. */
  hookSocketPath: string | undefined;
  /** A missing final recipient snapshot cannot prove workspace coverage. */
  recipientSnapshotUnavailable?: boolean;
  /** A failed registry inspection is not evidence that no hook exists. */
  registryFailure?: { path: string; mode?: string; remediation: string };
  /** Current daemon verification; persisted bindings cannot establish reach. */
  codexDelivery?: readonly import('./codex-delivery.js').CodexSessionDeliveryStatus[];
  workspacePath: string;
  /** The socket `doctor` itself resolved for this workspace. */
  socketPath: string;
  daemonRunning: boolean;
  /** Why the daemon call failed, when it did (threaded into the detail). */
  daemonErrorMessage?: string;
  /** Host session ids of lead sessions registered for this workspace. */
  leadHostSessionIds: readonly string[];
  /** Runtime identities distinguish leads from different host adapters. */
  leadSessions?: readonly {
    id: string;
    hostSessionId: string;
    adapter: string;
  }[];
  /** Every heartbeat in the machine-wide registry. */
  heartbeats: readonly TransportHeartbeat[];
  /** A newer format exists somewhere in the registry; its binding is unknown. */
  newerSchemaPresent?: boolean;
  /** Per-lead-session delivery diagnoses, when the daemon was reachable. */
  diagnoses: readonly HookDeliveryDiagnosis[];
  /**
   * Ids of lead sessions whose delivery diagnosis could not be obtained (the
   * daemon's `hook.diagnose` call threw). Non-empty here means the
   * suppression check was skipped for at least one session — not that it ran
   * and found nothing — so it must block `deliverable` rather than being
   * indistinguishable from "no suppression".
   */
  diagnosisUnavailableSessionIds: readonly string[];
  /** This CLI's own version, for skew comparison. */
  cliVersion: string;
  /** Installation identity and the caller's symlink-aware comparison. */
  expectedCli?: { path: string; matches: (recordedPath: string) => boolean };
  /**
   * `HOME` as THIS command resolves it — supplied by the caller (`doctor`)
   * rather than read here, so `computeTransportHealth` stays a pure function
   * of its input (every failure mode constructible in a test without a real
   * `os.homedir()`/env dependency).
   */
  expectedHome: string;
  /** Data root as THIS command resolves it — same purity rationale. */
  expectedDataRoot: string;
  resolveDataRootIdentity?: (root: string) => string;
  now: Date;
}

/** A standard hook can cover this daemon only when its resolved socket matches. */
function hookSocketMatches(input: TransportHealthInput): boolean {
  return (
    input.hookSocketPath !== undefined &&
    socketPathsMatch(input.hookSocketPath, input.socketPath)
  );
}

/** Explain what workspace state proves without asserting whether an override exists. */
function hookSocketProblem(input: TransportHealthInput): string {
  return input.hookSocketPath
    ? `The standard hook socket ${JSON.stringify(input.hookSocketPath)} from workspace state is different from the daemon socket doctor queried, ${JSON.stringify(input.socketPath)}.`
    : 'The standard hook socket is missing from workspace state; doctor cannot verify a hook-side --socket override.';
}

function daemonProblem(input: TransportHealthInput): TransportProblem {
  const cause = input.daemonErrorMessage ? `: ${input.daemonErrorMessage}` : '';
  return {
    code: 'daemon-unreachable',
    detail:
      `No daemon is reachable at ${input.socketPath} for workspace ` +
      `"${input.workspacePath}"${cause}. No transport can deliver monitor ` +
      `events while the daemon is down, however healthy the transports ` +
      `themselves look.`,
    remediation:
      'Start it with `agentmonitors daemon run` (it also starts automatically ' +
      'when a Claude Code session opens in this workspace).',
  };
}

/**
 * Compare a transport's frozen binding against what we resolve *now*.
 *
 * These three checks are separate codes on purpose. A workspace mismatch means
 * the transport is delivering someone else's events; a socket mismatch means it
 * is talking to a different (often dead) daemon for the same workspace; an
 * environment mismatch means it resolved a different `HOME`/data root entirely
 * and its own registry, db, and socket derivations all diverge from ours. They
 * share a symptom — silence — and nothing else, including their fixes.
 */
function bindingProblems(
  heartbeat: TransportHeartbeat,
  input: TransportHealthInput,
): TransportProblem[] {
  const problems: TransportProblem[] = [];
  const reconnect =
    'Restart the transport against this workspace: for the channel, start a ' +
    'new Claude Code session from this directory (or reconnect the MCP ' +
    'server) so it re-resolves `CLAUDE_PROJECT_DIR`; for hooks, the next ' +
    'prompt re-resolves automatically.';

  // `heartbeatMatchesBinding` is the single shared definition of "does this
  // heartbeat belong to this workspace/socket" (issue #435 review, PR #461),
  // used here as a fast path AND in the daemon's reap-lease check — so the two
  // can never silently diverge on what counts as a mismatch. When it's false,
  // the two branches below attribute the mismatch to the right code: a
  // workspace difference is checked directly (also via `path.resolve`, for the
  // same tolerance to trailing slashes and `.`/`..` segments); anything else is
  // therefore a socket difference, since workspace has already been confirmed
  // to match.
  if (
    !heartbeatMatchesBinding(heartbeat, {
      workspacePath: input.workspacePath,
      socketPath: input.socketPath,
    })
  ) {
    if (
      path.resolve(heartbeat.workspacePath) !==
      path.resolve(input.workspacePath)
    ) {
      problems.push({
        code: 'workspace-mismatch',
        detail:
          `The ${heartbeat.transport} transport for this host session is bound to ` +
          `workspace "${heartbeat.workspacePath}", but the monitors you are asking ` +
          `about live in "${input.workspacePath}". Events for this workspace are ` +
          `not being delivered to that session — it is listening somewhere else.`,
        remediation: reconnect,
      });
    } else {
      // Workspace matches, so — per `heartbeatMatchesBinding`'s AND
      // semantics — the mismatch this branch is reached for can only be the
      // socket. Reporting both here would read as two problems where there
      // is one.
      problems.push({
        code: 'socket-mismatch',
        detail:
          `The ${heartbeat.transport} transport is bound to daemon socket ` +
          `"${heartbeat.socketPath}", but this workspace now resolves to ` +
          `"${input.socketPath}". It is polling a different (likely dead) daemon.`,
        remediation: reconnect,
      });
    }
  }

  const resolveRoot = input.resolveDataRootIdentity;
  const dataRootMismatch =
    heartbeat.dataRoot !== input.expectedDataRoot &&
    (!resolveRoot ||
      resolveRoot(heartbeat.dataRoot) !== resolveRoot(input.expectedDataRoot));
  if (heartbeat.home !== input.expectedHome || dataRootMismatch) {
    problems.push({
      code: 'environment-mismatch',
      ...(dataRootMismatch ? { blocksDoctor: true } : {}),
      detail:
        `The ${heartbeat.transport} transport resolved HOME="${heartbeat.home}" ` +
        `and data root "${heartbeat.dataRoot}", but this command resolves ` +
        `HOME="${input.expectedHome}" and data root "${input.expectedDataRoot}".`,
      remediation: `Align HOME and XDG_DATA_HOME for this workspace. ${reconnect}`,
    });
  }

  return problems;
}

/**
 * Whether a suppressing hold's `claimedEventIds` is a real, trustworthy,
 * NON-EMPTY array of ids rather than absent, empty, or malformed.
 *
 * Only ever called on legacy `already-claimed` / `coalesced-until-ack` holds (see
 * {@link suppressionProblems}'s filter) — `settle-window` holds are one
 * legitimate source of an empty `claimedEventIds`; never reaching this
 * function. A hold entirely held back by an in-flight channel LEASE is no
 * longer a second source of that (PR #445 review, round 10): it now carries
 * its own `reserved-in-flight` reason instead of `already-claimed` /
 * `coalesced-until-ack`, so {@link suppressionProblems}'s filter excludes it
 * before this function is ever called on it — see `reason ===
 * 'reserved-in-flight'` in `libs/core/src/runtime/reminder-diagnosis.ts` and
 * `hook-delivery-diagnosis.ts`. The only remaining source of an empty array
 * reaching here is a malformed daemon response / a hand-built
 * `HookDeliveryHold` from an older build (issue #425 review, round 8), which
 * must be treated the same as a missing one: not folded into the
 * scoped-remediation branch, where an empty `ids` list renders the flag as
 * omitted and silently falls back to acknowledging every unread event.
 *
 * `HookDeliveryHold.claimedEventIds` is optional precisely because a
 * `HookDeliveryDiagnosis` can arrive over the daemon IPC boundary from a build
 * that predates the field (issue #425 review, round 7): an older daemon still
 * supports `hook.diagnose` (so it doesn't hit {@link diagnosisUnavailableProblems})
 * but serializes a hold with no `claimedEventIds` key at all. Without this
 * check, `.flatMap((entry) => entry.hold.claimedEventIds)` would contribute a
 * literal `undefined` per missing entry (flatMap keeps a non-array return value
 * as a single element rather than dropping it), `Array.prototype.join` renders
 * that as an empty string, and the remediation would print a malformed
 * `--event-ids  --socket ...` — worse than the ack-all fallback it would have
 * produced for a genuinely untrustworthy value, because it looks like a
 * scoped, safe command while actually being broken.
 */
function hasValidClaimedEventIds(
  hold: HookDeliveryHold,
): hold is HookDeliveryHold & { claimedEventIds: string[] } {
  return (
    Array.isArray(hold.claimedEventIds) &&
    hold.claimedEventIds.length > 0 &&
    hold.claimedEventIds.every((id) => typeof id === 'string' && id.length > 0)
  );
}

/**
 * Collect the currently-active reminder suppressions across every lead session.
 *
 * Reported once as a transport-level problem rather than per session: the guard
 * is a property of the delivery pipeline both transports share (`reserve` and
 * `claim` consult the same gate), so attributing it to one transport would
 * imply the other still works. It does not.
 *
 * A session whose suppressing hold(s) lack trustworthy `claimedEventIds`
 * (round 7) is never folded into this problem's blanket-ack-avoiding
 * remediation and never silently treated as "nothing suppressed" either — it
 * is instead reported via {@link diagnosisUnavailableProblems}'s
 * `delivery-diagnosis-unavailable` code, since the exact scope of what is
 * suppressed cannot be safely determined for it.
 */
function suppressionProblems(input: TransportHealthInput): TransportProblem[] {
  const suppressed = input.diagnoses.flatMap((diagnosis) =>
    diagnosis.holds
      // Only the explicit no-new-work reason proves the current policy. Older
      // daemons use already-claimed for a backlog that blocks future batches,
      // so retain that warning even when counts and versions look identical.
      .filter(
        (hold) =>
          hold.reason === 'coalesced-until-ack' ||
          hold.reason === 'already-claimed',
      )
      .map((hold) => ({ sessionId: diagnosis.sessionId, hold })),
  );
  if (suppressed.length === 0) return [];

  const trustworthy = suppressed.filter((entry) =>
    hasValidClaimedEventIds(entry.hold),
  );

  const problems: TransportProblem[] = [];

  if (trustworthy.length > 0) {
    const sessions = [...new Set(trustworthy.map((entry) => entry.sessionId))];
    const detail =
      `Delivery is up, but reminders are currently MUTED on ` +
      `${String(sessions.length)} lead session(s): ` +
      trustworthy
        .map((entry) => `${entry.sessionId}: ${entry.hold.message}`)
        .join(' ');

    problems.push({
      code: 'reminders-suppressed',
      detail,
      // Scoped to the CLAIMED event ids this diagnosis actually named, and to
      // the socket THIS `doctor` invocation resolved (issue #425 review,
      // round 6). `events ack --session <id>` with no `--event-ids` acks
      // EVERY unread row for that session, including unrelated events the
      // agent may never have claimed or seen — a reader following this advice
      // could clear unseen work far beyond what suppressed the reminder.
      // Omitting `--socket` similarly risks acknowledging against a
      // different daemon than the one this `doctor` run diagnosed, when a
      // non-default socket is in play. Every entry here already passed
      // {@link hasValidClaimedEventIds} (round 8), which requires a NON-EMPTY
      // array — a hold with an empty or missing `claimedEventIds` is routed
      // to `untrustworthy` below instead, so `ids` is always non-empty here
      // and `--event-ids` is never omitted for a genuinely suppressing hold.
      remediation: sessions
        .map((sessionId) => {
          const ids = [
            ...new Set(
              trustworthy
                .filter((entry) => entry.sessionId === sessionId)
                .flatMap((entry) => entry.hold.claimedEventIds ?? []),
            ),
          ];
          const eventIdsFlag =
            ids.length > 0 ? ` --event-ids ${ids.join(',')}` : '';
          return (
            `Acknowledge the claimed events so the reminder re-fires: ` +
            `\`agentmonitors events ack --session ${sessionId}${eventIdsFlag} ` +
            `--socket ${input.socketPath}\`.`
          );
        })
        .join(' '),
    });
  }

  const untrustworthy = suppressed.filter(
    (entry) => !hasValidClaimedEventIds(entry.hold),
  );
  if (untrustworthy.length > 0) {
    const sessions = [
      ...new Set(untrustworthy.map((entry) => entry.sessionId)),
    ];
    problems.push({
      code: 'delivery-diagnosis-unavailable',
      detail:
        `Reminders appear suppressed on ${String(sessions.length)} lead ` +
        `session(s) (${sessions.join(', ')}), but the exact claimed event ` +
        `ids could not be determined — the daemon reported a suppression ` +
        `hold without them. A hold entirely due to an in-flight channel ` +
        `lease reports its own \`reserved-in-flight\` reason and never ` +
        `reaches this check, so this can only mean the daemon build ` +
        `predates the \`claimedEventIds\` field. A scoped acknowledgement ` +
        `cannot be safely offered, so this cannot be reported as ` +
        `deliverable.`,
      remediation:
        'Upgrade the daemon to the current CLI build (`agentmonitors daemon run` after stopping any older one), then re-run `agentmonitors doctor`.',
    });
  }

  return problems;
}

/**
 * Report the sessions for which the suppression check itself could not be
 * run, rather than letting a skipped check read as "checked, nothing found".
 *
 * Reported once as a pipeline-wide problem (like {@link suppressionProblems}):
 * `hook.diagnose` failing is a property of the daemon connection, not of one
 * transport, so attributing it to a single transport row would wrongly imply
 * the other transport's suppression state was actually verified.
 */
function diagnosisUnavailableProblems(
  input: TransportHealthInput,
): TransportProblem[] {
  if (input.diagnosisUnavailableSessionIds.length === 0) return [];
  const sessions = input.diagnosisUnavailableSessionIds;
  return [
    {
      code: 'delivery-diagnosis-unavailable',
      detail:
        `Whether reminders are currently suppressed could not be determined ` +
        `for ${String(sessions.length)} lead session(s) (${sessions.join(', ')}): ` +
        `the diagnosis request failed or the lead became active after the ` +
        `diagnosis snapshot. A suppression could be silently active, ` +
        `so this cannot be reported as deliverable.`,
      remediation:
        'Re-run `agentmonitors doctor`; if diagnosis remains unavailable, restart the daemon on the current CLI build (`agentmonitors daemon run` after stopping any older one).',
    },
  ];
}

/**
 * NaN- and future-skew-safe freshness key for ordering heartbeats, used both
 * by {@link selectHeartbeats} (freshest-first pool ordering) and by
 * {@link buildTransport} (choosing the REPRESENTATIVE record whose
 * `boundTo`/`version`/`lastDelivery` are shown).
 *
 * The registry is untrusted input and `isTransportHeartbeat` only proves
 * `updatedAt` is a *string*, so an unparseable value is reachable. `Date.parse`
 * then yields `NaN`, every comparison involving it is `false`, and the
 * resulting inconsistent comparator can leave a corrupt record ahead of a
 * valid newer one — hiding the record that actually describes the live
 * transport. A far-future `updatedAt` (clock skew, or an untrusted/forged
 * record) is a second corruption mode: it parses to a real, large finite
 * number, so a plain freshest-wins comparison would rank it ahead of a
 * genuinely current record — the exact defect `isHeartbeatStale` already
 * treats as stale (issue #425 review, round 5). Both corruption modes —
 * unparseable and implausibly-future — sort as oldest, so a valid current
 * record is never shadowed by one that only LOOKS newer (a corrupt record
 * still surfaces if it is all we have, and `isHeartbeatStale` independently
 * treats it as stale).
 */
function representativeFreshness(
  heartbeat: TransportHeartbeat,
  now: Date,
): number {
  const parsed = Date.parse(heartbeat.updatedAt);
  if (Number.isNaN(parsed)) return Number.NEGATIVE_INFINITY;
  if (now.getTime() - parsed < -HEARTBEAT_FUTURE_TOLERANCE_MS) {
    return Number.NEGATIVE_INFINITY;
  }
  return parsed;
}

/**
 * Every heartbeat that describes the transport serving THIS diagnosis, freshest
 * first. Returns all of them, not one: collapsing to a single record is how a
 * broken session hides behind a healthy sibling (see {@link buildTransport}).
 *
 * The fallback rule is transport-SPECIFIC, and getting it wrong produces the
 * worst possible output — a false clean bill of health:
 *
 * - The **channel** is session-scoped (one long-lived server per host session),
 *   so "no record matches a lead session of this workspace" means no channel is
 *   serving the sessions being diagnosed, full stop. Falling back to any
 *   same-workspace channel record would adopt a server belonging to a DIFFERENT
 *   (or non-lead, or already-ended) session and report it as this session's
 *   healthy, deliverable transport — and would do so even when the workspace
 *   has no lead sessions at all.
 * - The **hook** transport keys its record by host session id too, when one is
 *   known (`heartbeatKey`, issue #425 review, round 6 follow-up), so several
 *   active leads in one workspace each leave their own record. But `hook` has
 *   no cross-workspace identity of its own the way `channel` does — a fresh
 *   process per prompt with nothing to misresolve a DIFFERENT workspace with
 *   — so matching stays same-workspace-only rather than cross-workspace-first.
 *   Same-workspace is not the same as "evidence for THIS diagnosis", though
 *   (issue #425 review, round 8): a closed or non-lead session's still-in-TTL
 *   record lives in the same registry entry set as an active lead's, and a
 *   direct probe showed it poisoning the aggregate — injecting `socket-mismatch`
 *   and flipping a healthy active lead's `reach`/`deliverable` to `none`/`false`
 *   purely because an unrelated session's stale record shared the workspace.
 *   Records naming an ACTIVE lead are preferred, same as `channel`; every
 *   same-workspace record is returned only as a fallback when none of them
 *   match an active lead, so a workspace with hook evidence but no lead
 *   currently open still shows what it has rather than reporting "not
 *   configured" ({@link buildTransport}'s uncovered-lead check still needs the
 *   full set of ACTIVE lead ids that have fired hook here, not one
 *   representative).
 */
/** Match evidence to its recipient, retaining legacy Claude records without a session id. */
function heartbeatCoversLead(
  heartbeat: TransportHeartbeat,
  lead: { id: string; hostSessionId: string; adapter: string },
): boolean {
  if (heartbeat.hostSessionId !== lead.hostSessionId) return false;
  if (heartbeat.transport === 'channel') return lead.adapter === 'claude-code';
  return heartbeat.sessionId !== undefined
    ? heartbeat.sessionId === lead.id
    : lead.adapter === 'claude-code';
}

/** Runtime rows are authoritative when available; old callers supply only host ids. */
function leadRecipients(
  input: TransportHealthInput,
): readonly { id: string; hostSessionId: string; adapter: string }[] {
  return (
    input.leadSessions ??
    input.leadHostSessionIds.map((id) => ({
      id,
      hostSessionId: id,
      adapter: 'legacy',
    }))
  );
}

function matchesLead(
  heartbeat: TransportHeartbeat,
  lead: { id: string; hostSessionId: string; adapter: string },
): boolean {
  return lead.adapter === 'legacy'
    ? heartbeat.hostSessionId === lead.hostSessionId
    : heartbeatCoversLead(heartbeat, lead);
}

function selectHeartbeats(
  transport: TransportName,
  input: TransportHealthInput,
): TransportHeartbeat[] {
  const candidates = input.heartbeats.filter(
    (heartbeat) => heartbeat.transport === transport,
  );
  const sameWorkspace = candidates.filter(
    (heartbeat) =>
      path.resolve(heartbeat.workspacePath) ===
      path.resolve(input.workspacePath),
  );
  if (transport !== 'channel') {
    const activeLeadMatches = sameWorkspace.filter((heartbeat) =>
      leadRecipients(input).some((lead) => matchesLead(heartbeat, lead)),
    );
    const pool =
      activeLeadMatches.length > 0 ? activeLeadMatches : sameWorkspace;
    return [...pool].sort(
      (a, b) =>
        representativeFreshness(b, input.now) -
        representativeFreshness(a, input.now),
    );
  }

  const sessionMatches = candidates.filter((heartbeat) =>
    leadRecipients(input).some((lead) => matchesLead(heartbeat, lead)),
  );
  // No session match: still SHOW any same-workspace channel record — a reader
  // diagnosing silence needs to know a server is running — but mark it
  // unmatched, with uncovered active recipients blocking unless hooks cover them,
  // so it can never by itself be counted as this session's listening method.
  // Hiding it entirely would lose a real fact; counting it would be the false
  // clean bill of health.
  const pool = sessionMatches.length > 0 ? sessionMatches : sameWorkspace;
  return [...pool].sort(
    (a, b) =>
      representativeFreshness(b, input.now) -
      representativeFreshness(a, input.now),
  );
}

/**
 * Every problem a SINGLE heartbeat record exhibits.
 *
 * Extracted so {@link buildTransport} can evaluate every matching record rather
 * than only a representative one — with several lead sessions, a broken
 * session's problems must survive alongside a healthy sibling's rather than
 * being replaced by them (issue #425 review).
 *
 * Channel problems are prefixed with the host session id they belong to: once
 * several sessions can contribute, "the channel is bound to the wrong
 * workspace" is unactionable without saying WHICH session is.
 */
function heartbeatProblems(
  heartbeat: TransportHeartbeat,
  transport: TransportName,
  input: TransportHealthInput,
): TransportProblem[] {
  const session =
    transport === 'channel' && heartbeat.hostSessionId
      ? `[session ${heartbeat.hostSessionId}] `
      : '';
  const problems: TransportProblem[] = bindingProblems(heartbeat, input).map(
    (problem) => ({ ...problem, detail: `${session}${problem.detail}` }),
  );
  const stale = isHeartbeatStale(heartbeat, input.now);

  if (transport === 'hook' && !input.workspaceEnabled) {
    problems.push({
      code: 'hook-workspace-disabled',
      detail:
        'The hook heartbeat records earlier activity, but workspace monitoring is disabled, so hook delivery cannot reach the daemon.',
      remediation:
        'Enable monitoring for this workspace, then run doctor again.',
    });
  }

  if (
    transport === 'hook' &&
    input.workspaceEnabled &&
    !hookSocketMatches(input)
  ) {
    problems.push({
      code: 'hook-socket-unavailable',
      detail: hookSocketProblem(input),
      remediation: `Restore the workspace socket entry for the intended daemon (doctor queried ${JSON.stringify(input.socketPath)}), then run doctor again.`,
    });
  }

  if (
    transport === 'channel' &&
    !leadRecipients(input).some((lead) => matchesLead(heartbeat, lead))
  ) {
    problems.push({
      code: 'channel-session-unmatched',
      detail:
        `${session}This channel server is running for this workspace, but its host ` +
        `session is not an active lead session here. It is somebody else's ` +
        `listener: nothing it receives reaches the session being diagnosed.`,
      remediation:
        'Start a Claude Code session in this workspace with the AgentMon plugin loaded as a channel, or install the hook transport for this workspace.',
    });
  }

  if (stale) {
    problems.push({
      code: 'heartbeat-stale',
      detail:
        `${session}The ${transport} transport last reported at ${heartbeat.updatedAt} ` +
        `(pid ${String(heartbeat.pid)}), beyond its ${String(heartbeat.ttlMs)}ms ` +
        `lease. It is presumed dead — a server killed without cleanup leaves ` +
        `exactly this trace.`,
      remediation:
        transport === 'channel'
          ? 'Reconnect the MCP server, or start a new Claude Code session in this workspace so `agentmonitors channel serve` is respawned.'
          : leadRecipients(input).some(
                (lead) =>
                  lead.adapter === 'codex' && matchesLead(heartbeat, lead),
              )
            ? 'Submit a prompt in the Codex session so `agentmonitors hook deliver --host codex` refreshes this record. Check that the Codex hook is installed if it does not.'
            : 'Submit a prompt in a Claude Code session in this workspace — the `UserPromptSubmit` hook re-runs `agentmonitors hook deliver` and refreshes this record. If it does not, the plugin hooks are not installed.',
    });
  }

  if (heartbeat.version !== input.cliVersion) {
    // Informational, not blocking (see the `blocking` filter in
    // `buildTransport`). The hook transport's heartbeat legitimately carries
    // the PRE-upgrade version for up to its 24h TTL after every CLI release (it
    // only refreshes on the next prompt), so treating this as a failure made
    // `doctor` exit 1 for up to a day after every single upgrade — the exact
    // cry-wolf outcome issue #373 exists to prevent.
    problems.push({
      code: 'version-skew',
      detail:
        `${session}The ${transport} transport is running @agentmonitors/cli ` +
        `${heartbeat.version} (${heartbeat.cliPath}), but this command is ` +
        `${input.cliVersion}. A long-lived transport keeps serving the build it ` +
        `started with, so a fix you just installed may not be in effect there. ` +
        `This is informational: delivery is not blocked by it.`,
      remediation:
        transport === 'channel'
          ? 'Start a new Claude Code session in this workspace so the channel server respawns on the current build.'
          : 'No action needed once the current build is on PATH — the next prompt spawns a fresh `hook deliver`.',
    });
  }

  const expectedCli = input.expectedCli;
  const recordedCli = heartbeat.cliRealPath ?? heartbeat.cliPath;
  if (
    expectedCli &&
    recordedCli &&
    (heartbeat.cliRealPath
      ? recordedCli !== expectedCli.path
      : !expectedCli.matches(recordedCli))
  ) {
    const recipient = heartbeat.hostSessionId
      ? `[session ${heartbeat.hostSessionId}] `
      : '';
    problems.push({
      code: 'cli-path-mismatch',
      blocksDoctor: true,
      detail: `${recipient}The ${transport} used ${JSON.stringify(recordedCli)}; Doctor is running ${JSON.stringify(expectedCli.path)}.`,
      remediation:
        transport === 'channel'
          ? 'Configure the channel command or its PATH to use the intended installation. Restart the channel server, then run doctor again.'
          : 'Configure the hook command or its PATH to use the intended installation. Submit a prompt in the affected session to refresh its heartbeat, then run doctor again.',
    });
  }

  if (transport === 'channel' && !stale) {
    // Evidence, not "connected" (006 §4.5.2): only a push the host confirmed
    // proves this channel reaches the session. Hook reach is evaluated
    // separately for each recipient.
    const route = channelRouteOf(heartbeat);
    if (route.state !== 'confirmed') {
      // Evidence loss after confirmation stops this process even if the
      // transcript subsequently becomes readable again.
      const lostTranscript =
        route.evidence === 'no-transcript' &&
        route.lastConfirmedAt !== undefined;
      const stuck =
        lostTranscript ||
        route.evidence === 'unconfirmed-push' ||
        route.evidence === 'push-failed';
      problems.push({
        code: 'channel-route-unproven',
        detail:
          `${session}The channel server is running, but its route is unproven: ` +
          `${unprovenReason(route.evidence)}.` +
          (stuck
            ? ' This route will stay unproven for the rest of this channel process.'
            : ''),
        remediation: lostTranscript
          ? 'Start a new Claude Code session in this workspace to restart the channel server after the transcript becomes readable.'
          : stuck
            ? `Start Claude Code with \`claude ${CHANNEL_DEV_FLAG}\` (or add the plugin to the approved channel allowlist) so the host registers the channel.`
            : route.evidence === 'unreported'
              ? 'Start a new Claude Code session so the channel server respawns on the current build.'
              : 'No action needed: the first delivery the host confirms proves the route. If it stays unproven, start Claude Code with `claude ' +
                CHANNEL_DEV_FLAG +
                '`.',
      });
    }
  }

  return problems;
}

function buildTransport(
  transport: TransportName,
  input: TransportHealthInput,
  sharedProblems: readonly TransportProblem[],
  channelGapsCoveredByHooks = false,
): TransportStatus {
  const matches = selectHeartbeats(transport, input);
  // Choose the representative by FRESHNESS first, corrupt/future-out-of-
  // tolerance timestamps sorting as oldest (issue #425 review, round 5) — not
  // by problem count. Ranking by problem count first (the prior approach) was
  // meant to keep a broken session visible in the two-active-lead case, but it
  // backfired on a corrupt record: an unparseable `updatedAt` contributes its
  // own `heartbeat-stale` problem, so "most problems wins" could make THAT
  // corrupt record the representative even with a perfectly valid, current
  // record also present — reporting `running: false` for a transport that is
  // actually up. A broken sibling is never hidden by this change: every
  // match's problems are unioned below regardless of which one is chosen as
  // representative, so choosing the freshest non-corrupt record for
  // `boundTo`/`version`/`lastDelivery` costs nothing but fixes the corrupt-
  // record-wins defect. Ties (including the all-healthy case) still fall back
  // to problem count so a genuinely tied broken record is not silently
  // preferred over a healthy one for representative purposes.
  const ranked = matches
    .map((candidate) => ({
      heartbeat: candidate,
      problems: heartbeatProblems(candidate, transport, input),
    }))
    .sort(
      (a, b) =>
        representativeFreshness(b.heartbeat, input.now) -
          representativeFreshness(a.heartbeat, input.now) ||
        b.problems.length - a.problems.length,
    );
  const heartbeat = ranked[0]?.heartbeat;
  if (!heartbeat) {
    return {
      name: transport,
      configured: false,
      running: false,
      healthy: false,
      lastDelivery: null,
      problems: [],
    };
  }

  const stale = isHeartbeatStale(heartbeat, input.now);
  // Union every matching record's problems, each already labelled with the
  // session it belongs to, so a second broken session is reported rather than
  // hidden behind the representative record chosen above.
  const problems: TransportProblem[] = ranked.flatMap(
    (entry) => entry.problems,
  );

  // A transport record matching SOME active lead sessions does not prove it
  // matches ALL of them (issue #425 review, round 5, extended to `hook` in
  // round 6): with two active leads and a healthy heartbeat naming only one
  // of them, the prior check ("at least one active lead has a matching
  // heartbeat") was satisfied and reported a clean `deliverable: true`
  // verdict for the whole workspace while the other active lead had no
  // evidence of that transport at all. Surface every uncovered active lead
  // explicitly rather than issuing a workspace-wide clean bill of health that
  // only one of several recipients actually earned.
  //
  // Each active lead can leave its own record, so `matches` can hold one
  // record per active lead and "uncovered" means the
  // same thing for each: an active lead with no evidence this transport has
  // ever fired for it. Hook records were previously workspace-keyed, which
  // capped `matches` at one and made a healthy multi-session workspace
  // indistinguishable from a genuine gap.
  const relevantLeads = leadRecipients(input).filter(
    (lead) => transport !== 'channel' || lead.adapter !== 'codex',
  );
  const uncoveredLeads = relevantLeads.filter(
    (lead) => !matches.some((candidate) => matchesLead(candidate, lead)),
  );
  const showHosts = leadRecipients(input).some(
    (lead) => lead.adapter === 'codex',
  );
  const uncoveredLeadIds = uncoveredLeads.map((lead) =>
    showHosts
      ? `${lead.hostSessionId} (${lead.adapter === 'codex' ? 'Codex' : 'Claude Code'})`
      : lead.hostSessionId,
  );
  if (uncoveredLeads.length > 0) {
    problems.push(
      transport === 'channel'
        ? {
            code: 'channel-lead-uncovered',
            detail:
              `No channel heartbeat matches ${String(uncoveredLeadIds.length)} ` +
              `other active lead session(s) here (${uncoveredLeadIds.join(', ')}): ` +
              `a channel is reporting for at least one active lead in this ` +
              `workspace, but not for these — they have no channel listener at ` +
              `all, so a workspace-wide "channel is healthy" verdict would be ` +
              `true for one recipient and silently false for the others.`,
            remediation:
              'Start (or reconnect) a Claude Code session with the AgentMon plugin loaded as a channel for each of those host sessions, or rely on the hook transport, which delivers without one.',
          }
        : {
            code: 'hook-lead-uncovered',
            detail:
              `No hook heartbeat matches ${String(uncoveredLeadIds.length)} ` +
              `other active lead session(s) here (${uncoveredLeadIds.join(', ')}): ` +
              `the hook transport has fired for at least one active lead in this ` +
              `workspace, but there is no evidence it has ever fired for these — ` +
              `so a workspace-wide "hooks are healthy" verdict would be true for ` +
              `one recipient and silently false for the others.`,
            remediation: [
              ...(uncoveredLeads.some((lead) => lead.adapter !== 'codex')
                ? [
                    'Submit a prompt in each of those Claude Code sessions so `UserPromptSubmit` runs `agentmonitors hook deliver` and records its heartbeat. If it does not, the plugin hooks are not installed for that session.',
                  ]
                : []),
              ...(uncoveredLeads.some((lead) => lead.adapter === 'codex')
                ? [
                    'Submit a prompt in each of those Codex sessions so `UserPromptSubmit` runs `agentmonitors hook deliver --host codex` and records its heartbeat. Check that the Codex hook is installed if it does not.',
                  ]
                : []),
            ].join(' '),
          },
    );
  }

  // Shared problems are recorded on every configured transport so a consumer
  // reading `transports[].problems[]` alone — the shape the JSON contract
  // exposes — sees the reasons this transport cannot deliver, not just its own
  // defects. Renderers de-duplicate them via `isSharedProblem`.
  problems.push(...sharedProblems);

  const blocking = problems.filter(
    (problem) => !isAdvisoryProblem(problem.code, channelGapsCoveredByHooks),
  );

  return {
    name: transport,
    configured: true,
    running: !stale,
    healthy: !stale && blocking.length === 0,
    boundTo: {
      workspacePath: heartbeat.workspacePath,
      socketPath: heartbeat.socketPath,
      home: heartbeat.home,
      dataRoot: heartbeat.dataRoot,
      pid: heartbeat.pid,
      cliPath: heartbeat.cliPath,
      ...(heartbeat.hostSessionId
        ? { hostSessionId: heartbeat.hostSessionId }
        : {}),
    },
    version: heartbeat.version,
    lastDelivery: heartbeat.lastDeliveryAt ?? null,
    ...(transport === 'channel' ? { route: channelRouteOf(heartbeat) } : {}),
    problems,
  };
}

/**
 * Compute the delivery-transport health verdict for one workspace.
 *
 * Pure: every input is supplied by the caller, so each failure mode can be
 * constructed exactly in a test without a live daemon or MCP host.
 */
export function computeTransportHealth(
  input: TransportHealthInput,
): DeliveryTransportHealth {
  const sharedProblems: TransportProblem[] = [];
  if (input.newerSchemaPresent) {
    sharedProblems.push({
      code: 'heartbeat-newer-schema',
      detail:
        'A transport using a newer record format is present in the registry; this CLI cannot read it or determine its workspace binding.',
      remediation: 'Upgrade this CLI to interpret the newer heartbeat format.',
    });
  }
  if (input.recipientSnapshotUnavailable)
    sharedProblems.push({
      code: 'delivery-diagnosis-unavailable',
      detail: 'The final active recipient snapshot could not be obtained.',
      remediation: 'Re-run doctor after the daemon is available.',
    });
  if (input.registryFailure)
    sharedProblems.push({
      code: 'registry-unverified',
      detail: `Transport registry ${JSON.stringify(input.registryFailure.path)} could not be inspected${input.registryFailure.mode ? ` (mode ${input.registryFailure.mode})` : ''}; hook and channel routes are unverified.`,
      remediation: input.registryFailure.remediation,
    });
  if (!input.daemonRunning) sharedProblems.push(daemonProblem(input));
  sharedProblems.push(...suppressionProblems(input));
  sharedProblems.push(...diagnosisUnavailableProblems(input));

  const hook = buildTransport('hook', input, sharedProblems);
  // A channel gap is advisory only with fresh, correctly bound hook evidence
  // for that exact recipient. Other sessions' hook activity is insufficient.
  const channelRecords = selectHeartbeats('channel', input);
  const hookRecords = selectHeartbeats('hook', input).filter(
    (record) =>
      !heartbeatProblems(record, 'hook', input).some((problem) =>
        disqualifiesFromListening(problem.code),
      ),
  );
  const channelGapsCoveredByHooks = leadRecipients(input)
    .filter((lead) => lead.adapter !== 'codex')
    .filter(
      (lead) => !channelRecords.some((record) => matchesLead(record, lead)),
    )
    .every((lead) => hookRecords.some((record) => matchesLead(record, lead)));
  const channel = buildTransport(
    'channel',
    input,
    sharedProblems,
    channelGapsCoveredByHooks,
  );
  const transports = [hook, channel];

  // A running heartbeat is not, on its own, an ACTIVE recipient (issue #425
  // review, round 3). At the time this was written `hook` was keyed per
  // workspace, not per session, so a fresh record left by a session that had
  // since CLOSED still read as "running" for the rest of its 24h lease — and
  // `channel`'s own session-id match falls back to a workspace match
  // (`selectHeartbeats` above) once there are no live leads to match by
  // session at all. Both transports are session-keyed now (round 6 follow-up
  // for `hook`, round 8 for filtering its selection to active leads), which
  // narrows but does not eliminate the gap this gate exists for: a same-
  // workspace fallback record (no active-lead match at all) is still nobody
  // currently active. Gate `reach`/`deliverable` on there being at least one
  // currently-active lead host session (the caller supplies ACTIVE leads
  // only — see `doctor.ts`) before even asking which transport is listening.
  const hasActiveLead = input.leadHostSessionIds.length > 0;

  // A transport that is present and within its lease is *listening*, even if
  // the daemon behind it is down or its reminders are muted — those are
  // separate, separately-reported facts. Conflating them here is exactly the
  // "one generic unhealthy" collapse this surface exists to avoid, which is
  // why PIPELINE-wide problems (`isSharedProblem`) never disqualify a
  // transport from being the listening method.
  //
  // Every other, TRANSPORT-owned blocking problem DOES disqualify it — not
  // just the four codes previously hand-listed here (issue #425 review,
  // round 5). That hardcoded list omitted `heartbeat-stale` and the new
  // `channel-lead-uncovered`: a stale SIBLING record's problem (unioned into
  // `problems` alongside a fresh representative's) or an uncovered active
  // lead could leave `transport.running` true and neither excluded code
  // present, so the transport still counted as the listening method and the
  // overall verdict read "(healthy)" even though a live sibling session had
  // nothing reaching it. Deriving this from the same non-shared/non-advisory
  // problem set `buildTransport` already uses for `healthy` keeps the two
  // definitions from drifting apart again the next time a new problem code is
  // added.
  const listening = hasActiveLead
    ? transports.filter(
        (transport) =>
          transport.running &&
          // An advisory leftover record establishes no active channel listener.
          (transport.name !== 'channel' ||
            leadRecipients(input).some((lead) =>
              channelRecords.some((record) => matchesLead(record, lead)),
            )) &&
          !transport.problems.some((problem) =>
            disqualifiesFromListening(problem.code, channelGapsCoveredByHooks),
          ),
      )
    : [];
  const codexRoutes: CodexRoute[] = leadRecipients(input)
    .filter((lead) => lead.adapter === 'codex')
    .map((lead) => {
      const status = input.daemonRunning
        ? input.codexDelivery?.find(
            (item) => item.hostSessionId === lead.hostSessionId,
          )
        : undefined;
      const verifiedAt = status?.verifiedAt
        ? Date.parse(status.verifiedAt)
        : NaN;
      const age = input.now.getTime() - verifiedAt;
      const fresh =
        Number.isFinite(age) &&
        age >= -HEARTBEAT_FUTURE_TOLERANCE_MS &&
        age < CODEX_PUSH_VERIFICATION_TTL_MS;
      const staleObservation = status?.delivery === 'push available' && !fresh;
      const push =
        status?.delivery === 'push available' &&
        status.turnState === 'active' &&
        fresh;
      const idleBound =
        status?.delivery === 'push available' &&
        status.turnState === 'idle' &&
        fresh;
      const hookAvailable =
        input.daemonRunning &&
        hookRecords.some((record) => matchesLead(record, lead));
      const diagnosisUnverified =
        input.daemonRunning &&
        input.diagnosisUnavailableSessionIds.includes(lead.id);
      const snapshotUnverified =
        input.daemonRunning && input.recipientSnapshotUnavailable === true;
      return {
        hostSessionId: lead.hostSessionId,
        pushScope: 'active-turn-only',
        route:
          diagnosisUnverified || snapshotUnverified
            ? 'unverified'
            : push
              ? 'app-server push'
              : hookAvailable
                ? 'hook fallback'
                : input.registryFailure &&
                    input.daemonRunning &&
                    input.workspaceEnabled &&
                    hookSocketMatches(input)
                  ? 'unverified'
                  : 'nothing delivering',
        degraded:
          !diagnosisUnverified &&
          !snapshotUnverified &&
          !push &&
          hookAvailable &&
          !idleBound,
        ...(!push
          ? {
              reason:
                (!input.daemonRunning
                  ? 'Workspace daemon unreachable.'
                  : idleBound
                    ? 'Codex push is active-turn-only; the thread is idle.'
                    : staleObservation
                      ? 'push unverified (stale observation)'
                      : status?.reason) ??
                'Live control binding verification is unavailable.',
            }
          : {}),
        ...(!push
          ? {
              remediation: !input.daemonRunning
                ? 'Start the workspace daemon with `agentmonitors daemon run` and check the Codex session again.'
                : idleBound
                  ? hookAvailable
                    ? 'Idle delivery uses the Codex hook.'
                    : 'Submit a prompt in the Codex session and check that `agentmonitors hook deliver --host codex` is installed.'
                  : staleObservation
                    ? `Wait for a fresh Codex verification and re-run doctor.${hookAvailable ? '' : ' Submit a prompt in the Codex session and check that its hook is installed.'}`
                    : `${status?.reason?.includes('thread not loaded') || status?.reason?.includes('binding rejected') ? 'Check that the Codex thread is loaded and available on the shared app-server.' : 'Check that the Codex app-server control endpoint is available to the workspace daemon.'}${hookAvailable ? '' : ' Submit a prompt in the Codex session and check that `agentmonitors hook deliver --host codex` is installed.'}`,
            }
          : {}),
        ...(diagnosisUnverified
          ? {
              reason: 'Delivery diagnosis is unverified for this lead.',
              remediation: 'Re-run doctor to diagnose this active session.',
            }
          : {}),
        ...(snapshotUnverified
          ? {
              reason: 'Final recipient snapshot is unverified.',
              remediation: 'Re-run doctor to refresh active recipients.',
            }
          : {}),
        ...(!input.workspaceEnabled &&
        input.daemonRunning &&
        !push &&
        !diagnosisUnverified &&
        !snapshotUnverified
          ? {
              reason: `${status?.reason ? `${status.reason} ` : ''}Workspace monitoring is disabled; hooks cannot deliver.`,
              remediation:
                'Enable monitoring for this workspace, then run doctor again.',
            }
          : {}),
        ...(input.workspaceEnabled &&
        !hookSocketMatches(input) &&
        input.daemonRunning &&
        !push &&
        !diagnosisUnverified &&
        !snapshotUnverified
          ? {
              reason: hookSocketProblem(input),
              remediation: `Restore the workspace socket entry for the intended daemon (doctor queried ${JSON.stringify(input.socketPath)}), then run doctor again.`,
            }
          : {}),
      };
    });
  const pushAvailable = codexRoutes.some(
    (route) => route.route === 'app-server push',
  );
  // A route belongs to its recipient; a healthy sibling cannot cover a gap.
  const uncoveredLeads = leadRecipients(input).filter((lead) => {
    if (lead.adapter === 'codex')
      return !codexRoutes.some(
        (route) =>
          route.hostSessionId === lead.hostSessionId &&
          (route.route === 'app-server push' ||
            route.route === 'hook fallback'),
      );
    return !(
      hookRecords.some((record) => matchesLead(record, lead)) ||
      channelRecords.some(
        (record) =>
          matchesLead(record, lead) &&
          !heartbeatProblems(record, 'channel', input).some((problem) =>
            disqualifiesFromListening(problem.code, channelGapsCoveredByHooks),
          ),
      )
    );
  });
  const allCovered = uncoveredLeads.length === 0;
  let baseReach: DeliveryReach = !hasActiveLead
    ? 'none'
    : listening.length === 2
      ? 'both'
      : (listening[0]?.name ?? 'none');
  if (hasActiveLead && (allCovered || codexRoutes.length > 0)) {
    const hookListening = leadRecipients(input).some((lead) =>
      hookRecords.some((record) => matchesLead(record, lead)),
    );
    const channelListening = leadRecipients(input).some(
      (lead) =>
        lead.adapter !== 'codex' &&
        channelRecords.some(
          (record) =>
            matchesLead(record, lead) &&
            !heartbeatProblems(record, 'channel', input).some((problem) =>
              disqualifiesFromListening(
                problem.code,
                channelGapsCoveredByHooks,
              ),
            ),
        ),
    );
    baseReach =
      hookListening && channelListening
        ? 'both'
        : hookListening
          ? 'hook'
          : channelListening
            ? 'channel'
            : 'none';
  }
  const reach: DeliveryReach =
    input.recipientSnapshotUnavailable ||
    ((input.registryFailure ||
      (input.daemonRunning &&
        sharedProblems.some(
          (problem) => problem.code === 'delivery-diagnosis-unavailable',
        ))) &&
      !pushAvailable &&
      baseReach === 'none')
      ? 'unverified'
      : pushAvailable
        ? baseReach === 'none'
          ? 'codex'
          : 'mixed'
        : baseReach;

  const suppressed = sharedProblems.some(
    (problem) => problem.code === 'reminders-suppressed',
  );
  // Derived from the actual problem set, not only `input.diagnosisUnavailableSessionIds`
  // (the daemon-call-threw case doctor supplies): `suppressionProblems` can
  // independently emit this same code when a suppressing hold's
  // `claimedEventIds` could not be trusted (round 7), and that must equally
  // block `deliverable` — reading from the shared code list keeps the two
  // sources from drifting apart the way `disqualifiesFromListening` already
  // does for the listening-method check above.
  const diagnosisUnavailable = sharedProblems.some(
    (problem) => problem.code === 'delivery-diagnosis-unavailable',
  );
  const uncoveredRemediation = input.daemonRunning
    ? uncoveredLeads.map((lead) =>
        !input.workspaceEnabled
          ? `Enable monitoring for this workspace to restore hook delivery for ${lead.adapter === 'codex' ? 'Codex' : 'Claude Code'} session ${JSON.stringify(lead.hostSessionId)}.`
          : !hookSocketMatches(input)
            ? `Restore the workspace socket entry for the intended daemon (doctor queried ${JSON.stringify(input.socketPath)}), then run doctor again.`
            : lead.adapter === 'codex'
              ? `For Codex session ${JSON.stringify(lead.hostSessionId)}, submit a prompt and check that the Codex hook is installed.`
              : `For Claude Code session ${JSON.stringify(lead.hostSessionId)}, submit a prompt to refresh its hook or reconnect its channel.`,
      )
    : [];
  const deliverable =
    hasActiveLead &&
    reach !== 'none' &&
    allCovered &&
    input.daemonRunning &&
    !suppressed &&
    !input.registryFailure &&
    !input.recipientSnapshotUnavailable &&
    !diagnosisUnavailable;

  const verdict = buildVerdict(
    reach,
    input,
    suppressed,
    diagnosisUnavailable,
    deliverable,
    hasActiveLead,
    transports,
    codexRoutes,
  );

  // De-duplicate while preserving report order: several transports commonly
  // share one root cause (a down daemon), and repeating its fix reads as
  // multiple unrelated problems.
  const remediation = [
    ...new Set(
      [
        ...sharedProblems,
        ...hook.problems,
        ...channel.problems,
        ...codexRoutes.flatMap((route) =>
          route.remediation ? [{ remediation: route.remediation }] : [],
        ),
      ].map((problem) => problem.remediation),
    ),
  ];

  return {
    registryUnverified: input.registryFailure !== undefined,
    codexRoutes,
    uncoveredRemediation,
    transports,
    pipelineProblems: sharedProblems,
    deliveryWillReachThisSession: reach,
    deliverable,
    verdict,
    remediation,
  };
}

function buildVerdict(
  reach: DeliveryReach,
  input: TransportHealthInput,
  suppressed: boolean,
  diagnosisUnavailable: boolean,
  deliverable: boolean,
  hasActiveLead: boolean,
  transports: readonly TransportStatus[],
  codexRoutes: readonly CodexRoute[],
): string {
  // Suppression is reported even when nothing is listening. The two are
  // independent problems that must BOTH be fixed before anything arrives, and
  // reporting only the absent transport would leave a reader who starts a
  // session still silently muted — the exact compounding failure this surface
  // exists to break.
  const mutedClause = suppressed
    ? ' Reminders are ALSO currently suppressed (coalesced-until-ack): acknowledge the claimed events, or nothing will surface even once a transport is listening.'
    : '';
  if (input.recipientSnapshotUnavailable)
    return 'delivery to active sessions in this workspace → unverified: the final recipient snapshot could not be obtained.';
  if (input.registryFailure) {
    return `delivery to active sessions in this workspace → unverified: the transport registry could not be inspected; hook and channel routes are unverified.${mutedClause}`;
  }
  if (!hasActiveLead) {
    // Distinct from "no transport has reported in" below: a transport can be
    // configured and its heartbeat still fresh (`hook` is keyed per
    // WORKSPACE, not per session, so a session that closed minutes ago
    // leaves a record that outlives it for the rest of its 24h lease) while
    // there is genuinely no live session left for it to deliver to. Naming
    // that explicitly stops a reader from chasing a "fix the transport"
    // remediation for a problem that has nothing to do with the transport.
    const anyConfigured = transports.some((transport) => transport.configured);
    const base =
      input.newerSchemaPresent && !anyConfigured
        ? 'delivery to active sessions in this workspace → via none (no lead session is registered; newer-format transport evidence cannot be interpreted).'
        : anyConfigured
          ? 'delivery to active sessions in this workspace → via none: there is no live session for this workspace — a transport has reported in previously, but no lead session is currently open for it to deliver to.'
          : 'delivery to active sessions in this workspace → via none (no lead session is registered for this workspace; no transport has reported in).';
    return `${base}${mutedClause}`;
  }
  if (diagnosisUnavailable && input.daemonRunning) {
    return `delivery to active sessions in this workspace → unverified: delivery diagnosis could not be determined for every active lead.${mutedClause}`;
  }
  if (reach === 'none') {
    if (input.newerSchemaPresent) {
      return `delivery to active sessions in this workspace → via none: transport state is unknown because newer-format evidence cannot be interpreted.${mutedClause}`;
    }
    return `delivery to active sessions in this workspace → via none: no delivery transport is listening for this workspace.${mutedClause}`;
  }
  const base = `delivery to active sessions in this workspace → via ${reach}`;
  if (!input.daemonRunning) {
    return `${base}, but NOT deliverable: the daemon for this workspace is not running.`;
  }
  if (suppressed) {
    return `${base}, but NOT deliverable right now: reminders are suppressed (coalesced-until-ack) — new events will not surface until the claimed ones are acknowledged.`;
  }
  if (diagnosisUnavailable) {
    return `${base}, but NOT deliverable: whether reminders are suppressed could not be determined (the daemon's delivery-diagnosis request failed) — see the problems above.`;
  }
  if (deliverable) {
    const mismatch = transports
      .flatMap((transport) => transport.problems)
      .find((problem) => problem.blocksDoctor);
    if (mismatch) {
      const reason =
        mismatch.code === 'cli-path-mismatch'
          ? 'an installation mismatch'
          : 'a data root mismatch';
      return `${base} (deliverable with ${reason}).`;
    }
  }
  return deliverable
    ? codexRoutes.some((route) => route.degraded)
      ? `${base} (degraded: Codex push unavailable; hooks provide fallback).`
      : `${base} (healthy).`
    : `${base}, but NOT deliverable: see the problems above.`;
}
