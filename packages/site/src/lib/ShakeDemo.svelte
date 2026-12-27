<script lang="ts">
  import { onMount } from 'svelte';
  import { base } from '$app/paths';
  import {
    BASE_USE,
    IMPORT,
    SPINNER,
    USES,
    stateKey,
    type DemoState,
    type Use,
  } from './demo-content';
  import { formatBytes } from './format';

  let { states }: { states: Record<string, DemoState> } = $props();

  /** Long enough to read the headline before the code starts to move. */
  const FIRST_SHAKE_MS = 1400;
  /** How long the mascot keeps shaking once started. */
  const SHAKING_MS = 700;

  let used = $state<Record<Use, boolean>>({ danger: false, loading: false });
  let shaken = $state(false);
  let shaking = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;

  const current = $derived(states[stateKey(used)]!);
  const size = $derived(shaken ? current.after : current.before);
  const saved = $derived(Math.round((1 - current.after / current.before) * 100));

  function toggle(): void {
    clearTimeout(timer);
    shaken = !shaken;
    shaking = shaken;
    timer = setTimeout(() => (shaking = false), SHAKING_MS);
  }

  onMount(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) shaken = true;
    else timer = setTimeout(toggle, FIRST_SHAKE_MS);
    return () => clearTimeout(timer);
  });
</script>

