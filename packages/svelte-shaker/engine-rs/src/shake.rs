//! The source edits of the shake, over `MagicEdit`: fold if-chains and ternaries,
//! substitute folded-prop references, drop `$props()` entries and call-site
//! attributes.  Shares `decide_chain` with the analysis so folds never disagree.

use serde_json::Value;
use hashbrown::{HashMap, HashSet};

use crate::ast::*;
use crate::analyze::is_local_transition;
use crate::css::shake_css;
use crate::dead_code::{decide_chain, is_full_removal, ChainDecision};
use crate::eval::{evaluate, Env, Literal, SetEnv};
use crate::plan::{remap_to_local_names, Model};
use crate::props::has_unrepresentable_key;
use crate::transform::MagicEdit;

pub(crate) const NL: u16 = b'\n' as u16;
pub(crate) const SEMI: u16 = b';' as u16;

pub(crate) fn is_ws_u16(u: u16) -> bool {
    u == b' ' as u16 || u == b'\t' as u16 || u == b'\n' as u16 || u == b'\r' as u16
}

/// The source for `[from,to)` with every folded-prop reference inside `roots` replaced
/// by its literal.
pub(crate) fn substituted_slice(edits: &MagicEdit, from: i64, to: i64, roots: &[&Value], env: &Env) -> String {
    if env.is_empty() {
        return edits.slice(from as usize, to as usize);
    }
    let mut refs: Vec<FoldRef> = Vec::new();
    {
        let mut emit = |r: FoldRef, _node: &Value| refs.push(r);
        for root in roots {
            collect_fold_refs(root, env, edits, &mut emit);
        }
    }
    if refs.is_empty() {
        return edits.slice(from as usize, to as usize);
    }
    refs.sort_by_key(|r| r.start);
    let mut out = String::new();
    let mut cursor = from;
    for r in refs {
        out.push_str(&edits.slice(cursor as usize, r.start as usize));
        out.push_str(&r.head);
        out.push_str(&fold_source(&env[&r.name], r.member_object));
        out.push_str(&r.tail);
        cursor = r.end;
    }
    out.push_str(&edits.slice(cursor as usize, to as usize));
    out
}

pub(crate) fn fragment_source(edits: &MagicEdit, fragment: &Value, env: &Env) -> String {
    match fragment.get("nodes").and_then(Value::as_array) {
        Some(n) if !n.is_empty() => {
            let from = off(&n[0], "start");
            let to = off(&n[n.len() - 1], "end");
            let roots: Vec<&Value> = n.iter().collect();
            substituted_slice(edits, from, to, &roots, env)
        }
        _ => String::new(),
    }
}

/// A text node whose source is entirely whitespace.
pub(crate) fn is_whitespace_text(node: &Value, edits: &MagicEdit) -> bool {
    type_of(node) == Some("Text")
        && edits.slice(off(node, "start") as usize, off(node, "end") as usize).trim().is_empty()
}

/// A sibling that adjacent whitespace can "lean on" so it renders a space.  A
/// whitespace-only text node is the seam whitespace itself, and a `Comment` is
/// transparent to SSR (acts as a fragment edge) — neither is a rendering neighbour.
pub(crate) fn is_rendering_sibling(node: &Value, edits: &MagicEdit) -> bool {
    type_of(node) != Some("Comment") && !is_whitespace_text(node, edits)
}

/// An element inside which Svelte preserves whitespace verbatim.
pub(crate) fn is_preserve_element(node: &Value) -> bool {
    type_of(node) == Some("RegularElement")
        && matches!(node.get("name").and_then(Value::as_str), Some("pre") | Some("textarea"))
}

/// Node types that reset the content-model parent to "unknown" (text allowed
/// again), mirroring svelte's `parent_element: null` reset in the SvelteElement /
/// SvelteFragment / SnippetBlock / Component visitors.
pub(crate) fn is_parent_element_reset(node: &Value) -> bool {
    matches!(
        type_of(node),
        Some("SvelteElement") | Some("SvelteFragment") | Some("SnippetBlock") | Some("Component") | Some("SvelteSelf") | Some("SvelteComponent")
    )
}

/// The content-model parent element a seam would land in for `node`'s children,
/// given the element the walk is currently inside.  Follows svelte's
/// `parent_element` threading: a `RegularElement` becomes the parent, the reset
/// node types clear it, every other node (Fragment, blocks, …) inherits.  `None`
/// means "text allowed" (root or a reset context).
pub(crate) fn child_parent_element<'a>(node: &'a Value, current: Option<&'a str>) -> Option<&'a str> {
    if type_of(node) == Some("RegularElement") {
        return node.get("name").and_then(Value::as_str);
    }
    if is_parent_element_reset(node) {
        return None;
    }
    current
}

