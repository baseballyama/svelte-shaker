//! The svelte-shaker engine as a library for JS: a [`session::ShakeSession`] parses every
//! component with rsvelte, keeps the ASTs in Rust, and runs the whole-program shake over
//! them, so no AST crosses the JS boundary.  Input and output are JSON strings.
//!
//! It is built twice: as a napi addon, and as WebAssembly for platforms without a prebuilt
//! addon and for the browser.

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use svelte_shaker_engine::link::{self, CapturedEnvironment, CapturedGraph};

use crate::deep_stack::DeepStack;

mod deep_stack;
#[cfg(not(target_arch = "wasm32"))]
mod napi_api;
mod parse;
mod session;
#[cfg(target_arch = "wasm32")]
mod wasm_api;

#[derive(Deserialize)]
struct LinkInput {
    graph: CapturedGraph,
    preserved: Vec<String>,
}

/// Turn a captured module graph into what the shake needs to know about it: `input_json`
/// is `{ graph, preserved }`, the result `{ files, edges, escaped }`.
fn link_graph(input_json: &str) -> Result<String, String> {
    let input: LinkInput = from_json(input_json, "linkGraph")?;
    DeepStack::new(1)?.run(|| to_json(&link::link_graph(&input.graph, &input.preserved)))
}

#[derive(Deserialize)]
struct RegressionInput {
    before: CapturedEnvironment,
    after: CapturedEnvironment,
}

/// What `after` does with components that `before` did not, as a list of messages:
/// `input_json` is `{ before, after }`, two captures of one environment.
fn graph_regressions(input_json: &str) -> Result<String, String> {
    let input: RegressionInput = from_json(input_json, "graphRegressions")?;
    DeepStack::new(1)?.run(|| to_json(&link::graph_regressions(&input.before, &input.after)))
}

fn from_json<T: DeserializeOwned>(json: &str, context: &str) -> Result<T, String> {
    serde_json::from_str(json).map_err(|e| format!("{context}: {e}"))
}

fn to_json(value: &impl Serialize) -> Result<String, String> {
    serde_json::to_string(value).map_err(|e| format!("serialize: {e}"))
}
