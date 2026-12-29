import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join, parse, relative, sep } from 'node:path';

// Both arguments are absolute and the caller confines the path to its trusted root.
export function hasLink(path: string, root = parse(path).root): boolean {
  let current = root;
  for (const part of relative(root, path).split(sep)) {
    if (!part) continue;
    current = join(current, part);
    const stat = lstatSync(current);
    if (!stat.isSymbolicLink()) continue;
    if (process.platform === 'darwin' && stat.uid === 0 && dirname(current) === '/' &&
        (current === '/tmp' || current === '/var') && realpathSync.native(current) === '/private' + current) continue;
    return true;
  }
  return false;
}
