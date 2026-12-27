/**
 * Per-file model construction (docs ARCHITECTURE §5/§7): parse one component once
 * and extract everything the whole-program pass and the transform reuse — declared
 * props, reachable inputs, child call sites, shadow/write/debug bindings, script
 * constants, and escaped children. Pure source facts, independent of the fixpoint.
 */
import { parseCached, walk, type AnyNode, type ParseCache, type Root } from './parse.js';
import type { ComponentId, InputFile, Literal, ResolvedEdge } from './ir.js';
import { evaluate, unwrapTsAssertions, type EvalResult } from './eval.js';
import { importSources } from './crawl.js';

/**
 * The set of input names a child component can ever OBSERVE at runtime (reverse
 * analysis).  In runes there is no `$$props`/`$$restProps`, so a
 * component reads an input only through its `$props()` destructure:
 *  - `{ kind: 'names' }` — a clean, rest-free ObjectPattern `$props()` (or no
 *    `$props()` at all, giving the empty set): the child can observe EXACTLY
 *    these declared external names, so a call-site input NOT in the set can
 *    never be seen and is safe to drop;
 *  - `{ kind: 'all' }` — anything we cannot pin down: a `...rest` (captures
 *    undeclared inputs), an Identifier/Array binding (`let p = $props()`),
 *    more than one `$props()` call, `$props()` outside a `let <pat> = …`
 *    declarator, or a component that observes slotted content outside `$props()`
 *    — a legacy `<slot>` element or a `$$slots` read (both legal in runes mode).
 *    Then any input might be observed, so nothing is dropped.
 */
export type ReachableInputs = { kind: 'all' } | { kind: 'names'; names: Set<string> };

/** One declared prop in a `$props()` destructuring. */
export interface PropDecl {
  /** The EXTERNAL prop name — the destructure KEY (`prop` in `prop: alias`).
   * Call sites pass this name, so value sets / dropping key off it. */
  name: string;
  /**
   * The LOCAL binding name the entry introduces in the body — the destructure
   * VALUE (`alias` in `prop: alias`, or the bare name for a shorthand `prop`),
   * or `null` when the entry binds a NESTED pattern (`prop: { x }`) rather than a
   * single identifier.  Body and template references use THIS name, not {@link
   * name}, so folding/substitution must look props up by it (`prop` and its alias
   * `alias` can even be different entities — e.g. a same-named import).  A `null`
   * local is never foldable: there is no single identifier to substitute or drop.
   */
  local: string | null;
  /** The `Property` node inside the `ObjectPattern` (for surgical removal). */
  property: AnyNode;
  /** Default value expression, if `name = <default>`. */
  defaultExpr?: AnyNode | undefined;
}

/** Everything we learn from parsing one component, reused by the transform. */
export interface FileModel {
  id: ComponentId;
  code: string;
  ast: Root;
  /**
   * Tag name a call site renders -> resolved child component id.  Holds every
   * attributable edge into this file: a bare local for a direct `.svelte`
   * default or a simple barrel/named import (`Sub`), and a dotted member for a
   * namespace render (`ns.Sub`).  {@link collectChildCalls} keys `<Tag .../>`
   * sites off this map, so every kind feeds the child's value set.
   */
  imports: Map<string, ComponentId>;
  /** Declared props, or `null` if the component has no `$props()` pattern. */
  props: PropDecl[] | null;
  /** The `let { ... } = $props()` declaration + its pattern, for editing. */
  propsDeclaration?: AnyNode | undefined;
  propsPattern?: AnyNode | undefined;
  hasRestProp: boolean;
  /**
   * The inputs this component can observe.  Drives the reverse pass:
   * a call site of THIS component may drop an input outside {@link
   * ReachableInputs}.  Computed syntactically from the `$props()` shape.
   */
  reachableInputs: ReachableInputs;
  /**
   * EXTERNAL names of props this component DECLARES but never READS (unread
   * declared props): destructured out of a clean `$props()` yet with zero
   * value-position reference to their local binding anywhere in the instance
   * script or template.  Such a
   * prop is invisible to the child, so its call-site attribute is dead and — when
   * safe — the declaration can be dropped.  Source-only (independent of the call
   * sites), so it is computed ONCE here, never inside the fixpoint; the transform
   * gates its use on the component's plan not being bailed.
   */
  unreadDeclaredProps: Set<string>;
  /**
   * Every `<Child .../>` instance THIS component renders, with the child it
   * resolves to and the AST node (so the fixpoint can test whether the site
   * falls inside a dead `{#if}` span of this component — docs §2.1).
   */
  childCalls: ChildCall[];
  /**
   * Names this component binds OUTSIDE the `$props()` pattern — by any declaration,
   * parameter or `catch` in the instance script or a template expression, and by every
   * template-scope binder (`{#each … as ctx, i}`, `{const x = …}`, `{#snippet
   * name(p)}`, `{#await … then v}` / `{:catch e}`, `let:` directives).  A declared prop
   * whose name collides with any of these is a DIFFERENT entity inside that
   * scope, so folding/substituting/dropping it would corrupt the binding (and
   * often produce invalid Svelte).  We therefore never fold such a prop.
   */
  shadowedNames: Set<string>;
  /**
   * Names read where only a bare identifier may stand: a `{@debug …}` argument, or
   * an `export { … }` of the instance.  Substituting a folded literal there is
   * invalid and dropping the prop dangles the reference — we never fold a prop
   * named here.
   */
  pinnedNames: Set<string>;
  /**
   * Names the component WRITES TO — reassigns (`p = …`, `p += …`), mutates with
   * `++`/`--`, destructure-assigns (`({ p } = obj)`), or two-way `bind:`s.  A
   * written prop is not a constant even when every call site passes the same
   * literal: the write changes it at runtime, so folding it would substitute the
   * literal into the write's target (`"a" = …`, `0++`, `bind:value={"a"}`) —
   * invalid Svelte — and, more importantly, silently change what renders after
   * the write.  We never fold such a prop, exactly like a shadowed one.
   */
  writtenNames: Set<string>;
  /**
   * Bindings read IMPLICITLY — through a syntactic position that is not an
   * expression identifier, so neither the read scans nor the fold substitution
   * see an `Identifier(name)` there — keyed by the binding name, with the nodes
   * that read it: a store auto-subscription `$name` (script or template; the
   * identifier is `$name`, the binding read is `name`), a component tag `<name/>`
   * / `<name.Member/>`, and an action / transition / animation directive
   * `use:name` / `transition:` / `in:` / `out:` / `animate:` (its `name` is a
   * string, possibly dotted).  Such a prop is genuinely read, and no literal can
   * be substituted at these positions, so it may only fold when its own fold
   * deletes every one of these nodes (see `pruneImplicitlyReadFolds`).
   */
  implicitReads: Map<string, AnyNode[]>;
  /**
   * Owner-local bindings that are provably a single primitive CONSTANT, keyed by
   * the LOCAL name a forwarded call-site expression references (docs §13.1
   * interprocedural pass-through).  Merged into the owner's fold env so that
   * `<Child {count}/>` — where `count` is an unmutated `let count = $state(0)` or
   * a `const count = 0` — folds in the child exactly as a call-site literal would,
   * feeding BOTH constant fold and value-set narrowing.  A static property of the
   * source (independent of the fixpoint's plans), so it is computed ONCE here.
   * See {@link computeScriptConstEnv} for the (conservative) admission rules.
   */
  scriptConstEnv: ReadonlyMap<string, Literal>;
  /**
   * Resolved ids of CHILD components this file leaks as a value (escape, docs
   * §4.1) — e.g. `<svelte:component this={Child}>`.  `analyze` unions these
   * across the program and bails every escaped component completely, since its
   * prop profile can no longer be observed from `<Child .../>` sites alone.
   */
  escapedComponents: Set<ComponentId>;
  /** The component has a `<style>` and code that edits classes or attributes of a DOM
   * node, so its markup does not say which selectors match (see {@link editsDom}). */
  stylesFromScript: boolean;
  /** Whatever a component, snippet or slot renders may carry a local transition.  Built
   * from this file alone ({@link mayRenderTransition}), then `analyzeInput` makes it a
   * fact of the whole program: that content is written in another place or file. */
  hiddenTransitions: boolean;
  /** Reasons this whole component must be left untouched. */
  bailReasons: string[];
}

