/**
 * Strict parsing for CLI flags whose value is a bounded whole number.
 *
 * Option values start as the raw strings the user typed. Lenient conversions
 * (`parseInt(value) || fallback`, `Number(value)`)
 * silently reinterpret typos: `1junk` becomes `1`, `-1` becomes a near-zero
 * timer, `2.5` truncates, and an explicit `0` falls back to the default. This
 * module is the single place that decides whether such a string is an
 * acceptable integer, so every flag that adopts it rejects the same inputs
 * with the same one-line diagnostic shape.
 *
 * Scope: parsing and range checking only. Deciding what to do with a rejected
 * value (report it, exit nonzero) stays with the command.
 */

/**
 * Largest delay Node's timers honor. A larger `setTimeout` delay is clamped to
 * 1 ms with a `TimeoutOverflowWarning`, so a millisecond flag that feeds a
 * timer must never exceed it.
 *
 * @see https://nodejs.org/api/timers.html#settimeoutcallback-delay-args
 * @internal
 */
export const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Inclusive bounds an integer option's value must fall within. @internal */
export interface IntegerOptionRange {
  /** Smallest accepted value, inclusive. */
  readonly min: number;
  /** Largest accepted value, inclusive. */
  readonly max: number;
}

/** Outcome of parsing one integer option value. @internal */
export type IntegerOptionParseResult =
  | { readonly ok: true; readonly value: number }
  | {
      readonly ok: false;
      /** Single-line diagnostic naming the flag, the accepted range, and the input. */
      readonly message: string;
    };

/**
 * Accepts only plain ASCII decimal digits: no sign, whitespace, decimal point,
 * exponent, or radix prefix. Anything else is not a whole number as typed.
 */
const DECIMAL_DIGITS = /^[0-9]+$/;

/**
 * Parse `raw` as a whole number within `range` for the option named `flag`.
 *
 * The rejection message always fits on one line: the raw input is echoed
 * through `JSON.stringify`, so control characters in it are escaped rather
 * than breaking the diagnostic.
 * @internal
 */
export function parseIntegerOption(
  flag: string,
  raw: string,
  range: IntegerOptionRange,
): IntegerOptionParseResult {
  const value = DECIMAL_DIGITS.test(raw) ? Number(raw) : Number.NaN;
  if (Number.isSafeInteger(value) && value >= range.min && value <= range.max) {
    return { ok: true, value };
  }
  return {
    ok: false,
    message: `${flag} must be a whole number from ${String(range.min)} to ${String(range.max)} (got ${JSON.stringify(raw)}).`,
  };
}

/** Spelling and command-line position of an explicit value. @internal */
export interface IntegerOptionOccurrence {
  raw: string;
  order: number;
}

/** A declared default or the nonempty list of explicit values that replace it. @internal */
export type IntegerOptionInput =
  | string
  | [IntegerOptionOccurrence, ...IntegerOptionOccurrence[]];

// Commander calls each option's parser during argument traversal. A shared
// counter preserves order across options without keeping any invocation's
// arguments outside its own option values.
let nextOccurrence = 0;

/** Keep every explicit value so a later one cannot hide a malformed one. @internal */
export function collectIntegerOption(
  raw: string,
  previous: IntegerOptionInput | undefined,
): IntegerOptionInput {
  const occurrence = { raw, order: nextOccurrence++ };
  if (typeof previous === 'string' || previous === undefined) {
    return [occurrence];
  }
  previous.push(occurrence);
  return previous;
}

/** Connect an action's collected values to the flag's diagnostic and bounds. @internal */
export interface IntegerOptionDefinition extends IntegerOptionRange {
  flag: string;
  raw: IntegerOptionInput;
}

/**
 * Admit a command's bounded options before runtime work. Defaults fill omitted
 * options, the first malformed explicit value determines the diagnostic, and
 * the last explicit value wins when all are valid.
 * @internal
 */
export function parseIntegerOptions<Key extends string>(
  definitions: Record<Key, IntegerOptionDefinition>,
): { ok: true; values: Record<Key, number> } | { ok: false; message: string } {
  const occurrences = Object.entries<IntegerOptionDefinition>(definitions)
    .flatMap(([key, definition]) =>
      (typeof definition.raw === 'string'
        ? [{ raw: definition.raw, order: -1 }]
        : definition.raw
      ).map((occurrence) => ({ key, definition, ...occurrence })),
    )
    .sort((a, b) => a.order - b.order);

  const values: Record<string, number> = {};
  for (const { key, definition, raw } of occurrences) {
    const parsed = parseIntegerOption(definition.flag, raw, definition);
    if (!parsed.ok) return parsed;
    values[key] = parsed.value;
  }
  // A successful pass assigns every key because each input contains a default
  // or at least one explicit value.
  return { ok: true, values: values as Record<Key, number> };
}
