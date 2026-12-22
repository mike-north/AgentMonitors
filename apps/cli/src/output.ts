/**
 * Report an error to stdout (JSON) or stderr (text) and set exit code 1.
 * `warnings` go into the JSON payload; text callers print them beforehand.
 */
export function reportError(
  message: string,
  json: boolean,
  warnings: string[] = [],
): void {
  if (json) {
    console.log(
      JSON.stringify({
        error: message,
        ...(warnings.length > 0 ? { warnings } : {}),
      }),
    );
  } else {
    console.error(`Error: ${message}`);
  }
  process.exitCode = 1;
}