/** One `<Child .../>` instance rendered by a component. */
export interface ChildCall {
  childId: ComponentId;
  node: AnyNode;
}

export function buildModelFromInput(
  file: InputFile,
  edges: ResolvedEdge[],
  parseCache?: ParseCache,
): FileModel {
  const { id, code } = file;
  const ast = parseCached(id, code, parseCache);
  // Reconstruct the attribution map from the already-resolved edges (docs §2.1):
  // the engine never resolves.  Every edge kind is attributable — its `local` is
  // the exact tag a call site renders (a bare name for `default-svelte`/`barrel`,
  // a dotted member for `namespace`) — so all of them feed the value sets through
  // `collectChildCalls`.  The Shell already chased barrels/namespaces to the
  // `.svelte` they render, so there is no per-edge resolution or bail left here.
  const imports = new Map<string, ComponentId>();
  for (const edge of edges) imports.set(edge.local, edge.to);
  const bailReasons: string[] = [];

  // svelte:options accessors / customElement -> public props, never touchable.
  walk<null>(ast.fragment, null, {
    SvelteOptions(node, { next }) {
      for (const a of node.attributes ?? []) {
        if (a.type === 'Attribute' && (a.name === 'accessors' || a.name === 'customElement')) {
          bailReasons.push(`<svelte:options ${a.name}>`);
        }
      }
      next();
    },
  });

  let props: PropDecl[] | null = null;
  let propsDeclaration: AnyNode | undefined;
  let propsPattern: AnyNode | undefined;
  let hasRestProp = false;

  // Every imported local name (svelte or not) — needed for escape detection
  // below.  Resolution already happened in the Shell ({@link buildAnalyzeInput});
  // here we only read names off the parse, no IO.
  const importedLocals = new Set<string>();
  // Namespace import locals (`import * as ns`).  If `ns` itself is read as a value
  // the whole namespace object escapes, so every `ns.*` component it could render
  // must bail — `collectEscapedComponents` uses this to do so.
  const namespaceLocals = new Set<string>();
  const instance = ast.instance;
  if (instance) {
    for (const imp of importSources(instance)) {
      importedLocals.add(imp.local);
      if (imp.imported === '*') namespaceLocals.add(imp.local);
    }

    const found = findPropsDeclaration(instance);
    if (found) {
      propsDeclaration = found.declaration;
      propsPattern = found.pattern;
      // `let { x } = $props(), y = 1;` — the `$props()` destructuring is one of
      // several declarators in its statement.  Dropping the now-empty signature
      // removes the whole statement (it has no per-declarator anchor we edit),
      // which would delete the unrelated `y` binding and dangle its template
      // reference.  This is rare; bail the whole component conservatively rather
      // than risk corrupting sibling declarations (docs §4.1: when unsure, leave
      // it).  The empty `dropped` set then also leaves call-site attributes in
      // place.
      if (found.sharesStatement) bailReasons.push('$props() shares a multi-declarator statement');
      props = [];
      for (const p of found.pattern.properties ?? []) {
        if (p.type === 'RestElement') {
          hasRestProp = true;
          continue;
        }
        if (p.type !== 'Property') continue;
        const key = p.key;
        if (key?.type !== 'Identifier' || !key.name) continue;
        // The destructure VALUE is the local binding.  A bare identifier (`prop`
        // shorthand, or `prop: alias`) binds that one name; an `AssignmentPattern`
        // (`prop = d` / `prop: alias = d`) binds its LEFT and carries the default;
        // anything else (a nested Object/Array pattern, with or without default)
        // binds no single identifier, so `local` is `null` and the prop is never
        // foldable.
        const value = p.value as AnyNode | undefined;
        let local: string | null = null;
        let defaultExpr: AnyNode | undefined;
        if (value?.type === 'Identifier') {
          local = value.name ?? null;
        } else if (value?.type === 'AssignmentPattern') {
          defaultExpr = value.right;
          if (value.left?.type === 'Identifier') local = value.left.name ?? null;
        }
        props.push({ name: key.name, local, property: p, defaultExpr });
      }
    }
  }

  const reachableInputs = computeReachableInputs(
    instance,
    props,
    hasRestProp,
    propsPattern,
    usesLegacySlotInputs(ast),
  );
  const childCalls = collectChildCalls(ast, imports);
  const { shadowedNames, pinnedNames, writtenNames } = collectBindings(ast);
  const implicitReads = collectImplicitReads(ast);
  const unreadDeclaredProps = computeUnreadDeclaredProps(
    ast,
    instance,
    props,
    propsPattern,
    shadowedNames,
    pinnedNames,
    writtenNames,
    implicitReads,
  );
  const scriptConstEnv = computeScriptConstEnv(
    ast,
    instance,
    ast.module,
    propsDeclaration,
    writtenNames,
  );

  // Escape detection (docs §4.1): an imported component referenced as a *value*
  // (most notably `<svelte:component this={X}>`, but also assigned / passed /
  // stored) leaks to a use we cannot follow, so its prop profile is incomplete.
  // We surface that to the OWNING component of the escaped child via
  // `escapedComponents`; `analyze` turns it into a complete bail for that child.
  const escapedComponents = collectEscapedComponents(ast, imports, importedLocals, namespaceLocals);

  return {
    id,
    code,
    ast,
    imports,
    props,
    propsDeclaration,
    propsPattern,
    hasRestProp,
    reachableInputs,
    unreadDeclaredProps,
    childCalls,
    shadowedNames,
    pinnedNames,
    writtenNames,
    implicitReads,
    scriptConstEnv,
    escapedComponents,
    stylesFromScript: ast.css != null && editsDom(ast, propsPattern),
    hiddenTransitions: mayRenderTransition(ast, imports, shadowedNames),
    bailReasons,
  };
}

