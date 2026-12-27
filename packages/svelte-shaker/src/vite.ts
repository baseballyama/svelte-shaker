import * as path from 'node:path';
import { compile } from 'svelte/compiler';
import type { Environment, InlineConfig, Plugin, ResolvedConfig, ViteBuilder } from 'vite';
import { analyzeInput } from './analyze.js';
import {
  captureModules,
  liveModuleIds,
  mentionsHydration,
  strayVariantImports,
  withLiveness,
} from './capture.js';
import { partitionPreserve } from './escape-scan.js';
import type { CapturedEnvironment, CapturedModule, ModuleId } from './graph.js';
import type { AnalyzeInput, ComponentId } from './ir.js';
import { graphRegressions, linkGraph } from './link.js';
import { DEFAULT_MONO_OPTIONS, type MonomorphizeOptions } from './mono.js';
import { shakeInputNative, tryLoadNativeEngine } from './native-engine.js';
import type { Parse, ParseCache } from './parse.js';
import {
  CAPTURE_FILE_ENV,
  finishCapture,
  keepFiles,
  onBuildEnd,
  rehearseInChild,
  rehearseInProcess,
  RehearsalComplete,
  serializeInlineConfig,
  type RehearsalTarget,
} from './rehearsal.js';
import { tryLoadRsvelteOwnSize, tryLoadRsvelteParser } from './rsvelte-parse.js';
import { shakeAnalyzed } from './shake.js';

/**
 * Options for the {@link shaker} plugin.  The set below is exhaustive: any other
 * key throws at build start rather than being ignored, because an option we never
 * read is an option the user thinks is applied and is not.
 */
export interface ShakerOptions {
  /**
   * Components whose prop interface is left as written: a Vite-root-relative or absolute
   * path to a component file or a directory, matched as a plain path prefix.
   *
   * The shaker sees every module of the build, so no component needs this to be shaken
   * correctly.  It is an escape hatch, for keeping a component intact while you find out
   * whether a problem comes from the shaker.  Over-listing is always safe.
   */
  preserve?: string[];
  /**
   * Per-call-site monomorphization tuning (docs §13.2).  Monomorphization is ON
   * by default because it is bail-safe and never bloats (the measured net-win
   * gate, docs §3).  `true`/omitted enables it with defaults; an object overrides
   * `maxVariants` / `minSavings`; `false` is the ONLY way to turn it OFF, e.g. to
   * trade a little compression for faster builds.  Raising `maxVariants` lets
   * children with more distinct call-site shapes be specialized — affordable now
   * that the net-win gate only sizes the modules that actually differ (docs §13.2).
   * The always-on passes (unused-prop fold / constant fold / value-set narrowing)
   * have no switch: they are bail-safe and never grow the output.
   */
  monomorphize?: boolean | Partial<Omit<MonomorphizeOptions, 'enabled'>>;
  /**
   * Which engine runs the whole shake (analysis + transform, including
   * monomorphization).  Default `'auto'`.  There are two:
   *  - the NATIVE (Rust, napi) engine parses with rsvelte IN PROCESS and keeps the
   *    ASTs Rust-side, so no whole-program AST crosses a boundary. It is by far the
   *    fastest, but ships as a per-platform prebuilt binary that may not exist for
   *    every install;
   *  - the JS engine needs no prebuilt binary and always works.
   *
   *  - `'auto'` — the native engine if a binary loads, else the JS engine.
   *  - `'rust'` — force the native engine; throws if it cannot be loaded.
   *  - `'js'` — force the JS engine.
   * Both are differentially tested to produce byte-identical output, so the choice
   * only affects speed, never what is shaken.
   */
  engine?: 'auto' | 'js' | 'rust';
  /**
   * How the JS engine parses `.svelte`.  Does NOT apply to the native engine, which
   * always parses with rsvelte IN PROCESS (there is no JS-side parse to pick).
   * Defaults to `'svelte'` (svelte/compiler), because on the JS engine rsvelte's
   * parse is pure overhead (~2x slower) with no downstream benefit.  The JS-side
   * rsvelte parser loads from `@rsvelte/compiler` (a bundled dependency — nothing
   * extra to install, no platform-specific binary).
   *
   * The engine reads only UTF-16 `start`/`end`, never `loc`, so the choice can never
   * affect what renders — it is soundness-neutral, differentially tested to produce
   * byte-identical output either way.  `parser: 'svelte'` also forces the native
   * engine OFF (it cannot honor svelte/compiler), so the shake uses the JS engine.
   * With an explicit `parser: 'rsvelte'` that `@rsvelte/compiler` can't satisfy, the
   * plugin THROWS rather than silently swapping to svelte/compiler, so the same source
   * can't shake differently on another machine: set `parser: 'svelte'` to opt out.
   */
  parser?: 'svelte' | 'rsvelte';
  /**
   * Report how much the shake saved.  Default `false`: a single one-line summary
   * of the whole-program byte reduction is always printed after the build crawl.
   * `true` additionally prints a per-file breakdown (original → shaken size and
   * the delta) for every component that actually shrank, so you can see which
   * files were shaken and by how much.  Reporting only — it never affects output.
   */
  verbose?: boolean;
}

