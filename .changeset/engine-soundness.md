---
'svelte-shaker': patch
---

Fix cases where the shake removed or rewrote code your app still needed:

- Passing `undefined` (directly, through another component, or in a spread) now counts as using the prop's default.
- A prop is left alone when its name is bound again in a class, a `catch`, a destructuring, a template expression or a `{const …}` / `{let …}` tag; when it is written through `bind:value={x!}` or `for (x of …)`; and when the component exports it. Class members and labels that share a prop's name are no longer replaced.
- An `{#if}` that always renders keeps its block when it holds `{@const}`, a snippet or a local transition, also when the transition sits in a child component, a snippet or slotted content.
- Removing the only `{#if}` inside a component no longer takes its `children` away.
- `<style>` rules are kept when an action or attachment may add the class. A component with a `<style>` whose code uses `classList`, `className`, `dataset`, `setAttribute`, `removeAttribute` or `toggleAttribute` is left as it is.
- A removed prop no longer ends up in `...rest`.
- Specialized copies keep the order of imports and stylesheets, and a component whose `<script module>` runs code is no longer copied.
- The native engine no longer drops content passed to a component that renders `<slot>`.
