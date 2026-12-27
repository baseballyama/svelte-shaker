// ----------------------------------------------------------------------
// Per-call-site monomorphization (docs/ARCHITECTURE.md §3 "monomorphization", §11, §13.2).
//
// OPT-IN, BAIL-SAFE, and — the property this module guarantees — NEVER BLOATING.
// Where constant fold collapses a prop only when it is the SAME constant across the whole app,
// and value-set narrowing narrows a multi-valued prop without folding it, monomorphization specializes a call
// site: `<Btn variant="primary"/>` could get a private copy of `Btn` in which
// `variant` is the constant `'primary'`, so every non-primary branch and CSS rule
// folds away — even though `variant` is app-wide multi-valued and therefore NOT
// foldable by constant fold / value-set narrowing.
//
// THE KEY INSIGHT (docs §3 monomorphization, §11) — why we do NOT specialize everything:
//   value-set narrowing already removes every arm that is dead APP-WIDE.  So splitting a
//   component into per-shape copies only ever SHRINKS the bundle when the
//   specialization makes a whole MODULE become globally unreferenced — which
//   happens for CORRELATED multi-prop conditions that value-set narrowing's independent
//   per-prop narrowing cannot kill.  Canonical example:
//     Child: {#if a === 1 && b === 1}<Heavy/>{/if}<p>base</p>
//     app-wide a∈{0,1}, b∈{0,1}, sites are only <Child a={0} b={1}/> and
//     <Child a={1} b={0}/> — never (1,1).
//   value-set narrowing keeps <Heavy/> (it narrows a and b independently and cannot prove
//   `a && b` is never both 1), so Heavy stays in the bundle.  monomorphization specializes each
//   site (a or b becomes a constant) -> in BOTH variants `{#if a===1&&b===1}`
//   folds false -> <Heavy/> is gone from every variant -> Heavy is globally
//   unreferenced -> the bundler drops Heavy entirely.  THAT is the win.
//   Conversely a plain `variant∈{a,b}` with inline arms and no module elimination
//   MUST NOT be specialized: per-shape copies just duplicate scaffolding and GROW
//   the bundle.
//
// SOUNDNESS (the whole contract — docs §13.2):
//   * We only specialize a LIVE call site (never one inside a dead `{#if}` span
//     — same predicate the fixpoint uses).
//   * We only fold a prop at a site when its value is a literal no spread can
//     override (`afterLastSpread && !dynamic`) — the partial-bail rule (docs §4.1).
//   * We never specialize a BAILED component (escape / barrel / accessors), a
//     prop shadowed by a binding, a `{@debug}` prop, or a prop already folded by
//     constant fold.  The residual is produced by the SAME audited body pipeline as
//     unused-prop fold / constant fold / value-set narrowing ({@link shakeBody});
//     monomorphization only chooses a richer fold environment.
//
// NEVER-BLOAT, MEASURED NET-WIN GATE (docs §3 monomorphization, §13.2 — replaces the old
// "specialize any folding site" behaviour):
//   1. ALL-SITES-OR-NOTHING per child C: we only consider specializing C if
//      EVERY live call site of C across the whole program maps to a NON-base
//      residual (a real variant).  If any live site would keep C's base, we do
//      NOT specialize C — otherwise the base module stays referenced AND variants
//      are added, which is pure bloat.  All-sites means C's base becomes globally
//      unreferenced, so the bundler can drop it.
//   2. We build the whole-program LIVE RENDER graph (component -> components it
//      renders) and measure, with a per-module byte proxy ({@link ownSize}:
//      compiled client JS length), the total module bytes reachable from the
//      shake entries in two scenarios: BASE (C unspecialized) and SPEC (C's sites
//      render the variants, C.base removed, each variant renders its own live
//      children).  We specialize C IFF Sigma_spec < Sigma_base * (1 - minSavings)
//      — a strict, measured net reduction.  When in doubt we keep the base.
// ----------------------------------------------------------------------

import MagicString from 'magic-string';
import { inSpans } from './dead.js';
import { shakeBody } from './transform.js';
import { foldSpansForPlans, isFoldBlockedName } from './analyze.js';
import { readCallSite, receivedValue } from './call-site.js';
import { importOf } from './mono-rewrite.js';
import { isTypeOnlyNode, type FileModel, type PropDecl } from './model.js';
import { parseSvelte, walk, type AnyNode, type Root } from './parse.js';
import { isFoldableValue, type ComponentId, type ComponentPlan, type Literal } from './ir.js';

