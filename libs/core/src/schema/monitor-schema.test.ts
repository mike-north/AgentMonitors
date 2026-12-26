import { describe, expect, it } from 'vitest';
import { monitorFrontmatterSchema, shapeSchema } from './monitor-schema.js';

const validMinimal = {
  name: 'Test monitor',
  watch: { type: 'file-fingerprint', globs: ['**/*.ts'] },
  urgency: 'normal' as const,
};

const validFull = {
  ...validMinimal,
  name: 'GitHub PR review monitor',
  watch: {
    type: 'api-poll',
    url: 'https://api.github.com/repos/my-org/my-repo/pulls?state=open',
    auth: { type: 'bearer', 'token-env': 'GITHUB_TOKEN' },
    interval: '5m',
  },
  urgency: 'high' as const,
  notify: { strategy: 'debounce' as const, 'settle-for': '5m' },
  tags: ['github', 'review', 'code-review'],
};

describe('monitorFrontmatterSchema', () => {
  describe('valid monitors', () => {
    it('accepts minimal valid monitor', () => {
      const result = monitorFrontmatterSchema.safeParse(validMinimal);
      expect(result.success).toBe(true);
    });

    it('accepts full valid monitor with all fields', () => {
      const result = monitorFrontmatterSchema.safeParse(validFull);
      expect(result.success).toBe(true);
    });

    it('accepts throttle notify strategy', () => {
      const input = {
        ...validMinimal,
        notify: { strategy: 'throttle' as const, 'suppress-for': '10m' },
      };
      const result = monitorFrontmatterSchema.safeParse(input);
      expect(result.success).toBe(true);
    });

    it('accepts monitor without notify (immediate delivery)', () => {
      const result = monitorFrontmatterSchema.safeParse(validMinimal);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.notify).toBeUndefined();
      }
    });

    it('accepts monitor without tags', () => {
      const result = monitorFrontmatterSchema.safeParse(validMinimal);
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.tags).toBeUndefined();
      }
    });

    it('accepts all urgency values', () => {
      // `low` is first-class (PP5, 001 §3.2) and must be accepted, not just
      // `normal`/`high`; this guards against the schema narrowing it away.
      for (const urgency of ['low', 'normal', 'high']) {
        const result = monitorFrontmatterSchema.safeParse({
          ...validMinimal,
          urgency,
        });
        expect(result.success, `urgency "${urgency}" should be accepted`).toBe(
          true,
        );
      }
    });

    // G13 / 001 §3.7 / 002 §1.1.7: the `baseline-strategy` authoring field.
    describe('baseline-strategy (G13, 001 §3.7)', () => {
      it('accepts baseline-strategy: incremental', () => {
        const result = monitorFrontmatterSchema.safeParse({
          ...validMinimal,
          'baseline-strategy': 'incremental',
        });
        expect(result.success).toBe(true);
        if (result.success) {
          // 001 §3.7: surfaced under the camelCase `baselineStrategy` key.
          expect(result.data.baselineStrategy).toBe('incremental');
        }
      });

      it('accepts baseline-strategy: net', () => {
        const result = monitorFrontmatterSchema.safeParse({
          ...validMinimal,
          'baseline-strategy': 'net',
        });
        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data.baselineStrategy).toBe('net');
        }
      });

      it('defaults to net when baseline-strategy is omitted (per-object consolidation, Refs #110)', () => {
        // 001 §3.7 / 002 §1.1.7 (2026-06-19 decision): omitting the field MUST
        // behave as `net` — one before/after delta per changed object per window.
        const result = monitorFrontmatterSchema.safeParse(validMinimal);
        expect(result.success).toBe(true);
        if (result.success) {
          expect(result.data.baselineStrategy).toBe('net');
        }
      });

      it('rejects an unknown baseline-strategy value', () => {
        // 001 §3.7: only `incremental` and `net` are valid; anything else is an
        // authoring error caught by `validate`.
        const result = monitorFrontmatterSchema.safeParse({
          ...validMinimal,
          'baseline-strategy': 'cumulative',
        });
        expect(result.success).toBe(false);
      });
    });

    it('parses a minimal monitor without event-kind', () => {
      const result = monitorFrontmatterSchema.safeParse({
        watch: { type: 'file-fingerprint', globs: ['x'] },
        urgency: 'normal',
      });
      expect(result.success).toBe(true);
    });

    it('ignores an event-kind field if present (no longer part of the schema)', () => {
      const result = monitorFrontmatterSchema.safeParse({
        watch: { type: 'file-fingerprint', globs: ['x'] },
        urgency: 'normal',
        'event-kind': 'mutation',
      });
      // schema is non-strict, so an extra key is dropped, not an error
      expect(result.success).toBe(true);
      if (result.success) expect('event-kind' in result.data).toBe(false);
    });

    it('carries arbitrary per-source config keys flat inside watch', () => {
      const result = monitorFrontmatterSchema.safeParse({
        watch: {
          type: 'api-poll',
          url: 'https://example.com/api',
          method: 'GET',
          interval: '5m',
        },
        urgency: 'normal',
      });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data.watch.type).toBe('api-poll');
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        expect((result.data.watch as any).url).toBe('https://example.com/api');
      }
    });
  });

  describe('missing required fields', () => {
    it('accepts frontmatter that omits name (name is optional)', () => {
      const result = monitorFrontmatterSchema.safeParse({
        watch: { type: 'file-fingerprint', globs: ['src/**/*.ts'] },
        urgency: 'normal',
      });
      expect(result.success).toBe(true);
    });

    it('still rejects an empty-string name', () => {
      const result = monitorFrontmatterSchema.safeParse({
        name: '',
        watch: { type: 'file-fingerprint', globs: ['x'] },
        urgency: 'normal',
      });
      expect(result.success).toBe(false);
    });

    // Regression (issue #449 review): `.min(1)` alone passes a whitespace-only
    // string (length > 0), which would then win the 002 §5.4 title-precedence
    // race over the source title and durably headline every delivered event
    // with blank/whitespace text.
    it('rejects a whitespace-only name', () => {
      const result = monitorFrontmatterSchema.safeParse({
        name: '   ',
        watch: { type: 'file-fingerprint', globs: ['x'] },
        urgency: 'normal',
      });
      expect(result.success).toBe(false);
    });

    it('rejects missing watch', () => {
      const { watch: _, ...rest } = validMinimal;
      const result = monitorFrontmatterSchema.safeParse(rest);
      expect(result.success).toBe(false);
    });

    it('rejects watch block without type', () => {
      const result = monitorFrontmatterSchema.safeParse({
        watch: { globs: ['**/*.ts'] },
        urgency: 'normal',
      });
      expect(result.success).toBe(false);
    });

    it('defaults a missing urgency to normal (001 §3.2 — urgency is optional)', () => {
      const { urgency: _, ...rest } = validMinimal;
      const result = monitorFrontmatterSchema.safeParse(rest);
      expect(result.success).toBe(true);
      if (result.success) {
        // Omitted urgency flattens to the degenerate band normal..normal.
        expect(result.data.urgency).toBe('normal');
        expect(result.data.urgencyMax).toBe('normal');
      }
    });

    it('rejects old source/scope shape (hard cut — no back-compat)', () => {
      const result = monitorFrontmatterSchema.safeParse({
        source: 'file-fingerprint',
        urgency: 'normal',
        scope: { globs: ['**/*.ts'] },
      });
      // `watch` is required, so this must fail
      expect(result.success).toBe(false);
    });
  });

  describe('invalid field values', () => {
    it('rejects empty name', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        name: '',
      });
      expect(result.success).toBe(false);
    });

    it('rejects invalid urgency', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        urgency: 'critical',
      });
      expect(result.success).toBe(false);
    });

    describe('urgency band (range) — issue #109 / 001 §3.2', () => {
      it('parses a bare scalar as a degenerate band (urgency === urgencyMax)', () => {
        // Backward compat: `urgency: normal` is the band normal..normal.
        const result = monitorFrontmatterSchema.safeParse({
          ...validMinimal,
          urgency: 'normal',
        });
        expect(result.success).toBe(true);
        if (!result.success) return;
        expect(result.data.urgency).toBe('normal');
        expect(result.data.urgencyMax).toBe('normal');
      });

      it('parses a range "normal..high" into low/high bounds', () => {
        const result = monitorFrontmatterSchema.safeParse({
          ...validMinimal,
          urgency: 'normal..high',
        });
        expect(result.success).toBe(true);
        if (!result.success) return;
        // The band's low bound is kept under `urgency` (the base/default
        // effective urgency); the high bound under `urgencyMax`.
        expect(result.data.urgency).toBe('normal');
        expect(result.data.urgencyMax).toBe('high');
      });

      it('parses the widest band "low..high"', () => {
        const result = monitorFrontmatterSchema.safeParse({
          ...validMinimal,
          urgency: 'low..high',
        });
        expect(result.success).toBe(true);
        if (!result.success) return;
        expect(result.data.urgency).toBe('low');
        expect(result.data.urgencyMax).toBe('high');
      });

      it('parses an explicit degenerate range "high..high"', () => {
        const result = monitorFrontmatterSchema.safeParse({
          ...validMinimal,
          urgency: 'high..high',
        });
        expect(result.success).toBe(true);
        if (!result.success) return;
        expect(result.data.urgency).toBe('high');
        expect(result.data.urgencyMax).toBe('high');
      });

      it('tolerates surrounding/internal whitespace in a range', () => {
        const result = monitorFrontmatterSchema.safeParse({
          ...validMinimal,
          urgency: ' normal .. high ',
        });
        expect(result.success).toBe(true);
        if (!result.success) return;
        expect(result.data.urgency).toBe('normal');
        expect(result.data.urgencyMax).toBe('high');
      });

      it('rejects an inverted range "high..normal" (lo must be ≤ hi)', () => {
        const result = monitorFrontmatterSchema.safeParse({
          ...validMinimal,
          urgency: 'high..normal',
        });
        expect(result.success).toBe(false);
        if (result.success) return;
        expect(result.error.issues[0]?.message).toMatch(/invert/i);
      });

      it('rejects an inverted range "normal..low"', () => {
        const result = monitorFrontmatterSchema.safeParse({
          ...validMinimal,
          urgency: 'normal..low',
        });
        expect(result.success).toBe(false);
      });

      it('rejects a range with an unknown bound "low..critical"', () => {
        const result = monitorFrontmatterSchema.safeParse({
          ...validMinimal,
          urgency: 'low..critical',
        });
        expect(result.success).toBe(false);
      });

      it('rejects a malformed range with more than two bounds', () => {
        const result = monitorFrontmatterSchema.safeParse({
          ...validMinimal,
          urgency: 'low..normal..high',
        });
        expect(result.success).toBe(false);
      });

      it('rejects an empty bound "..high"', () => {
        const result = monitorFrontmatterSchema.safeParse({
          ...validMinimal,
          urgency: '..high',
        });
        expect(result.success).toBe(false);
      });
    });

    it('rejects non-kebab-case watch.type', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        watch: { type: 'FileFingerprint' },
      });
      expect(result.success).toBe(false);
    });

    it('rejects watch.type starting with a digit', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        watch: { type: '1source' },
      });
      expect(result.success).toBe(false);
    });
  });

  describe('notify validation', () => {
    it('rejects invalid notify strategy', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        notify: { strategy: 'coalesce' },
      });
      expect(result.success).toBe(false);
    });

    it('rejects debounce without settle-for', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        notify: { strategy: 'debounce' },
      });
      expect(result.success).toBe(false);
    });

    it('rejects throttle without suppress-for', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        notify: { strategy: 'throttle' },
      });
      expect(result.success).toBe(false);
    });

    it('rejects invalid duration format in settle-for', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        notify: { strategy: 'debounce', 'settle-for': '5 minutes' },
      });
      expect(result.success).toBe(false);
    });

    it('rejects invalid duration format in suppress-for', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        notify: { strategy: 'throttle', 'suppress-for': 'forever' },
      });
      expect(result.success).toBe(false);
    });

    it('accepts valid duration strings', () => {
      for (const duration of ['5s', '10m', '1h', '2d']) {
        const result = monitorFrontmatterSchema.safeParse({
          ...validMinimal,
          notify: { strategy: 'debounce', 'settle-for': duration },
        });
        expect(result.success).toBe(true);
      }
    });
  });

  // Scheduled-rollup Pace mode (G12). Proof criterion (a): `validate` accepts a
  // rollup monitor (with a `window` cron) and rejects `strategy: rollup` missing
  // `window`. `validate` runs the frontmatter through this schema (via
  // parseMonitor), so asserting acceptance/rejection here is the contract test.
  //
  // @see docs/specs/001-monitor-definition.md §3.6
  // @see docs/specs/002-runtime-delivery.md §4.4
  describe('rollup notify (G12, 001 §3.6)', () => {
    it('accepts a rollup monitor with a window cron', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        notify: { strategy: 'rollup', window: '0 9 * * 1-5' },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      // The discriminated union narrows to the rollup branch.
      expect(result.data.notify).toEqual({
        strategy: 'rollup',
        window: '0 9 * * 1-5',
      });
    });

    it('accepts a rollup monitor with an optional timezone', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        notify: {
          strategy: 'rollup',
          window: '0 9 * * 1-5',
          timezone: 'America/Los_Angeles',
        },
      });
      expect(result.success).toBe(true);
      if (!result.success) return;
      expect(result.data.notify).toEqual({
        strategy: 'rollup',
        window: '0 9 * * 1-5',
        timezone: 'America/Los_Angeles',
      });
    });

    // Regression test for issue #297: an invalid IANA timezone must be rejected
    // at authoring time (`validate`/`parseMonitor`), before it can ever reach
    // `rollupWindowOpens()`'s runtime `cronMatchesDate` call and throw.
    it('rejects a rollup monitor with an invalid IANA timezone', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        notify: {
          strategy: 'rollup',
          window: '0 9 * * 1-5',
          timezone: 'Not/AZone',
        },
      });
      expect(result.success).toBe(false);
      if (result.success) return;
      expect(
        result.error.issues.some((issue) =>
          issue.message.includes('valid IANA time zone name'),
        ),
      ).toBe(true);
    });

    it('rejects a rollup monitor missing the required window', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        notify: { strategy: 'rollup' },
      });
      expect(result.success).toBe(false);
    });

    it('rejects a rollup window that is not a five-field cron expression', () => {
      // Four fields — too few for a five-field cron.
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        notify: { strategy: 'rollup', window: '0 9 * *' },
      });
      expect(result.success).toBe(false);
    });

    it('rejects an empty rollup window string', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        notify: { strategy: 'rollup', window: '' },
      });
      expect(result.success).toBe(false);
    });
  });

  describe('tags validation', () => {
    it('accepts empty tags array', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        tags: [],
      });
      expect(result.success).toBe(true);
    });

    it('rejects non-string tags', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        tags: [42],
      });
      expect(result.success).toBe(false);
    });
  });

  // ── Shape / payload frontmatter (G15, 001 §5.1–§5.2) ────────────────────
  describe('shape declaration (001 §5.1)', () => {
    // 001 §5.1 preserves the pre-migration object boundary for direct callers,
    // including promise-like values that must never be awaited into a Shape.
    const nativeInputs = [
      { label: 'Map', create: () => new Map() },
      { label: 'Set', create: () => new Set() },
      {
        label: 'Promise',
        create: () => Promise.resolve({ render: 'rendered' }),
      },
      {
        label: 'thenable',
        create: () => ({
          then() {
            throw new Error('Shape validation must not invoke then');
          },
          catch() {
            throw new Error('Shape validation must not invoke catch');
          },
        }),
      },
    ];

    describe.each(nativeInputs)('$label admission', ({ create }) => {
      it('returns a synchronous validation failure from the exported Shape schema', () => {
        // Calling directly also proves safeParse returns instead of throwing.
        const result = shapeSchema.safeParse(create());
        expect(result.success).toBe(false);
        if (!result.success)
          expect(result.error.issues).toMatchObject([
            { code: 'invalid_type', expected: 'object', path: [] },
          ]);
      });

      it('returns a synchronous validation failure at the frontmatter shape path', () => {
        const result = monitorFrontmatterSchema.safeParse({
          ...validMinimal,
          shape: create(),
        });
        expect(result.success).toBe(false);
        if (!result.success)
          expect(result.error.issues).toMatchObject([
            { code: 'invalid_type', expected: 'object', path: ['shape'] },
          ]);
      });

      it('rejects async Shape input before promise assimilation', async () => {
        const result = await shapeSchema.safeParseAsync(create());
        expect(result.success).toBe(false);
        if (!result.success)
          expect(result.error.issues).toMatchObject([
            { code: 'invalid_type', expected: 'object', path: [] },
          ]);
      });

      it('rejects async frontmatter input before promise assimilation', async () => {
        const result = await monitorFrontmatterSchema.safeParseAsync({
          ...validMinimal,
          shape: create(),
        });
        expect(result.success).toBe(false);
        if (!result.success)
          expect(result.error.issues).toMatchObject([
            { code: 'invalid_type', expected: 'object', path: ['shape'] },
          ]);
      });
    });

    it.each([
      {
        label: 'null-prototype mapping',
        create: () => {
          const mapping = { render: 'rendered' };
          Object.setPrototypeOf(mapping, null);
          return mapping;
        },
        expected: { render: 'rendered' },
      },
      { label: 'RegExp', create: () => /shape/, expected: {} },
      { label: 'WeakMap', create: () => new WeakMap(), expected: {} },
      { label: 'WeakSet', create: () => new WeakSet(), expected: {} },
      { label: 'Uint8Array', create: () => new Uint8Array([1]), expected: {} },
      {
        label: 'then-only object',
        create: () => ({
          then() {
            throw new Error('not a promise-like Shape input');
          },
        }),
        expected: {},
      },
      {
        label: 'catch-only object',
        create: () => ({
          catch() {
            throw new Error('not a promise-like Shape input');
          },
        }),
        expected: {},
      },
    ])(
      'preserves baseline $label object admission',
      async ({ create, expected }) => {
        const input = create();
        expect(shapeSchema.parse(input)).toEqual(expected);
        expect(await shapeSchema.parseAsync(input)).toEqual(expected);
        expect(
          monitorFrontmatterSchema.parse({ ...validMinimal, shape: input })
            .shape,
        ).toEqual(expected);
        expect(
          (
            await monitorFrontmatterSchema.parseAsync({
              ...validMinimal,
              shape: input,
            })
          ).shape,
        ).toEqual(expected);
      },
    );

    it.each([[], null, 'rendered', 1])(
      'preserves non-object rejection: %j',
      (shape) => {
        expect(shapeSchema.safeParse(shape).success).toBe(false);
        expect(
          monitorFrontmatterSchema.safeParse({ ...validMinimal, shape })
            .success,
        ).toBe(false);
      },
    );

    // Direct consumers must enforce the same mapping boundary as YAML parsing.
    it('rejects Date scalars through both exported schema surfaces', () => {
      const timestamp = new Date('2026-11-03T00:00:00Z');
      const direct = shapeSchema.safeParse(timestamp);
      expect(direct.success).toBe(false);
      if (!direct.success) {
        expect(direct.error.issues).toMatchObject([
          { code: 'invalid_type', path: [], expected: 'object' },
        ]);
      }
      const frontmatter = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        shape: timestamp,
      });
      expect(frontmatter.success).toBe(false);
      if (!frontmatter.success) {
        expect(frontmatter.error.issues).toMatchObject([
          { code: 'invalid_type', path: ['shape'], expected: 'object' },
        ]);
      }
    });

    it.each([{}, { render: 'rendered' }, { derive: [] }, { future: true }])(
      'retains mapping admission and unknown-key stripping: %j',
      (shape) => {
        const result = shapeSchema.safeParse(shape);
        expect(result.success).toBe(true);
        if (result.success)
          expect(result.data).toEqual('future' in shape ? {} : shape);
      },
    );

    it.each(['watch', 'notify', 'payload'])(
      'keeps timestamp rejection for the neighboring %s declaration',
      (field) => {
        const result = monitorFrontmatterSchema.safeParse({
          ...validMinimal,
          [field]: new Date('2026-11-03T00:00:00Z'),
        });
        expect(result.success).toBe(false);
        if (!result.success)
          expect(
            result.error.issues.some((issue) => issue.path[0] === field),
          ).toBe(true);
      },
    );

    it('accepts a monitor without shape (backward compatible)', () => {
      const result = monitorFrontmatterSchema.safeParse(validMinimal);
      expect(result.success).toBe(true);
      if (result.success) expect(result.data.shape).toBeUndefined();
    });

    it('accepts a shape with derived facts and render', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        shape: {
          derive: [
            { name: 'past-due', when: 'due < now' },
            { name: 'revealed', when: 'deferUntil <= now' },
          ],
          render: 'rendered',
        },
      });
      expect(result.success).toBe(true);
    });

    it('rejects a malformed CEL predicate in shape.derive (004 §2.2)', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        shape: { derive: [{ name: 'broken', when: 'due <' }] },
      });
      expect(result.success).toBe(false);
    });

    it('rejects a non-"rendered" render value', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        shape: { render: 'json' },
      });
      expect(result.success).toBe(false);
    });
  });

  describe('payload form (001 §5.2)', () => {
    it('accepts each of the four payload forms', () => {
      for (const form of ['prose', 'structured', 'artifact', 'rendered']) {
        const result = monitorFrontmatterSchema.safeParse({
          ...validMinimal,
          payload: { form },
        });
        expect(result.success, `form "${form}" should be accepted`).toBe(true);
      }
    });

    it('rejects an unknown payload form', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        payload: { form: 'summary' },
      });
      expect(result.success).toBe(false);
    });

    it('accepts a structured payload with a well-formed jq transform', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        payload: {
          form: 'structured',
          transform: {
            language: 'jq',
            expression: '.sets | map({weight: .weight})',
          },
        },
      });
      expect(result.success).toBe(true);
    });

    it('rejects a malformed jq transform — fails validate (002 §1.1.6)', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        payload: {
          form: 'structured',
          transform: { language: 'jq', expression: '.sets[ | broken' },
        },
      });
      expect(result.success).toBe(false);
    });

    it('rejects a malformed cel transform — fails validate', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        payload: {
          form: 'structured',
          transform: { language: 'cel', expression: 'heartRate >' },
        },
      });
      expect(result.success).toBe(false);
    });

    it('rejects a transform under a non-structured form (001 §5.2)', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        payload: {
          form: 'rendered',
          transform: { language: 'jq', expression: '.heartRate' },
        },
      });
      expect(result.success).toBe(false);
    });

    it('rejects an unknown transform language', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        payload: {
          form: 'structured',
          transform: { language: 'jsonpath', expression: '$.x' },
        },
      });
      expect(result.success).toBe(false);
    });

    it('rejects an unknown encoding', () => {
      const result = monitorFrontmatterSchema.safeParse({
        ...validMinimal,
        payload: { form: 'structured', encoding: 'xml' },
      });
      expect(result.success).toBe(false);
    });
  });
});
