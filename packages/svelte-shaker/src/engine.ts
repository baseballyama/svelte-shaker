/**
 * Drive the Rust engine.  Environment-free: the caller brings the {@link EngineBinding},
 * which is either the native addon or the WebAssembly module.
 */
import type { CapturedEnvironment, ModuleGraph, ModuleId } from './graph.js';
import type { EngineMonoOptions } from './options.js';
import { parseSvelte } from './parse.js';

/** What the native addon and the WebAssembly module both offer. */
export interface EngineBinding {
  ShakeSession: new () => EngineSession;
  graphRegressions: (inputJson: string) => string;
}

/** One loaded program (`engine-scan-native/src/session.rs`).  Every string is JSON. */
export interface EngineSession {
  load: (inputJson: string) => string;
  shake: (optionsJson: string) => string;
  explain: () => string;
}

/** What {@link EngineSession.load} makes of a graph. */
export interface LoadedProgram {
  /** The components the engine analyzes. */
  components: ModuleId[];
  /** Those it cannot parse.  They stay as written, and so does whatever they import. */
  unparsed: ModuleId[];
  /** In `from`, the tag `local` renders `to`. */
  edges: { from: ModuleId; local: string; to: ModuleId }[];
  /** Components with a consumer the engine cannot see. */
  escaped: ModuleId[];
}

/** A specialized copy of a component. */
export interface Variant {
  /** What the shaken call sites import it by. */
  specifier: string;
  /** The component it is a copy of. */
  module: ModuleId;
  /** Tells the copies of one component apart. */
  n: number;
  code: string;
}

export interface Decision {
  program: LoadedProgram;
  /** New source of each component the shake changed. */
  changed: Map<ModuleId, string>;
  variants: Variant[];
  /** Why the props of a component stay as written. */
  bailed: Record<ModuleId, string[]>;
}

/** What is known about the props of one component (`engine-rs/src/lib.rs`). */
export interface Explanation {
  module: ModuleId;
  /** Why its props stay as written; empty when they do not. */
  bail: string[];
  /** Props that always have one value, with its JS source. */
  constant: [name: string, value: string][];
  /** Props that only ever have a few values. */
  narrowed: [name: string, values: string[]][];
  /** Declared props no call site passes. */
  neverPassed: string[];
}

/** How many times a shake is run again without the components whose output is not valid.
 * Each run can only leave more of them alone, so a few settle any real case. */
const MAX_REVERT_ITERATIONS = 3;

function load(
  engine: EngineBinding,
  graph: ModuleGraph,
  preserved: ModuleId[],
): { session: EngineSession; program: LoadedProgram } {
  const session = new engine.ShakeSession();
  const program = JSON.parse(session.load(JSON.stringify({ graph, preserved }))) as LoadedProgram;
  return { session, program };
}

/**
 * Decide what to change in the components of `graph`; those in `preserved` stay as written.
 *
 * svelte/compiler has the last word on the output.  A component it rejects is left as
 * written, which its callers have to account for, so the whole program is shaken again.  If
 * that does not settle, nothing is changed at all.
 */
export function shakeGraph(
  engine: EngineBinding,
  graph: ModuleGraph,
  preserved: ModuleId[],
  mono: EngineMonoOptions,
): Decision {
  const { session, program } = load(engine, graph, preserved);
  const forceBail = new Set<ModuleId>();
  for (let i = 0; i <= MAX_REVERT_ITERATIONS; i++) {
    const { changed, variants, bailed } = JSON.parse(
      session.shake(JSON.stringify({ mono, forceBail: [...forceBail] })),
    ) as Omit<Decision, 'changed' | 'program'> & { changed: Record<ModuleId, string> };
    const outputs = Object.entries(changed);
    const invalid = [
      ...outputs.filter(([id, code]) => !isValid(id, code)).map(([id]) => id),
      ...variants.filter((v) => !isValid(v.module, v.code)).map((v) => v.module),
    ];
    if (invalid.length === 0) {
      return { program, changed: new Map(outputs), variants, bailed };
    }
    for (const id of invalid) forceBail.add(id);
  }
  return { program, changed: new Map(), variants: [], bailed: {} };
}

function isValid(id: ModuleId, code: string): boolean {
  try {
    parseSvelte(code, id);
    return true;
  } catch {
    return false;
  }
}

/** Explain `graph` on `session`, replacing the program it holds.  Threads belong to a session
 * until it is garbage collected, so a caller that asks often has to keep one. */
export function explainGraph(session: EngineSession, graph: ModuleGraph): Explanation[] {
  session.load(JSON.stringify({ graph, preserved: [] }));
  return JSON.parse(session.explain()) as Explanation[];
}

/**
 * What `after` does with components that `before` did not, as messages; empty when a
 * decision made on `before` also holds for `after`.  Both describe one environment.
 */
export function graphRegressions(
  engine: EngineBinding,
  before: CapturedEnvironment,
  after: CapturedEnvironment,
): string[] {
  return JSON.parse(engine.graphRegressions(JSON.stringify({ before, after }))) as string[];
}
