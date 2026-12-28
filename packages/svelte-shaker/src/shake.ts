/** The bundler-independent API, on whatever engine an entry point loads. */
import { shakeGraph, type EngineBinding, type Variant } from './engine.js';
import { extractJsFacts, extractSvelteFacts, jsSources, svelteSources } from './facts.js';
import type { JsModule, ModuleGraph, ModuleId, SvelteModule } from './graph.js';
import { monoOptions, type MonomorphizeOptions } from './options.js';
import { parseModuleProgram, parseSvelte } from './parse.js';

/** One module of the app. */
export interface SourceModule {
  /** Any string that identifies the module; the other modules refer to it by this. */
  id: ModuleId;
  /** `'svelte'` for a component, `'js'` for a JavaScript or TypeScript module. */
  kind: 'svelte' | 'js';
  /** For a component: the source as the Svelte compiler would get it, preprocessed. */
  code: string;
  /**
   * What each import specifier in `code` resolves to, dynamic imports included: the id of a
   * module of the graph, or `null` for one that cannot lead to a component, such as a
   * package or a stylesheet.  Every specifier needs an entry.
   */
  imports: Record<string, ModuleId | null>;
  /** Whether something outside the graph uses the module: the app's entry points. */
  entry?: boolean;
}

/** Every module of the app a component can be reached from, and every component. */
export interface SourceGraph {
  modules: SourceModule[];
}

export interface ShakeOptions {
  /** Components whose props are left as written, by id. */
  preserve?: ModuleId[];
  /**
   * Whether to make specialized copies of components where that makes the app smaller.
   * Default `false`, because the caller then has to serve {@link ShakeResult.variants}.
   */
  monomorphize?: boolean | Partial<MonomorphizeOptions>;
}

export interface ShakeResult {
  /** The source to compile for every component of the graph, by id. */
  files: Record<ModuleId, string>;
  /** The specialized copies the components in `files` import by their `specifier`. */
  variants: Variant[];
  /** Why the props of a component were left as written, for those where they were. */
  kept: Record<ModuleId, string[]>;
}

export type Shake = (graph: SourceGraph, options?: ShakeOptions) => Promise<ShakeResult>;

export function createShake(loadEngine: () => EngineBinding | Promise<EngineBinding>): Shake {
  return async (graph, { preserve = [], monomorphize = false } = {}) => {
    const input = readGraph(graph);
    const mono = monoOptions(monomorphize);
    const { changed, variants, bailed } = shakeGraph(await loadEngine(), input, preserve, mono);
    const components = graph.modules.filter((m) => m.kind === 'svelte');
    return {
      files: Object.fromEntries(components.map((m) => [m.id, changed.get(m.id) ?? m.code])),
      variants,
      kept: bailed,
    };
  };
}

/**
 * Work out what every module does with its imports.
 *
 * The shake is only sound on a graph that is complete: a consumer it is not told about may
 * need what it removes.  So a gap is an error, not something to assume the best about.
 */
export function readGraph({ modules }: SourceGraph): ModuleGraph {
  const ids = new Set(modules.map((m) => m.id));
  if (ids.size !== modules.length) throw new Error('svelte-shaker: two modules have the same id');
  return { environments: [{ modules: modules.map((module) => readModule(module, ids)) }] };
}

function readModule(module: SourceModule, ids: ReadonlySet<ModuleId>): JsModule | SvelteModule {
  const { id, kind, code, entry = false } = module;
  const resolved: Record<string, ModuleId> = {};
  for (const [specifier, target] of Object.entries(module.imports)) {
    if (target === null) continue;
    if (!ids.has(target)) {
      throw new Error(
        `svelte-shaker: ${id} imports ${target}, which is not in the graph. Add it, or map ` +
          `"${specifier}" to null if no component can be reached through it.`,
      );
    }
    resolved[specifier] = target;
  }
  const base = { id, entry, live: true, imports: [...new Set(Object.values(resolved))], resolved };
  if (kind === 'js') {
    const program = parseModuleProgram(code, id);
    const facts = program && extractJsFacts(program);
    requireResolutions(module, jsSources(facts));
    return { ...base, kind, facts };
  }
  const facts = extractSvelteFacts(parseSvelte(code, id));
  requireResolutions(module, svelteSources(facts));
  return { ...base, kind, code, facts };
}

function requireResolutions({ id, imports }: SourceModule, specifiers: string[]): void {
  for (const specifier of specifiers) {
    if (Object.hasOwn(imports, specifier)) continue;
    throw new Error(
      `svelte-shaker: "imports" of ${id} has no entry for "${specifier}". Give the id it ` +
        `resolves to, or null if no component can be reached through it.`,
    );
  }
}