/// True when an `{" "}` seam would be an invalid text child of `element`: these are
/// svelte's `disallowed_children` entries carrying an `only` list (text is in none
/// of them), restricted to the parts that can appear as elements inside a
/// component.  Svelte renders no inter-child whitespace there either, so plain
/// deletion is right, while `{" "}` would fail to compile (`node_invalid_placement`).
pub(crate) fn is_text_free_parent(element: Option<&str>) -> bool {
    matches!(element, Some("table" | "thead" | "tbody" | "tfoot" | "tr" | "colgroup"))
}

/// True when an attribute value is the literal `{false}` (or `false`).
pub(crate) fn attr_is_explicit_false(value: &Value) -> bool {
    if value == &Value::Bool(false) {
        return true;
    }
    let parts = attr_value_parts(value);
    parts.iter().any(|p| {
        type_of(p) == Some("ExpressionTag")
            && type_of(get(p, "expression")) == Some("Literal")
            && get(p, "expression").get("value") == Some(&Value::Bool(false))
    })
}

/// Does the component opt into preserved whitespace via `<svelte:options>`?
pub(crate) fn has_preserve_whitespace_option(fragment: &Value) -> bool {
    let mut preserve = false;
    walk(fragment, &mut |node| {
        if type_of(node) == Some("SvelteOptions") {
            for a in arr(node, "attributes") {
                if str_eq(a, "type", "Attribute")
                    && a.get("name").and_then(Value::as_str) == Some("preserveWhitespace")
                {
                    preserve = !attr_is_explicit_false(get(a, "value"));
                }
            }
        }
    });
    preserve
}

/// Decide whether removing the chain at `siblings[index]` loses a separating
/// space, returning the `[from, to]` span (covering the adjacent whitespace-only
/// siblings plus the chain) to overwrite with `{" "}` if so.
///
/// Svelte renders a whitespace-only text node as one space only between two
/// rendering nodes, and trims it at a fragment edge.  With `L`/`R` the chain's
/// adjacent whitespace siblings and `P`/`N` whether a rendering sibling lies just
/// beyond them, a space rendered before iff `(L && P) || (R && N)`, and survives
/// plain deletion iff `P && N && (L || R)`.  A sibling already consumed by an
/// earlier compensation counts as absent, so two adjacent dead chains never make
/// overlapping edits.
pub(crate) fn analyze_seam(siblings: &[Value], index: usize, span: Span, edits: &MagicEdit, dead: &[Span]) -> Option<Span> {
    let live = |node: &Value| !in_spans(node, dead);
    let left = if index >= 1 { siblings.get(index - 1) } else { None };
    let l = left.filter(|n| live(n) && is_whitespace_text(n, edits));
    let r = siblings.get(index + 1).filter(|n| live(n) && is_whitespace_text(n, edits));

    let p_idx = if l.is_some() { index as isize - 2 } else { index as isize - 1 };
    let n_idx = if r.is_some() { index + 2 } else { index + 1 };
    let p = p_idx >= 0 && siblings.get(p_idx as usize).is_some_and(|n| is_rendering_sibling(n, edits));
    let n = siblings.get(n_idx).is_some_and(|node| is_rendering_sibling(node, edits));

    let orig_space = (l.is_some() && p) || (r.is_some() && n);
    let after_space = p && n && (l.is_some() || r.is_some());
    if !orig_space || after_space {
        return None;
    }
    Some((l.map_or(span.0, |n| off(n, "start")), r.map_or(span.1, |n| off(n, "end"))))
}

/// Where an if-chain sits in the content model — threaded through the fold so a
/// removed chain can preserve the rendered whitespace at its seam. Bundles the four
/// arguments that always travel together: the `siblings` array the chain lives in and
/// its `index` there, whether it is under preserved whitespace (`preserve`), and the
/// content-model parent `element` the seam rules key off. `Copy`, so recursive
/// descents cheaply derive a child context with struct-update syntax.
#[derive(Clone, Copy)]
pub(crate) struct SeamCtx<'a> {
    pub(crate) siblings: Option<&'a [Value]>,
    pub(crate) index: usize,
    pub(crate) preserve: bool,
    pub(crate) element: Option<&'a str>,
    /// The chain is direct content of a component, which passes it on as `children`.
    pub(crate) in_component: bool,
    /// See `Model::hidden_transitions`; the same for every chain of the program.
    pub(crate) hidden_transitions: bool,
}

/// A chain that renders nothing yet still counts as content of a component.
const CONTENT_PLACEHOLDER: &str = "{#if false}{/if}";

/// Does a sibling of the chain certainly make the component's body non-empty? Another
/// `{#if}` may be removed too, so it does not.
fn has_other_content(seam: SeamCtx, edits: &MagicEdit) -> bool {
    seam.siblings
        .unwrap_or_default()
        .iter()
        .any(|node| type_of(node) != Some("IfBlock") && is_implicit_content(node, edits))
}

