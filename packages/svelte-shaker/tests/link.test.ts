import { describe, expect, it } from 'vitest';
import { extractJsFacts, extractSvelteFacts } from '../src/facts';
import type { CapturedEnvironment, CapturedModule, JsFacts, SvelteFacts } from '../src/graph';
import { parseModuleProgram, parseSvelte } from '../src/parse';
import { link as linkGraph, regressions, type Linked } from './engine';
import { TESTS_WASM } from './wasm';

// The linker decides which components the engine may fold, so it is tested on its own: a
// graph is written as sources, and every specifier `./x` resolves to `/x`.

interface Extra {
  entry?: boolean;
  live?: boolean;
  /** Modules linked without any specifier in the source to explain them. */
  hidden?: string[];
  unparseable?: true;
}

type Source = string | [code: string, extra: Extra];

function environment(sources: Record<string, Source>, name = 'client'): CapturedEnvironment {
  const has = (id: string): boolean => Object.hasOwn(sources, id);
  const modules = Object.entries(sources).map(([id, source]): CapturedModule => {
    const [code, extra] = typeof source === 'string' ? [source, {}] : source;
    const { entry = false, live = true, hidden = [], unparseable } = extra as Extra;
    const specifiers = [...code.matchAll(/(?:from |import |import\()'(\.[^']+)'/g)].map(
      (m) => m[1]!,
    );
    const resolved = Object.fromEntries(
      specifiers.map((s) => [s, s.slice(1)]).filter(([, target]) => has(target!)),
    ) as Record<string, string>;
    const imports = [...new Set([...Object.values(resolved), ...hidden])];
    const base = { id, entry, live, imports, resolved: unparseable ? {} : resolved };
    if (id.includes('.svelte') || id.endsWith('.svx')) {
      const facts = unparseable ? null : extractSvelteFacts(parseSvelte(code, id));
      return { ...base, kind: 'svelte', code, facts };
    }
    const facts = unparseable ? null : extractJsFacts(parseModuleProgram(code, id)!);
    return { ...base, kind: 'js', hash: code, facts };
  });
  return { name, consumer: name === 'client' ? 'client' : 'server', hydrates: false, modules };
}

const C = `<p>c</p>`;
const script = (code: string, markup = ''): string => `<script>${code}</script>${markup}`;

const link = (sources: Record<string, Source>): Linked =>
  linkGraph({ environments: [environment(sources)] });
const escapedIn = (sources: Record<string, Source>): string[] => link(sources).escaped;
const edgesIn = (sources: Record<string, Source>): string[] =>
  link(sources).edges.map((e) => `${e.from} <${e.local}> ${e.to}`);