/**
 * EXTERNAL names of props DECLARED but never READ.  A declared prop
 * `p` (local binding `l`) is unread when NO value-position reference to `l`
 * survives anywhere in the instance script or template — reusing the escape
 * scan's own `isValueUse` + `isTypeOnlyNode` prune, so TS type positions (erased
 * at compile) do not count as reads.  Its own declaration positions in the
 * `$props()` pattern are excluded, but default expressions ARE scanned (a `{ a, b
 * = a }` reads `a`).  Conservative — a prop is treated as read (kept) when:
 *  - the `$props()` shape is not a clean single-call ObjectPattern (a non-object
 *    binding, or a SECOND `$props()` call whose alias could re-read it via
 *    member access we do not track), or
 *  - it binds a nested pattern (no single local identifier), or
 *  - its local is shadowed / written / pinned to an identifier ({@link
 *    isFoldBlockedName}), where the reference's identity is ambiguous, or
 *  - its local is read implicitly ({@link FileModel.implicitReads}).
 * A `style:NAME` shorthand directive reads `NAME` too; it carries no identifier
 * node (its `value` is the `true` marker), so the scan matches it by name.
 */
function computeUnreadDeclaredProps(
  ast: Root,
  instance: AnyNode | null | undefined,
  props: PropDecl[] | null,
  propsPattern: AnyNode | undefined,
  shadowedNames: Set<string>,
  pinnedNames: Set<string>,
  writtenNames: Set<string>,
  implicitReads: Map<string, AnyNode[]>,
): Set<string> {
  if (!instance || !props || props.length === 0) return new Set();
  // A second `$props()` call can alias the props object (`const all = $props()`)
  // and read a prop via `all.p`, which the local-name scan below cannot see — so
  // only a single, clean `$props()` call is eligible.  A `...rest` is fine: it
  // never captures a DECLARED prop, so it cannot re-expose one we drop.
  if (countPropsCalls(instance) !== 1) return new Set();

  const externalByLocal = new Map<string, string>();
  for (const decl of props) {
    if (decl.local === null) continue; // nested pattern: no single identifier
    if (
      shadowedNames.has(decl.local) ||
      pinnedNames.has(decl.local) ||
      writtenNames.has(decl.local) ||
      implicitReads.has(decl.local)
    )
      continue;
    externalByLocal.set(decl.local, decl.name);
  }
  if (externalByLocal.size === 0) return new Set();

  // The identifier nodes that are DECLARATIONS in the `$props()` pattern (each
  // property's key and its local binding), so the scan below does not count them
  // as reads.  Default expressions are NOT excluded — they are real reads.
  const declIdents = new Set<AnyNode>();
  for (const p of propsPattern?.properties ?? []) {
    if (p.type !== 'Property') continue;
    if (p.key) declIdents.add(p.key);
    const value = p.value as AnyNode | undefined;
    if (value?.type === 'Identifier') declIdents.add(value);
    else if (value?.type === 'AssignmentPattern' && value.left?.type === 'Identifier')
      declIdents.add(value.left);
  }

  const readLocals = new Set<string>();
  const scan = (root: AnyNode | null | undefined): void => {
    if (!root) return;
    walk<{ parent: AnyNode | null }>(
      root,
      { parent: null },
      {
        _(node, { state, next }) {
          if (isTypeOnlyNode(node)) return; // TS type positions are erased, never reads
          if (
            node.type === 'StyleDirective' &&
            node.value === true &&
            node.name &&
            externalByLocal.has(node.name)
          ) {
            readLocals.add(node.name);
          } else if (
            node.type === 'Identifier' &&
            node.name &&
            externalByLocal.has(node.name) &&
            !declIdents.has(node) &&
            isValueUse(node, state.parent)
          ) {
            readLocals.add(node.name);
          }
          next({ parent: node });
        },
      },
    );
  };
  scan(instance);
  scan(ast.fragment);

  const unread = new Set<string>();
  for (const [local, name] of externalByLocal) {
    if (!readLocals.has(local)) unread.add(name);
  }
  return unread;
}