/// Does this direct child of a component give it `children`? Errs towards "no" (a
/// needless placeholder renders nothing).
fn is_implicit_content(node: &Value, edits: &MagicEdit) -> bool {
    // Nodes that render nothing, or belong to something other than the default slot.
    if matches!(
        type_of(node),
        Some("Comment" | "SnippetBlock" | "ConstTag" | "DeclarationTag" | "DebugTag")
    ) || is_whitespace_text(node, edits)
    {
        return false;
    }
    !arr(node, "attributes").iter().any(|a| str_eq(a, "type", "Attribute") && str_eq(a, "name", "slot"))
}

/// Node types whose direct content is passed on as `children`.
fn is_component(node: &Value) -> bool {
    matches!(type_of(node), Some("Component" | "SvelteComponent" | "SvelteSelf"))
}

/// Delete a chain that renders nothing, keeping the rendered whitespace unchanged.
/// Where the chain separated two rendering siblings through a whitespace-only text
/// node, plain deletion would move that node to a fragment edge and lose the space,
/// so the whole seam becomes `{" "}`: an ExpressionTag is never edge-trimmed.
///
/// A component receives `children` as soon as its body holds any content, even an
/// `{#if}` that renders nothing, and may test for it. When the chain is all that
/// certainly makes the body non-empty, a placeholder takes its place.
pub(crate) fn remove_chain(removed: &[Span], span: Span, edits: &mut MagicEdit, dead: &mut Vec<Span>, seam: SeamCtx) {
    if seam.in_component && !has_other_content(seam, edits) {
        edits.overwrite(span.0 as usize, span.1 as usize, CONTENT_PLACEHOLDER);
        dead.push(span);
        return;
    }
    // Never compensate under preserved whitespace (plain deletion is byte-exact)
    // nor inside a text-free parent (`<tr>`, `<tbody>`, …), where Svelte rejects the
    // `{" "}` text child and the whitespace rendered nothing to begin with.
    if !seam.preserve && !is_text_free_parent(seam.element) {
        if let Some(sibs) = seam.siblings {
            if let Some(span) = analyze_seam(sibs, seam.index, span, edits, dead) {
                edits.overwrite(span.0 as usize, span.1 as usize, "{\" \"}");
                dead.push(span);
                return;
            }
        }
    }
    for (a, b) in removed {
        edits.remove(*a as usize, *b as usize);
        dead.push((*a, *b));
    }
}

/// Does this arm mean something else without a block around it? Its declarations would
/// join the surrounding scope (where `{@const}` may not even be legal), and a local
/// transition would play with the next block out instead of staying still when that one
/// creates both. With `hidden_transitions`, anything rendered indirectly (content written
/// in another place, or in another file) may hold one; `<svelte:component>` always may,
/// since its component can come from anywhere.
fn needs_block(arm: &Value, hidden_transitions: bool) -> bool {
    if arr(arm, "nodes")
        .iter()
        .any(|n| matches!(type_of(n), Some("ConstTag" | "DeclarationTag" | "SnippetBlock")))
    {
        return true;
    }
    // Blocks a local transition below them belongs to, instead of to one further out.
    let not_owner = |n: &Value| !matches!(type_of(n), Some("IfBlock" | "EachBlock" | "AwaitBlock" | "KeyBlock"));
    let mut found = false;
    walk_parented_pruned(arm, None, &not_owner, &mut |node, _| {
        found |= is_local_transition(node)
            || type_of(node) == Some("SvelteComponent")
            || (hidden_transitions
                && matches!(
                    type_of(node),
                    Some("Component" | "SvelteSelf" | "RenderTag" | "SlotElement")
                ));
    });
    found
}

