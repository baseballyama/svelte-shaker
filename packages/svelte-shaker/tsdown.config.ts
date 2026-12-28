import { defineConfig } from 'tsdown';

const WASM_BUILD =
  'engine-scan-native/target/wasm32-unknown-unknown/release/svelte_shaker_engine_scan_native.wasm';

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    browser: 'src/browser.ts',
    vite: 'src/vite.ts',
    lint: 'src/lint.ts',
    cli: 'src/cli.ts',
  },
  clean: true,
  // Built by `pnpm build:wasm`.
  copy: { from: WASM_BUILD, to: 'dist', rename: 'engine.wasm' },
  deps: {
    neverBundle: true,
  },
  dts: true,
  fixedExtension: false,
  format: 'esm',
  minify: true,
  platform: 'node',
  target: 'esnext',
  treeshake: true,
  tsconfig: 'tsconfig.build.json',
});