describe('call sites the engine can attribute', () => {
  const cases: Record<string, [sources: Record<string, Source>, edge: string]> = {
    'a default import': [
      { '/A.svelte': script(`import C from './C.svelte'`, '<C/>') },
      '/A.svelte <C> /C.svelte',
    ],
    'a named re-export': [
      {
        '/A.svelte': script(`import { X as Y } from './ui'`, '<Y/>'),
        '/ui': `export { default as X } from './C.svelte'`,
      },
      '/A.svelte <Y> /C.svelte',
    ],
    'an import exported again': [
      {
        '/A.svelte': script(`import { X } from './ui'`, '<X/>'),
        '/ui': `import C from './C.svelte'; export { C as X }`,
      },
      '/A.svelte <X> /C.svelte',
    ],
    'a default re-export of a default': [
      {
        '/A.svelte': script(`import X from './ui'`, '<X/>'),
        '/ui': `export { default } from './C.svelte'`,
      },
      '/A.svelte <X> /C.svelte',
    ],
    'export * through several barrels': [
      {
        '/A.svelte': script(`import { X } from './a'`, '<X/>'),
        '/a': `export * from './b'; export * from './c'`,
        '/b': `export * from './a'`,
        '/c': `export { default as X } from './C.svelte'`,
      },
      '/A.svelte <X> /C.svelte',
    ],
    'a namespace member': [
      {
        '/A.svelte': script(`import * as ui from './ui'`, '<ui.X/>'),
        '/ui': `export { default as X } from './C.svelte'`,
      },
      '/A.svelte <ui.X> /C.svelte',
    ],
  };
  for (const [name, [sources, edge]] of Object.entries(cases)) {
    it(name, () => {
      const all = { ...sources, '/C.svelte': C };
      expect(edgesIn(all)).toEqual([edge]);
      expect(escapedIn(all)).toEqual([]);
    });
  }

  it('a component without the `.svelte` suffix, next to one whose name only adds it', () => {
    const { components, edges, escaped } = link({
      '/A.svelte': script(`import D from './D.svx'`, '<D/>'),
      '/D.svx': C,
      '/D.svx.svelte': C,
    });
    expect(edges).toEqual([{ from: '/A.svelte', local: 'D', to: '/D.svx' }]);
    expect(components.sort()).toEqual(['/A.svelte', '/D.svx', '/D.svx.svelte']);
    expect(escaped).toEqual([]);
  });

  // WebAssembly throws when a chain exhausts the stack, long after any real one ends.
  it.skipIf(TESTS_WASM)('through a chain of barrels of any length', () => {
    const length = 20_000;
    const js: JsFacts = {
      imports: [],
      reExports: [],
      starExports: [],
      localExports: [],
      declaredExports: [],
      valueUses: [],
      dynamicImports: [],
    };
    const barrels = Array.from({ length }, (_, i): CapturedModule => {
      const last = i + 1 === length;
      const facts = last
        ? { ...js, reExports: [{ source: 'n', imported: 'default', exported: 'X' }] }
        : { ...js, starExports: ['n'] };
      const next = last ? '/C.svelte' : `/${i + 1}`;
      const links = { imports: [next], resolved: { n: next } };
      return { id: `/${i}`, kind: 'js', hash: '', entry: false, live: true, facts, ...links };
    });
    const [app, child] = environment({ '/A.svelte': C, '/C.svelte': C }).modules;
    const imports = [{ source: 'n', imported: 'X', local: 'X' }];
    const facts = { ...(app!.facts as SvelteFacts), imports };
    const start = { ...app!, facts, imports: ['/0'], resolved: { n: '/0' } } as CapturedModule;
    const { edges } = linkGraph({ environments: [{ modules: [...barrels, start, child!] }] });
    expect(edges).toEqual([{ from: '/A.svelte', local: 'X', to: '/C.svelte' }]);
  });
});

