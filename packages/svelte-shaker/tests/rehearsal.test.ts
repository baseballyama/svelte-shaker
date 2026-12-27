import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { build, createBuilder, createLogger, type Plugin } from 'vite';
import { describe, it } from 'vitest';
import { shaker } from '../src/vite';
import { buildApp, withApp, type Files } from './vite-app';

// The build is only shaken on the word of a rehearsal, so what matters here is what
// happens when the two do not agree, or when a rehearsal cannot answer the question.

const WIDGET = `<script>
  let { mode = 'off' } = $props();
</script>
{#if mode === 'on'}<b>WIDGET-ON</b>{:else}<i>WIDGET-OFF</i>{/if}`;

const APP: Files = {
  'App.svelte': `<script>\n  import Widget from './Widget.svelte';\n</script>\n<Widget/>`,
  'Widget.svelte': WIDGET,
};

/** A plugin whose output depends on how often `App.svelte` was transformed. */
function changing(onLaterRun: (code: string) => string): Plugin {
  const seen = new Set<string>();
  return {
    name: 'test:changing',
    enforce: 'pre',
    transform(code, id) {
      if (!id.endsWith('/App.svelte')) return null;
      const key = this.environment.name;
      if (seen.has(key)) return onLaterRun(code);
      seen.add(key);
      return null;
    },
  };
}

/** The same, for a JS module both entries import. */
function changingModule(first: string, later: string): Plugin {
  const loads = new Map<string, number>();
  return {
    name: 'test:changing-module',
    enforce: 'pre',
    resolveId: (source) => (source === 'virtual:setup' ? '\0setup' : null),
    load(id) {
      if (id !== '\0setup') return null;
      const n = loads.get(this.environment.name) ?? 0;
      loads.set(this.environment.name, n + 1);
      return n === 0 ? first : later;
    },
  };
}

const WITH_SETUP: Files = {
  ...APP,
  'client.ts': `import { hydrate } from 'svelte';\nimport App from './App.svelte';\nimport { setup } from 'virtual:setup';\nsetup();\nhydrate(App, { target: document.body });\n`,
  'server.ts': `import { render } from 'svelte/server';\nimport App from './App.svelte';\nimport { setup } from 'virtual:setup';\nsetup();\nexport const html = () => render(App).body;\n`,
};

describe.concurrent('a build that differs from its rehearsal fails', () => {
  it('when a component has another source', async ({ expect }) => {
    await withApp(APP, async (root) => {
      const plugin = changing((code) => code.replace('<Widget/>', '<Widget mode="on"/>'));
      await expect(buildApp(root, { plugins: () => [plugin] })).rejects.toThrow(
        /differs from its rehearsal[\s\S]*the source of .*App\.svelte changed/,
      );
    });
  });

  it('when a component appears', async ({ expect }) => {
    const files = {
      ...APP,
      'Late.svelte': `<script>\n  import Widget from './Widget.svelte';\n</script>\n<Widget mode="on"/>`,
    };
    await withApp(files, async (root) => {
      const plugin = changing((code) =>
        code
          .replace('<Widget/>', '<Widget/><Late/>')
          .replace('</script>', `import Late from './Late.svelte';\n</script>`),
      );
      await expect(buildApp(root, { plugins: () => [plugin] })).rejects.toThrow(
        /differs from its rehearsal/,
      );
    });
  });

  it('when a JS module starts to use a component', async ({ expect }) => {
    await withApp(WITH_SETUP, async (root) => {
      const plugin = changingModule(
        `export const setup = () => {};`,
        `import Widget from '/Widget.svelte';\nexport const setup = () => { globalThis.widget = Widget; };`,
      );
      await expect(buildApp(root, { plugins: () => [plugin] })).rejects.toThrow(
        /Widget\.svelte is now used outside a component's markup/,
      );
    });
  });

  it('when a use that was tree-shaken comes back', async ({ expect }) => {
    const module = (flag: boolean): string =>
      `import Widget from '/Widget.svelte';\nconst use = () => { globalThis.widget = Widget; };\nexport const setup = () => { ${flag ? 'use();' : ''} };`;
    await withApp(WITH_SETUP, async (root) => {
      const plugin = changingModule(module(false), module(true));
      await expect(buildApp(root, { plugins: () => [plugin] })).rejects.toThrow(
        /differs from its rehearsal/,
      );
    });
  });

  it('but not when a module changes without touching a component', async ({ expect }) => {
    await withApp(WITH_SETUP, async (root) => {
      const plugin = changingModule(
        `export const setup = () => { globalThis.builtAt = 1; };`,
        `export const setup = () => { globalThis.builtAt = 2; };`,
      );
      const { client } = await buildApp(root, { plugins: () => [plugin] });
      expect(client).toContain('builtAt = 2');
      expect(client).not.toContain('WIDGET-ON');
    });
  });
});

