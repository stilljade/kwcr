import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const files = readdirSync('tests').filter(file => file.endsWith('.test.ts')).sort();
const args = ['--import', 'tsx', '--test', ...files.map(file => join('tests', file))];
const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
