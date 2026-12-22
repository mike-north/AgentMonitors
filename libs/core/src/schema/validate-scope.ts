/**
 * Shared source-config preflight for authoring, diagnostics, and execution. A
 * validator failure is a rejection diagnostic; it must not authorize observation
 * or let one source prevent other monitors from progressing.
 */
import { Validator, type OutputUnit, type Schema } from '@cfworker/json-schema';
import type { JsonSchema } from '../observation/types.js';
import { isValidLegacyCron, legacyCronHasDate } from '../runtime/cron.js';
import { NEVER_MATCHING_CRON } from './monitor-schema.js';
import {
  typeMismatchMessage,
  valueAt,
  withValue,
  yamlPath,
} from './diagnostics.js';

/**
 * Validate a monitor's `scope` object against a source's `scopeSchema` fragment
 * using full JSON Schema (draft-07) semantics — types, enums, `required`, `items`,
 * and so on — not just required-field presence.
 *
 * Returns a list of human-readable error messages; an empty array means the scope
 * is valid for that source. Validator setup/evaluation exceptions are returned
 * as rejection diagnostics, distinct from ordinary scope mismatches. Validation
 * owns a private schema copy because the validator annotates schema nodes; source
 * plugins may share or freeze their schema without granting mutation authority.
 *
 * Uses `@cfworker/json-schema`, which validates by walking the schema at runtime
 * rather than compiling with the `Function` constructor, so it is safe under
 * restrictive CSP and Workers-style environments.
 *
 * @param scope - The monitor's source-specific `scope` object.
 * @param scopeSchema - The source's `scopeSchema` JSON Schema fragment.
 */
export function validateScope(
  scope: Record<string, unknown>,
  scopeSchema: JsonSchema,
): string[] {
  try {
    // `JsonSchema` is an opaque `Record<string, unknown>`; cfworker's `Schema` is the
    // structured draft type. The cast is safe because a source's `scopeSchema` is, by
    // contract (AP4), a JSON Schema object.
    const validator = new Validator(
      structuredClone(scopeSchema) as unknown as Schema,
      '7',
      false,
    );
    const result = validator.validate(scope);
    if (result.valid) return [];

    const messages = explanatoryUnits(result.errors).map((unit) =>
      describeUnit(unit, scope),
    );

    // cfworker can emit several units for one underlying failure (a leaf error plus
    // its parent keyword); collapse exact duplicates for a cleaner report.
    return [...new Set(messages)];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [`Source schema validation failed: ${message}`];
  }
}

/** The `type` names a validator unit says it expected. */
function expectedTypes(unit: OutputUnit): string[] {
  const expected = /Expected (.*)\.$/.exec(unit.error)?.[1] ?? '';
  return [...expected.matchAll(/"([a-z]+)"/g)].map((match) => match[1] ?? '');
}

/**
 * Drop units that only restate a failure explained elsewhere: parent
 * `properties`/`items` units, and `oneOf`/`anyOf` alternatives. A list with a
 * bad element must not also be reported as "expected string"; a value matching
 * no alternative's type is reported once, naming every accepted type.
 */
function explanatoryUnits(all: OutputUnit[]): OutputUnit[] {
  const dropped = new Set<OutputUnit>();
  const merged = new Map<OutputUnit, OutputUnit>();
  for (const [index, unit] of all.entries()) {
    if (unit.keyword === 'additionalProperties') {
      dropRestatedAdditional(all, index, dropped);
      continue;
    }
    const deeper = all.some((other) =>
      other.instanceLocation.startsWith(`${unit.instanceLocation}/`),
    );
    if (unit.keyword === 'properties' || unit.keyword === 'items') {
      if (deeper) dropped.add(unit);
      continue;
    }
    if (unit.keyword !== 'oneOf' && unit.keyword !== 'anyOf') continue;
    const branches = all.filter(
      (other) =>
        other.instanceLocation === unit.instanceLocation &&
        other.keywordLocation.startsWith(`${unit.keywordLocation}/`),
    );
    const wrongType = branches.filter((other) => other.keyword === 'type');
    if (deeper) {
      for (const other of [unit, ...wrongType]) dropped.add(other);
    } else if (wrongType.length > 1 && wrongType.length === branches.length) {
      const types = [...new Set(wrongType.flatMap(expectedTypes))];
      merged.set(unit, {
        ...unit,
        keyword: 'type',
        error: `Expected ${types.map((type) => `"${type}"`).join(', ')}.`,
      });
      for (const other of wrongType) dropped.add(other);
    }
  }
  return all
    .filter((unit) => !dropped.has(unit))
    .map((unit) => merged.get(unit) ?? unit);
}