describe.concurrent('server and client share one decision', () => {
  it('a prop only the client passes is kept on both', async ({ expect }) => {
    const files = {
      ...APP,
      'client.ts': `import { hydrate, mount } from 'svelte';\nimport App from './App.svelte';\nimport Widget from './Widget.svelte';\nhydrate(App, { target: document.body });\nmount(Widget, { target: document.body, props: { mode: 'on' } });\n`,
    };
    await withApp(files, async (root) => {
      const { client, warnings } = await buildApp(root);
      expect(warnings).toEqual([]);
      expect(client).toContain('WIDGET-ON');
      const server = readFileSync(findEntry(root, 'server.ts'), 'utf-8');
      expect(server).toContain('WIDGET-ON');
    });
  });

  it('a component whose source differs per environment is left alone', async ({ expect }) => {
    const perEnvironment = (): Plugin => ({
      name: 'test:per-environment',
      enforce: 'pre',
      transform(code, id) {
        if (!id.endsWith('/App.svelte') || this.environment.name !== 'client') return null;
        return code.replace('<Widget/>', '<Widget mode="on"/>');
      },
    });
    await withApp(APP, async (root) => {
      const { client, html } = await buildApp(root, { plugins: () => [perEnvironment()] });
      expect(client).toContain('WIDGET-ON');
      expect(html).toContain('WIDGET-OFF');
    });
  });
});

/** The entry chunk `vite-app` wrote for one side of the only build in `root`. */
function findEntry(root: string, side: string): string {
  const out = readdirSync(root).find((name) => name.startsWith('out-'))!;
  return join(root, out, side, 'entry.js');
}

/** `vite build` through the JS API: a single environment. */
async function buildOne(
  root: string,
  input: string,
  options: { ssr?: boolean; watch?: boolean } = {},
): Promise<{ code: string; warnings: string[] }> {
  const warnings: string[] = [];
  const customLogger = createLogger('silent');
  customLogger.warn = (message) => void warnings.push(message);
  const result = await build({
    root,
    configFile: false,
    customLogger,
    logLevel: 'silent',
    build: {
      write: false,
      minify: false,
      ssr: options.ssr ?? false,
      watch: options.watch ? {} : null,
      rollupOptions: { input: join(root, input) },
    },
    plugins: [shaker(), svelte({ configFile: false })],
  });
  if ('close' in result) {
    await new Promise<void>((resolve) =>
      result.on('event', (event) => void (event.code === 'END' && resolve())),
    );
    await result.close();
    return { code: '', warnings };
  }
  const { output } = Array.isArray(result) ? result[0]! : result;
  return { code: output.map((o) => ('code' in o ? o.code : '')).join('\n'), warnings };
}

