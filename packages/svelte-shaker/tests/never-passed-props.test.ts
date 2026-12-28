import { describe, expect, it } from 'vitest';
import { analyze } from './engine';
import { memGraph } from './mem-graph';

async function unpassed(files: Record<string, string>) {
  const { resolve, readFile } = memGraph(files);
  const { plans } = await analyze(Object.keys(files), resolve, readFile);
  const out: Record<string, string[]> = {};
  for (const [id, { neverPassed }] of plans) {
    if (neverPassed.length > 0) out[id] = neverPassed.toSorted();
  }
  return out;
}

describe('props no call site passes', () => {
  it('flags a declared prop no call site passes (and not one that is passed)', async () => {
    const res = await unpassed({
      '/App.svelte': "<script>import C from './C.svelte';</script>\n<C a={1} />",
      '/C.svelte': '<script>let { a, b } = $props();</script>\n{a}{b}',
    });
    expect(res['/C.svelte']).toEqual(['b']); // `a` is passed, `b` never is
  });

  it('sees a call site through a barrel, next to an import that is not a component', async () => {
    const res = await unpassed({
      '/App.svelte':
        "<script>import { Cmp } from './ui.js'; import { helper } from './util.js'; helper();</script><Cmp a={1} />",
      '/ui.js': "export { default as Cmp } from './Cmp.svelte';",
      '/util.js': 'export const helper = () => {};',
      '/Cmp.svelte': '<script>let { a, b } = $props();</script>{a}{b}',
    });
    expect(res['/Cmp.svelte']).toEqual(['b']);
  });

  it('counts a call site the shake removes', async () => {
    const res = await unpassed({
      '/App.svelte': "<script>import C from './C.svelte';</script><C />{#if false}<C a={1} />{/if}",
      '/C.svelte': '<script>let { a, b } = $props();</script>{a}{b}',
    });
    expect(res['/C.svelte']).toEqual(['b']);
  });

  it('counts bind:, spread, and body/children as "passed"', async () => {
    const res = await unpassed({
      '/App.svelte': [
        "<script>import C from './C.svelte';</script>",
        '<C bind:bound {...rest}>hi</C>',
      ].join('\n'),
      '/C.svelte':
        '<script>let { bound = $bindable(), children, anything } = $props();</script>\n{@render children?.()}{bound}{anything}',
    });
    // `bound` via bind:, `children` via body, `anything` possibly via spread → none flagged.
    expect(res['/C.svelte']).toBeUndefined();
  });

  it('skips a component with ZERO call sites (entry / route / framework-injected)', async () => {
    const res = await unpassed({
      // App does not render Page; Page is an "entry" whose props come from outside.
      '/App.svelte': '<p>home</p>',
      '/Page.svelte': '<script>let { data } = $props();</script>\n{data}',
    });
    expect(res['/Page.svelte']).toBeUndefined();
  });

  it('skips a bailed component (escaped as a value)', async () => {
    const res = await unpassed({
      '/App.svelte': [
        "<script>import C from './C.svelte';</script>",
        '<C a={1} />',
        '<svelte:component this={C} />',
      ].join('\n'),
      '/C.svelte': '<script>let { a, b } = $props();</script>\n{a}{b}',
    });
    expect(res['/C.svelte']).toBeUndefined(); // escaped → prop profile unknowable
  });
});
