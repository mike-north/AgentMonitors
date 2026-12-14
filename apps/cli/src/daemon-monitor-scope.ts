import { readFileSync } from 'node:fs';
import path from 'node:path';

interface Mount {
  directory: string;
  device: string;
}

function includesPath(directory: string, candidate: string): boolean {
  return (
    candidate === directory ||
    candidate.startsWith(
      directory.endsWith(path.sep) ? directory : directory + path.sep,
    )
  );
}

/** Groups shared lookup directories and known mount routes without probing them. @internal */
export class MonitorLookupScope {
  private mounts: Mount[] = [];
  private refreshAt = 0;

  constructor(
    private readonly readMountTable = () =>
      readFileSync('/proc/self/mountinfo', 'utf8'),
  ) {}

  forPath(kind: 'scan' | 'parse' | 'stat', input: string): Set<string> {
    const absolute = path.resolve(input);
    const directory = kind === 'scan' ? absolute : path.dirname(absolute);
    const scopes = new Set([`directory:${directory}`]);
    if (kind === 'stat') scopes.add(`directory:${absolute}`);
    if (process.platform === 'linux') {
      if (performance.now() >= this.refreshAt) this.refreshMounts();
      const containing = this.mounts.find((mount) =>
        includesPath(mount.directory, absolute),
      );
      if (containing) scopes.add(`mount:${containing.device}`);
      if (kind === 'scan') {
        for (const mount of this.mounts) {
          if (includesPath(directory, mount.directory))
            scopes.add(`mount:${mount.device}`);
        }
      }
    } else if (process.platform === 'darwin') {
      // Standard volume and automount routes can be identified by spelling.
      const volume = /^\/(?:Volumes|net)\/[^/]+/.exec(absolute)?.[0];
      if (volume) scopes.add(`mount:${volume}`);
    } else if (process.platform === 'win32') {
      const root = path.parse(absolute).root.toLowerCase();
      if (root.startsWith('\\\\')) scopes.add(`mount:${root}`);
    }
    return scopes;
  }

  private refreshMounts(): void {
    this.refreshAt = performance.now() + 5_000;
    try {
      // The kernel table supplies mount routes even when the mount cannot answer stat.
      const table = this.readMountTable();
      this.mounts = table
        .split('\n')
        .reverse()
        .flatMap((line) => {
          const [route, backing] = line.split(' - ');
          const type = backing?.split(' ')[0];
          if (!route || !type || ['tmpfs', 'ramfs', 'devtmpfs'].includes(type))
            return [];
          const fields = route.split(' ');
          const device = fields[2];
          const directory = fields[4]?.replace(
            /\\([0-7]{3})/g,
            (_, octal: string) =>
              String.fromCharCode(Number.parseInt(octal, 8)),
          );
          return device && directory && directory !== '/'
            ? [{ directory, device }]
            : [];
        })
        .sort((a, b) => b.directory.length - a.directory.length);
    } catch {
      // The existing directory keys are sufficient when the table is unavailable.
    }
  }
}
