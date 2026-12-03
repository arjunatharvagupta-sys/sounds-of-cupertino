import { defineConfig } from 'astro/config';

// Static-only output: every route is prerendered at build time.
export default defineConfig({
  output: 'static',
  devToolbar: { enabled: false },
});