/** A component that the shake actually shrank, with its before/after byte size. */
interface SizeRow {
  id: ComponentId;
  before: number;
  after: number;
}

/** kB with two decimals, the unit Vite itself uses in its build size report. */
function formatKB(bytes: number): string {
  return `${(bytes / 1024).toFixed(2)} kB`;
}

/**
 * Compiled-output size proxy: the bytes the Svelte compiler emits for `code`
 * (client JS + scoped CSS).  This is the number that actually ships, so it
 * captures what the SOURCE-byte total cannot: a dead `{#if}` arm or a removed
 * `<style>` rule shrinks the compiled output far more than its few source bytes
 * suggest.  Reporting-only; `null` if the (always valid) source fails to compile,
 * so the caller can skip it without aborting the build.
 */
function compiledSize(code: string, id: ComponentId): number | null {
  try {
    const { js, css } = compile(code, { generate: 'client', dev: false, filename: id });
    return js.code.length + (css?.code.length ?? 0);
  } catch {
    return null;
  }
}

/**
 * Print what the shake saved.  Always emits a one-line whole-program summary;
 * when `verbose`, also lists each shrunk file (largest saving first).  Sizes are
 * UTF-8 byte lengths of the source the engine consumed vs. produced — the honest
 * "how much smaller is the source we hand to the Svelte compiler" number, not the
 * final post-compile/minify bundle size.
 */
function reportSizes(
  shaken: Record<ComponentId, string>,
  read: (id: ComponentId) => string,
  root: string,
  verbose: boolean,
  log: (msg: string) => void,
): void {
  let totalBefore = 0;
  let totalAfter = 0;
  const rows: SizeRow[] = [];
  for (const [id, after] of Object.entries(shaken)) {
    const beforeBytes = Buffer.byteLength(read(id));
    const afterBytes = Buffer.byteLength(after);
    totalBefore += beforeBytes;
    totalAfter += afterBytes;
    if (afterBytes < beforeBytes) rows.push({ id, before: beforeBytes, after: afterBytes });
  }
  if (totalBefore === 0) return;

  const saved = totalBefore - totalAfter;
  const pct = ((saved / totalBefore) * 100).toFixed(1);
  log(
    `shaken ${rows.length}/${Object.keys(shaken).length} files: ` +
      `${formatKB(totalBefore)} → ${formatKB(totalAfter)} ` +
      `(saved ${formatKB(saved)}, ${pct}%)`,
  );

  if (!verbose) return;
  for (const row of rows.sort((a, b) => b.before - b.after - (a.before - a.after))) {
    const rel = path.relative(root, row.id) || row.id;
    const fileSaved = row.before - row.after;
    const filePct = ((fileSaved / row.before) * 100).toFixed(1);
    log(`  ${rel}: ${formatKB(row.before)} → ${formatKB(row.after)} (-${filePct}%)`);
  }

  // The source-byte delta UNDER-reports the real win: a folded dead branch or a
  // removed `<style>` rule shrinks the compiled output much more than its source.
  // Compiling is costly, so we only do it for the files that actually shrank, and
  // only under `verbose` — it never affects the build, just the visible number.
  let compiledBefore = 0;
  let compiledAfter = 0;
  for (const row of rows) {
    const before = compiledSize(read(row.id), row.id);
    const after = compiledSize(shaken[row.id]!, row.id);
    if (before === null || after === null) continue; // skip the un-compilable
    compiledBefore += before;
    compiledAfter += after;
  }
  if (compiledBefore > 0) {
    const compiledSaved = compiledBefore - compiledAfter;
    const compiledPct = ((compiledSaved / compiledBefore) * 100).toFixed(1);
    log(
      `compiled output (js+css) of shaken files: ` +
        `${formatKB(compiledBefore)} → ${formatKB(compiledAfter)} ` +
        `(saved ${formatKB(compiledSaved)}, ${compiledPct}%)`,
    );
  }
}

