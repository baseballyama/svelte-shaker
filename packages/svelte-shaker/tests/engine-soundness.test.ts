import { afterAll, describe, expect, it } from 'vitest';
import {
  buildAnalyzeInput,
  svelteShakerWithMono,
  type MonomorphizeOptions,
  type Parse,
} from '../src/index';
import { shakeInputNative } from '../src/native-engine';
import { tryLoadRsvelteOwnSize, tryLoadRsvelteParser } from '../src/rsvelte-parse';
import { assertCompiles, cleanTmp, renderGraphHtml } from './diff';
import { memGraph } from './mem-graph';
import { loadNativeAddon } from './native-addon';

// Every way the engine once removed (or rewrote) code the program still needed.  Each
// case renders the unshaken program and the shaken one and compares the HTML, on both
// engines, and names something that DOES fold next to the hazard — so a case cannot
// pass by shaking nothing.  Where the HTML of a first render cannot show the bug (a
// write on click, a transition, a stylesheet), the case asserts on the emitted source.

afterAll(() => cleanTmp());

type Files = Record<string, string>;

const native = loadNativeAddon<Parameters<typeof shakeInputNative>[0]>();
const ownSize = tryLoadRsvelteOwnSize()!;
const rsvelteParse = tryLoadRsvelteParser()!;

interface Shaken {
  files: Files;
  /** Specialized copies, keyed by the specifier their owner imports. */
  variants: Files;
}

interface Case {
  /** Written without the leading `/` every id has. */
  files: Files;
  /** Text the shake must have removed from the program: proof that it did shake. */
  gone: string[];
  /** Text that must still be in the named file. */
  kept?: Record<string, string[]>;
  mono?: boolean;
  check?: (out: Shaken) => void;
}

const comp = (script: string, markup: string, lang = ''): string =>
  `<script${lang}>\n  ${script}\n</script>\n\n${markup}\n`;
const TS = ' lang="ts"';
const IMPORT = `import Widget from './Widget.svelte';`;
/** A branch no case ever takes: every widget carries one, and it must always go. */
const DEAD = `{#if dead}<s>DEAD</s>{/if}`;
const app = (markup: string, script = ''): string => comp(`${IMPORT} ${script}`, markup);
const WIDGET = comp(
  `let { mode = 'off', dead = false } = $props();`,
  `{#if mode === 'on'}<b>ON</b>{:else}<i>OFF:{mode}</i>{/if}${DEAD}`,
);
const DEFAULT_ON = comp(
  `let { mode = 'on', dead = false } = $props();`,
  `{#if mode === 'on'}<b>ON</b>{:else}<i>OFF:{mode}</i>{/if}${DEAD}`,
);
const HEAVY = `<div>HEAVY</div>${'<p>enough markup to be worth a specialized copy</p>'.repeat(3)}\n`;
const CORRELATED = `{#if a === 1 && b === 1}<Heavy/>{/if}`;
const PAIR = `<Widget a={0} b={1}/><Widget a={1} b={0}/>`;

const variantSpecifier = (id: string): string => id.replace(/::v(\d+)$/, '?shaker_variant=$1');

async function shakeJs(files: Files, mono: MonomorphizeOptions, parse?: Parse): Promise<Shaken> {
  const { resolve, readFile } = memGraph(files);
  const out = await svelteShakerWithMono(
    '/App.svelte',
    resolve,
    readFile,
    mono,
    variantSpecifier,
    parse,
    undefined,
    ownSize,
  );
  const variants = [...out.mono.variants.values()].map((v) => [variantSpecifier(v.id), v.code]);
  return { files: out.files, variants: Object.fromEntries(variants) as Files };
}

async function shakeNative(files: Files, mono: MonomorphizeOptions): Promise<Shaken> {
  const { resolve, readFile } = memGraph(files);
  const input = await buildAnalyzeInput('/App.svelte', resolve, readFile);
  const out = shakeInputNative(native!, input, mono);
  return { files: out.files, variants: Object.fromEntries(out.variants) };
}

/** Render `/App.svelte`, with every specialized copy laid out as a component of its own. */
async function html({ files, variants }: Shaken): Promise<string> {
  const flat: Files = {};
  const nameOf = (spec: string): string =>
    `.${spec.replace(/^(.*)\.svelte\?shaker_variant=(\d+)$/, '$1_v$2.svelte')}`;
  for (const [id, code] of Object.entries({ ...files, ...variants })) {
    flat[nameOf(id)] = Object.keys(variants).reduce(
      (text, spec) => text.replaceAll(JSON.stringify(spec), JSON.stringify(nameOf(spec))),
      code,
    );
  }
  const { './App.svelte': source, ...deps } = flat;
  return renderGraphHtml({ specifier: './App.svelte', source: source! }, deps, {});
}

function verify(cases: Record<string, Case>): void {
  for (const [name, { files, gone, kept = {}, mono = false, check }] of Object.entries(cases)) {
    const input = Object.fromEntries(Object.entries(files).map(([id, c]) => [`/${id}`, c]));
    const options: MonomorphizeOptions = { enabled: mono, maxVariants: 8, minSavings: 0 };

    it(name, async () => {
      const out = await shakeJs(input, options);
      for (const [id, code] of Object.entries({ ...out.files, ...out.variants })) {
        assertCompiles(code, id);
      }
      // The oracle renders `.svelte` files only; a barrel case asserts on the source.
      if (Object.keys(input).every((id) => id.endsWith('.svelte')))
        expect(await html(out)).toBe(await html({ files: input, variants: {} }));
      // Specialized copies replace the component they came from.
      const specialized = Object.keys(out.variants).map((spec) => spec.split('?')[0]);
      const live = Object.entries(out.files).filter(([id]) => !specialized.includes(id));
      const program = [...live.map(([, c]) => c), ...Object.values(out.variants)].join('\n');
      for (const text of gone) expect(program).not.toContain(text);
      for (const [id, texts] of Object.entries(kept)) {
        for (const text of texts) expect(out.files[`/${id}`]).toContain(text);
      }
      check?.(out);
      expect(await shakeJs(input, options, rsvelteParse)).toEqual(out);
    });

    it.skipIf(!native)(`${name} (native)`, async () => {
      expect(await shakeNative(input, options)).toEqual(await shakeJs(input, options));
    });
  }
}

