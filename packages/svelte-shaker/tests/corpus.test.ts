import { existsSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fsReadFile, fsResolve, shakeApp, type Files } from './engine';

// `basic.test.ts` compares the fixtures without specialized copies.  This records what the
// whole of the shake does to them and to the two apps of the repository, so that a change of
// the engine cannot alter any output unseen.

const PACKAGES = resolve(__dirname, '../..');
const FIXTURES = resolve(__dirname, 'fixtures');
const entries = [
  ...readdirSync(FIXTURES).map((name) => join(FIXTURES, name, 'input/App.svelte')),
  join(PACKAGES, 'example/src/App.svelte'),
  join(PACKAGES, 'e2e/src/App.svelte'),
].filter((entry) => existsSync(entry));

const named = (files: Files): Files =>
  Object.fromEntries(
    Object.entries(files).map(([id, code]) => [
      relative(PACKAGES, id),
      code.replaceAll(`${PACKAGES}/`, ''),
    ]),
  );

describe('the shaken corpus', () => {
  it.each(entries.map((entry) => relative(PACKAGES, entry)))('%s', async (name) => {
    const entry = join(PACKAGES, name);
    const { files, variants } = await shakeApp(entry, fsResolve, fsReadFile, true);
    const changed = Object.entries(files).filter(([id, code]) => code !== fsReadFile(id));
    expect({
      files: named(Object.fromEntries(changed)),
      variants: named(variants),
    }).toMatchSnapshot();
  });
});