/**
 * Resolve the {@link MonomorphizeOptions} from the public option surface.
 * Monomorphization is ON by default (it is bail-safe and never bloats); it is
 * disabled only by an explicit `monomorphize: false`.  An object `monomorphize`
 * overrides the tuning knobs (`maxVariants` / `minSavings`).
 */
function resolveMono(options: ShakerOptions): MonomorphizeOptions {
  if (options.monomorphize === false) return DEFAULT_MONO_OPTIONS;
  const overrides = typeof options.monomorphize === 'object' ? options.monomorphize : {};
  return { ...DEFAULT_MONO_OPTIONS, enabled: true, ...overrides };
}

const PLUGIN_NAME = 'vite-plugin-svelte-shaker';

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * Options that no longer exist: stale key -> what to do instead.  The message carries the
 * migration, because a user who still sets one believes it applies.
 */
const REMOVED_OPTIONS: Record<string, string> = {
  include: 'the shaker now sees every module of the build, so there is nothing to list',
  entries: 'the shaker now sees every module of the build, so there is nothing to list',
  devOnly: 'a file the build does not import, such as a test, is no longer considered',
  exclude: 'the shaker no longer scans directories, so there is no output to skip',
  external: 'use "preserve" to keep a component\'s props as written',
  dev: 'the shaker only runs in `vite build`; use `vite preview` to check the shaken app',
};

/**
 * Every key {@link ShakerOptions} accepts.  The `satisfies` is the point of the
 * table: adding an option to the interface without listing it here fails
 * `pnpm typecheck`, so the accept-list can never drift behind the type and start
 * rejecting a valid config.
 */
const KNOWN_OPTIONS = {
  preserve: true,
  monomorphize: true,
  engine: true,
  parser: true,
  verbose: true,
} satisfies Record<keyof ShakerOptions, true>;

/**
 * Reject anything that is not an option we act on.  A Vite config is external input, and
 * an ignored key still builds while what the user configured quietly does not apply: a
 * misspelled `preserve` would shake the component it was meant to protect.
 */
function assertValidOptions(options: ShakerOptions): void {
  for (const key of Object.keys(options)) {
    if (Object.hasOwn(REMOVED_OPTIONS, key))
      throw new Error(
        `[${PLUGIN_NAME}] the "${key}" option was removed: ${REMOVED_OPTIONS[key]}. ` +
          `Delete it from the plugin options.`,
      );
    if (!Object.hasOwn(KNOWN_OPTIONS, key))
      throw new Error(
        `[${PLUGIN_NAME}] unknown option "${key}". Valid options are: ` +
          `${Object.keys(KNOWN_OPTIONS).join(', ')}. Check the spelling — an option we ` +
          `do not read is an option that does not apply.`,
      );
  }
}

/** The part of vite-plugin-svelte's plugin API that decides what is a component. */
interface SvelteApi {
  filter: { id: { include: (string | RegExp)[]; exclude: (string | RegExp)[] } };
  idParser: (id: ModuleId, ssr: boolean) => { raw?: boolean } | undefined;
}

const SVELTE_PLUGIN = 'vite-plugin-svelte';
const SVELTE_CONFIG_PLUGIN = `${SVELTE_PLUGIN}:config`;
const SVELTE_COMPILE_PLUGIN = `${SVELTE_PLUGIN}:compile`;
const KIT_COMPILE_PLUGIN = 'vite-plugin-sveltekit-compile';
const KIT_ADAPTER_PLUGIN = 'vite-plugin-sveltekit-adapter';
const KIT_SETUP_PLUGIN = 'vite-plugin-sveltekit-setup';

/**
 * Our `transform` must be the last thing that touches a component before the compiler:
 * earlier, a preprocessor could still add a call site we never see; later, there is no
 * Svelte source left.  Vite orders same-phase plugins as the user listed them, so verify
 * that instead of trusting it.
 */
