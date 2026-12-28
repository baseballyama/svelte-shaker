/**
 * What the last build says about the component a linter is looking at
 * (docs/REARCHITECTURE.md §7).  Synchronous, as ESLint rules are.
 *
 * The graph is that of a build, and the files have moved on since.  A changed file is read
 * again, and what it newly imports is followed.  Whatever cannot be followed that way ends in
 * silence: a prop reported by mistake would be deleted.
 */
import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, extname, join, resolve, sep } from 'node:path';
import { explainGraph, type EngineSession } from './engine.js';
import { extractJsFacts, extractSvelteFacts, jsSources, svelteSources } from './facts.js';
import {
  changedAt,
  graphFile,
  isOwnFile,
  loadGraph,
  readIfFile,
  sourceHash,
  withoutStyles,
  type SavedGraph,
} from './graph-file.js';
import type { JsFacts, JsModule, ModuleGraph, ModuleId, SvelteModule } from './graph.js';
import { loadEngine } from './node-engine.js';
import { parseModuleProgram, parseSvelte } from './parse.js';

export interface LintOptions {
  /**
   * Vite's `cacheDir` of the app.  Needed when that option is set, or when the linted file is
   * not inside the app, as a component of a shared package.  By default, the nearest
   * `node_modules/.vite` above the linted file that has a graph.
   */
  cacheDir?: string;
}

/**
 * The declared props of the component `filename` that nothing in the app passes, given that
 * its text is now `source`.  Empty also when that cannot be told.
 *
 * `null` when there is no graph to tell from: the app has to be built with the shaker, or
 * `svelte-shaker capture` run, once.
 */
export function unpassedProps(
  filename: string,
  source: string,
  options: LintOptions = {},
): string[] | null {
  const path = options.cacheDir ? graphFile(options.cacheDir) : findGraph(dirname(filename));
  const app = path === null ? null : openApp(path);
  return app && app.unpassedProps(toId(realPath(filename)), source);
}

/** How long to go without looking whether files changed.  A run over a whole project asks
 * once per component, and nothing is edited meanwhile. */
const REFRESH_AFTER_MS = 1_000;

const DEFAULT_CACHE_DIR = join('node_modules', '.vite');
const JS_EXTENSIONS = ['.ts', '.js', '.mts', '.mjs', '.cts', '.cjs', '.tsx', '.jsx'];
/** What stands for `import.meta.glob`, or `import()` of anything but a plain string: which
 * modules it reaches is only known to the bundler. */
