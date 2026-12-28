# svelte-shaker-engine-scan-native

The **native (napi) engine** of [svelte-shaker](https://github.com/baseballyama/svelte-shaker).
`svelte-shaker` installs it as an optional dependency and uses it when a binary for the
platform loads; otherwise it falls back to its JS engine. It is not meant to be used
directly.

A `ShakeSession` parses every component with
[rsvelte](https://github.com/baseballyama/rsvelte) in parallel, keeps the ASTs in Rust, and
runs the whole-program shake of [`engine-rs`](../engine-rs) over them. Only sources, resolved
edges and edits cross the JS boundary. `index.d.ts` documents the calls.

## Soundness

- `tests/native-full-shake.test.ts` pins the output byte-for-byte to the JS engine, and
  `tests/native-link-parity.test.ts` pins `linkGraph` to the JS linker on random graphs.
- A component rsvelte cannot parse is reported as a parse error, and the caller then uses the
  JS engine for the whole program.
- Running out of stack would abort the Node process, so a component whose AST nests more than
  1,000 levels is a parse error too, and every walk runs on threads with room for that depth.

## Build

Plain `cargo build` produces the napi addon — `build.rs` runs
`napi_build::setup()`, so no `@napi-rs/cli` is needed. The loader (`index.cjs`)
finds the `target/{release,debug}` cdylib automatically for local dev / tests:

```sh
cargo build --release        # from this directory
```

The same crate builds as WebAssembly, for platforms without a prebuilt addon and for the
browser. `src/wasm-engine.ts` of `svelte-shaker` drives it; the plugin does not use it yet.

```sh
rustup target add wasm32-unknown-unknown
cargo build --release --target wasm32-unknown-unknown
SHAKER_TEST_ENGINE=wasm pnpm test   # from packages/svelte-shaker
```

Distribution prebuilds rename that cdylib to a platform-tagged `.node` (see the CI
workflow and Publishing below).

### rsvelte dependency

rsvelte's crates are not on crates.io, so `Cargo.toml` pins a **git rev**. rsvelte is public,
so `cargo` fetches it with no credentials.

For local dev against a side-by-side `rsvelte` checkout, override without editing
`Cargo.toml` via an uncommitted `.cargo/config.toml`:

```toml
[patch."https://github.com/baseballyama/rsvelte"]
rsvelte_svelte_compile = { path = "../../../../rsvelte/crates/languages/svelte/compile" }
```

## Publishing

The package bundles every platform's `.node` and is published by the
`prebuild-native-scanner.yml` workflow (build matrix → one `npm publish`). rsvelte is
public, so the build needs no credentials, and publishing is **tokenless via npm
Trusted Publishing (OIDC)** — no repo secret.

Prerequisites for the tokenless publish:

- the workflow grants `id-token: write` and upgrades npm to >= 11.5.1, and
- the package has a **Trusted Publisher** registered on npm for this repo + workflow
  (npmjs.com → the package → Settings → Trusted Publisher → GitHub Actions:
  org `baseballyama`, repo `svelte-shaker`, workflow `prebuild-native-scanner.yml`).
  If the publish fails with a `404` on `/-/npm/v1/oidc/token/exchange`, that
  registration is missing or doesn't match.

This package is not a pnpm workspace package, so changesets never bumps it: its
version is maintained by hand, in lockstep with the engine API generation. Its
**minor version is `engine_api_version()`** (0.4.x speaks API 4, 0.5.x speaks API 5),
and the wrapper's `optionalDependencies` range (`~0.N.0` in
`packages/svelte-shaker/package.json`) targets that minor.
`tests/native-version-lockstep.test.ts` fails if the API is bumped without both. Publish
the native release **before** the `svelte-shaker` release that depends on it.

To publish: bump the version in `package.json`, then run the workflow
(`workflow_dispatch` with `publish: true`, or push a
`svelte-shaker-engine-scan-native@<version>` tag). The build matrix produces all 5
platforms' `.node`, the publish job bundles them, and `npm publish` ships one package
tokenlessly (with provenance).

For the very first publish (so the package exists, before a Trusted Publisher can be
registered), publish a host-only build manually:

```sh
# from packages/svelte-shaker/engine-scan-native, logged in to npm:
cargo build --release                                              # build.rs runs napi_build::setup()
cp target/release/libsvelte_shaker_engine_scan_native.dylib \
   svelte-shaker-engine-scan-native.darwin-arm64.node              # darwin-arm64 shown
npm publish --access public
```

(`cargo build` produces the napi addon directly; no `@napi-rs/cli` needed. The cdylib
extension is `.dylib` on macOS, `.so` on Linux, `.dll` on Windows; the `.node` tag is
`darwin-arm64` / `darwin-x64` / `linux-x64` / `linux-arm64` / `win32-x64`.)

Consumers get the speedup automatically once it is installed (e.g. as an optional
dependency).
