/**
 * One workspace's monitoring inside a daemon process: its database, command
 * journal, watchers, tick loop, Codex delivery and idle clock. It owns nothing
 * process-wide (no socket, signal handler or exit decision), so one process can
 * run several side by side (002 §10.8).
 */
import {
  CommandProcessJournal,
  type AgentMonitorRuntime,
  type AgentSessionRecord,
  type WatchHandle,
} from '@agentmonitors/core';
import { ChannelReapLease } from './channel-reap-lease.js';
import {
  CodexDelivery,
  codexControlSocketPath,
  type CodexSessionDeliveryStatus,
} from './codex-delivery.js';
import { DaemonFilesystem } from './daemon-filesystem.js';
import type { DaemonObservationLoop } from './daemon-methods.js';
import { describePollLimits } from './effective-cadence.js';
import {
  BOOT_GRACE_MS,
  describeIdleReap,
  shouldReap,
} from './reap-decision.js';
import { createRuntime } from './runtime.js';
import type { LastTickReport } from './daemon-replies.js';
import {
  appendErroredLines,
  appendSkippedSuffix,
  describeTick,
} from './tick-summary.js';
import {
  readTransportHeartbeatsResult,
  resolveChannelHeartbeatBindings,
  type ReadTransportHeartbeatsResult,
} from './transport-heartbeat.js';
import { resolvePathIdentity } from './workspace-paths.js';

/** Push readiness and host lifecycle polling are independent of source observation cadence. */
const CODEX_POLL_MS = 3000;

/**
 * How long the loop waits for a tick before it starts the pause to the next one
 * (002 §10.2). A tick that ends sooner is followed by a full pause, so a monitor
 * whose interval equals the poll is due at every check. A source that takes
 * longer keeps only its own tick open.
 * @internal
 */
export function tickGraceMs(pollMs: number): number {
  return Math.min(Math.max(pollMs, 1_000), 5_000);
}

/** @internal */
export interface WorkspaceHostOptions extends DaemonObservationLoop {
  /** Endpoint of the daemon hosting this workspace; channel leases match on it. */
  socketPath: string;
  /** How long the workspace stays idle before {@link onIdle}; `0` disables it. */
  reapAfterMs: number;
  dbPath: string;
  /**
   * The workspace has been idle for the whole window. The owner decides what
   * that means and calls {@link WorkspaceHost.stop}; until it does, the host
   * keeps ticking and reports again after each later tick.
   */
  onIdle: (reason: string) => void;
}

/** @internal */
export class WorkspaceHost {
  readonly runtime: AgentMonitorRuntime;
  /**
   * Identity of the database opened here. Later reports must describe this
   * connection even if workspace state or a path alias changes.
   */
  readonly dbPath: string;

  /** What the last finished tick could not run, for `daemon status`. */
  lastTick: LastTickReport | undefined;

  // Source cancellation is independent of the tick await: shutdown must end
  // in-flight command groups before the observation can hold the loop open.
  private readonly shutdown = new AbortController();
  private readonly filesystem = new DaemonFilesystem();
  private readonly codex: CodexDelivery;
  private readonly channelLease = new ChannelReapLease();
  private wake: (() => void) | undefined;
  private idleSince: number | null = null;
  private hasSeenSession = false;
  private checkingIdle = false;

  private constructor(
    private readonly options: WorkspaceHostOptions,
    private readonly journal: CommandProcessJournal,
  ) {
    const { dbPath, workspacePath, socketPath } = options;
    this.runtime = createRuntime(
      dbPath,
      journal,
      this.shutdown.signal,
      workspacePath,
      this.filesystem,
      this.filesystem,
    );
    this.dbPath = dbPath === ':memory:' ? dbPath : resolvePathIdentity(dbPath);
    this.codex = new CodexDelivery(this.runtime, {
      workspacePath,
      daemonSocketPath: socketPath,
      controlSocketPath: codexControlSocketPath(),
    });
  }

