//! `ShakeSession` — the native full-shake session.
//!
//! Two stages, so a Svelte AST never crosses the JS boundary:
//!  1. `parse` parses every file with rsvelte ONCE and keeps its AST (as the
//!     svelte/compiler-shaped JSON the engine reads).
//!  2. `shake({ edges, entries, escaped, mono, forceBail })` runs the whole-program
//!     shake + monomorphization over the retained ASTs through the environment-free
//!     engine-rs cores, and returns only the edits (`{ files: { id: code },
//!     variants }`). The monomorphization net-win gate's compiled-byte size proxy is
//!     computed in-process by rsvelte ({@link own_size}) — NO JS compiler callback.
//!
//! Soundness is layered exactly like the JS driver (`src/native-engine.ts` +
//! `src/revert-cascade.ts`):
//!  - INNER cascade (here): after each shake, re-parse every emitted file with
//!    rsvelte; any file whose changed output no longer parses is force-bailed and
//!    the whole shake re-run, up to `MAX_REVERT_ITERATIONS`, else a whole-program
//!    no-op. Fast, because the re-parse stays in Rust.
//!  - OUTER validation (JS driver): a final svelte/compiler check on the changed
//!    files is the AUTHORITY; a residual failure is fed back as `forceBail`. Kept
//!    in JS on purpose — svelte/compiler, not rsvelte, decides what is valid.

use napi_derive::napi;
use rayon::prelude::*;
use rsvelte_svelte_compile::{compile, CompileOptions, Target};
use serde_json::{json, Map, Value};
use svelte_shaker_engine::{shake_program_with_mono_value, MonoOptions, ShakeFile};

use crate::parse::{parse_to_value, parses, STACK_SIZE};

/// How many times the inner cascade re-runs after force-bailing unparseable output
/// before falling back to a whole-program no-op. MUST equal the JS
/// `MAX_REVERT_ITERATIONS` (src/revert-cascade.ts) so the two converge identically.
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

/// One retained file: its source plus the AST the engine shakes (svelte/compiler
/// JSON shape, UTF-16 offsets — exactly what the JS engine consumes).
struct StoredFile {
    id: String,
    code: String,
    /// `Value::Null` when rsvelte cannot parse the file: the engine then skips it.
    ast: Value,
}

/// Parse a batch of `{ id, code }` inputs across cores, preserving input order
/// (`into_par_iter().collect()` keeps it — the shake iterates `self.files` in program order).
fn parse_batch(files: Vec<Value>) -> Vec<StoredFile> {
    let build = |mut f: Value| -> StoredFile {
        // The input object is owned and discarded after this call. Move both strings
        // out of its Value slots so parse+retain never duplicates whole-program
        // source merely to cross from the JSON envelope into StoredFile.
        let mut take_string = |key: &str| match f.get_mut(key).map(Value::take) {
            Some(Value::String(value)) => value,
            _ => String::new(),
        };
        let id = take_string("id");
        let code = take_string("code");
        let ast = parse_to_value(&code).unwrap_or(Value::Null);
        StoredFile { id, code, ast }
    };
    files.into_par_iter().map(build).collect()
}

fn take_array(input: &mut Value, key: &str) -> Vec<Value> {
    match input.get_mut(key).map(Value::take) {
        Some(Value::Array(a)) => a,
        _ => Vec::new(),
    }
}

fn parse_json(input_json: String, context: &str) -> napi::Result<Value> {
    serde_json::from_str(&input_json)
        .map_err(|e| napi::Error::from_reason(format!("{context}: {e}")))
}

#[napi]
pub struct ShakeSession {
    /// Retained files in input order (the engine iterates files in this order, and
    /// the mono variant ids key off the first caller — so order must match the JS
    /// program input for byte-identical output).
    files: Vec<StoredFile>,
    /// Every walk over an AST runs here, on a stack that holds the deepest one retained.
    pool: rayon::ThreadPool,
}

#[napi]
impl ShakeSession {
    #[napi(constructor)]
    pub fn new() -> napi::Result<Self> {
        let pool = rayon::ThreadPoolBuilder::new()
            .stack_size(STACK_SIZE)
            .build()
            .map_err(|e| napi::Error::from_reason(format!("session: thread pool: {e}")))?;
        Ok(ShakeSession { files: Vec::new(), pool })
    }

    /// Parse + retain every file, replacing any previously retained set. `input_json` is
    /// `{ files: [{ id, code }] }`; returns `{ files: [{ id, parseError }] }`.
    // `catch_unwind`: a panic in rsvelte parse (or serialization) becomes a JS
    // exception instead of aborting the Node process — the JS driver then degrades to
    // the JS engine rather than crashing the build.
    #[napi(catch_unwind)]
    pub fn parse(&mut self, input_json: String) -> napi::Result<String> {
        let mut input = parse_json(input_json, "session.parse: input")?;
        let files = take_array(&mut input, "files");
        self.files = self.pool.install(|| parse_batch(files));
        let parsed: Vec<Value> = self
            .files
            .iter()
            .map(|f| json!({ "id": f.id, "parseError": f.ast.is_null() }))
            .collect();
        serde_json::to_string(&json!({ "files": parsed }))
            .map_err(|e| napi::Error::from_reason(format!("session.parse: serialize: {e}")))
    }