const OPEN_IMPORT = /\bimport\.meta\.glob\b|\bimport\s*\(\s*[^'"\s]/;

/** Thrown where nothing can be said until the next capture. */
class Undecidable extends Error {}

type Module = JsModule | SvelteModule;

/** Paths as Vite writes them. */
const toId = (path: string): ModuleId => (sep === '\\' ? path.replaceAll('\\', '/') : path);

function realPath(path: string): string {
  return existsSync(path) ? realpathSync.native(path) : path;
}

function findGraph(from: string): string | null {
  for (let dir = resolve(from); ; dir = dirname(dir)) {
    const path = graphFile(join(dir, DEFAULT_CACHE_DIR));
    if (existsSync(path)) return path;
    if (dir === dirname(dir)) return null;
  }
}

const apps = new Map<string, { app: App | null; changedAt: number }>();

function openApp(path: string): App | null {
  if (!existsSync(path)) return null;
  const now = changedAt(path);
  let opened = apps.get(path);
  if (opened?.changedAt !== now) {
    const graph = loadGraph(path);
    opened = { app: graph && new App(graph), changedAt: now };
    apps.set(path, opened);
  }
  return opened.app;
}

let session: EngineSession | undefined;

function explain(graph: ModuleGraph): Map<ModuleId, string[]> {
  session ??= new (loadEngine().ShakeSession)();
  try {
    return new Map(explainGraph(session, graph).map((e) => [e.module, e.neverPassed]));
  } catch (error) {
    // One that failed may not be usable again.
    session = undefined;
    throw error;
  }
}

class App {
  readonly #graph: SavedGraph;
  /** What the capture resolved each specifier that is not relative to. */
  readonly #resolved = new Map<string, ModuleId>();
  /** Whether relative imports name files, or a plugin sends some elsewhere. */
  readonly #plainPaths: boolean;
  /** Where to look for components that were added. */
  readonly #roots: string[];

  #refreshedAt = 0;
  /** The files that changed since the capture or were added, with their text. */
  #edited = new Map<ModuleId, string>();
  /** When each file was last seen to change, to read it only then. */
  readonly #read = new Map<ModuleId, { changedAt: number; text: string }>();
  #unpassed: Map<ModuleId, string[]> | undefined;

  constructor(graph: SavedGraph) {
    this.#graph = graph;
    const own = graph.environments.flatMap((e) => e.modules).filter((m) => isOwnFile(m.id));
    let plainPaths = true;
    for (const { id, resolved } of own) {
      for (const [source, target] of Object.entries(resolved)) {
        if (!source.startsWith('.')) this.#resolved.set(source, target);
        else if (isOwnFile(target) && !candidates(source, id).includes(target)) plainPaths = false;
      }
    }
    this.#plainPaths = plainPaths;
    const dirs = [...new Set(own.map((m) => dirname(m.id)))];
    this.#roots = dirs.filter(
      (dir) => !dirs.some((other) => other !== dir && dir.startsWith(`${other}/`)),
    );
  }

  unpassedProps(id: ModuleId, source: string): string[] {
    try {
      this.#refresh();
      if (this.#textOf(id) === source) {
        this.#unpassed ??= explain(this.#current(this.#edited));
        return this.#unpassed.get(id) ?? [];
      }
      return explain(this.#current(new Map(this.#edited).set(id, source))).get(id) ?? [];
    } catch (error) {
      if (error instanceof Undecidable) return [];
      throw error;
    }
  }

  #textOf(id: ModuleId): string | null {
    if (!isOwnFile(id) || !existsSync(id)) return null;
    const now = changedAt(id);
    let read = this.#read.get(id);
    if (read?.changedAt !== now) {
      read = { changedAt: now, text: readIfFile(id) ?? '' };
      this.#read.set(id, read);
    }
    return read.text;
  }

  #refresh(): void {
    if (Date.now() - this.#refreshedAt < REFRESH_AFTER_MS) return;
    const edited = new Map<ModuleId, string>();
    for (const [id, hash] of Object.entries(this.#graph.files)) {
      const text = this.#textOf(id);
      // A file that is gone may still be imported from where we cannot see, so what it did
      // is counted until the next capture.
      if (text !== null && sourceHash(text) !== hash) edited.set(id, text);
    }
    for (const id of this.#addedComponents()) edited.set(id, this.#textOf(id)!);
    this.#refreshedAt = Date.now();
    const same =
      edited.size === this.#edited.size &&
      [...edited].every(([id, text]) => this.#edited.get(id) === text);
    if (same) return;
    this.#edited = edited;
    this.#unpassed = undefined;
  }

  /** Components that appeared since the capture.  Nothing has to import them: a framework finds
   * its routes by their place. */
  *#addedComponents(): Iterable<ModuleId> {
    const dirs = [...this.#roots];
    for (const dir of dirs) {
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const id = `${dir}/${entry.name}`;
        if (entry.isDirectory()) {
          if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) dirs.push(id);
        } else if (entry.name.endsWith('.svelte') && !(id in this.#graph.files)) {
          if (changedAt(id) > this.#graph.startedAt) yield id;
        }
      }
    }
  }

  /** The captured graph, with the files in `edited` as they are now. */
  #current(edited: ReadonlyMap<ModuleId, string>): ModuleGraph {
    const environments = this.#graph.environments.map((environment) => {
      const modules = new Map<ModuleId, Module>();
      // Tree-shaking decided what is live on code that has changed, so everything counts.
      for (const module of environment.modules) modules.set(module.id, { ...module, live: true });
      const queue = [...edited.keys()];
      const updated = new Set<ModuleId>();
      for (const id of queue) {
        if (updated.has(id)) continue;
        updated.add(id);
        const captured = modules.get(id);
        const text = edited.get(id) ?? this.#textOf(id);
        if (text === null) throw new Undecidable();
        const module = this.#update(id, text, captured, modules);
        modules.set(id, module);
        // A plugin had changed the source, so it may have added uses the file does not show.
        const seen = captured?.kind === 'svelte' ? sourceHash(captured.code) : null;
        if (seen !== null && seen !== this.#graph.files[id] && seen !== sourceHash(text)) {
          modules.set(`${id}?captured`, { ...captured!, id: `${id}?captured`, entry: false });
        }
        // What the capture resolved outside the graph, it found to lead to no component.
        for (const [source, target] of Object.entries(module.resolved)) {
          if (captured?.resolved[source] !== target && !modules.has(target)) queue.push(target);
        }
      }
      return { modules: [...modules.values()] };
    });
    return { environments };
  }

  /** `id` as it is now that its text is `text`. */
  #update(
    id: ModuleId,
    text: string,
    captured: Module | undefined,
    modules: ReadonlyMap<ModuleId, Module>,
  ): Module {
    if (OPEN_IMPORT.test(text)) throw new Undecidable();
    const isComponent = captured ? captured.kind === 'svelte' : id.endsWith('.svelte');
    const read = isComponent ? readComponent(id, text) : readJs(id, text);
    const sources = read.kind === 'svelte' ? svelteSources(read.facts) : jsSources(read.facts);
    const resolved = { ...captured?.resolved };
    for (const source of sources) {
      if (Object.hasOwn(resolved, source)) continue;
      const target = this.#resolve(source, id, modules);
      if (target !== null) resolved[source] = target;
    }
    // What the capture found beyond what the text says stays: a plugin may have put it there.
    if (read.kind === 'svelte' && captured?.kind === 'svelte') {
      read.facts.untrackedSources.push(...(captured.facts?.untrackedSources ?? []));
    } else if (read.kind === 'js' && captured?.kind === 'js' && captured.facts) {
      addCaptured(read.facts, captured.facts);
    }
    const explained = new Set(Object.values(captured?.resolved ?? {}));
    const imports = [
      ...(captured?.imports ?? []).filter((target) => !explained.has(target)),
      ...(read.kind === 'svelte' ? svelteSources(read.facts) : jsSources(read.facts)).flatMap(
        (source) => resolved[source] ?? [],
      ),
    ];
    const base = { id, entry: captured?.entry ?? false, live: true };
    return { ...base, ...read, resolved, imports: [...new Set(imports)] };
  }

  /** The module an import that was added names, or `null` for one that cannot lead to a
   * component of the app. */
  #resolve(
    source: string,
    importer: ModuleId,
    modules: ReadonlyMap<ModuleId, Module>,
  ): ModuleId | null {
    if (!source.startsWith('.')) {
      const target = this.#resolved.get(source);
      if (target !== undefined) return modules.has(target) ? target : null;
      if (isBuiltin(source) || isInstalled(source, importer)) return null;
      // An alias, which only the Vite config can resolve.
      throw new Undecidable();
    }
    if (!this.#plainPaths) throw new Undecidable();
    const target = candidates(source, importer).find((id) => modules.has(id) || isFile(id));
    if (target === undefined) throw new Undecidable();
    const extension = extname(target);
    if (modules.has(target) || extension === '.svelte' || JS_EXTENSIONS.includes(extension)) {
      return target;
    }
    return null;
  }
}

