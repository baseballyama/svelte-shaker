//! Single-component analysis: declared props, fold-blocking bindings, the
//! `<svelte:options>` bail, rendered child calls, and escaped components.

use serde_json::Value;
use hashbrown::{HashMap, HashSet};

use crate::ast::*;
use crate::eval::{evaluate, Env, Literal};
use crate::props::{count_props_calls, is_props_pattern, PropsInfo};

/// Imported components LEAKED as a value bail reason (analyze.ts §4.1).
pub(crate) const ESCAPE_REASON: &str = "escapes as value (e.g. <svelte:component this={X}>)";

/// Bail reason for a component the JS revert cascade force-bails because its
/// emitted source failed to re-parse (index.ts `REVERT_REASON`).
pub(crate) const REVERT_REASON: &str = "reverted: transform emitted unparseable source";

/// Bail reason for a component with a consumer OUTSIDE the analyzed `.svelte`
/// graph — a call site in a non-`.svelte` module the crawl cannot parse, or a
/// user-declared `preserve` (analyze.ts §4.2, `AnalyzeInput.escaped`).  Kept
/// byte-identical to the TS engine's `MODULE_ESCAPE_REASON` so the two engines
/// agree.
pub(crate) const MODULE_ESCAPE_REASON: &str = "has a consumer outside the analyzed .svelte graph";

/// Bail reason of a component whose `<style>` sits next to DOM code (analyze.ts
/// `DOM_STYLE_REASON`).
pub(crate) const DOM_STYLE_REASON: &str = "has a <style> and a script that changes classes or attributes";

/// Bail reason of a component whose tag may denote another one (analyze.ts
/// `REBOUND_TAG_REASON`).
pub(crate) const REBOUND_TAG_REASON: &str = "is rendered under a name its owner binds again";

/// The names [`template_bindings_ir`] collects, in the order it returns them.
#[derive(Default)]
struct Bindings {
    shadowed: Vec<String>,
    pinned: Vec<String>,
    written: Vec<String>,
}

impl Bindings {
    fn visit(&mut self, node: &Value) {
        // The `$props()` pattern is the one declaration left out: its names are the props.
        if type_of(node) != Some("VariableDeclarator") || !is_props_pattern(node) {
            add_bound_names(node, &mut self.shadowed);
        }
        add_written_names(node, &mut self.written);
        add_pinned_names(node, &mut self.pinned);
    }

    fn into_tuple(self) -> (Vec<String>, Vec<String>, Vec<String>) {
        (self.shadowed, self.pinned, self.written)
    }
}

/// Over the instance script and the template: names bound OUTSIDE the `$props()` pattern
/// (a same-named prop is a different entity there, so it must never be folded), names
/// read where only an identifier may stand, and names the component WRITES TO. Scopes
/// are not modelled: a name bound ANYWHERE is treated as rebound everywhere, which only
/// costs a fold. Mirrors `collectBindings` in model.ts.
#[cfg(test)]
pub(crate) fn template_bindings(ast: &Value) -> (Vec<String>, Vec<String>, Vec<String>) {
    let mut names = Bindings::default();
    walk(get(ast, "instance"), &mut |node| names.visit(node));
    walk(get(ast, "fragment"), &mut |node| names.visit(node));
    names.into_tuple()
}

