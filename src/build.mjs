import { readdir, cp, mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
for (const file of [...(await readdir('src')).filter(name => name.endsWith('.mjs')).map(name => 'src/' + name), 'public/app.js']) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(1);
}
await mkdir('dist', { recursive: true });
await Promise.all(['src', 'public'].map(name => cp(name, 'dist/' + name, { recursive: true })));
