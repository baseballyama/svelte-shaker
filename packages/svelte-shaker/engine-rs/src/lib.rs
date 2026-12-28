//! The svelte-shaker engine: analyzes a whole program and slims its components.
//!
//! Environment-free: it reads component ASTs as JSON in the shape of `svelte/compiler`'s
//! modern `parse`, and does no IO, parsing or module resolution.  `engine-scan-native` adds
//! the parser and the boundary to JS.

use hashbrown::{HashMap, HashSet};
use serde::Serialize;
use serde_json::Value;

mod analyze;
mod ast;
mod css;
mod dead_code;
mod eval;
// The engine's internal template IR.
mod ir;
pub mod link;
mod mono;
mod plan;
mod props;
mod reverse;
mod shake;
mod transform;
mod unread;

use crate::analyze::*;
use crate::ast::*;
use crate::eval::Literal;
use crate::link::Edge;
use crate::mono::*;
use crate::plan::*;
use crate::reverse::*;
use crate::shake::*;
use crate::transform::MagicEdit;
use crate::unread::collect_unread;

pub use crate::mono::{MonoOptions, Variant};

/// One component: its id, its AST and its source, all BORROWED. The engine never copies an
/// AST: a whole program's take most of its memory.
pub struct ShakeFile<'a> {
    pub id: &'a str,
    pub ast: &'a Value,
    pub code: &'a str,
}

/// A whole program, as [`link::link_graph`] describes it.
pub struct ProgramInput<'a> {
    pub files: &'a [ShakeFile<'a>],
    pub edges: &'a [Edge],
    pub escaped: &'a HashSet<String>,
}

/// Build every file's [`Model`] and stamp the bails that make its callers unknowable: those
/// of the component itself, an escape as a value anywhere in the program, and a consumer
/// outside it.
fn build_models<'a>(input: &ProgramInput<'a>) -> Vec<Model<'a>> {
    use rayon::prelude::*;
    let mut edges_by_from: HashMap<&str, Vec<&Edge>> = HashMap::new();
    for edge in input.edges {
        edges_by_from.entry(&edge.from).or_default().push(edge);
    }
    // `collect` keeps the program's order, by which the specialized copies are numbered.
    let mut models: Vec<Model> = input
        .files
        .par_iter()
        .map(|f| {
            let edges = edges_by_from.get(f.id).map_or(&[][..], Vec::as_slice);
            build_model_full(f.id, f.ast, edges)
        })
        .collect();
    let escaped: HashSet<String> = models.iter().flat_map(|m| m.escaped.iter().cloned()).collect();
    stamp_bail(&mut models, &escaped, ESCAPE_REASON);
    stamp_bail(&mut models, input.escaped, MODULE_ESCAPE_REASON);
    models
}

