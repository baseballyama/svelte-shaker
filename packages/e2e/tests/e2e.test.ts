import { readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { shaker } from 'svelte-shaker/vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createBuilder, createLogger } from 'vite';

// The e2e package root is one level above this test file.
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const TMP = join(HERE, '.e2e-tmp');

interface RenderBundle {
  render: () => { head: string; body: string };
}

/**
 * Build the client and the server of the app into `outDir`, together: the shaker
 * decides once for both, and declines to shake a server that is built alone.
 * `withShaker` controls whether svelte-shaker is in the plugin chain.
 */
async function buildApp(outDir: string, withShaker: boolean): Promise<string[]> {
  const warnings: string[] = [];
  const customLogger = createLogger('silent');
  customLogger.warn = (message) => void warnings.push(message);
  const builder = await createBuilder({
    root: ROOT,
    logLevel: 'silent',
    customLogger,
    configFile: false,
    builder: {},
    build: { minify: false },
    environments: {
      client: {
        build: {
          outDir: join(outDir, 'client'),
          rollupOptions: { input: join(ROOT, 'src/main.ts') },
        },
      },
      ssr: {
        build: {
          outDir,
          emptyOutDir: false,
          target: 'node22',
          rollupOptions: {
            input: join(ROOT, 'src/entry-server.ts'),
            output: { format: 'es', entryFileNames: '[name].js' },
          },
        },
      },
    },
    plugins: withShaker ? [shaker(), svelte()] : [svelte()],
  });
  await builder.buildApp();
  return warnings;
}

/** The JS a build shipped, client and server. */
function shippedBytes(outDir: string): number {
  return readdirSync(outDir, { recursive: true, encoding: 'utf-8' })
    .filter((name) => name.endsWith('.js'))
    .reduce((total, name) => total + statSync(join(outDir, name)).size, 0);
}

/** Import a built SSR bundle from `outDir` and return its exports. */
async function importBundle(outDir: string): Promise<RenderBundle> {
  const url = pathToFileURL(join(outDir, 'entry-server.js')).href;
  return (await import(url)) as RenderBundle;
}

/**
 * Normalise SSR HTML for comparison: strip framework hydration comments and
 * collapse whitespace so cosmetic differences don't mask real ones.
 */
function normalise(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// ─── test suite ────────────────────────────────────────────────────────────

beforeAll(() => {
  // Start each run with a clean slate to avoid stale build artefacts.
  rmSync(TMP, { recursive: true, force: true });
});

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

describe('no-shaker baseline', () => {
  const outDir = join(TMP, 'control');

  it('builds without the shaker', async () => {
    await buildApp(outDir, false);
  });

  it('render() returns non-empty HTML', async () => {
    const { render } = await importBundle(outDir);
    const { body } = render();
    expect(typeof body).toBe('string');
    expect(body.length).toBeGreaterThan(0);
    // Spot-check that a few pattern markers survived compilation.
    expect(body).toContain('normal mode'); // ShorthandFold — falsy branch
    expect(body).toContain('aliased-default'); // AliasedProp
    expect(body).toContain('rest-props content'); // RestProps
    expect(body).toContain('e2e test'); // TypedProps title
  });
});

describe('differential SSR oracle', () => {
  // Soundness gate: executing the shaken bundle catches dangling references
  // (issue #37 threw `ReferenceError: modeStorageKeyProp is not defined` here),
  // and the HTML comparison catches every other observable divergence.  DO NOT
  // weaken, skip, or special-case these assertions — a failure means the
  // engine over-shook one of the patterns.
  const controlDir = join(TMP, 'control');
  const shakenDir = join(TMP, 'shaken');

  it('builds with the shaker, which does shake', async () => {
    expect(await buildApp(shakenDir, true)).toEqual([]);
    // Otherwise the comparison below would compare the control with itself.
    expect(shippedBytes(shakenDir)).toBeLessThan(shippedBytes(controlDir));
  });

  it('shaken render() HTML matches control (catches over-shaking bugs like #37)', async () => {
    const control = await importBundle(controlDir);
    const shaken = await importBundle(shakenDir);

    const controlResult = control.render();
    const shakenResult = shaken.render();

    expect(normalise(shakenResult.head)).toBe(normalise(controlResult.head));
    expect(normalise(shakenResult.body)).toBe(normalise(controlResult.body));
  });
});
