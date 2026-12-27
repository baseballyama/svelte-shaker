<p align="center">
  <img src="https://raw.githubusercontent.com/baseballyama/svelte-shaker/main/assets/logo.png" alt="svelte-shaker" width="190" />
</p>

<h1 align="center">svelte-shaker</h1>

<p align="center">
  <strong>A sound, source-level tree-shaker for Svelte&nbsp;5 (runes) components.</strong>
</p>

**▶ Try it in the browser: https://baseballyama.github.io/svelte-shaker/** — the
playground runs the engine entirely client-side.

svelte-shaker runs in your production build, **before** the Svelte compiler, and
slims each `.svelte` file by partially evaluating it against how your **whole
app** actually uses it: props no call site passes (or that always receive the
same value) are folded to their constant, the dead `{#if}` arms behind them are
deleted, the props are dropped from `$props()`, the attributes are removed at
every call site, and `<style>` rules whose class can never be produced are
stripped.

It is **sound first**: it never changes what renders. When a transform can't be
proven safe, the code is left untouched (bails).

## Why a JS bundler can't do this

Design-system components carry many props (`variant / size / loading / icon …`),
but any one app uses only a few — yet the code behind the unused props still
ships. A minifier _can_ fold a component-local constant (it compiles to plain
JS). A prop is different: Svelte emits **one generic JS module per component**,
shared by every caller, and the prop's value reaches it through runtime
indirection (`$.prop(...)`), so turning `if (loading)` into `if (false)` would
take constant propagation across component boundaries — something neither
Rollup nor terser performs, even when every call site passes the same literal.
svelte-shaker works one step earlier, on the pre-compile source, where
call-site values and template structure are still visible.

The clearest win is CSS: given `class="btn btn-{variant}"` where the app only
ever passes `primary` / `secondary`, the class `btn-danger` can never exist at
runtime — but it only appears as a runtime string, so neither Svelte's own
unused-CSS pruning nor the bundler can prove that. svelte-shaker computes the
reachable value set of `variant` and removes the `.btn-danger` rule.

## Install

```sh
npm i -D svelte-shaker   # requires svelte@^5
```

