/**
 * Read the module graph out of a running Rollup/Rolldown build (docs/REARCHITECTURE.md
 * §4.1).  Bundler-side but environment-agnostic: it knows the plugin context, not Vite.
 */
import { createHash } from 'node:crypto';
import type { Rollup } from 'vite';
import { extractJsFacts, extractSvelteFacts } from './facts.js';
import type { CapturedModule, ImportBinding, JsFacts, ModuleId, SvelteFacts } from './graph.js';
import { parseSvelte, type AnyNode } from './parse.js';

type PluginContext = Rollup.PluginContext;

/** Tried in order.  Vite strips types and JSX before we look, so plain JS comes first;
 * the rest covers a module some plugin left in its original dialect. */
const JS_DIALECTS = ['js', 'jsx', 'ts', 'tsx'] as const;

/** Svelte's own runtime names `hydrate` everywhere, which says nothing about the app. */
const SVELTE_PACKAGE = /[\\/]node_modules[\\/]svelte[\\/]/;

function contentHash(code: string): string {
  return createHash('sha256').update(code).digest('base64url');
}

function parseJs(context: PluginContext, code: string): JsFacts | null {
  for (const lang of JS_DIALECTS) {
    try {
      // `lang` is Rolldown's; Rollup's parser ignores the unknown option.  The ESTree
      // type of either does not line up with this project's looser `AnyNode`.
      const parse = context.parse as unknown as (code: string, options: object) => AnyNode;
      return extractJsFacts(parse(code, { lang }));
    } catch {
      // Not this dialect.  When none fits, `null` makes the linker assume the worst.
    }
  }
  return null;
}

/**
 * `compiled` describes the module the component became.  Whatever it imports beyond what
 * the source spells out was added on the way (`import.meta.glob` expands after the
 * compiler), so no tag in the source accounts for its use.
 */
function componentFacts(code: string, id: ModuleId, compiled: JsFacts | null): SvelteFacts | null {
  if (!compiled) return null;
  let facts: SvelteFacts;
  try {
    facts = extractSvelteFacts(parseSvelte(code, id));
  } catch {
    // The compiler will report a genuine syntax error itself.  A source only a custom
    // compiler understands is not ours to rewrite; `null` makes the linker leave it.
    return null;
  }
  const keyOf = (binding: ImportBinding): string =>
    JSON.stringify([binding.source, binding.imported, binding.local]);
  const written = new Set(facts.imports.map(keyOf));
  facts.untrackedSources.push(
    ...compiled.imports.filter((binding) => !written.has(keyOf(binding))).map((b) => b.source),
    ...compiled.reExports.map((r) => r.source),
    ...compiled.starExports,
    ...compiled.dynamicImports,
  );
  return facts;
}

function linkedIds(info: Rollup.ModuleInfo): ModuleId[] {
  return [...new Set([...info.importedIds, ...info.dynamicallyImportedIds])];
}

/** The components of the graph and every module they are reachable from. */
function modulesReachingComponents(
  context: PluginContext,
  components: ReadonlyMap<ModuleId, string>,
): Rollup.ModuleInfo[] {
  const reached = new Map<ModuleId, Rollup.ModuleInfo>();
  const queue = [...components.keys()];
  for (const id of queue) {
    if (reached.has(id)) continue;
    const info = context.getModuleInfo(id);
    if (!info) continue;
    reached.set(id, info);
    queue.push(...info.importers, ...info.dynamicImporters);
  }
  return [...reached.values()];
}

/**
 * Imports of a specialized component that the component it was made from did not have.
 * `variants` maps the one's id to the other's.
 */
export function strayVariantImports(
  context: PluginContext,
  variants: ReadonlyMap<ModuleId, ModuleId>,
  components: ReadonlyMap<ModuleId, string>,
  known: ReadonlyMap<ModuleId, CapturedModule>,
): string[] {
  const relevant = new Set(modulesReachingComponents(context, components).map((m) => m.id));
  const strays: string[] = [];
  for (const [variant, original] of variants) {
    const info = context.getModuleInfo(variant);
    if (!info) continue;
    const linked = new Set(known.get(original)?.imports);
    for (const id of linkedIds(info)) {
      // Another helper of Svelte's runtime, say, cannot lead to a component.
      if (!relevant.has(id) || linked.has(id) || variants.has(id)) continue;
      strays.push(`${variant} imports ${id}, which ${original} did not`);
    }
  }
  return strays;
}

/**
 * Describe every module of the finished graph that can name a component.  `components`
 * holds the source the Svelte compiler received for each.  `live` is only known once the
 * bundle is generated (see {@link withLiveness}).
 *
 * `known` holds an earlier description of the same graph: a module that is unchanged, and
 * links nothing new, keeps it instead of being parsed again.  `variants` are the shake's
 * own modules, which are not part of that description (see {@link strayVariantImports}).
 */
