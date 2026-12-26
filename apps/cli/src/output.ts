const SESSION_NOT_FOUND_HINT =
  'Session ids here are AgentMon ids: run `agentmonitors session list` (with `--format json`, `hostSessionId` shows which host session each `id` belongs to).';

/** Whether a core or daemon error says that no session has the given id. */
export function isSessionNotFound(message: string): boolean {
  return message.startsWith('Session not found: ');
}

/**
 * Report an error to stdout (JSON) or stderr (text) and set exit code 1. Any
 * `warnings` go with it: `Warning:` lines before the error, or a JSON field.
 * A `Session not found` error carries a hint (005 §11.1): a second stderr
 * line, or a `hint` field beside the unchanged `error` in JSON.
 */
export function reportError(
  message: string,
  json: boolean,
  warnings?: readonly (string | { id: string; warning: string })[],
  hint = isSessionNotFound(message) ? SESSION_NOT_FOUND_HINT : undefined,
): void {
  if (json) {
    console.log(JSON.stringify({ error: message, warnings, hint }));
  } else {
    for (const item of warnings ?? []) {
      console.error(
        `Warning: ${typeof item === 'string' ? item : item.warning}`,
      );
    }
    console.error(`Error: ${message}`);
    if (hint) console.error(`Hint: ${hint}`);
  }
  process.exitCode = 1;
}
