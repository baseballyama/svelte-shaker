/**
 * The module graph a bundler actually built, reduced to what the whole-program
 * analysis needs (docs/REARCHITECTURE.md §4.1).  Plain JSON, so it can cross a process
 * or the boundary to the engine unchanged (`engine-rs/src/link.rs` reads it).
 */

/** A bundler module id, verbatim (it may carry a query or a `\0` prefix). */
export type ModuleId = string;

/** The name an import binds from its source: an export name, `default`, or this. */
export const NAMESPACE = '*';

/** One local binding introduced by an `import` declaration. */
export interface ImportBinding {
  source: string;
  imported: string;
  local: string;
}

/** `export { imported as exported } from source`; {@link NAMESPACE} for `export * as`. */
export interface ReExport {
  source: string;
  imported: string;
  exported: string;
}

/** What a plain JS module does with the bindings it imports. */
export interface JsFacts {
  imports: ImportBinding[];
  reExports: ReExport[];
  /** Sources of `export * from '…'`. */
  starExports: string[];
  /** `export { local as exported }` with no `from`. */
  localExports: { local: string; exported: string }[];
  /** Names the module declares and exports itself (`export const X = …`), which shadow
   * the same name behind an `export *`. */
  declaredExports: string[];
  /** Imported locals read anywhere outside an import/export specifier. */
  valueUses: string[];
  /** Sources of `import('…')` with a literal argument. */
  dynamicImports: string[];
}

/** What a `.svelte` source does with the components it imports. */
export interface SvelteFacts {
  /** Imports of the instance `<script>` — the only ones the engine attributes. */
  imports: ImportBinding[];
  /** Sources referenced in a way the engine cannot attribute to a call site: a
   * `<script module>` import or re-export, or a dynamic `import('…')`. */
  untrackedSources: string[];
  /** Rendered dotted tags (`<ns.X/>` -> `ns.X`). */
  memberTags: string[];
  /** Namespace locals read as a value rather than only through `<ns.X/>`. */
  namespaceValueUses: string[];
  /** The component can receive props no call site shows: `<svelte:self>`, or
   * `<svelte:options>` exposing its props publicly. */
  hasHiddenCallers: boolean;
}

interface ModuleBase {
  id: ModuleId;
  /** Reachable from outside the graph (a bundler entry, or nothing imports it). */
  entry: boolean;
  /** Whether any of its code survived the bundler's own tree-shaking. */
  live: boolean;
  /** Every module the bundler linked this one to, statically or dynamically. */
  imports: ModuleId[];
  /** Resolution of each specifier the facts mention (absent = external/unresolved). */
  resolved: Record<string, ModuleId>;
}

export interface JsModule extends ModuleBase {
  kind: 'js';
  /** `null` when the module could not be parsed. */
  facts: JsFacts | null;
}

export interface SvelteModule extends ModuleBase {
  kind: 'svelte';
  /** The source exactly as the Svelte compiler receives it. */
  code: string;
  /** `null` when svelte/compiler cannot parse the source. */
  facts: SvelteFacts | null;
}

/** What the engine decides on: one list of modules per environment the app is built for. */
export interface ModuleGraph {
  environments: { modules: (JsModule | SvelteModule)[] }[];
}

export interface CapturedJs extends JsModule {
  /** Content hash of the final code, to detect that the real build saw another one. */
  hash: string;
}

export type CapturedModule = CapturedJs | SvelteModule;

export interface CapturedEnvironment {
  name: string;
  consumer: 'client' | 'server';
  /** A module of the app itself calls Svelte's `hydrate` (client only). */
  hydrates: boolean;
  /** Every component, and every JS module a component is reachable from. */
  modules: CapturedModule[];
}

export interface CapturedGraph {
  environments: CapturedEnvironment[];
}
