/**
 * Advisory check for the common `command-poll` mistake of writing shell syntax
 * into an argv array that is run without a shell (003 §11.1).
 */

const SHELL_OPERATOR = /\|\||&&|\||;|>/u;

/** The warning for `watch.command`, or `undefined` when nothing looks shell-like. */
export function commandPollArgvWarning(command: unknown): string | undefined {
  if (
    !Array.isArray(command) ||
    !command.every((part): part is string => typeof part === 'string')
  ) {
    return undefined;
  }
  // Later arguments may legitimately hold spaces or operators (an `sh -c`
  // script, a jq filter), so only the program name and bare operators count.
  const [program = ''] = command;
  const suspect =
    /\s/u.test(program) || SHELL_OPERATOR.test(program)
      ? program
      : command.find((part) => /^(?:\|\||&&|\||;|>>?)$/u.test(part));
  if (suspect === undefined) return undefined;
  return `watch.command element ${JSON.stringify(suspect)} looks like shell syntax, but the command runs without a shell. Use one element per argument, or run a shell explicitly: ${JSON.stringify(['sh', '-c', command.join(' ')])}.`;
}