    /// Whole-program shake + monomorphization over the retained ASTs. `config_json`
    /// is `{ edges, entries?, escaped?, mono?, forceBail? }`. The net-win gate's
    /// compiled-byte size proxy is computed IN RUST ({@link own_size}, rsvelte's
    /// client codegen) — unlike the JS engine, the native path makes NO callback
    /// into a JS compiler. Returns `{ files: { id: code }, variants: { specifier:
    /// code } }`.
    // `catch_unwind`: `own_size` already catches compile panics, but the shake core
    // touches much more; any panic here becomes a JS exception the driver degrades on,
    // never a Node abort.
    #[napi(catch_unwind)]
    pub fn shake(&self, config_json: String) -> napi::Result<String> {
        let config = parse_json(config_json, "session.shake: config")?;
        self.pool.install(|| self.shake_retained(config))
    }
}

impl ShakeSession {
    fn shake_retained(&self, mut config: Value) -> napi::Result<String> {
        let opts = MonoOptions::from_value(config.get("mono").unwrap_or(&Value::Null));

        // Borrow the retained ASTs into the core's `files` slice — no full-program AST
        // clone at the boundary; the engine clones each AST once, into its Model. The
        // engine config (`edges`/`entries`/`escaped`/`forceBail`) carries no ASTs, so
        // rebuilding it per cascade pass is cheap.
        let files: Vec<ShakeFile> =
            self.files.iter().map(|f| ShakeFile { id: &f.id, ast: &f.ast, code: &f.code }).collect();
        // `config` is a short-lived local; move each array out (leaving `Null`)
        // instead of deep-cloning it. `forceBail`/`mono` are read separately below and
        // are untouched by these takes.
        let mut take_array =
            |key: &str| config.get_mut(key).map(Value::take).unwrap_or_else(|| Value::Array(vec![]));
        let mut cfg_map = Map::new();
        cfg_map.insert("edges".into(), take_array("edges"));
        cfg_map.insert("entries".into(), take_array("entries"));
        cfg_map.insert("escaped".into(), take_array("escaped"));
        let mut engine_config = Value::Object(cfg_map);

        // Seed force-bail with any ids the JS outer validation already rejected.
        let mut force_bail: Vec<String> = config
            .get("forceBail")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
            .unwrap_or_default();

        // The size proxy is computed in-process by rsvelte ({@link own_size}), so
        // unlike the JS path there is no JS callback to marshal and no thread
        // constraint. The monomorphization gate (`net_win`) still calls it only from
        // the SEQUENTIAL stage, but that is now incidental rather than required.
        let mut own_size_cb = |id: &str, src: &str| -> Option<f64> { own_size(id, src) };

        // One shake pass at the given force-bail set. Only `forceBail` changes between
        // passes; the borrowed `files` and the rest of the config are reused as-is, so
        // the ASTs are never re-cloned at the boundary.
        let emit = |engine_config: &mut Value,
                    force_bail: &[String],
                    cb: &mut dyn FnMut(&str, &str) -> Option<f64>|
         -> Value {
            engine_config["forceBail"] =
                Value::Array(force_bail.iter().map(|s| Value::String(s.clone())).collect());
            shake_program_with_mono_value(&files, engine_config, &opts, cb)
        };

        let mut last = emit(&mut engine_config, &force_bail, &mut own_size_cb);
        for _ in 0..MAX_REVERT_ITERATIONS {
            let failed = self.unparseable(&last);
            if failed.is_empty() {
                return self.finish(last);
            }
            force_bail.extend(failed);
            last = emit(&mut engine_config, &force_bail, &mut own_size_cb);
        }
        if self.unparseable(&last).is_empty() {
            return self.finish(last);
        }

        // Never converged: whole-program no-op — every file reverts to its original
        // (always sound). Keep the last pass's `variants`; the untouched owner files
        // import none of them, so they are simply never requested.
        let mut files = Map::new();
        for f in &self.files {
            files.insert(f.id.clone(), Value::String(f.code.clone()));
        }
        let variants = last.get("variants").cloned().unwrap_or_else(|| json!({}));
        serde_json::to_string(&json!({ "files": Value::Object(files), "variants": variants }))
            .map_err(|e| napi::Error::from_reason(format!("session.shake: serialize: {e}")))
    }

    /// The retained ids whose emitted output changed AND no longer re-parses.
    fn unparseable(&self, result: &Value) -> Vec<String> {
        let files = match result.get("files").and_then(Value::as_object) {
            Some(f) => f,
            None => return Vec::new(),
        };
        let mut failed = Vec::new();
        for f in &self.files {
            match files.get(&f.id).and_then(Value::as_str) {
                Some(code) if code != f.code && !parses(code) => failed.push(f.id.clone()),
                _ => {}
            }
        }
        failed
    }

    fn finish(&self, result: Value) -> napi::Result<String> {
        serde_json::to_string(&result)
            .map_err(|e| napi::Error::from_reason(format!("session.shake: serialize: {e}")))
    }
}

impl Drop for ShakeSession {
    /// Dropping an AST recurses over it too.
    fn drop(&mut self) {
        let files = std::mem::take(&mut self.files);
        self.pool.install(|| drop(files));
    }
}
