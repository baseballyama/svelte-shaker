/**
 * The module graph of the last build, kept on disk for the linter
 * (docs/REARCHITECTURE.md §7).
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { CapturedEnvironment, CapturedGraph, ModuleId } from './graph.js';

/** Raised when the format changes; a file of another version counts as absent. */
const VERSION = 1;

export interface SavedGraph extends CapturedGraph {
  version: typeof VERSION;
  /** When the build that produced it started (milliseconds since the epoch). */
  startedAt: number;
  /**
   * {@link sourceHash} of every module that is a file of the app, as it was then; `null` for one
   * that was written to while the build ran.
   */
  files: Record<ModuleId, string | null>;
}

export function graphFile(cacheDir: string): string {
  return join(cacheDir, 'svelte-shaker', 'graph.json');
}

/**
 * Identifies what a source does with components, so without its styles: they are what
 * preprocessors change most, and no component is used in them.
 */
export function sourceHash(source: string): string {
  return createHash('sha256').update(withoutStyles(source)).digest('base64url');
}

export function withoutStyles(source: string): string {
  return source.replace(/<style\b[^>]*>[^]*?<\/style\s*>/g, '');
}

/** `.svelte-kit` holds what SvelteKit generates, anew in every build. */
const NOT_EDITED = /[\\/](?:node_modules|\.svelte-kit)[\\/]/;

/** Whether a module is a file the user edits. */
export function isOwnFile(id: ModuleId): boolean {
  return isAbsolute(id) && !id.includes('?') && !NOT_EDITED.test(id);
}

export function saveGraph(
  cacheDir: string,
  environments: CapturedEnvironment[],
  startedAt: number,
): void {
  const files: SavedGraph['files'] = {};
  for (const { id } of environments.flatMap((e) => e.modules)) {
    if (id in files || !isOwnFile(id)) continue;
    const source = readIfFile(id);
    if (source === null) continue;
    files[id] = changedAt(id) > startedAt ? null : sourceHash(source);
  }
  const graph: SavedGraph = { version: VERSION, startedAt, files, environments };
  const path = graphFile(cacheDir);
  mkdirSync(join(cacheDir, 'svelte-shaker'), { recursive: true });
  // Renamed into place, so that an editor linting meanwhile never reads half a file.
  const partial = `${path}.${process.pid}`;
  writeFileSync(partial, JSON.stringify(graph));
  renameSync(partial, path);
}

/** The graph in `path`, or `null` when there is none this version can read. */
export function loadGraph(path: string): SavedGraph | null {
  const text = readIfFile(path);
  if (text === null) return null;
  const graph = JSON.parse(text) as SavedGraph;
  return graph.version === VERSION ? graph : null;
}

/** When `path` last got its content or its name. */
export function changedAt(path: string): number {
  const { mtimeMs, ctimeMs } = statSync(path);
  return Math.max(mtimeMs, ctimeMs);
}

/** The text of `path`, or `null` when there is no such file. */
export function readIfFile(path: string): string | null {
  try {
    return readFileSync(path, 'utf-8');
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return null;
    throw error;
  }
}