function requireSvelteApi(config: ResolvedConfig): SvelteApi {
  const names = config.plugins.map((p) => p.name);
  const compileAt = names.indexOf(SVELTE_COMPILE_PLUGIN);
  const api = config.plugins.find((p) => p.name === SVELTE_CONFIG_PLUGIN)?.api as
    | SvelteApi
    | undefined;
  if (compileAt === -1 || typeof api?.idParser !== 'function') {
    throw new Error(
      `[${PLUGIN_NAME}] needs @sveltejs/vite-plugin-svelte 7 or later (directly or through ` +
        `sveltekit()) in the same Vite config.`,
    );
  }
  const between = config.plugins
    .slice(names.indexOf(PLUGIN_NAME) + 1, compileAt)
    .filter((p) => !p.name.startsWith(SVELTE_PLUGIN) && transformsInNormalOrder(p))
    .map((p) => p.name);
  if (names.indexOf(PLUGIN_NAME) > compileAt || between.length > 0) {
    throw new Error(
      `[${PLUGIN_NAME}] must come immediately before svelte() / sveltekit() in \`plugins\`` +
        (between.length > 0
          ? `: ${between.join(', ')} could still change a component after the shaker read it.`
          : '.'),
    );
  }
  return api;
}

function transformsInNormalOrder(plugin: Plugin): boolean {
  const hook = plugin.transform;
  return hook !== undefined && (typeof hook === 'function' || hook.order == null);
}

/** A plugin other than ours decides which environments are built, and how. */
function hasForeignBuildApp(config: ResolvedConfig): boolean {
  return config.plugins.some((p) => p.buildApp !== undefined && p.name !== PLUGIN_NAME);
}

/**
 * A SvelteKit app where no page ships JavaScript has no client build to stop the
 * rehearsal at, so stop it where the adapter would run: SvelteKit 3 has a plugin for
 * that, SvelteKit 2 adapts in its `closeBundle`.
 */
function finishBeforeAdapter(config: ResolvedConfig, finish: () => never): void {
  const find = (name: string): Plugin | undefined => config.plugins.find((p) => p.name === name);
  const adapter = find(KIT_ADAPTER_PLUGIN);
  if (adapter) adapter.buildApp = { order: 'post', handler: async () => finish() };
  else {
    const compiler = find(KIT_COMPILE_PLUGIN);
    if (compiler) compiler.closeBundle = { sequential: true, handler: () => finish() };
  }
}

/**
 * Where SvelteKit puts the modules it generates.  It writes them while it loads the
 * config, with the app version inside, and that defaults to the current time: a
 * rehearsal leaves its own version behind, and pages would then name another version
 * than their scripts and never hydrate.
 */
function kitGeneratedDir(config: ResolvedConfig): string {
  const { options } = config.plugins.find((p) => p.name === KIT_SETUP_PLUGIN)!.api as {
    // SvelteKit 2 nests its own options under `kit`; SvelteKit 3 does not.
    options: { kit?: { outDir: string }; outDir: string };
  };
  return path.join((options.kit ?? options).outDir, 'generated');
}

/** The part of the `transform` hook's context we use. */
interface TransformContext {
  environment: Environment;
  error: (message: string) => never;
}

/**
 * Real shaken→original mappings are a later engine milestone (docs/RUST-MIGRATION.md).
 * `{ mappings: '' }` is Rollup's explicit "no map declared"; leaving `map` out would
 * raise SOURCEMAP_BROKEN.
 */
function replaceSource(code: string): { code: string; map: { mappings: '' } } {
  return { code, map: { mappings: '' } };
}

/** The shake decision for a whole app, shared by the builds of all its environments. */
interface ShakePlan {
  /** Shaken source per component the shake changed. */
  changed: Map<ModuleId, string>;
  /** Specialized component source by variant module id. */
  variants: Map<ModuleId, string>;
  /** The component each variant was made from, by module id. */
  originals: Map<ModuleId, ModuleId>;
  /** Variant module id by the specifier the engine wrote. */
  variantIds: Map<string, ModuleId>;
}

/** One app build, from the rehearsal to the last environment's bundle.  Plugin instances
 * of nested builds (SvelteKit 2 builds the client from inside the server build) join it. */
interface Session {
  mode: 'capture' | 'apply';
  /** The only environment this session decides for; `null` for the whole app. */
  environment: string | null;
  /** What the rehearsal saw. */
  environments: CapturedEnvironment[];
  /** `null`: this build is not shaken. */
  plan: ShakePlan | null;
  /** Environments whose real build has begun; building one again is a new app build. */
  started: Set<string>;
}

