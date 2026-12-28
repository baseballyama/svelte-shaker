/**
 * The engine as the tests drive it: over files, from the entries of an app.  The plugin's
 * way in, a build, is `./vite-app.ts`.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve as resolvePath } from 'node:path';
import { runInNewContext } from 'node:vm';
import {
  explainGraph,
  graphRegressions,
  shakeGraph,
  type Decision,
  type EngineBinding,
  type Explanation,
  type LoadedProgram,
} from '../src/engine';
import { extractJsFacts, extractSvelteFacts, jsSources, svelteSources } from '../src/facts';
import type { CapturedEnvironment, ModuleGraph } from '../src/graph';
import { loadEngine } from '../src/node-engine';
import { monoOptions, type MonomorphizeOptions } from '../src/options';
import { parseModuleProgram, parseSvelte } from '../src/parse';
import { readGraph, type SourceModule } from '../src/shake';

export type Files = Record<string, string>;

/** The id `source` refers to in `importer`; `null` for what is not a file of the app. */
export type Resolve = (source: string, importer: string) => string | null;
export type ReadFile = (id: string) => string;

export const fsResolve: Resolve = (source, importer) =>
  source.startsWith('.') ? resolvePath(dirname(importer), source) : null;

export const fsReadFile: ReadFile = (id) => readFileSync(id, 'utf-8');

const MODULE = /\.(?:svelte|[cm]?[jt]sx?)$/;

/** Every module reachable from `entries`, as a bundler would hand it to the engine.  The
 * entries are not marked as such: nothing outside `files` passes them a prop. */
export function crawl(
  entries: string | string[],
  resolve: Resolve,
  readFile: ReadFile,
): SourceModule[] {
  const queue = [entries].flat();
  // Only a component has to be there: a type-only module may be named without existing.
  const exists = (id: string): boolean => {
    if (id.endsWith('.svelte')) return true;
    try {
      return readFile(id) !== undefined;
    } catch {
      return false;
    }
  };
  const modules = new Map<string, SourceModule>();
  for (const id of queue) {
    if (modules.has(id)) continue;
    const code = readFile(id);
    const kind = id.endsWith('.svelte') ? 'svelte' : 'js';
    const program = kind === 'js' ? parseModuleProgram(code, id) : null;
    const sources =
      kind === 'svelte'
        ? svelteSources(extractSvelteFacts(parseSvelte(code, id)))
        : jsSources(program && extractJsFacts(program));
    const imports: Record<string, string | null> = {};
    for (const source of sources) {
      const target = resolve(source, id);
      imports[source] = target !== null && MODULE.test(target) && exists(target) ? target : null;
      if (imports[source] !== null) queue.push(imports[source]);
    }
    modules.set(id, { id, kind, code, imports });
  }
  return [...modules.values()];
}

export interface Shaken {
  /** Every component's source after the shake. */
  files: Files;
  /** The specialized copies, by the specifier their owners import. */
  variants: Files;
}

type Mono = boolean | Partial<MonomorphizeOptions>;

export function graphOf(
  entries: string | string[],
  resolve: Resolve,
  readFile: ReadFile,
): ModuleGraph {
  return readGraph({ modules: crawl(entries, resolve, readFile) });
}

/** Lay the decision over the sources it was made on. */
export function applied(graph: ModuleGraph, { changed, variants }: Decision): Shaken {
  const files: Files = {};
  for (const module of graph.environments.flatMap((e) => e.modules)) {
    if (module.kind === 'svelte') files[module.id] = changed.get(module.id) ?? module.code;
  }
  return { files, variants: Object.fromEntries(variants.map((v) => [v.specifier, v.code])) };
}

export async function shakeApp(
  entries: string | string[],
  resolve: Resolve,
  readFile: ReadFile,
  mono: Mono = false,
  preserved: string[] = [],
): Promise<Shaken> {
  const graph = graphOf(entries, resolve, readFile);
  return applied(graph, shakeGraph(loadEngine(), graph, preserved, monoOptions(mono)));
}

/** The shaken sources, without specialized copies. */
export async function svelteShaker(
  entries: string | string[],
  resolve: Resolve,
  readFile: ReadFile,
  preserved: string[] = [],
): Promise<Files> {
  return (await shakeApp(entries, resolve, readFile, false, preserved)).files;
}

export type Literal = string | number | boolean | null | undefined;

export interface Plan {
  bail: boolean;
  reasons: string[];
  constFold: Map<string, Literal>;
  narrow: Map<string, Literal[]>;
  neverPassed: Explanation['neverPassed'];
}

const valueOf = (source: string): Literal => runInNewContext(source) as Literal;

/** What the engine concludes about each component's props. */
export async function analyze(
  entries: string | string[],
  resolve: Resolve,
  readFile: ReadFile,
): Promise<{ plans: Map<string, Plan> }> {
  const plans = new Map<string, Plan>();
  const explained = explainGraph(
    new (loadEngine().ShakeSession)(),
    graphOf(entries, resolve, readFile),
  );
  for (const { module, bail, constant, narrowed, neverPassed } of explained) {
    plans.set(module, {
      bail: bail.length > 0,
      reasons: bail,
      constFold: new Map(constant.map(([name, value]) => [name, valueOf(value)])),
      narrow: new Map(narrowed.map(([name, values]) => [name, values.map(valueOf)])),
      neverPassed,
    });
  }
  return { plans };
}

/** Source no parser accepts, as a bug of the transform might emit. */
const BROKEN = '<script>\n  let x = ;\n</script>\n';

/** Shake with an engine whose first `times` answers break the component `id`. */
export async function shakeWithFault(
  files: Files,
  id: string,
  times: number,
  resolve: Resolve,
): Promise<Files> {
  const real = loadEngine();
  let calls = 0;
  const faulty: EngineBinding = {
    ...real,
    ShakeSession: class {
      readonly #session = new real.ShakeSession();
      load = (input: string): string => this.#session.load(input);
      explain = (): string => this.#session.explain();
      shake(options: string): string {
        const output = JSON.parse(this.#session.shake(options)) as { changed: Files };
        if (calls++ < times) output.changed[id] = BROKEN;
        return JSON.stringify(output);
      }
    },
  };
  const graph = graphOf('/App.svelte', resolve, (file) => files[file]!);
  return applied(graph, shakeGraph(faulty, graph, [], monoOptions(false))).files;
}

export type Linked = LoadedProgram;

/** Which component each tag renders, and which components have uses beyond that. */
export function link(graph: ModuleGraph, preserved: string[] = []): Linked {
  const session = new (loadEngine().ShakeSession)();
  return JSON.parse(session.load(JSON.stringify({ graph, preserved }))) as Linked;
}

export const regressions = (before: CapturedEnvironment, after: CapturedEnvironment): string[] =>
  graphRegressions(loadEngine(), before, after);