/** Directives whose `name` is a reference to a binding (`use:action`), not a
 * property / event / class name. */
const REFERENCE_DIRECTIVES = new Set(['UseDirective', 'TransitionDirective', 'AnimateDirective']);

/** {@link FileModel.implicitReads}: every binding read through a non-identifier
 * position, over the instance script and the template. */
function collectImplicitReads(ast: Root): Map<string, AnyNode[]> {
  const reads = new Map<string, AnyNode[]>();
  const add = (name: string, node: AnyNode): void => {
    const nodes = reads.get(name);
    if (nodes) nodes.push(node);
    else reads.set(name, [node]);
  };
  const scan = (root: AnyNode | null | undefined): void => {
    if (!root) return;
    walk<{ parent: AnyNode | null }>(
      root,
      { parent: null },
      {
        _(node, { state, next }) {
          if (isTypeOnlyNode(node)) return; // TS type positions are erased, never reads
          if (
            node.type === 'Identifier' &&
            node.name?.startsWith('$') &&
            isValueUse(node, state.parent)
          ) {
            // In runes mode `$name` subscribes to the binding `name` — even when
            // `$name` is also a rune (`$state` with a `state` prop is a store read,
            // per the compiler's `store_rune_conflict`).  `$$props`-style names map
            // to a `$`-prefixed binding no prop can declare, so they never match.
            add(node.name.slice(1), node);
          } else if (
            (node.type === 'Component' || REFERENCE_DIRECTIVES.has(node.type)) &&
            node.name
          ) {
            add(node.name.split('.')[0]!, node); // `ns.Child` reads `ns`
          }
          next({ parent: node });
        },
      },
    );
  };
  scan(ast.instance);
  scan(ast.fragment);
  return reads;
}

/**
 * Owner-local, provably-constant primitive bindings, keyed by the LOCAL name a
 * forwarded call-site expression references (docs §13.1 interprocedural
 * pass-through).  Walks the module then the instance `<script>`'s TOP-LEVEL
 * declarations in order, extending the env sequentially so `const a = 1; const b
 * = a + 1;` both resolve.  Every rule is conservative for soundness — a binding
 * is admitted ONLY when its identifier definitely denotes one constant primitive
 * at every call site:
 *  - `const x = <expr>` / `let|var x = <expr>` whose `<expr>` constant-evaluates
 *    against the env built so far;
 *  - `$state(<arg>)` / `$state.raw(<arg>)` are unwrapped to `<arg>` (a bare
 *    `$state()` is `undefined`): the reactive wrapper does not change the value a
 *    never-written binding forwards.  `$derived` / `$props` / any OTHER rune is
 *    not unwrapped, so its `CallExpression` never constant-evaluates and is
 *    skipped (out of scope);
 *  - primitives only — the `Literal` domain excludes object/array initializers,
 *    so deep mutation through a `$state` proxy can never be folded away;
 *  - the name is NEVER written (reassigned / `++` / destructure-assigned /
 *    `bind:`), tested against {@link writtenNames} extended with module-internal
 *    writes (docs §4.1: a written binding is not a constant);
 *  - the name is bound EXACTLY ONCE across the whole file (its own top-level
 *    declarator).  A name a template binder (`{#each as}`, snippet param, …) or a
 *    nested/duplicate scope also binds is a DIFFERENT entity at some call site,
 *    and call-site evaluation ({@link evaluate}) is scope-blind, so folding it
 *    could read the wrong entity there (docs §4.1 shadowing; the same soundness
 *    argument as {@link isFoldBlockedName}, but on the owner's OWN bindings — for
 *    which the file-wide `shadowedNames` cannot be reused: it already contains
 *    every top-level script declaration, so it would reject every candidate);
 *  - exported bindings (`export const x`) are excluded — they are wrapped in an
 *    `ExportNamedDeclaration`, not a bare `VariableDeclaration`, so the top-level
 *    scan below skips them; like an escaped component they are reachable from
 *    outside the analyzed graph.
 */
