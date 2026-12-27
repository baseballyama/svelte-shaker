<script lang="ts">
  let { code, copy = code }: { code: string; copy?: string } = $props();

  const COPIED_MS = 1500;
  let copied = $state(false);

  async function onclick(): Promise<void> {
    await navigator.clipboard.writeText(copy);
    copied = true;
    setTimeout(() => (copied = false), COPIED_MS);
  }
</script>

<div>
  <pre>{code}</pre>
  <button {onclick}>{copied ? 'Copied' : 'Copy'}</button>
</div>

<style>
  div {
    display: flex;
    align-items: start;
    gap: 12px;
    padding: 14px 14px 14px 20px;
    border: 3px solid var(--outline);
    border-radius: 18px;
    background: var(--panel);
  }
  pre {
    flex: 1;
    min-width: 0;
    margin: 0;
    padding: 4px 0;
    font-size: 15px;
    line-height: 1.7;
    overflow-x: auto;
  }
  button {
    padding: 4px 14px;
    border: 2px solid var(--outline);
    border-radius: 999px;
    background: var(--steel);
    color: var(--ink);
    font-size: 15px;
    font-weight: 700;
  }
  @media (max-width: 480px) {
    div {
      flex-direction: column-reverse;
      gap: 4px;
    }
    pre {
      align-self: stretch;
      font-size: 13px;
    }
  }
</style>
