/**
 * Unit tests for the verify PASS/FAIL renderers (issue #399). These assert the
 * user-facing report contract (spec 005 §16) without booting a daemon: the
 * daemon-died path in particular is hard to induce deterministically end-to-end,
 * so its distinct reporting (criterion 3) is proven here.
 *
 * @see docs/specs/005-cli-reference.md §16
 */
import { describe, it, expect } from 'vitest';
import {
  renderVerifyJson,
  renderVerifyText,
  zeroMatchGlobWarning,
  type VerifyResult,
} from './verify-report.js';

const passResult: VerifyResult = {
  ok: true,
  monitorId: 'docs-watch',
  elapsedMs: 3200,
  additionalContext:
    'AgentMon: monitored changes are pending\n\n### docs-watch (high)\nreview',
  stages: [
    { name: 'daemon', status: 'pass', detail: 'booted' },
    { name: 'session', status: 'pass', detail: 'registered' },
    { name: 'baseline', status: 'pass', detail: 'first observation recorded' },
    { name: 'trigger', status: 'pass', detail: 'wrote scratch file' },
    { name: 'observe', status: 'pass', detail: 'change detected (triggered)' },
    { name: 'materialize', status: 'pass', detail: '1 unread event(s)' },
    {
      name: 'deliver',
      status: 'pass',
      detail: 'claimed at turn-interruptible',
    },
  ],
};

describe('renderVerifyText — PASS', () => {
  it('prints PASS and echoes the delivered additionalContext as the proof artifact', () => {
    const text = renderVerifyText(passResult);
    expect(text).toContain('agentmonitors verify: docs-watch');
    expect(text).toContain('PASS  docs-watch delivers end-to-end (3.2s)');
    expect(text).toContain('Delivered additionalContext:');
    expect(text).toContain('### docs-watch (high)');
    expect(text).toContain('do not run the commands in it');
    // Every stage renders with its pass glyph.
    expect(text).toContain('✓ deliver');
  });
});

describe('renderVerifyText — FAIL naming the stage', () => {
  it('no-change: names the observe stage and the trigger-did-nothing message', () => {
    const result: VerifyResult = {
      ok: false,
      monitorId: 'nc',
      elapsedMs: 1500,
      failure: {
        kind: 'no-change',
        message: 'the trigger did not change what this monitor observes.',
      },
      stages: [
        { name: 'daemon', status: 'pass', detail: 'booted' },
        { name: 'observe', status: 'fail', detail: 'no change detected' },
      ],
    };
    const text = renderVerifyText(result);
    expect(text).toContain('FAIL  observe — the trigger did not change');
    expect(text).not.toContain('PASS');
  });

  it('budget-exceeded: names the observe stage', () => {
    const result: VerifyResult = {
      ok: false,
      monitorId: 'slow',
      elapsedMs: 40000,
      failure: {
        kind: 'budget-exceeded',
        message: 'no change was observed within the budget (3s).',
      },
      stages: [
        {
          name: 'observe',
          status: 'fail',
          detail: 'no change observed within 3s',
        },
      ],
    };
    expect(renderVerifyText(result)).toContain(
      'FAIL  observe — no change was observed within the budget',
    );
  });

  it('daemon-died: surfaces the daemon’s own captured output distinctly (criterion 3)', () => {
    const result: VerifyResult = {
      ok: false,
      monitorId: 'crash',
      elapsedMs: 8000,
      failure: {
        kind: 'daemon-died',
        message: 'the daemon exited (code 1) before delivery completed.',
      },
      daemonStderr: 'Error: no such table: agent_sessions',
      stages: [
        { name: 'daemon', status: 'pass', detail: 'booted' },
        { name: 'observe', status: 'fail', detail: 'daemon exited' },
      ],
    };
    const text = renderVerifyText(result);
    expect(text).toContain('FAIL  observe — the daemon exited (code 1)');
    expect(text).toContain('Daemon output:');
    expect(text).toContain('Error: no such table: agent_sessions');
  });
});

