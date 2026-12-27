//! Whole-program analysis (docs/RUST-MIGRATION.md M4): the per-component plan
//! (const-fold / narrow), the whole-program model, and the usage/plan fixpoint —
//! the Rust port of analyze.ts's buildUsage/buildPlan/valueSetFor + dead.ts's
//! decideChain/computeDeadSpans.  Validated by `plans == TS plans`.

use serde_json::{json, Value};
use hashbrown::{HashMap, HashSet};

use crate::analyze::*;
use crate::ast::*;
use crate::dead_code::{compute_fold_spans_ir, FoldSpans};
use crate::eval::{Env, Literal, SetEnv};
use crate::props::*;

/// Floor for the fixpoint iteration bound (see [`fixpoint_iteration_bound`]).
pub(crate) const MIN_FIXPOINT_ITERATIONS: usize = 10;

/// How many refinement rounds the fixpoint may run before giving up.
///
/// Pass-through propagation (docs §13.1) advances exactly one hop per round: a
/// folded owner prop is only visible to the round that reads the PREVIOUS round's
/// folds, so a value forwarded down an N-component chain needs N rounds to reach
/// the leaf. A forwarding chain can be at most as long as the component count, so
/// `components + 1` rounds let every reachable fold converge (the `+ 1` is the
/// extra round that observes the last fold and lets `plans_equal` stop). A
/// [`MIN_FIXPOINT_ITERATIONS`] floor keeps tiny programs unaffected.
///
/// This is not a performance knob: convergence is monotone (dead spans only grow
/// as profiles shrink), so `plans_equal` stops shallow programs in 2-3 rounds and
/// the bound is never approached. It exists purely to guarantee termination if a
/// future non-monotone bug ever makes the plans oscillate — the bound stays finite
/// so we stop on the last stable plans rather than loop forever. Should that
/// insurance ever trigger, the wasted work scales with this bound, i.e. grows with
/// the project's component count rather than staying a fixed constant.
fn fixpoint_iteration_bound(component_count: usize) -> usize {
    MIN_FIXPOINT_ITERATIONS.max(component_count + 1)
}

pub(crate) struct ComponentPlan {
    pub(crate) bail: bool,
    pub(crate) reasons: Vec<String>,
    pub(crate) const_fold: Vec<(String, Literal)>,
    pub(crate) narrow: Vec<(String, Vec<Literal>)>,
    pub(crate) value_sets: Vec<(String, PropValueSet)>,
}

impl ComponentPlan {
    pub(crate) fn empty() -> ComponentPlan {
        ComponentPlan {
            bail: false,
            reasons: Vec::new(),
            const_fold: Vec::new(),
            narrow: Vec::new(),
            value_sets: Vec::new(),
        }
    }
    pub(crate) fn const_env(&self) -> Env {
        self.const_fold.iter().map(|(k, v)| (k.clone(), v.clone())).collect()
    }
    /// Every prop the plan proves constant: `const_fold` plus each one-value
    /// `narrow` set (a fold demoted by `prune_implicitly_read_folds`). The owner env
    /// that resolves a forwarded `<Child v={s}/>` and the one that decides whether
    /// its attribute is removable must BOTH see it, or the child folds `v` while
    /// `v={s}` stays and leaks into the child's `...rest`. Mirrors analyze.ts
    /// `provenConstants`.
    pub(crate) fn proven_env(&self) -> Env {
        let mut env = self.const_env();
        for (k, v) in &self.narrow {
            if let [only] = v.as_slice() {
                env.insert(k.clone(), only.clone());
            }
        }
        env
    }
    pub(crate) fn set_env(&self) -> SetEnv {
        self.narrow.iter().map(|(k, v)| (k.clone(), v.clone())).collect()
    }
}

pub(crate) fn is_fold_blocked(model: &Model, name: &str) -> bool {
    model.shadowed.contains(name) || model.pinned.contains(name) || model.written.contains(name)
}

