// ----------------------------------------------------------------------
// Shared `{#if}`-folding predicate (docs/ARCHITECTURE.md §3, §13).
//
// Both the transform (which *edits* the source) and the analysis fixpoint
// (which needs to know *which call sites disappear*) must agree, to the byte,
// on what folds away — otherwise the fixpoint could exclude a call site the
// transform actually keeps (unsound) or keep one the transform removes (misses
// a cascade).  So the decision for a single if/else-if chain lives here, once,
// and is consumed by both:
//   - transform.ts turns a `ChainDecision` into MagicString edits.
//   - computeFoldSpans() turns the same decisions into the spans of source that
//     genuinely vanish from the output (used to drop call sites in dead code).
// ----------------------------------------------------------------------

import { walk, type AnyNode } from './parse.js';
import type { Literal } from './ir.js';
import { evaluate, evaluateWithSets } from './eval.js';

export type Span = [number, number];

/**
 * Cap on a narrowed set's size for the `{:else}` exhaustiveness check.  Same
 * intent as css.ts's `MAX_CLASS_COMBOS`: the per-value evaluation is `|set| ×
 * arms`, and a set this large is never literal-derived narrowing in practice, so
 * we skip the check (keep the else) rather than pay for it.
 */
const MAX_EXHAUSTIVE_SET = 64;

/** One arm of an `{#if}` / `{:else if}` chain in source order. */
interface ChainArm {
  block: AnyNode; // the IfBlock for this arm (`{#if}` or `{:else if}`)
  test: AnyNode | undefined;
  consequent: AnyNode | undefined;
}

/**
 * The outcome of folding one chain against the known environments.
 *
 * `removed` are source ranges that do NOT appear in the output (deleted branch
 * markup, dead headers).  `kept` is the single arm consequent that survives
 * verbatim when the chain collapses to it (case (a)/(b1-else)), or `undefined`
 * when the chain keeps its `{#if}` structure.  `recurse` says whether the
 * surviving subtree still contains live `{#if}` blocks that must be folded
 * (true only when the original head arm is kept in place).
 *
 * `headerRewrite`, when present, promotes a surviving `{:else if …}` arm to a
 * fresh `{#if …}` head: `[from, to]` is replaced by `text`.  It carries no call
 * site, so the dead-span view simply treats `[from, to]` as removed.
 */
export interface ChainDecision {
  span: Span; // the whole chain `[head.start, head.end]`
  removed: Span[];
  kept: AnyNode | undefined; // consequent fragment emitted verbatim, if any
  recurse: boolean;
  headerRewrite?: { from: number; to: number; text: string } | undefined;
}

/**
 * Collect the arms of an `{#if}` / `{:else if}` chain in source order, plus the
 * trailing `{:else}` fragment if present.  Each arm carries its own IfBlock node
 * (the head, or an `elseif` continuation).
 */
export function collectChain(top: AnyNode): {
  arms: ChainArm[];
  elseFrag?: AnyNode;
} {
  const arms: ChainArm[] = [];
  let cur: AnyNode | undefined = top;
  let elseFrag: AnyNode | undefined;
  while (cur) {
    arms.push({ block: cur, test: cur.test, consequent: cur.consequent });
    const alt: AnyNode | null | undefined = cur.alternate;
    // `{:else if}` is encoded as an alternate Fragment whose only node is an
    // IfBlock with `elseif === true`; a plain `{:else}` is any other Fragment.
    const elseif: AnyNode | undefined =
      alt?.type === 'Fragment' &&
      alt.nodes?.length === 1 &&
      alt.nodes[0]?.type === 'IfBlock' &&
      alt.nodes[0].elseif === true
        ? alt.nodes[0]
        : undefined;
    if (elseif) {
      cur = elseif;
    } else {
      if (alt?.type === 'Fragment') elseFrag = alt;
      cur = undefined;
    }
  }
  return elseFrag ? { arms, elseFrag } : { arms };
}

/**
 * Decide how one if/else-if chain folds against `env` (constFold) and `setEnv`
 * (value sets).  Soundness: an arm is dropped only when its test is provably
 * FALSE for every reachable value; the chain collapses to a consequent only when
 * an arm is provably TRUE and every earlier arm is provably FALSE.  Otherwise
 * the head is kept and callers recurse for nested blocks.
 *
 * This is the single source of truth used by BOTH the transform and the
 * analysis fixpoint, so they can never disagree on what folds.
 */