/// IR-consuming `template_bindings`. The instance-script pass stays a Value walk (JS
/// analysis is out of the IR's scope). The TEMPLATE pass walks the typed IR for the
/// template binders / `{@debug}`, and delegates every embedded expression Value to the
/// same per-node visitor, so whatever embedded JS (event handlers, `{expr}`, tests,
/// declaration tags) binds or writes is still found (the fallback invariant). `bind:` is
/// reproduced explicitly since the IR carries it as a typed attribute, not as a walked
/// node. Pinned byte-for-byte to `template_bindings` by the shake corpus.
pub(crate) fn template_bindings_ir(ast: &Value, root: &crate::ir::Root) -> (Vec<String>, Vec<String>, Vec<String>) {
    use crate::ir;
    let mut names = Bindings::default();
    walk(get(ast, "instance"), &mut |node| names.visit(node));

    ir::walk(&root.fragment, &mut |node| {
        match node {
            ir::Node::EachBlock(b) => {
                if let Some(ctx) = &b.context {
                    add_pattern_names(ctx, &mut names.shadowed);
                }
                if let Some(i) = &b.index {
                    push_unique(&mut names.shadowed, i);
                }
            }
            ir::Node::SnippetBlock(b) => {
                add_pattern_names(&b.expression, &mut names.shadowed);
                for p in &b.parameters {
                    add_pattern_names(p, &mut names.shadowed);
                }
            }
            ir::Node::AwaitBlock(b) => {
                for pattern in [&b.value, &b.error].into_iter().flatten() {
                    add_pattern_names(pattern, &mut names.shadowed);
                }
            }
            ir::Node::DebugTag(idents) => {
                for ident in idents {
                    add_pattern_names(ident, &mut names.pinned);
                }
            }
            _ => {}
        }
        for attr in node.attributes() {
            if let ir::Attribute::Bind(a) = attr {
                add_pattern_names(&a.value, &mut names.written);
            }
            if let Some(v) = attr.value() {
                walk(v, &mut |x| names.visit(x));
            }
        }
        for expr in node.embedded_exprs() {
            walk(expr, &mut |x| names.visit(x));
        }
    });

    names.into_tuple()
}

/// Add the names `node` itself binds to `out`; the declarations nested in it are nodes of
/// their own (`{@const}` and `{const}` hold a `VariableDeclaration`). Mirrors
/// `addBoundNames` in model.ts.
fn add_bound_names(node: &Value, out: &mut Vec<String>) {
    match type_of(node) {
        Some("VariableDeclarator" | "ClassDeclaration" | "ClassExpression") => {
            add_pattern_names(get(node, "id"), out);
        }
        Some(
            "FunctionDeclaration"
            | "FunctionExpression"
            | "ArrowFunctionExpression"
            | "TSDeclareFunction"
            | "TSDeclareMethod",
        ) => {
            add_pattern_names(get(node, "id"), out);
            for param in arr(node, "params") {
                add_pattern_names(param, out);
            }
        }
        Some("CatchClause") => add_pattern_names(get(node, "param"), out),
        Some("EachBlock") => {
            add_pattern_names(get(node, "context"), out);
            if let Some(i) = node.get("index").and_then(Value::as_str) {
                push_unique(out, i);
            }
        }
        Some("SnippetBlock") => {
            add_pattern_names(get(node, "expression"), out);
            for param in arr(node, "parameters") {
                add_pattern_names(param, out);
            }
        }
        Some("AwaitBlock") => {
            add_pattern_names(get(node, "value"), out);
            add_pattern_names(get(node, "error"), out);
        }
        Some("LetDirective") => {
            // `let:foo` binds `foo`; `let:foo={pattern}` binds the pattern's names instead.
            let pattern = get(node, "expression");
            if !pattern.is_null() {
                add_pattern_names(pattern, out);
            } else if let Some(n) = node.get("name").and_then(Value::as_str) {
                push_unique(out, n);
            }
        }
        _ => {}
    }
}

/// Add the names `node` reads where only a bare identifier may stand to `out`. Mirrors
/// `addPinnedNames` in model.ts.
fn add_pinned_names(node: &Value, out: &mut Vec<String>) {
    match type_of(node) {
        Some("DebugTag") => {
            for ident in arr(node, "identifiers") {
                add_pattern_names(ident, out);
            }
        }
        Some("ExportSpecifier") => add_pattern_names(get(node, "local"), out),
        _ => {}
    }
}

