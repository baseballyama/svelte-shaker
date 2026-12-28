# svelte-shaker-engine

The svelte-shaker engine, in Rust: the linking of the captured module graph, the
whole-program analysis, the monomorphization graph/gate, and the transform. It has
no boundary of its own — it is linked as an **rlib** by
[`engine-scan-native`](../engine-scan-native), which adds the parser and the boundary
to JS (a napi addon or a WebAssembly module). It is tested end to end through that
boundary by the tests in [`packages/svelte-shaker/tests`](../tests).

## Design

**Self-contained — no rsvelte build dependency.** The crate analyzes a
Svelte component AST handed in as a **`serde_json::Value`** (the modern parse
shape); the caller parses and passes the AST in. So this crate needs only
`serde`/`serde_json` (plus `ryu-js` for spec-exact number printing and `rayon` for the
per-file fan-out) — no heavy compiler crate.

`link::link_graph` turns the module graph into the shake's input, and
`shake_program` shakes; it takes the parsed ASTs
by reference, so the caller can retain them across builds without the
engine ever cloning the whole program.

## Build

```sh
cargo test --manifest-path packages/svelte-shaker/engine-rs/Cargo.toml
```

CI compiles and tests this crate on every Rust change
(`.github/workflows/ci-rust.yml`), together with the native addon that links it.
