/**
 * Result model and renderers for `agentmonitors verify`. Kept separate from the
 * orchestration (`commands/verify.ts`) so the PASS/FAIL rendering — the
 * user-facing contract (issue #399) — is pure and unit-testable without booting
 * a daemon.
 */

/** A named end-to-end stage in the verify pipeline. */
export type StageName =
  | 'enabled'
  | 'daemon'
  | 'session'
  | 'baseline'
  | 'trigger'
  | 'observe'
  | 'materialize'
  | 'deliver';

export type StageStatus = 'pass' | 'fail' | 'pending' | 'skip';

export interface Stage {
  name: StageName;
  status: StageStatus;
  detail: string;
}

/**
 * Why a verify run failed, distinguishing the states the manual recipe collapsed
 * into an ambiguous empty result (issue #399 criterion 4):
 * - `no-change` / `no-files-matched` — the trigger did nothing (fix the trigger).
 * - `budget-exceeded` — detected but never delivered within the interval budget.
 * - `daemon-died` — the daemon crashed mid-run (surface its own error, #398).
 * - `delivery-empty` — event materialized but the claim surfaced nothing.
 * - `setup` — could not even start (monitor not found, boot failure, …).
 */
export type FailureKind =
  | 'no-change'
  | 'no-files-matched'
  | 'budget-exceeded'
  | 'daemon-died'
  | 'delivery-empty'
  | 'setup';

/**
 * The workspace's channel route, read-only, from the channel heartbeats (006
 * §4.5.2). verify never pushes on the host channel — it proves delivery
 * through an isolated session — so its own PASS says nothing about this.
 */
export type VerifyChannelRoute =
  | 'unavailable'
  | 'not-running'
  | 'unproven'
  | 'confirmed';

export interface VerifyResult {
  ok: boolean;
  /** Omitted when the route was not read (e.g. a setup failure). */
  channelRoute?: VerifyChannelRoute;
  monitorId: string;
  stages: Stage[];
  failure?: { kind: FailureKind; message: string };
  /** Advisories about the monitor; they never change the verdict. */
  warnings?: { id: string; warning: string }[];
  additionalContext?: string;
  /** On a pass: the delivery lifecycle `additionalContext` proves. */
  provenLifecycle?: 'turn-interruptible' | 'post-compact';
  /**
   * On a pass: what an ordinary turn was delivered; `null` for nothing, absent
   * when the sample was not captured.
   */
  ordinaryTurnContext?: string | null;
  daemonStderr?: string;
  elapsedMs: number;
}

/**
 * The warning for a monitor whose globs matched no file before verify changed
 * anything (issue #905): a PASS then rests only on the file verify made.
 * `target` is what the auto-trigger writes, if verify chose one.
 */
export function zeroMatchGlobWarning(
  triggered: boolean,
  target: 'scratch' | 'literal' | undefined,
): string {
  let testFile = '';
  if (triggered && target === 'scratch') {
    testFile =
      ' The scratch file was created only for this test, so this run does not show that any of your files would be noticed.';
  } else if (triggered && target === 'literal') {
    testFile =
      ' verify created the watched file only for this test, so this run does not show that the file you mean is at that path.';
  }
  return `watch.globs matched none of the project's files when verify started.${testFile} Check watch.globs, watch.ignore and watch.cwd.`;
}

const CHANNEL_ROUTE_TEXT: Record<VerifyChannelRoute, string> = {
  unavailable: 'unavailable (could not read the transport registry)',
  'not-running': 'not running',
  unproven: 'unproven',
  confirmed: 'confirmed (the host confirmed a push in this channel process)',
};

/**
 * The delivered text names verify's own session and daemon, both gone by the
 * time it is printed, so its `events` commands must not be read as runnable.
 */
const SAMPLE_NOTICE =
  "Sample from verify's throwaway session, which has ended: do not run the commands in it.";

const PROVEN_TEXT = {
  'turn-interruptible':
    'Proved: turn-interruptible delivery, what an ordinary turn (UserPromptSubmit) injects.',
  'post-compact':
    'Proved: post-compact delivery, the recap injected at session start and after compaction (SessionStart). An ordinary turn injects less.',
} as const;

