//! A program loaded into the engine.  Its graph is linked and its components are parsed once,
//! and the ASTs stay here, so none crosses the boundary to JS.

use std::collections::BTreeMap;

use hashbrown::HashSet;
use rayon::prelude::*;
use rsvelte_svelte_compile::{compile, CompileOptions, Target};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use svelte_shaker_engine::link::{link_graph, CapturedGraph, Program};
use svelte_shaker_engine::{
    explain_program, shake_program, Explanation, MonoOptions, ProgramInput, ShakeFile, Shaken,
};

use crate::deep_stack::DeepStack;
use crate::parse::{parse_to_value, parses};
use crate::{from_json, to_json};

/// How many times a shake is run again without the components whose output does not parse.
/// Each run can only leave more of them alone, so a few settle any real case.
const MAX_REVERT_ITERATIONS: usize = 3;

/// The monomorphization net-win gate's per-module compiled-byte size proxy: the length of
/// rsvelte's client output in UTF-16 code units. `None` on a compile error (an un-sizable
/// module makes the gate decline the child, never bloat).
fn own_size(id: &str, source: &str) -> Option<f64> {
    let options = CompileOptions {
        filename: id.to_string(),
        generate: Target::Client,
        ..Default::default()
    };
    // A panic (a compiler bug on some input shape) must not fail the whole shake. Treat the
    // module as un-sizable, exactly like a compile error. `AssertUnwindSafe`: on a caught
    // unwind the result is discarded and the source is only read again.
    let compiled =
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| compile(source, &options)));
    match compiled {
        Ok(Ok(result)) => Some(result.js.code.encode_utf16().count() as f64),
        _ => None, // compile error OR panic -> un-sizable
    }
}

#[derive(Deserialize)]
struct LoadInput {
    graph: CapturedGraph,
    /// Components to leave as written, by module id.
    preserved: Vec<String>,
}

/// What the engine made of a graph.  Every id is a module id.
#[derive(Serialize)]
struct Loaded<'a> {
    /// The components it analyzes.
    components: Vec<&'a str>,
    /// Those it cannot parse, and so knows nothing about.
    unparsed: Vec<String>,
    edges: Vec<LoadedEdge<'a>>,
    /// Components with a consumer the engine cannot see.
    escaped: Vec<&'a str>,
}

/// In `from`, the tag `local` renders `to`.
#[derive(Serialize)]
struct LoadedEdge<'a> {
    from: &'a str,
    local: &'a str,
    to: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ShakeOptions {
    mono: MonoOptions,
    /// Components to leave as written because their output was not valid, by module id.
    force_bail: Vec<String>,
}

#[derive(Default, Serialize)]
struct ShakeOutput<'a> {
    /// New source by module id, for the components that changed.
    changed: BTreeMap<&'a str, String>,
    variants: Vec<VariantOutput<'a>>,
    /// Why the props of a component stay as written, by module id.
    bailed: BTreeMap<&'a str, Vec<String>>,
}

#[derive(Serialize)]
struct VariantOutput<'a> {
    /// What the changed components import it by.
    specifier: String,
    /// The module it is a specialized copy of.
    module: &'a str,
    /// Tells the copies of one module apart.
    n: usize,
    code: String,
}

#[derive(Serialize)]
struct ExplainOutput<'a> {
    module: &'a str,
    #[serde(flatten)]
    explanation: Explanation,
}

pub struct ShakeSession {
    program: Program,
    /// The AST of each component of `program`, in the shape of svelte/compiler's.
    asts: Vec<Value>,
    /// Every walk over an AST runs here.
    stack: DeepStack,
}

impl ShakeSession {
    pub fn new() -> Result<Self, String> {
        let program = Program { components: Vec::new(), edges: Vec::new(), escaped: HashSet::new() };
        Ok(ShakeSession { program, asts: Vec::new(), stack: DeepStack::new(DeepStack::ALL_CORES)? })
    }

    /// Link and parse the program of `{ graph, preserved }`; returns [`Loaded`].
    ///
    /// A component that does not parse has call sites nobody can read, so the graph is linked
    /// again without what was known about it: everything it imports then escapes.
    pub fn load(&mut self, input_json: &str) -> Result<String, String> {
        let LoadInput { mut graph, preserved } = from_json(input_json, "session.load")?;
        let mut unparsed = Vec::new();
        (self.program, self.asts) = self.stack.run(|| {
            let program = link_graph(&graph, &preserved);
            let asts: Vec<Option<Value>> =
                program.components.par_iter().map(|c| parse_to_value(&c.code)).collect();
            let mut parsed = hashbrown::HashMap::with_capacity(asts.len());
            for (component, ast) in program.components.iter().zip(asts) {
                match ast {
                    Some(ast) => {
                        parsed.insert(component.module.clone(), ast);
                    }
                    None => unparsed.push(component.module.clone()),
                }
            }
            let program = if unparsed.is_empty() {
                program
            } else {
                graph.forget(&unparsed.iter().cloned().collect());
                link_graph(&graph, &preserved)
            };
            // Forgetting only ever removes components from the program.
            let asts = program.components.iter().map(|c| parsed.remove(&c.module).unwrap());
            let asts = asts.collect();
            (program, asts)
        });
        to_json(&self.loaded(unparsed))
    }

