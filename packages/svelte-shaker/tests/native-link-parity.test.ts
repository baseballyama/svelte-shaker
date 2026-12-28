import { describe, expect, it } from 'vitest';
import {
  NAMESPACE,
  type CapturedEnvironment,
  type CapturedGraph,
  type CapturedModule,
  type JsFacts,
  type SvelteFacts,
} from '../src/graph';
import { TESTS_WASM } from './native-addon';
import { jsLinker, nativeLinker } from './native-link';

// `link.test.ts` states what linking must do, one rule at a time.  The rules interact, so
// both linkers are also compared on random graphs: barrels in cycles, modules that do not
// parse, names behind several `export *`, environments that disagree.

/** Fewer in WebAssembly, which starts an instance per call and runs the same Rust code. */
const GRAPHS = TESTS_WASM ? 300 : 3_000;

/** Mulberry32: a failing seed reproduces its graph. */
function randomOf(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const JS_IDS = ['/a', '/b', '/c', '/d'];
const SVELTE_IDS = ['/A.svelte', '/B.svelte', '/C.svelte', '/D.svx', '/D.svx.svelte'];
const IDS = [...JS_IDS, ...SVELTE_IDS];
const NAMES = ['X', 'Y', 'default'];

class Generator {
  constructor(private readonly random: () => number) {}

  private chance(probability: number): boolean {
    return this.random() < probability;
  }
  private pick<T>(from: readonly T[]): T {
    return from[Math.floor(this.random() * from.length)]!;
  }
  private some<T>(from: readonly T[], probability: number): T[] {
    return from.filter(() => this.chance(probability));
  }
  /** Mostly a name the source can export: a component has only a default. */
  private origin(): { source: string; imported: string } {
    const id = this.pick(IDS);
    const names = SVELTE_IDS.includes(id) && this.chance(0.8) ? ['default'] : NAMES;
    return { source: `.${id}`, imported: this.chance(0.2) ? NAMESPACE : this.pick(names) };
  }

  private bindings(locals: string[]) {
    return locals.map((local) => ({ ...this.origin(), local }));
  }

  private jsFacts(): JsFacts {
    const imports = this.bindings(this.some(['P', 'Q'], 0.4));
    const facts: JsFacts = {
      imports,
      reExports: [],
      starExports: this.some(IDS, 0.12).map((id) => `.${id}`),
      localExports: [],
      declaredExports: [],
      valueUses: this.some(['P', 'Q'], 0.15),
      dynamicImports: this.some(IDS, 0.02).map((id) => `.${id}`),
    };
    // A module exports each name once, whichever way.
    for (const exported of this.some(NAMES, 0.7)) {
      const way = this.random();
      if (way < 0.6) {
        facts.reExports.push({ ...this.origin(), exported });
      } else if (way < 0.85 && imports.length > 0) {
        facts.localExports.push({ local: this.pick(imports).local, exported });
      } else facts.declaredExports.push(exported);
    }
    return facts;
  }

  private svelteFacts(): SvelteFacts {
    const imports = this.bindings(this.some(['P', 'Q', 'R'], 0.5));
    const tags = imports.flatMap(({ local }) => [`${local}.X`, `${local}.Y`, `${local}.X.Y`]);
    return {
      imports,
      untrackedSources: this.some(IDS, 0.02).map((id) => `.${id}`),
      memberTags: this.some(tags, 0.3),
      namespaceValueUses: this.some(['P', 'Q', 'R'], 0.05),
      hasHiddenCallers: this.chance(0.03),
    };
  }

  private module(id: string): CapturedModule {
    const svelte = !JS_IDS.includes(id);
    const parsed = !this.chance(0.05);
    const facts = parsed ? (svelte ? this.svelteFacts() : this.jsFacts()) : null;
    // A specifier may stay unresolved, and a link may have no specifier.
    const targets = this.some(IDS, 0.9);
    const resolved = Object.fromEntries(targets.map((target) => [`.${target}`, target]));
    const mentioned = JSON.stringify(facts);
    const linked = targets.filter((target) => mentioned.includes(`".${target}"`));
    const base = {
      id,
      entry: this.chance(0.04),
      live: this.chance(0.9),
      imports: [...linked, ...this.some(IDS, parsed ? 0.01 : 0.15)],
      resolved,
    };
    return svelte
      ? { ...base, kind: 'svelte', code: `source of ${id}`, facts: facts as SvelteFacts | null }
      : { ...base, kind: 'js', hash: id, facts: facts as JsFacts | null };
  }

  environment(name: string): CapturedEnvironment {
    const modules = this.some(IDS, 0.95).map((id) => this.module(id));
    return { name, consumer: 'client', hydrates: false, modules };
  }

  /** The same app built again, with a module or two that came out differently. */
  variation(of: CapturedEnvironment, name: string): CapturedEnvironment {
    const modules = this.some(of.modules, 0.95).map((module): CapturedModule => {
      const way = this.random();
      if (way < 0.05) return this.module(module.id);
      if (way < 0.08 && module.kind === 'svelte') return { ...module, code: `${module.code}!` };
      return way < 0.15 ? { ...module, live: !module.live } : module;
    });
    return { ...of, name, modules };
  }

  graph(): CapturedGraph {
    const client = this.environment('client');
    const others = this.some(['ssr', 'edge'], 0.4).map((name) => this.variation(client, name));
    return { environments: [client, ...others] };
  }

  preserved(): string[] {
    return this.some(SVELTE_IDS, 0.03);
  }
}

describe.skipIf(!nativeLinker)('the native linker decides what the JS one does', () => {
  it(`on ${GRAPHS} random graphs`, () => {
    let edges = 0;
    let kept = 0;
    let regressions = 0;
    for (let seed = 0; seed < GRAPHS; seed++) {
      const generate = new Generator(randomOf(seed));
      const graph = generate.graph();
      const preserved = generate.preserved();
      const expected = jsLinker.link(graph, preserved);
      expect(nativeLinker!.link(graph, preserved), `seed ${seed}`).toEqual(expected);
      edges += expected.edges.length;
      kept += expected.files.length - expected.escaped.length;

      const [before] = graph.environments;
      const after = generate.variation(before!, 'client');
      const messages = jsLinker.regressions(before!, after);
      expect(nativeLinker!.regressions(before!, after), `seed ${seed}`).toEqual(messages);
      regressions += messages.length;
    }
    // Graphs in which nothing is attributed, or everything escapes, would prove nothing.
    expect(edges).toBeGreaterThan(GRAPHS);
    expect(kept).toBeGreaterThan(GRAPHS);
    expect(regressions).toBeGreaterThan(GRAPHS / 10);
  });

  // WebAssembly throws when a chain exhausts the stack, long after any real one ends.
  it.skipIf(TESTS_WASM)('follows a chain of barrels of any length', () => {
    const length = 20_000;
    const none = { imports: [], reExports: [], localExports: [], declaredExports: [] };
    const modules = Array.from({ length }, (_, i): CapturedModule => {
      const next = i + 1 < length ? `/${i + 1}` : '/C.svelte';
      const last = next === '/C.svelte';
      const facts: JsFacts = {
        ...none,
        reExports: last ? [{ source: 'n', imported: 'default', exported: 'X' }] : [],
        starExports: last ? [] : ['n'],
        valueUses: [],
        dynamicImports: [],
      };
      const links = { imports: [next], resolved: { n: next } };
      return { id: `/${i}`, kind: 'js', hash: '', entry: false, live: true, facts, ...links };
    });
    const facts = (imports: SvelteFacts['imports']): SvelteFacts => ({
      imports,
      untrackedSources: [],
      memberTags: [],
      namespaceValueUses: [],
      hasHiddenCallers: false,
    });
    const component = (id: string, uses: SvelteFacts['imports']): CapturedModule => ({
      id,
      kind: 'svelte',
      code: '',
      entry: false,
      live: true,
      imports: uses.length > 0 ? ['/0'] : [],
      resolved: { n: '/0' },
      facts: facts(uses),
    });
    modules.push(component('/C.svelte', []));
    modules.push(component('/A.svelte', [{ source: 'n', imported: 'X', local: 'X' }]));
    const linked = nativeLinker!.link({
      environments: [{ name: 'client', consumer: 'client', hydrates: false, modules }],
    });
    expect(linked.edges.map((e) => `${e.from} <${e.local}> ${e.to}`)).toEqual([
      '/A.svelte <X> /C.svelte',
    ]);
  });
});
