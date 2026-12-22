/**
 * Author-facing wording for monitor validation messages (004 §2.2): fields are
 * named by their YAML path, short offending values are echoed, and type
 * mismatches carry a one-line fix.
 */

/** Longest rendered value echoed back to the author. */
const MAX_ECHO_LENGTH = 60;
const SENSITIVE_FIELD =
  /auth|token|secret|passw|cookie|header|credential|api[-_]?key/i;
const SENSITIVE_VALUE = /bearer |token|secret|passw|api[-_]?key|:\/\/[^/\s]*@/i;

/** Render a path as an author would read it in YAML: `watch.command[0]`. @internal */
export function yamlPath(segments: readonly PropertyKey[]): string {
  let path = '';
  for (const segment of segments) {
    if (typeof segment === 'number') path += `[${String(segment)}]`;
    else path += path === '' ? String(segment) : `.${String(segment)}`;
  }
  return path;
}

/** The value authored at `segments`, or `undefined` when nothing is there. @internal */
export function valueAt(
  root: unknown,
  segments: readonly PropertyKey[],
): unknown {
  let value = root;
  for (const segment of segments) {
    if (value === null || typeof value !== 'object') return undefined;
    if (!Object.hasOwn(value, segment)) return undefined;
    value = (value as Record<PropertyKey, unknown>)[segment];
  }
  return value;
}

function isScalar(value: unknown): boolean {
  return (
    value === null || ['string', 'number', 'boolean'].includes(typeof value)
  );
}

/**
 * The offending value as JSON, only when it is short, is a scalar or a list of
 * scalars, and does not look like a credential. Diagnostics are persisted, so a
 * secret must not be copied into them.
 * @internal
 */
export function echoValue(
  value: unknown,
  path: readonly PropertyKey[],
): string | undefined {
  if (!(isScalar(value) || (Array.isArray(value) && value.every(isScalar)))) {
    return undefined;
  }
  if (path.some((segment) => SENSITIVE_FIELD.test(String(segment)))) {
    return undefined;
  }
  const text = JSON.stringify(value);
  return text.length > MAX_ECHO_LENGTH || SENSITIVE_VALUE.test(text)
    ? undefined
    : text;
}

function typeName(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (value instanceof Date) return 'date';
  return typeof value;
}

function typeFix(
  path: readonly PropertyKey[],
  expected: readonly string[],
  value: unknown,
): string {
  if (expected.includes('array')) {
    return path.at(-1) === 'command'
      ? ' Use an argv array, e.g. ["git", "status"], or ["sh", "-c", "…"] for a pipeline.'
      : ' Use a list, e.g. ["…"].';
  }
  if (expected.includes('object')) {
    return ' Write it as nested "key: value" lines.';
  }
  if (expected.includes('string') && isScalar(value) && value !== null) {
    return ' Quote the value to make it a string.';
  }
  if (typeof value === 'string') {
    if (expected.includes('boolean')) return ' Write true or false unquoted.';
    if (expected.includes('number') || expected.includes('integer')) {
      return ' Write a number without quotes.';
    }
  }
  return '';
}

/** `<path>: expected <type>, got <type> <value>. <fix>` @internal */
export function typeMismatchMessage(
  path: readonly PropertyKey[],
  expected: readonly string[],
  value: unknown,
): string {
  const echoed = value === null ? undefined : echoValue(value, path);
  return `${yamlPath(path)}: expected ${expected.join(' or ')}, got ${typeName(value)}${echoed === undefined ? '' : ` ${echoed}`}.${typeFix(path, expected, value)}`;
}

/** Append `(got …)` to a message when the value is safe and short. @internal */
export function withValue(
  message: string,
  path: readonly PropertyKey[],
  value: unknown,
): string {
  const echoed = value === undefined ? undefined : echoValue(value, path);
  return echoed === undefined
    ? message
    : `${message.replace(/\.$/, '')} (got ${echoed})`;
}
