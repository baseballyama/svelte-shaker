/**
 * Turn a {@link CapturedGraph} into the engine's {@link AnalyzeInput}: which tag
 * renders which component, and which components have a consumer the engine cannot
 * read (docs/REARCHITECTURE.md §4.3).
 *
 * Soundness rests on the graph being CLOSED: a bundled component is reachable only
 * from a module of its own graph or through an entry.  So every reference to a
 * component is either a call site the engine attributes, a re-export we follow, or
 * a use that marks the component escaped — there is no fourth, unreported case.
 * Whatever the facts do not explain is caught by comparing them with the imports
 * the bundler itself linked.
 */
import {
  NAMESPACE,
  type CapturedEnvironment,
  type CapturedGraph,
  type CapturedModule,
  type CapturedSvelte,
  type ModuleId,
  type SvelteFacts,
} from './graph.js';
import type { AnalyzeInput, ComponentId, InputFile, ResolvedEdge } from './ir.js';

export interface LinkResult {
  input: AnalyzeInput;
  /** Engine component id -> bundler module id (they differ for a `.svx`, say). */
  moduleIds: Map<ComponentId, ModuleId>;
  /** Bundler ids of every component with a consumer the engine cannot see. */
  escaped: Set<ModuleId>;
}

/** What an exported name denotes, as far as components are concerned. */
type Target =
  | { kind: 'component'; id: ModuleId }
  /** The namespace object of a module: any of its exports may be used. */
  | { kind: 'namespace'; of: ModuleId };

const SVELTE_EXT = '.svelte';

export function linkGraph(graph: CapturedGraph, preserved: Iterable<ModuleId> = []): LinkResult {
  const escaped = new Set<ModuleId>(preserved);
  for (const environment of graph.environments) new EnvironmentLinker(environment, escaped).run();

  const components = mergeComponents(graph, escaped);
  const { engineIds, moduleIds } = assignEngineIds(components.keys());

  const files: InputFile[] = [];
  const edges: ResolvedEdge[] = [];
  for (const [id, { code, renders }] of components) {
    const from = engineIds.get(id)!;
    files.push({ id: from, code });
    for (const [local, child] of renders) {
      const to = engineIds.get(child);
      // A component that did not survive tree-shaking is not analyzed: it is left as
      // written, and the real build verifies that it stays dead.
      if (to !== undefined) edges.push({ from, local, to, kind: edgeKind(local, child) });
    }
  }
  return {
    input: {
      files,
      edges,
      entries: files.map((f) => f.id),
      escaped: [...escaped].flatMap((id) => engineIds.get(id) ?? []),
    },
    moduleIds,
    escaped,
  };
}

/**
 * What `after` does with components that `before` did not, as messages; empty when a
 * decision made on `before` also holds for `after`.  Both describe one environment.
 * Doing LESS is fine: the shake itself removes imports and call sites.
 */
export function graphRegressions(
  before: CapturedEnvironment,
  after: CapturedEnvironment,
): string[] {
  const [old, now] = [before, after].map((environment) => {
    const { input, moduleIds, escaped } = linkGraph({ environments: [environment] });
    return {
      components: new Set(input.files.map((f) => moduleIds.get(f.id)!)),
      edges: new Map(
        input.edges.map(({ from, local, to }) => {
          const [owner, child] = [moduleIds.get(from)!, moduleIds.get(to)!];
          return [JSON.stringify([owner, local, child]), `${owner} now renders ${child}`];
        }),
      ),
      escaped,
    };
  }) as [LinkedView, LinkedView];
  return [
    ...[...now.components]
      .filter((id) => !old.components.has(id))
      .map((id) => `${id} is now part of the bundle`),
    ...[...now.edges].filter(([key]) => !old.edges.has(key)).map(([, message]) => message),
    ...[...now.escaped]
      .filter((id) => !old.escaped.has(id))
      .map((id) => `${id} is now used outside a component's markup`),
  ];
}

interface LinkedView {
  components: Set<ModuleId>;
  edges: Map<string, string>;
  escaped: Set<ModuleId>;
}

/** Resolves what each module of one environment does with the components it can name. */
class EnvironmentLinker {
  private readonly modules: Map<ModuleId, CapturedModule>;
  private readonly escaped: Set<ModuleId>;

  constructor(environment: CapturedEnvironment, escaped: Set<ModuleId>) {
    this.modules = new Map(environment.modules.map((m) => [m.id, m]));
    this.escaped = escaped;
  }

  run(): void {
    for (const module of this.modules.values()) {
      if (module.entry) this.escapeModule(module.id);
      // A module with no surviving code runs nothing, so it consumes nothing.  Its
      // re-exports are still followed, from the modules that import through it.
      if (!module.live) continue;
      if (module.facts === null) {
        for (const id of module.imports) this.escapeModule(id);
        continue;
      }
      if (module.kind === 'svelte') this.linkSvelte(module, module.facts);
      else this.linkJs(module, module.facts);
    }
  }

