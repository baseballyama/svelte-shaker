import type { ComponentId, ComponentPlan } from './ir.js';
import type { FileModel } from './model.js';
import {
  monomorphize,
  type MonomorphizeOptions,
  type MonomorphizeResult,
  type OwnSize,
} from './mono.js';
import { transformAllWithMono } from './mono-rewrite.js';
import { shakeWithRevertCascade } from './revert-cascade.js';
import { transformAll } from './transform.js';

/** The full output of a shake including monomorphization specialization. */
export interface ShakeResult {
  /**
   * Whole-program output: shaken source per `.svelte` file.  With monomorphization OFF this is
   * byte-for-byte identical to {@link svelteShaker}; with monomorphization ON, owner files
   * whose call sites were specialized have those sites rewritten to import a
   * variant via `variantSpecifier(variantId)`.
   */
  files: Record<ComponentId, string>;
  /** monomorphization specialized variants + call-site bindings (empty when monomorphization is off). */
  mono: MonomorphizeResult;
}

/** Build the module specifier a rewritten call site imports a variant from. */
export type VariantSpecifier = (variantId: string) => string;

/** Emit an analyzed program: the shared back half of every JS-engine entry point. */
export function shakeAnalyzed(
  models: Map<ComponentId, FileModel>,
  plans: Map<ComponentId, ComponentPlan>,
  entries: ComponentId | ComponentId[],
  mono: MonomorphizeOptions,
  variantSpecifier: VariantSpecifier,
  ownSize?: OwnSize,
): ShakeResult {
  // The cascade may re-run the transform with force-bailed plans, so recompute
  // monomorphization inside it: a bailed component must not be specialized either.
  // `lastResult` captures the mono result of the final (converged or no-op) pass.
  // On the no-op fallback the emitted owner files are the untouched originals —
  // they import no variant — so any variants `lastResult` still lists are simply
  // never requested.
  let lastResult!: MonomorphizeResult;
  const files = shakeWithRevertCascade(models, plans, (p) => {
    // Thread the shake entries through so the net-win gate can compute module
    // reachability from them (docs §3 monomorphization, §13.2).
    lastResult = monomorphize(models, p, mono, entries, ownSize);
    // With no bindings the wired pass and the base pass are identical, so reuse
    // the plain transform to keep the default path byte-for-byte unchanged.
    return lastResult.bindings.length === 0
      ? transformAll(models, p)
      : transformAllWithMono(
          models,
          p,
          lastResult.bindings.map((b) => ({
            owner: b.owner,
            node: b.node,
            variantId: b.variantId,
            foldedProps: b.foldedProps,
          })),
          variantSpecifier,
        );
  });
  return { files, mono: lastResult };
}