function computeScriptConstEnv(
  ast: Root,
  instance: AnyNode | null | undefined,
  moduleScript: AnyNode | null | undefined,
  propsDeclaration: AnyNode | undefined,
  writtenNames: Set<string>,
): Map<string, Literal> {
  const env = new Map<string, Literal>();

  // A name is admissible only if bound EXACTLY ONCE anywhere in the file, so no
  // template binder or nested scope can shadow it at a call site.
  const bindingCounts = new Map<string, number>();
  countBindingNames(moduleScript?.content, bindingCounts);
  countBindingNames(instance?.content, bindingCounts);
  countBindingNames(ast.fragment, bindingCounts);

  // `writtenNames` (from collectBindings) scans the instance script and
  // the template but NOT the module script, so a module-internal write
  // (`<script module>let n = 0; function inc(){ n++ }</script>`) would be missed.
  // Close that gap here before admitting any module-level binding.
  const written = new Set(writtenNames);
  if (moduleScript) {
    walk<null>(moduleScript, null, {
      _(node, { next }) {
        addWrittenNames(node, written);
        next();
      },
    });
  }

  // Module script runs before the instance and its bindings are visible to it,
  // so extend module-first, then instance, each in declaration order.
  for (const program of [moduleScript?.content, instance?.content]) {
    for (const stmt of program?.body ?? []) {
      // Only a bare `VariableDeclaration`; an `export const` is wrapped in an
      // `ExportNamedDeclaration` and is deliberately excluded (see doc comment).
      if (stmt.type !== 'VariableDeclaration' || stmt === propsDeclaration) continue;
      for (const decl of stmt.declarations ?? []) {
        // A single-identifier binding only: a destructuring `const { a } = …`
        // has no one primitive name to key, so it never folds.
        if (decl.id?.type !== 'Identifier' || !decl.id.name) continue;
        const name = decl.id.name;
        if (written.has(name) || bindingCounts.get(name) !== 1) continue;
        const value = evalDeclaratorValue(decl.init, env);
        if (value.known) env.set(name, value.value);
      }
    }
  }
  return env;
}

/**
 * Constant value of a declarator initializer for {@link computeScriptConstEnv},
 * unwrapping the two runes whose argument IS the value a never-written binding
 * holds: `$state(<arg>)` / `$state.raw(<arg>)` (a bare `$state()` /
 * `$state.raw()` is `undefined`).  Any other initializer — including every other
 * rune call — is evaluated verbatim, so a non-value rune simply falls to unknown.
 */
function evalDeclaratorValue(
  init: AnyNode | undefined,
  env: ReadonlyMap<string, Literal>,
): EvalResult {
  // `const x = $state(0) as T` wraps the rune in a `TSAsExpression`; erase the
  // (runtime-transparent) assertion first so the `$state`/`$state.raw` unwrap
  // below and `evaluate` both see the real initializer, same as a parser that
  // strips the assertion would.
  init = unwrapTsAssertions(init) ?? undefined;
  if (isStateRuneCall(init)) {
    const arg = init?.arguments?.[0];
    if (arg == null) return { known: true, value: undefined }; // bare `$state()` -> undefined
    return evaluate(arg, env);
  }
  return evaluate(init, env);
}

/**
 * `$state(...)` or `$state.raw(...)` — the two runes whose sole argument is the
 * plain value a never-written binding evaluates to.  `$state.snapshot`,
 * `$derived`, `$props`, `$bindable`, etc. are intentionally NOT matched: they are
 * not value-preserving wrappers, so they must stay unknown.
 */
function isStateRuneCall(node: AnyNode | undefined): boolean {
  if (node?.type !== 'CallExpression') return false;
  const callee = node.callee;
  if (callee?.type === 'Identifier') return callee.name === '$state';
  return (
    callee?.type === 'MemberExpression' &&
    callee.computed !== true &&
    callee.object?.type === 'Identifier' &&
    callee.object.name === '$state' &&
    callee.property?.type === 'Identifier' &&
    callee.property.name === 'raw'
  );
}

/**
 * Increment `counts` for every name a binding introduces in `root` (a `<script>`
 * Program or the template fragment), by {@link addBoundNames}.  A name whose total
 * count exceeds one is bound in more than one place — a nested/duplicate
 * declaration or a template binder — so it is shadowed at some scope and is
 * disqualified from {@link computeScriptConstEnv}.
 */
function countBindingNames(root: AnyNode | null | undefined, counts: Map<string, number>): void {
  if (!root) return;
  walk<null>(root, null, {
    _(node, { next }) {
      const names = new Set<string>();
      addBoundNames(node, names);
      for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
      next();
    },
  });
}

/**
 * Collect, over the instance script and the template, every name bound outside the
 * `$props()` pattern (so a same-named prop is a different entity there), every name read
 * where only an identifier may stand, and every name written.  Scopes are not modelled:
 * a name bound ANYWHERE is treated as rebound everywhere, which only costs a fold.
 */
function collectBindings(ast: Root): {
  shadowedNames: Set<string>;
  pinnedNames: Set<string>;
  writtenNames: Set<string>;
} {
  const shadowedNames = new Set<string>();
  const pinnedNames = new Set<string>();
  const writtenNames = new Set<string>();
  for (const root of [ast.instance, ast.fragment]) {
    if (!root) continue;
    walk<null>(root, null, {
      _(node, { next }) {
        // The `$props()` pattern is the one declaration left out: its names are the props.
        if (node.type !== 'VariableDeclarator' || !isPropsPattern(node))
          addBoundNames(node, shadowedNames);
        addWrittenNames(node, writtenNames);
        addPinnedNames(node, pinnedNames);
        next();
      },
    });
  }
  return { shadowedNames, pinnedNames, writtenNames };
}

/**
 * Add the names `node` itself binds to `out`; the declarations nested in it are nodes of
 * their own (`{@const}` and `{const}` hold a `VariableDeclaration`).
 */
