//! What the napi addon exports (`index.d.ts`).
//!
//! `catch_unwind` on every call: a panic becomes a JS exception, which the plugin falls
//! back on, instead of ending the Node process.

use napi_derive::napi;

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

#[napi(catch_unwind)]
pub fn link_graph(input_json: String) -> napi::Result<String> {
    crate::link_graph(&input_json).map_err(napi::Error::from_reason)
}

#[napi(catch_unwind)]
pub fn graph_regressions(input_json: String) -> napi::Result<String> {
    crate::graph_regressions(&input_json).map_err(napi::Error::from_reason)
}

#[napi]
pub struct ShakeSession(crate::session::ShakeSession);

#[napi]
impl ShakeSession {
    #[napi(constructor)]
    pub fn new() -> napi::Result<Self> {
        crate::session::ShakeSession::new().map(ShakeSession).map_err(napi::Error::from_reason)
    }

    #[napi(catch_unwind)]
    pub fn parse(&mut self, input_json: String) -> napi::Result<String> {
        self.0.parse(&input_json).map_err(napi::Error::from_reason)
    }

    #[napi(catch_unwind)]
    pub fn shake(&self, config_json: String) -> napi::Result<String> {
        self.0.shake(&config_json).map_err(napi::Error::from_reason)
    }
}