/**
 * An `additionalProperties` unit is followed by the errors of its subschema.
 * For a `false` subschema the unit says it all ("unknown field"); otherwise the
 * following errors explain it. The validator also raises it for a declared
 * property that failed its own schema, which is not an unknown field.
 */
function dropRestatedAdditional(
  all: OutputUnit[],
  index: number,
  dropped: Set<OutputUnit>,
): void {
  const unit = all[index];
  if (!unit) return;
  const leaf = all[index + 1];
  const property = /^Property "(.*)" does not match additional/.exec(
    unit.error,
  )?.[1];
  const declared = all.some(
    (other) =>
      other.keyword === 'properties' &&
      other.instanceLocation === unit.instanceLocation &&
      other.error === `Property "${String(property)}" does not match schema.`,
  );
  if (leaf?.keyword === 'false') dropped.add(leaf);
  if (declared || leaf?.keyword !== 'false') dropped.add(unit);
}

/** The authored path of a validator location, with list indexes as numbers. */
function watchSegments(
  location: string,
  scope: Record<string, unknown>,
): PropertyKey[] {
  const segments: PropertyKey[] = ['watch'];
  let value: unknown = scope;
  for (const raw of location.split('/').slice(1)) {
    const key = decodeURI(raw).replace(/~1/g, '/').replace(/~0/g, '~');
    const segment = Array.isArray(value) ? Number(key) : key;
    segments.push(segment);
    value = valueAt(value, [segment]);
  }
  return segments;
}

/** Reword one validator unit in terms of what the author wrote under `watch:`. */
function describeUnit(
  unit: OutputUnit,
  scope: Record<string, unknown>,
): string {
  const segments = watchSegments(unit.instanceLocation, scope);
  const value = valueAt({ watch: scope }, segments);
  const path = yamlPath(segments);
  if (unit.keyword === 'type') {
    const types = expectedTypes(unit);
    if (types.length > 0) return typeMismatchMessage(segments, types, value);
  }
  if (unit.keyword === 'required') {
    const property = /required property "(.*)"\.$/.exec(unit.error)?.[1];
    if (property !== undefined) {
      return `${yamlPath([...segments, property])}: required field is missing.`;
    }
  }
  if (unit.keyword === 'additionalProperties') {
    const property = /^Property "(.*)" does not match additional/.exec(
      unit.error,
    )?.[1];
    if (property !== undefined) {
      return `${yamlPath([...segments, property])}: unknown field.`;
    }
  }
  const allowed = /^Instance does not match any of \[(.*)\]\.$/.exec(
    unit.error,
  )?.[1];
  const error =
    unit.keyword === 'enum' && allowed !== undefined
      ? `must be one of ${allowed.replaceAll(',', ', ')}.`
      : unit.error;
  return `${path}: ${withValue(error, segments, value)}`;
}

/**
 * Returns the actionable BP3 error when a `change-detection.collection` block is
 * present without `strategy: json-diff` (003 §12), or `undefined` otherwise.
 * Mirrors the schema's `if/then` rule with a clearer, author-facing message than
 * cfworker's opaque "Instance does not match json-diff". Source-agnostic (any
 * source exposing `change-detection`), so it lives on the shared validate path.
 */