pub(crate) fn apply_chain(
    decision: &ChainDecision,
    env: &Env,
    edits: &mut MagicEdit,
    dead: &mut Vec<Span>,
        // Genuinely-removed spans for CSS pruning.  `decision.removed` is the
        // chain's never-rendered region in EVERY outcome (dead arms / dead prefix /
        // the parts around a kept arm — never the kept arm itself), so it is exactly
        // what CSS may exclude even when the chain collapses to a re-emitted arm whose
        // span joins `dead`.
    pruned: &mut Vec<Span>,
    seam: SeamCtx,
) {
    pruned.extend(decision.removed.iter().copied());
    if let Some(frag) = &decision.kept {
        let source = fragment_source(edits, frag, env);
        // Strip the kept arm's leading/trailing whitespace (block-fragment edges,
        // trimmed in the original) so splicing it inline does not gain a space.
        let text = if seam.preserve { source.as_str() } else { source.trim() };
        // A kept arm that renders nothing behaves like a full removal.
        if text.is_empty() && (!seam.preserve || seam.in_component) {
            remove_chain(&[decision.span], decision.span, edits, dead, seam);
            return;
        }
        // An arm of nothing but comments or `{@debug}` gives a component no `children`;
        // the block around it did.
        let loses_children =
            seam.in_component && !arr(frag, "nodes").iter().any(|n| is_implicit_content(n, edits));
        let (from, to) = (decision.span.0 as usize, decision.span.1 as usize);
        if needs_block(frag, seam.hidden_transitions) || loses_children {
            edits.overwrite(from, to, &format!("{{#if true}}{source}{{/if}}"));
        } else {
            edits.overwrite(from, to, text);
        }
        dead.push(decision.span);
        return;
    }
    if is_full_removal(decision) {
        remove_chain(&decision.removed, decision.span, edits, dead, seam);
        return;
    }
    for (a, b) in &decision.removed {
        edits.remove(*a as usize, *b as usize);
        dead.push((*a, *b));
    }
    if let Some((from, to, text)) = &decision.header_rewrite {
        edits.overwrite(*from as usize, *to as usize, text);
    }
}

pub(crate) fn fold_if_blocks<'a>(
    node: &'a Value,
    env: &Env,
    set_env: &SetEnv,
    edits: &mut MagicEdit,
    dead: &mut Vec<Span>,
        // Accumulates only the genuinely-removed spans, for CSS pruning.
    pruned: &mut Vec<Span>,
    seam: SeamCtx<'a>,
) {
    match node {
        Value::Array(items) => {
            for (i, v) in items.iter().enumerate() {
                fold_if_blocks(v, env, set_env, edits, dead, pruned, SeamCtx { siblings: Some(items.as_slice()), index: i, ..seam });
            }
        }
        Value::Object(map) => {
            if type_of(node) == Some("IfBlock") {
                if node.get("elseif") == Some(&Value::Bool(true)) || in_spans(node, dead) {
                    return;
                }
                let decision = decide_chain(node, env, set_env);
                apply_chain(&decision, env, edits, dead, pruned, seam);
                if decision.recurse {
                    // kept head: the `{#if}` is transparent to the content model, so its
                    // children stay in the same parent element.
                    for v in map.values() {
                        fold_if_blocks(v, env, set_env, edits, dead, pruned, SeamCtx { siblings: None, index: 0, in_component: false, ..seam });
                    }
                }
                return;
            }
            let child = SeamCtx {
                siblings: None,
                index: 0,
                preserve: seam.preserve || is_preserve_element(node),
                element: child_parent_element(node, seam.element),
                // Reaches the direct content through the component's Fragment only.
                in_component: is_component(node) || (type_of(node) == Some("Fragment") && seam.in_component),
                hidden_transitions: seam.hidden_transitions,
            };
            for v in map.values() {
                fold_if_blocks(v, env, set_env, edits, dead, pruned, child);
            }
        }
        _ => {}
    }
}

/// Does the taken arm need parentheses where the conditional stood? An arm is written
/// with its own when it is a comma expression, which its span leaves out; and where a
/// statement may stand, a leading `{` would open a block (`() => on ? { a } : b`).
fn needs_parens(arm: &Value, parent: Option<&Value>, edits: &MagicEdit) -> bool {
    type_of(arm) == Some("SequenceExpression")
        || (edits.unit_at(off(arm, "start") as usize) == Some(b'{' as u16)
            && matches!(parent.and_then(type_of), Some("ArrowFunctionExpression" | "ExpressionStatement")))
}

pub(crate) fn fold_ternaries(node: &Value, parent: Option<&Value>, env: &Env, edits: &mut MagicEdit, dead: &mut Vec<Span>) {
    match node {
        Value::Array(items) => {
            for v in items {
                fold_ternaries(v, parent, env, edits, dead);
            }
        }
        Value::Object(map) => {
            if type_of(node) == Some("ConditionalExpression") {
                if in_spans(node, dead) {
                    return;
                }
                match evaluate(get(node, "test"), env) {
                    None => {
                        for v in map.values() {
                            fold_ternaries(v, Some(node), env, edits, dead);
                        }
                    }
                    Some(t) => {
                        let taken = if t.is_truthy() { get(node, "consequent") } else { get(node, "alternate") };
                        if taken.is_null() {
                            for v in map.values() {
                                fold_ternaries(v, Some(node), env, edits, dead);
                            }
                            return;
                        }
                        let text = substituted_slice(edits, off(taken, "start"), off(taken, "end"), &[taken], env);
                        let text = if needs_parens(taken, parent, edits) { format!("({text})") } else { text };
                        edits.overwrite(off(node, "start") as usize, off(node, "end") as usize, &text);
                        dead.push((off(node, "start"), off(node, "end")));
                    }
                }
                return;
            }
            for v in map.values() {
                fold_ternaries(v, Some(node), env, edits, dead);
            }
        }
        _ => {}
    }
}

