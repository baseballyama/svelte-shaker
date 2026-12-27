//! Native (napi) engine for svelte-shaker: a [`session::ShakeSession`] parses every
//! component with rsvelte, keeps the ASTs in Rust, and runs the whole-program shake over
//! them, so no AST crosses the JS boundary.  Input and output are JSON strings.

use napi_derive::napi;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use svelte_shaker_engine::link::{self, CapturedEnvironment, CapturedGraph};

use crate::parse::STACK_SIZE;

mod parse;
mod session;

/// The native-engine compatibility generation. The JS loader
/// (`tryLoadNativeEngine`) checks this so an independently published, version-skewed
/// prebuilt is REJECTED (→ fall back to the JS engine) rather than silently diverging
/// or being mis-called. Bump this whenever the exported API OR transform semantics
/// make an older binary incompatible with the current JS engine.
/// `engineApiVersion` on the JS side (napi camel-cases it).
#[napi]
pub fn engine_api_version() -> u32 {
    5
}

#[derive(Deserialize)]
struct LinkInput {
    graph: CapturedGraph,
    preserved: Vec<String>,
}

/// Turn a captured module graph into what the shake needs to know about it: `input_json`
/// is `{ graph, preserved }`, the result `{ files, edges, escaped }`.
#[napi(catch_unwind)]
pub fn link_graph(input_json: String) -> napi::Result<String> {
    let input: LinkInput = from_json(&input_json, "linkGraph")?;
    on_deep_stack("linkGraph", || to_json(&link::link_graph(&input.graph, &input.preserved)))
}

#[derive(Deserialize)]
struct RegressionInput {
    before: CapturedEnvironment,
    after: CapturedEnvironment,
}

/// What `after` does with components that `before` did not, as messages: `input_json` is
/// `{ before, after }`, two captures of one environment.
#[napi(catch_unwind)]
pub fn graph_regressions(input_json: String) -> napi::Result<Vec<String>> {
    let input: RegressionInput = from_json(&input_json, "graphRegressions")?;
    on_deep_stack("graphRegressions", || {
        Ok(link::graph_regressions(&input.before, &input.after))
    })
}

/// Following an export through a chain of modules recurses once per module, and running
/// out of stack would abort the Node process.
fn on_deep_stack<T: Send>(
    context: &str,
    run: impl FnOnce() -> napi::Result<T> + Send,
) -> napi::Result<T> {
    std::thread::scope(|scope| {
        let thread = std::thread::Builder::new()
            .stack_size(STACK_SIZE)
            .spawn_scoped(scope, run)
            .map_err(|e| napi::Error::from_reason(format!("{context}: thread: {e}")))?;
        thread.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic))
    })
}

fn from_json<T: DeserializeOwned>(json: &str, context: &str) -> napi::Result<T> {
    serde_json::from_str(json).map_err(|e| napi::Error::from_reason(format!("{context}: {e}")))
}

fn to_json(value: &impl Serialize) -> napi::Result<String> {
    serde_json::to_string(value).map_err(|e| napi::Error::from_reason(format!("serialize: {e}")))
}
