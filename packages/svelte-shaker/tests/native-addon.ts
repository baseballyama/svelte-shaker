import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createWasmEngine } from '../src/wasm-engine';

const require = createRequire(import.meta.url);

/** `SHAKER_TEST_ENGINE=wasm` runs the tests of the Rust engine on its WebAssembly build. */
export const TESTS_WASM = process.env['SHAKER_TEST_ENGINE'] === 'wasm';

const WASM_BUILD =
  '../engine-scan-native/target/wasm32-unknown-unknown/release/svelte_shaker_engine_scan_native.wasm';

/**
 * Load the native (napi) addon through its OWN loader (`engine-scan-native/index.cjs` —
 * the same resolution the plugin uses: a published/prebuilt `.node`, else the local
 * `cargo build` output), or `null` when no binary can be loaded.
 *
 * Native tests key `skipIf` on this so a skip means "genuinely not loadable on this
 * machine" — not a guessed `target/debug/*.dylib` path, which could skip a release-only
 * build into a silent, assertion-free green (CI builds the addon and must actually run
 * the byte-identity assertions).
 *
 * The WebAssembly build has to be asked for, so a missing one is an error.
 */
export function loadNativeAddon<T = unknown>(): T | null {
  if (TESTS_WASM) {
    const module = new WebAssembly.Module(readFileSync(new URL(WASM_BUILD, import.meta.url)));
    return createWasmEngine(module) as T;
  }
  try {
    return require(fileURLToPath(new URL('../engine-scan-native/index.cjs', import.meta.url))) as T;
  } catch {
    return null;
  }
}