/// Demote to `narrow` every folded prop that is read IMPLICITLY
/// (`Model::implicit_reads`: `$name`, `<name/>`, `use:name`, …) at a node the plan
/// does not delete. A folded prop is substituted and leaves the `$props()`
/// signature, but no literal can be substituted at those positions, so a surviving
/// implicit read would dangle. A read inside a branch the plan kills is fine.
/// The demoted prop keeps its single value as a one-element `narrow` set: narrowing
/// never substitutes or drops the prop, yet still kills every branch the value
/// excludes. Dropping the value instead would SHRINK the dead spans and break the
/// fixpoint's monotonicity (the plans oscillate until the round cap). Should the
/// set evaluate weaker than the constant somewhere, the spans could still shrink
/// and expose further reads, so this repeats until stable. Mirrors analyze.ts
/// `pruneImplicitlyReadFolds`.
fn prune_implicitly_read_folds(model: &Model, plan: &mut ComponentPlan) {
    if model.implicit_reads.is_empty() {
        return;
    }
    let props = match &model.props_info {
        Some(pi) => &pi.props,
        None => return,
    };
    loop {
        let env = remap_to_local_names(&plan.const_env(), model);
        let set_env = remap_to_local_names(&plan.set_env(), model);
        let dead = compute_fold_spans_ir(&model.ir.fragment, &env, &set_env).dead;
        let mut changed = false;
        for decl in props {
            let local = match &decl.local {
                Some(l) => l,
                None => continue,
            };
            let survives = model
                .implicit_reads
                .get(local)
                .is_some_and(|spans| spans.iter().any(|&span| !span_in_spans(span, &dead)));
            if !survives {
                continue;
            }
            if let Some(i) = plan.const_fold.iter().position(|(name, _)| name == &decl.name) {
                let (name, value) = plan.const_fold.remove(i);
                plan.narrow.push((name, vec![value]));
                changed = true;
            }
        }
        if !changed {
            return;
        }
    }
}

/// Remap an env keyed by EXTERNAL prop name (`constFold` / `narrow`) to one keyed
/// by the LOCAL binding name each prop introduces.  Call-site analysis and
/// call-site attribute dropping work off the external name (`prop` in `prop:
/// alias`), but every body/template reference uses the local name (`alias`), so
/// substitution, branch folding and CSS must look values up by local.  A prop in
/// `constFold`/`narrow` always has a single-identifier local by construction
/// (`build_plan` never folds a `None`-local or shadowed prop), so every entry maps
/// cleanly; an external name with no matching declared local is dropped.  Mirrors
/// `remapToLocalNames` in analyze.ts.
pub(crate) fn remap_to_local_names<V: Clone>(map: &HashMap<String, V>, model: &Model) -> HashMap<String, V> {
    if map.is_empty() {
        return map.clone(); // common case: nothing folds
    }
    let mut local_by_name: HashMap<&str, &str> = HashMap::new();
    if let Some(pi) = &model.props_info {
        for decl in &pi.props {
            if let Some(local) = &decl.local {
                local_by_name.insert(&decl.name, local);
            }
        }
    }
    let mut out = HashMap::new();
    for (name, value) in map {
        if let Some(local) = local_by_name.get(name.as_str()) {
            out.insert((*local).to_string(), value.clone());
        }
    }
    out
}

pub(crate) fn build_plan(
    model: &Model,
    sites: Option<&Vec<LiveSite>>,
    owner_envs: &OwnerEnvs,
) -> ComponentPlan {
    let mut plan = ComponentPlan::empty();
    if !model.bail_reasons.is_empty() {
        plan.bail = true;
        plan.reasons = model.bail_reasons.clone();
        return plan;
    }
    let props = match &model.props_info {
        Some(pi) if !pi.props.is_empty() => &pi.props,
        _ => return plan,
    };
    let sites = match sites {
        Some(s) if !s.is_empty() => s,
        _ => return plan,
    };
    for decl in props {
        // A `None` local is a nested-pattern entry (`prop: { x }`): there is no
        // single identifier to substitute or drop, so it is never foldable.  The
        // shadow guard tests the LOCAL name (the entity the body references): a
        // name also bound elsewhere is a different entity, so folding it corrupts
        // that binding.  Monomorphization honors the SAME two predicates (mono.ts).
        // Value sets and const_fold/narrow stay keyed by the EXTERNAL name below.
        match &decl.local {
            Some(local) if !is_fold_blocked(model, local) => {}
            _ => continue,
        }
        let set = value_set_for(decl, sites, owner_envs);
        let (dynamic, top) = (set.dynamic, set.top);
        let len = set.values.len();
        plan.value_sets.push((decl.name.clone(), set));
        if dynamic || top {
            continue;
        }
        if len == 1 {
            let v = plan.value_sets.last().unwrap().1.values[0].clone();
            if !v.is_foldable() {
                continue;
            }
            // A folded prop leaves `$props()`, which would hand a value some site still
            // passes to `...rest`. As a one-value set it keeps its place and decides the
            // same branches.
            let has_rest = model.props_info.as_ref().is_some_and(|p| p.has_rest);
            if has_rest && sites.iter().any(|site| keeps_passing(site, &decl.name, owner_envs)) {
                plan.narrow.push((decl.name.clone(), vec![v]));
            } else {
                plan.const_fold.push((decl.name.clone(), v));
            }
        } else if len >= 2 {
            let vs = plan.value_sets.last().unwrap().1.values.clone();
            plan.narrow.push((decl.name.clone(), vs));
        }
    }
    prune_implicitly_read_folds(model, &mut plan);
    plan
}