/**
 * The monomorphization net-win gate's per-module compiled-byte size proxy (docs §3):
 * `(id, source) -> byte count | null`, where `null` means the module can't be sized
 * (a compile error) and the gate declines the child rather than bloat.
 *
 * INJECTED by the Shell so the environment-free engine holds no compiler: the Vite
 * plugin passes an rsvelte-backed sizer (`@rsvelte/compiler`'s `compile_client`),
 * and the native engine computes the SAME proxy in-process (`session::own_size`), so
 * all three engines' gates decide byte-for-byte alike (parity is test-gated). The
 * default (`() => null`) sizes nothing, so an environment without a sizer simply
 * specializes nothing — sound, just unoptimized.
 */
export type OwnSize = (id: ComponentId, source: string) => number | null;

/** Tuning knobs for monomorphization (docs §8.1, §13.2).  All have sound defaults. */
export interface MonomorphizeOptions {
  /** Master switch.  Default OFF — every existing behavior is unchanged. */
  enabled: boolean;
  /**
   * Cap on distinct specialized variants generated per component (docs §13.2
   * "maxVariants").  Dedup by residual means this counts *distinct residuals*,
   * not call sites; if a child's distinct residuals exceed the cap it cannot be
   * specialized all-sites, so it keeps the base entirely.  Default 8.
   */
  maxVariants: number;
  /**
   * Minimum FRACTION of the base-scenario module bytes the specialization must
   * save before we apply it (docs §13.2 "measured net-win").  `0` (default) means
   * specialize on ANY strict net reduction (`Sigma_spec < Sigma_base`); `0.15`
   * would require a >=15% reduction.  Higher is more conservative; it can never
   * make monomorphization bloat, only decline more.
   */
  minSavings: number;
}

export const DEFAULT_MONO_OPTIONS: MonomorphizeOptions = {
  enabled: false,
  maxVariants: 8,
  minSavings: 0,
};

/**
 * One generated specialized module for a component shape.
 *
 * `key` is the dedup key — the residual SOURCE itself, so two shapes with
 * identical residuals collapse to one variant (docs §13.2).  `code` is the
 * slimmed `.svelte` source; `foldedProps` records which props this variant
 * folded to which literal (the call-site shape), so the Shell can strip those
 * attributes from the rewritten call site.
 */
export interface Variant {
  /** Stable id `<childId>::v<n>` — used as the virtual module specifier. */
  id: string;
  /** The component this is a specialization of. */
  childId: ComponentId;
  /** Slimmed `.svelte` source (the residual). */
  code: string;
  /** Props this variant froze to a literal (name -> value). */
  foldedProps: Map<string, Literal>;
}

/** One call site that was assigned to a specialized variant. */
export interface CallSiteBinding {
  /** The component that renders this `<Child .../>`. */
  owner: ComponentId;
  /** The component being called. */
  childId: ComponentId;
  /** The `<Child .../>` AST node (so the Shell can rewrite this exact site). */
  node: AnyNode;
  /** The variant this site resolves to. */
  variantId: string;
  /**
   * The props THIS site froze to a literal and need not pass.  May differ from the resolved
   * variant's `foldedProps` when two shapes dedup to one residual (a frozen prop
   * that the residual ignores); the rewrite must strip THIS site's frozen attrs,
   * so the binding carries its own shape rather than the dedup target's.
   */
  foldedProps: Map<string, Literal>;
}

/** The complete monomorphization result the Shell consumes. */
export interface MonomorphizeResult {
  /** Every generated variant, keyed by its id. */
  variants: Map<string, Variant>;
  /** Per (owner, node) the variant a call site was specialized to. */
  bindings: CallSiteBinding[];
}

/** A single live `<Child .../>` site that could be specialized. */
interface Candidate {
  owner: ComponentId;
  node: AnyNode;
  shape: Map<string, Literal>;
  /** The residual source this site folds to (the dedup key). */
  code: string;
}