function addBoundNames(node: AnyNode, out: Set<string>): void {
  switch (node.type) {
    case 'VariableDeclarator':
      addPatternNames(node.id, out);
      return;
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
    case 'TSDeclareFunction':
    case 'TSDeclareMethod':
      addPatternNames(node.id, out);
      for (const param of node.params ?? []) addPatternNames(param, out);
      return;
    case 'ClassDeclaration':
    case 'ClassExpression':
      addPatternNames(node.id, out);
      return;
    case 'CatchClause':
      addPatternNames(node.param, out);
      return;
    case 'EachBlock':
      addPatternNames(node.context, out);
      if (typeof node.index === 'string') out.add(node.index);
      return;
    case 'SnippetBlock':
      addPatternNames(node.expression, out);
      for (const param of node.parameters ?? []) addPatternNames(param, out);
      return;
    case 'AwaitBlock':
      addPatternNames(node.value as AnyNode | undefined, out);
      addPatternNames(node.error, out);
      return;
    case 'LetDirective':
      // `let:foo` binds `foo`; `let:foo={pattern}` binds the pattern's names instead.
      if (node.expression) addPatternNames(node.expression, out);
      else if (node.name) out.add(node.name);
      return;
  }
}

/** Add the names `node` reads where only a bare identifier may stand to `out`. */
function addPinnedNames(node: AnyNode, out: Set<string>): void {
  if (node.type === 'DebugTag') {
    for (const ident of node.identifiers ?? []) addPatternNames(ident, out);
  } else if (node.type === 'ExportSpecifier') {
    addPatternNames(node.local, out);
  }
}

/**
 * Add the names `node` WRITES to `out`: an assignment or update, a `bind:`, or the head
 * of a `for (p of …)` that declares nothing.  A MemberExpression target (`o.x = …`,
 * `bind:value={o.x}`) is an object mutation, not a scalar-prop rebind, so
 * {@link addPatternNames} skips it, matching the fold targets this guard protects.
 */
function addWrittenNames(node: AnyNode, out: Set<string>): void {
  switch (node.type) {
    case 'AssignmentExpression':
      addPatternNames(node.left, out);
      return;
    case 'UpdateExpression':
      addPatternNames(node.argument, out);
      return;
    case 'ForOfStatement':
    case 'ForInStatement':
      // A `VariableDeclaration` head is no pattern: its declarators bind, not write.
      addPatternNames(node.left, out);
      return;
    case 'BindDirective':
      addPatternNames(node.expression, out);
      return;
  }
}

/** Members through which code reaches the attributes and classes of a DOM node. */
const DOM_EDITS = new Set([
  'classList',
  'className',
  'setAttribute',
  'removeAttribute',
  'toggleAttribute',
  'dataset',
]);

/**
 * Whether any code of the component reads a {@link DOM_EDITS} member, off any object:
 * nothing here knows which values are DOM nodes.
 */
function editsDom(ast: Root, propsPattern: AnyNode | undefined): boolean {
  let found = false;
  const isEdit = (key: AnyNode | undefined, computed: boolean | undefined): boolean => {
    const name = computed ? undefined : key?.name;
    return DOM_EDITS.has(name ?? (typeof key?.value === 'string' ? key.value : ''));
  };
  for (const root of [ast.module, ast.instance, ast.fragment]) {
    if (!root || found) continue;
    walk<null>(root, null, {
      _(node, { next, stop }) {
        if (
          (node.type === 'MemberExpression' && isEdit(node.property, node.computed)) ||
          // `let { className } = $props()` names a prop, not a member of a node.
          (node.type === 'ObjectPattern' &&
            node !== propsPattern &&
            node.properties?.some((p) => p.type === 'Property' && isEdit(p.key, p.computed)))
        ) {
          found = true;
          stop();
          return;
        }
        next();
      },
    });
  }
  return found;
}

/**
 * Add every identifier bound by a (possibly destructuring) pattern to `out`.
 * Handles bare identifiers, object/array destructuring, defaults and rest.  Svelte
 * parses the pattern of `let:item={{ a }}` as an EXPRESSION, hence those node types.
 */
function addPatternNames(pattern: AnyNode | null | undefined, out: Set<string>): void {
  // A non-null-asserted assignment target keeps its `TSNonNullExpression` wrapper
  // in every position but a bare `x = …` LHS — `x! += 1`, `[x!] = a`, `({k: x!} =
  // o)` — so peel it here (the one choke point every pattern position recurses
  // through) to count the write against the bare name.
  pattern = unwrapTsAssertions(pattern) ?? undefined;
  if (!pattern) return;
  switch (pattern.type) {
    case 'Identifier':
      if (pattern.name) out.add(pattern.name);
      return;
    case 'ObjectPattern':
    case 'ObjectExpression':
      for (const prop of pattern.properties ?? []) {
        // `{ a }` / `{ a: b }` — the binding is the property *value*.
        if (prop.type === 'Property') addPatternNames((prop.value as AnyNode) ?? prop.key, out);
        else addPatternNames(prop, out);
      }
      return;
    case 'ArrayPattern':
    case 'ArrayExpression':
      for (const el of pattern.elements ?? []) addPatternNames(el, out);
      return;
    case 'AssignmentPattern':
      addPatternNames(pattern.left, out);
      return;
    case 'RestElement':
    case 'SpreadElement':
      addPatternNames(pattern.argument, out);
      return;
    case 'TSParameterProperty':
      addPatternNames(pattern.parameter, out);
      return;
    default:
      return;
  }
}

