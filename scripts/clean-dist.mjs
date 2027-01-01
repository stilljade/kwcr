import { lstatSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

function clean(path) {
  if (!lstatSync(path).isDirectory()) return unlinkSync(path);
  for (const name of readdirSync(path)) clean(join(path, name));
}

if (lstatSync('dist', { throwIfNoEntry: false })) clean('dist');