describe('an explicit undefined runs the default', () => {
  verify({
    'written at the call site': {
      files: { 'App.svelte': app(`<Widget mode={undefined}/>`), 'Widget.svelte': DEFAULT_ON },
      gone: ['DEAD', 'OFF:'],
    },
    'null does not': {
      files: { 'App.svelte': app(`<Widget mode={null}/>`), 'Widget.svelte': DEFAULT_ON },
      gone: ['DEAD', '<b>ON'],
    },
    'forwarded from an optional prop nobody passes': {
      files: {
        'App.svelte': comp(`import Wrap from './Wrap.svelte';`, `<Wrap/>`),
        'Wrap.svelte': comp(`${IMPORT} let { mode } = $props();`, `<Widget {mode}/>`),
        'Widget.svelte': DEFAULT_ON,
      },
      gone: ['DEAD', 'OFF:'],
    },
    'as one member of a forwarded value set': {
      files: {
        'App.svelte': comp(
          `import Wrap from './Wrap.svelte';`,
          `<Wrap mode="a"/><Wrap mode={undefined}/>`,
        ),
        'Wrap.svelte': comp(`${IMPORT} let { mode } = $props();`, `<Widget {mode}/>`),
        'Widget.svelte': comp(
          `let { mode = 'c', dead = false } = $props();`,
          `{#if mode === 'c'}C{:else if mode === 'a'}A{:else if mode === 'z'}NEVER{:else}ELSE{/if}${DEAD}`,
        ),
      },
      gone: ['DEAD', 'NEVER', 'ELSE'],
    },
    'a forwarded set that collapses onto the default does not leak into ...rest': {
      files: {
        'App.svelte': comp(
          `import Wrap from './Wrap.svelte';`,
          `<Wrap mode="on"/><Wrap mode={undefined}/>`,
        ),
        'Wrap.svelte': comp(`${IMPORT} let { mode } = $props();`, `<Widget {mode}/>`),
        'Widget.svelte': comp(
          `let { mode = 'on', dead = false, ...rest } = $props();`,
          `<p {...rest}>{#if mode === 'on'}ON{:else}OFF{/if}</p>${DEAD}`,
        ),
      },
      gone: ['DEAD', 'OFF'],
    },
    'in a spread object': {
      files: {
        'App.svelte': app(`<Widget {...{ mode: undefined }}/>`),
        'Widget.svelte': DEFAULT_ON,
      },
      gone: ['DEAD', 'OFF:'],
    },
    'from a conditional the owner settles': {
      files: {
        'App.svelte': comp(`import Wrap from './Wrap.svelte';`, `<Wrap/>`),
        'Wrap.svelte': comp(
          `${IMPORT} let { dense = false } = $props();`,
          `<Widget mode={dense ? 'x' : undefined}/>`,
        ),
        'Widget.svelte': DEFAULT_ON,
      },
      gone: ['DEAD', 'OFF:', 'dense'],
    },
    'of a default that is not a literal': {
      files: {
        'App.svelte': app(`<Widget id={undefined}/>`),
        'Widget.svelte': comp(
          `const make = () => 'made'; let { id = make(), dead = false } = $props();`,
          `<p>{id}</p>${DEAD}`,
        ),
      },
      gone: ['DEAD'],
    },
    'of a $bindable default': {
      files: {
        'App.svelte': app(`<Widget id={undefined}/>`),
        'Widget.svelte': comp(
          `let { id = $bindable('made'), dead = false } = $props();`,
          `<p>{id}</p>${DEAD}`,
        ),
      },
      gone: ['DEAD'],
    },
    'frozen into a specialized copy': {
      mono: true,
      files: {
        'App.svelte': app(
          `<Widget a={0} b={1} {...{ c: undefined }}/><Widget a={1} b={0} {...{ c: 'z' }}/>`,
        ),
        'Heavy.svelte': HEAVY,
        'Widget.svelte': comp(
          `import Heavy from './Heavy.svelte'; let { a, b, c = 'default' } = $props();`,
          `${CORRELATED}<p>{c}</p>`,
        ),
      },
      gone: ['<Heavy'],
      check: (out) => expect(Object.keys(out.variants)).toHaveLength(2),
    },
    'and a negative zero, which has no source form, stays': {
      files: {
        'App.svelte': app(`<Widget n={-0}/>`),
        'Widget.svelte': comp(`let { n = 1, dead = false } = $props();`, `<p>{1 / n}</p>${DEAD}`),
      },
      gone: ['DEAD'],
    },
  });
});