/// Add the names `node` WRITES to `out`: an assignment or update, a `bind:`, or the head
/// of a `for (p of …)` that declares nothing. A MemberExpression target (`o.x = …`,
/// `bind:value={o.x}`) is an object mutation, not a scalar-prop rebind, so
/// `add_pattern_names` ignores it. Mirrors `addWrittenNames` in model.ts.
fn add_written_names(node: &Value, out: &mut Vec<String>) {
    match type_of(node) {
        // A `VariableDeclaration` loop head is no pattern: its declarators bind, not write.
        Some("AssignmentExpression" | "ForOfStatement" | "ForInStatement") => {
            add_pattern_names(get(node, "left"), out);
        }
        Some("UpdateExpression") => add_pattern_names(get(node, "argument"), out),
        Some("BindDirective") => add_pattern_names(get(node, "expression"), out),
        _ => {}
    }
}

/// Is this a member through which code reaches the attributes and classes of a DOM node?
fn is_dom_edit(name: &str) -> bool {
    matches!(
        name,
        "classList" | "className" | "setAttribute" | "removeAttribute" | "toggleAttribute" | "dataset"
    )
}

/// Whether any code of the component reads an [`is_dom_edit`] member, off any object:
/// nothing here knows which values are DOM nodes. The `$props()` pattern is left out:
/// `let { className } = $props()` names a prop. Mirrors `editsDom` in model.ts.
pub(crate) fn edits_dom(ast: &Value, props_pattern: Option<&Value>) -> bool {
    let is_edit = |key: &Value, computed: bool| {
        let name = if computed { None } else { key.get("name").and_then(Value::as_str) };
        name.or_else(|| key.get("value").and_then(Value::as_str)).is_some_and(is_dom_edit)
    };
    let mut found = false;
    for root in [get(ast, "module"), get(ast, "instance"), get(ast, "fragment")] {
        walk(root, &mut |node| {
            found |= match type_of(node) {
                Some("MemberExpression") => is_edit(get(node, "property"), bool_field(node, "computed")),
                Some("ObjectPattern") if !props_pattern.is_some_and(|p| same_node(p, node)) => {
                    arr(node, "properties").iter().any(|p| {
                        type_of(p) == Some("Property") && is_edit(get(p, "key"), bool_field(p, "computed"))
                    })
                }
                _ => false,
            };
        });
    }
    found
}

/// Owner-local, provably-constant primitive bindings, keyed by the LOCAL name a
/// forwarded call-site expression references (docs §13.1 interprocedural
/// pass-through).  The Rust port of analyze.ts `computeScriptConstEnv`: walks the
/// module then the instance `<script>`'s TOP-LEVEL declarations in order,
/// extending the env sequentially so `const a = 1; const b = a + 1;` both resolve.
/// Every rule is conservative for soundness (see analyze.ts for the full argument):
/// `$state(<arg>)` / `$state.raw(<arg>)` unwrap to `<arg>` (bare `$state()` is
/// `undefined`); primitives only; the name is never written (`written`, extended
/// with module-internal writes the instance/template scan misses) and bound
/// EXACTLY ONCE in the whole file (so no template binder or nested scope can
/// shadow it at a scope-blind call site); exported bindings are wrapped in an
/// `ExportNamedDeclaration`, not a bare `VariableDeclaration`, so they are skipped.
pub(crate) fn compute_script_const_env(
    ast: &Value,
    props_declaration: &Value,
    written: &HashSet<String>,
) -> HashMap<String, Literal> {
    let mut env: Env = HashMap::new();
    let module_content = get(get(ast, "module"), "content");
    let instance_content = get(get(ast, "instance"), "content");

    // Admissible only if bound EXACTLY ONCE anywhere in the file (its own top-level
    // declarator), so no template binder or nested scope shadows it at a call site.
    let mut counts: HashMap<String, u32> = HashMap::new();
    count_binding_names(module_content, &mut counts);
    count_binding_names(instance_content, &mut counts);
    count_binding_names(get(ast, "fragment"), &mut counts);

    // `written` (template_bindings) scans the instance script and the template but
    // NOT the module script, so close that gap before admitting a module binding.
    let mut module_writes = Vec::new();
    walk(module_content, &mut |node| add_written_names(node, &mut module_writes));
    let mut written_all = written.clone();
    written_all.extend(module_writes);

    for program in [module_content, instance_content] {
        for stmt in arr(program, "body") {
            // Only a bare `VariableDeclaration`; an `export const` is wrapped in an
            // `ExportNamedDeclaration` and is deliberately excluded.
            if !str_eq(stmt, "type", "VariableDeclaration") {
                continue;
            }
            if !props_declaration.is_null() && stmt == props_declaration {
                continue;
            }
            for decl in arr(stmt, "declarations") {
                let id = get(decl, "id");
                if !str_eq(id, "type", "Identifier") {
                    continue; // a single-identifier binding only
                }
                let name = match id.get("name").and_then(Value::as_str) {
                    Some(n) => n,
                    None => continue,
                };
                if written_all.contains(name) || counts.get(name).copied().unwrap_or(0) != 1 {
                    continue;
                }
                if let Some(v) = eval_declarator_value(get(decl, "init"), &env) {
                    env.insert(name.to_string(), v);
                }
            }
        }
    }
    env
}