/// The source-level fields later phases need from one rendered component. Keeping
/// this flat avoids cloning the component's entire descendant fragment into every
/// analysis/mono record: later phases need only attributes plus a compact summary
/// of each direct body node.
#[derive(Clone)]
pub(crate) struct CallSiteNode {
    pub(crate) name: String,
    pub(crate) span: Span,
    pub(crate) attributes: Box<[Value]>,
    pub(crate) body: Box<[CallBodyNode]>,
}

#[derive(Clone)]
pub(crate) struct CallBodyNode {
    pub(crate) span: Span,
    pub(crate) kind: CallBodyKind,
}

#[derive(Clone)]
pub(crate) enum CallBodyKind {
    Snippet(Option<String>),
    Inert,
    Children,
}

pub(crate) struct ChildCall {
    pub(crate) child_id: String,
    pub(crate) node: CallSiteNode,
    /// Parsed once during model construction and borrowed by every fixpoint round.
    /// This replaces rebuilding the same explicit-prop map on each round.
    pub(crate) site: CallSite,
}

pub(crate) struct Model {
    pub(crate) id: String,
    pub(crate) ast: Value,
    /// The typed template IR (M4), built once from `ast`. The fixpoint's dead-branch
    /// scan reads it instead of re-walking `ast` each round. It coexists with `ast` by
    /// design: the IR types only the template STRUCTURE, while the engine's other phases
    /// (shake_body, css, fold) read `ast` as `Value` (see `ir.rs` module docs).
    pub(crate) ir: crate::ir::Root,
    pub(crate) props_info: Option<PropsInfo>,
    /// The inputs this component can observe (docs §PR4) — drives the reverse pass.
    pub(crate) reachable_inputs: ReachableInputs,
    /// EXTERNAL names of props this component DECLARES but never READS (docs §PR7).
    /// Source-only, computed once here; the transform gates its use on the plan.
    pub(crate) unread_declared: HashSet<String>,
    pub(crate) shadowed: HashSet<String>,
    /// Names read where only a bare identifier may stand (`{@debug name}`,
    /// `export { name }`) — never folded (see `is_fold_blocked`).
    pub(crate) pinned: HashSet<String>,
    /// Prop names the component WRITES TO — never folded (see `is_fold_blocked`).
    pub(crate) written: HashSet<String>,
    /// Bindings read through a non-identifier position (`$name`, `<name/>`,
    /// `use:name`, …), with the spans that read them — see `collect_implicit_reads`.
    pub(crate) implicit_reads: HashMap<String, Vec<Span>>,
    /// Owner-local, provably-constant primitive bindings (docs §13.1), keyed by the
    /// LOCAL name a forwarded call-site expression references — merged into the
    /// owner's fold env so `<Child {count}/>` (an unmutated `let count = $state(0)`
    /// / `const count = 0`) folds in the child. Static per file (`compute_script_const_env`).
    pub(crate) script_const_env: HashMap<String, Literal>,
    /// Flat call-site records for every rendered child, in source order.
    pub(crate) child_calls: Vec<ChildCall>,
    pub(crate) escaped: Vec<String>,
    /// The component has a `<style>` and code that edits classes or attributes of a DOM
    /// node, so its markup does not say which selectors match (see `edits_dom`).
    pub(crate) styles_from_script: bool,
    /// Whatever a component, snippet or slot renders may carry a local transition. Built
    /// from this file alone (`may_render_transition`), then `stamp_hidden_transitions`
    /// makes it a fact of the whole program: that content is written in another place or
    /// file.
    pub(crate) hidden_transitions: bool,
    pub(crate) bail_reasons: Vec<String>,
}

