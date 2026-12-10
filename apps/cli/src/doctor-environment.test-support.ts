/** Keep subprocess diagnostics independent of installed command shims. */
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';

/** Each test process owns a freshly created empty command search directory. */
const emptyPath = mkdtempSync(path.join(os.tmpdir(), 'doctor-path-'));

/** Doctor subprocesses search only their isolated temporary namespace. @internal */
export function doctorTestEnv(
  env: NodeJS.ProcessEnv,
  args: readonly string[],
): NodeJS.ProcessEnv {
  return args[0] === 'doctor' ? { ...env, PATH: emptyPath } : env;
}