/// Constant value of a declarator initializer for [`compute_script_const_env`],
/// unwrapping `$state(<arg>)` / `$state.raw(<arg>)` (a bare call is `undefined`).
/// Any other initializer — including every other rune call — is evaluated verbatim,
/// so a non-value rune simply falls to `None`. Mirrors `evalDeclaratorValue`.
fn eval_declarator_value(init: &Value, env: &Env) -> Option<Literal> {
    // `const x = $state(0) as T` wraps the rune in a `TSAsExpression`; erase the
    // runtime-transparent assertion so the `$state`/`$state.raw` unwrap below and
    // `evaluate` both see the real initializer, as a stripping parser would.
    let init = unwrap_ts_assertions(init);
    if is_state_rune_call(init) {
        return match arr(init, "arguments").first() {
            None => Some(Literal::Undefined), // bare `$state()` / `$state.raw()`
            Some(arg) => evaluate(arg, env),
        };
    }
    evaluate(init, env)
}

/// `$state(...)` or `$state.raw(...)` — the two runes whose sole argument is the
/// plain value a never-written binding evaluates to. Every other rune (`$derived`,
/// `$props`, `$state.snapshot`, …) is intentionally NOT matched. Mirrors
/// `isStateRuneCall`.
fn is_state_rune_call(node: &Value) -> bool {
    if type_of(node) != Some("CallExpression") {
        return false;
    }
    let callee = get(node, "callee");
    match type_of(callee) {
        Some("Identifier") => str_eq(callee, "name", "$state"),
        Some("MemberExpression") => {
            get(callee, "computed").as_bool() != Some(true)
                && str_eq(get(callee, "object"), "type", "Identifier")
                && str_eq(get(callee, "object"), "name", "$state")
                && str_eq(get(callee, "property"), "type", "Identifier")
                && str_eq(get(callee, "property"), "name", "raw")
        }
        _ => false,
    }
}

/// Increment `counts` for every name a binding introduces in `root` (a `<script>`
/// Program or the template fragment), by [`add_bound_names`]. A name counted more than
/// once is bound in more than one place, so it is shadowed at some scope and disqualified
/// from [`compute_script_const_env`]. Mirrors `countBindingNames`.
fn count_binding_names(root: &Value, counts: &mut HashMap<String, u32>) {
    walk(root, &mut |node| {
        let mut names = Vec::new();
        add_bound_names(node, &mut names); // dedups within one node
        for name in names {
            *counts.entry(name).or_insert(0) += 1;
        }
    });
}

