import { describe, expect, it } from 'vitest';
import type { EngineBinding } from '../src/wasm-engine';
import { loadNativeAddon, TESTS_WASM } from './native-addon';

// The rest of the Rust engine's suite runs on the WebAssembly build as well (see
// `SHAKER_TEST_ENGINE`).  This covers the boundary itself.
describe.skipIf(!TESTS_WASM)('the WebAssembly boundary', () => {
  const engine = loadNativeAddon<EngineBinding>()!;
  const file = (code: string): string => JSON.stringify({ files: [{ id: '/A.svelte', code }] });
  const CONFIG = JSON.stringify({ edges: [], entries: ['/A.svelte'], escaped: [] });
  const shaken = (code: string): string => {
    const session = new engine.ShakeSession();
    session.parse(file(code));
    return JSON.parse(session.shake(CONFIG)).files['/A.svelte'];
  };

  it('carries text of any size and script', () => {
    const code = `<p>日本語🌟</p>\n`.repeat(20_000);
    expect(shaken(code)).toBe(code);
  });

  it('turns an error of the engine into an exception and stays usable', () => {
    const session = new engine.ShakeSession();
    expect(() => session.parse('not JSON')).toThrow(/session\.parse: input/);
    expect(() => session.shake(CONFIG)).toThrow('nothing was parsed');
    session.parse(file('<p>a</p>'));
    expect(JSON.parse(session.shake(CONFIG)).files).toEqual({ '/A.svelte': '<p>a</p>' });
  });

  it('keeps sessions apart, even from one that ran out of stack', () => {
    const before = new engine.ShakeSession();
    before.parse(file('<p>before</p>'));
    expect(() => shaken('<div>'.repeat(5_000))).toThrow(RangeError);
    expect(JSON.parse(before.shake(CONFIG)).files).toEqual({ '/A.svelte': '<p>before</p>' });
    expect(shaken('<p>after</p>')).toBe('<p>after</p>');
  });
});