  /** Open the workspace once the commands an earlier daemon left behind are reconciled. */
  static async open(options: WorkspaceHostOptions): Promise<WorkspaceHost> {
    const journal = CommandProcessJournal.open(
      options.dbPath,
      options.workspacePath,
    );
    try {
      await journal.sweep();
      return new WorkspaceHost(options, journal);
    } catch (error) {
      journal.close();
      throw error;
    }
  }

  /** The loop that acquires this workspace's observations. */
  get observationLoop(): DaemonObservationLoop {
    const { monitorsDir, workspacePath, pollMs } = this.options;
    return { monitorsDir, workspacePath, pollMs };
  }

  codexDeliveryStatus(session: AgentSessionRecord): CodexSessionDeliveryStatus {
    return this.codex.status(session);
  }

  /**
   * Watch and tick until {@link stop}, then settle everything this started.
   * Call it once. The database stays open for requests still in flight; end
   * those before {@link close}.
   */
  async run(): Promise<void> {
    const { monitorsDir, workspacePath, pollMs, reapAfterMs } = this.options;
    const codexTimer = setInterval(() => {
      this.pollCodex();
    }, CODEX_POLL_MS);
    codexTimer.unref();
    let watchHandle: WatchHandle | undefined;
    // A tick still waiting for a slow source does not delay the next one.
    const ticksInFlight = new Set<Promise<void>>();
    try {
      this.pollCodex();

      // Start continuous watchers for any watch-capable sources (G5). Watched
      // monitors are driven by their watcher; the tick loop below skips them. New
      // monitors added after startup are picked up on the next daemon restart.
      try {
        watchHandle = await this.runtime.watchMonitors(
          monitorsDir,
          workspacePath,
          {
            onError: (monitorId, error) => {
              console.error(
                `AgentMon watcher for "${monitorId}" failed: ${error.message}`,
              );
            },
          },
        );
        if (watchHandle.monitorIds.length > 0) {
          console.log(
            `Watching ${String(watchHandle.monitorIds.length)} monitor(s) continuously: ${watchHandle.monitorIds.join(', ')}.`,
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`AgentMon watch setup failed: ${message}`);
      }

      // Rejections already logged, so a file left broken is not repeated on every
      // poll. `daemon status` still reports it from `lastTick`.
      let loggedRejections = new Set<string>();
      let cadenceChecked = false;
      const runTick = async () => {
        try {
          const result = await this.runtime.tick(monitorsDir, workspacePath);
          this.lastTick = describeTick(result);
          // Say once, with the start output, which intervals the poll limits.
          if (
            !cadenceChecked &&
            // A file that cannot run has no cadence to report yet.
            (result.evaluatedMonitors.length > 0 ||
              result.skippedMonitors.some(
                (entry) => entry.validationError === undefined,
              ))
          ) {
            cadenceChecked = true;
            try {
              const report = await this.runtime.doctorReport({
                monitorsDir,
                workspacePath,
                pollMs,
              });
              for (const warning of describePollLimits(report, reapAfterMs))
                console.log(warning);
            } catch (error) {
              // The tick itself succeeded, so do not report it as failed.
              const message =
                error instanceof Error ? error.message : String(error);
              console.error(`AgentMon interval check failed: ${message}`);
            }
          }
          // Log events, observation failures, and validation skips: a silent
          // `emitted 0` must not hide a broken source or rejected config
          // (issue #117). A clean no-change tick still logs nothing.
          const rejections = new Set<string>();
          const toLog = result.skippedMonitors.filter((entry) => {
            if (entry.validationError === undefined) return true;
            const key = JSON.stringify([
              entry.monitorId,
              entry.validationError,
            ]);
            rejections.add(key);
            return !loggedRejections.has(key);
          });
          loggedRejections = rejections;
          if (
            result.emittedEventIds.length > 0 ||
            result.erroredObservations.length > 0 ||
            toLog.some((entry) => entry.validationError !== undefined)
          ) {
            const summary = appendErroredLines(
              `Emitted ${String(result.emittedEventIds.length)} event(s) from ${String(result.evaluatedMonitors.length)} monitor(s)${
                result.erroredObservations.length > 0
                  ? `, ${String(result.erroredObservations.length)} errored:`
                  : '.'
              }`,
              result.erroredObservations,
            );
            console.log(appendSkippedSuffix(summary, toLog, new Date()));
          }
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          console.error(`AgentMon runtime tick failed: ${message}`);
          this.lastTick = {
            completedAt: new Date().toISOString(),
            failure: message,
            skipped: [],
            errored: [],
          };
        }

        // Binding lookups can outlast the poll interval. One idle check can
        // run alongside observation without delaying any subsequent tick.
        this.pollIdle();
      };
      while (!this.isStopping()) {
        const tick = runTick().finally(() => ticksInFlight.delete(tick));
        ticksInFlight.add(tick);
        await this.pause(tickGraceMs(pollMs), tick);
        if (this.isStopping()) break;
        await this.pause(pollMs);
      }
    } finally {
      this.stop();
      clearInterval(codexTimer);
      // stop() cancels their source calls. They must settle before close().
      await Promise.all(ticksInFlight);
      try {
        await this.codex.close();
      } finally {
        if (watchHandle) await watchHandle.stop();
      }
    }
  }

  /** Cancel in-flight work and end {@link run} promptly. Safe to repeat. */
  stop(): void {
    this.filesystem.close();
    this.shutdown.abort();
    void this.codex.close().catch(() => {
      console.error('AgentMon could not stop Codex delivery cleanly.');
    });
    this.wake?.();
  }

  /**
   * Release the database and command journal, once {@link run} has settled (or
   * was never called) and no request can reach the runtime.
   */
  async close(): Promise<void> {
    this.stop();
    try {
      await this.codex.close();
    } finally {
      try {
        this.runtime.close();
      } finally {
        this.journal.close();
      }
    }
  }

  // A method, not a flag: it can change across any await.
  private isStopping(): boolean {
    return this.shutdown.signal.aborted;
  }

  /** Wait until `ms` passes, `until` settles or the host is stopped. */
  private pause(ms: number, until?: Promise<void>): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timeout);
        // A tick from an earlier pause must not disarm the current one.
        if (this.wake === done) this.wake = undefined;
        resolve();
      };
      const timeout = setTimeout(done, ms);
      this.wake = done;
      void until?.then(done);
    });
  }

  private pollCodex(): void {
    if (this.isStopping()) return;
    void this.codex.poll().catch(() => {
      console.error('AgentMon could not poll Codex delivery.');
    });
  }

  private pollIdle(): void {
    if (this.isStopping() || this.checkingIdle) return;
    this.checkingIdle = true;
    void this.checkIdle().finally(() => {
      this.checkingIdle = false;
    });
  }

  private async checkIdle(): Promise<void> {
    const { workspacePath, socketPath, reapAfterMs, onIdle } = this.options;
    // Idle reaping: report the workspace idle when no active sessions have been open
    // for this workspace continuously for the required idle window.
    // Uses shouldReap() which applies a boot-grace period to prevent the
    // reaper from firing before `session start` finishes registration.
    //
    // hasSeenSession is also set if any dormant session exists — this handles
    // the case where a session is registered and closed between tick intervals
    // (tick only observes the closed/dormant state but must not apply the
    // boot-grace period as if no session was ever registered).
    //
    // Wrapped in its own try/catch (issue #398): a transient error here
    // (e.g. a brief schema-visibility gap on `listSessions()`) must be
    // logged and skipped, not left to escape the loop and kill the daemon
    // the way the protected tick above already handles its own errors.
    try {
      // A live channel-transport heartbeat for this workspace suppresses
      // reaping (issue #435 Option A). Only the CHANNEL transport: it is the
      // long-lived process that pushes into an idle agent and fires no hooks
      // to keep the daemon alive. The hook transport is short-lived and
      // self-healing (a fresh process per prompt), and its heartbeat's 24h
      // "wired-up" TTL would wrongly pin the daemon for a day after a session
      // ended — so a hook heartbeat must NOT count here.
      //
      // Stale channel evidence grants only a bounded grace period; it cannot
      // keep a daemon alive indefinitely after the channel has gone away.
      //
      // Observe channel evidence even while sessions are active, so its
      // grace survives a record disappearing before the session goes idle.
      // With reaping disabled, no evidence can affect daemon lifetime.
      const heartbeatScan =
        reapAfterMs > 0
          ? readTransportHeartbeatsResult({ captureWriteIds: true })
          : undefined;
      const bindingMayProtect =
        heartbeatScan && !heartbeatScan.readFailed
          ? await resolveChannelHeartbeatBindings(
              heartbeatScan.records,
              { workspacePath, socketPath },
              (records, binding) =>
                this.filesystem.matchChannelAliases(records, binding),
            )
          : undefined;
      if (this.isStopping()) return;
      const workspaceSessions = this.runtime
        .listSessions()
        .filter((s) => s.workspacePath === workspacePath);
      const openCount = workspaceSessions.filter(
        (s) => s.status === 'active',
      ).length;
      const anySession = workspaceSessions.length > 0;
      const now = performance.now();
      const wallTime = new Date();
      const candidateNames = heartbeatScan?.records.flatMap((record) =>
        record.registryWrite && bindingMayProtect?.(record, wallTime)
          ? [record.registryWrite.name]
          : [],
      );
      // Binding resolution can outlast a refresh or removal of a candidate.
      const refreshedScan = candidateNames?.length
        ? readTransportHeartbeatsResult({
            captureWriteIds: true,
            onlyNames: candidateNames,
          })
        : undefined;
      // A registry-directory read failure (transient EMFILE/EACCES, etc.)
      // must NOT be treated as "no channel attached": that is exactly the
      // #435 failure this lease exists to prevent — a live channel simply
      // wasn't observable this tick, not proven absent. Fail closed by
      // treating a read failure the same as an attached channel for THIS
      // tick only: it suppresses idle accumulation via `shouldReap`'s
      // existing `channelAttached` branch without asserting a session was
      // ever seen, and the very next tick re-scans from scratch, so a
      // genuinely absent channel resumes normal reaping as soon as reads
      // succeed again.
      // The daemon READS the registry to decide, but never reaps it: GC is a
      // write-path responsibility (006 §12.2) — a lapsed record is removed
      // only when a transport re-registers, so `doctor` keeps reporting the
      // failure until a later write. A stale channel record may extend the
      // bounded grace and also preserves evidence for the health surface.
      const decide = (scan: ReadTransportHeartbeatsResult | undefined) => {
        const channelAttached =
          heartbeatScan !== undefined &&
          (heartbeatScan.readFailed ||
            scan?.readFailed === true ||
            this.channelLease.observe(
              scan?.records.filter((record) =>
                bindingMayProtect?.(record, wallTime),
              ) ?? [],
              wallTime,
              now,
            ));
        return shouldReap({
          openCount,
          channelAttached,
          channelProtectedUntil: this.channelLease.protectedUntil,
          hasSeenSession: this.hasSeenSession || anySession,
          idleSince: this.idleSince,
          now,
          reapAfterMs,
          bootGraceMs: BOOT_GRACE_MS,
        });
      };
      let decision = decide(refreshedScan);
      if (decision.reap) {
        // A new or rebound channel may have written outside the candidate
        // set. Check the registry again without starting another lookup wait.
        decision = decide(
          readTransportHeartbeatsResult({ captureWriteIds: true }),
        );
      }
      this.idleSince = decision.nextIdleSince;
      this.hasSeenSession = decision.nextHasSeenSession;
      if (decision.reap) {
        onIdle(describeIdleReap(reapAfterMs, this.hasSeenSession));
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`AgentMon reaping check failed: ${message}`);
    }
  }
}
