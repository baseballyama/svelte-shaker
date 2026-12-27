<script>
  let { loud = false, children } = $props();
</script>

{#if loud}<b>never rendered</b>{/if}
<span>{@render children()}</span>
