import { readdir, cp, mkdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
for (const file of [...(await readdir('src')).filter(name => name.endsWith('.mjs')).map(name => 'src/' + name), 'public/app.js']) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(1);
}
await mkdir('dist', { recursive: true });
await Promise.all(['src', 'public'].map(name => cp(name, 'dist/' + name, { recursive: true })));
const { build } = await import('esbuild');
await build({
  entryPoints: {
    monaco: 'frontend/monaco.mjs',
    'editor.worker': 'node_modules/monaco-editor/esm/vs/editor/editor.worker.js',
    'json.worker': 'node_modules/monaco-editor/esm/vs/language/json/json.worker.js'
  },
  bundle: true, format: 'esm', target: 'es2022', minify: true,
  outdir: 'dist/public/assets',
  loader: { '.ttf': 'dataurl', '.svg': 'dataurl' },
  logLevel: 'warning'
});
const { createReadStream, createWriteStream } = await import('node:fs');
const { pipeline } = await import('node:stream/promises');
const { createGzip } = await import('node:zlib');
const assets = 'dist/public/assets/';
await Promise.all((await readdir(assets)).filter(name => /\.(js|css)$/.test(name)).map(name =>
  pipeline(createReadStream(assets + name), createGzip(), createWriteStream(assets + name + '.gz'))));