export function changeDetectionCollectionError(
  watchConfig: Record<string, unknown>,
): string | undefined {
  const cd = watchConfig['change-detection'];
  if (cd === null || typeof cd !== 'object' || Array.isArray(cd)) {
    return undefined;
  }
  const cdObj = cd as Record<string, unknown>;
  if (cdObj['collection'] === undefined) return undefined;
  const strategy = cdObj['strategy'];
  if (strategy === 'json-diff') return undefined;
  return 'watch.change-detection.collection requires strategy: json-diff';
}

/**
 * Returns `true` iff `timeZone` is accepted by `Intl.DateTimeFormat` as an IANA
 * time zone name. Construction throws a `RangeError` for an invalid zone (e.g. a
 * typo like `"America/New_Yrok"`), which is the cheapest available check — Node
 * ships the full IANA database, so this does not depend on a hardcoded list.
 * Shared between authoring-time validation ({@link invalidTimezoneError}, the
 * `rollup` notify schema in `monitor-schema.ts`) and the runtime defensive check
 * in `service.ts` (`scheduleForMonitor`, `dispatchRollup`) so both use IDENTICAL
 * validity semantics (issue #297).
 */
export function isValidIanaTimeZone(timeZone: string): boolean {
  try {
    // Intl constructors are callable without `new` per ECMA-402; called only to
    // trigger the RangeError an invalid zone throws (mirrors monitor-schema.ts's
    // rollupNotifySchema.timezone refinement).
    Intl.DateTimeFormat(undefined, { timeZone });
    return true;
  } catch {
    return false;
  }
}

/**
 * Returns `true` iff `scopeSchema` declares a `timezone` property (i.e. the
 * source's own contract gives that key meaning). Most bundled `scopeSchema`s do
 * not set `additionalProperties: false` (AP4 leaves that to each source), so an
 * unrelated source's scope can carry an extra `timezone` key that JSON Schema
 * silently accepts — {@link invalidTimezoneError} must not reject THAT as an
 * invalid IANA name; it isn't the schedule source's `scope.timezone` at all.
 */
function scopeSchemaDeclaresTimezone(scopeSchema: JsonSchema): boolean {
  const properties = scopeSchema['properties'];
  return (
    properties !== null &&
    typeof properties === 'object' &&
    !Array.isArray(properties) &&
    'timezone' in properties
  );
}

/**
 * Returns an actionable error when `scope.timezone` is present but not a valid
 * IANA time zone name, or `undefined` otherwise (issue #297). Without this,
 * `Intl.DateTimeFormat` throws deep inside cron scheduling at runtime — well
 * after authoring — aborting the whole tick instead of naming the bad monitor.
 * Source-agnostic (mirrors {@link changeDetectionCollectionError}), but gated on
 * `scopeSchema` actually declaring a `timezone` property ({@link
 * scopeSchemaDeclaresTimezone}) — a source whose scope doesn't define one (e.g.
 * `file-fingerprint`) must never have an unrelated extra `timezone` key rejected
 * with a schedule-specific IANA error (PR #433 review).
 */
export function invalidTimezoneError(
  watchConfig: Record<string, unknown>,
  scopeSchema: JsonSchema,
): string | undefined {
  if (!scopeSchemaDeclaresTimezone(scopeSchema)) return undefined;
  return legacyScheduleTimezoneError(watchConfig);
}

function legacyScheduleTimezoneError(
  watchConfig: Record<string, unknown>,
): string | undefined {
  const timezone = watchConfig['timezone'];
  if (timezone === undefined) return undefined;
  // A wrong-typed `timezone` is already reported by the JSON Schema `type:
  // "string"` check in validateScope(); avoid a redundant/confusing second error.
  if (typeof timezone !== 'string') return undefined;
  if (isValidIanaTimeZone(timezone)) return undefined;
  return `watch.timezone: "${timezone}" is not a valid IANA time zone name (e.g. "America/New_York", "UTC").`;
}