/// One folded-prop edit: overwrite `[start,end)` with `head + <literal> + tail`.
/// A plain read has empty head/tail and the identifier's own span; a SHORTHAND
/// position wraps the literal back into explicit `name={…}` form (see
/// `fold_ref_for` / `collect_fold_refs`).
pub(crate) struct FoldRef {
    pub(crate) start: i64,
    pub(crate) end: i64,
    pub(crate) head: String,
    pub(crate) tail: String,
    pub(crate) name: String,
    /// The identifier is the OBJECT of a non-computed member access (`NAME.foo`), so
    /// a folded NUMBER here must be parenthesized (see [`fold_source`]). Only the
    /// plain-read case can be one; every shorthand expansion wraps the literal in
    /// `name={…}` / `name: …`, where a number is never a bare member object.
    pub(crate) member_object: bool,
}

/// The literal text a folded ref emits: the source form, but a NUMBER used as a
/// member-access object is parenthesized so `count.toFixed()` (with `count` folded
/// to `5000`) emits `(5000).toFixed()`, not the invalid `5000.toFixed()` (the
/// parser reads `5000.` as a float then hits the method name). Only a decimal integer
/// is ambiguous, but every number is wrapped, since that is always valid.
fn fold_source(value: &Literal, member_object: bool) -> String {
    let lit = value.to_source();
    if member_object && matches!(value, Literal::Num(_)) {
        format!("({lit})")
    } else {
        lit
    }
}

/// Visit every folded-prop reference in `root` — plain reads,
/// the `class:`/`{…}` shorthands `fold_ref_for` expands, and `style:NAME`
/// shorthands (no expression node) — calling `emit` with each edit and its node
/// (so callers can filter on position).  Shared by the live pass and
/// `substituted_slice` so both fold shorthands identically.
pub(crate) fn collect_fold_refs<F: FnMut(FoldRef, &Value)>(root: &Value, env: &Env, edits: &MagicEdit, emit: &mut F) {
    walk_grandparented(root, None, None, &mut |node, parent, grandparent| {
        // `style:NAME` shorthand carries no expression node (its `value` is the
        // boolean `true` marker); expand it to `style:NAME={lit}` or the dropped
        // prop dangles.  Trim trailing whitespace some parsers fold into `end`.
        if str_eq(node, "type", "StyleDirective") && node.get("value") == Some(&Value::Bool(true)) {
            if let Some(name) = node.get("name").and_then(Value::as_str) {
                if env.contains_key(name) {
                    let start = off(node, "start");
                    let mut end = off(node, "end");
                    while end > start && edits.unit_at((end - 1) as usize).map(is_ws_u16) == Some(true) {
                        end -= 1;
                    }
                    let src = edits.slice(start as usize, end as usize); // `style:NAME`
                    emit(
                        FoldRef { start, end, head: format!("{src}={{"), tail: "}".to_string(), name: name.to_string(), member_object: false },
                        node,
                    );
                }
            }
        } else if str_eq(node, "type", "Identifier") {
            if let Some(name) = node.get("name").and_then(Value::as_str) {
                if env.contains_key(name) && !is_non_reference(node, parent) {
                    emit(fold_ref_for(node, parent, grandparent, edits, name), node);
                }
            }
        }
    });
}

