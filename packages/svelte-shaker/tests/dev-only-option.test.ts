import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  collectSvelteFiles,
  compileDevOnly,
  computeEscapedComponents,
  fsReadFile,
  fsResolve,
} from '../src/scan';

const BASE = join(dirname(fileURLToPath(import.meta.url)), '.shaker-tmp-dev-only');

// A tree mixing shippable components with dev-only files: colocated tests, a
// `__tests__` fixture, and a Storybook story.  DEFAULT_DEV_ONLY should discount the
// latter in both scans; `devOnly: []` should count them.
const FILES: Record<string, string> = {
  'Foo.svelte': '<p>foo</p>\n',
  'Foo.test.svelte': "<script>import Foo from './Foo.svelte';</script>\n<Foo />\n",
  'Foo.stories.svelte': "<script>import Foo from './Foo.svelte';</script>\n<Foo />\n",
  '__tests__/Fixture.svelte': '<p>fixture</p>\n',
  'Button.svelte': '<script>let { p = false } = $props();</script>\n{#if p}<b>P</b>{/if}\n',
  'Button.test.ts': "import Button from './Button.svelte';\nexport { Button };\n",
};

beforeAll(() => {
  rmSync(BASE, { recursive: true, force: true });
  mkdirSync(join(BASE, '__tests__'), { recursive: true });
  for (const [name, content] of Object.entries(FILES)) writeFileSync(join(BASE, name), content);
});
afterAll(() => rmSync(BASE, { recursive: true, force: true }));

describe('collectSvelteFiles — devOnly', () => {
  it('skips test / __tests__ / stories `.svelte` files by default', () => {
    const found = collectSvelteFiles(BASE);
    expect(found).toContain(join(BASE, 'Foo.svelte'));
    expect(found).toContain(join(BASE, 'Button.svelte'));
    expect(found).not.toContain(join(BASE, 'Foo.test.svelte'));
    expect(found).not.toContain(join(BASE, 'Foo.stories.svelte'));
    expect(found).not.toContain(join(BASE, '__tests__', 'Fixture.svelte'));
  });

  it('counts them when disabled with `devOnly: []`', () => {
    const found = collectSvelteFiles(BASE, compileDevOnly(BASE, []));
    expect(found).toContain(join(BASE, 'Foo.test.svelte'));
    expect(found).toContain(join(BASE, 'Foo.stories.svelte'));
    expect(found).toContain(join(BASE, '__tests__', 'Fixture.svelte'));
  });

  it('honors a custom pattern set (replaces the default)', () => {
    // Only stories are dev-only now, so the `.test.svelte` and `__tests__` files
    // come back — proving `devOnly` replaces the default rather than adding to it.
    const found = collectSvelteFiles(BASE, compileDevOnly(BASE, ['**/*.stories.*']));
    expect(found).not.toContain(join(BASE, 'Foo.stories.svelte'));
    expect(found).toContain(join(BASE, 'Foo.test.svelte'));
    expect(found).toContain(join(BASE, '__tests__', 'Fixture.svelte'));
  });
});

describe('computeEscapedComponents — devOnly', () => {
  const components = collectSvelteFiles(BASE, compileDevOnly(BASE, []));

  it('does not escape a component imported only from a dev-only `Button.test.ts`', async () => {
    const result = await computeEscapedComponents({
      entryDirs: [BASE],
      root: BASE,
      components,
      resolve: fsResolve,
      readFile: fsReadFile,
    });
    expect(result.escaped).not.toContain(join(BASE, 'Button.svelte'));
  });

  it('escapes it when `devOnly: []` lets the test module be scanned', async () => {
    const result = await computeEscapedComponents({
      entryDirs: [BASE],
      root: BASE,
      components,
      devOnly: compileDevOnly(BASE, []),
      resolve: fsResolve,
      readFile: fsReadFile,
    });
    expect(result.escaped).toContain(join(BASE, 'Button.svelte'));
  });
});