export function decideChain(
  top: AnyNode,
  env: Map<string, Literal>,
  setEnv: Map<string, Literal[]>,
): ChainDecision {
  const { arms, elseFrag } = collectChain(top);
  const span: Span = [top.start, top.end];

  // An `{#if}` test fires on truthiness; a known result (const literal OR a
  // proven set-boolean) settles the arm, anything else leaves it live.
  const truth = arms.map((a) => evaluateWithSets(a.test, env, setEnv));
  const isTrue = (t: (typeof truth)[number]) => t.known && Boolean(t.value);
  const isFalse = (t: (typeof truth)[number]) => t.known && !t.value;

  // (a) An arm is provably TRUE and every earlier arm is provably FALSE -> that
  // arm is always taken: collapse the whole chain to its consequent.
  let allEarlierFalse = true;
  for (let i = 0; i < arms.length; i++) {
    const t = truth[i]!;
    if (isTrue(t) && allEarlierFalse) {
      const consequent = arms[i]!.consequent;
      return {
        span,
        kept: consequent,
        removed: aroundKept(span, fragmentSpan(consequent)),
        recurse: false, // re-emitted verbatim; transform does not re-walk it
      };
    }
    if (!isFalse(t)) allEarlierFalse = false;
  }

  // (b) Otherwise keep the arms that are not provably false.
  const firstKept = truth.findIndex((t) => !isFalse(t));

  if (firstKept === -1) {
    // Every arm is provably false: only the `{:else}` (if any) can render.
    if (elseFrag) {
      return {
        span,
        kept: elseFrag,
        removed: aroundKept(span, fragmentSpan(elseFrag)),
        recurse: false,
      };
    }
    return { span, kept: undefined, removed: [span], recurse: false };
  }

  if (firstKept === 0) {
    // Head survives in place: only later provably-false arms are removed, and
    // nested `{#if}` inside the kept arms must still be folded -> recurse.
    const removed = deadTail(arms, truth, firstKept);
    const elseSpan = exhaustiveElseSpan(arms, elseFrag, env, setEnv);
    if (elseSpan) removed.push(elseSpan);
    return {
      span,
      kept: undefined,
      removed,
      recurse: true,
    };
  }

  // Head (and maybe more) is provably false: delete the dead prefix and promote
  // the first surviving arm from `{:else if …}` to `{#if …}`.  The promoted arm
  // is re-emitted verbatim, so we do not recurse into it.
  const kept = arms[firstKept]!.block;
  const removed: Span[] = [[span[0], kept.start], ...deadTail(arms, truth, firstKept)];
  const elseSpan = exhaustiveElseSpan(arms, elseFrag, env, setEnv);
  if (elseSpan) removed.push(elseSpan);
  return {
    span,
    kept: undefined,
    removed,
    recurse: false,
    // `{:else if ` -> `{#if ` (header runs from the block start to its test).
    headerRewrite: { from: kept.start, to: kept.test!.start, text: '{#if ' },
  };
}

/**
 * The removed span for a dead `{:else}` arm proven unreachable by exhaustiveness,
 * or `undefined` when the else must stay.
 *
 * When a chain ends in `{:else}` and every test is driven by exactly ONE narrowed
 * prop `v` (value set known), the else is dead iff for every value the set can
 * take, some test fires.  We enumerate the set and evaluate each test under a
 * single-value binding `v ↦ c` with the plain constant evaluator: a value is
 * covered only when a test is *provably* TRUE there (no guessing); one value we
 * cannot settle keeps the else.  Multiple set-vars (a cartesian product), zero
 * set-vars, an empty/too-large set, or an empty else all skip the check.
 *
 * Soundness: narrow's contract is "at runtime v ∈ set".  If every value in the
 * set makes some test fire, the else body is unreachable in every execution.
 *
 * Fixpoint monotonicity: the set only ever SHRINKS across rounds, and a proof
 * that holds for a set holds for every subset (each value's proof is unchanged),
 * so an else proven dead never revives — the removal is a monotone dead-span
 * addition and convergence stays `plansEqual`.
 */
function exhaustiveElseSpan(
  arms: ChainArm[],
  elseFrag: AnyNode | undefined,
  env: Map<string, Literal>,
  setEnv: Map<string, Literal[]>,
): Span | undefined {
  const nodes = elseFrag?.nodes ?? [];
  if (nodes.length === 0) return undefined; // no else, or one that renders nothing

  // Exactly one narrowed prop may drive the chain; the cartesian product of two
  // or more sets is out of scope (kept conservative).
  const vars = new Set<string>();
  for (const arm of arms) collectSetVars(arm.test, setEnv, vars);
  if (vars.size !== 1) return undefined;
  const v = [...vars][0]!;
  const set = setEnv.get(v)!;
  if (set.length === 0 || set.length > MAX_EXHAUSTIVE_SET) return undefined;

  // The removal starts where the last arm's consequent ends — the offset of the
  // `{:else}` marker.  When that consequent is EMPTY (`{:else if v==='b'}{:else}…`)
  // it has no end offset to anchor on: `consequentEnd`'s fallback is the block end,
  // which for the last arm is the whole chain's `{/if}` — past the else content, so
  // the span would invert and `s.remove` throws on legal input.  We do not
  // back-scan for the `{:else}` token here (out of scope); bail and keep the else.
  const last = arms[arms.length - 1]!;
  if ((last.consequent?.nodes?.length ?? 0) === 0) return undefined;

  for (const c of set) {
    // env ∪ {v ↦ c}: the plain evaluator treats v as this single literal.
    const perValue = new Map(env);
    perValue.set(v, c);
    const covered = arms.some((a) => {
      const t = evaluate(a.test, perValue);
      return t.known && Boolean(t.value);
    });
    if (!covered) return undefined; // this value reaches the else -> keep it
  }

  // Remove `{:else}` + its content: from the last arm's consequent end (where the
  // `{:else}` marker begins) to the end of the else fragment — the same span
  // anchors {@link deadTail} uses for a removed arm, so no new span math.
  return [consequentEnd(last.consequent, last.block.end), nodes[nodes.length - 1]!.end];
}