/**
 * Compute per-call-site specialized residuals and the dedup'd variant set under
 * a MEASURED, never-bloat net-win gate (docs §3 monomorphization, §13.2).
 *
 * Pure over `models`/`plans`: it reads the already-computed plans, finds the
 * live call sites whose extra literal props fold, groups them per child, and —
 * for each child — only specializes when (a) EVERY live site of that child gets
 * a non-base residual (all-sites-or-nothing, so the base module becomes
 * unreferenced) and (b) replacing the child with its variants strictly shrinks
 * the whole-program module bytes reachable from `entries`.  It never mutates the
 * inputs and never touches the base transform, so with monomorphization off (or when no child
 * passes the gate) the default whole-program output is byte-for-byte unchanged.
 */
export function monomorphize(
  models: Map<ComponentId, FileModel>,
  plans: Map<ComponentId, ComponentPlan>,
  options: MonomorphizeOptions = DEFAULT_MONO_OPTIONS,
  entries: ComponentId | ComponentId[] = [],
  measureSize: OwnSize = () => null,
): MonomorphizeResult {
  const variants = new Map<string, Variant>();
  const bindings: CallSiteBinding[] = [];
  if (!options.enabled) return { variants, bindings };

  // Exclude call sites inside a dead `{#if}` span — the SAME predicate the
  // fixpoint and transform use, so we never specialize a site that vanishes.
  const foldSpans = foldSpansForPlans(models, plans);

  // (1) Gather, per child, EVERY live `<Child .../>` site and whether it folds
  // anything extra.  A child is only a specialization candidate if every one of
  // its live sites folds a non-base residual (all-sites-or-nothing).
  const liveSitesByChild = new Map<ComponentId, Candidate[]>();
  const ineligible = new Set<ComponentId>(); // a live site that cannot specialize
  // A child's residual depends only on (child, plan, shape); child/plan are fixed per
  // id, so memoize by (childId, shapeKey) — K live sites with the SAME shape then
  // render (a whole-source `shakeBody`) once, not K times. Cache only, no behavior
  // change: a miss recomputes the identical string.
  const residualCache = new Map<ComponentId, Map<string, string>>();

  for (const owner of models.values()) {
    const spans = foldSpans.get(owner.id);
    for (const call of owner.childCalls) {
      if (spans && inSpans(call.node, spans.dead)) continue; // dead site
      const child = models.get(call.childId);
      const childPlan = plans.get(call.childId);
      if (!child || !childPlan) continue;
      // Never specialize a fully-bailed child (escape/barrel/accessors): its
      // prop profile is unobservable, so a "specialized" copy could be wrong.
      if (
        childPlan.bail ||
        !child.props ||
        child.props.length === 0 ||
        // The site cannot be rewritten: its span is re-emitted in one piece, or no
        // import says where the copy's belongs.
        (spans && inSpans(call.node, spans.reemitted)) ||
        !importOf(owner, call.node.name!) ||
        hasModuleCode(child) ||
        foldsImplicitRead(child, childPlan) ||
        passesDroppedProp(child, models, plans)
      ) {
        ineligible.add(call.childId);
        continue;
      }

      const shape = specializableShape(call.node, child, childPlan);
      if (shape.size === 0) {
        // This live site keeps the base — so we can never make the base module
        // unreferenced.  Disqualify the whole child (all-sites-or-nothing).
        ineligible.add(call.childId);
        continue;
      }
      const code = renderResidualMemo(residualCache, child, childPlan, shape);
      if (code === baseResidual(child, childPlan)) {
        // The extra literals fold nothing the base did not -> base residual ->
        // this site keeps the base.  Disqualify the child.
        ineligible.add(call.childId);
        continue;
      }
      const list = liveSitesByChild.get(call.childId);
      if (list) list.push({ owner: owner.id, node: call.node, shape, code });
      else liveSitesByChild.set(call.childId, [{ owner: owner.id, node: call.node, shape, code }]);
    }
  }

  // No child folds a non-base residual at EVERY live site -> nothing is
  // specializable, so skip the whole-program base-size setup entirely (the step-3
  // loop would emit nothing anyway).  Byte-identical to running it, just cheaper.
  let anyCandidate = false;
  for (const childId of liveSitesByChild.keys())
    if (!ineligible.has(childId)) {
      anyCandidate = true;
      break;
    }
  if (!anyCandidate) return { variants, bindings };

  // (2) Build the whole-program base render graph + the base module sizes, and
  // the set of components reachable from the shake entries.  `ownSize` is
  // memoized (compile is the hot cost) and a compile error makes a component
  // non-specializable (we treat it as un-sizable -> skip any child involved).
  const baseSource = baseSourceMap(models, plans);
  const baseChildrenOf = new Map<ComponentId, ComponentId[]>();
  // Parse each DISTINCT residual at most once across the whole gate (base sources
  // + variant residuals).  An UNCHANGED residual reuses the AST the analysis
  // already produced ({@link liveChildIds}), so only genuinely-folded files parse.
  const astCache = new Map<string, Root | null>();
  for (const model of models.values())
    baseChildrenOf.set(model.id, liveChildIds(baseSource.get(model.id)!, model, astCache));

  // Reachability roots = the shake entries (docs §3 monomorphization, §13.2), narrowed to the
  // TRUE import-graph roots.  The Shell seeds the crawl with EVERY `.svelte` file
  // (so it can attribute every call site), which would make every module its own
  // root and defeat reachability — so we drop any entry that is itself rendered
  // by another component.  What remains are the real app entry points, and a
  // module reachable only through a folded-away edge becomes orphan-able.
  const incoming = new Set<ComponentId>();
  for (const children of baseChildrenOf.values()) for (const c of children) incoming.add(c);
  const entryList = (Array.isArray(entries) ? entries : [entries]).filter((e) => models.has(e));
  const roots = entryList.filter((e) => !incoming.has(e));

  // Memoize the injected size proxy by source string (measuring is the hot cost).
  // `measureSize` is the rsvelte compiled-byte proxy the Shell injects (docs §3);
  // its default (`() => null`) makes every module un-sizable, so the gate below
  // declines every child — an environment with no sizer specializes nothing, which
  // is sound (never bloat), just unoptimized.
  const sizeCache = new Map<string, number>();
  const ownSize = (id: ComponentId, source: string): number | null => {
    const cached = sizeCache.get(source);
    if (cached !== undefined) return cached;
    const size = measureSize(id, source);
    if (size !== null) sizeCache.set(source, size);
    return size;
  };

  // The children that are still in the running after the all-sites filter.  A
  // child whose live-site OWNER is itself such a candidate must NOT be
  // specialized: when the owner is specialized, its live `<Child .../>` site
  // moves into the owner's variant residual (un-rewritten -> renders the BASE
  // child), so the base child stays referenced.  Specializing it anyway would
  // emit its variants AND keep its base = bloat.  Declining nested
  // specialization is the conservative, never-bloat choice (candidate
  // interactions are a documented followup, docs §3 monomorphization / §13.2); the owner's own
  // net-win already accounts for rendering the base child.
  const candidateChildren = new Set<ComponentId>();
  for (const childId of liveSitesByChild.keys())
    if (!ineligible.has(childId)) candidateChildren.add(childId);

  // (3) Decide each candidate child independently against the base scenario
  // (docs §13.2: candidate interactions are a followup; independence is sound
  // because every decision is measured against the SAME base and only applied on
  // a strict net reduction, so the union can never bloat past base).
  for (const [childId, sites] of liveSitesByChild) {
    if (ineligible.has(childId)) continue; // some live site keeps the base
    // A live-site owner is itself specializable -> declining avoids base+variant
    // bloat of THIS child (see `candidateChildren`).
    if (sites.some((s) => s.owner !== childId && candidateChildren.has(s.owner))) continue;

    // Dedup the candidate sites' residuals into the distinct variant set.
    const residualToVariant = new Map<string, string>();
    const variantSources: Array<{ id: string; code: string }> = [];
    let overCap = false;
    for (const site of sites) {
      if (residualToVariant.has(site.code)) continue;
      if (variantSources.length >= options.maxVariants) {
        overCap = true; // can't give every distinct shape a variant -> bail child
        break;
      }
      const vid = `${childId}::v${variantSources.length}`;
      residualToVariant.set(site.code, vid);
      variantSources.push({ id: vid, code: site.code });
    }
    if (overCap) continue; // exceeding the cap means we cannot specialize all-sites

    // Measure: does replacing the base child with its variants strictly shrink
    // the whole-program reachable module bytes?
    if (
      !netWin(
        childId,
        variantSources,
        models,
        baseSource,
        baseChildrenOf,
        roots,
        ownSize,
        options.minSavings,
        astCache,
      )
    )
      continue;

    // The gate passed: emit the variants and bind every live site.
    const childModel = models.get(childId)!;
    for (const v of variantSources) {
      const site = sites.find((s) => s.code === v.code)!;
      variants.set(v.id, {
        id: v.id,
        childId,
        code: v.code,
        foldedProps: site.shape,
      });
    }
    for (const site of sites) {
      bindings.push({
        owner: site.owner,
        childId,
        node: site.node,
        variantId: residualToVariant.get(site.code)!,
        // A child with `...rest` still declares them ({@link renderResidual}).
        foldedProps: childModel.hasRestProp ? new Map() : site.shape,
      });
    }
  }

  return { variants, bindings };
}

