//! Turn the module graph a bundler built into the engine's input: which tag renders
//! which component, and which components have a consumer the engine cannot read
//! (docs/REARCHITECTURE.md §4.3).
//!
//! Soundness rests on the graph being CLOSED: a bundled component is reachable only from
//! a module of its own graph or through an entry.  So every reference to a component is a
//! call site the engine attributes, a re-export we follow, or a use that marks the
//! component escaped.  Whatever the facts do not explain is caught by comparing them with
//! the imports the bundler itself linked.

use std::collections::{BTreeMap, BTreeSet};

use hashbrown::{HashMap, HashSet};
use serde::Deserialize;

/// The name an import binds from its source when it is the whole namespace object.
const NAMESPACE: &str = "*";
const DEFAULT: &str = "default";
const SVELTE_EXT: &str = ".svelte";

/// The module graph, as `src/graph.ts` describes it.
#[derive(Deserialize)]
pub struct CapturedGraph {
    pub environments: Vec<CapturedEnvironment>,
}

#[derive(Deserialize)]
pub struct CapturedEnvironment {
    modules: Vec<Module>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Module {
    id: String,
    entry: bool,
    live: bool,
    /// Every module the bundler linked this one to.
    imports: Vec<String>,
    /// Resolution of each specifier the facts mention.
    resolved: HashMap<String, String>,
    #[serde(flatten)]
    kind: ModuleKind,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum ModuleKind {
    /// `None`: the module could not be parsed.
    Js { facts: Option<JsFacts> },
    Svelte { code: String, facts: Option<SvelteFacts> },
}

#[derive(Deserialize)]
struct ImportBinding {
    source: String,
    imported: String,
    local: String,
}

#[derive(Deserialize)]
struct ReExport {
    source: String,
    imported: String,
    exported: String,
}

#[derive(Deserialize)]
struct LocalExport {
    local: String,
    exported: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsFacts {
    imports: Vec<ImportBinding>,
    re_exports: Vec<ReExport>,
    star_exports: Vec<String>,
    local_exports: Vec<LocalExport>,
    declared_exports: Vec<String>,
    value_uses: Vec<String>,
    dynamic_imports: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SvelteFacts {
    imports: Vec<ImportBinding>,
    untracked_sources: Vec<String>,
    member_tags: Vec<String>,
    namespace_value_uses: Vec<String>,
    has_hidden_callers: bool,
}

/// The program the engine analyzes, by its own ids: a component's is its bundler id with
/// `.svelte` at the end, which a `.svx` lacks.
pub struct Program {
    /// In the order the graph lists them, which numbers the specialized copies.
    pub components: Vec<Component>,
    pub edges: Vec<Edge>,
    /// The components with a consumer the engine cannot see.
    pub escaped: HashSet<String>,
}

pub struct Component {
    pub id: String,
    /// The bundler's id.
    pub module: String,
    pub code: String,
}

/// In `from`, the tag `local` renders `to`.
pub struct Edge {
    pub from: String,
    pub local: String,
    pub to: String,
}

/// What an exported name denotes, as far as components are concerned.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Target<'a> {
    Component(&'a str),
    /// The namespace object of a module: any of its exports may be used.
    Namespace(&'a str),
}

/// A name imported from a specifier.
#[derive(Clone, Copy)]
struct Origin<'a> {
    source: &'a str,
    imported: &'a str,
}

/// A JS module's exports by name; `None` for one that cannot be an imported component.
type Exports<'a> = HashMap<&'a str, Option<Origin<'a>>>;

/// Link `graph`; the modules in `preserved` are escaped whatever their use.
pub fn link_graph(graph: &CapturedGraph, preserved: &[String]) -> Program {
    let view = View::new(graph.environments.iter(), preserved);
    let engine_ids = assign_engine_ids(&view.components);

    let mut components = Vec::with_capacity(view.components.len());
    let mut edges = Vec::new();
    for component in &view.components {
        let id = &engine_ids[component.id];
        for (&local, &child) in &component.renders {
            // A component that did not survive tree-shaking is not analyzed: it is left as
            // written, and the real build verifies that it stays dead.
            let Some(to) = engine_ids.get(child) else { continue };
            edges.push(Edge { from: id.clone(), local: local.to_string(), to: to.clone() });
        }
        components.push(Component {
            id: id.clone(),
            module: component.id.to_string(),
            code: component.code.to_string(),
        });
    }
    let escaped = view.escaped.iter().filter_map(|id| engine_ids.get(id).cloned()).collect();
    Program { components, edges, escaped }
}

impl CapturedGraph {
    /// Treat the components in `ids` as ones nothing is known about, which leaves them as
    /// written and escapes whatever they import.
    pub fn forget(&mut self, ids: &HashSet<String>) {
        for module in self.environments.iter_mut().flat_map(|e| &mut e.modules) {
            if let ModuleKind::Svelte { facts, .. } = &mut module.kind {
                if ids.contains(&module.id) {
                    *facts = None;
                }
            }
        }
    }
}

/// What `after` does with components that `before` did not, as messages; empty when a
/// decision made on `before` also holds for `after`.  Both describe one environment.
/// Doing LESS is fine: the shake itself removes imports and call sites.
pub fn graph_regressions(before: &CapturedEnvironment, after: &CapturedEnvironment) -> Vec<String> {
    let old = View::new([before], &[]);
    let now = View::new([after], &[]);
    let (old_components, now_components) = (old.component_ids(), now.component_ids());
    let old_edges: HashSet<_> = old.edges(&old_components).collect();

    let appeared = now_components
        .iter()
        .filter(|id| !old_components.contains(*id))
        .map(|id| format!("{id} is now part of the bundle"));
    let rendered = now
        .edges(&now_components)
        .filter(|edge| !old_edges.contains(edge))
        .map(|(owner, _, child)| format!("{owner} now renders {child}"));
    let escaped = now
        .escaped
        .difference(&old.escaped)
        .map(|id| format!("{id} is now used outside a component's markup"));
    appeared.chain(rendered).chain(escaped).collect()
}

struct LiveComponent<'a> {
    id: &'a str,
    code: &'a str,
    /// Tag -> the component it renders.
    renders: BTreeMap<&'a str, &'a str>,
}

/// One program out of every environment's live components.
struct View<'a> {
    components: Vec<LiveComponent<'a>>,
    escaped: BTreeSet<&'a str>,
}

impl<'a> View<'a> {
    fn new(
        environments: impl IntoIterator<Item = &'a CapturedEnvironment>,
        preserved: &'a [String],
    ) -> Self {
        let mut escaped: BTreeSet<&str> = preserved.iter().map(String::as_str).collect();
        let linkers: Vec<_> = environments.into_iter().map(Linker::new).collect();
        for linker in &linkers {
            linker.escape_consumed(&mut escaped);
        }
        let components = merge_components(&linkers, &mut escaped);
        View { components, escaped }
    }

    fn component_ids(&self) -> BTreeSet<&'a str> {
        self.components.iter().map(|c| c.id).collect()
    }

    /// `(owner, tag, child)` for every tag that renders one of `components`.
    fn edges<'v>(
        &'v self,
        components: &'v BTreeSet<&'a str>,
    ) -> impl Iterator<Item = (&'a str, &'a str, &'a str)> + 'v {
        self.components
            .iter()
            .flat_map(|c| c.renders.iter().map(|(&tag, &child)| (c.id, tag, child)))
            .filter(|(_, _, child)| components.contains(child))
    }
}

/// All environments must share ONE shake result: server HTML hydrated by a client that
/// folded different branches is a hydration mismatch.  A component whose source or
/// bindings differ between environments has no single source to shake, so it is left out
/// and everything it can render escapes.
fn merge_components<'a>(
    linkers: &[Linker<'a>],
    escaped: &mut BTreeSet<&'a str>,
) -> Vec<LiveComponent<'a>> {
    let mut merged: Vec<LiveComponent> = Vec::new();
    let mut index: HashMap<&str, usize> = HashMap::new();
    let mut excluded: HashSet<&str> = HashSet::new();
    for linker in linkers {
        for module in linker.in_order.iter().filter(|m| m.live) {
            let ModuleKind::Svelte { code, facts } = &module.kind else { continue };
            let id = module.id.as_str();
            let renders = facts.as_ref().map(|f| linker.renders(module, f)).unwrap_or_default();
            let previous = index.get(id).map(|&i| &merged[i]);
            let divergent = previous.is_some_and(|p| p.code != code || p.renders != renders);
            if divergent || facts.is_none() || excluded.contains(id) {
                escaped.extend(renders.values());
                escaped.extend(previous.iter().flat_map(|p| p.renders.values()));
                escaped.insert(id);
                excluded.insert(id);
            } else if previous.is_none() {
                index.insert(id, merged.len());
                merged.push(LiveComponent { id, code, renders });
            }
        }
    }
    merged.retain(|c| !excluded.contains(c.id));
    merged
}