pub(crate) fn build_model_full(id: &str, ast: Value, edges: &[&Value]) -> Model {
    let imports = edge_imports(edges);
    let props_info = declared_props_full(&ast);
    let reachable_inputs = compute_reachable_inputs(&ast, &props_info);
    // The template binder scan runs over the typed IR (built via Value→IR — only the
    // template-structure walks use it, see ir.rs). The instance-script half of
    // `template_bindings_ir` stays a Value walk; embedded template JS is delegated to
    // the same Value `collect_written`.
    let ir_root = crate::ir::from_value(&ast);
    let (shadowed_vec, pinned_vec, written_vec) = template_bindings_ir(&ast, &ir_root);
    let shadowed: HashSet<String> = shadowed_vec.into_iter().collect();
    let pinned: HashSet<String> = pinned_vec.into_iter().collect();
    let written: HashSet<String> = written_vec.into_iter().collect();
    let implicit_reads = collect_implicit_reads(&ast);
    let unread_declared = compute_unread_declared(&ast, &props_info, &shadowed, &pinned, &written, &implicit_reads);
    let props_declaration = props_info.as_ref().map(|p| p.declaration.clone()).unwrap_or(Value::Null);
    let script_const_env = compute_script_const_env(&ast, &props_declaration, &written);
    let mut bail_reasons = component_bail(&ast);
    if props_info.as_ref().map(|p| p.shares_statement).unwrap_or(false) {
        bail_reasons.push("$props() shares a multi-declarator statement".to_string());
    }
    let mut child_calls = Vec::new();
    walk(get(&ast, "fragment"), &mut |n| {
        if str_eq(n, "type", "Component") {
            if let Some(name) = n.get("name").and_then(Value::as_str) {
                if let Some(cid) = imports.get(name) {
                    let body = arr(get(n, "fragment"), "nodes")
                        .iter()
                        .map(|body_node| {
                            let kind = match type_of(body_node) {
                                Some("SnippetBlock") => {
                                    let expr = get(body_node, "expression");
                                    let name = if str_eq(expr, "type", "Identifier") {
                                        expr.get("name").and_then(Value::as_str).map(str::to_string)
                                    } else {
                                        None
                                    };
                                    CallBodyKind::Snippet(name)
                                }
                                Some("Comment") => CallBodyKind::Inert,
                                Some("Text") if text_data(body_node).trim().is_empty() => {
                                    CallBodyKind::Inert
                                }
                                _ => CallBodyKind::Children,
                            };
                            CallBodyNode {
                                span: (off(body_node, "start"), off(body_node, "end")),
                                kind,
                            }
                        })
                        .collect::<Vec<_>>()
                        .into_boxed_slice();
                    child_calls.push(ChildCall {
                        child_id: cid.clone(),
                        node: CallSiteNode {
                            name: name.to_string(),
                            span: (off(n, "start"), off(n, "end")),
                            attributes: arr(n, "attributes").to_vec().into_boxed_slice(),
                            body,
                        },
                        site: read_call_site(n),
                    });
                }
            }
        }
    });
    let props_pattern = props_info.as_ref().map(|p| &p.pattern);
    let styles_from_script = !get(&ast, "css").is_null() && edits_dom(&ast, props_pattern);
    let hidden_transitions = may_render_transition(&ast, &imports, &shadowed);
    let imported = imported_locals(&ast);
    let escaped = escaped_components_ir(&ast, &ir_root, &imports, &imported, &namespace_locals(&ast));
    Model {
        id: id.to_string(),
        ast,
        ir: ir_root,
        props_info,
        reachable_inputs,
        unread_declared,
        shadowed,
        pinned,
        written,
        implicit_reads,
        script_const_env,
        child_calls,
        escaped,
        styles_from_script,
        hidden_transitions,
        bail_reasons,
    }
}

pub(crate) type Plans = HashMap<String, ComponentPlan>;

