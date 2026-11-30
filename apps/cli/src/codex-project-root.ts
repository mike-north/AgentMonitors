/** Resolve Codex project roots and verified linked-worktree hook sources. */
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';

/** Find the nearest usable marker; an incomplete Git directory is not a root. @internal */
export function nearestCodexRoot(
  workspace: string,
  markers: readonly string[],
): string | undefined {
  let current = path.resolve(workspace);
  for (;;) {
    for (const marker of markers) {
      if (!marker || path.isAbsolute(marker) || marker.includes('..')) continue;
      try {
        const file = path.join(current, marker);
        const stat = lstatSync(file);
        if (marker === '.git' && stat.isDirectory())
          lstatSync(path.join(file, 'HEAD'));
        return current;
      } catch {
        /* Missing or incomplete markers do not establish a root. */
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** Confirm reciprocal Git metadata before identifying the main checkout. @internal */
export function linkedCodexRoot(
  root: string,
  home: string,
): string | undefined {
  try {
    let homePath = path.resolve(home);
    try {
      homePath = realpathSync(home);
    } catch {
      /* A missing home has no canonical identity. */
    }
    const readMetadata = (file: string): string => {
      const resolved = realpathSync(file);
      const relative = path.relative(homePath, resolved);
      if (
        relative === '' ||
        (!relative.startsWith(`..${path.sep}`) &&
          relative !== '..' &&
          !path.isAbsolute(relative))
      )
        throw new Error('Metadata inside Codex home');
      return readFileSync(resolved, 'utf8').trim();
    };
    const pointer = readMetadata(path.join(root, '.git'));
    if (!pointer.startsWith('gitdir:')) return undefined;
    const gitdir = path.resolve(root, pointer.slice(7).trim());
    const canonicalGitdir = realpathSync(gitdir);
    if (path.basename(path.dirname(canonicalGitdir)) !== 'worktrees')
      return undefined;
    const backlink = path.resolve(
      canonicalGitdir,
      readMetadata(path.join(canonicalGitdir, 'gitdir')),
    );
    if (path.basename(backlink) !== '.git') return undefined;
    if (realpathSync(path.dirname(backlink)) !== realpathSync(root))
      return undefined;
    const common = realpathSync(
      path.resolve(gitdir, readMetadata(path.join(gitdir, 'commondir'))),
    );
    const originalCommon = path.dirname(path.dirname(gitdir));
    if (realpathSync(originalCommon) !== common) return undefined;
    const main = path.dirname(originalCommon);
    const mainGit = path.join(main, '.git');
    const mainStat = lstatSync(mainGit);
    let mainGitdir = mainGit;
    if (mainStat.isFile()) {
      const mainPointer = readMetadata(mainGit);
      if (!mainPointer.startsWith('gitdir:')) return undefined;
      mainGitdir = path.resolve(main, mainPointer.slice(7).trim());
    } else if (!mainStat.isDirectory()) return undefined;
    if (realpathSync(mainGitdir) !== common) return undefined;
    return main;
  } catch {
    return undefined;
  }
}