  private linkJs(
    module: CapturedModule & { kind: 'js' },
    facts: NonNullable<typeof module.facts>,
  ): void {
    const used = new Set(facts.valueUses);
    for (const imp of facts.imports) {
      if (used.has(imp.local)) this.escapeImport(module, imp.source, imp.imported);
    }
    for (const source of facts.dynamicImports) this.escapeSource(module, source);
    this.escapeUnexplained(module, [
      ...facts.imports.map((i) => i.source),
      ...facts.reExports.map((r) => r.source),
      ...facts.starExports,
      ...facts.dynamicImports,
    ]);
  }

  private linkSvelte(module: CapturedSvelte, facts: NonNullable<CapturedSvelte['facts']>): void {
    if (facts.hasHiddenCallers) this.escaped.add(module.id);
    for (const source of facts.untrackedSources) this.escapeSource(module, source);

    const valueUsed = new Set(facts.namespaceValueUses);
    for (const imp of facts.imports) {
      const target = this.lookupImport(module, imp.source, imp.imported);
      // The engine bails a directly bound component used as a value by itself.  A
      // namespace it can only read through `<ns.X/>` tags, so any other use of one —
      // including a namespace re-exported under a name (`import { Dialog }` where
      // Dialog is `export * as`) — is opaque.
      if (target?.kind !== 'namespace') continue;
      if (imp.imported !== NAMESPACE || valueUsed.has(imp.local)) this.escapeModule(target.of);
      else {
        for (const [, path] of memberTagsOf(facts, imp.local)) {
          const member = this.lookupExport(target.of, path[0]!);
          if (member?.kind === 'namespace') this.escapeModule(member.of);
          else if (member && path.length > 1) this.escaped.add(member.id);
        }
      }
    }
    this.escapeUnexplained(module, [
      ...facts.imports.map((i) => i.source),
      ...facts.untrackedSources,
    ]);
  }

  /** Escape whatever the bundler linked to `module` that no parsed specifier explains:
   * a `require`, or an import added after the code we parsed. */
  private escapeUnexplained(module: CapturedModule, sources: string[]): void {
    const explained = new Set(sources.map((s) => module.resolved[s]));
    for (const id of module.imports) if (!explained.has(id)) this.escapeModule(id);
  }

  private escapeSource(module: CapturedModule, source: string): void {
    const id = module.resolved[source];
    if (id !== undefined) this.escapeModule(id);
  }

  private escapeImport(module: CapturedModule, source: string, imported: string): void {
    const target = this.lookupImport(module, source, imported);
    if (target?.kind === 'component') this.escaped.add(target.id);
    else if (target) this.escapeModule(target.of);
  }

  /** Escape every component obtainable from the namespace object of `id`. */
  private escapeModule(id: ModuleId, seen = new Set<ModuleId>()): void {
    if (seen.has(id)) return;
    seen.add(id);
    const module = this.modules.get(id);
    if (!module) return;
    if (module.kind === 'svelte') {
      this.escaped.add(id);
      return;
    }
    // An unparseable module may export anything it imports.
    if (module.facts === null) {
      for (const child of module.imports) this.escapeModule(child, seen);
      return;
    }
    const { facts } = module;
    for (const { source, imported } of facts.reExports)
      this.escapeExported(module, source, imported, seen);
    for (const { local } of facts.localExports) {
      const imp = facts.imports.find((i) => i.local === local);
      if (imp) this.escapeExported(module, imp.source, imp.imported, seen);
    }
    for (const source of facts.starExports) {
      const target = module.resolved[source];
      if (target !== undefined) this.escapeModule(target, seen);
    }
  }

  private escapeExported(
    module: CapturedModule,
    source: string,
    imported: string,
    seen: Set<ModuleId>,
  ): void {
    const target = this.lookupImport(module, source, imported);
    if (target?.kind === 'component') this.escaped.add(target.id);
    else if (target) this.escapeModule(target.of, seen);
  }

  lookupImport(module: CapturedModule, source: string, imported: string): Target | null {
    const id = module.resolved[source];
    if (id === undefined || !this.modules.has(id)) return null;
    return imported === NAMESPACE ? { kind: 'namespace', of: id } : this.lookupExport(id, imported);
  }