/// The edit to substitute a folded prop at `node`.  A plain read
/// overwrites just the identifier; a SHORTHAND position expands to the explicit
/// `name={value}` form (`class:compact` -> `class:compact={false}`, `{compact}`
/// -> `compact={false}`) so the rewrite stays valid Svelte.
pub(crate) fn fold_ref_for(node: &Value, parent: Option<&Value>, grandparent: Option<&Value>, edits: &MagicEdit, name: &str) -> FoldRef {
    let start = off(node, "start");
    let end = off(node, "end");
    // `class:NAME` shorthand: the identifier sits in the directive-name slot, right
    // after the `:` (the long form puts it inside `={…}`, where the char is `{`).
    if let Some(p) = parent {
        if str_eq(p, "type", "ClassDirective")
            && same_node(get(p, "expression"), node)
            && start > 0
            && edits.unit_at((start - 1) as usize) == Some(b':' as u16)
        {
            return FoldRef { start, end, head: format!("{name}={{"), tail: "}".to_string(), name: name.to_string(), member_object: false };
        }
    }
    // `{NAME}` attribute shorthand: the braces belong to the Attribute, not the
    // ExpressionTag, so overwrite the whole attribute (`{NAME}` -> `NAME={lit}`).
    if let (Some(p), Some(gp)) = (parent, grandparent) {
        if str_eq(p, "type", "ExpressionTag")
            && str_eq(gp, "type", "Attribute")
            && edits.unit_at(off(gp, "start") as usize) == Some(b'{' as u16)
        {
            if let Some(attr_name) = gp.get("name").and_then(Value::as_str) {
                return FoldRef {
                    start: off(gp, "start"),
                    end: off(gp, "end"),
                    head: format!("{attr_name}={{"),
                    tail: "}".to_string(),
                    name: name.to_string(),
                    member_object: false,
                };
            }
        }
    }
    // Object shorthand `{ NAME }`: a `Property` with `shorthand: true` whose single
    // identifier is BOTH key and value.  Expand to `NAME: lit` (a plain replace would
    // yield `{ "lit" }`, invalid).
    if let Some(p) = parent {
        if str_eq(p, "type", "Property")
            && p.get("shorthand") == Some(&Value::Bool(true))
            && same_node(get(p, "value"), node)
        {
            return FoldRef {
                start,
                end,
                head: format!("{name}: "),
                tail: String::new(),
                name: name.to_string(),
                member_object: false,
            };
        }
    }
        // Plain expression read: flag a member-access object (`NAME.foo`) so a folded
        // number is parenthesized. A computed access (`NAME[i]`) needs no wrapping
        // (`5000[i]` parses), so it stays unflagged.
    let member_object = parent.is_some_and(|p| {
        str_eq(p, "type", "MemberExpression")
            && same_node(get(p, "object"), node)
            && p.get("computed") != Some(&Value::Bool(true))
    });
    FoldRef { start, end, head: String::new(), tail: String::new(), name: name.to_string(), member_object }
}

pub(crate) fn collect_prop_refs(model: &Model, env: &Env, dead: &[Span], edits: &MagicEdit) -> Vec<FoldRef> {
    let mut refs = Vec::new();
    {
        let mut emit = |r: FoldRef, node: &Value| {
            if !in_spans(node, dead) {
                refs.push(r);
            }
        };
        collect_fold_refs(get(&model.ast, "instance"), env, edits, &mut emit);
        collect_fold_refs(get(&model.ast, "fragment"), env, edits, &mut emit);
    }
    refs
}

/// Delete the run of dropped destructuring properties `properties[lo..=hi]` together,
/// absorbing the commas/whitespace so the result stays valid: eat forward to the next
/// survivor when one follows; otherwise the run reaches the end, so include a trailing
/// comma (but not the whitespace before `}`) and reach back to the previous survivor.
pub(crate) fn remove_property_run(properties: &[Value], lo: usize, hi: usize, edits: &mut MagicEdit) {
    let first = &properties[lo];
    let last = &properties[hi];
    if let Some(kept_after) = properties.get(hi + 1) {
        edits.remove(off(first, "start") as usize, off(kept_after, "start") as usize);
        return;
    }
    let mut end = off(last, "end") as usize;
    let len = edits.len();
    let mut j = end;
    while j < len && edits.unit_at(j).map(is_ws_u16) == Some(true) {
        j += 1;
    }
    if edits.unit_at(j) == Some(b',' as u16) {
        end = j + 1;
    }
    let start = if lo > 0 {
        off(&properties[lo - 1], "end") as usize
    } else {
        off(first, "start") as usize
    };
    edits.remove(start, end);
}

pub(crate) fn remove_type_member(pattern: &Value, name: &str, edits: &mut MagicEdit) {
    let members = get(get(get(pattern, "typeAnnotation"), "typeAnnotation"), "members");
    let members = match members.as_array() {
        Some(m) => m,
        None => return,
    };
    let i = members.iter().position(|m| {
        str_eq(get(m, "key"), "type", "Identifier") && get(m, "key").get("name").and_then(Value::as_str) == Some(name)
    });
    let i = match i {
        Some(i) => i,
        None => return,
    };
    if let Some(next) = members.get(i + 1) {
        edits.remove(off(&members[i], "start") as usize, off(next, "start") as usize);
    } else if i > 0 {
        edits.remove(off(&members[i - 1], "end") as usize, off(&members[i], "end") as usize);
    } else {
        edits.remove(off(&members[i], "start") as usize, off(&members[i], "end") as usize);
    }
}

pub(crate) fn remove_whole_line(node: &Value, edits: &mut MagicEdit) {
    let start = off(node, "start") as usize;
    let end = off(node, "end") as usize;
    let len = edits.len();
    let mut line_start = start;
    while line_start > 0 && edits.unit_at(line_start - 1) != Some(NL) {
        line_start -= 1;
    }
    let mut line_end = end;
    while line_end < len && edits.unit_at(line_end) != Some(NL) {
        line_end += 1;
    }
    let prefix = edits.slice(line_start, start);
    let suffix = edits.slice(end, line_end);
    let suffix_non_ws: String = suffix.chars().filter(|c| !c.is_whitespace()).collect();
    if prefix.trim().is_empty() && (suffix_non_ws.is_empty() || suffix_non_ws == ";") {
        let rm_end = if line_end < len { line_end + 1 } else { line_end };
        edits.remove(line_start, rm_end);
    } else {
        let rm_end = if edits.unit_at(end) == Some(SEMI) { end + 1 } else { end };
        edits.remove(start, rm_end);
    }
}

