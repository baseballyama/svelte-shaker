import type { CapturedEnvironment, CapturedGraph, CapturedSvelte } from '../src/graph';
import type { ResolvedEdge } from '../src/ir';
import { graphRegressions, linkGraph } from '../src/link';
import { loadNativeAddon } from './native-addon';

/** What linking decides, in a form both implementations can be compared in. */
export interface Linked {
  /** In program order, which specialization depends on. */
  files: { id: string; module: string }[];
  edges: ResolvedEdge[];
  escaped: string[];
}

export interface Linker {
  link: (graph: CapturedGraph, preserved?: string[]) => Linked;
  regressions: (before: CapturedEnvironment, after: CapturedEnvironment) => string[];
}

interface NativeLinkApi {
  linkGraph: (inputJson: string) => string;
  graphRegressions: (inputJson: string) => string[];
}

const keyOf = (edge: ResolvedEdge): string => JSON.stringify([edge.from, edge.local]);

/** Edges and escapes are sets, so their order means nothing. */
const normalize = ({ files, edges, escaped }: Linked): Linked => ({
  files,
  edges: [...edges].sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : 1)),
  escaped: [...escaped].sort(),
});

export const jsLinker: Linker = {
  link(graph, preserved = []) {
    const { input, moduleIds } = linkGraph(graph, preserved);
    const files = input.files.map(({ id, code }) => {
      const module = moduleIds.get(id)!;
      const isItsSource = graph.environments
        .flatMap((e) => e.modules)
        .some((m) => m.id === module && (m as CapturedSvelte).code === code);
      if (!isItsSource) throw new Error(`${id} was linked with another module's source`);
      return { id, module };
    });
    return normalize({ files, edges: input.edges, escaped: input.escaped ?? [] });
  },
  regressions: (before, after) => graphRegressions(before, after).sort(),
};

const addon = loadNativeAddon<Partial<NativeLinkApi>>();

/** `null` when no native addon was built on this machine. */
export const nativeLinker: Linker | null = addon && {
  link: (graph, preserved = []) =>
    normalize(JSON.parse(addon.linkGraph!(JSON.stringify({ graph, preserved }))) as Linked),
  regressions: (before, after) => addon.graphRegressions!(JSON.stringify({ before, after })).sort(),
};