/**
 * Imported component ids that ESCAPE — referenced as a value rather than only as
 * a `<Comp .../>` element name.  The dominant case is `<svelte:component
 * this={X}>`, where `X` is an ordinary identifier read of the import; once a
 * component leaks like this we can no longer see all the props it receives, so
 * the owner reports it and `analyze` bails the child completely (docs §4.1).
 *
 * We only flag a NAME we resolved to a `.svelte` import.  Normal `<X .../>`
 * usage parses as a `Component` whose `name` is a string (not an Identifier
 * node), so it never counts as an escape.
 */
function collectEscapedComponents(
  ast: Root,
  imports: Map<string, ComponentId>,
  importedLocals: Set<string>,
  namespaceLocals: Set<string>,
): Set<ComponentId> {
  const escaped = new Set<ComponentId>();
  const flag = (name: string | undefined) => {
    if (!name) return;
    const childId = imports.get(name);
    if (childId) escaped.add(childId);
    // A namespace object (`import * as ns`) read as a value can render any of its
    // members dynamically (`const C = ns.X; <svelte:component this={C}/>`), so
    // every `ns.*` component we resolved must bail too.
    if (namespaceLocals.has(name)) {
      for (const [local, id] of imports) if (local.startsWith(`${name}.`)) escaped.add(id);
    }
  };

  walk<{ parent: AnyNode | null }>(
    ast.fragment,
    { parent: null },
    {
      _(node, { state, next }) {
        // Type-only subtrees are erased at compile — never a runtime escape.
        if (isTypeOnlyNode(node)) return;
        if (
          node.type === 'Identifier' &&
          node.name &&
          importedLocals.has(node.name) &&
          isValueUse(node, state.parent)
        ) {
          flag(node.name);
        }
        next({ parent: node });
      },
    },
  );

  // The instance script can also leak a component as a value (assign to a var,
  // push into an array, pass to a function, store in a `$state`, etc.).
  if (ast.instance) {
    walk<{ parent: AnyNode | null }>(
      ast.instance,
      { parent: null },
      {
        _(node, { state, next }) {
          // Skip TS type positions: an identifier in `ComponentProps<typeof X>`
          // or `: Props` is type-level (erased at compile), not a value read, so
          // descending would falsely flag the component as escaped.
          if (isTypeOnlyNode(node)) return;
          if (
            node.type === 'Identifier' &&
            node.name &&
            (imports.has(node.name) || namespaceLocals.has(node.name)) &&
            isValueUse(node, state.parent)
          ) {
            flag(node.name);
          }
          next({ parent: node });
        },
      },
    );
  }

  return escaped;
}

/**
 * A TS type-only subtree the escape walk must NOT descend into: every `TSType*`
 * node (type annotations, type references/queries, type-argument and
 * type-parameter lists, …) plus `interface` declarations.  Identifiers inside
 * them — e.g. `Button` in `ComponentProps<typeof Button>['pattern']`, or `Props`
 * in `: Props` — are type-level, erased at compile, never runtime value reads, so
 * descending would falsely flag the component as escaped and bail it whole.
 *
 * `TSAsExpression` / `TSSatisfiesExpression` / `TSNonNullExpression` /
 * `TSInstantiationExpression` are deliberately NOT pruned: they wrap a real
 * runtime expression (`Button as T` IS a value use of `Button`), and their own
 * type child is itself a `TSType*` node this prunes.
 */
export function isTypeOnlyNode(node: AnyNode): boolean {
  return (
    typeof node.type === 'string' &&
    (node.type.startsWith('TSType') || node.type === 'TSInterfaceDeclaration')
  );
}

/**
 * Is this Identifier used as a runtime *value* (so a component name here would
 * escape)?  Property keys, member names, import specifier slots and the exported name
 * of an export specifier are not value reads; everything else conservatively counts as
 * one — `export { X }` included, which hands `X` to whoever holds the instance.
 */
export function isValueUse(node: AnyNode, parent: AnyNode | null): boolean {
  if (!parent) return false;
  if (parent.type === 'MemberExpression' && parent.property === node && !parent.computed)
    return false;
  if (
    parent.type === 'Property' &&
    parent.key === node &&
    !parent.computed &&
    parent.shorthand !== true
  )
    return false;
  if (parent.type === 'ExportSpecifier') return parent.local === node;
  return !IMPORT_SPECIFIERS.has(parent.type);
}

const IMPORT_SPECIFIERS = new Set([
  'ImportSpecifier',
  'ImportDefaultSpecifier',
  'ImportNamespaceSpecifier',
]);

/** Is this a transition that only plays with the block it belongs to? */
export function isLocalTransition(node: AnyNode): boolean {
  return node.type === 'TransitionDirective' && !node.modifiers?.includes('global');
}

/**
 * Does this file hold a local transition, or a tag that names no `.svelte` of the graph
 * for certain, whose component may hold one unseen?  `<svelte:component>` is not counted:
 * what it renders is normally a component of the graph, counted where it is written, and
 * one use would keep blocks all over the program.
 */
function mayRenderTransition(
  ast: Root,
  imports: Map<string, ComponentId>,
  shadowedNames: Set<string>,
): boolean {
  let found = false;
  walk<null>(ast.fragment, null, {
    _(node, { next, stop }) {
      if (
        isLocalTransition(node) ||
        (node.type === 'Component' &&
          (!imports.has(node.name!) || shadowedNames.has(node.name!.split('.')[0]!)))
      ) {
        found = true;
        stop();
        return;
      }
      next();
    },
  });
  return found;
}

/** Every `<Child .../>` this component renders, paired with its resolved id. */
function collectChildCalls(ast: Root, imports: Map<string, ComponentId>): ChildCall[] {
  const calls: ChildCall[] = [];
  walk<null>(ast.fragment, null, {
    Component(node, { next }) {
      const childId = node.name ? imports.get(node.name) : undefined;
      if (childId) calls.push({ childId, node });
      next();
    },
  });
  return calls;
}

