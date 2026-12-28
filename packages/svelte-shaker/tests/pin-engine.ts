import { vi } from 'vitest';
import { TESTS_WASM } from './wasm';

// `loadEngine` takes whichever build it finds.  A test run has to know which one it tested,
// so a missing build is an error here.  A setup file reaches the plugin's own import too.
vi.mock('../src/node-engine', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/node-engine')>();
  const engine = TESTS_WASM ? original.loadWasmEngine() : original.loadNativeEngine();
  if (engine === null) {
    throw new Error(
      'no native engine: build it with `pnpm build:native`, or set SHAKER_TEST_ENGINE=wasm',
    );
  }
  return { ...original, loadEngine: () => engine };
});
