import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { Plugin } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { unpassedProps } from '../src/lint';
import { captureApp } from '../src/rehearsal';
import { buildApp, withApp, type AppOptions, type Files } from './vite-app';

// A linter reads the graph of the last build while the files move on.  A prop it reports gets
// deleted, so whatever happened since, it must never report one that is passed.

const BUTTON = `<script>
  let { label, size = 'm', tone = 'plain' } = $props();
</script>
<button class="{size} {tone}">{label}</button>`;
const use = (attributes: string, script = ''): string =>
  `<script>\n  import Button from './Button.svelte';\n${script}\n</script>\n<Button ${attributes}/>`;

const APP: Files = {
  'App.svelte': `<script>
  import Page from './Page.svelte';
  import { setup } from './setup.ts';
  setup();
</script>
<Page/>`,
  'Page.svelte': use('label="a"'),
  'Button.svelte': BUTTON,
  // Reaches a component, so that it is part of the graph.
  'setup.ts': `import Other from './Other.svelte';\nexport const setup = () => { globalThis.other = Other; };`,
  'Other.svelte': `<script>\n  let { a } = $props();\n</script>\n{a}`,
  // Not part of the app.
  'Button.stories.svelte': use('label="a" tone="story"'),
};

function write(root: string, files: Files): void {
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), content);
  }
}

const cacheDirOf = (root: string): string => join(root, 'node_modules/.vite');

/** Build the app, leaving its graph where Vite would. */
async function built(root: string, options: AppOptions = {}): Promise<void> {
  await buildApp(root, { ...options, config: { cacheDir: cacheDirOf(root) } });
}

const lint = (root: string, file = 'Button.svelte', source = BUTTON): string[] | null =>
  unpassedProps(join(root, file), source);

interface Case {
  /** What is written to disk after the build. */
  edit?: Files;
  /** The component in the editor, and its unsaved text. */
  file?: string;
  source?: string;
  app?: Files;
  plugins?: AppOptions['plugins'];
  reported: string[];
}

const preprocessor =
  (change: (code: string, id: string) => string): NonNullable<AppOptions['plugins']> =>
  () => [
    {
      name: 'test:preprocessor',
      enforce: 'pre',
      transform: (code, id) => (id.endsWith('.svelte') ? change(code, id) : null),
    } satisfies Plugin,
  ];

function verify(cases: Record<string, Case>): void {
  for (const [name, { edit = {}, file, source, app, plugins, reported }] of Object.entries(cases)) {
    it.concurrent(name, async ({ expect }) => {
      await withApp({ ...APP, ...app }, async (root) => {
        await built(root, { plugins });
        write(root, edit);
        expect(lint(root, file, source)).toEqual(reported);
      });
    });
  }
}

describe('right after the build', () => {
  verify({
    'reports the props nothing passes': { reported: ['size', 'tone'] },
    'knows nothing about a component used outside markup': {
      file: 'Other.svelte',
      source: APP['Other.svelte']!,
      reported: [],
    },
    'knows nothing about a component that is not in the app': {
      file: 'Button.stories.svelte',
      source: APP['Button.stories.svelte']!,
      reported: [],
    },
    'counts what a plugin passes': {
      plugins: preprocessor((code) => code.replace('label="a"', 'label="a" size="s"')),
      reported: ['tone'],
    },
    'reads a component with styles only a preprocessor understands': {
      app: { 'Button.svelte': `${BUTTON}\n<style lang="x">// @if {\n</style>` },
      source: `${BUTTON}\n<style lang="x">// @if {\n</style>`,
      plugins: preprocessor((code) => code.replace(/<style[^]*<\/style>/, '')),
      reported: ['size', 'tone'],
    },
  });
});

describe('after the component itself changed, unsaved', () => {
  verify({
    'a prop that was added': {
      source: BUTTON.replace('label,', 'label, fresh,'),
      reported: ['fresh', 'size', 'tone'],
    },
    'a prop that was removed': {
      source: BUTTON.replace(", tone = 'plain'", ''),
      reported: ['size'],
    },
    'a component that opened itself up': {
      source: `<svelte:options accessors={true} />${BUTTON}`,
      reported: [],
    },
    'half-written text': { source: BUTTON.replace('</script>', ''), reported: [] },
  });
});

describe('after another file changed', () => {
  verify({
    'a prop is passed': { edit: { 'Page.svelte': use('label="a" size="s"') }, reported: ['tone'] },
    'a prop is no longer passed': {
      edit: { 'Page.svelte': use('') },
      reported: ['label', 'size', 'tone'],
    },
    'an object is spread': { edit: { 'Page.svelte': use('{...x}', 'let x = {};') }, reported: [] },
    'the component is used as a value': {
      edit: { 'Page.svelte': use('', 'console.log(Button);') },
      reported: [],
    },
    'a JS module uses the component': {
      edit: {
        'setup.ts': `import Button from './Button.svelte';\nexport const setup = (): void => console.log(Button);`,
      },
      reported: [],
    },
    'a JS module only names its type': {
      edit: {
        'setup.ts': `import type Button from './Button.svelte';\nexport type B = typeof Button;\nexport const setup = (): void => {};`,
      },
      reported: ['size', 'tone'],
    },
    'a file is broken': { edit: { 'Page.svelte': '<script>let x = ;</script>' }, reported: [] },
    'only styles change': {
      edit: { 'Page.svelte': `${use('label="a"')}<style lang="x">// {</style>` },
      reported: ['size', 'tone'],
    },
    'a file whose source a plugin changes: what the plugin passed still counts': {
      plugins: preprocessor((code) => code.replace('label="a"', 'label="a" size="s"')),
      edit: { 'Page.svelte': use('label="b"') },
      reported: ['tone'],
    },
  });
});

