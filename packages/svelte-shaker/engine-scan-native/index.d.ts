/**
 * The native-engine compatibility generation. The JS loader
 * (`tryLoadNativeEngine`) checks this and rejects a version-skewed prebuilt binary
 * (→ falls back to the JS engine) rather than silently diverging or mis-calling it.
 * Bumped whenever the exported API or transform semantics make an older binary
 * incompatible with the current JS engine.
 */
export declare function engineApiVersion(): number;

/**
 * The native full-shake session. `parse` parses + retains every file's AST; `shake` runs
 * the whole-program fold + monomorphization over the retained ASTs and returns only the
 * edits.
 *
 * The inner revert cascade (re-parse each emitted file with rsvelte, force-bail the
 * unparseable ones, re-run) is internal; the caller keeps a FINAL svelte/compiler
 * validation as the authority and feeds any residual failure back via `forceBail`.
 */
export declare class ShakeSession {
  constructor();
  /**
   * Parse + retain `{ files: { id, code }[] }`, replacing any retained set. Returns
   * `{ files: { id: string; parseError: boolean }[] }` JSON, in input order. A component
   * that nests too deeply to walk safely is a parse error too.
   */
  parse(inputJson: string): string;
  /**
   * `configJson` is `{ edges: ResolvedEdge[]; entries?: string[]; escaped?: string[];
   * mono?: { enabled: boolean; maxVariants: number; minSavings: number }; forceBail?:
   * string[] }`. Returns `{ files: { [id]: code }; variants: { [specifier]: code } }` JSON.
   *
   * The monomorphization net-win gate's compiled-byte size proxy is computed IN RUST by
   * rsvelte (`session::own_size`), so
   * unlike the JS engine there is NO JS compiler callback — the native path runs the
   * whole gate in-process.
   */
  shake(configJson: string): string;
}
