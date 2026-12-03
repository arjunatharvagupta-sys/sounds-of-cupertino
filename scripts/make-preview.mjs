/**
 * Bundles dist/index.html into a single self-contained preview.html
 * (inlines the JS chunk) so the app's static file preview can serve it
 * without a dev server. Run after `npm run build`.
 */
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const dist = new URL('../dist/', import.meta.url).pathname;
const html = await readFile(join(dist, 'index.html'), 'utf8');

const assets = (await readdir(join(dist, '_astro'))).filter((f) => f.endsWith('.js'));
const cssFiles = (await readdir(join(dist, '_astro'))).filter((f) => f.endsWith('.css'));

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

let out = html;

// Inline stylesheets (a bare dist/preview.html can't fetch /_astro/ paths).
for (const file of cssFiles) {
  const css = await readFile(join(dist, '_astro', file), 'utf8');
  const tag = new RegExp(`<link rel="stylesheet" href="[^"]*${esc(file)}"\s*/?>`);
  if (tag.test(out)) {
    out = out.replace(tag, () => `<style>${css}</style>`);
    console.log(`inlined ${file}`);
  }
}

// Inline module scripts.
for (const file of assets) {
  const js = await readFile(join(dist, '_astro', file), 'utf8');
  const tag = new RegExp(
    `<script type="module" src="[^"]*${esc(file)}"></script>`,
  );
  if (tag.test(out)) {
    out = out.replace(
      tag,
      () => `<script type="module">${js.replace(/<\/script>/gi, '<\\/script>')}</script>`,
    );
    console.log(`inlined ${file}`);
  }
}

await writeFile(join(dist, 'preview.html'), out);
console.log('wrote dist/preview.html');
