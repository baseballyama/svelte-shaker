//! Native (napi) engine for svelte-shaker: a [`session::ShakeSession`] parses every
//! component with rsvelte, keeps the ASTs in Rust, and runs the whole-program shake over
//! them, so no AST crosses the JS boundary.  Input and output are JSON strings.

use napi_derive::napi;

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