/**
 * The measured net-win gate (docs §3 monomorphization, §13.2).  Returns true iff replacing the
 * base child `childId` with its `variantSources` strictly shrinks the total
 * module bytes reachable from `roots`:
 *
 *   Sigma_base = sum over the BASE-reachable component set of ownSize(base).
 *   Sigma_spec = same reachability but with the child expanded into its
 *                variants: the child's incoming edges go to the variants, the
 *                child's base module is gone, and each variant renders its OWN
 *                live children.  ownSize(variant) for variants, base size for
 *                everything else.
 *
 * Specialize IFF Sigma_spec < Sigma_base * (1 - minSavings).  Any compile error
 * (un-sizable module) makes us decline — never bloat.
 */
function netWin(
  childId: ComponentId,
  variantSources: Array<{ id: string; code: string }>,
  models: Map<ComponentId, FileModel>,
  baseSource: Map<ComponentId, string>,
  baseChildrenOf: Map<ComponentId, ComponentId[]>,
  roots: ComponentId[],
  ownSize: (id: ComponentId, source: string) => number | null,
  minSavings: number,
  astCache: Map<string, Root | null>,
): boolean {
  // The variants' OWN live children, parsed from each variant residual via the
  // child's import map (variants never add imports — they only fold/remove).
  const childModel = models.get(childId)!;
  const variantChildren = new Map<string, ComponentId[]>();
  for (const v of variantSources)
    variantChildren.set(v.id, liveChildIds(v.code, childModel, astCache));

  // --- Reachability is graph-only (NO compile): the costly `ownSize` is deferred
  // until we know which modules actually differ between the two scenarios.

  // BASE scenario: components reachable from the roots through the base graph.
  const baseReached = new Set<ComponentId>();
  const stackB = [...roots];
  while (stackB.length > 0) {
    const id = stackB.pop()!;
    if (baseReached.has(id)) continue;
    baseReached.add(id);
    for (const c of baseChildrenOf.get(id) ?? []) stackB.push(c);
  }

  // SPEC scenario: the same graph, but every edge into the child redirects to ALL
  // its variants (all-sites means each live caller now renders a variant); the
  // child's base module is gone and each variant renders its OWN live children.
  const allVariantIds = variantSources.map((v) => v.id);
  const specComponents = new Set<ComponentId>();
  const specVariants = new Set<string>();
  const expand = (id: ComponentId): { comps: ComponentId[]; vars: string[] } =>
    id === childId ? { comps: [], vars: allVariantIds } : { comps: [id], vars: [] };

  const compStack: ComponentId[] = [];
  const varStack: string[] = [];
  for (const r of roots) {
    const e = expand(r);
    compStack.push(...e.comps);
    varStack.push(...e.vars);
  }
  while (compStack.length > 0 || varStack.length > 0) {
    if (compStack.length > 0) {
      const id = compStack.pop()!;
      if (specComponents.has(id)) continue;
      specComponents.add(id);
      for (const c of baseChildrenOf.get(id) ?? []) {
        const e = expand(c);
        compStack.push(...e.comps);
        varStack.push(...e.vars);
      }
      continue;
    }
    const vid = varStack.pop()!;
    if (specVariants.has(vid)) continue;
    specVariants.add(vid);
    for (const c of variantChildren.get(vid) ?? []) {
      const e = expand(c);
      compStack.push(...e.comps);
      varStack.push(...e.vars);
    }
  }

  // A component reachable in BOTH scenarios has the same base size on each side, so
  // for the default `minSavings === 0` it cancels out of `Σ_spec < Σ_base` — we
  // only have to size the SYMMETRIC DIFFERENCE: the variants (spec-only), and the
  // child base plus any now-orphaned modules (base-only).  Compiling only the diff
  // — instead of the whole reachable program, once per candidate — is what keeps a
  // large `maxVariants` affordable: a child that orphans nothing sizes just its
  // variants vs. its base and declines without touching the rest of the graph.
  let baseSide = 0; // Σ over base-only modules (child base + orphaned)
  let specSide = 0; // Σ over spec-only modules (the variants, + any spec-only comp)
  for (const id of baseReached) {
    if (specComponents.has(id)) continue; // shared -> cancels
    const size = ownSize(id, baseSource.get(id)!);
    if (size === null) return false; // un-sizable -> decline
    baseSide += size;
  }
  for (const vid of specVariants) {
    const src = variantSources.find((v) => v.id === vid)!.code;
    const size = ownSize(vid, src);
    if (size === null) return false;
    specSide += size;
  }
  // Folding never adds reachability, so this set is normally empty; sizing it keeps
  // the comparison sound regardless.
  for (const id of specComponents) {
    if (baseReached.has(id)) continue;
    const size = ownSize(id, baseSource.get(id)!);
    if (size === null) return false;
    specSide += size;
  }

  // Default gate: shared modules cancel, so the strict net win is `specSide < baseSide`.
  if (minSavings === 0) return specSide < baseSide;

  // A non-zero `minSavings` needs the ABSOLUTE base total, so size the shared set too.
  let shared = 0;
  for (const id of baseReached) {
    if (!specComponents.has(id)) continue;
    const size = ownSize(id, baseSource.get(id)!);
    if (size === null) return false;
    shared += size;
  }
  return specSide + shared < (baseSide + shared) * (1 - minSavings);
}

