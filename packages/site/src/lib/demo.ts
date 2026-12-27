import { diffLines } from './diff';
import {
  BASE_USE,
  IMPORT,
  SPINNER,
  USES,
  stateKey,
  type DemoLine,
  type DemoState,
} from './demo-content';
import { shake, type Files } from './engine';

const BUTTON = `<script>
  import Spinner from './Spinner.svelte';
  let {
    variant = 'primary',
    loading = false,
    children,
  } = $props();
</script>

<button class={variant}>
  {@render children()}{#if loading}<Spinner />{/if}
</button>

<style>
  .primary { background: orangered }
  .danger { background: crimson }
</style>
`;

function toDemoLines(before: string, after: string): DemoLine[] {
  let source = 0;
  let added = 0;
  return diffLines(before, after).map(({ kind, text }) =>
    kind === 'add'
      ? { text, kind: 'new', key: `new-${added++}` }
      : { text, kind: kind === 'del' ? 'gone' : 'kept', key: `source-${source++}` },
  );
}

/** Shake the demo app in every state it can be put in.  Run while prerendering, so the
 * page shows what the engine really does without loading it. */
export async function demoStates(): Promise<Record<string, DemoState>> {
  const states: Record<string, DemoState> = {};
  for (const danger of [false, true]) {
    for (const loading of [false, true]) {
      const uses = [BASE_USE, ...(danger ? [USES.danger] : []), ...(loading ? [USES.loading] : [])];
      const files: Files = {
        'App.svelte': `<script>\n  ${IMPORT}\n</script>\n\n${uses.join('\n')}\n`,
        'Button.svelte': BUTTON,
        'Spinner.svelte': SPINNER,
      };
      const out = await shake(files);
      if (out.error) throw new Error(out.error);
      states[stateKey({ danger, loading })] = {
        button: toDemoLines(BUTTON, out.shaken['Button.svelte']!),
        spinnerDropped: out.dropped.includes('Spinner.svelte'),
        before: out.before.js + out.before.css,
        after: out.after.js + out.after.css,
      };
    }
  }
  return states;
}