/// Stamp {@link MODULE_ESCAPE_REASON} on every model listed in the input's
/// `escaped` array (analyze.ts §4.2 `stampModuleEscapes`): components with a
/// consumer outside the `.svelte` graph.  Ids not in the program are ignored.  The
/// single injection point `shake_program_with_mono_value` and
/// `find_never_passed_props` share.
pub(crate) fn stamp_module_escapes(models: &mut [Model], input: &Value) {
    let escaped: HashSet<&str> = input
        .get("escaped")
        .and_then(Value::as_array)
        .map(|a| a.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    if escaped.is_empty() {
        return;
    }
    for m in models.iter_mut() {
        if escaped.contains(m.id.as_str())
            && !m.bail_reasons.iter().any(|r| r == MODULE_ESCAPE_REASON)
        {
            m.bail_reasons.push(MODULE_ESCAPE_REASON.to_string());
        }
    }
}

/// Stamp the bails that only the shake needs: nothing here makes a prop profile
/// unknowable to [`find_never_passed_props`]. Mirrors analyze.ts `stampShakeOnlyBails`.
///  - A component whose code edits classes or attributes of its own markup. Folding a
///    prop can turn a dynamic attribute into a static one, from which Svelte concludes
///    that a selector never matches; the script would have made it match.
///  - A component rendered under a tag its owner also binds elsewhere (`{#each list as
///    Widget}<Widget/>`). Scopes are not modelled, so any such tag may be another
///    component, whose attributes must not be edited after this one's props.
pub(crate) fn stamp_shake_only_bails(models: &mut [Model]) {
    let mut rebound: HashSet<String> = HashSet::new();
    for m in models.iter_mut() {
        if m.styles_from_script {
            m.bail_reasons.push(DOM_STYLE_REASON.to_string());
        }
        for call in &m.child_calls {
            if m.shadowed.contains(call.node.name.split('.').next().unwrap_or_default()) {
                rebound.insert(call.child_id.clone());
            }
        }
    }
    for m in models.iter_mut() {
        if rebound.contains(&m.id) {
            m.bail_reasons.push(REBOUND_TAG_REASON.to_string());
        }
    }
}

pub(crate) fn stamp_hidden_transitions(models: &mut [Model]) {
    let hidden_transitions = models.iter().any(|m| m.hidden_transitions);
    for m in models.iter_mut() {
        m.hidden_transitions = hidden_transitions;
    }
}

pub(crate) type Usage<'a> = HashMap<&'a str, Vec<LiveSite<'a>>>;

pub(crate) fn build_usage<'a>(models: &'a [Model], fold_spans: &HashMap<String, FoldSpans>) -> Usage<'a> {
    // Each owner's (child_id, call_site) pairs are independent; compute them per model
    // (fanned across cores on native), then group. `par_iter().collect()` keeps the
    // per-model order, and grouping walks models in order, so each child profile's
    // call-site order is identical to the sequential build (it feeds mono's
    // first-caller keying, so the order must not drift).
    let one = |model: &'a Model| -> Vec<(&'a str, LiveSite<'a>)> {
        let spans = fold_spans.get(&model.id);
        model
            .child_calls
            .iter()
            .filter_map(|call| {
                if spans.is_some_and(|s| span_in_spans(call.node.span, &s.dead)) {
                    return None; // folded-away call site: excluded from the child's profile
                }
                let frozen = spans.is_some_and(|s| span_in_spans(call.node.span, &s.reemitted));
                Some((call.child_id.as_str(), LiveSite { site: &call.site, owner: &model.id, frozen }))
            })
            .collect()
    };
    let per_model: Vec<Vec<(&str, LiveSite)>> = {
        use rayon::prelude::*;
        models.par_iter().map(one).collect()
    };
    let mut usage: Usage<'a> = HashMap::new();
    for pairs in per_model {
        for (child_id, site) in pairs {
            usage.entry(child_id).or_default().push(site);
        }
    }
    usage
}