/**
 * Open sessions, by the inline config every environment of one build shares, so that
 * concurrent builds of one root stay apart.  SvelteKit 2 starts its client build with a
 * config of its own; those builds are found by project instead.  Kept on `globalThis`,
 * because a nested build loads the config, and this module, anew.
 */
interface Sessions {
  byConfig: WeakMap<InlineConfig, Session>;
  byProject: Map<string, Session>;
}

const sessions: Sessions = ((globalThis as { [key: symbol]: Sessions | undefined })[
  Symbol.for('svelte-shaker.sessions')
] ??= { byConfig: new WeakMap(), byProject: new Map() });

/** `<component id>?shaker_variant=<n>`, how the engine names a specialized component. */
const VARIANT_QUERY = 'shaker_variant';
const VARIANT_SPECIFIER = new RegExp(`^(.*)\\?${VARIANT_QUERY}=(\\d+)$`, 's');

/** The stylesheet module a compiled component imports, as vite-plugin-svelte names it. */
const STYLE_ID = /[?&]svelte&type=style&lang\.css$/;

/** The specifier the engine writes into a call site, given its `<id>::v<n>` variant id. */
function variantSpecifier(variantId: string): string {
  const at = variantId.lastIndexOf('::v');
  return `${variantId.slice(0, at)}?${VARIANT_QUERY}=${variantId.slice(at + 3)}`;
}

/**
 * The module a specialized component becomes: `Button.shaker_variant_1.svelte`, a sibling
 * of the real file.  Other plugins then treat it as the component it is, by extension, and
 * the Svelte plugin gives it a stylesheet and a scoping class of its own.  Under a shared
 * class, the rules two variants have in common would be emitted twice, and the second copy
 * would override the first one's modifiers.
 */
function variantModuleId(original: ModuleId, n: string): ModuleId {
  const [, file, extension, query] = /^([^?]*?)(\.[^./\\?]*)?(\?.*)?$/s.exec(original)!;
  return `${file}.${VARIANT_QUERY}_${n}${extension ?? ''}${query ?? ''}`;
}

/**
 * Source-level Svelte tree-shaking as a Vite plugin (docs/REARCHITECTURE.md §4).
 *
 * The build runs twice.  A rehearsal records the graph the user's own pipeline produces,
 * every plugin's effect included; the engine decides on that; the real build then swaps
 * in the shaken sources and checks that it is building the same graph.  When it is not,
 * the decision may be wrong, so the build fails rather than ship it.
 */
