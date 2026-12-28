# Guide

- [What is removed](#what-is-removed)
- [Your build runs twice](#your-build-runs-twice)
- [Options](#options)
- [When code is left alone](#when-code-is-left-alone)
- [Limitations](#limitations)
- [In a linter](#in-a-linter)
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

## In a linter

`svelte-shaker/lint` tells a lint rule which props nothing in the app passes:

```ts
import { unpassedProps } from 'svelte-shaker/lint';

unpassedProps('/app/src/lib/Button.svelte', source); // ['icon', 'loading']
```

It reads what the last build recorded, so build the app once, or record without building:

```sh
npx svelte-shaker capture   # takes --config and --mode, like vite build
```

- `null` means nothing is recorded yet.
- Edits since then are taken into account. Where they cannot be followed, such as an import
  through a new alias, the result is `[]` until you capture again.
- Capture again after you update dependencies.
- If you set Vite's `cacheDir`, or lint a package outside the app, pass `{ cacheDir }`.

## Without Vite

For another bundler, or the browser, give `shake` every module that leads to a component:

```ts
import { shake } from 'svelte-shaker';

const { files } = await shake({
  modules: [
    {
      id: '/app/main.ts',
      kind: 'js',
      code: `import App from './App.svelte'; mount(App, { target });`,
      imports: { './App.svelte': '/app/App.svelte' },
      entry: true,
    },
    {
      id: '/app/App.svelte',
      kind: 'svelte',
      code: '…', // preprocessed, as the Svelte compiler would get it
      imports: { './Button.svelte': '/app/Button.svelte', 'some-package': null },
    },
    // …
  ],
});
// files['/app/Button.svelte'] is the source to compile
```

`imports` says what each specifier resolves to: a module of the graph, or `null` if no
component can be reached through it. A missing entry is an error. **A module you leave out is
not**, and whatever only it needs may be removed.

| Option         | Default | What it does                                                                                     |
| -------------- | ------- | ------------------------------------------------------------------------------------------------ |
| `preserve`     | `[]`    | Ids of components whose props stay as written.                                                   |
| `monomorphize` | `false` | As in the plugin. You then have to serve each of the returned `variants` under its `specifier`.  |

`kept` in the result says why the props of a component were left alone.