/// Each owner's fold + narrow env for this round: the PREVIOUS round's `constFold`
/// and `narrow`, both remapped to LOCAL names (a forwarded expression references
/// props by their local binding). Computed once per owner per round — no O(n²).
/// Mirrors the memoized `ownerEnv` in analyze.ts's buildPlans.
fn owner_envs_for(models: &[Model], prev: &Plans) -> OwnerEnvs {
    // Per-owner and independent; the result is an id-keyed map, so fanning it across
    // cores (native) is a pure speedup with no order dependence.
    let one = |model: &Model| -> Option<(String, OwnerEnv)> {
        // A bailed owner still forwards its own SCRIPT CONSTANTS unchanged — its
        // bail only makes ITS props unobservable, but it keeps rendering its call
        // sites (docs §4.2), so `script_const_env` (a static source fact)
        // participates regardless of `plan.bail`. Only the fold/narrow derived from
        // the owner's OWN prop plan is gated on a present, non-bailed plan.
        let plan = prev.get(&model.id);
        let foldable = plan.map(|p| !p.bail).unwrap_or(false);
        let folded_props = match plan {
            Some(p) if foldable => remap_to_local_names(&p.proven_env(), model),
            _ => HashMap::new(),
        };
        let narrow = match plan {
            Some(p) if foldable && !p.narrow.is_empty() => remap_to_local_names(&p.set_env(), model),
            _ => HashMap::new(),
        };
        let fold = merge_script_consts(&model.script_const_env, folded_props);
        if !fold.is_empty() || !narrow.is_empty() {
            Some((model.id.clone(), OwnerEnv { fold, narrow }))
        } else {
            None
        }
    };
    {
        use rayon::prelude::*;
        models.par_iter().filter_map(one).collect()
    }
}

/// Merge an owner's static script constants ([`Model::script_const_env`]) with its
/// remapped folded props into one fold env. The two key spaces are DISJOINT by
/// construction — a folded prop is keyed by its `$props()` LOCAL binding name, a
/// script const by its top-level declarator name, and a `const`/`let` reusing a
/// prop's local name is a JS redeclaration error — so the merge is order-independent
/// (folded props applied last purely to document that). Mirrors `mergeScriptConsts`.
pub(crate) fn merge_script_consts(script_consts: &HashMap<String, Literal>, folded_props: Env) -> Env {
    if script_consts.is_empty() {
        return folded_props;
    }
    if folded_props.is_empty() {
        return script_consts.clone();
    }
    let mut merged = script_consts.clone();
    for (k, v) in folded_props {
        merged.insert(k, v);
    }
    merged
}

pub(crate) fn build_plans(models: &[Model], usage: &Usage<'_>, prev: &Plans) -> Plans {
    let owner_envs = owner_envs_for(models, prev);
    let build = |m: &Model| (m.id.clone(), build_plan(m, usage.get(m.id.as_str()), &owner_envs));
    {
        use rayon::prelude::*;
        models.par_iter().map(build).collect()
    }
}

pub(crate) fn fold_spans_for_plans(models: &[Model], plans: &Plans) -> HashMap<String, FoldSpans> {
    // Dead spans are derived from the TEMPLATE, which references props by their
    // LOCAL binding name — so the fold/narrow envs (keyed by external prop name)
    // must be remapped here.  This MUST match the transform's own remap exactly,
    // or the fixpoint and the edit could disagree on what folds (unsound).
    let one = |model: &Model| -> Option<(String, FoldSpans)> {
        let plan = &plans[&model.id];
        if plan.bail {
            return None;
        }
        let env = remap_to_local_names(&plan.const_env(), model);
        let set_env = remap_to_local_names(&plan.set_env(), model);
        let spans = compute_fold_spans_ir(&model.ir.fragment, &env, &set_env);
        if spans.dead.is_empty() && spans.reemitted.is_empty() {
            None
        } else {
            Some((model.id.clone(), spans))
        }
    };
    {
        use rayon::prelude::*;
        models.par_iter().filter_map(one).collect()
    }
}

pub(crate) fn plans_equal(a: &Plans, b: &Plans) -> bool {
    if a.len() != b.len() {
        return false;
    }
    for (id, pa) in a {
        let pb = match b.get(id) {
            Some(p) => p,
            None => return false,
        };
        if pa.bail != pb.bail || pa.const_fold != pb.const_fold || pa.narrow != pb.narrow {
            return false;
        }
    }
    true
}