describe('a name that is not a read', () => {
  verify({
    'class members': {
      files: {
        'App.svelte': app(`<Widget/>`),
        'Widget.svelte': comp(
          `let { open = false, size = 'md', dead = false } = $props();
  class S { open = $state(7); static size = 5; size() { return 'M'; } get dead() { return 'no'; } }
  const s = new S();`,
          `{#if open}OPEN{/if}<p>{size}|{s.open}|{S.size}|{s.size()}|{s.dead}</p>${DEAD}`,
        ),
      },
      gone: ['DEAD', 'OPEN'],
      kept: { 'Widget.svelte': ['open = $state(7)', 'static size = 5', 'get dead()'] },
    },
    'class members in a template expression': {
      files: {
        'App.svelte': app(`<Widget/>`),
        'Widget.svelte': comp(
          `let { size = 'md', dead = false } = $props();`,
          `{size}|{new (class { size = 5 })().size}${DEAD}`,
        ),
      },
      gone: ['DEAD', '{size}'],
    },
    'a computed class member still is one': {
      files: {
        'App.svelte': app(`<Widget/>`),
        'Widget.svelte': comp(
          `let { size = 'md', dead = false } = $props(); class S { [size] = 5; }`,
          `{new S().md}${DEAD}`,
        ),
      },
      gone: ['DEAD', '[size]'],
    },
    labels: {
      files: {
        'App.svelte': app(`<Widget/>`),
        'Widget.svelte': comp(
          `let { mode = 'off', dead = false } = $props(); let out = '';
  mode: for (const n of [1, 2]) { for (;;) { out += n; if (n === 1) continue mode; break mode; } }`,
          `<p>{out}{mode}</p>${DEAD}`,
        ),
      },
      gone: ['DEAD', '{mode}'],
      kept: { 'Widget.svelte': ['mode: for', 'continue mode', 'break mode'] },
    },
    'new.target': {
      files: {
        'App.svelte': app(`<Widget/>`),
        'Widget.svelte': comp(
          `let { target = 'x', dead = false } = $props(); function F() { this.ok = new.target === F; }`,
          `<p>{target}{new F().ok}</p>${DEAD}`,
        ),
      },
      gone: ['DEAD', '{target}'],
    },
    'a type': {
      files: {
        'App.svelte': app(`<Widget/>`),
        'Widget.svelte': comp(
          `let { mode = 'off', dead = false }: { mode?: string; dead?: boolean } = $props();
  type Pick = (mode: string) => void; abstract class A { abstract mode(): number }
  const pick = undefined as Pick | undefined;`,
          `<p>{mode}{typeof pick}</p>${DEAD}`,
          TS,
        ),
      },
      gone: ['DEAD', '{mode}'],
      kept: { 'Widget.svelte': ['(mode: string)', 'abstract mode(): number'] },
    },
  });
});

/** A widget whose `mode` is bound again by `script` / `markup`, which print `inner`. */
const rebinds = (script: string, markup: string, gone: string[] = []): Case => ({
  files: {
    'App.svelte': app(`<Widget/>`),
    'Widget.svelte': comp(
      `let { mode = 'off', dead = false, other = 'folds' } = $props(); ${script}`,
      `<p>{mode}{other}</p>${markup}${DEAD}`,
    ),
  },
  gone: ['DEAD', '{other}', ...gone],
});

describe('a name bound again', () => {
  verify({
    'by a destructured variable': rebinds(
      `const f = () => { const { x: mode, ...r } = { x: 'inner' }; return mode; };`,
      `{f()}`,
    ),
    'by an array pattern': rebinds(
      `const f = () => { let [mode] = ['inner']; return mode; };`,
      `{f()}`,
    ),
    'by a nested class': rebinds(
      `const f = () => { class mode { static v = 'inner'; } return mode.v; };`,
      `{f()}`,
    ),
    'by a class expression': rebinds(
      `const C = class mode { static v = 'inner'; static get() { return mode.v; } };`,
      `{C.get()}`,
    ),
    'by a function expression': rebinds(
      `const f = function mode(n) { return n ? 'inner' : mode(1); };`,
      `{f(0)}`,
    ),
    'by a catch parameter': rebinds(
      `const f = () => { try { throw 'inner'; } catch (mode) { return mode; } };`,
      `{f()}`,
    ),
    'by a destructured catch parameter': rebinds(
      `const f = () => { try { throw { mode: 'inner' }; } catch ({ mode }) { return mode; } };`,
      `{f()}`,
    ),
    'by a loop head': rebinds(
      `const f = () => { for (const { mode } of [{ mode: 'inner' }]) return mode; };`,
      `{f()}`,
    ),
    'by a parameter in a template expression': rebinds('', `{['inner'].map((mode) => mode)}`),
    'by a variable in a template expression': rebinds(
      '',
      `{(() => { const { mode } = { mode: 'inner' }; return mode; })()}`,
    ),
    'by a class in a template expression': rebinds(
      '',
      `{(() => { class mode { static v = 'inner' } return mode.v; })()}`,
    ),
    'by a catch parameter in a template expression': rebinds(
      '',
      `{(() => { try { throw 'inner'; } catch (mode) { return mode; } })()}`,
    ),
    'by a declaration tag': rebinds(
      '',
      `{#each [1] as _}{const mode = 'on'}{#if mode === 'on'}ON{:else}OFF{/if}{/each}`,
    ),
    'by a destructuring {let} tag': rebinds(
      '',
      `{#each [1] as _}{let { m: mode } = $state({ m: 'on' })}{#if mode === 'on'}ON{:else}OFF{/if}{/each}`,
    ),
    'by a let: directive with an alias': {
      files: {
        'App.svelte': app(`<Widget/>`),
        'Slotted.svelte': `<slot item="inner" />\n`,
        'Widget.svelte': comp(
          `import Slotted from './Slotted.svelte'; let { mode = 'off', dead = false } = $props();`,
          `<p>{mode}</p><Slotted let:item={mode}>{mode}</Slotted>${DEAD}`,
        ),
      },
      gone: ['DEAD'],
    },
    'narrowed, by a declaration tag': {
      files: {
        'App.svelte': app(`<Widget mode="a"/><Widget mode="b"/>`),
        'Widget.svelte': comp(
          `let { mode, dead = false } = $props();`,
          `<p>{mode}</p>{#each [1] as _}{const mode = 'on'}{#if mode === 'on'}ON{:else}OFF{/if}{/each}${DEAD}`,
        ),
      },
      gone: ['DEAD'],
    },
    'when it is the tag of a component': {
      files: {
        'App.svelte': comp(
          `${IMPORT} import Other from './Other.svelte'; import Folds from './Folds.svelte'; const list = [Other];`,
          `<Widget/><Folds/>{#each list as Widget}<Widget extra="kept" mode="on"/>{/each}`,
        ),
        'Other.svelte': comp(
          `let { extra = 'LOST', mode = 'LOST' } = $props();`,
          `<p>{extra}{mode}</p>`,
        ),
        'Folds.svelte': comp(`let { dead = false } = $props();`, DEAD),
        'Widget.svelte': comp(`let { mode = 'off' } = $props();`, `<p>{mode}</p>`),
      },
      gone: ['DEAD'],
    },
    'by a prop that hides a module constant': {
      files: {
        'App.svelte': comp(
          `import Mid from './Mid.svelte'; const x = { mode: 'on' };`,
          `<Mid {...x}/>`,
        ),
        'Mid.svelte': `<script module>\n  const mode = 'off';\n</script>\n\n${comp(
          `${IMPORT} let { mode = 'off' } = $props();`,
          `<Widget {mode}/>`,
        )}`,
        'Widget.svelte': WIDGET,
      },
      gone: ['DEAD'],
    },
  });
});

