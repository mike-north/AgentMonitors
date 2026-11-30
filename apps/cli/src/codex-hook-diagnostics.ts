/** Keep diagnostic pipe failures from interrupting Codex hook invocations. */
const guardedStreams = new WeakSet<NodeJS.WritableStream>();

/** Retain an error listener for the process lifetime, including late EPIPE events. */
export function guardCodexStderr(): void {
  const stream = process.stderr;
  if (guardedStreams.has(stream)) return;
  stream.on('error', () => {
    /* Diagnostics are best effort. */
  });
  guardedStreams.add(stream);
}

/** Write diagnostic text without allowing synchronous pipe errors to escape. */
export function writeCodexDiagnostic(text: string): void {
  try {
    process.stderr.write(text);
  } catch {
    /* Diagnostics are best effort. */
  }
}
