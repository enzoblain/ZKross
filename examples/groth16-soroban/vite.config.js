import { defineConfig } from 'vite';

// The page lives in web/. The proving files made by `npm run setup` in build/
// are served as static files, so the browser uses the same multiplier.wasm and
// zkey as the Node scripts.
export default defineConfig({
  root: 'web',
  publicDir: '../build',
  build: { outDir: '../dist', emptyOutDir: true },
});