/**
 * The live child component ids a `.svelte` SOURCE renders: parse it and resolve
 * every `<Child .../>` tag through `model.imports` (local name -> child id).
 * Folding removes dead `<Child/>` tags from the source, so parsing the RESIDUAL
 * (not the original) yields exactly the edges that survive — which is what makes
 * a correlated condition able to orphan a whole module.  A parse error yields no
 * edges (sound: it only ever shrinks the reachable set, never grows it; and a
 * residual that fails to parse would also fail to compile in {@link ownSize},
 * declining the child).
 */
function liveChildIds(
  source: string,
  model: FileModel,
  astCache?: Map<string, Root | null>,
): ComponentId[] {
  // An unchanged residual (no fold touched this file) is byte-identical to the
  // source the analysis already parsed, so reuse `model.ast` instead of parsing
  // again — the common case (most components fold nothing).  A changed residual is
  // parsed once and memoized by its source, so a variant shared across candidates
  // never re-parses.  The filename only colors parse-error messages (swallowed), so
  // a shared source yields the same fragment regardless of which model asks.
  let ast: Root | null;
  if (source === model.code) {
    ast = model.ast;
  } else {
    const cached = astCache?.get(source);
    if (cached !== undefined) {
      ast = cached;
    } else {
      try {
        ast = parseSvelte(source, model.id);
      } catch {
        ast = null;
      }
      astCache?.set(source, ast);
    }
  }
  if (!ast) return [];
  const ids: ComponentId[] = [];
  walk<null>(ast.fragment, null, {
    Component(node, { next }) {
      const childId = node.name ? model.imports.get(node.name) : undefined;
      if (childId) ids.push(childId);
      next();
    },
  });
  return ids;
}