pub(crate) fn run_fixpoint(models: &[Model]) -> Plans {
    // Round 0 uses an empty owner env (no folds yet): a forwarded expression folds
    // only when it is a pure literal expression. Each later round evaluates
    // forwarded expressions against the PREVIOUS round's folds (docs §13.1),
    // keeping the derivation order-independent and monotone toward more folding.
    let no_plans: Plans = HashMap::new();
    let mut plans = build_plans(models, &build_usage(models, &HashMap::new()), &no_plans);
    let bound = fixpoint_iteration_bound(models.len());
    for _ in 0..bound {
        let fold_spans = fold_spans_for_plans(models, &plans);
        let next = build_plans(models, &build_usage(models, &fold_spans), &plans);
        if plans_equal(&plans, &next) {
            plans = next;
            break;
        }
        plans = next;
    }
    plans
}

/// Per-component props that NO call site in the program passes (explicit,
/// `bind:`, spread, or body/`{#snippet}` content). The Rust counterpart of
/// analyze.ts `findNeverPassedProps`: high-confidence only — bailed/escaped
/// components and zero-call-site entries are skipped, and a prop is flagged only
/// when EVERY site neither names it nor carries a spread that could set it. Takes
/// the batched AnalyzeInput Value (files with embedded `ast`, edges) and returns
/// `{ fileId: [{ name, start, end }] }`. Value-in/Value-out so a native (napi)
/// caller never serializes the AST across a boundary.
pub fn find_never_passed_props(input: &Value) -> Value {
    // Group resolved edges by their owning file, holding each edge BY REFERENCE (the
    // edges live in `input` for the whole call) so the whole edge set is not cloned.
    let mut edges_by_from: HashMap<&str, Vec<&Value>> = HashMap::new();
    for e in input.get("edges").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]) {
        if let Some(from) = e.get("from").and_then(Value::as_str) {
            edges_by_from.entry(from).or_default().push(e);
        }
    }
    // Per-file model building is pure and independent, so we fan it out across cores
    // (it dominates the scan's wall-clock). The order of the resulting `Vec<Model>`
    // is irrelevant — escapes are unioned and usage is keyed by id below — so this is
    // purely a speedup, not a behavior change.
    let files = input.get("files").and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[]);
    let build_one = |f: &Value| -> Option<Model> {
        let id = f.get("id").and_then(Value::as_str)?;
        let ast = f.get("ast").cloned().unwrap_or(Value::Null);
        let empty = Vec::new();
        let edges = edges_by_from.get(id).unwrap_or(&empty);
        Some(build_model_full(id, ast, edges))
    };
    let mut models: Vec<Model> = {
        use rayon::prelude::*;
        files.par_iter().filter_map(build_one).collect()
    };

    // Program-wide escape bail (analyze.ts §4.1), same as the whole-program shake.
    let mut escaped = HashSet::new();
    for m in &models {
        for id in &m.escaped {
            escaped.insert(id.clone());
        }
    }
    for m in &mut models {
        if escaped.contains(&m.id) && !m.bail_reasons.iter().any(|r| r == ESCAPE_REASON) {
            m.bail_reasons.push(ESCAPE_REASON.to_string());
        }
    }
    // Consumers outside the `.svelte` graph escape too (analyze.ts §4.2), so a prop
    // they pass is never mis-reported as never-passed.
    stamp_module_escapes(&mut models, input);

    // Every textual call site counts (no dead-span filtering): a prop passed only
    // at a folded-away site is still author-written, so we do not flag it.
    let usage = build_usage(&models, &HashMap::new());

    let mut out = serde_json::Map::new();
    for m in &models {
        if !m.bail_reasons.is_empty() {
            continue;
        }
        let props = match &m.props_info {
            Some(p) if !p.props.is_empty() => &p.props,
            _ => continue,
        };
        let sites = match usage.get(m.id.as_str()) {
            Some(s) if !s.is_empty() => s,
            _ => continue,
        };
        let mut arr: Vec<Value> = Vec::new();
        for decl in props {
            let maybe_passed = sites
                .iter()
                .any(|live| live.site.had_spread || live.site.explicit.contains_key(&decl.name));
            if maybe_passed {
                continue;
            }
            arr.push(json!({
                "name": decl.name,
                "start": off(&decl.property, "start"),
                "end": off(&decl.property, "end")
            }));
        }
        if !arr.is_empty() {
            out.insert(m.id.clone(), Value::Array(arr));
        }
    }
    Value::Object(out)
}