Nothing else to install. The plugin picks its engine automatically (see
[Options](#options)): if a **native (napi) Rust** binary loads it runs there —
parsing with rsvelte in process, by far the fastest; otherwise the shake runs on the
**JS engine** with **svelte/compiler**, which needs no prebuilt binary and always
works. Both shake **byte-identically**, so the fallback costs only build time.
`engine` and `parser` let you pin the choice.

## Usage (Vite)

Add the plugin **immediately before** `svelte()` (or `sveltekit()`). It runs only in
`vite build`; dev/HMR is a pass-through.

```ts
// vite.config.ts
import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { shaker } from 'svelte-shaker/vite';

export default defineConfig({
  plugins: [shaker(), svelte()],
});
```

It needs `@sveltejs/vite-plugin-svelte` 7 or later. SvelteKit 2 and 3 both work.

### Your build runs twice

Reading your source files is not enough to know how a component is used: other
plugins add call sites, generate components and redirect imports. So the plugin
first **rehearses** your build, with all your plugins, and records the module graph
it ends with. It decides what to remove from that graph, then the real build runs
and is checked against it. **If the two differ, the build fails** instead of
shipping code that was shaken on a wrong assumption.

What follows from that:

- **It takes up to about twice as long.** Use it for release builds.
- **Plugins with side effects run twice.** Prerendering and SvelteKit adapters do not,
  but, say, an upload in a server build's `writeBundle` does. When your Vite config is
  a file, the rehearsal is a separate process with `SVELTE_SHAKER_CAPTURE_FILE` set,
  so a config can leave such a plugin out:

  ```ts
  plugins: [shaker(), sveltekit(), !process.env.SVELTE_SHAKER_CAPTURE_FILE && upload()];
  ```

- **Plugins have to be deterministic** where components are concerned. A changing
  timestamp in a module is fine; a component that is only sometimes used is not.
- **Server and client must be built by one command.** Otherwise hydration would meet
  HTML from a component that was shaken differently. SvelteKit does this already; a
  hand-written SSR app does it with Vite's `builder` option and `vite build --app`.
  Building one side alone prints a warning and leaves the app unshaken, except for a
  client that never hydrates (a plain SPA).
- **`vite build --watch` is not shaken**, with a warning.

If the rehearsal itself fails, a warning says why and the app is built unshaken.

For plain-Rollup pipelines, wire the shake up yourself with the public engine
API (`svelte-shaker`) and the file-system helpers in `svelte-shaker/node`. Note
that monomorphization additionally needs the `?shaker_variant` requests routed
through your plugin's `resolveId`/`load` hooks; the unused-prop fold / constant
fold / value-set narrowing shake only needs the `transform` swap. The
environment-free engine and the in-browser playground parse with svelte/compiler
— the Vite plugin's rsvelte selection is a plugin concern (it loads a Node-only
module); the engine takes an optional `parse` argument if you want to swap it.

### Options

```ts
shaker({
  preserve: [], // components whose props are kept as written (see below)
  monomorphize: true, // default on; `false` disables it for faster builds,
  // or { maxVariants: 16, minSavings: 0.05 } to tune
  verbose: false, // true = per-file size breakdown after the build

  // Engine is auto-selected; set these only to pin.
  engine: 'auto', // 'auto' (native Rust if it loads, else JS) | 'js' | 'rust'
  parser: undefined, // JS engine only (native always uses in-process rsvelte);
  // defaults to svelte/compiler; set 'rsvelte' to pin rsvelte instead
});
```

That list is exhaustive: any other key **fails the build**, naming the key and the
options that do exist. A typo would otherwise be ignored — and a misspelled
`preserve` ships the component you meant to protect, over-shaken.

- **`engine`** — which engine runs the shake. There are two. The **native (napi
  Rust)** engine parses with rsvelte **in process** and keeps the ASTs Rust-side, so
  no whole-program AST crosses a boundary — by far the fastest — but it ships as a
  per-platform prebuilt binary that may not exist for every install. The **JS**
  engine needs no prebuilt binary and always works. **`'auto'`** (default) uses the
  native engine if a binary loads, else the JS engine. **`'rust'`** forces the native
  engine, throwing if it can't be loaded; **`'js'`** forces the JS engine. Both are
  differentially tested to shake **byte-identically**, so this is **speed-only** — it
  never changes what ships.
- **`parser`** — how the **JS** engine parses `.svelte`. It does **not** apply to the
  native engine, which always parses with rsvelte in process. It defaults to
  **svelte/compiler**, because on the JS engine rsvelte's parse is ~2× slower with no
  downstream benefit. The choice is **soundness-neutral** — the engine reads only
  UTF-16 `start`/`end`, so both parsers are differentially tested to produce
  **byte-identical** output, never changing what renders. `parser: 'svelte'` also
  forces the native engine **off** (it can't honor svelte/compiler), so the shake uses
  the JS engine. With an explicit `parser: 'rsvelte'` that `@rsvelte/compiler` can't
  satisfy, the plugin **throws** rather than silently swapping (so the same source
  can't shake differently on another machine); `parser: 'svelte'` is the opt-out.
- **`monomorphize`** — the one shaking knob, **on** by default. A measured
  net-win gate only specializes a component when that strictly shrinks the whole
  program, so monomorphization **never bloats**: whatever the knobs are set to,
  a build with `monomorphize` on is never larger, byte for byte, than the same
  build with it off (the 3 always-on passes alone). The knobs only trade off how
  much specialization is *attempted* against build time:
  - `maxVariants` (default `8`) — cap on distinct residual variants per
    component. A child whose call sites produce more distinct shapes than the
    cap can't be specialized at every site, so it keeps its base entirely
    (all-sites-or-nothing — no partial split). Raise it for a large
    design-system component (e.g. a `Button` used with more than 8 prop shapes
    app-wide) you know is worth specializing further.
  - `minSavings` (default `0`, i.e. any strict net reduction) — the net-win
    threshold: a specialization is applied only when it measures
    `Σ_spec < Σ_base × (1 − minSavings)`. Raising it only makes the gate more
    conservative (fewer, bigger wins, faster builds) — no value makes
    monomorphization unsound.

  ```ts
  monomorphize: { maxVariants: 16, minSavings: 0.05 } // e.g. a variant-heavy
  // design system, while skipping specializations that save under 5%
  ```
- **`preserve`** — keep a component's **prop interface** exactly as written. Each entry
  is a root-relative or absolute path naming a component file (with its extension) or a
  directory of them; it is a path prefix, not a glob.

  The shake sees every module of the build, including `node_modules` and virtual ones,
  so nothing needs this to be shaken correctly. It is an escape hatch, for keeping a
  component intact while you find out whether a problem comes from the shaker. The
  component's own call sites still count toward its children, and over-listing is always
  safe. An entry that matches no component is reported as a warning.

Upgrading from 0.18: `entries`, `devOnly`, `exclude` and `dev` are gone, and setting one
fails the build. The first three described which files to scan, and nothing is scanned
any more; delete them.

## What it removes

| Pass                    | What it removes                                                                                                                              | Default |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| **unused-prop fold**    | Props no call site ever passes → fold to the default, drop from `$props()`, strip the attribute at call sites                                | on      |
| **constant fold**       | Props that collapse to one constant app-wide → fold + drop + strip every call site's attribute                                               | on      |
| **value-set narrowing** | With `variant ∈ {primary, secondary}`, delete provably-dead `{#if}`/`{:else if}` arms (prop stays in the signature)                          | on      |
| **CSS**                 | `<style>` rules whose class can never be produced given the value sets                                                                       | on      |
| **monomorphization**    | Per-call-site: specialize a component per prop shape (deduped by residual, capped by `maxVariants`)                                          | on (`monomorphize: false` to disable) |

Folding also reaches template ternaries (`{cond ? a : b}`) and class-string
interpolation when the parts are provable constants.

## Soundness

The whole point is to **never change observable behavior**.

- **Differential-SSR verified** — tests server-render the original and the
  shaken component and assert the HTML is identical for every value the app
  actually passes.
- **Conservative bail** — anything unprovable is left as-is. Whole-component:
  `<svelte:options accessors />` / `customElement`, components that escape as a
  value (`mount(Component)`, a dynamic `import()`, an entry point). Per-prop:
  spread, callee `...rest`, `bind:`, shadowing, `{@debug}`.
- **Checked on every build** — the real build must match the graph the decision was made
  on, or it fails ([details](#your-build-runs-twice)).
- **Side effects preserved** — an attribute or value is only removed when it is
  provably pure and unused.
- **Whole-program fixpoint** — call sites inside deleted branches don't count
  toward a child's prop profile.

## Limitations

- **Svelte 5 runes only** — Svelte 4 (`export let` / `$:` / `$$props`) is out of
  scope.
- **Needs `.svelte` source** — libraries shipping compiled JS pass through
  unshaken; distribute via `svelte-package`.
- **Production builds only** — a dev server never has the whole program, so dev is a
  pass-through.
- **Web workers and service workers** are separate builds and are not shaken.

See [`docs/ARCHITECTURE.md`](https://github.com/baseballyama/svelte-shaker/blob/main/docs/ARCHITECTURE.md)
for the full design and implementation status.

## License

MIT