/// The transform phases shared by the always-on shake and the mono shake: reverse
/// removals (phase 0), unread-prop drops (phase 0b), per-body fold + prop drop (phase
/// 1), call-site attribute stripping (phase 2), then the reverse removals (phase 2.5).
/// Returns each file's `MagicEdit`; the mono caller layers phase 3 (variant rewrites)
/// on top before rendering. The per-owner phases are fanned across cores.
fn run_base_phases(models: &[Model], plans: &Plans, code_by_id: &HashMap<String, String>) -> HashMap<String, MagicEdit> {
    let models_by_id: HashMap<&str, &Model> = models.iter().map(|m| (m.id.as_str(), m)).collect();

        // Phase 0: reverse-removal ops per owner — the call-site inputs a
        // child can never read.  Computed before phase 1 so its regions protect phase 1
        // from editing inside a span the reverse phase then deletes whole. Per-owner and
        // independent (reads the shared models/plans, writes an id-keyed map).
    let reverse_one = |model: &Model| -> Option<(String, Vec<ReverseOp>)> {
        if plans[&model.id].bail {
            return None; // a bailed owner is left completely untouched
        }
        let ops = collect_reverse_removals(model, &models_by_id, plans);
        if ops.is_empty() {
            None
        } else {
            Some((model.id.clone(), ops))
        }
    };
    let mut reverse: HashMap<String, Vec<ReverseOp>> = {
        use rayon::prelude::*;
        models.par_iter().filter_map(reverse_one).collect()
    };

        // Phase 0b: unread declared props.  Merge its (a) removals into the
    // reverse map (they never target the same attribute — declared vs undeclared),
    // and thread its (b) declaration drops into phase 1's `shake_body`.
    let unread = collect_unread(models, &models_by_id, plans);
    for (id, ops) in unread.removals {
        reverse.entry(id).or_default().extend(ops);
    }
    let unread_drops = unread.drops;
    let empty_drops: HashSet<String> = HashSet::new();

    // Phase 1 folds each body into its OWN MagicEdit and returns its dropped props —
    // per-model and independent (all shared reads are immutable), so fan it across
    // cores. The outputs are id-keyed maps, so assembling them afterwards is
    // order-independent.
    let phase1_one = |model: &Model| -> (String, HashSet<String>, Vec<Span>, MagicEdit) {
        let plan = &plans[&model.id];
        let mut edits = MagicEdit::new(code_by_id.get(&model.id).map(String::as_str).unwrap_or(""));
        let mut dead: Vec<Span> = Vec::new();
        let seed = reverse.get(&model.id).map(|ops| protect_spans(ops)).unwrap_or_default();
        let extra = unread_drops.get(&model.id).unwrap_or(&empty_drops);
        let d = if plan.bail {
            HashSet::new()
        } else {
            shake_body(model, &plan.const_env(), &plan.set_env(), &mut edits, &mut dead, &seed, extra)
        };
        (model.id.clone(), d, dead, edits)
    };
    let phase1: Vec<(String, HashSet<String>, Vec<Span>, MagicEdit)> = {
        use rayon::prelude::*;
        models.par_iter().map(phase1_one).collect()
    };
    let mut edits_map: HashMap<String, MagicEdit> = HashMap::with_capacity(phase1.len());
    let mut dropped: HashMap<String, HashSet<String>> = HashMap::with_capacity(phase1.len());
    let mut edited_spans: HashMap<String, Vec<Span>> = HashMap::with_capacity(phase1.len());
    for (id, d, dead, edits) in phase1 {
        dropped.insert(id.clone(), d);
        edited_spans.insert(id.clone(), dead);
        edits_map.insert(id, edits);
    }

    // Phase 2: remove call-site attributes for props the child actually dropped,
    // skipping any call site phase 1 folded away (its attributes went with it).
    for model in models {
        let plan = &plans[&model.id];
                // Include the owner's `script_const_env` (docs §13.1): a forwarded owner
                // script constant is side-effect-free, so once the child drops the prop its
                // attribute is removable.
        let folded =
            if plan.bail { HashMap::new() } else { remap_to_local_names(&plan.proven_env(), model) };
        let owner_env = merge_script_consts(&model.script_const_env, folded);
        if let Some(edits) = edits_map.get_mut(&model.id) {
            let empty = Vec::new();
            let spans = edited_spans.get(&model.id).unwrap_or(&empty);
            remove_call_site_attributes(model, &dropped, edits, spans, &owner_env);
        }
    }
    // Phase 2.5: reverse removals — delete the inputs the child can never read.
    for (id, ops) in &reverse {
        if let Some(edits) = edits_map.get_mut(id) {
            let empty = Vec::new();
            let spans = edited_spans.get(id).unwrap_or(&empty);
            apply_reverse_removals(ops, edits, spans);
        }
    }
    edits_map
}

pub struct Shaken {
    /// Every file's source after the shake, by id.
    pub files: HashMap<String, String>,
    pub variants: Vec<Variant>,
    /// The components whose props stay as written, each with the reasons.
    pub bailed: Vec<(String, Vec<String>)>,
}

