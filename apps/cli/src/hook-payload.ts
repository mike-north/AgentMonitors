/**
 * The hook payload AgentMon reads from STDIN. Hosts deliver
 * hook input as a JSON object on stdin. Only the fields
 * the CLI consumes are typed; everything else is ignored.
 *
 * The same payload drives `hook deliver`, `session start`, and `session end` —
 * all three are hook-invoked and read the host session id from `session_id`.
 *
 * @see https://code.claude.com/docs/en/hooks.md (Hook Input)
 */
export interface HookPayload {
  /** Host session id; matched against tracked AgentMon sessions' hostSessionId. */
  session_id?: string;
  /** The firing event, e.g. `UserPromptSubmit` / `PostToolUse` / `SessionStart`. */
  hook_event_name?: string;
  /** Workspace path for this invocation. */
  cwd?: string;
  /**
   * Claude-only absolute transcript path. The channel uses the path to find
   * host confirmation (006 §4.5.2).
   */
  transcript_path?: string;
}

/**
 * Read stdin and parse a host hook payload (JSON). The read
 * is **non-blocking against a missing stdin**: if stdin is a TTY (interactive /
 * no piped payload) we resolve `{}` immediately without consuming the stream, so
 * the command never hangs waiting for input that will not arrive. Any empty or
 * unparseable payload also resolves to `{}`. A supplied deadline bounds an
 * incomplete stream; a partial payload is never accepted.
 */
export async function readHookPayload(
  timeoutMs?: number,
  host?: 'claude' | 'codex',
): Promise<HookPayload> {
  const stdin = process.stdin;
  // No piped input (interactive TTY) → don't wait on the stream at all.
  if (stdin.isTTY) return {};

  const raw = await new Promise<string>((resolve) => {
    let data = '';
    let settled = false;
    const timer =
      timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            finish(false);
          }, timeoutMs);
    const finish = (complete: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      stdin.removeListener('data', onData);
      stdin.removeListener('end', onEnd);
      stdin.removeListener('error', onFailure);
      stdin.removeListener('close', onFailure);
      if (!complete) stdin.pause();
      resolve(complete ? data : '');
    };
    const onData = (chunk: string): void => {
      data += chunk;
    };
    const onEnd = (): void => {
      finish(true);
    };
    const onFailure = (): void => {
      finish(false);
    };
    stdin.setEncoding('utf8');
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    // If the stream errors or is otherwise unreadable, fall back to empty
    // rather than hanging or throwing.
    stdin.on('error', onFailure);
    stdin.on('close', onFailure);
  });

  return parseHookPayload(raw, host);
}

/**
 * Extract the shared hook fields. Only a caller reading Claude channel
 * evidence opts into the additional transcript path.
 */
export function parseHookPayload(
  raw: string,
  host?: 'claude' | 'codex',
): HookPayload {
  const trimmed = raw.trim();
  if (trimmed === '') return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed !== 'object' || parsed === null) return {};
    // stdin is a process trust boundary: pick ONLY the expected string fields and
    // ignore everything else. A non-string `session_id` (e.g. `123`) must NOT
    // pass through — it would be truthy yet collapse hook-state paths and risk
    // session collisions. Coercing a non-string field to absent makes the caller
    // treat it as an invalid host session and quietly exit.
    const record = parsed as Record<string, unknown>;
    const pickString = (key: string): string | undefined => {
      const value = record[key];
      return typeof value === 'string' ? value : undefined;
    };
    const payload: HookPayload = {};
    const sessionId = pickString('session_id');
    if (sessionId !== undefined) payload.session_id = sessionId;
    const eventName = pickString('hook_event_name');
    if (eventName !== undefined) payload.hook_event_name = eventName;
    const cwd = pickString('cwd');
    if (cwd !== undefined) payload.cwd = cwd;
    if (host === 'claude') {
      const transcriptPath = pickString('transcript_path');
      if (transcriptPath !== undefined)
        payload.transcript_path = transcriptPath;
    }
    return payload;
  } catch {
    return {};
  }
}