function readComponent(
  id: ModuleId,
  text: string,
): Pick<SvelteModule, 'kind' | 'code'> & {
  facts: NonNullable<SvelteModule['facts']>;
} {
  // A stylesheet may be in a language the parser does not know.
  const code = withoutStyles(text);
  try {
    return { kind: 'svelte', code, facts: extractSvelteFacts(parseSvelte(code, id)) };
  } catch {
    // Half-written, as it often is in an editor.
    throw new Undecidable();
  }
}

function readJs(id: ModuleId, text: string): { kind: 'js'; facts: JsFacts } {
  const program = parseModuleProgram(text, id);
  if (program === null) throw new Undecidable();
  return { kind: 'js', facts: extractJsFacts(program) };
}

/**
 * Add to `facts`, read from a file, what the capture saw in the code the plugins made of it.
 * Where both export a name, the file is right.  The names bound by the captured imports are
 * changed, because the file may bind them to something else.
 */
function addCaptured(facts: JsFacts, captured: JsFacts): void {
  const rename = (local: string): string => `captured ${local}`;
  const exported = new Set(
    [...facts.reExports, ...facts.localExports]
      .map((e) => e.exported)
      .concat(facts.declaredExports),
  );
  const isMissing = (e: { exported: string }): boolean => !exported.has(e.exported);
  facts.imports.push(...captured.imports.map((i) => ({ ...i, local: rename(i.local) })));
  facts.valueUses.push(...captured.valueUses.map(rename));
  facts.reExports.push(...captured.reExports.filter(isMissing));
  facts.localExports.push(
    ...captured.localExports.filter(isMissing).map((e) => ({ ...e, local: rename(e.local) })),
  );
  facts.starExports.push(...captured.starExports);
  facts.dynamicImports.push(...captured.dynamicImports);
}

/** The files a relative specifier may mean, in the order Vite tries them. */
function candidates(source: string, importer: ModuleId): ModuleId[] {
  const path = toId(join(dirname(importer), source.replace(/[?#].*$/, '')));
  return [
    path,
    // TypeScript names the file it compiles to.
    ...(/\.[cm]?jsx?$/.test(path) ? [path.replace(/\.([cm]?)js(x?)$/, '.$1ts$2')] : []),
    ...JS_EXTENSIONS.map((extension) => path + extension),
    ...JS_EXTENSIONS.map((extension) => `${path}/index${extension}`),
  ];
}

function isFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() === true;
}

/** Whether `source` names a package, which cannot import from the app. */
function isInstalled(source: string, importer: ModuleId): boolean {
  const name = /^(?:@[^/]+\/)?[^/]+/.exec(source)?.[0];
  if (name === undefined) return false;
  for (let dir = dirname(importer); ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'node_modules', name))) return true;
    if (dir === dirname(dir)) return false;
  }
}
