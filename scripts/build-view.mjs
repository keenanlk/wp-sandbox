// Bundles view/sites.ts into one self-contained HTML file. MCP App views run in a
// sandboxed iframe that can't load scripts from this server, so everything is inlined.
import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const out = await build({
  entryPoints: ['view/sites.ts'],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  minify: true,
  write: false
});
const js = out.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
const html = (await readFile('view/sites.html', 'utf8')).replace('<script>/*VIEW_SCRIPT*/</script>', () => `<script type="module">${js}</script>`);
await mkdir('dist/view', { recursive: true });
await writeFile('dist/view/sites.html', html);
console.log(`dist/view/sites.html ${(html.length / 1024).toFixed(1)} KB`);