    fn loaded(&self, unparsed: Vec<String>) -> Loaded<'_> {
        let modules = self.modules();
        let program = &self.program;
        Loaded {
            components: program.components.iter().map(|c| c.module.as_str()).collect(),
            unparsed,
            edges: program
                .edges
                .iter()
                .map(|e| LoadedEdge {
                    from: modules[e.from.as_str()],
                    local: &e.local,
                    to: modules[e.to.as_str()],
                })
                .collect(),
            escaped: program.escaped.iter().map(|id| modules[id.as_str()]).collect(),
        }
    }

    /// Shake the loaded program with `{ mono, forceBail }`; returns [`ShakeOutput`].
    pub fn shake(&self, options_json: &str) -> Result<String, String> {
        let ShakeOptions { mono, force_bail } = from_json(options_json, "session.shake")?;
        let force_bail: HashSet<String> = force_bail.into_iter().collect();
        let mut bailed: HashSet<String> = (self.program.components.iter())
            .filter(|c| force_bail.contains(&c.module))
            .map(|c| c.id.clone())
            .collect();
        self.stack.run(|| {
            for _ in 0..=MAX_REVERT_ITERATIONS {
                let shaken = self.with_input(|input| {
                    shake_program(input, &bailed, &mono, &mut |id, code| own_size(id, code))
                });
                let invalid = self.unparseable(&shaken);
                if invalid.is_empty() {
                    return to_json(&self.output(shaken));
                }
                bailed.extend(invalid);
            }
            to_json(&ShakeOutput::default())
        })
    }

    /// What is known about the props of every component; returns a list of [`ExplainOutput`].
    pub fn explain(&self) -> Result<String, String> {
        self.stack.run(|| {
            let modules = self.modules();
            let explained: Vec<ExplainOutput> = self
                .with_input(explain_program)
                .into_iter()
                .map(|explanation| ExplainOutput {
                    module: modules[explanation.id.as_str()],
                    explanation,
                })
                .collect();
            to_json(&explained)
        })
    }

    /// Module id by the engine's id.
    fn modules(&self) -> hashbrown::HashMap<&str, &str> {
        self.program.components.iter().map(|c| (c.id.as_str(), c.module.as_str())).collect()
    }

    fn with_input<T>(&self, run: impl FnOnce(&ProgramInput) -> T) -> T {
        let Program { components, edges, escaped } = &self.program;
        let files: Vec<ShakeFile> = components
            .iter()
            .zip(&self.asts)
            .map(|(c, ast)| ShakeFile { id: &c.id, ast, code: &c.code })
            .collect();
        run(&ProgramInput { files: &files, edges, escaped })
    }

    /// The ids of the components whose changed source does not parse.
    fn unparseable(&self, shaken: &Shaken) -> Vec<String> {
        self.program
            .components
            .par_iter()
            .filter(|c| shaken.files[&c.id] != c.code && !parses(&shaken.files[&c.id]))
            .map(|c| c.id.clone())
            .collect()
    }

    fn output(&self, mut shaken: Shaken) -> ShakeOutput<'_> {
        let modules = self.modules();
        let changed = (self.program.components.iter())
            .filter_map(|c| Some((c.module.as_str(), shaken.files.remove(&c.id)?, &c.code)))
            .filter(|(_, code, original)| code != *original)
            .map(|(module, code, _)| (module, code))
            .collect();
        let variants = (shaken.variants.into_iter())
            .map(|v| VariantOutput {
                module: modules[v.component.as_str()],
                specifier: v.specifier,
                n: v.n,
                code: v.code,
            })
            .collect();
        let bailed = (shaken.bailed.into_iter())
            .map(|(id, reasons)| (modules[id.as_str()], reasons))
            .collect();
        ShakeOutput { changed, variants, bailed }
    }
}

impl Drop for ShakeSession {
    /// Dropping an AST recurses over it too.
    fn drop(&mut self) {
        let asts = std::mem::take(&mut self.asts);
        self.stack.run(|| drop(asts));
    }
}
