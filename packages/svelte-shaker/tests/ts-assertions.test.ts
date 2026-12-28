import { afterAll, describe, expect, it } from 'vitest';
import { analyze, shakeApp, svelteShaker, type Files } from './engine';
import { assertSameApp, cleanTmp } from './diff';
import { memGraph } from './mem-graph';

afterAll(() => cleanTmp());

// ----------------------------------------------------------------------
// TypeScript assertion expressions at call sites and in owner-local consts /
// prop defaults (issue #150).
//
// `x as T`, `x!`, `x satisfies T` are compile-time-only type operators: they
// erase to their operand at runtime, so the evaluator reads through them.
//
// Every positive case asserts that the intended fold happened and that the whole
// graph server-renders identical HTML before/after (the soundness oracle).
// ----------------------------------------------------------------------

/** Shake, and check that the app still compiles and renders the same. */
async function shakeSound(files: Files): Promise<Files> {
  const { resolve, readFile } = memGraph(files);
  const out = await svelteShaker('/App.svelte', resolve, readFile);
  await assertSameApp(files, { files: out, variants: {} });
  return out;
}

async function analyzeFiles(files: Files) {
  const { resolve, readFile } = memGraph(files);
  return analyze('/App.svelte', resolve, readFile);
}

describe('TypeScript assertions at call sites fold (issue #150)', () => {
  it("the issue repro: `pattern={'chips' as const}` folds", async () => {
    const files = {
      '/App.svelte':
        `<script lang="ts">\n  import Child from './Child.svelte';\n</script>\n` +
        `<Child label="x" pattern={'chips' as const} />\n`,
      '/Child.svelte':
        `<script lang="ts">\n  let { label, pattern } = $props();\n</script>\n` +
        `<span>{label}</span>\n` +
        `{#if pattern === 'text'}<em>text</em>{/if}\n` +
        `{#if pattern === 'chips'}<b>chips</b>{/if}\n`,
    };
    // The owner const-folds `pattern` to 'chips', so `Child` sees a singleton set.
    const { plans } = await analyzeFiles(files);
    expect(plans.get('/Child.svelte')!.constFold.get('pattern')).toBe('chips');

    const out = await shakeSound(files);
    const child = out['/Child.svelte']!;
    expect(child).not.toContain("=== 'text'"); // dead arm removed
    expect(child).not.toContain('<em>'); // its body gone
    expect(child).toContain('<b>chips</b>'); // proven-true arm kept
    expect(child).not.toContain('pattern'); // prop dropped from the signature
    expect(out['/App.svelte']!).not.toContain('as const'); // attribute removed whole
  });

  it('owner-local `const MAX = 500 as const` folds to the child', async () => {
    const files = {
      '/App.svelte':
        `<script lang="ts">\n  import Gauge from './Gauge.svelte';\n  const MAX = 500 as const;\n</script>\n` +
        `<Gauge max={MAX} />\n`,
      '/Gauge.svelte':
        `<script lang="ts">\n  let { max } = $props();\n</script>\n` +
        `{#if max === 500}<b>full</b>{:else}<i>{max}</i>{/if}\n`,
    };
    const out = await shakeSound(files);
    const gauge = out['/Gauge.svelte']!;
    expect(gauge).toContain('<b>full</b>'); // `max === 500` proven true
    expect(gauge).not.toContain('<i>'); // else arm removed
  });

  it('a prop default `= 500 as const` folds when the prop is never passed', async () => {
    const files = {
      '/App.svelte':
        `<script lang="ts">\n  import Gauge from './Gauge.svelte';\n</script>\n` + `<Gauge />\n`,
      '/Gauge.svelte':
        `<script lang="ts">\n  let { max = 500 as const } = $props();\n</script>\n` +
        `{#if max === 500}<b>full</b>{:else}<i>{max}</i>{/if}\n`,
    };
    const out = await shakeSound(files);
    const gauge = out['/Gauge.svelte']!;
    expect(gauge).toContain('<b>full</b>'); // default 500 folded through `as const`
    expect(gauge).not.toContain('<i>');
  });
});