/**
 * The set of EXTRA props this call site freezes to a literal — props that:
 *   - are declared by the child (`...rest` only holds undeclared props, so a
 *     declared prop is always safe to fold — same as unused-prop fold / constant fold),
 *   - are passed a literal at this site that no spread can override
 *     (`afterLastSpread && !dynamic`) — the partial-bail rule (docs §4.1),
 *   - are NOT already folded by constant fold (`constFold`) — those carry no extra info,
 *   - are NOT shadowed by a template/instance binding or used in `{@debug}` —
 *     the analysis already refuses to fold those, and so must we.
 *
 * Returns name -> literal value.  Empty means this site cannot be specialized
 * beyond what the base component already does.
 */
function specializableShape(
  node: AnyNode,
  child: FileModel,
  plan: ComponentPlan,
): Map<string, Literal> {
  const site = readCallSite(node);
  const declared = new Map<string, PropDecl>();
  for (const d of child.props ?? []) declared.set(d.name, d);

  const shape = new Map<string, Literal>();
  for (const [name, explicit] of site.explicit) {
    const decl = declared.get(name);
    if (!decl) continue; // undeclared -> flows to `...rest`, skip
    if (plan.constFold.has(name)) continue; // already an app-wide constant-folded prop
    // A nested-pattern entry (`null` local) is unfoldable, and a prop whose LOCAL
    // binding is shadowed / used in `{@debug}` must not fold — both exactly as constant fold.
    if (decl.local === null || isFoldBlockedName(child, decl.local)) continue;
    // An implicitly read prop (`$name`, `<name/>`, `use:name`, …) admits no
    // substituted literal.  Constant fold keeps one only when its own fold deletes
    // every such read; a variant does not re-check that, so it never freezes one.
    if (child.implicitReads.has(decl.local)) continue;
    // The value must be a literal this site genuinely passes and no spread can
    // override — exactly the analysis's "safely explicit" condition.
    if (explicit.dynamic || !explicit.afterLastSpread) continue;
    const received = receivedValue(decl, explicit.value);
    // No safe source form — exactly as constant fold.
    if (!received.known || !isFoldableValue(received.value)) continue;
    shape.set(name, received.value);
  }
  return shape;
}

