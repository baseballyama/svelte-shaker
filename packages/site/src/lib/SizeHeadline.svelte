<script lang="ts">
  import type { ShakeOutput } from './engine';
  import { formatBytes } from './format';

  let { result, running }: { result: ShakeOutput | null; running: boolean } = $props();

  const savedPct = $derived.by(() => {
    if (!result) return 0;
    const b = result.before.js + result.before.css;
    const a = result.after.js + result.after.css;
    return b === 0 ? 0 : Math.max(0, Math.round(((b - a) / b) * 100));
  });

  const afterFrac = $derived.by(() => {
    if (!result) return 1;
    const b = result.before.js + result.before.css;
    const a = result.after.js + result.after.css;
    return b === 0 ? 1 : Math.min(1, a / b);
  });
</script>

<div class="size" class:err={!!result?.error}>
  {#if result?.error}
    <div class="size-err">{result.error}</div>
  {:else if result}
    <div class="size-nums">
      <span class="from">{formatBytes(result.before.js + result.before.css)}</span>
      <span class="to">{formatBytes(result.after.js + result.after.css)}</span>
      <span class="pct" class:zero={savedPct === 0}>{savedPct}% smaller</span>
    </div>
    <div class="track">
      <div class="fill" style:width="{afterFrac * 100}%"></div>
    </div>
    {#if result.eliminated.bailed.length > 0}
      <div class="bailed">Left as written: {result.eliminated.bailed.join(', ')}</div>
    {/if}
  {:else}
    <div class="size-nums"><span class="meta">Compiling…</span></div>
  {/if}
  {#if running}<span class="spin" aria-hidden="true"></span>{/if}
</div>

<style>
  .size {
    border: 3px solid var(--outline);
    background: var(--panel);
    border-radius: var(--r);
    padding: 14px 18px;
    position: relative;
    overflow: hidden;
  }
  .size.err {
    border-color: color-mix(in srgb, var(--del) 40%, transparent);
  }
  .size-err {
    color: var(--del);
    font-size: 15px;
  }
  .size-nums {
    display: flex;
    align-items: baseline;
    gap: 12px;
    flex-wrap: wrap;
  }
  .from {
    text-decoration: line-through;
    color: var(--ink-dim);
    font-size: 19px;
  }
  .to {
    color: var(--ink);
    font-size: 28px;
    font-weight: 700;
  }
  .pct {
    font-weight: 700;
    color: var(--ink);
    background: var(--amber-soft);
    padding: 2px 8px;
    border-radius: 7px;
    font-size: 13.5px;
  }
  .pct.zero {
    color: var(--ink-faint);
    background: transparent;
  }
  .meta {
    color: var(--ink-faint);
    font-size: 15px;
  }
  .track {
    margin-top: 10px;
    height: 6px;
    border-radius: 6px;
    background: var(--line-2);
    overflow: hidden;
  }
  .fill {
    height: 100%;
    background: var(--amber);
    border-radius: 6px;
    transition: width 0.5s cubic-bezier(0.22, 1, 0.36, 1);
  }
  .bailed {
    margin-top: 6px;
    font-size: 13.5px;
    color: var(--ink-faint);
  }
  .spin {
    position: absolute;
    top: 12px;
    right: 14px;
    width: 12px;
    height: 12px;
    border: 2px solid var(--line-2);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.7s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
</style>
