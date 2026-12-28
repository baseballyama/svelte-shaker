//! What the napi addon exports (`index.d.ts`).
//!
//! `catch_unwind` on every call: a panic becomes a JS exception, which the plugin can
//! recover from, instead of ending the Node process.

use napi_derive::napi;

/// Which generation of this API the addon speaks (`engineApiVersion`).  It is published
/// apart from the plugin, which refuses one of another generation (`src/node-engine.ts`).
/// Bump it whenever the API or the output changes in a way that makes an older addon
/// disagree with the plugin.
#[napi]
pub fn engine_api_version() -> u32 {
    6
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
    pub fn load(&mut self, input_json: String) -> napi::Result<String> {
        self.0.load(&input_json).map_err(napi::Error::from_reason)
    }

    #[napi(catch_unwind)]
    pub fn shake(&self, options_json: String) -> napi::Result<String> {
        self.0.shake(&options_json).map_err(napi::Error::from_reason)
    }

    #[napi(catch_unwind)]
    pub fn explain(&self) -> napi::Result<String> {
        self.0.explain().map_err(napi::Error::from_reason)
    }
}
