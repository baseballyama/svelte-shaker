import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build, type Rollup } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { shaker, type ShakerOptions } from '../src/vite';
import { tryLoadNativeEngine } from '../src/native-engine';

// Build inside the package so the temp app resolves `svelte/internal/*`.
const APP = join(dirname(fileURLToPath(import.meta.url)), '.shaker-tmp-vite');

const FILES: Record<string, string> = {
  'main.ts': `import { mount } from 'svelte';\nimport App from './App.svelte';\nmount(App, { target: document.body });\n`,
  'App.svelte': `<script lang="ts">\n  import Sub from './Sub.svelte';\n</script>\n\n<Sub hasIcon={false} />\n`,
  'Sub.svelte': `<script lang="ts">\n  let { hasIcon }: { hasIcon: boolean } = $props();\n</script>\n\n{#if hasIcon}\n  <p>Icon</p>\n{/if}\n\n<p>This is Sub Component</p>\n`,
};

/** Conditional-rendering machinery Svelte emits for a surviving `{#if}`. */
const IF_MACHINERY = /\bif_block\b|\$\.if\(/;
const nativeAvailable = tryLoadNativeEngine() !== null;

beforeAll(() => {
  rmSync(APP, { recursive: true, force: true });
  mkdirSync(APP, { recursive: true });
  for (const [name, content] of Object.entries(FILES)) writeFileSync(join(APP, name), content);
});

afterAll(() => rmSync(APP, { recursive: true, force: true }));

async function bundle(
  pre: unknown[],
  opts: { sourcemap?: boolean; onwarn?: (warning: Rollup.RollupLog) => void } = {},
): Promise<string> {
  const result = (await build({
    root: APP,
    logLevel: 'silent',
    configFile: false,
    build: {
      write: false,
      minify: false,
      sourcemap: opts.sourcemap ?? false,
      reportCompressedSize: false,
      target: 'esnext',
      rollupOptions: {
        input: join(APP, 'main.ts'),
        ...(opts.onwarn ? { onwarn: opts.onwarn } : {}),
      },
    },
    plugins: [...pre, svelte({ compilerOptions: { runes: true } })] as any,
  })) as Rollup.RollupOutput;
  return result.output.map((c) => ('code' in c ? c.code : '')).join('\n');
}

describe('vite-plugin-svelte-shaker (end-to-end build)', () => {
  it('control: Svelte still compiles the dead `{#if}` into conditional machinery', async () => {
    const code = await bundle([]);
    expect(code).toMatch(IF_MACHINERY);
    expect(code).toContain('This is Sub Component');
  });

  it('shaker: the dead branch is removed at source, so no conditional is compiled', async () => {
    const code = await bundle([shaker()]);
    expect(code).not.toMatch(IF_MACHINERY);
    expect(code).toContain('This is Sub Component'); // live markup survives
  });

  it.skipIf(!nativeAvailable)(
    'engine: the native Rust engine shakes identically to the JS engine',
    async () => {
      const js = await bundle([shaker({ monomorphize: false, engine: 'js' })]);
      const rust = await bundle([shaker({ monomorphize: false, engine: 'rust' })]);
      // The Rust engine removed the dead branch just like the JS engine …
      expect(rust).not.toMatch(IF_MACHINERY);
      expect(rust).toContain('This is Sub Component');
      // … and the whole bundle is byte-identical (the engines are differential-tested).
      expect(rust).toBe(js);
    },
  );

  it('sourcemap: a shaken file reports an empty map, so no SOURCEMAP_BROKEN warning', async () => {
    // Issue #89: replacing a component's source in `transform` without declaring a
    // sourcemap makes Rollup/Rolldown warn the map is likely wrong. The shaker
    // returns `{ mappings: '' }` for shaken files, which is the sanctioned "no map
    // available" signal, so the warning must not fire when sourcemaps are on.
    const warnings: string[] = [];
    await bundle([shaker()], {
      sourcemap: true,
      onwarn: (warning) => warnings.push(warning.code ?? warning.message),
    });
    expect(warnings).not.toContain('SOURCEMAP_BROKEN');
  });

  it('a removed option throws, and says what to do instead', () => {
    // The keys are gone from `ShakerOptions`, so a stale config only reaches us at
    // runtime.  Ignoring one would leave the user believing it applies.
    const stale = {
      include: /every module of the build/,
      entries: /every module of the build/,
      devOnly: /no longer considered/,
      exclude: /no longer scans/,
      external: /use "preserve"/,
      dev: /only runs in `vite build`/,
    };
    for (const [key, message] of Object.entries(stale)) {
      const config = { [key]: [] } as ShakerOptions;
      expect(() => shaker(config), key).toThrow(`the "${key}" option was removed`);
      expect(() => shaker(config), key).toThrow(message);
    }
  });

  it('an unknown option throws, naming the key and the options that do exist', () => {
    // A typo fails exactly like a stale key: ignored, the build succeeds with the
    // setting not applied — and for a misspelled `preserve` that means shipping the
    // component the user meant to protect, over-shaken.
    const typoConfig: ShakerOptions & { preserv: string[] } = { preserv: ['./Widget.svelte'] };
    expect(() => shaker(typoConfig)).toThrow(/unknown option "preserv"/);
    expect(() => shaker(typoConfig)).toThrow(/preserve/);
  });

  it('valid options — and no options at all — are accepted', () => {
    expect(() => shaker()).not.toThrow();
    expect(() =>
      shaker({
        preserve: ['./Widget.svelte'],
        monomorphize: false,
        engine: 'js',
        parser: 'svelte',
        verbose: true,
      }),
    ).not.toThrow();
  });

  it.skipIf(!nativeAvailable)(
    'engine: "rust" shakes with monomorphization on by default (native)',
    async () => {
      // The Rust engine implements monomorphization too, so engine: "rust" with the
      // default options shakes the dead branch (and would specialize where it wins)
      // rather than throw.
      const code = await bundle([shaker({ engine: 'rust' })]);
      expect(code).not.toMatch(IF_MACHINERY);
      expect(code).toContain('This is Sub Component');
    },
  );
});