pub(crate) fn drop_props(model: &Model, drop: &HashSet<String>, edits: &mut MagicEdit) {
    let pi = match &model.props_info {
        Some(p) => p,
        None => return,
    };
    if drop.is_empty() {
        return;
    }
    let remaining = pi.props.iter().filter(|p| !drop.contains(&p.name)).count();
    // `props` holds only the identifier-keyed properties, so "nothing remains" does
    // NOT mean the pattern is empty: a string-literal / computed key (`{ 'ns:x': v }`)
    // is invisible to the count, and deleting the whole declaration would silently
    // turn its binding into an undefined global — code that still compiles.  Those
    // patterns fall through to the per-run removal below, which tiles over the FULL
    // property list and so leaves the unrepresentable one in place.
    if remaining == 0 && !pi.has_rest && !has_unrepresentable_key(&pi.pattern) {
        remove_whole_line(&pi.declaration, edits);
        return;
    }
    let properties = arr(&pi.pattern, "properties");
    // Remove each maximal RUN of consecutive dropped properties as one range so the
    // separating commas tile cleanly (a per-property removal mishandles a trailing
    // comma on the last property and overlaps on consecutive drops -> dangling `,`).
    let dropped_flags: Vec<bool> = properties
        .iter()
        .map(|p| pi.props.iter().any(|d| same_node(&d.property, p) && drop.contains(&d.name)))
        .collect();
    let mut i = 0;
    while i < properties.len() {
        if !dropped_flags[i] {
            i += 1;
            continue;
        }
        let mut hi = i;
        while hi + 1 < properties.len() && dropped_flags[hi + 1] {
            hi += 1;
        }
        remove_property_run(properties, i, hi, edits);
        i = hi + 1;
    }
    for decl in &pi.props {
        if drop.contains(&decl.name) {
            remove_type_member(&pi.pattern, &decl.name, edits);
        }
    }
}

/// A call-site attribute is safe to delete only if its value has no side effects:
/// boolean shorthand / plain text / a literal expression, OR a forwarded
/// expression the OWNER's fold env proves constant (`prop={ownerConst}`) — which
/// phase 1 already substituted to a literal, so deleting it is exactly as sound as
/// for a literal (interprocedural pass-through cleanup, docs §13.1).
///
/// Deliberately not `is_reverse_removable_value`: this drops a prop the child folded,
/// so a bare identifier must be a proven constant; the reverse pass drops an input
/// the child never reads, so any bare identifier read may go.
pub(crate) fn is_side_effect_free(value: &Value, owner_env: &Env) -> bool {
    if value == &Value::Bool(true) || value.is_null() {
        return true;
    }
    let parts = attr_value_parts(value);
    parts.iter().all(|part| match type_of(part) {
        Some("Text") => true,
        Some("ExpressionTag") => {
            let expr = get(part, "expression");
            str_eq(expr, "type", "Literal") || evaluate(expr, owner_env).is_some()
        }
        _ => false,
    })
}

pub(crate) fn remove_attr_with_space(attr: &Value, edits: &mut MagicEdit) {
    let mut start = off(attr, "start") as usize;
    if start > 0 && matches!(edits.unit_at(start - 1), Some(c) if c == b' ' as u16 || c == b'\t' as u16) {
        start -= 1;
    }
    edits.remove(start, off(attr, "end") as usize);
}

pub(crate) fn remove_call_site_attributes(
    model: &Model,
    dropped: &HashMap<String, HashSet<String>>,
    edits: &mut MagicEdit,
    edited_spans: &[Span],
    owner_env: &Env,
) {
    // Collect first so the immutable call-site index is not borrowed while editing.
    let mut to_remove: Vec<&Value> = Vec::new();
    for call in &model.child_calls {
        // Skip a `<Child/>` phase 1 folded away: its source (attributes included) is
        // gone, so editing it now would overlap that edit.
        if !edited_spans.is_empty() && span_in_spans(call.node.span, edited_spans) {
            continue;
        }
        let drop = dropped.get(&call.child_id);
        if let Some(drop) = drop {
            if drop.is_empty() {
                continue;
            }
            for attr in call.node.attributes {
                if type_of(attr) == Some("Attribute") {
                    if let Some(name) = attr.get("name").and_then(Value::as_str) {
                        if drop.contains(name) && is_side_effect_free(get(attr, "value"), owner_env) {
                            to_remove.push(attr);
                        }
                    }
                }
            }
        }
    }
    for attr in to_remove {
        remove_attr_with_space(attr, edits);
    }
}