describe.concurrent('building one side alone', () => {
  const MOUNT: Files = {
    ...APP,
    'client.ts': `import { mount } from 'svelte';\nimport App from './App.svelte';\nmount(App, { target: document.body });\n`,
  };

  it('shakes a client that only mounts', async ({ expect }) => {
    await withApp(MOUNT, async (root) => {
      const { code, warnings } = await buildOne(root, 'client.ts');
      expect(warnings).toEqual([]);
      expect(code).not.toContain('WIDGET-ON');
    });
  });

  it('does not shake a client that hydrates', async ({ expect }) => {
    await withApp(APP, async (root) => {
      const { code, warnings } = await buildOne(root, 'client.ts');
      expect(code).toContain('WIDGET-ON');
      expect(warnings.join()).toMatch(/only the client side[\s\S]*vite build --app/);
    });
  });

  it('does not shake a server', async ({ expect }) => {
    await withApp(APP, async (root) => {
      const { code, warnings } = await buildOne(root, 'server.ts', { ssr: true });
      expect(code).toContain('WIDGET-ON');
      expect(warnings.join()).toMatch(/only the server side/);
    });
  });

  it('decides anew when the same app is built again in one process', async ({ expect }) => {
    await withApp(MOUNT, async (root) => {
      const first = await buildOne(root, 'client.ts');
      writeFileSync(
        join(root, 'App.svelte'),
        APP['App.svelte']!.replace('<Widget/>', '<Widget mode="on"/>'),
      );
      const second = await buildOne(root, 'client.ts');
      expect(first.code).not.toContain('WIDGET-ON');
      expect(second.code).toContain('WIDGET-ON');
      expect(second.warnings).toEqual([]);
    });
  });

  it('keeps concurrent builds of one root apart', async ({ expect }) => {
    const files = {
      ...MOUNT,
      'Other.svelte': `<script>\n  import Widget from './Widget.svelte';\n</script>\n<Widget mode="on"/>`,
      'other.ts': MOUNT['client.ts']!.replace('App.svelte', 'Other.svelte'),
    };
    await withApp(files, async (root) => {
      const [app, other] = await Promise.all([
        buildOne(root, 'client.ts'),
        buildOne(root, 'other.ts'),
      ]);
      expect([...app.warnings, ...other.warnings]).toEqual([]);
      expect(app.code).not.toContain('WIDGET-ON');
      expect(other.code).toContain('WIDGET-ON');
    });
  });

  it('decides anew after a build that failed at its very end', async ({ expect }) => {
    await withApp(MOUNT, async (root) => {
      let fail = true;
      const flaky: Plugin = {
        name: 'test:close',
        closeBundle() {
          if (fail) throw new Error('at the end');
        },
      };
      const config = {
        root,
        configFile: false as const,
        logLevel: 'silent' as const,
        build: { write: false, minify: false, rollupOptions: { input: join(root, 'client.ts') } },
        plugins: [shaker(), svelte({ configFile: false }), flaky],
      };
      await expect(build(config)).rejects.toThrow('at the end');
      fail = false;
      writeFileSync(join(root, 'Widget.svelte'), WIDGET.replace('WIDGET-OFF', 'EDITED'));
      await expect(build(config)).resolves.toBeDefined();
    });
  });

  it('does not shake in watch mode', async ({ expect }) => {
    await withApp(MOUNT, async (root) => {
      const { warnings } = await buildOne(root, 'client.ts', { watch: true });
      expect(warnings.join()).toMatch(/watch mode/);
    });
  });
});

describe.concurrent('a rehearsal that fails', () => {
  it('leaves the app unshaken and lets the real build decide', async ({ expect }) => {
    let runs = 0;
    const flaky = (): Plugin => ({
      name: 'test:flaky',
      buildStart() {
        if (runs++ === 0) throw new Error('first run only');
      },
    });
    await withApp(APP, async (root) => {
      const plugin = flaky();
      const { client, warnings } = await buildApp(root, { plugins: () => [plugin] });
      expect(client).toContain('WIDGET-ON');
      expect(warnings.join()).toMatch(/the rehearsal build failed[\s\S]*first run only/);
    });
  });
});

describe.concurrent('the plugin has to see what the compiler sees', () => {
  const resolve = (plugins: Plugin[]): Promise<unknown> =>
    withApp(APP, (root) =>
      createBuilder({ root, configFile: false, logLevel: 'silent', plugins }, true),
    );
  const between: Plugin = { name: 'test:between', transform: (code) => code };

  it('rejects a config without the Svelte plugin', async ({ expect }) => {
    await expect(resolve([shaker()])).rejects.toThrow(/vite-plugin-svelte 7 or later/);
  });

  it('rejects being placed after the Svelte plugin', async ({ expect }) => {
    await expect(
      resolve([svelte({ configFile: false }) as unknown as Plugin, shaker()]),
    ).rejects.toThrow(/immediately before svelte/);
  });

  it('rejects a transform between it and the compiler', async ({ expect }) => {
    await expect(
      resolve([shaker(), between, svelte({ configFile: false }) as unknown as Plugin]),
    ).rejects.toThrow(/test:between could still change a component/);
  });

  it('accepts the same transform before it', async ({ expect }) => {
    await expect(
      resolve([between, shaker(), svelte({ configFile: false }) as unknown as Plugin]),
    ).resolves.toBeDefined();
  });
});

