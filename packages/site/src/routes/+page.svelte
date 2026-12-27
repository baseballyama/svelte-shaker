<script lang="ts">
  import BuildSteps from '$lib/BuildSteps.svelte';
  import CopyCode from '$lib/CopyCode.svelte';
  import type { DemoState } from '$lib/demo-content';
  import ShakeDemo from '$lib/ShakeDemo.svelte';

  let { data }: { data: { states: Record<string, DemoState> } } = $props();

  const CONFIG = `import { shaker } from 'svelte-shaker/vite';

export default defineConfig({
  plugins: [shaker(), svelte()],
});`;

  // The editor brings the engine and the Svelte compiler with it: load it when wanted.
  let editing = $state(false);
</script>

<svelte:head>
  <title>svelte-shaker: ship only the Svelte you use</title>
</svelte:head>

<main>
  <h1>Ship only the Svelte you use</h1>
  <ShakeDemo states={data.states} />

  <section>
    <h2>Two builds, no guessing</h2>
    <BuildSteps />
    <p class="promise">If it can’t prove code is unused, the code stays.</p>
  </section>

  <section id="setup" class="setup">
    <h2>Add it to Vite or SvelteKit</h2>
    <CopyCode code="npm i -D svelte-shaker" />
    <CopyCode code={CONFIG} />
    <p>
      Needs Svelte 5 with runes.
      <a href="https://github.com/baseballyama/svelte-shaker/blob/main/docs/guide.md">
        Read the guide
      </a>
    </p>
  </section>

  <section id="editor">
    <h2>Try your own component</h2>
    {#if editing}
      {#await import('$lib/Playground.svelte')}
        <p class="center">Loading the editor…</p>
      {:then { default: Playground }}
        <Playground />
      {:catch}
        <p class="center">The editor didn’t load. Check your connection and reload the page.</p>
      {/await}
    {:else}
      <p class="center"><button onclick={() => (editing = true)}>Open the editor</button></p>
    {/if}
  </section>
</main>

<style>
  main {
    max-width: 1320px;
    margin: 0 auto;
    padding: 0 clamp(16px, 4vw, 48px);
  }
  h1 {
    margin: clamp(28px, 4vw, 48px) 0 clamp(24px, 3vw, 40px);
    text-align: center;
    text-wrap: balance;
    font-size: clamp(40px, 6.4vw, 84px);
    line-height: 0.98;
    letter-spacing: -0.02em;
  }
  section {
    margin-top: clamp(72px, 10vw, 128px);
    scroll-margin-top: 24px;
  }
  h2 {
    margin-bottom: 36px;
    text-align: center;
    text-wrap: balance;
    font-size: clamp(30px, 4vw, 46px);
  }
  .promise {
    margin: 48px auto 0;
    width: fit-content;
    padding: 10px 26px;
    border-radius: 999px;
    background: var(--amber-soft);
    text-align: center;
    font-size: 20px;
    font-weight: 700;
  }
  .setup {
    max-width: 640px;
    margin-inline: auto;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 16px;
  }
  .setup h2 {
    margin-bottom: 20px;
  }
  .setup p,
  .center {
    margin: 8px 0 0;
    text-align: center;
  }
  button {
    padding: 12px 28px;
    border: 3px solid var(--outline);
    border-radius: 999px;
    background: var(--steel);
    color: var(--ink);
    font-size: 20px;
    font-weight: 800;
  }
</style>
