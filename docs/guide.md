# Guide

- [What is removed](#what-is-removed)
- [Your build runs twice](#your-build-runs-twice)
- [Options](#options)
- [When code is left alone](#when-code-is-left-alone)
- [Limitations](#limitations)
- [Without Vite](#without-vite)

## What is removed

| Your app                                                   | What goes                                                        |
| ---------------------------------------------------------- | ---------------------------------------------------------------- |
| never passes a prop                                        | the prop, and every branch its default rules out                 |
| always passes the same value                               | the prop, the branches that value rules out, and the attributes  |
| passes only some of the possible values                    | the branches no value reaches; the prop stays                    |
| never produces a class (`btn-{variant}`, never `danger`)   | the `<style>` rules for it                                       |
| uses one component in several distinct ways                | what each use does not need, in a copy of its own (only if the total gets smaller) |

A bundler cannot do this. Svelte compiles a component to one JS module shared by all its
callers, and by then a prop is a runtime value.

## Your build runs twice

Other plugins can add components, generate them or redirect imports, so your source files
alone don't show how a component is used. The plugin therefore rehearses your build and
records the result, decides what to remove, then runs the real build and compares. **If
the two differ, the build fails**, because something needed may have been removed.

- **Time.** A build takes up to about twice as long.
- **Side effects.** Your plugins run twice; prerendering and SvelteKit adapters don't. If
  your Vite config is a file, you can leave a plugin out of the rehearsal:

  ```ts
  plugins: [shaker(), sveltekit(), !process.env.SVELTE_SHAKER_CAPTURE_FILE && upload()];
  ```

- **Determinism.** A plugin that uses a component in one run and not in the next fails the
  build. A changing timestamp in a JS module is fine.
- **SSR.** Build server and client with one command: `vite build --app` with Vite's
  `builder` option. SvelteKit does this already. One side built alone is left unshaken,
  with a warning, unless it is a client that never hydrates.

If the rehearsal itself fails, a warning says why and the app is built unshaken.

## Options

All optional. Any other key fails the build.

```ts
shaker({
  preserve: ['src/lib/Button.svelte', 'src/lib/forms'],
  monomorphize: { maxVariants: 16, minSavings: 0.05 },
  verbose: true,
});
```

| Option         | Default  | What it does                                                                                             |
| -------------- | -------- | -------------------------------------------------------------------------------------------------------- |
| `preserve`     | `[]`     | Component files, or directories of them, whose props stay as written. Paths, not globs. Use it to find out whether a problem comes from the shaker. An entry that matches nothing prints a warning. |
| `monomorphize` | `true`   | Make specialized copies of a component where that shrinks the total. `false` builds faster.              |
| `verbose`      | `false`  | Print the size of each file before and after.                                                            |
| `engine`       | `'auto'` | `'rust'`, `'js'`, or Rust if a binary exists for your platform. The output is the same; Rust is faster.   |
| `parser`       | unset    | Parser of the JS engine: `'svelte'` or `'rsvelte'`. Setting `'svelte'` also turns the Rust engine off.    |

`monomorphize` takes an object to tune it:

- `maxVariants` (default `8`): a component used in more distinct ways than this is not
  specialized at all.
- `minSavings` (default `0`): the share of the affected code that copies must save; `0.05` is 5%.

## When code is left alone

The shaker removes code only when it can prove that what renders stays the same.
Otherwise the code stays. Common reasons:

- the component is used as a value: `mount(Component)`, `<svelte:component>`, a dynamic
  `import()`
- it sets `<svelte:options accessors />` or `customElement`
- a call site spreads an unknown object: `<Button {...props} />`
- the prop is bound, reassigned or exported
- the component has a `<style>` and its script edits classes or attributes

## Limitations

- Svelte 5 with runes only. Components using `export let` or `$$props` are left alone.
- Libraries must ship `.svelte` files. Compiled JS passes through.
- `vite dev`, `vite build --watch` and workers are not shaken.
- A local transition inside a compiled JS component can, in rare setups, play at a
  different moment
  ([details](https://github.com/baseballyama/svelte-shaker/blob/main/docs/ARCHITECTURE.md)).

## Without Vite

`svelte-shaker` exports the engine, which touches neither the file system nor Node, and
`svelte-shaker/node` adds helpers for files. In a Rollup plugin, return the shaken source
from `transform`; for specialized copies, also answer `?shaker_variant` requests in
`resolveId` and `load`. You decide what the engine sees, so it is up to you to include
every use of a component.