const indent = (text: string): string[] =>
  text.split('\n').map((line) => `  ${line}`);

const STATUS_GLYPH: Record<StageStatus, string> = {
  pass: '✓',
  fail: '✗',
  pending: '⏳',
  skip: '○',
};

/**
 * Render the human-readable PASS/FAIL report. On PASS, echoes the delivered
 * `additionalContext` (the proof artifact); on FAIL, names the failing stage and
 * — for a `daemon-died` failure — surfaces the daemon's own captured output.
 */
export function renderVerifyText(result: VerifyResult): string {
  const lines: string[] = [];
  lines.push(`agentmonitors verify: ${result.monitorId}`);
  lines.push('');
  for (const stage of result.stages) {
    lines.push(
      `  ${STATUS_GLYPH[stage.status]} ${stage.name.padEnd(11)} ${stage.detail}`,
    );
  }
  lines.push('');
  const seconds = (result.elapsedMs / 1000).toFixed(1);
  if (result.warnings && result.warnings.length > 0) {
    for (const { warning } of result.warnings) {
      lines.push(`Warning: ${warning}`);
    }
    lines.push('');
  }
  if (result.ok) {
    lines.push(`PASS  ${result.monitorId} delivers end-to-end (${seconds}s)`);
    if (result.provenLifecycle) {
      lines.push(PROVEN_TEXT[result.provenLifecycle]);
    }
    if (result.additionalContext) {
      lines.push('');
      lines.push(SAMPLE_NOTICE);
      if (result.provenLifecycle === 'post-compact') {
        lines.push('');
        if (result.ordinaryTurnContext) {
          lines.push('An ordinary turn (UserPromptSubmit) delivers only:');
          lines.push(...indent(result.ordinaryTurnContext));
        } else if (result.ordinaryTurnContext === null) {
          lines.push('An ordinary turn (UserPromptSubmit) delivered nothing.');
        } else {
          lines.push(
            'What an ordinary turn (UserPromptSubmit) delivers was not captured.',
          );
        }
      }
      lines.push('');
      lines.push('Delivered additionalContext:');
      lines.push(...indent(result.additionalContext));
    }
  }
  if (!result.ok && result.failure) {
    const failedStage = result.stages.find((stage) => stage.status === 'fail');
    lines.push(
      `FAIL  ${failedStage ? `${failedStage.name} — ` : ''}${result.failure.message}`,
    );
    if (result.daemonStderr && result.daemonStderr.trim().length > 0) {
      lines.push('');
      lines.push('Daemon output:');
      for (const line of result.daemonStderr.trimEnd().split('\n')) {
        lines.push(`  ${line}`);
      }
    }
  }
  if (result.channelRoute) {
    // verify proves delivery through an isolated session, never through the
    // host channel, so its PASS must not be read as channel health (006 §4.5.2).
    lines.push('');
    lines.push(
      `Channel route: ${CHANNEL_ROUTE_TEXT[result.channelRoute]}.` +
        (result.ok
          ? ' This pass does not by itself prove the channel route.'
          : ''),
    );
  }
  return lines.join('\n');
}

/** Render the stable machine-readable shape (spec 005 §16). */
export function renderVerifyJson(result: VerifyResult): string {
  return JSON.stringify(
    {
      ok: result.ok,
      monitorId: result.monitorId,
      stages: result.stages,
      failure: result.failure ?? null,
      warnings: result.warnings ?? [],
      channelRoute: result.channelRoute ?? null,
      additionalContext: result.additionalContext ?? null,
      provenLifecycle: result.provenLifecycle ?? null,
      ordinaryTurnContext: result.ordinaryTurnContext ?? null,
      sampleNotice: result.additionalContext ? SAMPLE_NOTICE : null,
      daemonStderr: result.daemonStderr ?? null,
      elapsedMs: result.elapsedMs,
    },
    null,
    2,
  );
}