/// EXTERNAL names of props DECLARED but never READ (docs §PR7) — mirrors
/// analyze.ts `computeUnreadDeclaredProps`.  A declared prop is unread when no
/// value-position reference to its LOCAL binding survives anywhere in the instance
/// script or template (reusing `is_value_use` + the `is_type_only_node` prune, so
/// TS type positions do not count as reads).  Its own declaration positions in the
/// pattern are excluded; default expressions ARE scanned.  Conservative: a prop is
/// kept when the `$props()` shape is not a clean single-call ObjectPattern, when it
/// binds a nested pattern (`local` is `None`), or when its local is shadowed /
/// written / pinned to an identifier / read implicitly ([`collect_implicit_reads`]).
/// A `style:NAME` shorthand directive reads `NAME` too; it carries no identifier
/// node (its `value` is the `true` marker), so the scan matches it by name.
pub(crate) fn compute_unread_declared(
    ast: &Value,
    props_info: &Option<PropsInfo>,
    shadowed: &HashSet<String>,
    pinned: &HashSet<String>,
    written: &HashSet<String>,
    implicit_reads: &HashMap<String, Vec<Span>>,
) -> HashSet<String> {
    let pi = match props_info {
        Some(pi) if !pi.props.is_empty() => pi,
        _ => return HashSet::new(),
    };
    // A second `$props()` call can alias the props object and read a prop via
    // member access the local-name scan cannot see, so only a single clean call is
    // eligible.  A `...rest` is fine (it never captures a DECLARED prop).
    if count_props_calls(get(ast, "instance")) != 1 {
        return HashSet::new();
    }
    let mut external_by_local: HashMap<String, String> = HashMap::new();
    for decl in &pi.props {
        if let Some(local) = &decl.local {
            if !shadowed.contains(local)
                && !pinned.contains(local)
                && !written.contains(local)
                && !implicit_reads.contains_key(local)
            {
                external_by_local.insert(local.clone(), decl.name.clone());
            }
        }
    }
    if external_by_local.is_empty() {
        return HashSet::new();
    }
    // Declaration identifier spans in the `$props()` pattern (each property's key
    // and its local binding); the scan does not count them as reads, but default
    // expressions ARE scanned (a `{ a, b = a }` reads `a`).
    let mut decl_spans: HashSet<(i64, i64)> = HashSet::new();
    for p in arr(&pi.pattern, "properties") {
        if type_of(p) != Some("Property") {
            continue;
        }
        let key = get(p, "key");
        if !key.is_null() {
            decl_spans.insert((off(key, "start"), off(key, "end")));
        }
        let value = get(p, "value");
        match type_of(value) {
            Some("Identifier") => {
                decl_spans.insert((off(value, "start"), off(value, "end")));
            }
            Some("AssignmentPattern") => {
                let left = get(value, "left");
                if str_eq(left, "type", "Identifier") {
                    decl_spans.insert((off(left, "start"), off(left, "end")));
                }
            }
            _ => {}
        }
    }
    let mut read_locals: HashSet<String> = HashSet::new();
    scan_reads(get(ast, "instance"), &external_by_local, &decl_spans, &mut read_locals);
    scan_reads(get(ast, "fragment"), &external_by_local, &decl_spans, &mut read_locals);

    let mut unread = HashSet::new();
    for (local, name) in &external_by_local {
        if !read_locals.contains(local) {
            unread.insert(name.clone());
        }
    }
    unread
}