// ----------------------------------------------------------------------
// A `!` non-null assertion on an assignment / update TARGET keeps the
// `TSNonNullExpression` wrapper in every position but a bare `x = …` LHS (verified
// against svelte/compiler): `x!++`, `x! += 1`, `[x!] = a`, `({ k: x! } = o)`. If
// the write-collection misses it, the written binding is wrongly admitted as a
// constant and a stale value folds — an invariant break. The unwrap in
// `collectWrittenNames` / `addPatternNames` closes each shape.
// ----------------------------------------------------------------------
describe('writes through a `!` non-null assertion still count as writes (issue #150 review)', () => {
  const shapes: Array<[string, string]> = [
    ['x!++', 'x!++;'],
    ['x! += 1', 'x! += 1;'],
    ['[x!] = arr', '[x!] = [1];'],
    ['({ k: x! } = obj)', '({ k: x! } = { k: 1 });'],
  ];
  for (const [label, write] of shapes) {
    it(`\`${label}\` marks the owner binding written, so it is not folded`, async () => {
      const files = {
        '/App.svelte':
          `<script lang="ts">\n  import C from './C.svelte';\n  let x = $state(0);\n  function bump() { ${write} }\n</script>\n` +
          `<C n={x} />\n<button onclick={bump}>+</button>\n`,
        '/C.svelte':
          `<script lang="ts">\n  let { n } = $props();\n</script>\n` +
          `{#if n === 0}<b>zero</b>{:else}<i>{n}</i>{/if}\n`,
      };
      const { plans } = await analyzeFiles(files);
      // Written -> NOT admitted as an owner constant -> the child prop stays dynamic.
      expect(plans.get('/C.svelte')!.constFold.has('n')).toBe(false);
      await shakeSound(files); // still sound (nothing folded on a stale value)
    });
  }
});

// ----------------------------------------------------------------------
// A site whose critical value is passed `as const` is as literal as one without.
// ----------------------------------------------------------------------
describe('monomorphization reads through an assertion (issue #150 review)', () => {
  it('a correlated-condition site passed `as const` specializes', async () => {
    const heavyBody =
      '<div class="heavy">' +
      Array.from({ length: 40 }, (_, i) => `<span>heavy widget cell ${i}</span>`).join('') +
      '</div>';
    const files: Record<string, string> = {
      // `a`/`b` are app-wide multi-valued, so only monomorphization can kill the
      // correlated `{#if a===1 && b===1}`. The critical frozen value at each site
      // is passed via `as const`, so specialization hinges on the assertion being
      // recognized as a literal.
      '/App.svelte':
        `<script lang="ts">\n  import Child from './Child.svelte';\n</script>\n` +
        `<Child a={0 as const} b={1} />\n<Child a={1} b={0 as const} />\n`,
      '/Child.svelte':
        `<script lang="ts">\n  import Heavy from './Heavy.svelte';\n  let { a, b } = $props();\n</script>\n` +
        `{#if a === 1 && b === 1}<Heavy />{/if}<p>base</p>\n`,
      '/Heavy.svelte': `<script lang="ts">\n  let { n = 0 } = $props();\n</script>\n${heavyBody}\n`,
    };
    const { resolve, readFile } = memGraph(files);
    const out = await shakeApp('/App.svelte', resolve, readFile, true);
    expect(Object.keys(out.variants)).toHaveLength(1); // shared by both sites
    for (const code of Object.values(out.variants)) expect(code).not.toContain('<Heavy');
    await assertSameApp(files, out);
  });
});

// ----------------------------------------------------------------------
// `const x = $state(0) as T` wraps the rune in a `TSAsExpression`, so the rune
// detection must see through it or the owner const is not admitted.
// ----------------------------------------------------------------------
describe('owner-local `$state(...) as T` is still recognized as a rune (issue #150 review)', () => {
  it('`const N = $state(500) as const` folds to the child', async () => {
    const files = {
      '/App.svelte':
        `<script lang="ts">\n  import Gauge from './Gauge.svelte';\n  const N = $state(500) as const;\n</script>\n` +
        `<Gauge max={N} />\n`,
      '/Gauge.svelte':
        `<script lang="ts">\n  let { max } = $props();\n</script>\n` +
        `{#if max === 500}<b>full</b>{:else}<i>{max}</i>{/if}\n`,
    };
    const out = await shakeSound(files);
    expect(out['/Gauge.svelte']!).toContain('<b>full</b>');
    expect(out['/Gauge.svelte']!).not.toContain('<i>');
  });
});