describe('uses that escape a component', () => {
  const NS = `export * as Ns from './parts'`;
  const PARTS = `export { default as X } from './C.svelte'`;
  const cases: Record<string, Record<string, Source>> = {
    'a bundler entry': { '/C.svelte': [C, { entry: true }] },
    'an entry that re-exports it': { '/m': [PARTS, { entry: true }] },
    'an entry that exports an import': {
      '/m': [`import C from './C.svelte'; export { C }`, { entry: true }],
    },
    'an entry with export *': { '/m': [`export * from './p'`, { entry: true }], '/p': PARTS },
    'a value use in JS': { '/m': `import C from './C.svelte'; mount(C)` },
    'an alias in JS': { '/m': `import C from './C.svelte'; export const D = C` },
    'a default export of the binding': { '/m': `import C from './C.svelte'; export default C` },
    'a shorthand property': { '/m': `import C from './C.svelte'; export const r = { C }` },
    'a dynamic import in JS': { '/m': `export const load = () => import('./C.svelte')` },
    'a dynamic import of a barrel': { '/m': `import('./p')`, '/p': PARTS },
    'a namespace object in JS': { '/m': `import * as p from './p'; mount(p.X)`, '/p': PARTS },
    'a link the source does not explain': { '/m': [`run()`, { hidden: ['/C.svelte'] }] },
    'an unexplained link to a barrel': { '/m': [`run()`, { hidden: ['/p'] }], '/p': PARTS },
    'an unparseable importer': { '/m': [`?`, { hidden: ['/C.svelte'], unparseable: true }] },
    'a use through an unparseable barrel': {
      '/A.svelte': script(`import { X } from './p'`, '<X/>'),
      '/p': [`?`, { hidden: ['/C.svelte'], unparseable: true }],
    },
    'an unparseable component': {
      '/A.svelte': [`<x>`, { hidden: ['/C.svelte'], unparseable: true }],
    },
    'a dynamic import in a component': {
      '/A.svelte': script(`const p = import('./C.svelte')`),
    },
    'a dynamic import in markup': {
      '/A.svelte': `{#await import('./C.svelte') then m}<m.default/>{/await}`,
    },
    // The bundler lists a module's links without saying what each is for, so a tag that
    // accounts for one must not hide another use of the same component.
    'a dynamic import next to a plain tag': {
      '/A.svelte': script(`import C from './C.svelte'; const p = import('./C.svelte')`, '<C/>'),
    },
    'a dynamic import next to an unused static one in JS': {
      '/m': `import C from './C.svelte'; export const load = () => import('./C.svelte')`,
    },
    'an import in <script module>': {
      '/A.svelte': `<script module>import C from './C.svelte'</script><C/>`,
    },
    'a re-export from <script module>': {
      '/A.svelte': `<script module>export { default as X } from './C.svelte'</script>`,
    },
    'an import the instance script exports': {
      '/A.svelte': script(`import C from './C.svelte'; export { C as Inner }`),
    },
    'a namespace the instance script exports': {
      '/A.svelte': script(`import * as p from './p'; export { p }`),
      '/p': PARTS,
    },
    'a namespace used as a value': {
      '/A.svelte': script(`import * as p from './p'; const all = Object.values(p)`),
      '/p': PARTS,
    },
    'a computed namespace member': {
      '/A.svelte': script(`import * as p from './p'; let k = 'X'; const D = p[k]`, '<D/>'),
      '/p': PARTS,
    },
    'an imported namespace export': {
      '/A.svelte': script(`import { Ns } from './ui'`, '<Ns.X/>'),
      '/ui': NS,
      '/parts': PARTS,
    },
    'a nested namespace member': {
      '/A.svelte': script(`import * as ui from './ui'`, '<ui.Ns.X/>'),
      '/ui': NS,
      '/parts': PARTS,
    },
  };
  for (const [name, sources] of Object.entries(cases)) {
    it(name, () => expect(escapedIn({ '/C.svelte': C, ...sources })).toContain('/C.svelte'));
  }

  it.each([
    '<svelte:self/>',
    '<svelte:options customElement="x-c"/>',
    '<svelte:options accessors/>',
    '<svelte:options accessors={true}/>',
  ])('%s in the component itself', (markup) =>
    expect(escapedIn({ '/C.svelte': markup })).toEqual(['/C.svelte']),
  );

  it('a `preserve` entry', () => {
    const graph = { environments: [environment({ '/C.svelte': C })] };
    expect(linkGraph(graph, ['/C.svelte']).escaped).toEqual(['/C.svelte']);
  });
});

describe('what does not escape a component', () => {
  const cases: Record<string, Record<string, Source>> = {
    'a barrel nobody takes a value from': { '/m': `export { default as X } from './C.svelte'` },
    'an import nothing reads': { '/m': `import C from './C.svelte'` },
    'a use in a module that was tree-shaken': {
      '/m': [`import C from './C.svelte'; mount(C)`, { live: false }],
    },
    'a type-only mention': { '/m': `import C from './C.svelte'; export let x: typeof C` },
    'a property of the same name': {
      '/m': `import Other from './O.svelte'; run(Other)`,
      '/O.svelte': C,
    },
    'export * without default': {
      '/m': [`export * from './C.svelte'`, { live: true }],
      '/n': `import { x } from './m'; run(x)`,
    },
  };
  for (const [name, sources] of Object.entries(cases)) {
    it(name, () => expect(escapedIn({ '/C.svelte': C, ...sources })).not.toContain('/C.svelte'));
  }

  it('a default that export * does not forward', () => {
    const sources = {
      '/A.svelte': script(`import X from './ui'`, '<X/>'),
      '/ui': `export * from './C.svelte'`,
      '/C.svelte': C,
    };
    expect(edgesIn(sources)).toEqual([]);
  });

  it('a name the barrel declares itself, over the same one behind export *', () => {
    const sources = {
      '/A.svelte': script(`import { X } from './ui'`, '<X/>'),
      '/ui': `export * from './p'; export const X = 1`,
      '/p': `export { default as X } from './C.svelte'`,
      '/C.svelte': C,
    };
    expect(edgesIn(sources)).toEqual([]);
  });
});

