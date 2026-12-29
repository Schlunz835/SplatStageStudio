import { execSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv[2] ?? 'studio';

// Ensure shared workspace packages are built before launching server/apps
for (const pkg of ['core', 'renderer', 'player']) {
  if (!existsSync(resolve(rootDir, `packages/${pkg}/dist/index.js`))) {
    console.log(`[dev] Baue @splatstage/${pkg}…`);
    execSync(`npm run build -w @splatstage/${pkg}`, { cwd: rootDir, stdio: 'inherit' });
  }
}

const targets = [
  { name: 'server', cmd: 'npm', args: ['run', 'dev', '-w', '@splatstage/server'] },
];

if (mode === 'studio' || mode === 'all') {
  targets.push({ name: 'studio', cmd: 'npm', args: ['run', 'dev', '-w', '@splatstage/studio'] });
}
if (mode === 'player' || mode === 'all') {
  targets.push({ name: 'player-demo', cmd: 'npm', args: ['run', 'dev', '-w', '@splatstage/player-demo'] });
}

const children = [];
let shuttingDown = false;

for (const t of targets) {
  const child = spawn(t.cmd, t.args, {
    cwd: rootDir,
    stdio: 'inherit',
    env: process.env,
  });
  child.on('exit', (code) => {
    if (!shuttingDown && code && code !== 0) {
      console.error(`[dev] ${t.name} exited with code ${code}`);
      shutdown(code);
    }
  });
  children.push(child);
}

function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const c of children) {
    if (!c.killed) c.kill('SIGTERM');
  }
  setTimeout(() => process.exit(exitCode), 250);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
