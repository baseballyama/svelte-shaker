import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  collectSvelteFiles,
  compileExclude,
  computeEscapedComponents,
  fsReadFile,
  fsResolve,
} from '../src/scan';

// A tree whose real source lives at the root, next to a `build/` directory holding
// a stale, previously-generated copy (the SvelteKit adapter-static shape).  The
// `exclude` option must prune `build/` from BOTH scans — the `.svelte` seed scan
// AND the non-`.svelte` escape scan — exactly as `devOnly` prunes a test file.
const BASE = join(dirname(fileURLToPath(import.meta.url)), '.shaker-tmp-exclude');

const FILES: Record<string, string> = {
  'Button.svelte': '<script>let { p = false } = $props();</script>\n{#if p}<b>P</b>{/if}\n',
  // A build artifact that imports the component — if the escape scan reads it,
  // `Button.svelte` is marked escaped and can no longer fold.
  'build/legacy.js': "import Button from '../Button.svelte';\nmount(Button, {});\n",
  // A generated `.svelte` copy inside the output dir — must not be seeded.
  'build/Copy.svelte': '<p>copy</p>\n',
};

beforeAll(() => {
  rmSync(BASE, { recursive: true, force: true });
  mkdirSync(join(BASE, 'build'), { recursive: true });
  for (const [name, content] of Object.entries(FILES)) writeFileSync(join(BASE, name), content);
});
afterAll(() => rmSync(BASE, { recursive: true, force: true }));

describe('collectSvelteFiles — exclude', () => {
  it('walks a build-output tree by default (nothing excluded)', () => {
    const found = collectSvelteFiles(BASE);
    expect(found).toContain(join(BASE, 'Button.svelte'));
    expect(found).toContain(join(BASE, 'build', 'Copy.svelte'));
  });

  it('prunes the excluded directory subtree', () => {
    const found = collectSvelteFiles(BASE, undefined, compileExclude(BASE, ['build']));
    expect(found).toContain(join(BASE, 'Button.svelte'));
    expect(found).not.toContain(join(BASE, 'build', 'Copy.svelte'));
  });

  it('accepts an absolute exclude entry as well as a root-relative one', () => {
    const found = collectSvelteFiles(BASE, undefined, compileExclude(BASE, [join(BASE, 'build')]));
    expect(found).not.toContain(join(BASE, 'build', 'Copy.svelte'));
  });
});

describe('computeEscapedComponents — exclude', () => {
  it('escapes a component a build artifact imports when nothing is excluded', async () => {
    const result = await computeEscapedComponents({
      entryDirs: [BASE],
      root: BASE,
      components: collectSvelteFiles(BASE), // walk everything, matching the scan below
      resolve: fsResolve,
      readFile: fsReadFile,
    });
    expect(result.escaped).toContain(join(BASE, 'Button.svelte'));
  });

  it('does not escape it once `build/` is excluded from the scan', async () => {
    const exclude = compileExclude(BASE, ['build']);
    const result = await computeEscapedComponents({
      entryDirs: [BASE],
      root: BASE,
      components: collectSvelteFiles(BASE, undefined, exclude), // same exclude as the scan
      exclude,
      resolve: fsResolve,
      readFile: fsReadFile,
    });
    expect(result.escaped).not.toContain(join(BASE, 'Button.svelte'));
  });
});