/** `mode` starts 'off' in the owner, which writes it with `script` / `markup`. */
const writes = (script: string, markup: string, lang = ''): Case => ({
  files: {
    'App.svelte': comp(
      `${IMPORT} import Set from './Set.svelte'; let mode = $state('off'); ${script}`,
      `${markup}<Widget {mode}/>`,
      lang,
    ),
    'Set.svelte': comp(
      `let { value = $bindable() } = $props();`,
      `<button onclick={() => (value = 'on')}>set</button>`,
    ),
    'Widget.svelte': WIDGET,
  },
  gone: ['DEAD'],
  kept: { 'App.svelte': ['<Widget {mode}/>'], 'Widget.svelte': ['<b>ON</b>'] },
});

describe('a write', () => {
  verify({
    'through bind:': writes('', `<Set bind:value={mode}/>`),
    'through bind: and !': writes('', `<Set bind:value={mode!}/>`, TS),
    'through bind: and as': writes('', `<Set bind:value={mode as string}/>`, TS),
    'through bind: and satisfies': writes('', `<Set bind:value={mode satisfies string}/>`, TS),
    'by for...of': writes(`for (mode of ['x', 'on']) {}`, ''),
    'by for...in': writes(`for (mode in { on: 1 }) {}`, ''),
    'by a pattern in for...of': writes(`for ({ mode } of [{ mode: 'on' }]) {}`, ''),
    'by for...of in the template': writes(
      '',
      `<button onclick={() => { for (mode of ['on']); }}>x</button>`,
    ),
    'by for...of in the module script': {
      files: {
        'App.svelte': `<script module>\n  let mode = 'off';\n  for (mode of ['on']) {}\n</script>\n${app(`<Widget {mode}/>`)}`,
        'Widget.svelte': WIDGET,
      },
      gone: ['DEAD'],
    },
    'to the prop itself': {
      files: {
        'App.svelte': app(`<Widget/>`),
        'Widget.svelte': comp(
          `let { mode = 'off', dead = false } = $props(); for ([mode] of [['on']]) {}`,
          `{#if mode === 'on'}ON{:else}OFF{/if}${DEAD}`,
        ),
      },
      gone: ['DEAD'],
    },
  });
});

describe('an export of the instance', () => {
  verify({
    'of a prop': {
      files: {
        'App.svelte': app(`<Widget/>`),
        'Widget.svelte': comp(
          `let { mode = 'off', dead = false } = $props(); export { mode };`,
          `<p>{mode}</p>${DEAD}`,
        ),
      },
      gone: ['DEAD'],
      kept: { 'Widget.svelte': [`mode = 'off'`, 'export { mode }'] },
    },
    'of a prop under another name, unread by the component': {
      files: {
        'App.svelte': app(`<Widget mode={Math.max(1, 2)}/>`),
        'Widget.svelte': comp(
          `let { mode, dead = false } = $props(); export { mode as current };`,
          `<p>x</p>${DEAD}`,
        ),
      },
      gone: ['DEAD'],
      kept: { 'Widget.svelte': ['{ mode }'], 'App.svelte': ['mode={'] },
    },
    'of a component': {
      files: {
        'App.svelte': comp(
          `${IMPORT} import Other from './Other.svelte'; let o = $state();`,
          `<Widget/><Other bind:this={o}/>{#if o}<o.Inner mode="on"/>{/if}`,
        ),
        'Other.svelte': comp(
          `import W from './Widget.svelte'; let { dead = false } = $props(); export { W as Inner };`,
          `o${DEAD}`,
        ),
        'Widget.svelte': comp(
          `let { mode = 'off' } = $props();`,
          `{#if mode === 'on'}ON{:else}OFF{/if}`,
        ),
      },
      gone: ['DEAD'],
      kept: { 'Widget.svelte': [`{#if mode === 'on'}ON`] },
    },
  });
});