describe('several environments', () => {
  const both = (client: Record<string, Source>, server: Record<string, Source>) =>
    linkGraph({ environments: [environment(client), environment(server, 'ssr')] });
  const APP = script(`import C from './C.svelte'`, '<C/>');

  it('an escape in one holds for all, whichever comes first', () => {
    const uses = { '/C.svelte': C, '/m': `import C from './C.svelte'; mount(C)` };
    const plain = { '/C.svelte': C };
    expect(both(uses, plain).escaped).toEqual(['/C.svelte']);
    expect(both(plain, uses).escaped).toEqual(['/C.svelte']);
  });

  it('a component live in only one is still analyzed', () => {
    const { components } = both({ '/A.svelte': APP, '/C.svelte': C }, {});
    expect(components).toEqual(['/A.svelte', '/C.svelte']);
  });

  const divergent: Record<string, Record<string, Source>> = {
    source: { '/A.svelte': `${APP}!`, '/C.svelte': C },
    bindings: { '/A.svelte': APP },
  };
  for (const [what, server] of Object.entries(divergent)) {
    it(`a component whose ${what} differ is left out and its children escape`, () => {
      const client = { '/A.svelte': APP, '/C.svelte': C };
      for (const result of [both(client, server), both(server, client)]) {
        expect(result.components).toEqual(['/C.svelte']);
        expect(result.escaped).toContain('/C.svelte');
      }
    });
  }

  it('stays left out when a third environment agrees with the first', () => {
    const app = { '/A.svelte': APP, '/C.svelte': C };
    const { components, escaped } = linkGraph({
      environments: [
        environment(app),
        environment({ ...app, '/A.svelte': `${APP}!` }, 'ssr'),
        environment(app, 'edge'),
      ],
    });
    expect(components).toEqual(['/C.svelte']);
    expect(escaped).toEqual(['/C.svelte']);
  });
});

describe('graphRegressions', () => {
  const APP = script(`import { X } from './ui'`, '<X/>');
  const UI = `export { default as X } from './C.svelte'`;
  const before = { '/A.svelte': APP, '/ui': UI, '/C.svelte': C, '/D.svelte': C };
  const compare = (after: Record<string, Source>): string[] =>
    regressions(environment(before), environment(after));

  it('accepts the same graph, and one that does less', () => {
    expect(compare(before)).toEqual([]);
    expect(compare({ '/A.svelte': APP })).toEqual([]);
    expect(compare({ ...before, '/A.svelte': [APP, { live: false }] })).toEqual([]);
  });

  it('reports a component that appears', () => {
    expect(compare({ ...before, '/E.svelte': C }).join()).toMatch(/E\.svelte is now part/);
  });

  it('reports a barrel that points a tag elsewhere', () => {
    const after = { ...before, '/ui': `export { default as X } from './D.svelte'` };
    expect(compare(after)).toEqual(['/A.svelte now renders /D.svelte']);
  });

  it('reports a use outside markup', () => {
    const after = { ...before, '/m': `import C from './C.svelte'; mount(C)` };
    expect(compare(after)).toEqual(["/C.svelte is now used outside a component's markup"]);
  });

  it('is not confused by a component that differs between environments', () => {
    const client = environment({ ...before, '/A.svelte': `${APP}!` });
    expect(regressions(client, client)).toEqual([]);
  });
});