  /** What `name`, exported by module `id`, denotes; `null` when not a component. */
  lookupExport(id: ModuleId, name: string, seen = new Set<string>()): Target | null {
    const key = JSON.stringify([id, name]);
    if (seen.has(key)) return null;
    seen.add(key);
    const module = this.modules.get(id);
    if (!module) return null;
    if (module.kind === 'svelte') return name === 'default' ? { kind: 'component', id } : null;
    // The name could denote anything the module imports, so treat it as all of it.
    if (module.facts === null) return { kind: 'namespace', of: id };

    const follow = (source: string, imported: string): Target | null => {
      const next = module.resolved[source];
      if (next === undefined) return null;
      return imported === NAMESPACE
        ? { kind: 'namespace', of: next }
        : this.lookupExport(next, imported, seen);
    };
    const { facts } = module;
    const reExport = facts.reExports.find((r) => r.exported === name);
    if (reExport) return follow(reExport.source, reExport.imported);
    const localExport = facts.localExports.find((e) => e.exported === name);
    if (localExport) {
      const imp = facts.imports.find((i) => i.local === localExport.local);
      return imp ? follow(imp.source, imp.imported) : null;
    }
    // `export *` never forwards `default` (ECMA-262 §16.2.1.7.2), nor a name the module
    // declares itself.
    if (name === 'default' || facts.declaredExports.includes(name)) return null;
    const found = new Map<string, Target>();
    for (const source of facts.starExports) {
      const target = follow(source, name);
      if (target) found.set(JSON.stringify(target), target);
    }
    if (found.size === 0) return null;
    // More than one candidate (only possible when one of them could not be parsed): the
    // name may be any of them, so fall back to everything this module exports.
    return found.size === 1 ? [...found.values()][0]! : { kind: 'namespace', of: id };
  }

  /** Tag -> component for every tag of `module` the engine can attribute. */
  renders(module: CapturedSvelte): Map<string, ModuleId> {
    const out = new Map<string, ModuleId>();
    const { facts } = module;
    if (facts === null) return out;
    for (const imp of facts.imports) {
      const target = this.lookupImport(module, imp.source, imp.imported);
      if (target?.kind === 'component') out.set(imp.local, target.id);
      else if (target && imp.imported === NAMESPACE) {
        for (const [tag, path] of memberTagsOf(facts, imp.local)) {
          const member = this.lookupExport(target.of, path[0]!);
          if (member?.kind === 'component' && path.length === 1) out.set(tag, member.id);
        }
      }
    }
    return out;
  }
}

/** The `<local.…/>` tags of a component, each with its path below `local`. */
function memberTagsOf(facts: SvelteFacts, local: string): [tag: string, path: string[]][] {
  return facts.memberTags
    .filter((tag) => tag.startsWith(`${local}.`))
    .map((tag) => [tag, tag.split('.').slice(1)]);
}

interface MergedComponent {
  code: string;
  renders: Map<string, ModuleId>;
}

/**
 * One program out of every environment's live components.  All environments must share
 * ONE shake result: server HTML hydrated by a client that folded different branches is a
 * hydration mismatch.  A component whose source or bindings differ between environments
 * has no single source to shake, so it is left out and everything it can render escapes.
 */
function mergeComponents(
  graph: CapturedGraph,
  escaped: Set<ModuleId>,
): Map<ModuleId, MergedComponent> {
  const merged = new Map<ModuleId, MergedComponent>();
  const excluded = new Set<ModuleId>();
  for (const environment of graph.environments) {
    const linker = new EnvironmentLinker(environment, escaped);
    for (const module of environment.modules) {
      if (module.kind !== 'svelte' || !module.live) continue;
      const renders = linker.renders(module);
      const previous = merged.get(module.id);
      const divergent =
        previous !== undefined &&
        (previous.code !== module.code || !sameEntries(previous.renders, renders));
      if (divergent || excluded.has(module.id) || module.facts === null) {
        for (const child of [...renders.values(), ...(previous?.renders.values() ?? [])]) {
          escaped.add(child);
        }
        escaped.add(module.id);
        excluded.add(module.id);
        merged.delete(module.id);
        continue;
      }
      merged.set(module.id, { code: module.code, renders });
    }
  }
  return merged;
}

function sameEntries(a: Map<string, string>, b: Map<string, string>): boolean {
  return a.size === b.size && [...a].every(([key, value]) => b.get(key) === value);
}

/** The engine recognizes a component by its `.svelte` suffix, which a bundler id need
 * not have (`Doc.svx`, `Icon.svelte?raw-svg`), so give such a module one. */
function assignEngineIds(ids: Iterable<ModuleId>): {
  engineIds: Map<ModuleId, ComponentId>;
  moduleIds: Map<ComponentId, ModuleId>;
} {
  const engineIds = new Map<ModuleId, ComponentId>();
  const moduleIds = new Map<ComponentId, ModuleId>();
  const all = [...ids];
  const taken = new Set(all);
  for (const id of all) {
    let engineId = id;
    while (!engineId.endsWith(SVELTE_EXT) || (engineId !== id && taken.has(engineId))) {
      engineId += SVELTE_EXT;
    }
    taken.add(engineId);
    engineIds.set(id, engineId);
    moduleIds.set(engineId, id);
  }
  return { engineIds, moduleIds };
}

function edgeKind(local: string, child: ModuleId): ResolvedEdge['kind'] {
  if (local.includes('.')) return 'namespace';
  return child.endsWith(SVELTE_EXT) ? 'default-svelte' : 'barrel';
}