/// Slim one component into `edits`, returning the props dropped from the
/// `$props()` signature.
pub(crate) fn shake_body(
    model: &Model,
    env: &Env,
    set_env: &SetEnv,
    edits: &mut MagicEdit,
    out_dead: &mut Vec<Span>,
        // Reverse-removal regions to treat as already-dead: the fold and
        // substitution passes skip anything inside them, so no edit lands in a span
        // the reverse phase then deletes whole.  Empty for the mono path.
    seed_dead: &[Span],
        // EXTERNAL prop names to also drop from the `$props()` signature — the unread
        // declared props.  Folded into the SAME `drop_props` call as the
        // const-fold drops so consecutive dropped properties tile cleanly, but NOT
        // returned: an unread prop's call-site attributes are removed by the
        // reverse/unread phase (spread-aware), not phase 2.  Empty for the mono path.
    extra_drops: &HashSet<String>,
) -> HashSet<String> {
    if env.is_empty() && set_env.is_empty() {
                // Nothing to fold or narrow: the fold-driven passes have no purchase and we
                // skip them.  But CSS removal does NOT read the fold env — when the
                // reverse/unread pass still deletes a region (`seed_dead`), an unbounded
                // class source hiding in it (`class={dynamic}`, `{...rest}`) vanishes with
                // the region, so the component can become bounded and a
                // now-unreachable rule removable.  Run `shake_css` with `seed_dead` as the
                // pruned set and the (empty) envs — sound because the removal condition
                // never reads the env; an empty env only makes more interpolations unbounded
                // (strictly more conservative).
                // …an unread-prop drop still edits the signature, too.
        if !extra_drops.is_empty() {
            drop_props(model, extra_drops, edits);
        }
        // With no reverse/unread region there is nothing to prune, so keep the
        // original early return: the component is left untouched.
        if !seed_dead.is_empty() {
            shake_css(model, env, set_env, edits, seed_dead);
        }
        return HashSet::new();
    }
    let fragment = get(&model.ast, "fragment");
    // `env`/`set_env` arrive keyed by the EXTERNAL prop name (that is what the plan
    // carries).  Every body/template reference, however, uses the prop's LOCAL
    // binding name (`prop: alias` -> `alias`), and the two can even be different
    // entities (a same-named import).  Remap ONCE to local-keyed envs for every
    // name-matched pass below (branch folding, ternaries, reference substitution,
    // CSS); the `$props()` signature drop keeps the external names.
    let local_env = remap_to_local_names(env, model);
    let local_set_env = remap_to_local_names(set_env, model);
    // Pre-load the reverse-removal regions so every pass below treats them as
    // already-dead and never edits inside a span the reverse phase then removes.
    let mut dead: Vec<Span> = seed_dead.to_vec();
        // `pruned` holds only the regions that genuinely VANISH from the output (deleted
        // `{#if}` arms + the reverse/unread `seed_dead`), as opposed to `dead`, which
        // also holds collapse spans whose kept arm is re-emitted verbatim.  Only the
        // vanished regions may be excluded from the CSS possible-class set.
    let mut pruned: Vec<Span> = seed_dead.to_vec();
    let root_seam = SeamCtx {
        siblings: None,
        index: 0,
        preserve: has_preserve_whitespace_option(fragment),
        element: None,
        in_component: false,
        hidden_transitions: model.hidden_transitions,
    };
    fold_if_blocks(fragment, &local_env, &local_set_env, edits, &mut dead, &mut pruned, root_seam);
    if !local_env.is_empty() {
        fold_ternaries(fragment, None, &local_env, edits, &mut dead);
    }
    for r in collect_prop_refs(model, &local_env, &dead, edits) {
        let text = format!("{}{}{}", r.head, fold_source(&local_env[&r.name], r.member_object), r.tail);
        edits.overwrite(r.start as usize, r.end as usize, &text);
    }
        // The drop matches the destructure KEYS, so it keeps the EXTERNAL names (which
        // is also what phase 2's call-site attribute removal consumes).  Fold the
        // unread declared props into the SAME `drop_props` call so
        // consecutive dropped properties tile cleanly, but return only the folded set.
    let droppable: HashSet<String> = env.keys().cloned().collect();
    if extra_drops.is_empty() {
        drop_props(model, &droppable, edits);
    } else {
        drop_props(model, &droppable.union(extra_drops).cloned().collect(), edits);
    }
    shake_css(model, &local_env, &local_set_env, edits, &pruned);
    // Hand phase 2 the regions we edited so it never edits inside a folded-away branch.
    out_dead.extend(dead.iter().copied());
    droppable
}
