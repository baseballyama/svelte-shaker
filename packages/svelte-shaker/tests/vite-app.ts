import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { createBuilder, createLogger, type InlineConfig, type PluginOption } from 'vite';
import { shaker, type ShakerOptions } from '../src/vite';

// Vitest sets `test`, for which vite-plugin-svelte emits development output.  What ships is
// the production output, and only that is worth checking here.
process.env['NODE_ENV'] = 'production';

// Inside the package, so a temporary app resolves `svelte` and `vite`.
const HERE = dirname(fileURLToPath(import.meta.url));

export type Files = Record<string, string>;

export interface BuiltApp {
  /** Every JS chunk of the client build. */
  client: string;
  /** Every CSS asset of the client build. */
  css: string;
  /** What the server bundle renders, comments (hydration markers) stripped. */
  html: string;
  warnings: string[];
}

export interface AppOptions {
  /** `false` builds the control. */
  shake?: ShakerOptions | false;
  /** Fresh plugins per build, placed before the shaker. */
  plugins?: (() => PluginOption[]) | undefined;
  svelteOptions?: Parameters<typeof svelte>[0];
  config?: InlineConfig;
}

/** Client and server entries every fixture app shares; it supplies `App.svelte`. */
const ENTRIES: Files = {
  'client.ts': `import { hydrate } from 'svelte';\nimport App from './App.svelte';\nhydrate(App, { target: document.body });\n`,
  'server.ts': `import { render } from 'svelte/server';\nimport App from './App.svelte';\nexport const html = () => render(App).body;\n`,
};

/** Write `files` to a fresh directory, run `use` on it, and remove it. */
export async function withApp<T>(files: Files, use: (root: string) => Promise<T>): Promise<T> {
  const root = mkdtempSync(join(HERE, '.shaker-tmp-app-'));
  try {
    for (const [name, content] of Object.entries({ ...ENTRIES, ...files })) {
      mkdirSync(dirname(join(root, name)), { recursive: true });
      writeFileSync(join(root, name), content);
    }
    return await use(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

let builds = 0;

/** Build the client and the server of the app in `root`, and render it. */
export async function buildApp(root: string, options: AppOptions = {}): Promise<BuiltApp> {
  const warnings: string[] = [];
  const customLogger = createLogger('silent');
  customLogger.warn = (message) => void warnings.push(message);
  const outDir = join(root, `out-${builds++}`);
  const output = { client: '', css: '' };
  const { shake = {}, plugins, svelteOptions, config } = options;
  const environment = (input: string): object => ({
    build: {
      outDir: join(outDir, input),
      minify: false,
      rollupOptions: { input: join(root, input), output: { entryFileNames: 'entry.js' } },
    },
  });
  const builder = await createBuilder({
    root,
    configFile: false,
    customLogger,
    logLevel: 'silent',
    builder: {},
    environments: { client: environment('client.ts'), ssr: environment('server.ts') },
    ...config,
    plugins: [
      ...(plugins?.() ?? []),
      ...(shake ? [shaker(shake)] : []),
      svelte({ configFile: false, ...svelteOptions }),
      {
        name: 'test:collect-output',
        generateBundle: {
          order: 'post',
          handler(_options, bundle) {
            if (this.environment.name !== 'client') return;
            for (const chunk of Object.values(bundle)) {
              if (chunk.type === 'chunk') output.client += chunk.code;
              else if (chunk.fileName.endsWith('.css')) output.css += String(chunk.source);
            }
          },
        },
      },
    ],
  });
  await builder.buildApp();
  const server = (await import(pathToFileURL(join(outDir, 'server.ts/entry.js')).href)) as {
    html: () => string;
  };
  return { ...output, html: server.html().replace(/<!--[\s\S]*?-->/g, ''), warnings };
}
