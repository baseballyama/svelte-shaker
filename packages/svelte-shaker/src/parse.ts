import { parse } from 'svelte/compiler';

/**
 * A deliberately loose view of the Svelte + ESTree AST: only the fields read here, each
 * optional.  `value` is `unknown` because it means different things on `Literal` (a
 * literal) and on `Attribute` (true | node | node[]).
 */
export interface AnyNode {
  type: string;
  start: number;
  end: number;
  name?: string | undefined;
  value?: unknown;
  id?: AnyNode | undefined;
  key?: AnyNode | undefined;
  property?: AnyNode | undefined;
  source?: AnyNode | null | undefined;
  local?: AnyNode | undefined;
  imported?: AnyNode | undefined;
  exported?: AnyNode | null | undefined;
  content?: AnyNode | undefined;
  declaration?: AnyNode | null | undefined;
  body?: AnyNode[] | undefined;
  declarations?: AnyNode[] | undefined;
  specifiers?: AnyNode[] | undefined;
  computed?: boolean | undefined;
  shorthand?: boolean | undefined;
  /** `type` on an import or a specifier of one that is erased. */
  importKind?: string | undefined;
}

export interface Root extends AnyNode {
  fragment: AnyNode;
  instance?: AnyNode | null | undefined;
  module?: AnyNode | null | undefined;
  /** The parsed `<svelte:options>`, which the modern AST lifts out of `fragment`. */
  options?: unknown;
}

export function parseSvelte(code: string, filename: string): Root {
  // svelte/compiler's own AST type doesn't line up with this project's looser
  // `AnyNode`-based `Root` — the double cast is a boundary adapter between the
  // two type systems, not an unsound escape.
  return parse(code, { modern: true, filename }) as unknown as Root;
}

/** Matches every `</script` in module text (any case), the sequence that would
 * otherwise close the {@link parseModuleProgram} wrapper early. */
const CLOSING_SCRIPT = /<\/script/gi;

/** What `CLOSING_SCRIPT` is rewritten to: a space after the `<` breaks the
 * `</script\s*>` the Svelte parser scans for, while staying a recognizable
 * marker so a corrupted specifier can be detected afterwards. */
const NEUTRALIZED_SCRIPT = '< /script';

/**
 * Parse a plain `.js`/`.ts` module (NOT a `.svelte` component) and return its
 * top-level ESTree Program, or `null` if it does not parse.  There is no
 * standalone JS parser here, so we reuse the Svelte parser via a `<script module
 * lang="ts">` wrapper: `lang="ts"` is what lets a TypeScript barrel — `export
 * type { … }`, type-only specifiers, annotations, the norm for a design-system
 * `index.ts` — parse where a plain-JS parse would throw.
 *
 * The Svelte parser ends a `<script>` at the first `</script…>` it finds in the
 * RAW text (`read_until(/<\/script\s*>/)`), so a valid module whose text merely
 * MENTIONS `</script>` — in a comment, string, regex or template literal, as an
 * HTML sanitizer or a markdown pipeline routinely does — would close the wrapper
 * early and fail to parse (issue #146).  We break every `</script` in the body
 * before wrapping by inserting a space after the `<`.  In valid JS/TS `</script`
 * only ever occurs inside a comment or a string/regex/template literal (it is
 * never part of executable syntax), so this alters only inert text — with ONE
 * exception a caller does read: a module SPECIFIER that itself contains
 * `</script` (`import x from './a</script>b.js'`).  Rewriting it would silently
 * change which file it resolves to, turning a parse failure into a partial one
 * (a missed escape / an unfollowed export).  Rather than claim such a specifier
 * cannot exist, we detect a rewritten one after parsing and fail the whole
 * module (return `null`), the same loud degrade a parse failure gives — the
 * specifier is absurd (`<`/`>` are invalid in real paths and package names), so
 * this only trades one conservative outcome for another.  The inserted spaces
 * shift byte offsets, but no caller reads spans off this AST — only specifier
 * names and string values.
 *
 * Returns `null` on a genuine parse failure (a JSX body, exotic/bleeding-edge
 * TS) or a specifier the neutralization would corrupt: a call site hidden inside
 * is then unknown, and the linker assumes the worst of the module.
 */
export function parseModuleProgram(code: string, filename: string): AnyNode | null {
  const wrapped = `<script module lang="ts">\n${code.replace(CLOSING_SCRIPT, NEUTRALIZED_SCRIPT)}\n</script>`;
  let program: AnyNode | null;
  try {
    program = parseSvelte(wrapped, filename).module?.content ?? null;
  } catch {
    return null; // unparseable — the caller decides how to degrade (see above)
  }
  // A specifier that carried `</script` was rewritten by the neutralization and
  // no longer names the real module; degrade loudly rather than resolve a lie.
  if (program && hasNeutralizedSpecifier(program)) return null;
  return program;
}

/** Whether any module specifier in `program` was rewritten by {@link parseModuleProgram}. */
function hasNeutralizedSpecifier(program: AnyNode): boolean {
  let corrupted = false;
  visit(program, null, ({ source }) => {
    if (typeof source?.value === 'string' && source.value.includes(NEUTRALIZED_SCRIPT)) {
      corrupted = true;
    }
  });
  return corrupted;
}

/** Pre-order walk over every AST node, skipping erased type-only subtrees. */
export function visit(
  node: AnyNode,
  parent: AnyNode | null,
  enter: (node: AnyNode, parent: AnyNode | null) => void,
): void {
  if (isTypeOnlyNode(node)) return;
  enter(node, parent);
  for (const value of Object.values(node)) {
    for (const child of Array.isArray(value) ? value : [value]) {
      if (typeof child === 'object' && child !== null && typeof child.type === 'string') {
        visit(child as AnyNode, node, enter);
      }
    }
  }
}

/**
 * A subtree that only exists in the types: every `TSType*` node and `interface`.  A name in
 * there (`ComponentProps<typeof Button>`) is erased, so it uses nothing.  `x as T`, `x!` and
 * the like are not among them: they wrap an expression that runs.
 */
function isTypeOnlyNode(node: AnyNode): boolean {
  return node.type.startsWith('TSType') || node.type === 'TSInterfaceDeclaration';
}