/**
 * Whether `owner` passes, at any of its call sites, an attribute for a prop the
 * child may drop from its `$props()` — one it folds, or one it declares but never
 * reads.  The base transform removes such an attribute after the body pass, but a
 * variant is rendered by the body pass alone, so it would keep passing the prop;
 * a child with `...rest` then receives (and may render) it.  Such an owner is
 * never specialized.  Deliberately coarse (every site, every folded or unread
 * name): it only ever declines a specialization.
 */
function passesDroppedProp(
  owner: FileModel,
  models: Map<ComponentId, FileModel>,
  plans: Map<ComponentId, ComponentPlan>,
): boolean {
  return owner.childCalls.some(({ childId, node }) => {
    const child = models.get(childId);
    const plan = plans.get(childId);
    if (!child || !plan || plan.bail) return false;
    return (node.attributes ?? []).some(
      (attr) =>
        attr.type === 'Attribute' &&
        attr.name !== undefined &&
        (plan.constFold.has(attr.name) || child.unreadDeclaredProps.has(attr.name)),
    );
  });
}

/**
 * Whether the child's `<script module>` runs code or holds state of its own.  A module
 * runs once however often the component renders; every specialized copy would run it
 * again and keep a state apart.  Imports, re-exports and types are safe to repeat.
 */
function hasModuleCode(child: FileModel): boolean {
  return (child.ast.module?.content?.body ?? []).some((stmt) => {
    if (stmt.type === 'ImportDeclaration' || stmt.type === 'ExportAllDeclaration') return false;
    if (stmt.type !== 'ExportNamedDeclaration') return !isTypeOnlyStatement(stmt);
    return stmt.declaration != null && !isTypeOnlyStatement(stmt.declaration);
  });
}

function isTypeOnlyStatement(stmt: AnyNode): boolean {
  return isTypeOnlyNode(stmt) || stmt.declare === true || stmt.type === 'EmptyStatement';
}

/**
 * Whether the app-wide plan folds a prop that is read implicitly (`$name`,
 * `<name/>`, `use:name`, …).  The plan proved every such read sits in a branch it
 * deletes, but a variant renders differently: a chain inside an arm the variant
 * collapses is re-emitted verbatim (only substituted), so the read can survive
 * while the prop is still dropped from `$props()`.  Such a child is never
 * specialized.
 */
function foldsImplicitRead(child: FileModel, plan: ComponentPlan): boolean {
  return (child.props ?? []).some(
    (d) => d.local !== null && plan.constFold.has(d.name) && child.implicitReads.has(d.local),
  );
}

