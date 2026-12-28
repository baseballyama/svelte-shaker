import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build, createLogger, type Rollup } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { shaker } from '../src/vite';
import { partitionPreserve } from '../src/preserve';

describe('partitionPreserve', () => {
  const components = [
    '/proj/src/Button.svelte',
    '/proj/src/ui/Card.svelte',
    '/proj/src/Table.svelte',
  ];
  const matched = (preserve: string[]): string[] => [
    ...partitionPreserve(preserve, '/proj', components).matched,
  ];

  it('matches a directory prefix (root-relative)', () => {
    expect(matched(['src/ui'])).toEqual(['/proj/src/ui/Card.svelte']);
  });

  it('matches an exact file (absolute), and not a sibling with a shared name prefix', () => {
    // `src/Table` must NOT match `Table.svelte` by bare string prefix — only an
    // exact file or a directory boundary counts.
    expect(matched(['/proj/src/Button.svelte'])).toEqual(['/proj/src/Button.svelte']);
    expect(matched(['/proj/src/Tab'])).toEqual([]);
  });

  it('names the entries that match nothing', () => {
    const { unmatched } = partitionPreserve(['src/ui', 'src/Tab'], '/proj', components);
    expect(unmatched).toEqual(['src/Tab']);
  });
});

// End-to-end: `preserve` keeps the prop interface of a component that would
// OTHERWISE fold (no `.ts` consumer at all), proving A-semantics — the file stays
// analyzed, its own prop is just not folded.
const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), '.shaker-tmp-preserve-opt');
const IF_MACHINERY = /\bif_block\b|\$\.if\(/;

beforeAll(() => {
  rmSync(APP_DIR, { recursive: true, force: true });
  mkdirSync(APP_DIR, { recursive: true });
  const w = [
    '<script>',
    '  let { p = false } = $props();',
    '</script>',
    '',
    '{#if p}<span>P BRANCH</span>{/if}',
    '<span>base</span>',
  ].join('\n');
  writeFileSync(join(APP_DIR, 'Widget.svelte'), `${w}\n`);
  writeFileSync(
    join(APP_DIR, 'App.svelte'),
    `<script>\n  import Widget from './Widget.svelte';\n</script>\n\n<Widget />\n`,
  );
  writeFileSync(
    join(APP_DIR, 'main.ts'),
    "import { mount } from 'svelte';\nimport App from './App.svelte';\nmount(App, { target: document.body });\n",
  );
});
afterAll(() => rmSync(APP_DIR, { recursive: true, force: true }));

async function bundle(pre: unknown[], warnings: string[] = []): Promise<string> {
  const customLogger = createLogger('silent');
  customLogger.warn = (message) => void warnings.push(message);
  const result = (await build({
    root: APP_DIR,
    logLevel: 'silent',
    configFile: false,
    customLogger,
    build: {
      write: false,
      minify: false,
      reportCompressedSize: false,
      target: 'esnext',
      rollupOptions: { input: join(APP_DIR, 'main.ts') },
    },
    plugins: [...pre, svelte({ compilerOptions: { runes: true } })] as any,
  })) as Rollup.RollupOutput;
  return result.output.map((c) => ('code' in c ? c.code : '')).join('\n');
}

describe('vite-plugin-svelte-shaker — `preserve` option', () => {
  it('folds the prop without preserve, keeps it once listed', async () => {
    const plain = await bundle([shaker()]);
    expect(plain).not.toContain('P BRANCH'); // no consumer passes `p` → folded away

    const preserved = await bundle([shaker({ preserve: ['./Widget.svelte'] })]);
    expect(preserved).toMatch(IF_MACHINERY);
    expect(preserved).toContain('P BRANCH'); // `preserve` kept Widget's props, so `p` survives
  });

  it('warns about an entry that matched no component', async () => {
    const warnings: string[] = [];
    await bundle([shaker({ preserve: ['./Nope.svelte'] })], warnings);
    expect(warnings.join()).toMatch(/matched no component[^]*\.\/Nope\.svelte/);
  });
});