/// Record every candidate local read as a value in `root` (outside its own
/// declaration positions and TS type subtrees).
fn scan_reads(
    root: &Value,
    external_by_local: &HashMap<String, String>,
    decl_spans: &HashSet<(i64, i64)>,
    read_locals: &mut HashSet<String>,
) {
    let not_type = |n: &Value| !is_type_only_node(n);
    walk_parented_pruned(root, None, &not_type, &mut |node, parent| match type_of(node) {
        Some("StyleDirective") if get(node, "value").as_bool() == Some(true) => {
            if let Some(name) = node.get("name").and_then(Value::as_str) {
                if external_by_local.contains_key(name) {
                    read_locals.insert(name.to_string());
                }
            }
        }
        Some("Identifier") => {
            if let Some(name) = node.get("name").and_then(Value::as_str) {
                if external_by_local.contains_key(name)
                    && !decl_spans.contains(&(off(node, "start"), off(node, "end")))
                    && is_value_use(node, parent)
                {
                    read_locals.insert(name.to_string());
                }
            }
        }
        _ => {}
    });
}

/// Bindings read IMPLICITLY — through a syntactic position that is not an
/// expression identifier, so neither the read scans nor the fold substitution see
/// an `Identifier(name)` there — keyed by the binding name, with the spans of the
/// nodes that read it: a store auto-subscription `$name` (script or template), a
/// component tag `<name/>` / `<name.Member/>`, and an action / transition /
/// animation directive `use:name` / `transition:` / `in:` / `out:` / `animate:`.
/// No literal can be substituted at these positions. Mirrors model.ts
/// `collectImplicitReads`.
pub(crate) fn collect_implicit_reads(ast: &Value) -> HashMap<String, Vec<Span>> {
    let mut reads: HashMap<String, Vec<Span>> = HashMap::new();
    let not_type = |n: &Value| !is_type_only_node(n);
    for root in [get(ast, "instance"), get(ast, "fragment")] {
        walk_parented_pruned(root, None, &not_type, &mut |node, parent| {
            let name = match node.get("name").and_then(Value::as_str) {
                Some(n) => n,
                None => return,
            };
            let read = match type_of(node) {
                // In runes mode `$name` subscribes to the binding `name` — even when
                // `$name` is also a rune (`$state` with a `state` prop is a store
                // read, per the compiler's `store_rune_conflict`). `$$props`-style
                // names map to a `$`-prefixed binding no prop can declare.
                Some("Identifier") if name.starts_with('$') && is_value_use(node, parent) => &name[1..],
                Some("Component") | Some("UseDirective") | Some("TransitionDirective") | Some("AnimateDirective") => {
                    name.split('.').next().unwrap_or(name)
                }
                _ => return,
            };
            reads.entry(read.to_string()).or_default().push((off(node, "start"), off(node, "end")));
        });
    }
    reads
}

/// Whole-component bail reasons: `<svelte:options accessors|customElement>` makes
/// props externally settable, so the component is left untouched (analyze.ts §4.1).
pub(crate) fn component_bail(ast: &Value) -> Vec<String> {
    let mut reasons = Vec::new();
    walk(ast, &mut |node| {
        if str_eq(node, "type", "SvelteOptions") {
            for a in arr(node, "attributes") {
                if str_eq(a, "type", "Attribute") {
                    if let Some(name) = a.get("name").and_then(Value::as_str) {
                        if name == "accessors" || name == "customElement" {
                            reasons.push(format!("<svelte:options {name}>"));
                        }
                    }
                }
            }
        }
    });
    reasons
}

/// Is this a transition that only plays with the block it belongs to?
pub(crate) fn is_local_transition(node: &Value) -> bool {
    type_of(node) == Some("TransitionDirective")
        && !arr(node, "modifiers").iter().any(|m| m.as_str() == Some("global"))
}

/// Does this file hold a local transition, or a tag that names no `.svelte` of the graph
/// for certain, whose component may hold one unseen? `<svelte:component>` is not counted:
/// what it renders is normally a component of the graph, counted where it is written, and
/// one use would keep blocks all over the program. Mirrors model.ts `mayRenderTransition`.
pub(crate) fn may_render_transition(
    ast: &Value,
    imports: &HashMap<String, String>,
    shadowed: &HashSet<String>,
) -> bool {
    let mut found = false;
    walk(get(ast, "fragment"), &mut |node| {
        found |= match type_of(node) {
            Some("Component") => {
                let name = node.get("name").and_then(Value::as_str).unwrap_or_default();
                !imports.contains_key(name) || shadowed.contains(name.split('.').next().unwrap_or_default())
            }
            _ => is_local_transition(node),
        };
    });
    found
}

