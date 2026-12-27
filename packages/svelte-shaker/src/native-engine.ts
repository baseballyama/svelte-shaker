import { createRequire } from 'node:module';
import { type MonomorphizeOptions } from './mono.js';
import { revertCascade } from './revert-cascade.js';
import type { AnalyzeInput, ComponentId } from './ir.js';

// NODE-ONLY: loads the native Rust (napi) engine and drives it from the Vite plugin.
// Imported only by `vite.ts` (a Node entry), never by the environment-free engine, so
// the browser playground build stays clean. Unlike the JS engine, this parses with
// rsvelte IN PROCESS and keeps the ASTs Rust-side (a `ShakeSession`), so no
// whole-program AST ever crosses the JS boundary.

const require = createRequire(import.meta.url);

/** The per-file facts JSON `ShakeSession.parse`/`parseMore` return (Round 1). */
interface NativeFacts {
  id: string;
  imports: { local: string; imported: string; source: string }[];
  renderedTags: string[];
  memberTags: string[];
  parseError: boolean;
}

/** The long-lived native session: parse + retain ASTs, then shake to edits. The
 * shake needs no size callback — the monomorphization net-win gate's compiled-byte
 * proxy is computed in-process by rsvelte (`session::own_size`), so the native path
 * never calls back into a JS compiler. */
interface ShakeSession {
  parse: (inputJson: string) => string;
  parseMore: (inputJson: string) => string;
  shake: (configJson: string) => string;
}

/** The subset of the napi addon the plugin uses. */
interface NativeEngine {
  ShakeSession: new () => ShakeSession;
  engineApiVersion: () => number;
}

/** The native-engine compatibility generation this driver speaks
 * (`engine_api_version`). Bump it whenever the exported API OR transform semantics
 * change in a way that makes an older independently published binary incompatible
 * with the current JS engine. Rejecting a stale binary preserves JS/native parity
 * and falls back safely until matching prebuilds are published.
 *
 * Lockstep rule (enforced by `tests/native-version-lockstep.test.ts`): the
 * `svelte-shaker-engine-scan-native` package's minor version IS this number, and the
 * wrapper's `optionalDependencies` range targets it — otherwise the wrapper ships
 * depending on a published binary its own loader rejects. */
export const EXPECTED_ENGINE_API_VERSION = 5;

/** Whether a loaded module is a native addon this engine can drive: the right
 * compatibility generation AND the `ShakeSession` shape (`parse` + `parseMore` +
 * `shake`). An OLDER published `svelte-shaker-engine-scan-native` — one with no
 * `engineApiVersion`, a different generation, or predating `parseMore` — is REJECTED
 * so the caller degrades to JS instead of using an incompatible binary. */
export function hasSessionApi(mod: Partial<NativeEngine>): mod is NativeEngine {
  const versionFn = mod.engineApiVersion;
  // The 0.2.x addon has no `engineApiVersion` export, so this rejects it — the exact
  // skew that would otherwise throw on the new one-argument `shake` call.
  if (typeof versionFn !== 'function' || versionFn() !== EXPECTED_ENGINE_API_VERSION) return false;
  const ctor = mod.ShakeSession as (new () => ShakeSession) | undefined;
  const proto = ctor?.prototype as Partial<ShakeSession> | undefined;
  return (
    typeof ctor === 'function' &&
    typeof proto?.parse === 'function' &&
    typeof proto?.parseMore === 'function' &&
    typeof proto?.shake === 'function'
  );
}

/**
 * Load the native Rust (napi) engine, or `null` if it can't be loaded (then the caller
 * falls back to the JS engine). Two locations are tried in order:
 *  - the published `svelte-shaker-engine-scan-native` package (an
 *    `optionalDependency` — installed only when a prebuilt binary exists for this
 *    platform); this is the layout an npm consumer gets.
 *  - `../engine-scan-native/index.cjs` — the in-repo package, used from source in
 *    this package's own tests / dev (where the npm package isn't a dependency).
 * Either loader resolves the platform `.node`; a missing binary throws (swallowed).
 * A resolved-but-incompatible module (an older publish) is rejected so a version skew
 * degrades to a fallback engine, never a crash or behavior mismatch.
 */
export function tryLoadNativeEngine(): NativeEngine | null {
  for (const spec of ['svelte-shaker-engine-scan-native', '../engine-scan-native/index.cjs']) {
    try {
      const mod = require(spec) as Partial<NativeEngine>;
      if (hasSessionApi(mod))
        return { ShakeSession: mod.ShakeSession, engineApiVersion: mod.engineApiVersion };
    } catch {
      // Not resolvable here — try the next location.
    }
  }
  return null;
}

/** The output of a native monomorphization shake: the wired owner files + the variant
 * residuals keyed by their request specifier (what the Shell's `load` hook serves). */
export interface NativeMonoResult {
  files: Record<ComponentId, string>;
  variants: Map<string, string>;
}

/**
 * Whole-program shake via the native Rust engine, monomorphization included (mono off ->
 * an empty variant set).  The session parses every component with rsvelte and keeps the
 * ASTs, so only sources and the linked graph cross the boundary.  A final
 * svelte/compiler revert cascade (the AUTHORITY) force-bails any unparseable output.
 *
 * A component rsvelte cannot parse is an error: the session would analyze the program
 * without that file's call sites, and folding against an incomplete set of call sites is
 * unsound.  The caller falls back to the JS engine, which reads it with svelte/compiler.
 */
export function shakeInputNative(
  engine: NativeEngine,
  input: AnalyzeInput,
  mono: MonomorphizeOptions,
): NativeMonoResult {
  const session = new engine.ShakeSession();
  const { files } = JSON.parse(session.parse(JSON.stringify({ files: input.files }))) as {
    files: NativeFacts[];
  };
  const unparsed = files.filter((f) => f.parseError).map((f) => f.id);
  if (unparsed.length > 0) throw new Error(`rsvelte could not parse ${unparsed.join(', ')}`);
  return shakeSession(session, input, mono);
}

function shakeSession(
  session: ShakeSession,
  input: AnalyzeInput,
  mono: MonomorphizeOptions,
): NativeMonoResult {
  const config = {
    edges: input.edges,
    entries: input.entries,
    escaped: input.escaped ?? [],
    mono,
  };
  let last!: { files: Record<ComponentId, string>; variants: Record<string, string> };
  const files = revertCascade(input.files, (forceBail) => {
    last = JSON.parse(session.shake(JSON.stringify({ ...config, forceBail: [...forceBail] }))) as {
      files: Record<ComponentId, string>;
      variants: Record<string, string>;
    };
    return last.files;
  });
  // The engine already keys each variant by its `?shaker_variant=` request specifier
  // (mono.rs `variant_specifier`), the same key the `load` hook serves — so pass it
  // through, exactly as the JS engine does.
  return { files, variants: new Map(Object.entries(last.variants)) };
}