<div class={['demo', { shaken }]}>
  <section class="pane app">
    <h2>App.svelte</h2>
    <pre>{`<script>\n  ${IMPORT}\n</script>`}</pre>
    <div class="uses">
      <code class="use fixed">{BASE_USE}</code>
      {#each Object.entries(USES) as [name, code] (name)}
        <label class="use">
          <input type="checkbox" bind:checked={used[name as Use]} />
          <code>{code}</code>
        </label>
      {/each}
    </div>
    <div class="screen" aria-label="The rendered app">
      <span class="btn">Save</span>
      {#if used.danger}<span class="btn danger">Delete</span>{/if}
      {#if used.loading}<span class="btn">Saving<i class="spinner"></i></span>{/if}
    </div>
  </section>

  <div class="middle">
    <img
      class={{ shaking }}
      src="{base}/logo.png"
      alt="A cartoon Svelte logo shaking a cocktail shaker"
      width="600"
      height="586"
    />
    <button onclick={toggle}>{shaken ? 'Put it back' : 'Shake'}</button>
    <div class="size" aria-live="polite">
      <strong>{formatBytes(size)}</strong>
      <div class="bar"><div style:width="{(size / current.before) * 100}%"></div></div>
      <span>
        {#if saved === 0}Everything is in use{:else if shaken}{saved}% less component code{:else}<i
            class="swatch"
          ></i>Never used{/if}
      </span>
    </div>
  </div>

  <div class="library">
    <section class="pane">
      <h2>Button.svelte</h2>
      <div class="code">
        {#each current.button as line, i (line.key)}
          <div
            class="line {line.kind}"
            style:--i={i}
            aria-hidden={line.kind === (shaken ? 'gone' : 'new')}
          >
            <span>{line.text || ' '}</span>
          </div>
        {/each}
      </div>
    </section>
    <section class={['pane spinner-file', { dropped: current.spinnerDropped }]}>
      <h2>Spinner.svelte</h2>
      <pre>{SPINNER.split('\n').slice(0, 3).join('\n')}</pre>
    </section>
  </div>
</div>

<style>
  .demo {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 250px minmax(0, 1fr);
    gap: 28px;
    align-items: start;
  }
  .app,
  .middle {
    margin-top: 48px;
  }
  .pane {
    border: 3px solid var(--outline);
    border-radius: 18px;
    background: var(--panel);
    overflow: hidden;
  }
  h2 {
    padding: 8px 18px;
    border-bottom: 3px solid var(--outline);
    background: var(--steel);
    font-size: 17px;
  }
  pre,
  .code {
    margin: 0;
    padding: 14px 18px;
    font-family: var(--mono);
    font-size: 13px;
    line-height: 1.6;
    white-space: pre;
    overflow-x: auto;
  }

  .app pre {
    padding-bottom: 6px;
    color: var(--ink-dim);
  }
  .uses {
    padding: 0 18px 16px;
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 6px;
  }
  .use {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 7px 10px;
    border: 2px solid var(--line);
    border-radius: 10px;
    font-family: var(--mono);
    font-size: 13px;
  }
  .use code {
    overflow-x: auto;
    white-space: nowrap;
  }
  .fixed {
    padding-left: 38px;
    border-color: transparent;
  }
  label.use {
    cursor: pointer;
    color: var(--ink-dim);
  }
  label.use:hover {
    border-color: var(--steel-deep);
  }
  label.use:has(:checked) {
    border-color: var(--outline);
    background: var(--amber-soft);
    color: var(--ink);
  }
  label.use:has(:focus-visible) {
    outline: 3px solid var(--accent);
    outline-offset: 2px;
  }
  input {
    flex: none;
    width: 18px;
    height: 18px;
    margin: 0;
    accent-color: var(--accent);
  }
  .screen {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    min-height: 74px;
    align-items: center;
    padding: 14px 18px;
    border-top: 3px solid var(--outline);
    background: var(--bg-1);
  }
  .btn {
    display: inline-flex;
    align-items: center;
    gap: 8px;
    padding: 7px 16px;
    border-radius: 8px;
    background: orangered;
    color: #fff;
    font-weight: 700;
  }
  .danger {
    background: crimson;
  }
  .spinner {
    width: 14px;
    height: 14px;
    border: 2px solid;
    border-top-color: transparent;
    border-radius: 50%;
    animation: spin 1s linear infinite;
  }
  @keyframes spin {
    to {
      rotate: 1turn;
    }
  }

  .middle {
    display: grid;
    justify-items: center;
    gap: 16px;
    text-align: center;
  }
  img {
    width: 230px;
    height: auto;
    transform-origin: 45% 90%;
  }
  .shaking {
    animation: shake 0.175s ease-in-out infinite alternate;
  }
  @keyframes shake {
    from {
      transform: rotate(-5deg);
    }
    to {
      transform: translateY(-8px) rotate(5deg);
    }
  }
  button {
    min-width: 170px;
    padding: 10px 24px;
    border: 3px solid var(--outline);
    border-radius: 999px;
    background: var(--accent);
    color: var(--on-accent);
    font-size: 20px;
    font-weight: 800;
    box-shadow: 0 5px 0 var(--outline);
  }
  button:active {
    transform: translateY(4px);
    box-shadow: 0 1px 0 var(--outline);
  }
  .size {
    width: 100%;
    display: grid;
    gap: 6px;
    color: var(--ink-dim);
  }
  strong {
    font-size: 34px;
    line-height: 1.1;
    font-weight: 800;
    color: var(--ink);
    font-variant-numeric: tabular-nums;
  }
  .bar {
    height: 16px;
    border: 3px solid var(--outline);
    border-radius: 999px;
    background: var(--panel);
    overflow: hidden;
  }
  .bar div {
    height: 100%;
    background: var(--amber);
    transition: width 0.7s cubic-bezier(0.3, 1.3, 0.5, 1);
  }

  .swatch {
    display: inline-block;
    width: 18px;
    height: 18px;
    margin-right: 8px;
    border: 2px solid var(--outline);
    border-radius: 5px;
    background: var(--amber-soft);
    vertical-align: -3px;
  }

  .library {
    display: grid;
    align-content: start;
    gap: 18px;
    /* Its full height, so that the page below stays put while lines fall out. */
    min-height: 576px;
  }
  .code {
    padding: 12px 0;
    overflow: hidden;
  }
  .line {
    display: grid;
    grid-template-rows: 1fr;
    padding: 0 18px;
    transition:
      grid-template-rows 0.3s ease calc(0.35s + var(--i) * 12ms),
      transform 0.45s cubic-bezier(0.5, 0, 0.9, 0.5) calc(var(--i) * 12ms),
      opacity 0.45s ease calc(var(--i) * 12ms);
  }
  .line span {
    min-height: 0;
    overflow: hidden;
  }
  .gone {
    background: var(--amber-soft);
    color: var(--dead);
  }
  .shaken .gone,
  .demo:not(.shaken) .new {
    grid-template-rows: 0fr;
    opacity: 0;
  }
  .shaken .gone {
    transform: translateY(90px) rotate(5deg);
  }
  .spinner-file {
    transition:
      transform 0.6s cubic-bezier(0.5, 0, 0.9, 0.5) 0.15s,
      opacity 0.5s ease 0.25s;
  }
  .dropped pre {
    background: var(--amber-soft);
    color: var(--dead);
  }
  .shaken .dropped {
    transform: translateY(70px) rotate(7deg);
    opacity: 0;
  }

  @media (max-width: 1080px) {
    .demo {
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
    }
    .app,
    .middle {
      margin-top: 0;
    }
    .middle {
      grid-column: 1 / -1;
      grid-row: 1;
      grid-template-columns: auto auto minmax(160px, 260px);
      align-items: center;
      justify-content: center;
      gap: 28px;
    }
    img {
      width: 130px;
    }
  }
  @media (max-width: 720px) {
    .demo {
      grid-template-columns: minmax(0, 1fr);
    }
    .middle {
      grid-row: auto;
      grid-template-columns: 110px 1fr;
      gap: 14px 20px;
    }
    img {
      width: 110px;
    }
    .size {
      grid-column: 1 / -1;
    }
    pre,
    .code,
    .use {
      font-size: 11.5px;
    }
    .library {
      min-height: 520px;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .line,
    .spinner-file,
    .bar div {
      transition: none;
    }
    .shaking,
    .spinner {
      animation: none;
    }
  }
</style>
