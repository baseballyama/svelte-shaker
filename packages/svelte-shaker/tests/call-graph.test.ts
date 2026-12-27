import type { Plugin } from 'vite';
import { describe, it } from 'vitest';
import { tryLoadNativeEngine } from '../src/native-engine';
import type { ShakerOptions } from '../src/vite';
import { buildApp, withApp, type AppOptions, type Files } from './vite-app';

// Ways an app can use a component that reading `.svelte` files off disk does not show.
// Each case passes `mode="on"` (or may pass it) somewhere only the finished module graph
// reveals; folding `mode` to its default there would delete markup the user sees.
// `Probe` is folded in every case, so none of them can pass because nothing was shaken.

const WIDGET = `<script>
  let { mode = 'off' } = $props();
</script>
{#if mode === 'on'}<b>WIDGET-ON</b>{:else}<i>WIDGET-OFF</i>{/if}`;

const PROBE = `<script>
  let { never = false } = $props();
</script>
{#if never}<u>PROBE-DEAD</u>{/if}<p>probe</p>`;

interface Case extends Omit<AppOptions, 'shake'> {
  files: Files;
  /** `keep`: the hidden use needs the branch.  `fold`: nothing does, and the shaker must
   * see enough to know it. */
  widget: 'keep' | 'fold';
  /** The case makes every component's props public, `Probe`'s included. */
  allPublic?: true;
}

/** App.svelte that imports `Probe` and whatever `script` adds. */
const app = (script: string, markup: string): string =>
  `<script>\n  import Probe from './Probe.svelte';\n${script}\n</script>\n<Probe/>\n${markup}\n`;

/** Appended to every entry: use the widget from plain JS, on both sides. */
const mountBoth = (importWidget: string): Files => ({
  'client.ts': `import { hydrate, mount } from 'svelte';\nimport App from './App.svelte';\n${importWidget}\nhydrate(App, { target: document.body });\nmount(Widget, { target: document.body, props: { mode: 'on' } });\n`,
  'server.ts': `import { render } from 'svelte/server';\nimport App from './App.svelte';\n${importWidget}\nexport const html = () => render(App).body + render(Widget, { props: { mode: 'on' } }).body;\n`,
});

/** A plugin serving `modules` by exact import specifier, with no file behind them. */
const virtual = (modules: Files, prefix = '\0'): Plugin => ({
  name: 'test:virtual',
  enforce: 'pre',
  resolveId: (source) => (source in modules ? prefix + source : null),
  load: (id) => (id.startsWith(prefix) ? modules[id.slice(prefix.length)] : undefined),
});

const USE_ON = `<Widget mode="on"/>`;
const USE_OFF = `<Widget/>`;
const IMPORT = `  import Widget from './Widget.svelte';`;