/// Resolves what each module of one environment does with the components it can name.
struct Linker<'a> {
    in_order: &'a [Module],
    modules: HashMap<&'a str, &'a Module>,
    /// Of every JS module that could be parsed.
    exports: HashMap<&'a str, Exports<'a>>,
}

impl<'a> Linker<'a> {
    fn new(environment: &'a CapturedEnvironment) -> Self {
        let in_order = environment.modules.as_slice();
        let exports = in_order
            .iter()
            .filter_map(|m| match &m.kind {
                ModuleKind::Js { facts: Some(facts) } => Some((m.id.as_str(), exports_of(facts))),
                _ => None,
            })
            .collect();
        Linker { in_order, modules: in_order.iter().map(|m| (m.id.as_str(), m)).collect(), exports }
    }

    /// Add every component this environment uses in a way the engine cannot attribute.
    fn escape_consumed(&self, escaped: &mut BTreeSet<&'a str>) {
        for module in self.in_order {
            if module.entry {
                self.escape_module(&module.id, escaped);
            }
            // A module with no surviving code runs nothing, so it consumes nothing.  Its
            // re-exports are still followed, from the modules that import through it.
            if !module.live {
                continue;
            }
            match &module.kind {
                ModuleKind::Js { facts: Some(facts) } => self.link_js(module, facts, escaped),
                ModuleKind::Svelte { facts: Some(facts), .. } => {
                    self.link_svelte(module, facts, escaped)
                }
                ModuleKind::Js { facts: None } | ModuleKind::Svelte { facts: None, .. } => {
                    for id in &module.imports {
                        self.escape_module(id, escaped);
                    }
                }
            }
        }
    }

