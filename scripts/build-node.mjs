// Builds the headless node binary with the JS bundle obfuscated before compiling.
// Usage: node scripts/build-node.mjs [darwin-arm64|darwin-x64]   (legacy dist/opencloudsim-node-<target>)
//        node scripts/build-node.mjs --all                        (dist/opencloudsim-darwin-arm64 and -x64)
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';

const rawArgs = process.argv.slice(2);
const all = rawArgs.includes('--all') || rawArgs.includes('all');
const targetArg = rawArgs.find((arg) => !arg.startsWith('--') && arg !== 'all');
const targets = all ? ['darwin-arm64', 'darwin-x64'] : [targetArg ?? 'darwin-arm64'];

mkdirSync('dist', { recursive: true });
const bundle = 'dist/node-bundle.js';
const obf = 'dist/node-bundle.obf.js';

execFileSync('bun', ['build', 'node/main.ts', '--target=bun', '--outfile', bundle], { stdio: 'inherit' });
execFileSync(
  'bunx',
  [
    'javascript-obfuscator',
    bundle,
    '--output',
    obf,
    '--compact',
    'true',
    '--control-flow-flattening',
    'true',
    '--control-flow-flattening-threshold',
    '0.75',
    '--string-array',
    'true',
    '--string-array-encoding',
    'base64',
    '--string-array-threshold',
    '0.75',
    '--identifier-names-generator',
    'hexadecimal',
    '--self-defending',
    'false',
    '--disable-console-output',
    'false',
  ],
  { stdio: 'inherit', shell: process.platform === 'win32' },
);
for (const target of targets) {
  const outfile = all ? `dist/opencloudsim-${target}` : `dist/opencloudsim-node-${target}`;
  execFileSync('bun', ['build', '--compile', '--target=bun-' + target, obf, '--outfile', outfile], {
    stdio: 'inherit',
  });
}