describe('renderVerifyJson', () => {
  it('emits a stable machine shape with ok/stages/failure/additionalContext', () => {
    const parsed = JSON.parse(renderVerifyJson(passResult)) as Record<
      string,
      unknown
    >;
    expect(parsed['ok']).toBe(true);
    expect(parsed['monitorId']).toBe('docs-watch');
    expect(parsed['failure']).toBeNull();
    expect(parsed['additionalContext']).toContain('### docs-watch');
    expect(Array.isArray(parsed['stages'])).toBe(true);
    expect((parsed['stages'] as unknown[]).length).toBe(7);
  });

  it('nulls absent optionals on a FAIL result', () => {
    const result: VerifyResult = {
      ok: false,
      monitorId: 'nc',
      elapsedMs: 1500,
      failure: { kind: 'no-change', message: 'trigger did nothing' },
      stages: [{ name: 'observe', status: 'fail', detail: 'no change' }],
    };
    const parsed = JSON.parse(renderVerifyJson(result)) as Record<
      string,
      unknown
    >;
    expect(parsed['ok']).toBe(false);
    expect(parsed['additionalContext']).toBeNull();
    expect(parsed['daemonStderr']).toBeNull();
    expect((parsed['failure'] as Record<string, unknown>)['kind']).toBe(
      'no-change',
    );
  });
});

// 006 §4.5.2: verify proves delivery through an isolated session, never the
// host channel, so it reports the channel route separately and says its PASS
// does not prove it.
describe('verify channel route line (issue #535)', () => {
  it.each([
    [
      'unavailable',
      'Channel route: unavailable (could not read the transport registry).',
    ],
    ['not-running', 'Channel route: not running.'],
    ['unproven', 'Channel route: unproven.'],
    [
      'confirmed',
      'Channel route: confirmed (the host confirmed a push in this channel process).',
    ],
  ] as const)('states the %s route after a PASS', (channelRoute, line) => {
    const text = renderVerifyText({ ...passResult, channelRoute });
    expect(text).toContain(
      `${line} This pass does not by itself prove the channel route.`,
    );
  });

  it('omits the route line when the route was not read', () => {
    expect(renderVerifyText(passResult)).not.toContain('Channel route:');
  });

  it('reports the route in JSON, null when not read', () => {
    const withRoute = JSON.parse(
      renderVerifyJson({ ...passResult, channelRoute: 'unproven' }),
    ) as Record<string, unknown>;
    expect(withRoute['channelRoute']).toBe('unproven');
    const without = JSON.parse(renderVerifyJson(passResult)) as Record<
      string,
      unknown
    >;
    expect(without['channelRoute']).toBeNull();
  });
});

describe('verify warnings', () => {
  const warned: VerifyResult = {
    ...passResult,
    warnings: [{ id: passResult.monitorId, warning: 'globs match nothing' }],
  };

  it('prints each warning before the verdict', () => {
    expect(renderVerifyText(warned)).toMatch(
      /Warning: globs match nothing\n\nPASS /,
    );
  });

  it('always carries a warnings array in JSON', () => {
    const parse = (result: VerifyResult) =>
      (JSON.parse(renderVerifyJson(result)) as { warnings: unknown }).warnings;
    expect(parse(warned)).toEqual(warned.warnings);
    expect(parse(passResult)).toEqual([]);
  });
});

describe('zeroMatchGlobWarning (#905)', () => {
  it('says a literal watched file was created only for the test', () => {
    expect(zeroMatchGlobWarning(true, 'literal')).toContain(
      'verify created the watched file only for this test',
    );
  });

  it.each([
    ['the trigger did not run', false, 'scratch'],
    ['a literal trigger did not run', false, 'literal'],
    ['verify chose no file (--trigger-cmd or --manual)', true, undefined],
  ] as const)('claims no test file when %s', (_name, triggered, target) => {
    expect(zeroMatchGlobWarning(triggered, target)).toBe(
      "watch.globs matched none of the project's files when verify started. Check watch.globs, watch.ignore and watch.cwd.",
    );
  });
});