/// Slim every component of the program.  A component in `force_bail` is left as written,
/// which its callers account for. `own_size(id, source)` is the compiled size of a module,
/// by which the monomorphization judges whether specialized copies pay off; `None` when it
/// has none.
pub fn shake_program(
    input: &ProgramInput,
    force_bail: &HashSet<String>,
    opts: &MonoOptions,
    own_size: &mut dyn FnMut(&str, &str) -> Option<f64>,
) -> Shaken {
    let mut models = build_models(input);
    stamp_bail(&mut models, force_bail, REVERT_REASON);
    stamp_shake_only_bails(&mut models);
    stamp_hidden_transitions(&mut models);
    let code_by_id: HashMap<String, String> =
        input.files.iter().map(|f| (f.id.to_string(), f.code.to_string())).collect();
    let plans = run_fixpoint(&models);

    // Each distinct residual compiles once, under the `id` of its first caller (the
    // compiler filename).
    let mut size_memo: HashMap<String, Option<f64>> = HashMap::new();
    let mut memoized_size = |id: &str, src: &str| -> Option<f64> {
        *size_memo.entry(src.to_string()).or_insert_with(|| own_size(id, src))
    };
    let (variants, bindings) =
        monomorphize(&models, &plans, &code_by_id, opts, &mut memoized_size);

    // Base phases: reverse removals, fold bodies + drop props, strip dropped-prop
    // attributes, then the reverse removals.
    let mut edits_map = run_base_phases(&models, &plans, &code_by_id);

    // Phase 3 (monomorphization): rewrite each bound `<Child …>` to its variant.
    let models_by_id: HashMap<&str, &Model> = models.iter().map(|m| (m.id.as_str(), m)).collect();
    rewrite_bound_call_sites(&models_by_id, &bindings, &code_by_id, &mut edits_map);

    let files = edits_map.into_iter().map(|(id, edits)| (id, edits.render())).collect();
    let bailed = models
        .iter()
        .filter(|m| !m.bail_reasons.is_empty())
        .map(|m| (m.id.clone(), m.bail_reasons.clone()))
        .collect();
    Shaken { files, variants, bailed }
}

/// What the engine knows about one component's props, over the whole program.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Explanation {
    #[serde(skip)]
    pub id: String,
    /// Why its props are left as written; empty when they are not.
    pub bail: Vec<String>,
    /// Props that always have one value, as `[name, JS source of the value]`.
    pub constant: Vec<(String, String)>,
    /// Props that only have a few values, which rules branches out.
    pub narrowed: Vec<(String, Vec<String>)>,
    /// Declared props no call site passes.
    pub never_passed: Vec<String>,
}