const CASES: Record<string, Case> = {
  // ── baseline ────────────────────────────────────────────────────────────────
  'no hidden use at all': {
    widget: 'fold',
    files: { 'App.svelte': app(IMPORT, USE_OFF) },
  },
  'a plain call site': {
    widget: 'keep',
    files: {
      'App.svelte': app(`${IMPORT}\n  import Other from './Other.svelte';`, `${USE_OFF}<Other/>`),
      'Other.svelte': `<script>\n${IMPORT}\n</script>\n${USE_ON}`,
    },
  },

  // ── sources a plugin produces ───────────────────────────────────────────────
  'a component with another extension': {
    widget: 'keep',
    svelteOptions: { extensions: ['.svelte', '.svx'] },
    files: {
      'App.svelte': app(`${IMPORT}\n  import Doc from './Doc.svx';`, `${USE_OFF}<Doc/>`),
      'Doc.svx': `<script>\n${IMPORT}\n</script>\n${USE_ON}`,
    },
  },
  'a call site a transform adds': {
    widget: 'keep',
    plugins: () => [
      {
        name: 'test:inject',
        enforce: 'pre',
        transform: (code, id) =>
          id.endsWith('/Other.svelte') ? code.replace('INJECT', USE_ON) : null,
      },
    ],
    files: {
      'App.svelte': app(`${IMPORT}\n  import Other from './Other.svelte';`, `${USE_OFF}<Other/>`),
      'Other.svelte': `<script>\n${IMPORT}\n</script>\nINJECT`,
    },
  },
  'a call site and import a preprocessor adds': {
    widget: 'keep',
    svelteOptions: {
      preprocess: {
        markup: ({ content }) => ({
          code: content.replace('IMPORT', IMPORT).replace('INJECT', USE_ON),
        }),
      },
    },
    files: {
      'App.svelte': app(`${IMPORT}\n  import Other from './Other.svelte';`, `${USE_OFF}<Other/>`),
      'Other.svelte': `<script>\nIMPORT\n</script>\nINJECT`,
    },
  },
  'a virtual component that renders a real one': {
    widget: 'keep',
    plugins: () => [
      virtual(
        {
          'virtual:page.svelte': `<script>\n  import Widget from '/Widget.svelte';\n</script>\n${USE_ON}`,
        },
        'virtual-',
      ),
    ],
    files: {
      'App.svelte': app(
        `${IMPORT}\n  import Page from 'virtual:page.svelte';`,
        `${USE_OFF}<Page/>`,
      ),
    },
  },
  'a virtual component that is itself shaken': {
    widget: 'fold',
    plugins: () => [virtual({ 'virtual:widget.svelte': WIDGET }, 'virtual-')],
    files: { 'App.svelte': app(`  import Widget from 'virtual:widget.svelte';`, USE_OFF) },
  },
  'two variants of one file behind a query': {
    widget: 'keep',
    files: {
      'App.svelte': app(
        `${IMPORT}\n  import Again from './Widget.svelte?again';`,
        `${USE_OFF}<Again mode="on"/>`,
      ),
    },
  },
  'an import another plugin redirects': {
    widget: 'keep',
    plugins: () => [
      {
        name: 'test:redirect',
        enforce: 'pre',
        async resolveId(source, importer) {
          if (source !== './Placeholder.svelte') return null;
          return this.resolve('./Widget.svelte', importer, { skipSelf: true });
        },
      },
    ],
    files: {
      'App.svelte': app(
        `${IMPORT}\n  import Placeholder from './Placeholder.svelte';`,
        `${USE_OFF}<Placeholder mode="on"/>`,
      ),
      'Placeholder.svelte': `<p>never built</p>`,
    },
  },

  // ── plain JS consumers ──────────────────────────────────────────────────────
  'mount from the entry': {
    widget: 'keep',
    files: {
      'App.svelte': app(IMPORT, USE_OFF),
      ...mountBoth(`import Widget from './Widget.svelte';`),
    },
  },
  'mount from a virtual module': {
    widget: 'keep',
    plugins: () => [
      virtual({ 'virtual:widgets': `export { default as Widget } from '/Widget.svelte';` }),
    ],
    files: {
      'App.svelte': app(IMPORT, USE_OFF),
      ...mountBoth(`import { Widget } from 'virtual:widgets';`),
    },
  },
  'a component aliased by a one-line module': {
    widget: 'keep',
    files: {
      'App.svelte': app(IMPORT, USE_OFF),
      'alias.ts': `import Widget from './Widget.svelte';\nexport const Alias = Widget;`,
      ...mountBoth(`import { Alias as Widget } from './alias';`),
    },
  },
  'mount from a package in node_modules': {
    widget: 'keep',
    files: {
      'App.svelte': app(`  import { Widget } from 'ui-kit';`, USE_OFF),
      'package.json': JSON.stringify({ name: 'app', dependencies: { 'ui-kit': '*' } }),
      'node_modules/ui-kit/package.json': JSON.stringify({
        name: 'ui-kit',
        version: '1.0.0',
        type: 'module',
        svelte: './index.js',
        exports: { '.': { svelte: './index.js', default: './index.js' } },
        peerDependencies: { svelte: '^5.0.0' },
      }),
      'node_modules/ui-kit/Widget.svelte': WIDGET,
      'node_modules/ui-kit/registry.js': `import Widget from './Widget.svelte';\nexport const registry = { widget: Widget };`,
      'node_modules/ui-kit/index.js': `export { default as Widget } from './Widget.svelte';\nexport { registry } from './registry.js';`,
      ...mountBoth(`import { registry } from 'ui-kit';\nconst Widget = registry.widget;`),
    },
  },
  'import.meta.glob': {
    widget: 'keep',
    files: {
      'App.svelte': app(IMPORT, USE_OFF),
      ...mountBoth(
        `const all = import.meta.glob('./Wid*.svelte', { eager: true }) as any;\nconst Widget = all['./Widget.svelte'].default;`,
      ),
    },
  },
  'import.meta.glob inside a component': {
    widget: 'keep',
    files: {
      'App.svelte': app(
        `${IMPORT}\n  const all = import.meta.glob('./Wid*.svelte', { eager: true });\n  const Found = all['./Widget.svelte'].default;`,
        `${USE_OFF}<Found mode="on"/>`,
      ),
    },
  },
  'a dynamic import': {
    widget: 'keep',
    files: {
      'App.svelte': app(IMPORT, USE_OFF),
      ...mountBoth(`const { default: Widget } = await import('./Widget.svelte');`),
    },
  },
  'a dynamic import inside a component': {
    widget: 'keep',
    files: {
      'App.svelte': app(
        `${IMPORT}\n  const later = import('./Widget.svelte');`,
        `${USE_OFF}{#await later then { default: Later }}<Later mode="on"/>{/await}`,
      ),
    },
  },
  'a namespace object that leaks': {
    widget: 'keep',
    files: {
      'App.svelte': app(IMPORT, USE_OFF),
      'ui.ts': `export { default as Widget } from './Widget.svelte';`,
      ...mountBoth(`import * as ui from './ui';\nconst { Widget } = ui;`),
    },
  },
  'an extra entry that a plugin emits': {
    widget: 'keep',
    plugins: () => [
      {
        name: 'test:emit',
        buildStart() {
          this.emitFile({ type: 'chunk', id: '/Widget.svelte', preserveSignature: 'strict' });
        },
      },
    ],
    files: { 'App.svelte': app(IMPORT, USE_OFF) },
  },

  // ── consumers inside `.svelte` that are not a plain tag ─────────────────────
  'a barrel import used only as a value': {
    widget: 'keep',
    files: {
      'App.svelte': app(
        `${IMPORT}\n  import { Widget as FromBarrel } from './ui';\n  const Dynamic = FromBarrel;`,
        `${USE_OFF}<Dynamic mode="on"/>`,
      ),
      'ui.ts': `export { default as Widget } from './Widget.svelte';`,
    },
  },
  'a member of a re-exported namespace': {
    widget: 'keep',
    files: {
      'App.svelte': app(
        `${IMPORT}\n  import { Ns } from './ui';`,
        `${USE_OFF}<Ns.Widget mode="on"/>`,
      ),
      'ui.ts': `export * as Ns from './parts';`,
      'parts.ts': `export { default as Widget } from './Widget.svelte';`,
    },
  },
  'a member of a nested namespace': {
    widget: 'keep',
    files: {
      'App.svelte': app(
        `${IMPORT}\n  import * as ui from './ui';`,
        `${USE_OFF}<ui.Ns.Widget mode="on"/>`,
      ),
      'ui.ts': `export * as Ns from './parts';`,
      'parts.ts': `export { default as Widget } from './Widget.svelte';`,
    },
  },
  'an import in <script module>': {
    widget: 'keep',
    files: {
      'App.svelte': app(`${IMPORT}\n  import Other from './Other.svelte';`, `${USE_OFF}<Other/>`),
      'Other.svelte': `<script module>\n${IMPORT}\n</script>\n${USE_ON}`,
    },
  },
  'a re-export from <script module>': {
    widget: 'keep',
    files: {
      'App.svelte': app(
        `${IMPORT}\n  import Other, { Inner } from './Other.svelte';\n  const Dynamic = Inner;`,
        `${USE_OFF}<Other/><Dynamic mode="on"/>`,
      ),
      'Other.svelte': `<script module>\n  export { default as Inner } from './Widget.svelte';\n</script>\n<p>other</p>`,
    },
  },
  'a component rendering itself with <svelte:self>': {
    widget: 'keep',
    files: {
      'App.svelte': app(IMPORT, USE_OFF),
      'Widget.svelte': `<script>\n  let { mode = 'off' } = $props();\n</script>\n{#if mode === 'on'}<b>WIDGET-ON</b>{:else}<i>WIDGET-OFF</i><svelte:self mode="on"/>{/if}`,
    },
  },
  'a component importing itself': {
    widget: 'keep',
    files: {
      'App.svelte': app(IMPORT, USE_OFF),
      'Widget.svelte': `<script>\n  import Self from './Widget.svelte';\n  let { mode = 'off' } = $props();\n</script>\n{#if mode === 'on'}<b>WIDGET-ON</b>{:else}<i>WIDGET-OFF</i><Self mode="on"/>{/if}`,
    },
  },
  'a custom element': {
    widget: 'keep',
    files: {
      'App.svelte': app(IMPORT, USE_OFF),
      'Widget.svelte': `<svelte:options customElement="x-widget"/>\n${WIDGET}`,
    },
  },
  'custom elements switched on from the plugin options': {
    widget: 'keep',
    allPublic: true,
    svelteOptions: { compilerOptions: { customElement: true } },
    files: { 'App.svelte': app(IMPORT, USE_OFF) },
  },

  // ── things the whole graph proves harmless ──────────────────────────────────
  'an app barrel': {
    widget: 'fold',
    files: {
      'App.svelte': app(`  import { Widget } from './ui';`, USE_OFF),
      'ui.ts': `export { default as Widget } from './Widget.svelte';`,
    },
  },
  'a use in a barrel sibling nothing imports': {
    widget: 'fold',
    files: {
      'App.svelte': app(`  import { Widget } from './ui';`, USE_OFF),
      'ui.ts': `export { default as Widget } from './Widget.svelte';\nexport { default as Unused } from './Unused.svelte';`,
      'Unused.svelte': `<script>\n${IMPORT}\n</script>\n${USE_ON}`,
    },
  },
  'a use in a file the build never imports': {
    widget: 'fold',
    files: {
      'App.svelte': app(IMPORT, USE_OFF),
      'Widget.test.ts': `import { mount } from 'svelte';\nimport Widget from './Widget.svelte';\nmount(Widget, { target: document.body, props: { mode: 'on' } });`,
      'Widget.stories.svelte': `<script>\n${IMPORT}\n</script>\n${USE_ON}`,
    },
  },
};

const ENGINES: NonNullable<ShakerOptions['engine']>[] = tryLoadNativeEngine()
  ? ['js', 'rust']
  : ['js'];

describe('a component is shaken against every use the build contains', () => {
  for (const [name, { widget, files, allPublic = false, ...options }] of Object.entries(CASES)) {
    it.concurrent(`${widget}: ${name}`, async ({ expect }) => {
      const all = { 'Widget.svelte': WIDGET, 'Probe.svelte': PROBE, ...files };
      await withApp(all, async (root) => {
        const control = await buildApp(root, { ...options, shake: false });
        expect(control.client).toContain('PROBE-DEAD');
        expect(control.client).toContain('WIDGET-ON');

        for (const engine of ENGINES) {
          const shaken = await buildApp(root, { ...options, shake: { engine } });
          expect(shaken.warnings, engine).toEqual(control.warnings);
          expect(shaken.html, engine).toBe(control.html);
          expect(shaken.client.includes('WIDGET-ON'), engine).toBe(widget === 'keep');
          expect(shaken.client.includes('PROBE-DEAD'), engine).toBe(allPublic);
        }
      });
    });
  }
});