describe('after something was imported that the build did not see', () => {
  verify({
    'a new component, which passes a prop': {
      edit: {
        'Page.svelte': `<script>import Fresh from './fresh/Fresh.svelte';</script><Fresh/>`,
        'fresh/Fresh.svelte': `<script>import B from '../Button.svelte';</script><B tone="x"/>`,
      },
      reported: ['label', 'size'],
    },
    'a new barrel': {
      edit: {
        'Page.svelte': `<script>import { B } from './ui';</script><B tone="x"/>`,
        'ui/index.ts': `export { default as B } from '../Button.svelte';`,
      },
      reported: ['label', 'size'],
    },
    'a new route, which nothing imports': {
      edit: {
        'routes/new/Route.svelte': `<script>import B from '../../Button.svelte';</script><B tone="x"/>`,
      },
      reported: ['size'],
    },
    'a package and a data file, which cannot use the app': {
      edit: {
        'Page.svelte': use(
          'label="a"',
          `import { fade } from 'svelte/transition'; import d from './d.json';`,
        ),
        'd.json': '{}',
      },
      reported: ['size', 'tone'],
    },
    'an alias': {
      edit: { 'Page.svelte': use('label="a"', `import X from '$lib/X.svelte';`) },
      reported: [],
    },
    'a file that is not there': {
      edit: { 'Page.svelte': use('label="a"', `import X from './Missing.svelte';`) },
      reported: [],
    },
    'a pattern': {
      edit: { 'setup.ts': `export const setup = () => import.meta.glob('./*.svelte');` },
      reported: [],
    },
    'a path when a plugin redirects paths': {
      plugins: () => [
        {
          name: 'test:redirect',
          enforce: 'pre',
          resolveId(source, importer) {
            return source === './Virtual.svelte' ? this.resolve('./Other.svelte', importer) : null;
          },
        },
      ],
      app: { 'Page.svelte': use('label="a"', `import V from './Virtual.svelte'; console.log(V);`) },
      edit: {
        'App.svelte': `<script>import Page from './Page.svelte'; import N from './Other.svelte';</script><Page/>`,
      },
      reported: [],
    },
  });
});

describe('the graph', () => {
  afterEach(() => vi.useRealTimers());

  it('is asked for when there is none', () => {
    expect(unpassedProps('/nowhere/Button.svelte', BUTTON)).toBeNull();
  });

  it('can be somewhere else', async () => {
    await withApp(APP, async (root) => {
      await built(root);
      const outside = '/nowhere/Button.svelte';
      expect(unpassedProps(outside, BUTTON)).toBeNull();
      expect(unpassedProps(outside, BUTTON, { cacheDir: cacheDirOf(root) })).toEqual([]);
    });
  });

  it('is followed through later edits and builds', async () => {
    const later = (): void => void vi.setSystemTime(Date.now() + 10_000);
    await withApp(APP, async (root) => {
      await built(root);
      expect(lint(root)).toEqual(['size', 'tone']);
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() });
      write(root, { 'Page.svelte': use('label="a" size="s"') });
      later();
      expect(lint(root)).toEqual(['tone']);
      rmSync(join(root, 'setup.ts'));
      write(root, {
        'App.svelte': `<script>import Page from './Page.svelte';</script><Page/>`,
        'Page.svelte': use('tone="x"'),
      });
      await built(root);
      expect(lint(root)).toEqual(['label', 'size']);
    });
  });

  it('can be captured without a build', async () => {
    const files = {
      ...APP,
      'index.html': '<script type="module" src="/main.ts"></script>',
      'main.ts': `import { mount } from 'svelte';\nimport App from './App.svelte';\nmount(App, { target: document.body });`,
      'vite.config.ts': `import { svelte } from '@sveltejs/vite-plugin-svelte';\nimport { shaker } from '../../src/vite';\nexport default { plugins: [shaker(), svelte()] };`,
      'package.json': '{ "type": "module" }',
    };
    await withApp(files, async (root) => {
      const saved = await captureApp({ root });
      expect(relative(root, saved)).toBe('node_modules/.vite/svelte-shaker/graph.json');
      expect(lint(root)).toEqual(['size', 'tone']);
      write(root, { 'vite.config.ts': 'export default {};' });
      await expect(captureApp({ root })).rejects.toThrow(/Add shaker\(\)/);
    });
  });
});