    fn link_js(&self, module: &'a Module, facts: &'a JsFacts, escaped: &mut BTreeSet<&'a str>) {
        let used: HashSet<&str> = facts.value_uses.iter().map(String::as_str).collect();
        for import in facts.imports.iter().filter(|i| used.contains(i.local.as_str())) {
            self.escape_target(self.lookup_import(module, import.origin()), escaped);
        }
        self.escape_sources(module, &facts.dynamic_imports, escaped);
        let sources = (facts.imports.iter().map(|i| &i.source))
            .chain(facts.re_exports.iter().map(|r| &r.source))
            .chain(&facts.star_exports)
            .chain(&facts.dynamic_imports);
        self.escape_unexplained(module, sources, escaped);
    }

    fn link_svelte(
        &self,
        module: &'a Module,
        facts: &'a SvelteFacts,
        escaped: &mut BTreeSet<&'a str>,
    ) {
        if facts.has_hidden_callers {
            escaped.insert(&module.id);
        }
        self.escape_sources(module, &facts.untracked_sources, escaped);

        let value_used: HashSet<&str> =
            facts.namespace_value_uses.iter().map(String::as_str).collect();
        let tags = member_tags_by_root(facts);
        for import in &facts.imports {
            // The engine bails a directly bound component used as a value by itself.  A
            // namespace it can only read through `<ns.X/>` tags, so any other use of one —
            // including a namespace re-exported under a name (`import { Dialog }` where
            // Dialog is `export * as`) — is opaque.
            let Some(Target::Namespace(of)) = self.lookup_import(module, import.origin()) else {
                continue;
            };
            if import.imported != NAMESPACE || value_used.contains(import.local.as_str()) {
                self.escape_module(of, escaped);
                continue;
            }
            for tag in tags.get(import.local.as_str()).into_iter().flatten() {
                match self.lookup_export(of, tag.member) {
                    Some(Target::Namespace(of)) => self.escape_module(of, escaped),
                    Some(Target::Component(id)) if tag.is_nested => {
                        escaped.insert(id);
                    }
                    _ => {}
                }
            }
        }
        let sources = facts.imports.iter().map(|i| &i.source).chain(&facts.untracked_sources);
        self.escape_unexplained(module, sources, escaped);
    }