describe('an {#if} whose arm always renders', () => {
  const widget = (markup: string, script = ''): Case['files'] => ({
    'App.svelte': app(`<Widget/>`),
    'Widget.svelte': comp(
      `${script} let { on = true, n = 3, dead = false } = $props();`,
      `${markup}${DEAD}`,
    ),
  });
  verify({
    'is unwrapped when nothing depends on it': {
      files: widget(`{#if on}<p>{n}</p>{/if}`),
      gone: ['DEAD', '{#if', '{n}'],
    },
    'keeps the scope of {@const}': {
      files: widget(`{#if on}{@const x = Math.max(n, 1)}<p>{x}</p>{:else}<u>GONE</u>{/if}`),
      gone: ['DEAD', 'GONE', '{#if on}', 'on = true', 'n = 3'],
      kept: { 'Widget.svelte': ['{#if true}{@const x = Math.max(3, 1)}<p>{x}</p>{/if}'] },
    },
    'keeps the scope of {@const} inside an element': {
      files: widget(
        `<div>{#if on}{@const x = 'inner'}<p>{x}</p>{/if}<p>{x}</p></div>`,
        `const x = 'outer';`,
      ),
      gone: ['DEAD', '{#if on}'],
    },
    'keeps the scope of a declaration tag': {
      files: widget(
        `<div>{#if on}{const x = 'inner'}<p>{x}</p>{/if}<p>{x}</p></div>`,
        `const x = 'outer';`,
      ),
      gone: ['DEAD', '{#if on}'],
    },
    'keeps the scope of a snippet': {
      files: widget(
        `{#snippet s()}outer{/snippet}<div>{#if on}{#snippet s()}inner{/snippet}{@render s()}{/if}{@render s()}</div>`,
      ),
      gone: ['DEAD', '{#if on}'],
    },
    'does not turn a snippet into a component prop': {
      files: {
        ...widget(
          `<Box>{#if on}{#snippet s()}inner{/snippet}{@render s()}{/if}</Box>`,
          `import Box from './Box.svelte';`,
        ),
        'Box.svelte': comp(
          `let { children, s } = $props();`,
          `[{@render children?.()}|{s ? 'HAS-S' : 'NO-S'}]`,
        ),
      },
      gone: ['DEAD', '{#if on}'],
    },
    'keeps the scope of an {:else} that narrowing settles': {
      files: {
        'App.svelte': app(`<Widget v="b"/><Widget v="c"/>`),
        'Widget.svelte': comp(
          `let { v, dead = false } = $props();`,
          `{#if v === 'a'}{@const x = v + 1}A{x}{:else}{@const x = v + 2}B{x}{/if}${DEAD}`,
        ),
      },
      gone: ['DEAD', 'A{x}'],
      kept: { 'Widget.svelte': ['{#if true}{@const x = v + 2}B{x}{/if}'] },
    },
    'keeps when a local transition plays': {
      files: widget(
        `<div>{#if on}<p transition:fade>{n}</p>{/if}</div><div>{#if on}<section><p in:fade>x</p></section>{/if}</div>`,
        `import { fade } from 'svelte/transition';`,
      ),
      gone: ['DEAD', '{#if on}'],
      kept: {
        'Widget.svelte': [
          '{#if true}<p transition:fade>{3}</p>{/if}',
          '{#if true}<section><p in:fade>x</p></section>{/if}',
        ],
      },
    },
    'is unwrapped around a transition it does not control': {
      files: widget(
        `<div>{#if on}<p transition:fade|global>x</p>{/if}</div><div>{#if on}{#key n}<p out:fade>x</p>{/key}{/if}</div>`,
        `import { fade } from 'svelte/transition';`,
      ),
      gone: ['DEAD', '{#if'],
    },
  });
});

