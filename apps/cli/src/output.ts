/**
 * Report an error to stdout (JSON) or stderr (text) and set exit code 1. Any
 * `warnings` go with it: `Warning:` lines before the error, or a JSON field.
 */
export function reportError(
  message: string,
  json: boolean,
  warnings?: { id: string; warning: string }[],
): void {
  if (json) {
    console.log(JSON.stringify({ error: message, warnings }));
  } else {
    for (const { warning } of warnings ?? []) {
      console.error(`Warning: ${warning}`);
    }
    console.error(`Error: ${message}`);
  }
  process.exitCode = 1;
}