    /// Escape whatever the bundler linked to `module` that no parsed specifier explains: a
    /// `require`, or an import added after the code we parsed.
    fn escape_unexplained(
        &self,
        module: &'a Module,
        sources: impl Iterator<Item = &'a String>,
        escaped: &mut BTreeSet<&'a str>,
    ) {
        let explained: HashSet<&String> = sources.filter_map(|s| module.resolved.get(s)).collect();
        for id in module.imports.iter().filter(|id| !explained.contains(id)) {
            self.escape_module(id, escaped);
        }
    }

    fn escape_sources(
        &self,
        module: &'a Module,
        sources: &[String],
        escaped: &mut BTreeSet<&'a str>,
    ) {
        for id in sources.iter().filter_map(|s| module.resolved.get(s)) {
            self.escape_module(id, escaped);
        }
    }

    fn escape_target(&self, target: Option<Target<'a>>, escaped: &mut BTreeSet<&'a str>) {
        match target {
            Some(Target::Component(id)) => {
                escaped.insert(id);
            }
            Some(Target::Namespace(of)) => self.escape_module(of, escaped),
            None => {}
        }
    }

    /// Escape every component obtainable from the namespace object of `id`.
    fn escape_module(&self, id: &'a str, escaped: &mut BTreeSet<&'a str>) {
        let mut seen = HashSet::new();
        let mut queue = vec![id];
        while let Some(id) = queue.pop() {
            if !seen.insert(id) {
                continue;
            }
            let Some(module) = self.modules.get(id) else { continue };
            let facts = match &module.kind {
                ModuleKind::Svelte { .. } => {
                    escaped.insert(id);
                    continue;
                }
                // An unparseable module may export anything it imports.
                ModuleKind::Js { facts: None } => {
                    queue.extend(module.imports.iter().map(String::as_str));
                    continue;
                }
                ModuleKind::Js { facts: Some(facts) } => facts,
            };
            for origin in self.exports[id].values().flatten() {
                match self.lookup_import(module, *origin) {
                    Some(Target::Component(id)) => {
                        escaped.insert(id);
                    }
                    Some(Target::Namespace(of)) => queue.push(of),
                    None => {}
                }
            }
            let stars = facts.star_exports.iter().filter_map(|s| module.resolved.get(s));
            queue.extend(stars.map(String::as_str));
        }
    }