describe('an {#if} whose arm always renders something with a local transition', () => {
  const FADE = `import { fade } from 'svelte/transition';`;
  const LEAF = comp(FADE, `<p in:fade>x</p>`);
  /** `Mid` unwraps, or keeps, the block around `arm`. */
  const around = (arm: string, files: Files, script = '', props = ''): Files => ({
    'App.svelte': comp(`import Mid from './Mid.svelte';`, `<Mid/>`),
    'Mid.svelte': comp(
      `${script} let { on = true, dead = false${props} } = $props();`,
      `{#if on}${arm}{/if}${DEAD}`,
    ),
    ...files,
  });
  const LEAF_IMPORT = `import Leaf from './Leaf.svelte';`;
  const keeps = (arm: string, files: Files, script = '', props = ''): Case => ({
    files: around(arm, files, script, props),
    gone: ['DEAD', '{#if on}'],
    kept: { 'Mid.svelte': [`{#if true}${arm}{/if}`] },
  });
  const unwraps = (arm: string, files: Files, script = '', props = ''): Case => ({
    files: around(arm, files, script, props),
    gone: ['DEAD', '{#if'],
    kept: { 'Mid.svelte': [arm] },
  });
  verify({
    'keeps the block around a child component': keeps(
      `<Leaf/>`,
      { 'Leaf.svelte': LEAF },
      LEAF_IMPORT,
    ),
    'keeps the block around a grandchild': keeps(
      `<div><Outer/></div>`,
      { 'Outer.svelte': comp(LEAF_IMPORT, `<Leaf/>`), 'Leaf.svelte': LEAF },
      `import Outer from './Outer.svelte';`,
    ),
    'keeps the block around {@render children()}': {
      ...keeps(`{@render children()}`, {}, '', ', children'),
      files: {
        ...around(`{@render children()}`, {}, '', ', children'),
        'App.svelte': comp(
          `import Mid from './Mid.svelte'; ${FADE}`,
          `<Mid><p in:fade>x</p></Mid>`,
        ),
      },
    },
    'keeps the block around a snippet': {
      files: {
        'App.svelte': app(`<Widget/>`),
        'Widget.svelte': comp(
          `${FADE} let { on = true, dead = false } = $props();`,
          `{#snippet s()}<p in:fade>x</p>{/snippet}{#if on}{@render s()}{/if}${DEAD}`,
        ),
      },
      gone: ['DEAD', '{#if on}'],
      kept: { 'Widget.svelte': ['{#if true}{@render s()}{/if}'] },
    },
    'keeps the block around a <slot>': {
      ...keeps(`<slot></slot>`, {}),
      files: {
        ...around(`<slot></slot>`, {}),
        'App.svelte': comp(
          `import Mid from './Mid.svelte'; ${FADE}`,
          `<Mid><p in:fade>x</p></Mid>`,
        ),
      },
    },
    'keeps the block around <svelte:component>': keeps(
      `<svelte:component this={Leaf}/>`,
      { 'Leaf.svelte': LEAF },
      LEAF_IMPORT,
    ),
    'keeps the block around a <svelte:component> that may come from anywhere': keeps(
      `<svelte:component this={Unseen}/>`,
      { 'unseen.js': 'export default () => {};' },
      `import Unseen from './unseen.js';`,
    ),
    'unwraps elsewhere when a <svelte:component> renders none': {
      files: {
        'App.svelte': comp(
          `import Mid from './Mid.svelte'; import Leaf from './Leaf.svelte'; const Any = Leaf;`,
          `<Mid/><svelte:component this={Any}/>`,
        ),
        'Mid.svelte': comp(
          `${LEAF_IMPORT} let { on = true, dead = false } = $props();`,
          `{#if on}<Leaf/>{/if}${DEAD}`,
        ),
        'Leaf.svelte': comp('', `<p>x</p>`),
      },
      gone: ['DEAD', '{#if'],
    },
    'keeps the block in a specialized copy': {
      mono: true,
      files: {
        'App.svelte': app(PAIR),
        'Heavy.svelte': HEAVY,
        'Leaf.svelte': LEAF,
        'Widget.svelte': comp(
          `${LEAF_IMPORT} import Heavy from './Heavy.svelte'; let { a, b } = $props();`,
          `${CORRELATED}{#if a + b === 1}<Leaf/>{/if}`,
        ),
      },
      gone: ['<Heavy', 'a + b'],
      check: ({ variants }) => {
        expect(Object.keys(variants).length).toBeGreaterThan(0);
        for (const code of Object.values(variants))
          expect(code).toContain('{#if true}<Leaf/>{/if}');
      },
    },
    'unwraps when no component has one': unwraps(
      `<Leaf/>`,
      { 'Leaf.svelte': comp('', `<p>x</p>`) },
      LEAF_IMPORT,
    ),
    'unwraps when every transition is global': unwraps(
      `<Leaf/>`,
      { 'Leaf.svelte': comp(FADE, `<p in:fade|global>x</p>`) },
      LEAF_IMPORT,
    ),
    'unwraps when a block inside the arm owns it': unwraps(
      `{#key 1}<Leaf/>{/key}`,
      { 'Leaf.svelte': LEAF },
      LEAF_IMPORT,
    ),
    'keeps the block around a component whose source is not in the graph': keeps(
      `<Unseen/>`,
      { 'unseen.js': 'export default () => {};' },
      `import Unseen from './unseen.js';`,
    ),
    'keeps the block around a child that renders one': keeps(
      `<Leaf/>`,
      {
        'Leaf.svelte': comp(`import Unseen from './unseen.js';`, `<Unseen/>`),
        'unseen.js': 'export default () => {};',
      },
      LEAF_IMPORT,
    ),
  });
});

