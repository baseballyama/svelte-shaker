import { afterAll, describe, expect, it } from 'vitest';
import type { EngineSession, LoadedProgram } from '../src/engine';
import { loadEngine } from '../src/node-engine';
import { monoOptions } from '../src/options';
import { graphOf, shakeApp, type Files, type Shaken } from './engine';
import { assertCompiles, cleanTmp } from './diff';
import { memGraph } from './mem-graph';
import { TESTS_WASM } from './wasm';

// What the engine has to get right about source text and across components, and the
// contract of its session.

afterAll(() => cleanTmp());

async function shake(files: Files, entry: string | string[], mono = false): Promise<Shaken> {
  const { resolve, readFile } = memGraph(files);
  const out = await shakeApp(entry, resolve, readFile, mono);
  for (const [id, code] of Object.entries(out.files)) assertCompiles(code, id);
  return out;
}

describe('the output', () => {
  it('folds exponent-boundary numbers with JS `Number#toString`', async () => {
    // A folded number is turned back into source by the engine's
    // `js_number_to_string`. `format!("{n}")` diverges from JS at the spec's
    // fixed<->exponential cutoffs (`1e21 -> "1e+21"`, `1e-7 -> "1e-7"`), which would
    // emit a DIFFERENT number than the unshaken component renders. Passed as members
    // so they land in source text (`(1e+21).toLocaleString()`).
    const { files } = await shake(
      {
        '/App.svelte': `<script>\n  import Sub from './Sub.svelte';\n</script>\n<Sub big={1e21} small={1e-7} tiny={1e-6} plain={1e20} />`,
        '/Sub.svelte':
          `<script>\n  let { big, small, tiny, plain } = $props();\n</script>\n` +
          `<p>{big.toLocaleString()} {small.toLocaleString()} {tiny.toLocaleString()} {plain.toLocaleString()}</p>`,
      },
      '/App.svelte',
    );
    expect(files['/Sub.svelte']).toContain('(1e+21)');
    expect(files['/Sub.svelte']).toContain('(1e-7)');
    expect(files['/Sub.svelte']).toContain('(0.000001)'); // just above the cutoff: no exponent
    expect(files['/Sub.svelte']).not.toContain('1000000000000000000000'); // the old `format!` bug
  });

  it('folds a >17-significant-digit literal correctly (parse-side rounding, issue #178)', async () => {
    // serde_json mis-rounds `123456789012345680000` by one ULP; the engine now
    // re-parses the literal's `raw` source with Rust's correctly-rounded
    // `str::parse::<f64>`, so it folds the decimal that was written.
    const { files } = await shake(
      {
        '/App.svelte': `<script>\n  import Sub from './Sub.svelte';\n</script>\n<Sub n={123456789012345680000} />`,
        '/Sub.svelte': `<script>\n  let { n } = $props();\n</script>\n<p>{n.toLocaleString()}</p>`,
      },
      '/App.svelte',
    );
    expect(files['/Sub.svelte']).toContain('(123456789012345680000)');
    expect(files['/Sub.svelte']).not.toContain('123456789012345670000');
  });

  it('drops every dropped prop from an inline `$props()` type, even overlapping members', async () => {
    // `remove_type_member` emits `[a.start, b.start)` then `[a.end, b.end)` when it
    // drops the LAST type member whose predecessor is also dropped — two OVERLAPPING
    // removes. `MagicEdit` has to union them; it used to keep the earlier one, leaving
    // `urgent?: boolean` behind. `label` stays (dynamic), so the `$props()` line
    // survives and the type-member path actually runs.
    const { files } = await shake(
      {
        '/App.svelte': `<script lang="ts">\n  import Sub from './Sub.svelte';\n  let n = Math.random();\n</script>\n<Sub label={n} />`,
        '/Sub.svelte':
          `<script lang="ts">\n  let { label, urgent = false, variant = 'info' }: ` +
          `{ label?: number; urgent?: boolean; variant?: string } = $props();\n</script>\n` +
          `{#if urgent}<strong>!</strong>{/if}\n<p class="alert alert-{variant}">{label}</p>`,
      },
      '/App.svelte',
    );
    // The dropped members are gone; the kept one stays.
    expect(files['/Sub.svelte']).toContain('label?: number');
    expect(files['/Sub.svelte']).not.toContain('urgent?: boolean');
    expect(files['/Sub.svelte']).not.toContain('variant?: string');
  });

  it('edits non-ASCII source at UTF-16 offsets', async () => {
    // Multibyte text before/after the folded branch would corrupt a byte-indexed
    // editor; `MagicEdit` counts UTF-16 units.
    const { files } = await shake(
      {
        '/App.svelte': `<script>\n  import Sub from './Sub.svelte';\n</script>\n<Sub />`,
        '/Sub.svelte': `<script>\n  let { hasIcon = false } = $props();\n</script>\n<p>こんにちは🌟</p>\n{#if hasIcon}<p>アイコン</p>{/if}\n<p>さようなら</p>`,
      },
      '/App.svelte',
    );
    // The dead `{#if}` (アイコン) is gone; the surrounding multibyte text survives intact.
    expect(files['/Sub.svelte']).toContain('こんにちは🌟');
    expect(files['/Sub.svelte']).toContain('さようなら');
    expect(files['/Sub.svelte']).not.toContain('アイコン');
  });

  it('does not fold a TS interface-member key', async () => {
    // Mirrors transform-robustness's interface-key guard: the engine's
    // `is_non_reference` must skip a `TSPropertySignature` key, or it would corrupt
    // `width?: number` -> `36?: number`.
    const { files } = await shake(
      {
        '/App.svelte': `<script lang="ts">\n  import Child from './Child.svelte';\n</script>\n<Child />`,
        '/Child.svelte': `<script lang="ts">\n  interface Props {\n    width?: number;\n    height?: number;\n  }\n  const { width = 36, height = 20 }: Props = $props();\n</script>\n<p>{width}{height}</p>`,
      },
      '/App.svelte',
    );
    expect(files['/Child.svelte']).toContain('width?: number');
    expect(files['/Child.svelte']).not.toContain('36?: number');
  });

  it('folds through TS assertions (issue #150)', async () => {
    // The evaluator (call-site value) and `literal_default` (never-passed default)
    // must both read through the erased assertion. `pattern` folds from the call site; `size` from its `as const` default.
    const { files } = await shake(
      {
        '/App.svelte': `<script lang="ts">\n  import Child from './Child.svelte';\n</script>\n<Child pattern={'chips' as const} />`,
        '/Child.svelte':
          `<script lang="ts">\n  let { pattern, size = 8 as const } = $props();\n</script>\n` +
          `{#if pattern === 'text'}<em>t</em>{/if}\n{#if pattern === 'chips'}<b>c</b>{/if}\n` +
          `{#if size === 8}<i>eight</i>{/if}`,
      },
      '/App.svelte',
    );
    const child = files['/Child.svelte']!;
    expect(child).toContain('<b>c</b>'); // pattern folded from the call site
    expect(child).toContain('<i>eight</i>'); // size folded from its `as const` default
    expect(child).not.toContain('<em>'); // dead `pattern === 'text'` arm removed
    expect(child).not.toContain('pattern'); // both props dropped from the signature
  });

  it('sees a write made through a TS assertion target (issue #183)', async () => {
    // `count!++` / `count! += 1` are writes, so `count` is not a constant and
    // nothing may fold. rsvelte used to serialize a TS-wrapped assignment target
    // as `null`, hiding the write from `collect_written`, so the engine folded `n` to
    // `0` and the counter froze on screen.
    const { files } = await shake(
      {
        '/App.svelte':
          `<script lang="ts">\n  import Child from './Child.svelte';\n  let count = $state(0);\n  let step = $state(1);\n` +
          `  function inc() { count!++; step! += 1; }\n</script>\n` +
          `<Child n={count} s={step} /><button onclick={inc}>+</button>`,
        '/Child.svelte': `<script lang="ts">\n  let { n, s } = $props();\n</script>\n<p>{n}/{s}</p>`,
      },
      '/App.svelte',
    );
    // Both props survive: neither call-site value is provably constant.
    expect(files['/Child.svelte']).toContain('let { n, s } = $props();');
    expect(files['/Child.svelte']).toContain('<p>{n}/{s}</p>');
    expect(files['/App.svelte']).toContain('<Child n={count} s={step} />');
  });

  it('keeps props read implicitly (issue #202)', async () => {
    // `$store`, `style:name`, `<name/>` / `<name.X/>` and `use:`/`transition:`/
    // `animate:` read a prop without an expression identifier. The engine must
    // keep such a prop declared (it is read) and refuse to fold one whose read
    // survives — but still fold `d`, whose only implicit read sits in the arm its
    // own fold deletes, and `w`, whose `style:w` shorthand substitution expands.
    const { files } = await shake(
      {
        '/App.svelte':
          `<script>\n  import Child from './Child.svelte';\n  import Leaf from './Leaf.svelte';\n` +
          `  import { writable } from 'svelte/store';\n  const store = writable(1);\n  const fn = () => ({});\n` +
          `  let { width } = $props();\n</script>\n` +
          `<Child s={store} t={store} st={width} w="4px" C={Leaf} ns={{ Root: Leaf }} u={fn} tr={fn} an={fn} />`,
        '/Child.svelte':
          `<script>\n  let { s, t, st, w, C, ns, u, tr, an, n, d } = $props();\n  const doubled = $derived($t * 2);\n</script>\n` +
          `<p>{$s}{doubled}{$n}</p><i style:st style:w></i><C /><ns.Root />` +
          `<div use:u in:tr out:tr></div>{#each [1] as k (k)}<div animate:an>{k}</div>{/each}` +
          `{#if d}<d.Root />{/if}`,
        '/Leaf.svelte': `<p>leaf</p>`,
      },
      '/App.svelte',
    );
    expect(files['/Child.svelte']).toContain('let { s, t, st, C, ns, u, tr, an, n } = $props();');
    expect(files['/Child.svelte']).toContain('style:w={"4px"}');
    expect(files['/Child.svelte']).not.toContain('{#if d}');
  });

  it('demotes an implicitly read constant to a one-value narrow set', async () => {
    // B's `act` collapses to `undefined` but `use:act` is live, so it stays
    // declared; as a one-value set it must still kill `{#if act === 5}` (and A's
    // `x` then folds to 1), or the fixpoint oscillates. C covers
    // the singleton deciding a bare `!a` exactly like the constant would.
    const { files } = await shake(
      {
        '/App.svelte': `<script>import A from './A.svelte'; import B from './B.svelte'; import C from './C.svelte'; let { f = false } = $props();</script><A x={1} /><B flag={f} /><C a={true} />`,
        '/A.svelte': `<script>import B from './B.svelte'; let { x } = $props();</script><p>A{x}</p>{#if x === 2}<B act={null} />{/if}`,
        '/B.svelte': `<script>import A from './A.svelte'; let { act, flag } = $props();</script>{#if flag}<div use:act>x</div>{/if}{#if act === 5}<A x={2} />{/if}<i>B</i>`,
        '/C.svelte': `<script>let { a, b, s } = $props();</script><div use:a>hi</div>{#if !a}<b.Root />{/if}{#if s === 5}<em>five</em>{/if}<p>{$s}</p>`,
      },
      '/App.svelte',
      true,
    );
    expect(files['/B.svelte']).not.toContain('act === 5');
    expect(files['/C.svelte']).toContain('let { a, s } = $props();');
  });

  it('never specializes an owner whose call sites the base edits', async () => {
    // A variant is rendered by the body pass alone, so it would keep `<Grand v={"a"} />`
    // (and `u="x"`) after Grand dropped `v` (folded) / `u` (unread) — and Grand's
    // `...rest` would render them. The engine must decline to specialize Mid.
    const heavy = Array.from({ length: 40 }, (_, i) => `<span>heavy ${i}</span>`).join('');
    const { files, variants } = await shake(
      {
        '/App.svelte': `<script>import Mid from './Mid.svelte';</script><Mid a={0} b={1} x="a" /><Mid a={1} b={0} x="a" />`,
        '/Mid.svelte':
          `<script>import Heavy from './Heavy.svelte'; import Grand from './Grand.svelte'; let { a, b, x } = $props();</script>` +
          `{#if a === 1 && b === 1}<Heavy />{/if}<Grand v={x} u="x" /><p>base</p>`,
        '/Grand.svelte': `<script>let { v, u, ...rest } = $props();</script><p {...rest}>{v}</p>`,
        '/Heavy.svelte': `<script>let { n = 0 } = $props();</script><div>${heavy}</div>`,
      },
      '/App.svelte',
      true,
    );
    expect(variants).toEqual({});
    expect(files['/Mid.svelte']).toContain('<Grand />');
  });

  it('removes a forwarded demoted constant with the prop it folds', async () => {
    // Mid's `s` is a one-value narrow set; Grand folds `v` from it, so `v={s}` must
    // go too or it lands in Grand's `...rest` (`<p v="a">`).
    const { files } = await shake(
      {
        '/App.svelte': `<script>import Mid from './Mid.svelte'; let { f = false } = $props();</script><Mid s="a" flag={f} />`,
        '/Mid.svelte': `<script>import Grand from './Grand.svelte'; let { s, flag } = $props();</script>{#if flag}<div use:s>x</div>{/if}<Grand v={s} />`,
        '/Grand.svelte': `<script>let { v, ...rest } = $props();</script><p {...rest}>{v}</p>`,
      },
      '/App.svelte',
    );
    expect(files['/Mid.svelte']).toContain('<Grand />');
  });

  it('folds an interprocedural pass-through (docs §13.1)', async () => {
    // App -> Mid -> Child: `variant` folds in Mid, so the forwarded
    // `<Child variant={variant}/>` must fold in Child too and its attribute be
    // removed — including a ternary and a pure-literal forward.
    const { files } = await shake(
      {
        '/App.svelte': `<script>\n  import Mid from './Mid.svelte';\n</script>\n<Mid variant="primary" />`,
        '/Mid.svelte':
          `<script>\n  import Child from './Child.svelte';\n  import Leaf from './Leaf.svelte';\n  let { variant } = $props();\n</script>\n` +
          `<Child variant={variant} />\n<Leaf k={variant === 'primary' ? 'x' : 'y'} m={'a' + 'b'} />`,
        '/Child.svelte':
          `<script>\n  let { variant = 'other' } = $props();\n</script>\n` +
          `{#if variant === 'primary'}<b>P</b>{:else}<i>o</i>{/if}`,
        '/Leaf.svelte':
          `<script>\n  let { k = 'z', m = 'z' } = $props();\n</script>\n` +
          `{#if k === 'x'}<b>X</b>{/if}{#if m === 'ab'}<b>AB</b>{/if}`,
      },
      '/App.svelte',
    );
    expect(files['/Child.svelte']).not.toMatch(/let \{ variant/);
    expect(files['/Mid.svelte']).not.toContain('variant=');
    expect(files['/Leaf.svelte']).not.toMatch(/let \{ k/);
  });

  it('propagates a deep pass-through chain past the old fixpoint cap', async () => {
    // A 14-stage forwarding chain needs more propagation rounds than the old fixed
    // cap of 10. The fixpoint bound scales with the component count, so the deepest
    // fold (S14) must reach the leaf.
    const graph: Record<string, string> = {
      '/App.svelte': `<script>\n  import S1 from './S1.svelte';\n</script>\n<S1 v="go" />\n`,
    };
    for (let k = 1; k < 14; k++) {
      graph[`/S${k}.svelte`] =
        `<script>\n  import S${k + 1} from './S${k + 1}.svelte';\n  let { v } = $props();\n</script>\n` +
        `<S${k + 1} v={v} />\n`;
    }
    graph['/S14.svelte'] =
      `<script>\n  let { v = 'stop' } = $props();\n</script>\n` +
      `{#if v === 'go'}<b>GO</b>{:else}<i>stop</i>{/if}\n`;

    const { files } = await shake(graph, '/App.svelte');
    // The fold reached the leaf: dead arm gone, prop dropped.
    expect(files['/S14.svelte']).toContain('<b>GO</b>');
    expect(files['/S14.svelte']).not.toContain('stop</i>');
    expect(files['/S14.svelte']).not.toMatch(/let \{ v/);
  });
});

describe('a program whose set of files changes', () => {
  it('is decided afresh across an edit/add/remove sequence', async () => {
    // The whole-program cascade must re-converge when the FILE SET moves, not just
    // when a file's contents do: a new caller passing a different value un-shakes a
    // child, and removing it re-shakes.
    const APP_NO_ICON = `<script>\n  import Sub from './Sub.svelte';\n</script>\n<Sub />`;
    const APP_ICON = `<script>\n  import Sub from './Sub.svelte';\n</script>\n<Sub hasIcon={true} />`;
    const APP_NO_SUB = `<script>\n  import Sub from './Sub.svelte';\n</script>\n<p>hi</p>`;
    const SUB = `<script>\n  let { hasIcon = false } = $props();\n</script>\n{#if hasIcon}<p>Icon</p>{/if}\n<p>base</p>`;
    const OTHER = `<script>\n  import Sub from './Sub.svelte';\n</script>\n<Sub hasIcon={false} />`;

    const graph: Record<string, string> = { '/App.svelte': APP_NO_ICON, '/Sub.svelte': SUB };
    // Every `.svelte` in the set is an entry, so a file reachable from nothing (an
    // orphaned `/Other.svelte`) still contributes its call sites — as in a real crawl.
    const step = async (): Promise<Shaken> =>
      shake(
        graph,
        Object.keys(graph).filter((f) => f.endsWith('.svelte')),
      );

    // init: hasIcon never passed -> folded -> Icon removed.
    expect((await step()).files['/Sub.svelte']).not.toContain('Icon');

    // edit a call site: App passes hasIcon={true} -> Sub keeps Icon.
    graph['/App.svelte'] = APP_ICON;
    expect((await step()).files['/Sub.svelte']).toContain('Icon');

    // add a file passing a different value -> {true,false} -> Sub un-shakes.
    graph['/Other.svelte'] = OTHER;
    expect((await step()).files['/Sub.svelte']).toContain('hasIcon');

    // remove it -> single `true` site -> folds again.
    delete graph['/Other.svelte'];
    expect((await step()).files['/Sub.svelte']).toContain('Icon');

    // edit a leaf's own markup.
    graph['/Sub.svelte'] = SUB.replace('<p>base</p>', '<p>BASE</p>');
    expect((await step()).files['/Sub.svelte']).toContain('BASE');

    // drop the usage entirely -> Sub left untouched.
    graph['/App.svelte'] = APP_NO_SUB;
    expect((await step()).files['/Sub.svelte']).toContain('hasIcon');
  });
});

describe('a session', () => {
  const NO_MONO = monoOptions(false);
  const open = (files: Files): { session: EngineSession; program: LoadedProgram } => {
    const { resolve, readFile } = memGraph(files);
    const graph = graphOf(Object.keys(files), resolve, readFile);
    const session = new (loadEngine().ShakeSession)();
    return { session, program: JSON.parse(session.load(JSON.stringify({ graph, preserved: [] }))) };
  };
  const shaken = (session: EngineSession, forceBail: string[] = []): Files =>
    JSON.parse(session.shake(JSON.stringify({ mono: NO_MONO, forceBail }))).changed;

  it('leaves the components it is told to alone, for one shake', () => {
    const { session } = open({
      '/App.svelte': "<script>import Sub from './Sub.svelte';</script>\n<Sub hasIcon={false} />",
      '/Sub.svelte':
        '<script>let { hasIcon = false } = $props();</script>\n{#if hasIcon}<i>x</i>{/if}\n<p>base</p>',
    });
    expect(shaken(session, ['/Sub.svelte'])).toEqual({});
    expect(shaken(session)['/Sub.svelte']).not.toContain('hasIcon');
  });

  it('keeps what a component it cannot parse may use', () => {
    // svelte/compiler takes the number, the engine does not.
    const { session, program } = open({
      '/App.svelte': `<script>import W from './W.svelte';</script><W on={1e999} />`,
      '/W.svelte': `<script>let { on } = $props();</script>{#if on === 1}ON{/if}`,
    });
    expect(program.unparsed).toEqual(['/App.svelte']);
    expect(program.escaped).toEqual(['/W.svelte']);
    expect(shaken(session)).toEqual({});
  });

  // Running out of stack aborts the process, so a deeper AST must be refused up front.  In
  // WebAssembly it throws, before or after the engine can tell.
  it.each([
    ['markup', '<div>'.repeat(5_000) + '</div>'.repeat(5_000)],
    ['an expression', `<p>{${Array(5_000).fill('a').join('+')}}</p>`],
  ])('does not parse %s nested too deeply to walk', (_what, code) => {
    const facts = {
      imports: [],
      untrackedSources: [],
      memberTags: [],
      namespaceValueUses: [],
      hasHiddenCallers: false,
    };
    const base = { id: '/Deep.svelte', kind: 'svelte', entry: false, live: true };
    const module = { ...base, code, facts, imports: [], resolved: {} };
    const input = JSON.stringify({
      graph: { environments: [{ modules: [module] }] },
      preserved: [],
    });
    const session = new (loadEngine().ShakeSession)();
    if (TESTS_WASM) {
      expect(() => session.load(input)).toThrow(RangeError);
      return;
    }
    expect(JSON.parse(session.load(input)).unparsed).toEqual(['/Deep.svelte']);
  });

  it('shakes a component whose AST nests hundreds of levels', () => {
    const sum = Array(400).fill('a').join('+');
    const { session } = open({
      '/App.svelte': "<script>import C from './C.svelte';</script><C a={Math.random()} />",
      '/C.svelte': `<script>let { a, b = 1 } = $props();</script><p>{${sum}}</p>{#if b === 2}gone{/if}`,
    });
    const code = shaken(session)['/C.svelte'];
    expect(code).toContain(sum);
    expect(code).not.toContain('gone');
  });
});