/// Explain what [`shake_program`] does to each file, in the order of `input`.
pub fn explain_program(input: &ProgramInput) -> Vec<Explanation> {
    let mut models = build_models(input);
    let mut never_passed = never_passed(&models);
    stamp_shake_only_bails(&mut models);
    stamp_hidden_transitions(&mut models);
    let plans = run_fixpoint(&models);
    let sources = |values: &[Literal]| values.iter().map(Literal::to_source).collect();
    models
        .iter()
        .map(|model| {
            let plan = &plans[&model.id];
            Explanation {
                id: model.id.clone(),
                bail: plan.reasons.clone(),
                constant: plan.const_fold.iter().map(|(n, v)| (n.clone(), v.to_source())).collect(),
                narrowed: plan.narrow.iter().map(|(n, v)| (n.clone(), sources(v))).collect(),
                never_passed: never_passed.remove(&model.id).unwrap_or_default(),
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn analyze(ast: &Value) -> Value {
        analyze_edges(ast, &[])
    }

    /// The per-file [`Model`] the engine really builds, projected to the fields these
    /// unit tests pin: declared props, `...rest`, the shadowed / `{@debug}` / written
    /// fold-blocking names, the `<svelte:options>` bail, the rendered child calls, and
    /// the escaped components.
    fn analyze_edges(ast: &Value, edges: &[(&str, &str)]) -> Value {
        let edges: Vec<Edge> = edges
            .iter()
            .map(|(local, to)| Edge { from: "/C.svelte".into(), local: (*local).into(), to: (*to).into() })
            .collect();
        let m = build_model_full("/C.svelte", ast, &edges.iter().collect::<Vec<_>>());
        let props = m.props_info.as_ref().map(|p| &p.props);
        json!({
            "props": props.map(|p| p.iter().map(|d| d.name.clone()).collect::<Vec<_>>()).unwrap_or_default(),
            "hasRestProp": m.props_info.as_ref().is_some_and(|p| p.has_rest),
            "shadowed": sorted(m.shadowed.into_iter().collect()),
            "debug": sorted(m.pinned.into_iter().collect()),
            "written": sorted(m.written.into_iter().collect()),
            "implicitReads": sorted(m.implicit_reads.into_keys().collect()),
            "bail": m.bail_reasons,
            "childCalls": m.child_calls.iter().map(|call| json!({
                "childId": call.child_id,
                "start": call.node.span.0,
                "end": call.node.span.1,
            })).collect::<Vec<_>>(),
            "escaped": m.escaped,
        })
    }

    #[test]
    fn extracts_props_and_rest() {
        let ast = json!({
            "type": "Root",
            "instance": { "content": { "body": [
                { "type": "VariableDeclaration", "declarations": [
                    { "type": "VariableDeclarator",
                      "id": { "type": "ObjectPattern", "properties": [
                          { "type": "Property", "key": { "type": "Identifier", "name": "variant" } },
                          { "type": "Property", "key": { "type": "Identifier", "name": "size" } },
                          { "type": "RestElement", "argument": { "type": "Identifier", "name": "rest" } }
                      ] },
                      "init": { "type": "CallExpression",
                                "callee": { "type": "Identifier", "name": "$props" } } }
                ] }
            ] } },
            "fragment": { "type": "Fragment", "nodes": [] }
        });
        let out = analyze(&ast);
        assert_eq!(out["props"], json!(["variant", "size"]));
        assert_eq!(out["hasRestProp"], json!(true));
        assert_eq!(out["shadowed"], json!([]));
    }

    #[test]
    fn collects_each_and_snippet_and_debug_bindings() {
        let ast = json!({
            "type": "Root",
            "instance": Value::Null,
            "fragment": { "type": "Fragment", "nodes": [
                { "type": "EachBlock",
                  "context": { "type": "ObjectPattern", "properties": [
                      { "type": "Property", "key": { "type": "Identifier", "name": "k" },
                        "value": { "type": "Identifier", "name": "item" } } ] },
                  "index": "i" },
                { "type": "SnippetBlock",
                  "expression": { "type": "Identifier", "name": "row" },
                  "parameters": [ { "type": "Identifier", "name": "p" } ] },
                { "type": "DebugTag", "identifiers": [ { "type": "Identifier", "name": "watched" } ] }
            ] }
        });
        let out = analyze(&ast);
        assert_eq!(out["shadowed"], json!(["i", "item", "p", "row"]));
        assert_eq!(out["debug"], json!(["watched"]));
    }

    #[test]
    fn collects_written_names() {
        // A prop reassigned (`label = …`) or `++`ed in the instance script, and one
        // two-way `bind:`ed in the template, are all writes that block folding.
        let ast = json!({
            "type": "Root",
            "instance": { "content": { "body": [
                { "type": "ExpressionStatement", "expression": {
                    "type": "AssignmentExpression", "operator": "=",
                    "left": { "type": "Identifier", "name": "label" },
                    "right": { "type": "Literal", "value": "b" } } },
                { "type": "ExpressionStatement", "expression": {
                    "type": "UpdateExpression", "operator": "++",
                    "argument": { "type": "Identifier", "name": "count" } } }
            ] } },
            "fragment": { "type": "Fragment", "nodes": [
                { "type": "RegularElement", "name": "input", "attributes": [
                    { "type": "BindDirective", "name": "value",
                      "expression": { "type": "Identifier", "name": "bound" } } ] }
            ] }
        });
        assert_eq!(analyze(&ast)["written"], json!(["bound", "count", "label"]));
    }

    #[test]
    fn collects_implicit_reads() {
        // `$store` (script and template), a component tag (bare and dotted), and the
        // `use:` / `transition:` / `animate:` directive names read a binding with no
        // expression identifier. A `$`-name used as a member property,
        // a `class:` directive (whose shorthand has a real identifier) and an
        // `on:` event name do not.
        let ast = json!({
            "type": "Root",
            "instance": { "content": { "body": [
                { "type": "ExpressionStatement", "expression": {
                    "type": "MemberExpression", "computed": false, "start": 0, "end": 21,
                    "object": { "type": "Identifier", "name": "$fromScript", "start": 0, "end": 11 },
                    "property": { "type": "Identifier", "name": "$notARead", "start": 12, "end": 21 } } }
            ] } },
            "fragment": { "type": "Fragment", "nodes": [
                { "type": "ExpressionTag", "expression": { "type": "Identifier", "name": "$store" } },
                { "type": "Component", "name": "Icon", "attributes": [] },
                { "type": "Component", "name": "ns.Root", "attributes": [] },
                { "type": "RegularElement", "name": "div", "attributes": [
                    { "type": "UseDirective", "name": "act.run" },
                    { "type": "TransitionDirective", "name": "fade" },
                    { "type": "AnimateDirective", "name": "flip" },
                    { "type": "ClassDirective", "name": "on" },
                    { "type": "OnDirective", "name": "click" } ] }
            ] }
        });
        assert_eq!(
            analyze(&ast)["implicitReads"],
            json!(["Icon", "act", "fade", "flip", "fromScript", "ns", "store"])
        );
    }

    #[test]
    fn member_writes_are_not_collected() {
        // `o.x = …` and `o.x++` mutate an object, not a scalar prop — never blocked.
        let ast = json!({
            "type": "Root",
            "instance": { "content": { "body": [
                { "type": "ExpressionStatement", "expression": {
                    "type": "AssignmentExpression", "operator": "=",
                    "left": { "type": "MemberExpression", "object": { "type": "Identifier", "name": "o" },
                              "property": { "type": "Identifier", "name": "x" }, "computed": false },
                    "right": { "type": "Literal", "value": 1 } } }
            ] } },
            "fragment": { "type": "Fragment", "nodes": [] }
        });
        assert_eq!(analyze(&ast)["written"], json!([]));
    }

    #[test]
    fn flags_accessors_bail() {
        let ast = json!({
            "type": "Root", "instance": Value::Null,
            "fragment": { "type": "Fragment", "nodes": [
                { "type": "SvelteOptions", "attributes": [ { "type": "Attribute", "name": "accessors" } ] }
            ] }
        });
        assert_eq!(analyze(&ast)["bail"], json!(["<svelte:options accessors>"]));
    }

    #[test]
    fn collects_child_calls_and_escapes_via_edges() {
        // `<Child/>` is a rendered call; `<svelte:component this={Child}>` reads
        // `Child` as a VALUE, so the component escapes.
        let ast = json!({
            "type": "Root",
            "instance": { "content": { "body": [
                { "type": "ImportDeclaration", "specifiers": [
                    { "type": "ImportDefaultSpecifier", "local": { "type": "Identifier", "name": "Child" } } ] }
            ] } },
            "fragment": { "type": "Fragment", "nodes": [
                { "type": "Component", "name": "Child", "start": 50, "end": 59, "attributes": [], "fragment": { "nodes": [] } },
                { "type": "SvelteElement", "name": "svelte:component", "attributes": [
                    { "type": "Attribute", "name": "this", "value": [
                        { "type": "ExpressionTag", "expression": { "type": "Identifier", "name": "Child", "start": 90, "end": 95 } } ] } ] }
            ] }
        });
        let edges = &[("Child", "/Child.svelte")];
        let out = analyze_edges(&ast, edges);
        assert_eq!(out["childCalls"], json!([{ "childId": "/Child.svelte", "start": 50, "end": 59 }]));
        assert_eq!(out["escaped"], json!(["/Child.svelte"]));
    }

    #[test]
    fn barrel_rendered_child_is_attributed_as_a_call() {
        let ast = json!({
            "type": "Root", "instance": Value::Null,
            "fragment": { "type": "Fragment", "nodes": [
                { "type": "Component", "name": "Lib", "start": 0, "end": 6, "attributes": [], "fragment": { "nodes": [] } }
            ] }
        });
        let edges = &[("Lib", "/Lib.svelte")];
        // A barrel-imported `<Lib/>` is attributed as a normal child call now (so
        // its value set is complete and it can fold), not bailed as unobservable.
        assert_eq!(
            analyze_edges(&ast, edges)["childCalls"],
            json!([{ "childId": "/Lib.svelte", "start": 0, "end": 6 }])
        );
    }

    #[test]
    fn namespace_member_render_is_attributed_as_a_call() {
        // `<ns.Lib/>` carries a dotted `name`; the linker emits a `namespace` edge
        // whose `local` is that exact tag, so the engine attributes it by lookup.
        let ast = json!({
            "type": "Root", "instance": Value::Null,
            "fragment": { "type": "Fragment", "nodes": [
                { "type": "Component", "name": "ns.Lib", "start": 0, "end": 9, "attributes": [], "fragment": { "nodes": [] } }
            ] }
        });
        let edges = &[("ns.Lib", "/Lib.svelte")];
        assert_eq!(
            analyze_edges(&ast, edges)["childCalls"],
            json!([{ "childId": "/Lib.svelte", "start": 0, "end": 9 }])
        );
    }
}