describe("a component's children", () => {
  const boxed = (markup: string, gone: string[] = []): Case => ({
    files: {
      'App.svelte': app(`<Widget/>`),
      'Box.svelte': comp(
        `let { children } = $props();`,
        `{#if children}[HAS{@render children()}]{:else}[NONE]{/if}`,
      ),
      'Widget.svelte': comp(
        `import Box from './Box.svelte'; let { on = false, dead = false } = $props(); const Any = Box;`,
        `${markup}${DEAD}`,
      ),
    },
    gone: ['DEAD', 'GONE', '{#if on}', ...gone],
  });
  verify({
    'survive the removal of their only node': boxed(`<Box>{#if on}GONE{/if}</Box>`),
    'survive an arm that renders nothing': boxed(`<Box>{#if on}GONE{:else} {/if}</Box>`),
    'survive an arm that holds a comment': boxed(`<Box>{#if on}GONE{:else}<!-- c -->{/if}</Box>`),
    'survive next to what does not count as content': boxed(
      `<Box>\n  <!-- c -->\n  {#if on}GONE{/if}\n  {#if on}GONE{/if}\n</Box>`,
    ),
    'of <svelte:component>': boxed(
      `<svelte:component this={Any}>{#if on}GONE{/if}</svelte:component>`,
    ),
    'survive an arm that holds {@debug}': {
      ...boxed(`<Box>{#if on}GONE{:else}{@debug Any}{/if}</Box>`),
      kept: { 'Widget.svelte': ['{@debug Any}'] },
    },
    'need no placeholder next to real content': boxed(`<Box>{#if on}GONE{/if}<p>x</p></Box>`, [
      '{#if false}',
    ]),
    'of a snippet passed next to them': {
      files: {
        'App.svelte': app(`<Widget/>`),
        'Box.svelte': comp(
          `let { children, foot } = $props();`,
          `{@render foot()}{#if children}[HAS]{:else}[NONE]{/if}`,
        ),
        'Widget.svelte': comp(
          `import Box from './Box.svelte'; let { on = false } = $props();`,
          `<Box>{#if on}GONE{/if}{#snippet foot()}F{/snippet}</Box>`,
        ),
      },
      gone: ['GONE'],
    },
    'next to a named slot': {
      files: {
        'App.svelte': app(`<Widget/>`),
        'Box.svelte': `<slot name="x" />{#if $$slots.default}[HAS]{:else}[NONE]{/if}\n`,
        'Widget.svelte': comp(
          `import Box from './Box.svelte'; let { on = false } = $props();`,
          `<Box>{#if on}GONE{/if}<b slot="x">X</b></Box>`,
        ),
      },
      gone: ['GONE'],
    },
  });
});

describe('a folded conditional', () => {
  verify({
    'keeps a sequence one argument': {
      files: {
        'App.svelte': app(`<Widget/>`),
        'Widget.svelte': comp(
          `let { on = true } = $props(); const f = (...a) => a.join('-'); let n = 0;`,
          `<p>{f(on ? (n, 2) : 3)}</p>`,
        ),
      },
      gone: ['on ?'],
      kept: { 'Widget.svelte': ['f((n, 2))'] },
    },
    'keeps an object the body of an arrow function': {
      files: {
        'App.svelte': app(`<Widget/>`),
        'Widget.svelte': comp(
          `let { on = true } = $props(); const f = (g) => JSON.stringify(g());`,
          `<p>{f(() => on ? { a: 1 } : 3)}</p>`,
        ),
      },
      gone: ['on ?'],
    },
  });
});

describe('a class rule', () => {
  const STYLE = `<style>\n  .btn { color: red }\n  .open { color: pink }\n</style>\n`;
  const styled = (script: string, markup: string): Files => ({
    'App.svelte': app(`<Widget/>`),
    'Widget.svelte': `${comp(`let { size = 'md', dead = false } = $props(); ${script}`, `${markup}${DEAD}`)}${STYLE}`,
  });
  /** The whole widget must be left alone, so what folds here is a second component. */
  const bails = (script: string, markup: string): Case => {
    const files: Files = {
      ...styled(script, markup),
      'App.svelte': app(`<Widget/><Folds/>`, `import Folds from './Folds.svelte';`),
      'Folds.svelte': comp(`let { off = false } = $props();`, `{#if off}GONE{/if}`),
    };
    return {
      files,
      gone: ['GONE'],
      check: (out) => expect(out.files['/Widget.svelte']).toBe(files['Widget.svelte']),
    };
  };
  verify({
    'goes when nothing can produce the class': {
      files: styled(
        `let el; $effect(() => { el.focus(); });`,
        `<p bind:this={el} class="btn">x</p>`,
      ),
      gone: ['DEAD', '.open'],
      kept: { 'Widget.svelte': ['.btn'] },
    },
    'stays next to an action': {
      files: styled(`const act = () => {};`, `<p use:act class="btn {size}">x</p>`),
      gone: ['DEAD', '{size}'],
      kept: { 'Widget.svelte': ['.open'] },
    },
    'stays next to an attachment': {
      files: styled(`const act = () => {};`, `<p {@attach act} class="btn {size}">x</p>`),
      gone: ['DEAD', '{size}'],
      kept: { 'Widget.svelte': ['.open'] },
    },
    'goes when the action does': {
      files: styled(`const act = () => {};`, `<p class="btn">x</p>{#if dead}<p use:act>x</p>{/if}`),
      gone: ['DEAD', '.open'],
    },
    'stays, unfolded, next to classList': bails(
      `let el; $effect(() => { el.classList.add('open'); });`,
      `<p bind:this={el} class="btn {size}">x</p>`,
    ),
    'stays, unfolded, next to className in the template': bails(
      '',
      `<p data-state={size} onclick={(e) => (e.currentTarget.className = 'open')}>x</p>`,
    ),
    'stays, unfolded, next to dataset': bails(
      `let el; $effect(() => { el.dataset.state = 'open'; });`,
      `<p bind:this={el} data-state={size}>x</p>`,
    ),
    'stays, unfolded, next to a destructured member': bails(
      `let el; $effect(() => { const { classList } = el; classList.add('open'); });`,
      `<p bind:this={el} class={size}>x</p>`,
    ),
    ...Object.fromEntries(
      ['setAttribute', 'removeAttribute', 'toggleAttribute'].map((method) => [
        `stays, unfolded, next to ${method}`,
        bails(
          `let el; $effect(() => { el.${method}('class', 'open'); });`,
          `<p bind:this={el} class={size}>x</p>`,
        ),
      ]),
    ),
    'does not matter without a <style>': {
      files: {
        'App.svelte': app(`<Widget/>`),
        'Widget.svelte': comp(
          `let { dead = false } = $props(); let el; $effect(() => { el.classList.add('open'); });`,
          `<p bind:this={el}>x</p>${DEAD}`,
        ),
      },
      gone: ['DEAD'],
    },
  });
});