/**
 * Render a component's residual for an augmented fold environment.  Reuses the
 * exact unused-prop fold / constant fold / value-set narrowing pipeline: `env` =
 * the child's app-wide constant-folded values PLUS this site's extra literals;
 * `setEnv` = the child's narrow sets MINUS any prop now
 * frozen by `env` (a frozen prop is a constant, no longer a set).
 *
 * A child with `...rest` keeps its frozen props declared, as one-value sets: without
 * them, what a spread at the site still passes would land in `rest`.
 */
function renderResidual(
  child: FileModel,
  plan: ComponentPlan,
  extra: Map<string, Literal>,
): string {
  const env = new Map(plan.constFold);
  const setEnv = new Map(plan.narrow);
  for (const [name, value] of extra) {
    if (child.hasRestProp) {
      setEnv.set(name, [value]);
    } else {
      env.set(name, value);
      setEnv.delete(name);
    }
  }

  const s = new MagicString(child.code);
  shakeBody(child, env, setEnv, plan, s);
  return s.toString();
}

/**
 * A collision-free canonical key for a specialization shape, so two live sites that
 * freeze the SAME props to the SAME literals render the child once instead of per
 * site.  Order-independent (sorted by name) and length-prefixed / type-tagged so no
 * two distinct shapes can share a key: string segments carry their length, `-0` stays
 * distinct from `0`, and each literal kind carries its own tag.
 */
function shapeKey(shape: Map<string, Literal>): string {
  const entries = [...shape].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  let key = '';
  for (const [name, value] of entries) {
    key += `${name.length}:${name}`;
    if (value === undefined) key += 'U';
    else if (value === null) key += 'N';
    else if (typeof value === 'string') key += `s${value.length}:${value}`;
    else if (typeof value === 'boolean') key += value ? 'T' : 'F';
    else key += `d${Object.is(value, -0) ? '-0' : String(value)};`;
  }
  return key;
}

/**
 * {@link renderResidual}, memoized by `(childId, shapeKey)`.  Rendering re-runs the
 * whole-source `shakeBody`, so a hot child with many equal-shape sites otherwise pays
 * it once per site.  Transparent: a cache miss recomputes the identical string.
 */
function renderResidualMemo(
  cache: Map<ComponentId, Map<string, string>>,
  child: FileModel,
  plan: ComponentPlan,
  extra: Map<string, Literal>,
): string {
  let byShape = cache.get(child.id);
  if (byShape === undefined) {
    byShape = new Map();
    cache.set(child.id, byShape);
  }
  const key = shapeKey(extra);
  const cached = byShape.get(key);
  if (cached !== undefined) return cached;
  const code = renderResidual(child, plan, extra);
  byShape.set(key, code);
  return code;
}

/**
 * The child's BASE residual (what the whole-program transform already emits for
 * it under constant fold / value-set narrowing alone).  Used to detect a no-op specialization: if the extra
 * literals fold nothing the base did not, the residual equals this and the site
 * keeps the base component (no pointless variant).  Memoized per child.
 */
const baseCache = new WeakMap<FileModel, string>();
function baseResidual(child: FileModel, plan: ComponentPlan): string {
  const cached = baseCache.get(child);
  if (cached !== undefined) return cached;
  const s = new MagicString(child.code);
  shakeBody(child, plan.constFold, plan.narrow, plan, s);
  const code = s.toString();
  baseCache.set(child, code);
  return code;
}

/**
 * The base residual SOURCE per component — the same body shake the whole-program
 * transform emits ({@link baseResidual}), keyed by component id.  This is the
 * per-module source the net-win gate sizes and the source whose `<Child/>` tags
 * define the base render graph.  (It omits the owner's call-site attribute
 * stripping, which never changes the child's own rendered children or the
 * component's compiled size in a way that affects the comparison — both
 * scenarios share it.)
 */
function baseSourceMap(
  models: Map<ComponentId, FileModel>,
  plans: Map<ComponentId, ComponentPlan>,
): Map<ComponentId, string> {
  const out = new Map<ComponentId, string>();
  for (const model of models.values()) {
    const plan = plans.get(model.id)!;
    out.set(model.id, plan.bail ? model.code : baseResidual(model, plan));
  }
  return out;
}
