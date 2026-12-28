/**
 * The generation of this API and of what the engine decides.  `svelte-shaker` refuses an addon
 * of another generation (`src/node-engine.ts`) and runs its WebAssembly build instead.
 */
export declare function engineApiVersion(): number;

/**
 * What a second build does with components that the first did not, as the JSON of a list of
 * messages; empty when a decision made on the first also holds for the second. `inputJson` is
 * `{ before: CapturedEnvironment; after: CapturedEnvironment }`, two captures of one
 * environment.
 */
export declare function graphRegressions(inputJson: string): string;

/**
 * One program. Every string is JSON; `src/engine.ts` of `svelte-shaker` declares the types.
 * A session owns threads until it is garbage collected.
 */
export declare class ShakeSession {
  constructor();
  /**
   * Link and parse the program of `{ graph: ModuleGraph; preserved: string[] }`, replacing any
   * other. Returns a `LoadedProgram`.
   */
  load(inputJson: string): string;
  /**
   * Shake the program with `{ mono: EngineMonoOptions; forceBail: string[] }`. Returns `{
   * changed: { [module]: code }; variants: Variant[]; bailed: { [module]: string[] } }`.
   */
  shake(optionsJson: string): string;
  /** What is known about the props of each component: an `Explanation[]`. */
  explain(): string;
}