describe('a specialized copy', () => {
  const specialized = (out: Shaken): void =>
    expect(Object.keys(out.variants)).toEqual([
      '/Widget.svelte?shaker_variant=0',
      '/Widget.svelte?shaker_variant=1',
    ]);
  const base = (out: Shaken): void => expect(out.variants).toEqual({});
  const HEAVY_WIDGET = comp(
    `import Heavy from './Heavy.svelte'; let { a, b, dead = false } = $props();`,
    `${CORRELATED}<p>{a}</p>${DEAD}`,
  );
  const withModule = (module: string, script = ''): string =>
    `<script module${TS}>\n  ${module}\n</script>\n${comp(
      `import Heavy from './Heavy.svelte'; let { a, b, dead = false } = $props(); ${script}`,
      `${CORRELATED}<p>{a}</p>${DEAD}`,
      TS,
    )}`;
  const pair = (widget: string, owner = app(PAIR)): Files => ({
    'App.svelte': owner,
    'Heavy.svelte': HEAVY,
    'Widget.svelte': widget,
  });
  verify({
    'is imported where the original was': {
      mono: true,
      files: {
        ...pair(
          HEAVY_WIDGET,
          comp(
            `import Widget from './Widget.svelte';\n  import After from './After.svelte';\n  const x = 1;`,
            `${PAIR}<After/>{x}`,
          ),
        ),
        'After.svelte': `<p>after</p>\n<style>\n  p { color: red }\n</style>\n`,
      },
      gone: ['DEAD', '<Heavy'],
      kept: {
        'App.svelte': [
          `  import Widget from './Widget.svelte';\n  import Widget__shaker_v0 from "/Widget.svelte?shaker_variant=0";\n  import Widget__shaker_v1 from "/Widget.svelte?shaker_variant=1";\n  import After from './After.svelte';`,
        ],
      },
      check: specialized,
    },
    'is not made when the original import cannot be found': {
      mono: true,
      files: {
        ...pair(
          HEAVY_WIDGET,
          comp(`import * as ui from './ui.js';`, PAIR.replaceAll('<Widget', '<ui.Widget')),
        ),
        'ui.js': `export { default as Widget } from './Widget.svelte';\n`,
      },
      gone: ['DEAD'],
      check: base,
    },
    'is not made of a component with module state': {
      mono: true,
      files: pair(withModule(`let uid = 0; const next = () => uid++;`, `const id = next();`)),
      gone: ['DEAD'],
      check: base,
    },
    'is made of a component whose module script holds only types and re-exports': {
      mono: true,
      files: {
        ...pair(
          withModule(
            `import type { X } from './Types.svelte'; export type Size = 'a'; interface I { x: X }\n  export { default as Again } from './Heavy.svelte';`,
          ),
        ),
        'Types.svelte': `<p>types</p>\n`,
      },
      gone: ['DEAD', '<Heavy/>'],
      check: specialized,
    },
  });
});

describe('a folded prop does not reach ...rest', () => {
  const REST = comp(
    `let { mode = 'off', dead = false, ...rest } = $props();`,
    `<p {...rest}>{#if mode === 'on'}ON{:else}OFF{/if}</p>${DEAD}`,
  );
  verify({
    'when its attribute can go': {
      files: { 'App.svelte': app(`<Widget mode="on"/>`), 'Widget.svelte': REST },
      gone: ['DEAD', 'OFF', 'mode'],
    },
    'from a spread object': {
      files: { 'App.svelte': app(`<Widget {...{ mode: 'on' }}/>`), 'Widget.svelte': REST },
      gone: ['DEAD', 'OFF'],
    },
    'from a spread the attribute overrides': {
      files: {
        'App.svelte': app(`<Widget {...x} dead={false} mode="on"/>`, `const x = { mode: 'z' };`),
        'Widget.svelte': REST,
      },
      gone: ['DEAD', 'OFF'],
    },
    'from a call site inside an arm that always renders': {
      files: {
        'App.svelte': comp(`import Mid from './Mid.svelte';`, `<Mid/>`),
        'Mid.svelte': comp(
          `${IMPORT} let { on = true } = $props();`,
          `{#if on}<Widget mode="on"/>{/if}`,
        ),
        'Widget.svelte': REST,
      },
      gone: ['DEAD', 'OFF', '{#if'],
    },
    'from a specialized call site': {
      mono: true,
      files: {
        'App.svelte': app(`<Widget {...{ a: 0 }} b={1}/><Widget {...{ a: 1 }} b={0}/>`),
        'Heavy.svelte': HEAVY,
        'Widget.svelte': comp(
          `import Heavy from './Heavy.svelte'; let { a, b, dead = false, ...rest } = $props();`,
          `${CORRELATED}<p {...rest}>base</p>${DEAD}`,
        ),
      },
      gone: ['DEAD'],
    },
  });
});

describe('a specialized call site', () => {
  verify({
    'inside an arm that always renders': {
      mono: true,
      files: {
        'App.svelte': comp(`import Mid from './Mid.svelte';`, `<Mid/>`),
        'Mid.svelte': comp(`${IMPORT} let { on = true } = $props();`, `{#if on}${PAIR}{/if}`),
        'Heavy.svelte': HEAVY,
        'Widget.svelte': comp(
          `import Heavy from './Heavy.svelte'; let { a, b, dead = false } = $props();`,
          `${CORRELATED}<p>base</p>${DEAD}`,
        ),
      },
      gone: ['DEAD'],
    },
  });
});
