import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { EngineBinding, EngineSession } from './engine.js';
import { createWasmEngine } from './wasm-engine.js';

// NODE-ONLY: finds the engine on disk.  The browser entry fetches it instead.

const require = createRequire(import.meta.url);

type NativeEngine = EngineBinding & { engineApiVersion: () => number };

/**
 * The generation of the native addon this package can drive (`engine_api_version` in
 * `engine-scan-native/src/napi_api.rs`).  The addon is published on its own, so an install
 * may hold one of another generation, whose output could differ; the WebAssembly build runs
 * instead then.
 *
 * `tests/native-version-lockstep.test.ts` holds this number, the addon's minor version and
 * the range in `optionalDependencies` together.
 */
export const EXPECTED_ENGINE_API_VERSION = 6;

/** The build in this repository, which must win over an installed one, and the published
 * package. */
const NATIVE_ENGINES = ['../engine-scan-native/index.cjs', 'svelte-shaker-engine-scan-native'];

/** Next to the published files, and where cargo puts it. */
const WASM_ENGINES = [
  './engine.wasm',
  '../engine-scan-native/target/wasm32-unknown-unknown/release/svelte_shaker_engine_scan_native.wasm',
];

/** Whether `mod` is an addon of the right generation. */
export function isCompatible(mod: Partial<NativeEngine>): mod is NativeEngine {
  const session = mod.ShakeSession?.prototype as Partial<EngineSession> | undefined;
  return (
    mod.engineApiVersion?.() === EXPECTED_ENGINE_API_VERSION && typeof session?.load === 'function'
  );
}

export function loadNativeEngine(): EngineBinding | null {
  for (const specifier of NATIVE_ENGINES) {
    try {
      const mod = require(specifier) as Partial<NativeEngine>;
      if (isCompatible(mod)) return mod;
    } catch {
      // Not installed, or not built for this platform.
    }
  }
  return null;
}

export function loadWasmEngine(): EngineBinding {
  let missing: unknown;
  for (const path of WASM_ENGINES) {
    let bytes: Buffer<ArrayBuffer>;
    try {
      bytes = readFileSync(new URL(path, import.meta.url));
    } catch (error) {
      missing ??= error;
      continue;
    }
    return createWasmEngine(new WebAssembly.Module(bytes));
  }
  throw missing;
}

let loaded: EngineBinding | undefined;

/** The native addon where there is one for this platform, else the WebAssembly build.  Both
 * are the same code, so the choice only affects speed. */
export function loadEngine(): EngineBinding {
  return (loaded ??= loadNativeEngine() ?? loadWasmEngine());
}
