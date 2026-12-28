import { createShake, type Shake } from './shake.js';
import { createWasmEngine } from './wasm-engine.js';
import type { EngineBinding } from './engine.js';

let loading: Promise<EngineBinding> | undefined;

/** A bundler finds the file by this expression and ships it as an asset. */
async function fetchEngine(): Promise<EngineBinding> {
  const response = await fetch(new URL('./engine.wasm', import.meta.url));
  if (!response.ok) throw new Error(`svelte-shaker: ${response.url} returned ${response.status}`);
  return createWasmEngine(await WebAssembly.compile(await response.arrayBuffer()));
}

/** `shake` of `./index.ts`, for the browser. */
export const shake: Shake = createShake(() => {
  loading ??= fetchEngine().catch((error: unknown) => {
    // A failed download must not be the answer to every later call.
    loading = undefined;
    throw error;
  });
  return loading;
});
