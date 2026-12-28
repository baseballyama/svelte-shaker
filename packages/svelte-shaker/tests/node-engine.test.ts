import { describe, expect, it, vi } from 'vitest';
import * as nodeEngine from '../src/node-engine';
import { buildApp, withApp } from './vite-app';

const { EXPECTED_ENGINE_API_VERSION, isCompatible } = nodeEngine;

// The native addon is published on its own, so an install may hold one of another generation.
describe('an addon', () => {
  class Session {
    load = (): string => '';
  }
  Object.assign(Session.prototype, { load: () => '' });
  const addon = (version: number): object => ({
    ShakeSession: Session,
    engineApiVersion: () => version,
  });

  it('of this generation is used, and one of another is not', () => {
    expect(isCompatible(addon(EXPECTED_ENGINE_API_VERSION))).toBe(true);
    expect(isCompatible(addon(EXPECTED_ENGINE_API_VERSION - 1))).toBe(false);
    expect(isCompatible(addon(EXPECTED_ENGINE_API_VERSION + 1))).toBe(false);
  });

  it('that says nothing about its generation, or lacks a session, is not used', () => {
    expect(isCompatible({ ShakeSession: Session as never })).toBe(false);
    expect(isCompatible({ engineApiVersion: () => EXPECTED_ENGINE_API_VERSION })).toBe(false);
  });
});

describe('an engine that fails', () => {
  it('leaves the build as it is without the shaker, and says so', async () => {
    const files = {
      'App.svelte': `<script>\n  import Sub from './Sub.svelte';\n</script>\n<Sub/>`,
      'Sub.svelte': `<script>\n  let { on = false } = $props();\n</script>\n{#if on}ON{/if}<p>base</p>`,
    };
    await withApp(files, async (root) => {
      const control = await buildApp(root, { shake: false });
      const load = vi.spyOn(nodeEngine, 'loadEngine').mockImplementation(() => {
        throw new Error('simulated crash');
      });
      const built = await buildApp(root).finally(() => load.mockRestore());
      expect(built.client).toBe(control.client);
      expect(built.html).toBe(control.html);
      expect(built.warnings.join()).toContain('the engine failed (simulated crash)');
    });
  });
});
