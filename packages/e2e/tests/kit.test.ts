import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { unpassedProps } from 'svelte-shaker/lint';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', 'kit');
const BUILD = join(APP, 'build');
const GRAPH = join(APP, '../node_modules/.vite/svelte-shaker/graph.json');
const BUILD_TIMEOUT_MS = 60_000;

function shipped(extension: string): string {
  return readdirSync(BUILD, { recursive: true, encoding: 'utf-8' })
    .filter((name) => extname(name) === extension)
    .map((name) => readFileSync(join(BUILD, name), 'utf-8'))
    .join('\n');
}

function clean(): void {
  for (const dir of ['build', '.svelte-kit'])
    rmSync(join(APP, dir), { recursive: true, force: true });
}

describe('a SvelteKit app', () => {
  // SvelteKit builds the app in the working directory, so it gets a process of its own.
  beforeAll(() => {
    clean();
    const vite = join(
      dirname(createRequire(import.meta.url).resolve('vite/package.json')),
      'bin/vite.js',
    );
    execFileSync(process.execPath, [vite, 'build'], {
      cwd: APP,
      env: { ...process.env, NODE_ENV: 'production' },
    });
  }, BUILD_TIMEOUT_MS);
  afterAll(clean);

  it('is shaken', () => {
    expect(shipped('.html')).toContain('shown');
    expect(shipped('.js')).not.toContain('never rendered');
  });

  // The page hands its data over in a global named after the app version, which defaults
  // to the build time.  SvelteKit writes it to a file that the rehearsal writes too.
  it('has pages and scripts that agree on the version they were built as', () => {
    const globals = (text: string): string[] => [
      ...new Set(text.match(/(?<=__sveltekit_)[a-z0-9]+(?=\b)/g)),
    ];
    const inPages = globals(shipped('.html'));
    expect(inPages).toHaveLength(1);
    expect(globals(shipped('.js'))).toEqual(inPages);
  });

  it('tells the linter which props are never passed, after a capture as after the build', () => {
    const lint = (): string[] | null => {
      const file = join(APP, 'src/lib/Badge.svelte');
      return unpassedProps(file, readFileSync(file, 'utf-8'));
    };
    expect(lint()).toEqual(['loud']);
    rmSync(GRAPH);
    expect(lint()).toBeNull();
    const cli = fileURLToPath(new URL('../../svelte-shaker/dist/cli.js', import.meta.url));
    execFileSync(process.execPath, [cli, 'capture'], { cwd: APP });
    expect(lint()).toEqual(['loud']);
  });
});