export async function captureModules(
  context: PluginContext,
  components: ReadonlyMap<ModuleId, string>,
  known: ReadonlyMap<ModuleId, CapturedModule> = new Map(),
  variants: ReadonlyMap<ModuleId, ModuleId> = new Map(),
): Promise<CapturedModule[]> {
  const modules = modulesReachingComponents(context, components);
  return Promise.all(
    modules
      .filter((m) => !variants.has(m.id))
      .map(async (info): Promise<CapturedModule> => {
        const { id } = info;
        const imports = linkedIds(info);
        const previous = known.get(id);
        if (previous && isUnchanged(previous, info, imports, components.get(id))) return previous;
        const base = {
          id,
          entry: info.isEntry || info.importers.length + info.dynamicImporters.length === 0,
          live: false,
          imports,
        };
        const source = components.get(id);
        if (source !== undefined) {
          const facts = componentFacts(source, id, parseJs(context, info.code ?? ''));
          // `customElement` can also be switched on from the plugin's options, where only
          // the compiled output shows it.
          if (facts && /\bcreate_custom_element\b/.test(info.code ?? '')) {
            facts.hasHiddenCallers = true;
          }
          const resolved = await resolveAll(context, id, imports, svelteSources(facts));
          return { ...base, kind: 'svelte', code: source, facts, resolved };
        }
        const code = info.code ?? '';
        const facts = parseJs(context, code);
        const resolved = await resolveAll(context, id, imports, jsSources(facts));
        return { ...base, kind: 'js', hash: contentHash(code), facts, resolved };
      }),
  );
}

function svelteSources(facts: SvelteFacts | null): string[] {
  return facts ? [...facts.imports.map((i) => i.source), ...facts.untrackedSources] : [];
}

function jsSources(facts: JsFacts | null): string[] {
  if (!facts) return [];
  return [
    ...facts.imports.map((i) => i.source),
    ...facts.reExports.map((r) => r.source),
    ...facts.starExports,
    ...facts.dynamicImports,
  ];
}

/**
 * Resolve `sources` as the bundler did.  Its module info lists the ids it linked but not
 * which specifier each came from, so we ask the resolver again and keep an answer only
 * if it is one of the linked ids; the linker treats a link nothing explains as a use.
 */
async function resolveAll(
  context: PluginContext,
  importer: ModuleId,
  linked: ModuleId[],
  sources: string[],
): Promise<Record<string, ModuleId>> {
  const known = new Set(linked);
  const resolved: [string, ModuleId][] = [];
  await Promise.all(
    [...new Set(sources)].map(async (source) => {
      let id: string | undefined;
      try {
        id = (await context.resolve(source, importer))?.id;
      } catch {
        // A plugin may reject a specifier the compiler already erased (a types-only
        // subpath).  Unresolved is the conservative answer.
      }
      if (id !== undefined && known.has(id)) resolved.push([source, id]);
    }),
  );
  // Sorted so the captured graph does not depend on resolver timing.
  return Object.fromEntries(resolved.sort(([a], [b]) => (a < b ? -1 : 1)));
}

function isUnchanged(
  previous: CapturedModule,
  info: Rollup.ModuleInfo,
  imports: ModuleId[],
  source: string | undefined,
): boolean {
  if (info.isEntry && !previous.entry) return false;
  const linked = new Set(previous.imports);
  if (!imports.every((id) => linked.has(id))) return false;
  return previous.kind === 'svelte'
    ? previous.code === source
    : previous.hash === contentHash(info.code ?? '');
}

/** Fill in which modules survived tree-shaking. */
export function withLiveness(
  modules: CapturedModule[],
  live: ReadonlySet<ModuleId>,
): CapturedModule[] {
  return modules.map((module) => ({ ...module, live: live.has(module.id) }));
}

/** The modules with code left in the bundle after tree-shaking. */
export function liveModuleIds(bundle: Rollup.OutputBundle): Set<ModuleId> {
  const live = new Set<ModuleId>();
  for (const output of Object.values(bundle)) {
    if (output.type !== 'chunk') continue;
    for (const [id, module] of Object.entries(output.modules)) {
      if (module.renderedLength > 0) live.add(id);
    }
  }
  return live;
}

/** Whether a surviving module outside Svelte itself mentions `hydrate`.  Textual on
 * purpose: a false positive costs the shake, a miss would break hydration. */
export function mentionsHydration(context: PluginContext, live: Iterable<ModuleId>): boolean {
  for (const id of live) {
    if (SVELTE_PACKAGE.test(id)) continue;
    if (/\bhydrate\b/.test(context.getModuleInfo(id)?.code ?? '')) return true;
  }
  return false;
}
