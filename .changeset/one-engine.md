---
'svelte-shaker': minor
---

**Breaking:** there is one engine now. It runs natively where a prebuilt binary exists for your platform, and as WebAssembly everywhere else, the browser included. The package has no runtime dependencies any more; `@rsvelte/compiler` is gone.

To upgrade:

- Remove the `engine` and `parser` options of the Vite plugin. Setting them fails the build.
- `svelteShaker`, `svelteShakerWithMono`, `analyze` and the other functions of `svelte-shaker` are replaced by `shake(graph, options)`. You pass every module with what its imports resolve to, and get back the source of every component. See [Without Vite](https://github.com/baseballyama/svelte-shaker/blob/main/docs/guide.md#without-vite).
- `svelte-shaker/node` is removed. For a lint rule, use `svelte-shaker/lint`.

New for linters: `unpassedProps` in `svelte-shaker/lint` lists the props nothing in your app passes. It reads what the last build recorded, or what `npx svelte-shaker capture` records without building, so it also counts uses that are not visible in your source files.

Also fixed: a prop that was always passed a BigInt such as `1n` could be rendered as `null`.
