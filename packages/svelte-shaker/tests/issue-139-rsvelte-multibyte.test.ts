import { afterAll, describe, expect, it } from 'vitest';
import { shakeApp } from './engine';
import { assertSameApp, cleanTmp } from './diff';
import { memGraph } from './mem-graph';

afterAll(() => cleanTmp());

// ----------------------------------------------------------------------
// Regression: issue #139 — rsvelte counts positions in UTF-8 bytes, the engine edits by
// UTF-16 offset.  A multibyte character *before* an edited range shifts every later byte
// offset past its UTF-16 index: a crash when the drift is large, or — more dangerously —
// silently corrupted output when it is small.
// ----------------------------------------------------------------------

async function shakeChild(child: string): Promise<string> {
  const files = {
    '/App.svelte': `<script>\n  import C from './C.svelte';\n</script>\n<C />`,
    '/C.svelte': `<script>\n  let { loading = false } = $props();\n</script>\n${child}`,
  };
  const { resolve, readFile } = memGraph(files);
  const out = await shakeApp('/App.svelte', resolve, readFile);
  await assertSameApp(files, out);
  return out.files['/C.svelte']!;
}

describe('text outside ASCII before a removed block (issue #139)', () => {
  it('large drift: nothing crashes, and the text survives', async () => {
    const text = `<p>これはとても長い日本語のテキストで、マルチバイト文字がたくさん含まれています。</p>`;
    const code = await shakeChild(
      `${text}\n{#if loading}<span>読み込み中です</span>{/if}\n<p>base</p>`,
    );
    expect(code.trim()).toBe(`<script>\n</script>\n${text}\n\n<p>base</p>`);
  });

  it('small drift: the cut is not one code unit off', async () => {
    const code = await shakeChild(`<p>あ</p>\n{#if loading}<span>x</span>{/if}\n<p>base</p>`);
    expect(code.trim()).toBe(`<script>\n</script>\n<p>あ</p>\n\n<p>base</p>`);
  });
});
