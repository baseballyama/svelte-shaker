import { analyze, analyzeInput } from './analyze.js';
import { buildAnalyzeInput, type ReadFile, type Resolve } from './crawl.js';
import { type Parse, type ParseCache } from './parse.js';
import { transformAll } from './transform.js';
import { DEFAULT_MONO_OPTIONS, type MonomorphizeOptions, type OwnSize } from './mono.js';
import { shakeWithRevertCascade } from './revert-cascade.js';
import { shakeAnalyzed, type ShakeResult, type VariantSpecifier } from './shake.js';
import type { ComponentId } from './ir.js';

export type {
  ComponentId,
  AnalyzeInput,
  InputFile,
  ResolvedEdge,
  EdgeKind,
  EditResult,
} from './ir.js';
export type { Resolve, ReadFile } from './crawl.js';
export type { Parse, Root } from './parse.js';
export { analyze } from './analyze.js';
export { buildAnalyzeInput } from './crawl.js';
export { DEFAULT_MONO_OPTIONS, type MonomorphizeOptions, type OwnSize } from './mono.js';

/**
 * Whole-program shake: crawl the component graph from `entry`, decide what to
 * fold, and return the shaken source for every reachable `.svelte` file.
 *
 * `resolve` / `readFile` are injected so the engine stays environment-free —
 * it has NO `node:*` imports, so it runs unchanged in the browser (the
 * playground passes an in-memory file map). A Vite plugin passes `this.resolve`;
 * Node callers use `fsResolve` / `fs.readFileSync` from `svelte-shaker/node`.
 * See docs/ARCHITECTURE.md §5 — this is the Engine; the Shell owns resolution.
 */
export async function svelteShaker(
  entries: ComponentId | ComponentId[],
  resolve: Resolve,
  readFile: ReadFile,
  parse?: Parse,
  escaped: ComponentId[] = [],
): Promise<Record<ComponentId, string>> {
  const { models, plans } = await analyzeWith(entries, resolve, readFile, parse, escaped);
  return shakeWithRevertCascade(models, plans, (p) => transformAll(models, p));
}

/**
 * Crawl + analyze with an optional non-default parser ({@link Parse}).  When
 * `parse` is given (the Vite plugin's `parser: 'rsvelte'` path), each file is
 * parsed ONCE into a shared cache during the crawl and that cache is reused by the
 * analysis — so the alternate parser drives the whole engine with no second parse.
 * When omitted, this is exactly `analyze(entries, resolve, readFile)` (the default
 * svelte/compiler path, byte-for-byte unchanged).
 */
async function analyzeWith(
  entries: ComponentId | ComponentId[],
  resolve: Resolve,
  readFile: ReadFile,
  parse: Parse | undefined,
  escaped: ComponentId[] = [],
): ReturnType<typeof analyze> {
  if (!parse) return analyze(entries, resolve, readFile, escaped);
  const cache: ParseCache = new Map();
  const input = await buildAnalyzeInput(entries, resolve, readFile, cache, parse, escaped);
  return analyzeInput(input, cache);
}

export type { ShakeResult, VariantSpecifier };

/**
 * Whole-program shake WITH optional monomorphization (docs §3 "monomorphization").
 *
 * `mono` carries the specialized variants (id -> residual source) and the call
 * sites bound to them; `files` is the wired owner source.  The Shell resolves
 * `variantSpecifier(id)` to a virtual module whose source is
 * `mono.variants.get(id)!.code`.  With `mono.enabled` false (default) nothing is
 * specialized and `files` equals the unused-prop fold / constant fold / value-set narrowing output exactly — a strict
 * superset of the default behavior, so existing consumers are unaffected.
 */
export async function svelteShakerWithMono(
  entries: ComponentId | ComponentId[],
  resolve: Resolve,
  readFile: ReadFile,
  mono: MonomorphizeOptions = DEFAULT_MONO_OPTIONS,
  variantSpecifier: VariantSpecifier = (id) => id,
  parse?: Parse,
  escaped: ComponentId[] = [],
  ownSize?: OwnSize,
): Promise<ShakeResult> {
  const { models, plans } = await analyzeWith(entries, resolve, readFile, parse, escaped);
  return shakeAnalyzed(models, plans, entries, mono, variantSpecifier, ownSize);
}
