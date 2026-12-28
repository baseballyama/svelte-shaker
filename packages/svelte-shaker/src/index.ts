import { loadEngine } from './node-engine.js';
import { createShake, type Shake } from './shake.js';

export type { Variant } from './engine.js';
export type { MonomorphizeOptions } from './options.js';
export type { Shake, ShakeOptions, ShakeResult, SourceGraph, SourceModule } from './shake.js';

/**
 * Slim every component of an app by how the rest of the app uses it.  For bundlers other
 * than Vite, whose plugin is `svelte-shaker/vite`.
 */
export const shake: Shake = createShake(loadEngine);
