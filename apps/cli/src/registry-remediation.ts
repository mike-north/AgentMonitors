/** Choose safe recovery advice for an uninspectable transport registry. */
import { lstatSync, type Stats } from 'node:fs';
import { shellSingleQuote } from './suggested-commands.js';

/** @internal Never suggest chmod when it could follow a link or cannot fix access. */
export function registryFailureAdvice(
  registryPath: string,
  inspect: (path: string) => Stats = lstatSync,
): { mode?: string; remediation: string } {
  try {
    const info = inspect(registryPath);
    const mode = (info.mode & 0o7777).toString(8).padStart(4, '0');
    if (info.isSymbolicLink())
      return {
        mode,
        remediation: `The registry path ${JSON.stringify(registryPath)} is a symlink. Inspect and replace the link with a private directory.`,
      };
    if (!info.isDirectory())
      return {
        mode,
        remediation: `The registry path ${JSON.stringify(registryPath)} is not a directory. Inspect it and restore a private directory.`,
      };
    const owned =
      process.platform === 'win32' ||
      !process.getuid ||
      info.uid === process.getuid();
    if (owned && (info.mode & 0o077) !== 0)
      return {
        mode,
        remediation: `The next hook or channel write tightens the owned registry to 0700, or run chmod 700 ${shellSingleQuote(registryPath)}.`,
      };
    return {
      mode,
      remediation: `Check access and ownership of the registry directory ${JSON.stringify(registryPath)}.`,
    };
  } catch {
    return {
      remediation: `Check access to the registry path ${JSON.stringify(registryPath)} and its parent directory.`,
    };
  }
}