/** Collect identifiers in a test expression that name a set-var (a `setEnv` key). */
function collectSetVars(
  test: AnyNode | undefined,
  setEnv: Map<string, Literal[]>,
  out: Set<string>,
): void {
  if (!test) return;
  walk<null>(test, null, {
    Identifier(node) {
      if (node.name && setEnv.has(node.name)) out.add(node.name);
    },
  });
}

/** The two ranges of `span` that fall outside the kept inner `[s, e]`. */
function aroundKept(span: Span, inner: Span | null): Span[] {
  if (!inner) return [span]; // empty consequent -> the whole chain is removed
  const out: Span[] = [];
  if (span[0] < inner[0]) out.push([span[0], inner[0]]);
  if (inner[1] < span[1]) out.push([inner[1], span[1]]);
  return out;
}

/** Source span covered by a fragment's nodes, or `null` if it is empty. */
function fragmentSpan(fragment: AnyNode | undefined): Span | null {
  const nodes = fragment?.nodes ?? [];
  if (nodes.length === 0) return null;
  return [nodes[0]!.start, nodes[nodes.length - 1]!.end];
}

/**
 * Removed ranges for provably-false arms AFTER `from` in a chain whose head we
 * keep.  Each dead arm spans from its own block start up to the next arm's block
 * start (or, for the last arm, up to the end of its consequent) — matching the
 * transform's surgical deletion exactly.
 */
function deadTail(
  arms: ChainArm[],
  truth: ReturnType<typeof evaluateWithSets>[],
  from: number,
): Span[] {
  const removed: Span[] = [];
  for (let i = from + 1; i < arms.length; i++) {
    const t = truth[i]!;
    if (!(t.known && !t.value)) continue; // not provably dead -> keep
    const arm = arms[i]!;
    const nextBlock = arms[i + 1]?.block;
    const end = nextBlock ? nextBlock.start : consequentEnd(arm.consequent, arm.block.end);
    removed.push([arm.block.start, end]);
  }
  return removed;
}

/** End offset of a consequent fragment (its last node), or a fallback. */
export function consequentEnd(fragment: AnyNode | undefined, fallback: number): number {
  const nodes = fragment?.nodes ?? [];
  return nodes.length ? nodes[nodes.length - 1]!.end : fallback;
}

/** Is `node` fully contained in any of the given spans? */
export function inSpans(node: AnyNode, spans: Span[]): boolean {
  return spans.some(([a, b]) => node.start >= a && node.end <= b);
}

/** Where folding a component's `{#if}` chains leaves its source. */
export interface FoldSpans {
  /** Markup that vanishes from the output. */
  dead: Span[];
  /** Collapsed chains: what survives of one is re-emitted in a single edit, so no later
   * edit can reach inside it. */
  reemitted: Span[];
}

/**
 * Compute what a component's plan does to its `{#if}` chains.  `dead` is the SAME predicate the transform uses (both go through {@link decideChain}),
 * so a call site is excluded from a child's prop profile iff the transform would
 * actually delete it (docs §2.1 cascade).
 *
 * We mirror the transform's walk: a chain whose head we keep is recursed into
 * (nested blocks can still fold); a chain we rewrote/collapsed is not, and its
 * span is skipped on later visits via `inSpans`.
 */
export function computeFoldSpans(
  fragment: AnyNode,
  env: Map<string, Literal>,
  setEnv: Map<string, Literal[]>,
): FoldSpans {
  const dead: Span[] = [];
  const reemitted: Span[] = [];
  if (env.size === 0 && setEnv.size === 0) return { dead, reemitted };
  walk<null>(fragment, null, {
    IfBlock(node, { next }) {
      // `elseif` IfBlocks are the continuation of a chain we already own from
      // its head; skip them.  Also skip any block inside a region we removed.
      if (node.elseif || inSpans(node, dead)) return;
      const decision = decideChain(node, env, setEnv);
      for (const r of decision.removed) dead.push(r);
      if (decision.kept) reemitted.push(decision.span);
      if (decision.recurse) next();
    },
  });
  return { dead, reemitted };
}
