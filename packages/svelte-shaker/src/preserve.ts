import * as path from 'node:path';
import type { ModuleId } from './graph.js';

/**
 * Which of `components` the user's `preserve` entries name, and the entries that name none.
 * An entry is a path, relative to `root` or absolute, of a component or of a directory; no
 * globs.  One that matches nothing is almost always a typo, which leaves the component it
 * was meant for unprotected, so the caller has to report it.
 */
export function partitionPreserve(
  preserve: string[],
  root: string,
  components: ModuleId[],
): { matched: Set<ModuleId>; unmatched: string[] } {
  const matched = new Set<ModuleId>();
  const unmatched: string[] = [];
  for (const entry of preserve) {
    const prefix = path.resolve(root, entry);
    const hits = components.filter((id) => id === prefix || id.startsWith(prefix + path.sep));
    if (hits.length === 0) unmatched.push(entry);
    for (const id of hits) matched.add(id);
  }
  return { matched, unmatched };
}