/// Every imported local name (svelte or not), from the instance script's import
/// declarations — needed for escape detection. Mirrors `importSources`' locals.
pub(crate) fn imported_locals(ast: &Value) -> HashSet<String> {
    let mut set = HashSet::new();
    let body = get(get(ast, "instance"), "content");
    for stmt in arr(body, "body") {
        if str_eq(stmt, "type", "ImportDeclaration") {
            for spec in arr(stmt, "specifiers") {
                if let Some(n) = get(spec, "local").get("name").and_then(Value::as_str) {
                    set.insert(n.to_string());
                }
            }
        }
    }
    set
}

/// Build the tag-name -> child-id attribution map from a component's resolved
/// outgoing edges.  Every edge kind (`default-svelte`, `barrel`, `namespace`) is
/// attributable: its `local` is the exact tag a call site renders — a bare name
/// (`Child`) or a dotted member (`ns.Child`) — so all of them feed the value sets.
pub(crate) fn edge_imports(edges: &[&Value]) -> HashMap<String, String> {
    let mut imports = HashMap::new();
    for e in edges {
        if let (Some(l), Some(t)) = (
            e.get("local").and_then(Value::as_str),
            e.get("to").and_then(Value::as_str),
        ) {
            imports.insert(l.to_string(), t.to_string());
        }
    }
    imports
}

/// Namespace import locals (`import * as ns`).  If `ns` is read as a value the
/// whole namespace escapes, so every `ns.*` member must bail (see `flag_escape`).
pub(crate) fn namespace_locals(ast: &Value) -> HashSet<String> {
    let mut set = HashSet::new();
    let body = get(get(ast, "instance"), "content");
    for stmt in arr(body, "body") {
        if str_eq(stmt, "type", "ImportDeclaration") {
            for spec in arr(stmt, "specifiers") {
                if str_eq(spec, "type", "ImportNamespaceSpecifier") {
                    if let Some(n) = get(spec, "local").get("name").and_then(Value::as_str) {
                        set.insert(n.to_string());
                    }
                }
            }
        }
    }
    set
}

/// Flag the component(s) a leaked local `name` escapes: the one it directly binds,
/// plus — when `name` is a namespace object — every `ns.*` member it could render.
pub(crate) fn flag_escape(
    name: &str,
    imports: &HashMap<String, String>,
    namespace_locals: &HashSet<String>,
    out: &mut Vec<String>,
) {
    if let Some(id) = imports.get(name) {
        push_unique(out, id);
    }
    if namespace_locals.contains(name) {
        let prefix = format!("{name}.");
        for (local, id) in imports {
            if local.starts_with(&prefix) {
                push_unique(out, id);
            }
        }
    }
}

