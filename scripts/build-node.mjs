// Builds the headless node binary with the JS bundle obfuscated before compiling.
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';

const target = process.argv[2] ?? 'darwin-arm64';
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
execFileSync('bun', ['build', '--compile', '--target=bun-' + target, obf, '--outfile', `dist/opencloudsim-node-${target}`], {
  stdio: 'inherit',
});
