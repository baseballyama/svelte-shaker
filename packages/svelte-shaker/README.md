<p align="center">
  <img src="https://raw.githubusercontent.com/baseballyama/svelte-shaker/main/assets/logo.png" alt="" width="190" />
</p>

<h1 align="center">svelte-shaker</h1>

<p align="center">
  Ship only the Svelte you use.<br />
  <a href="https://baseballyama.github.io/svelte-shaker/"><strong>See it work</strong></a>
</p>

If your app never passes `loading`, why ship the spinner? svelte-shaker looks at how your
whole app uses each component and removes the props, branches, styles and child components
nothing needs, before Svelte compiles them.

```diff
  <script>
    import Spinner from './Spinner.svelte';
-   let { loading = false, children } = $props();
+   let { children } = $props();
  </script>

  <button>
-   {@render children()}{#if loading}<Spinner />{/if}
+   {@render children()}
  </button>
```

What renders stays the same: if it can't prove code is unused, the code stays.

## Use it

```sh
npm i -D svelte-shaker
```

```ts
// vite.config.ts
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { shaker } from 'svelte-shaker/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [shaker(), svelte()], // or sveltekit()
});
```

Needs Svelte 5 with runes and `@sveltejs/vite-plugin-svelte` 7 or later. `shaker()` goes
directly before `svelte()` or `sveltekit()`. Your build runs twice: once to see what is
used, once for real.

Read the [guide](https://github.com/baseballyama/svelte-shaker/blob/main/docs/guide.md) for options, SSR and limitations.

## License

MIT