export function shaker(options: ShakerOptions = {}): Plugin {
  assertValidOptions(options);
  const mono = resolveMono(options);
  const captureFile = process.env[CAPTURE_FILE_ENV];
  let config: ResolvedConfig;
  let svelteApi: SvelteApi;
  let session: Session | undefined;
  /** Per environment: component sources as the compiler would receive them. */
  const received = new Map<string, Map<ModuleId, string>>();
  /** Per environment: the graph captured by `buildEnd`, awaiting its live modules. */
  const pending = new Map<string, CapturedModule[]>();

  const log = (msg: string): void => config.logger.info(`[svelte-shaker] ${msg}`);
  const warn = (msg: string): void => config.logger.warn(`[svelte-shaker] ${msg}`);
  const isKit = (): boolean => config.plugins.some((p) => p.name === KIT_COMPILE_PLUGIN);
  const projectKey = (): string => JSON.stringify([config.root, options]);
  const findSession = (): Session | undefined =>
    isKit() ? sessions.byProject.get(projectKey()) : sessions.byConfig.get(config.inlineConfig);
  const dropSession = (): void => {
    if (isKit()) sessions.byProject.delete(projectKey());
    else sessions.byConfig.delete(config.inlineConfig);
  };
  const openSession = (environment: string | null): Session => {
    const opened: Session = {
      mode: 'capture',
      environment,
      environments: [],
      plan: null,
      started: new Set(),
    };
    if (isKit()) sessions.byProject.set(projectKey(), opened);
    else sessions.byConfig.set(config.inlineConfig, opened);
    return opened;
  };

  // The JS engine's parser, resolved lazily so `@rsvelte/compiler` is only loaded when a
  // parse needs it; `undefined` means svelte/compiler.  An explicit request that cannot be
  // met throws: a silent swap would shake the same source differently per machine.
  const getParse = (): Parse | undefined => {
    if (options.parser !== 'rsvelte') return undefined;
    const parse = tryLoadRsvelteParser();
    if (!parse)
      throw new Error(
        `[${PLUGIN_NAME}] the "rsvelte" parser could not load its ` +
          'bundled dependency `@rsvelte/compiler` (a broken install, or an environment that ' +
          'can\'t instantiate it). Reinstall dependencies, or set `parser: "svelte"` ' +
          'to use svelte/compiler (the fallback parser).',
      );
    return parse;
  };

  /** Run the engine over a linked program: native when available, else JS. */
  const runEngine = (
    input: AnalyzeInput,
  ): { files: Record<ComponentId, string>; variants: Map<string, string> } => {
    const choice = options.engine ?? 'auto';
    // `parser: 'svelte'` asks for svelte/compiler, which the native engine (always
    // in-process rsvelte) cannot honor.
    const nativeAllowed = options.parser !== 'svelte';
    const native = choice !== 'js' && nativeAllowed ? tryLoadNativeEngine() : null;
    if (!native && choice === 'rust') {
      throw new Error(
        `[${PLUGIN_NAME}] engine: "rust" was requested but the native Rust ` +
          'engine could not be loaded' +
          (nativeAllowed
            ? ' (no prebuilt binary for this platform, or a compatibility mismatch)'
            : ' because `parser: "svelte"` forces it off — the native engine always ' +
              'parses in-process with rsvelte') +
          '. Remove the option (or use engine: "js") to use the JS engine, whose output ' +
          'is byte-identical.',
      );
    }
    if (native) {
      try {
        return shakeInputNative(native, input, mono);
      } catch (error) {
        warn(
          `the native engine failed at runtime (${messageOf(error)}); ` +
            `falling back to the JS engine for this build`,
        );
      }
    }
    const parse = getParse();
    const cache: ParseCache = new Map();
    if (parse)
      for (const { id, code } of input.files) cache.set(id, { code, ast: parse(code, id) });
    const { models, plans } = analyzeInput(input, cache);
    const result = shakeAnalyzed(
      models,
      plans,
      input.entries,
      mono,
      variantSpecifier,
      tryLoadRsvelteOwnSize() ?? (() => null),
    );
    const variants = new Map<string, string>();
    for (const v of result.mono.variants.values()) variants.set(variantSpecifier(v.id), v.code);
    return { files: result.files, variants };
  };

  /** Components the user pinned, by the file part of their module id. */
  const preservedIds = (environments: CapturedEnvironment[]): ModuleId[] => {
    const ids = new Set<ModuleId>();
    for (const { modules } of environments) {
      for (const module of modules) if (module.kind === 'svelte') ids.add(module.id);
    }
    const files = [...ids].map((id) => id.split('?')[0]!);
    const { matched, unmatched } = partitionPreserve(options.preserve, config.root, files);
    if (unmatched.length > 0) {
      warn(
        `\`preserve\` matched no component for ${unmatched.length} ` +
          `entr${unmatched.length === 1 ? 'y' : 'ies'} (check the path, and that a file entry ` +
          `keeps its extension); the intended component is NOT preserved:\n` +
          unmatched.map((e) => `  - ${e}`).join('\n'),
      );
    }
    return [...ids].filter((id) => matched.has(id.split('?')[0]!));
  };

  const makePlan = (environments: CapturedEnvironment[]): ShakePlan | null => {
    const { input, moduleIds } = linkGraph({ environments }, preservedIds(environments));
    if (input.files.length === 0) return null;
    const shaken = runEngine(input);
    const plan: ShakePlan = {
      changed: new Map(),
      variants: new Map(),
      originals: new Map(),
      variantIds: new Map(),
    };
    const sources = new Map<ModuleId, string>();
    const outputs: Record<ModuleId, string> = {};
    for (const { id: engineId, code } of input.files) {
      const id = moduleIds.get(engineId)!;
      const output = shaken.files[engineId]!;
      sources.set(id, code);
      outputs[id] = output;
      if (output !== code) plan.changed.set(id, output);
    }
    for (const [specifier, code] of shaken.variants) {
      const [, component, n] = VARIANT_SPECIFIER.exec(specifier)!;
      const original = moduleIds.get(component!)!;
      const id = variantModuleId(original, n!);
      plan.variantIds.set(specifier, id);
      plan.variants.set(id, code);
      plan.originals.set(id, original);
    }
    reportSizes(outputs, (id) => sources.get(id)!, config.root, options.verbose === true, log);
    return plan.changed.size === 0 ? null : plan;
  };

  /** Why the captured graph cannot be shaken, or `null` when it can.  Server HTML is
   * hydrated by a client that must have made the same folds, so both sides have to be in
   * the one graph the decision is made on. */
  const incompleteness = (environments: CapturedEnvironment[]): string | null => {
    // SvelteKit always builds both; a missing client means no page ships JavaScript.
    if (isKit()) return null;
    const has = (consumer: string): boolean => environments.some((e) => e.consumer === consumer);
    const alone = has('client') ? 'client' : 'server';
    if (alone === 'client' && (has('server') || !environments.some((e) => e.hydrates))) return null;
    return (
      `this command builds only the ${alone} side of an app whose server HTML may be ` +
      `hydrated, and shaking one side alone would break hydration. Build both together ` +
      `with \`vite build --app\``
    );
  };

  /** Rehearse the build and decide.  A build that cannot be rehearsed is left unshaken:
   * it then either succeeds as written or reports the same error itself. */
  const rehearse = async (target: RehearsalTarget, builder?: ViteBuilder): Promise<void> => {
    const own = openSession(target.app ? null : target.environment);
    // An in-process rehearsal resolves the config again through this same instance.
    const outer = config;
    try {
      const refusal = await capture(own, target, builder);
      if (refusal !== null) {
        warn(`skipped the shake: ${refusal}. Every component is compiled as written.`);
        return;
      }
    } finally {
      config = outer;
      own.mode = 'apply';
      received.clear();
      pending.clear();
    }
    try {
      own.plan = makePlan(own.environments);
    } catch (error) {
      // Nothing was decided, so the next build must not join this session.
      dropSession();
      throw error;
    }
  };

  /** Fill `own.environments`; returns why that was not possible, or `null`. */
  const capture = async (
    own: Session,
    target: RehearsalTarget,
    builder: ViteBuilder | undefined,
  ): Promise<string | null> => {
    if (config.build.watch) return 'watch mode rebuilds a graph that keeps changing';
    try {
      const inlineConfig = serializeInlineConfig(config.inlineConfig);
      if (inlineConfig !== null) {
        const restore = isKit() ? keepFiles(kitGeneratedDir(config)) : undefined;
        try {
          own.environments = (await rehearseInChild(config, inlineConfig, target)).environments;
        } finally {
          restore?.();
        }
      } else if (isKit() || (target.app && hasForeignBuildApp(config))) {
        return 'a framework that drives the build needs its Vite config in a config file';
      } else {
        const names = target.app ? Object.keys(builder!.environments) : [target.environment];
        await rehearseInProcess(config, names);
      }
    } catch (error) {
      return `the rehearsal build failed (${messageOf(error)})`;
    }
    return incompleteness(own.environments);
  };

  /** The session `environment`'s build belongs to, if it was opened before it. */
  const joinSession = (environment: Environment): Session | undefined => {
    const open = findSession();
    if (!open || open.started.has(environment.name)) return undefined;
    // SvelteKit 2 builds the client from inside the server's build.
    if (open.environment !== null && open.environment !== environment.name && !isKit())
      return undefined;
    if (open.mode === 'apply') open.started.add(environment.name);
    return open;
  };

  const isCaptureOver = (environment: Environment, seen: CapturedEnvironment[]): boolean => {
    // What SvelteKit does after the client (prerender, adapt) must happen only once.
    if (isKit()) return environment.config.consumer === 'client';
    if (config.builder === undefined) return true;
    const names = new Set(seen.map((e) => e.name));
    return Object.keys(config.environments).every((name) => names.has(name));
  };

  /** The recorded environment this build must reproduce; `null` when not verifying. */
  const rehearsed = (environment: Environment): CapturedEnvironment | null =>
    (session?.mode === 'apply' &&
      session.plan &&
      session.environments.find((e) => e.name === environment.name)) ||
    null;

  const mismatch = (details: string[]): string =>
    `the build differs from its rehearsal, so the shake may have removed code that is ` +
    `needed:\n${details.map((d) => `  - ${d}`).join('\n')}\n` +
    `A plugin probably produces a different result each time it runs. Make it ` +
    `deterministic, or remove the shaker from this build.`;

  const plugin = {
    name: PLUGIN_NAME,
    apply: 'build',

    configResolved(resolved) {
      config = resolved;
      svelteApi = requireSvelteApi(resolved);
      // Let the Svelte plugin's own filter decide what is a component, as it does for
      // its compile step.
      plugin.transform.filter = svelteApi.filter;
      if (captureFile !== undefined) {
        const finish = (): never => finishCapture(findSession()?.environments ?? []);
        finishBeforeAdapter(resolved, finish);
        onBuildEnd(finish);
      }
    },

    buildApp: {
      order: 'pre',
      async handler(builder) {
        if (captureFile !== undefined) {
          openSession(null);
          return;
        }
        await rehearse({ app: true }, builder);
      },
    },

    // The earliest hook of an environment's build, so that a rehearsal is over before any
    // plugin sets up state for the real one in `buildStart`.
    async options() {
      const { environment } = this as unknown as { environment: Environment };
      session = joinSession(environment);
      if (session) return;
      if (captureFile !== undefined) {
        session = openSession(null);
        return;
      }
      await rehearse({ app: false, environment: environment.name });
      session = joinSession(environment);
    },

    resolveId: {
      order: 'pre',
      async handler(source, importer, resolveOptions) {
        const variant = session?.plan?.variantIds.get(source);
        if (variant !== undefined) return variant;
        const original = importer && session?.plan?.originals.get(importer);
        if (!original) return null;
        // The stylesheet is the variant's own.  Anything else it imports is what the
        // component it was made from imports.
        if (STYLE_ID.test(source)) return null;
        return this.resolve(source, original, { ...resolveOptions, skipSelf: true });
      },
    },

    load: {
      order: 'pre',
      // `transform` puts this source back in place after the preprocessors, which have
      // already run on what it was made from.
      handler: (id) => session?.plan?.variants.get(id) ?? null,
    },

    transform: {
      filter: {} as Partial<SvelteApi['filter']>,
      handler(this: TransformContext, code: string, id: ModuleId) {
        const { environment } = this;
        const request = svelteApi.idParser(id, environment.config.consumer === 'server');
        if (!request || request.raw || !session) return null;
        const { mode, plan } = session;
        if (mode === 'apply' && !plan) return null;
        const variant = plan?.variants.get(id);
        if (variant !== undefined) return replaceSource(variant);

        const sources = received.get(environment.name) ?? new Map<ModuleId, string>();
        received.set(environment.name, sources.set(id, code));
        if (mode === 'capture') return null;

        const output = plan!.changed.get(id);
        const recorded = rehearsed(environment);
        if (!recorded) {
          if (output === undefined) return null;
          return this.error(mismatch([`the "${environment.name}" environment was not built`]));
        }
        const before = recorded.modules.find((m) => m.id === id);
        if (before?.kind !== 'svelte') return this.error(mismatch([`${id} was not built`]));
        if (before.code !== code) return this.error(mismatch([`the source of ${id} changed`]));
        return output === undefined ? null : replaceSource(output);
      },
    },

    async buildEnd(error) {
      const { environment } = this;
      if (error) {
        dropSession();
        return;
      }
      const recorded = rehearsed(environment);
      if (session?.mode !== 'capture' && !recorded) return;
      const known = new Map(recorded?.modules.map((m) => [m.id, m]));
      const originals = session?.plan?.originals ?? new Map<ModuleId, ModuleId>();
      const components = received.get(environment.name) ?? new Map<ModuleId, string>();
      const strays = strayVariantImports(this, originals, components, known);
      if (strays.length > 0) this.error(mismatch(strays));
      pending.set(environment.name, await captureModules(this, components, known, originals));
    },

    generateBundle(_options, bundle) {
      const { environment } = this;
      const modules = pending.get(environment.name);
      if (!session || !modules) return;
      const live = liveModuleIds(bundle);
      const { consumer } = environment.config;
      const seen: CapturedEnvironment = {
        name: environment.name,
        consumer,
        hydrates: consumer === 'client' && mentionsHydration(this, live),
        modules: withLiveness(modules, live),
      };
      if (session.mode === 'capture') {
        session.environments.push(seen);
        if (captureFile === undefined) throw new RehearsalComplete();
        if (isCaptureOver(environment, session.environments)) finishCapture(session.environments);
        return;
      }
      const regressions = graphRegressions(rehearsed(environment)!, seen);
      if (regressions.length > 0) this.error(mismatch(regressions));
    },
  } satisfies Plugin;
  return plugin;
}