// With the config in a file, the rehearsal runs in a child process.
describe.concurrent('a rehearsal in a child process', () => {
  const config = (extra = ''): string => `
import { appendFileSync } from 'node:fs';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { shaker } from '../../src/vite.ts';
appendFileSync(new URL('./pids.txt', import.meta.url), process.pid + '\\n');
export default {
  logLevel: 'error',
  build: { minify: false, rollupOptions: { input: 'client.ts', output: { entryFileNames: 'entry.js' } } },
  plugins: [${extra} shaker(), svelte({ configFile: false })],
};`;
  const MOUNT: Files = {
    ...APP,
    'package.json': `{ "type": "module" }`,
    'client.ts': `import { mount } from 'svelte';\nimport App from './App.svelte';\nmount(App, { target: document.body });\n`,
  };

  it('shakes, and leaves nothing behind', async ({ expect }) => {
    await withApp({ ...MOUNT, 'vite.config.ts': config() }, async (root) => {
      const cacheDir = join(root, 'cache');
      await (await createBuilder({ root, cacheDir }, null)).buildApp();
      expect(readFileSync(join(root, 'dist/entry.js'), 'utf-8')).not.toContain('WIDGET-ON');
      const pids = new Set(readFileSync(join(root, 'pids.txt'), 'utf-8').trim().split('\n'));
      expect(pids.size).toBe(2);
      expect(readdirSync(join(cacheDir, 'svelte-shaker'))).toEqual([]);
    });
  });

  // Each build loads the config, and with it the plugin's modules, anew.
  it('is not mixed up with that of a concurrent build', async ({ expect }) => {
    const files = {
      ...MOUNT,
      'vite.config.ts': `import * as fs from 'node:fs';\nconst output = process.env.SVELTE_SHAKER_CAPTURE_FILE;\nif (output) fs.appendFileSync(new URL('./outputs.txt', import.meta.url), output + '\\n');\n${config()}`,
      'Other.svelte': `<script>\n  import Widget from './Widget.svelte';\n</script>\n<Widget mode="on"/>`,
      'other.ts': MOUNT['client.ts']!.replace('App.svelte', 'Other.svelte'),
    };
    await withApp(files, async (root) => {
      const shaken = async (name: string): Promise<string> => {
        const rollupOptions = { input: join(root, `${name}.ts`) };
        await build({ root, build: { outDir: name, rollupOptions } });
        return readFileSync(join(root, name, 'entry.js'), 'utf-8');
      };
      const [app, other] = await Promise.all([shaken('client'), shaken('other')]);
      expect(app).toContain('WIDGET-OFF');
      expect(app).not.toContain('WIDGET-ON');
      expect(other).toContain('WIDGET-ON');
      expect(other).not.toContain('WIDGET-OFF');
      // Whether a shared file does harm depends on timing; that it is shared does not.
      const outputs = readFileSync(join(root, 'outputs.txt'), 'utf-8').trim().split('\n');
      expect(new Set(outputs).size).toBe(2);
    });
  });

  it('sees the command line of the real build', async ({ expect }) => {
    const files = {
      ...MOUNT,
      'vite.config.ts': `import * as fs from 'node:fs';\nfs.appendFileSync(new URL('./argv.txt', import.meta.url), JSON.stringify(process.argv.slice(1)) + '\\n');\n${config()}`,
    };
    await withApp(files, async (root) => {
      await (await createBuilder({ root }, null)).buildApp();
      const seen = readFileSync(join(root, 'argv.txt'), 'utf-8').trim().split('\n');
      expect(seen).toHaveLength(2);
      expect(seen[1]).toBe(seen[0]);
    });
  });

  it('reports why it failed', async ({ expect }) => {
    const failing = `{ name: 'test:child-only', buildStart() { if (process.env.SVELTE_SHAKER_CAPTURE_FILE) throw new Error('child only'); } },`;
    await withApp({ ...MOUNT, 'vite.config.ts': config(failing) }, async (root) => {
      const warnings: string[] = [];
      const customLogger = createLogger('silent');
      customLogger.warn = (message) => void warnings.push(message);
      const builder = await createBuilder({ root }, null);
      builder.config.logger.warn = customLogger.warn;
      await builder.buildApp();
      expect(readFileSync(join(root, 'dist/entry.js'), 'utf-8')).toContain('WIDGET-ON');
      expect(warnings.join()).toMatch(/rehearsal build failed[\s\S]*child only/);
    });
  });
});