/// Imported components LEAKED as a value (escape, analyze.ts §4.1): an import
/// referenced as an ordinary value (e.g. `<svelte:component this={X}>` or
/// assigned/passed in the instance script) rather than only as a `<X .../>` tag.
#[cfg(test)]
pub(crate) fn escaped_components(
    ast: &Value,
    imports: &HashMap<String, String>,
    imported: &HashSet<String>,
    namespace_locals: &HashSet<String>,
) -> Vec<String> {
    let mut out = Vec::new();
    let not_type = |n: &Value| !is_type_only_node(n);
    // Template: any imported local read as a value (the dominant `<svelte:component
    // this={X}>` case) — only flag those that resolve to a `.svelte` import.
    // Type-only subtrees are skipped: erased at compile, never a runtime escape.
    walk_parented_pruned(get(ast, "fragment"), None, &not_type, &mut |node, parent| {
        if str_eq(node, "type", "Identifier") {
            if let Some(name) = node.get("name").and_then(Value::as_str) {
                if imported.contains(name) && is_value_use(node, parent) {
                    flag_escape(name, imports, namespace_locals, &mut out);
                }
            }
        }
    });
    // Instance script: a component assigned to a var, pushed into an array, passed
    // to a function, etc. (import-specifier slots are excluded by `is_value_use`).
    // Skip TS type positions (`ComponentProps<typeof X>`, `: Props`): type-level,
    // not value reads, so descending would falsely escape the component.
    walk_parented_pruned(get(ast, "instance"), None, &not_type, &mut |node, parent| {
        if str_eq(node, "type", "Identifier") {
            if let Some(name) = node.get("name").and_then(Value::as_str) {
                if (imports.contains_key(name) || namespace_locals.contains(name))
                    && is_value_use(node, parent)
                {
                    flag_escape(name, imports, namespace_locals, &mut out);
                }
            }
        }
    });
    sorted(out)
}

/// Escapes from ONE embedded template expression Value. The engine's fragment walk
/// gives a top-level expression Identifier a value-position parent (`ExpressionTag`,
/// attribute value, `{#if}` test, `this={…}`, …), so a delegated expression's ROOT
/// counts as a value-use; deeper nodes use the real parent. Mirrors typed_scan's
/// `expression_escapes` (itself corpus-pinned to this Value walk).
fn expression_escapes(
    expr: &Value,
    imported: &HashSet<String>,
    imports: &HashMap<String, String>,
    namespace_locals: &HashSet<String>,
    out: &mut Vec<String>,
) {
    let not_type = |n: &Value| !is_type_only_node(n);
    let mut first = true;
    walk_parented_pruned(expr, None, &not_type, &mut |node, parent| {
        let value_use =
            if first { str_eq(node, "type", "Identifier") } else { is_value_use(node, parent) };
        first = false;
        if str_eq(node, "type", "Identifier") {
            if let Some(name) = node.get("name").and_then(Value::as_str) {
                if imported.contains(name) && value_use {
                    flag_escape(name, imports, namespace_locals, out);
                }
            }
        }
    });
}

/// IR-consuming `escaped_components`. The TEMPLATE half walks the typed
/// IR and runs `expression_escapes` on every embedded expression Value (block/tag
/// expressions + attribute values), so the escaping Identifiers — which only ever
/// live in embedded JS — are found through the Value delegation (the fallback
/// invariant). The instance-script half stays the identical Value walk. Pinned
/// byte-for-byte to `escaped_components` by the shake corpus.
pub(crate) fn escaped_components_ir(
    ast: &Value,
    root: &crate::ir::Root,
    imports: &HashMap<String, String>,
    imported: &HashSet<String>,
    namespace_locals: &HashSet<String>,
) -> Vec<String> {
    use crate::ir;
    let mut out = Vec::new();

    ir::walk(&root.fragment, &mut |node| {
        for expr in node.embedded_exprs() {
            expression_escapes(expr, imported, imports, namespace_locals, &mut out);
        }
        for attr in node.attributes() {
            if let Some(v) = attr.value() {
                expression_escapes(v, imported, imports, namespace_locals, &mut out);
            }
        }
    });

    // Instance script: identical to `escaped_components`.
    let not_type = |n: &Value| !is_type_only_node(n);
    walk_parented_pruned(get(ast, "instance"), None, &not_type, &mut |node, parent| {
        if str_eq(node, "type", "Identifier") {
            if let Some(name) = node.get("name").and_then(Value::as_str) {
                if (imports.contains_key(name) || namespace_locals.contains(name))
                    && is_value_use(node, parent)
                {
                    flag_escape(name, imports, namespace_locals, &mut out);
                }
            }
        }
    });

    sorted(out)
}