/**
 * Derive the child's {@link ReachableInputs} from its `$props()` shape.
 * `props`/`hasRestProp` come from {@link findPropsDeclaration}, which
 * matches only a clean top-level ObjectPattern `$props()`; we additionally count
 * ALL `$props()` calls so that a second call, a non-ObjectPattern binding, or a
 * call outside a declarator falls back to ALL (any input might be observed).
 *
 * `$props.id()` (a member call) is NOT a `$props()` call — the props object never
 * leaks through it — so it does not count and does not affect the result.
 */
function computeReachableInputs(
  instance: AnyNode | null | undefined,
  props: PropDecl[] | null,
  hasRestProp: boolean,
  propsPattern: AnyNode | undefined,
  usesSlotInputs: boolean,
): ReachableInputs {
  // A legacy `<slot>` (or a bare `$$slots` read) observes slotted content —
  // inputs that arrive OUTSIDE `$props()` (in Svelte 5 terms, the synthetic
  // `children` input and named-slot / `let:` inputs a call site supplies as body
  // content).  The `$props()` shape cannot model them, so the reverse pass must
  // treat every input as observable, or it would delete the slot-carrying body at
  // each call site.  This holds whether or not an instance script exists.
  if (usesSlotInputs) return { kind: 'all' };
  // No instance script -> no `$props()` -> the component reads no input at all.
  if (!instance) return { kind: 'names', names: new Set() };
  const propsCalls = countPropsCalls(instance);
  if (propsCalls === 0) return { kind: 'names', names: new Set() };
  // A single clean ObjectPattern `$props()` is exactly the case where
  // `findPropsDeclaration` populated `props` (rest-free): its declared external
  // KEY names are what a call site passes, so those are the reachable inputs.
  // Everything else (rest, >1 call, non-ObjectPattern / nested binding) is ALL.
  if (propsCalls !== 1 || hasRestProp || props === null) return { kind: 'all' };
  // Any property whose external name we could NOT statically capture (a
  // string-literal key `{ 'aria-label': label }`, or a computed key `{ [k]: v }`)
  // is a prop the child DOES read but that is absent from `props`, so its call-site
  // attribute would be wrongly droppable.  Fall back to ALL when one is present.
  if (hasUnrepresentableKey(propsPattern)) return { kind: 'all' };
  return { kind: 'names', names: new Set(props.map((p) => p.name)) };
}

/** True when the component observes slotted content outside `$props()`: a legacy
 * `<slot>` element, or a read of the `$$slots` identifier (legal in runes mode,
 * unlike `$$props`/`$$restProps`).  Either signal means {@link
 * computeReachableInputs} cannot model the inputs and must fall back to ALL.
 * `$$slots` can appear in the instance script OR a template expression
 * (`{#if $$slots.default}`), so both trees are scanned; its `$$` prefix cannot be
 * a user binding, so no shadowing check is needed. */
function usesLegacySlotInputs(ast: Root): boolean {
  return (
    nodeSignalsSlotInputs(ast.fragment) || (!!ast.instance && nodeSignalsSlotInputs(ast.instance))
  );
}

function nodeSignalsSlotInputs(root: AnyNode): boolean {
  let found = false;
  walk<null>(root, null, {
    SlotElement(_node, { stop }) {
      found = true;
      stop();
    },
    Identifier(node, { stop }) {
      if (node.name === '$$slots') {
        found = true;
        stop();
      }
    },
  });
  return found;
}

/** True when a `$props()` ObjectPattern binds a prop whose external name is not a
 * plain identifier (a string-literal or computed key), so {@link declared_props}
 * did not capture it. */
export function hasUnrepresentableKey(pattern: AnyNode | undefined): boolean {
  for (const p of pattern?.properties ?? []) {
    if (p.type === 'RestElement') continue; // handled via hasRestProp
    if (p.type !== 'Property') return true; // unexpected shape -> conservative ALL
    if (p.computed === true || p.key?.type !== 'Identifier' || !p.key.name) return true;
  }
  return false;
}

/** Count `$props()` calls (callee is the bare `$props` identifier) in the
 * instance script.  More than one means the reachable-input set cannot be pinned
 * to a single destructure, so the reverse pass bails (ALL). */
function countPropsCalls(instance: AnyNode): number {
  let count = 0;
  walk<null>(instance, null, {
    CallExpression(node, { next }) {
      if (node.callee?.type === 'Identifier' && node.callee.name === '$props') count++;
      next();
    },
  });
  return count;
}

function findPropsDeclaration(instance: AnyNode): {
  declaration: AnyNode;
  pattern: AnyNode;
  /** True when `$props()` is not the SOLE declarator of its statement, e.g.
   * `let { x } = $props(), y = 1;` — dropping the now-empty signature removes
   * the whole statement and takes the unrelated `y` binding with it. */
  sharesStatement: boolean;
} | null {
  const program = instance.content;
  for (const stmt of program?.body ?? []) {
    if (stmt.type !== 'VariableDeclaration') continue;
    for (const decl of stmt.declarations ?? []) {
      if (isPropsPattern(decl)) {
        return {
          declaration: stmt,
          pattern: decl.id!,
          sharesStatement: (stmt.declarations?.length ?? 1) > 1,
        };
      }
    }
  }
  return null;
}

/** Is this declarator `{ … } = $props()`? */
function isPropsPattern({ id, init }: AnyNode): boolean {
  return (
    id?.type === 'ObjectPattern' &&
    init?.type === 'CallExpression' &&
    init.callee?.type === 'Identifier' &&
    init.callee.name === '$props'
  );
}