describe.concurrent('monomorphized variants', () => {
  // `a` and `b` are never 1 together, which only a copy per call site can exploit.
  const CORRELATED: Files = {
    'App.svelte': `<script>\n  import Child from './ui/Child.svelte';\n</script>\n<Child a={0} b={1}/><Child a={1} b={0}/>`,
    'ui/Child.svelte': `<script>\n  import Heavy from './Heavy.svelte';\n  import Leaf from './Leaf.svelte';\n  let { a, b } = $props();\n</script>\n{#if a === 1 && b === 1}<Heavy/>{/if}<p class="box">base</p><Leaf/>\n<style>.box { color: red }</style>`,
    'ui/Heavy.svelte': `<div>HEAVY</div>`,
    'ui/Leaf.svelte': `<em>LEAF</em>`,
  };
  const virtualChild = (): Plugin => ({
    name: 'test:virtual-child',
    enforce: 'pre',
    resolveId(source, importer) {
      if (source === './ui/Child.svelte') return 'virtual-child.svelte';
      if (importer !== 'virtual-child.svelte' || !source.startsWith('./')) return null;
      return this.resolve(source.replace('./', '/ui/'));
    },
    load: (id) => (id === 'virtual-child.svelte' ? CORRELATED['ui/Child.svelte'] : null),
  });

  for (const engine of ['js', 'auto'] as const) {
    for (const [kind, plugins] of [
      ['a file', undefined],
      ['a virtual module', () => [virtualChild()]],
    ] as const) {
      it(`of ${kind} keep their styles and imports (${engine})`, async ({ expect }) => {
        await withApp(CORRELATED, async (root) => {
          const control = await buildApp(root, { plugins, shake: false });
          const shaken = await buildApp(root, { plugins, shake: { engine } });
          // A variant has a scoping class of its own; only the generated name differs.
          const unscoped = (html: string): string => html.replace(/svelte-\w+/g, 'svelte-x');
          expect(unscoped(shaken.html)).toBe(unscoped(control.html));
          expect(control.client).toContain('HEAVY');
          expect(shaken.client).not.toContain('HEAVY');
          expect(shaken.client).toContain('LEAF');
          expect(shaken.css).toMatch(/\.box\.svelte-\w+/);
        });
      });
    }
  }

  it('do not override one another, and pass for components with other plugins', async ({
    expect,
  }) => {
    const files = {
      ...CORRELATED,
      'App.svelte': `<script>\n  import Child from './ui/Child.svelte';\n</script>\n<Child a={0} b={1} kind="danger"/><Child a={1} b={0} kind="primary"/>`,
      'ui/Child.svelte': `<script>\n  import Heavy from './Heavy.svelte';\n  let { a, b, kind } = $props();\n</script>\n{#if a === 1 && b === 1}<Heavy/>{/if}<p class="btn {kind}">__VERSION__</p>\n<style>.btn { color: black } .danger { color: red } .primary { color: blue }</style>`,
    };
    const version = (): Plugin => ({
      name: 'test:version',
      enforce: 'post',
      transform: (code, id) =>
        id.endsWith('.svelte') ? code.replaceAll('__VERSION__', '1.2.3') : null,
    });
    const rejectsEmpty = (): Plugin => ({
      name: 'test:rejects-empty',
      enforce: 'pre',
      transform(code, id) {
        if (id.endsWith('.svelte') && !code.includes('<')) throw new Error('empty component');
      },
    });
    await withApp(files, async (root) => {
      const plugins = () => [version(), rejectsEmpty()];
      const { client, css, html } = await buildApp(root, { plugins });
      expect(client).not.toContain('HEAVY');
      expect(client).not.toContain('__VERSION__');
      expect(html).toContain('1.2.3');
      // Rules of equal specificity: each `.btn` may only reach its own variant.
      const scopes = [...css.matchAll(/\.btn\.(svelte-\w+)/g)].map((m) => m[1]);
      expect(scopes).toHaveLength(2);
      expect(new Set(scopes).size).toBe(2);
    });
  });
});
