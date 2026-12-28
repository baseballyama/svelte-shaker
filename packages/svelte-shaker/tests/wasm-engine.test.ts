import { describe, expect, it } from 'vitest';
import { loadWasmEngine } from '../src/node-engine';
import { graphOf } from './engine';
import { memGraph } from './mem-graph';

// The whole suite runs on the WebAssembly build as well (see `SHAKER_TEST_ENGINE`).  This
// covers the boundary itself.
describe('the WebAssembly boundary', () => {
  const engine = loadWasmEngine();
  type Session = InstanceType<typeof engine.ShakeSession>;
  const { resolve, readFile } = memGraph({
    '/App.svelte': `<script>import A from './A.svelte';</script><A/>`,
    '/A.svelte': '',
  });
  const program = graphOf('/App.svelte', resolve, readFile);
  const graph = (code: string): string => {
    const [app, child] = program.environments[0]!.modules;
    return JSON.stringify({
      graph: { environments: [{ modules: [app, { ...child, code }] }] },
      preserved: [],
    });
  };
  const OPTIONS = JSON.stringify({
    mono: { enabled: false, maxVariants: 1, minSavings: 0 },
    forceBail: [],
  });
  const DEAD = '<script>let { on } = $props();</script>{#if on === 1}ON{/if}';
  const shaken = (session: Session): string =>
    JSON.parse(session.shake(OPTIONS)).changed['/A.svelte'];
  const load = (code: string): Session => {
    const session = new engine.ShakeSession();
    session.load(graph(code));
    return session;
  };

  it('carries text of any size and script', () => {
    const text = `<p>日本語🌟</p>\n`.repeat(20_000);
    const code = shaken(load(DEAD + text));
    expect(code).not.toContain('ON');
    expect(code).toContain(text.trim());
  });

  it('turns an error of the engine into an exception and stays usable', () => {
    const session = new engine.ShakeSession();
    expect(() => session.load('not JSON')).toThrow(/expected/);
    expect(() => session.shake(OPTIONS)).toThrow(/load/);
    session.load(graph(DEAD));
    expect(shaken(session)).not.toContain('ON');
  });

  it('keeps sessions apart, even from one that ran out of stack', () => {
    const before = load(DEAD);
    expect(() => load('<div>'.repeat(5_000))).toThrow(RangeError);
    expect(shaken(before)).not.toContain('ON');
    expect(shaken(load(DEAD))).not.toContain('ON');
  });
});