    fn lookup_import(&self, module: &'a Module, origin: Origin<'a>) -> Option<Target<'a>> {
        self.follow(module, origin, &mut HashSet::new())
    }

    fn follow(
        &self,
        module: &'a Module,
        Origin { source, imported }: Origin<'a>,
        seen: &mut HashSet<(&'a str, &'a str)>,
    ) -> Option<Target<'a>> {
        let id = module.resolved.get(source)?;
        if imported == NAMESPACE {
            return Some(Target::Namespace(id));
        }
        self.lookup_export_unseen(id, imported, seen)
    }

    /// What `name`, exported by module `id`, denotes; `None` when not a component.
    fn lookup_export(&self, id: &'a str, name: &'a str) -> Option<Target<'a>> {
        self.lookup_export_unseen(id, name, &mut HashSet::new())
    }

    fn lookup_export_unseen(
        &self,
        id: &'a str,
        name: &'a str,
        seen: &mut HashSet<(&'a str, &'a str)>,
    ) -> Option<Target<'a>> {
        if !seen.insert((id, name)) {
            return None;
        }
        let module = self.modules.get(id)?;
        let facts = match &module.kind {
            ModuleKind::Svelte { .. } => return (name == DEFAULT).then_some(Target::Component(id)),
            // The name could denote anything the module imports, so treat it as all of it.
            ModuleKind::Js { facts: None } => return Some(Target::Namespace(id)),
            ModuleKind::Js { facts: Some(facts) } => facts,
        };
        if let Some(export) = self.exports[id].get(name) {
            return self.follow(module, (*export)?, seen);
        }
        // `export *` never forwards `default` (ECMA-262 §16.2.1.7.2).
        if name == DEFAULT {
            return None;
        }
        let mut found: Option<Target> = None;
        for source in &facts.star_exports {
            let target = self.follow(module, Origin { source, imported: name }, seen);
            match (found, target) {
                (_, None) => {}
                (None, _) => found = target,
                (Some(a), Some(b)) if a == b => {}
                // Only possible when one of them could not be parsed: the name may be any of
                // them, so fall back to everything this module exports.
                (Some(_), Some(_)) => return Some(Target::Namespace(id)),
            }
        }
        found
    }

    /// Tag -> component for every tag of `module` the engine can attribute.
    fn renders(&self, module: &'a Module, facts: &'a SvelteFacts) -> BTreeMap<&'a str, &'a str> {
        let mut out = BTreeMap::new();
        let tags = member_tags_by_root(facts);
        for import in &facts.imports {
            match self.lookup_import(module, import.origin()) {
                Some(Target::Component(id)) => {
                    out.insert(import.local.as_str(), id);
                }
                Some(Target::Namespace(of)) if import.imported == NAMESPACE => {
                    let tags = tags.get(import.local.as_str()).into_iter().flatten();
                    for tag in tags.filter(|t| !t.is_nested) {
                        if let Some(Target::Component(id)) = self.lookup_export(of, tag.member) {
                            out.insert(tag.name, id);
                        }
                    }
                }
                _ => {}
            }
        }
        out
    }
}

impl ImportBinding {
    fn origin(&self) -> Origin<'_> {
        Origin { source: &self.source, imported: &self.imported }
    }
}

/// `<ns.member/>`, or `<ns.member.…/>` when nested.
struct MemberTag<'a> {
    name: &'a str,
    member: &'a str,
    is_nested: bool,
}

/// A component's dotted tags, by the local before the first dot.
fn member_tags_by_root(facts: &SvelteFacts) -> HashMap<&str, Vec<MemberTag<'_>>> {
    let mut by_root: HashMap<&str, Vec<MemberTag>> = HashMap::new();
    for name in &facts.member_tags {
        let Some((root, path)) = name.split_once('.') else { continue };
        let (member, is_nested) = match path.split_once('.') {
            Some((member, _)) => (member, true),
            None => (path, false),
        };
        by_root.entry(root).or_default().push(MemberTag { name, member, is_nested });
    }
    by_root
}

fn exports_of(facts: &JsFacts) -> Exports<'_> {
    let mut imports: HashMap<&str, Origin> = HashMap::new();
    for import in &facts.imports {
        imports.insert(&import.local, import.origin());
    }
    let mut exports: Exports = HashMap::new();
    for ReExport { source, imported, exported } in &facts.re_exports {
        exports.insert(exported, Some(Origin { source, imported }));
    }
    for LocalExport { local, exported } in &facts.local_exports {
        exports.insert(exported, imports.get(local.as_str()).copied());
    }
    // A name the module declares itself shadows the same one behind an `export *`.
    for name in &facts.declared_exports {
        exports.entry(name).or_insert(None);
    }
    exports
}

/// The engine recognizes a component by its `.svelte` suffix, which a bundler id need not
/// have (`Doc.svx`, `Icon.svelte?raw-svg`), so give such a module one.
fn assign_engine_ids<'a>(components: &[LiveComponent<'a>]) -> HashMap<&'a str, String> {
    let mut taken: HashSet<String> = components.iter().map(|c| c.id.to_string()).collect();
    let mut ids = HashMap::with_capacity(components.len());
    for component in components {
        let mut id = component.id.to_string();
        while !id.ends_with(SVELTE_EXT) || (id != component.id && taken.contains(&id)) {
            id.push_str(SVELTE_EXT);
        }
        taken.insert(id.clone());
        ids.insert(component.id, id);
    }
    ids
}
