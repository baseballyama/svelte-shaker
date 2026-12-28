/** Tuning of the monomorphization: specialized copies of a component per call site. */
export interface MonomorphizeOptions {
  /**
   * The most specialized copies one component may get.  A component that would need more
   * keeps its single, general form.  Default 8.
   */
  maxVariants: number;
  /**
   * The fraction of the affected modules' compiled size a specialization has to save, on top
   * of never growing it.  Default 0: any reduction will do.
   */
  minSavings: number;
}

const DEFAULT_MONOMORPHIZE_OPTIONS: MonomorphizeOptions = { maxVariants: 8, minSavings: 0 };

/** What the engine reads (`MonoOptions` in `engine-rs/src/mono.rs`). */
export interface EngineMonoOptions extends MonomorphizeOptions {
  enabled: boolean;
}

export function monoOptions(option: boolean | Partial<MonomorphizeOptions>): EngineMonoOptions {
  const overrides = typeof option === 'object' ? option : {};
  return { ...DEFAULT_MONOMORPHIZE_OPTIONS, ...overrides, enabled: option !== false };
}
