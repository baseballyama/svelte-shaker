import { describe, expect, it } from 'vitest';
import { shake, type SourceModule } from '../src/index';

// The bundler-independent entry: the caller supplies the graph, so a gap in it must be an
// error rather than a consumer nobody hears about.

const component = (
  id: string,
  code: string,
  imports: SourceModule['imports'] = {},
): SourceModule => ({ id, kind: 'svelte', code, imports });

const BUTTON = component(
  'Button',
  `<script>let { on = false } = $props();</script>{#if on}ON{/if}<p>base</p>`,
);
const APP = component('App', `<script>import B from 'any:button';</script><B/>`, {
  'any:button': 'Button',
});

describe('shake', () => {
  it('returns every component, whatever its id looks like', async () => {
    const { files, variants, kept } = await shake({ modules: [APP, BUTTON] });
    expect(files['App']).toBe(APP.code);
    expect(files['Button']).not.toContain('ON');
    expect(variants).toEqual([]);
    expect(kept).toEqual({});
  });

  it('leaves a preserved component as written, and says why', async () => {
    const { files, kept } = await shake({ modules: [APP, BUTTON] }, { preserve: ['Button'] });
    expect(files['Button']).toBe(BUTTON.code);
    expect(Object.keys(kept)).toEqual(['Button']);
  });

  it.each<[string, SourceModule[]]>([
    ['an entry', [APP, { ...BUTTON, entry: true }]],
    [
      'a component a JS module uses',
      [
        APP,
        BUTTON,
        {
          id: 'main',
          kind: 'js',
          code: `import B from './b'; mount(B, { props: { on: true } });`,
          imports: { './b': 'Button' },
        },
      ],
    ],
  ])('keeps the props of %s', async (_what, modules) => {
    expect((await shake({ modules })).files['Button']).toBe(BUTTON.code);
  });

  it('makes specialized copies only when asked to', async () => {
    const heavy = '<p>enough markup to be worth a specialized copy</p>'.repeat(20);
    const modules = [
      component('App', `<script>import P from 'p';</script><P a={0} b={1}/><P a={1} b={0}/>`, {
        p: 'Pair',
      }),
      component(
        'Pair',
        `<script>import H from 'h'; let { a, b } = $props();</script>{#if a === 1 && b === 1}<H/>{/if}<p>base</p>`,
        { h: 'Heavy' },
      ),
      component('Heavy', heavy),
    ];
    expect((await shake({ modules })).variants).toEqual([]);
    const { files, variants } = await shake({ modules }, { monomorphize: true });
    expect(variants).toHaveLength(1);
    expect(variants[0]!.module).toBe('Pair');
    expect(files['App']).toContain(variants[0]!.specifier);
  });

  it('refuses a graph with a gap', async () => {
    await expect(shake({ modules: [APP] })).rejects.toThrow(/imports Button, which is not in/);
    await expect(shake({ modules: [{ ...APP, imports: {} }, BUTTON] })).rejects.toThrow(
      /"imports" of App has no entry for "any:button"/,
    );
    await expect(shake({ modules: [APP, BUTTON, BUTTON] })).rejects.toThrow(/the same id/);
    const external = { ...APP, imports: { 'any:button': null } };
    await expect(shake({ modules: [external] })).resolves.toBeDefined();
  });
});
