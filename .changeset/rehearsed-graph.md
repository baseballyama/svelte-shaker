---
'svelte-shaker': minor
---

**Breaking:** the Vite plugin now decides what to remove from the module graph your build really produces, instead of scanning source files. It runs your build once to record that graph, then again to apply the result, and fails the build if the two differ.

This fixes components losing markup or styles they needed when a use was not visible in a `.svelte` file on disk: a call site added by a preprocessor or another plugin, a component with another extension (`.svx`), a virtual module, `import.meta.glob`, a library that mounts its own component, a redirected import, `<svelte:self>`, an import in `<script module>`, or a member of a re-exported namespace (`<Dialog.Root>`). Specialized components also keep their `<style>`, which used to be dropped. Virtual components and app barrels no longer cost you the shake.

To upgrade:

- Put `shaker()` immediately before `svelte()` or `sveltekit()`. `@sveltejs/vite-plugin-svelte` 7 or later is required.
- Remove `entries`, `devOnly` and `exclude`; there is nothing left to configure. `DEFAULT_DEV_ONLY` is no longer exported from `svelte-shaker/vite` (it still is from `svelte-shaker/node`).
- Remove `dev`. Shaking in the dev server is no longer supported.
- Build server and client with one command (`vite build --app`). SvelteKit already does. If only one side of a hydrated app is built, it is left unshaken with a warning.
- Expect builds to take up to about twice as long, and plugins with side effects to run twice. `process.env.SVELTE_SHAKER_CAPTURE_FILE` is set during the first run when your Vite config is a file.