/** Detect source ownership of the legacy interval spelling (001 §3.1). @internal */
export function sourceDeclaresInterval(schema: JsonSchema): boolean {
  const properties = schema['properties'];
  if (
    properties &&
    typeof properties === 'object' &&
    Object.hasOwn(properties, 'interval')
  )
    return true;
  const required = schema['required'];
  if (Array.isArray(required) && required.includes('interval')) return true;
  const patterns = schema['patternProperties'];
  if (
    patterns &&
    typeof patterns === 'object' &&
    Object.keys(patterns).some((pattern) => {
      try {
        return new RegExp(pattern).test('interval');
      } catch {
        return false;
      }
    })
  )
    return true;
  const branches = [
    'allOf',
    'anyOf',
    'oneOf',
    'if',
    'then',
    'else',
    'not',
  ].flatMap((key) => schema[key] ?? []);
  return branches.some(
    (branch: unknown) =>
      branch !== null &&
      typeof branch === 'object' &&
      sourceDeclaresInterval(branch as JsonSchema),
  );
}

/**
 * Validate a monitor's `watch` scope (the `watch` block minus `type`) against a
 * source's `scopeSchema`, returning the SAME diagnostics `agentmonitors validate`
 * produces (004 §2.2): the {@link validateScope} schema errors, plus the BP3
 * {@link changeDetectionCollectionError} friendly wrapper for the keyed-collection
 * case (replacing cfworker's opaque conditional-schema `then` noise). Both the
 * `validate` command and the ephemeral `watch declare` path (007 §4.2) call this,
 * so an invalid scope is rejected identically on either path (005 §14.4).
 *
 * @param scope - The monitor's source-specific `scope` object (no `type` key).
 * @param scopeSchema - The source's `scopeSchema` JSON Schema fragment.
 * @param sourceName - Source identity, used for legacy schedule metadata.
 */
export function validateWatchScope(
  scope: Record<string, unknown>,
  scopeSchema: JsonSchema,
  sourceName?: string,
): string[] {
  const ownsInterval = sourceDeclaresInterval(scopeSchema);
  const sourceScope = { ...scope };
  if (!ownsInterval) delete sourceScope['interval'];
  const errors = validateScope(sourceScope, scopeSchema);
  const interval = scope['interval'];
  if (
    !ownsInterval &&
    !(sourceName === 'schedule' && typeof scope['cron'] === 'string') &&
    interval !== undefined &&
    (typeof interval !== 'string' || !/^\d+[smhd]$/.test(interval))
  )
    errors.push(
      withValue(
        'watch.interval: must be a duration string (e.g., 5m).',
        ['watch', 'interval'],
        interval,
      ),
    );

  const collectionError = changeDetectionCollectionError(scope);
  const timezoneError =
    sourceName === 'schedule'
      ? legacyScheduleTimezoneError(scope)
      : invalidTimezoneError(scope, scopeSchema);
  if (sourceName === 'schedule') {
    const cron = scope['cron'];
    if (
      cron !== undefined &&
      (typeof cron !== 'string' || !isValidLegacyCron(cron))
    )
      errors.push(
        withValue(
          'watch.cron: must be a five-field cron expression with a matching value in each field.',
          ['watch', 'cron'],
          cron,
        ),
      );
    else if (cron !== undefined && !legacyCronHasDate(cron))
      errors.push(
        withValue(
          `watch.cron: ${NEVER_MATCHING_CRON}`,
          ['watch', 'cron'],
          cron,
        ),
      );
    if (
      scope['timezone'] !== undefined &&
      typeof scope['timezone'] !== 'string'
    )
      errors.push(
        typeMismatchMessage(
          ['watch', 'timezone'],
          ['string'],
          scope['timezone'],
        ),
      );
  }
  const supplementalErrors = [collectionError, timezoneError].filter(
    (message): message is string => message !== undefined,
  );
  return supplementalErrors.length > 0
    ? [
        ...supplementalErrors,
        // Match the validator's own wording, never an echoed authored value.
        ...errors.filter(
          (message) =>
            !message.includes('"then" schema') &&
            !(
              collectionError !== undefined &&
              message.includes('Instance does not match "json-diff"')
            ),
        ),
      ]
    : errors;
}
