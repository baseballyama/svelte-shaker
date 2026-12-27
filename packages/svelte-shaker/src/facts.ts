/**
 * Read off one module's AST how it uses what it imports (docs/REARCHITECTURE.md §4.3).
 * Pure syntax: no resolution, no IO.  Anything read ambiguously is reported as a use,
 * because a missed use is a missed consumer and a spurious one only costs a fold.
 */
import { NAMESPACE, type ImportBinding, type JsFacts, type SvelteFacts } from './graph.js';
import { isTypeOnlyNode, isValueUse } from './model.js';
import type { AnyNode, Root } from './parse.js';

const LITERAL_IMPORT_TYPES = new Set(['Literal', 'StringLiteral']);

export function extractJsFacts(program: AnyNode): JsFacts {
  const facts: JsFacts = {
    imports: [],
    reExports: [],
    starExports: [],
    localExports: [],
    declaredExports: [],
    valueUses: [],
    dynamicImports: [],
  };
  for (const stmt of program.body ?? []) {
    if (stmt.type === 'ImportDeclaration') facts.imports.push(...bindingsOf(stmt));
    else if (stmt.type === 'ExportAllDeclaration') {
      const source = sourceOf(stmt)!;
      const exported = nameOf(stmt.exported);
      if (exported === undefined) facts.starExports.push(source);
      else facts.reExports.push({ source, imported: NAMESPACE, exported });
    } else if (stmt.type === 'ExportNamedDeclaration') {
      const source = sourceOf(stmt);
      for (const spec of stmt.specifiers ?? []) {
        const local = nameOf(spec.local)!;
        const exported = nameOf(spec.exported)!;
        if (source === undefined) facts.localExports.push({ local, exported });
        else facts.reExports.push({ source, imported: local, exported });
      }
      if (stmt.declaration) facts.declaredExports.push(...declaredNames(stmt.declaration));
    }
  }

  const importedLocals = new Set(facts.imports.map((i) => i.local));
  const uses = new Set<string>();
  visit(program, null, (node, parent) => {
    collectDynamicImport(node, facts.dynamicImports);
    // `<Widget/>` in JSX reads the binding just as an expression does.
    if (node.type !== 'Identifier' && node.type !== 'JSXIdentifier') return;
    if (node.name && importedLocals.has(node.name) && !isSpecifier(parent)) uses.add(node.name);
  });
  facts.valueUses = [...uses];
  // `export { x as y }` of a name that is not an import declares `y` here.
  facts.declaredExports.push(
    ...facts.localExports.filter((e) => !importedLocals.has(e.local)).map((e) => e.exported),
  );
  facts.localExports = facts.localExports.filter((e) => importedLocals.has(e.local));
  return facts;
}

export function extractSvelteFacts(ast: Root): SvelteFacts {
  const facts: SvelteFacts = {
    imports: [],
    untrackedSources: [],
    memberTags: [],
    namespaceValueUses: [],
    hasHiddenCallers: exposesProps(ast.options),
  };
  for (const stmt of ast.instance?.content?.body ?? []) {
    if (stmt.type === 'ImportDeclaration') facts.imports.push(...bindingsOf(stmt));
  }
  // `export { Child }` hands an import to whoever binds this component's instance.
  const exported = new Set(
    (ast.instance?.content?.body ?? [])
      .filter((stmt) => stmt.type === 'ExportNamedDeclaration')
      .flatMap((stmt) => (stmt.specifiers ?? []).map((spec) => nameOf(spec.local))),
  );
  for (const { local, source } of facts.imports) {
    if (exported.has(local)) facts.untrackedSources.push(source);
  }
  for (const stmt of ast.module?.content?.body ?? []) {
    const source = sourceOf(stmt);
    if (source !== undefined) facts.untrackedSources.push(source);
  }

  const namespaces = new Set(
    facts.imports.filter((i) => i.imported === NAMESPACE).map((i) => i.local),
  );
  const members = new Set<string>();
  const uses = new Set<string>();
  for (const root of [ast.fragment, ast.instance, ast.module]) {
    if (!root) continue;
    visit(root, null, (node, parent) => {
      collectDynamicImport(node, facts.untrackedSources);
      if (node.type === 'Component' && node.name?.includes('.')) members.add(node.name);
      // Its attributes are a call site of the component itself, which the engine does
      // not read.
      if (node.type === 'SvelteSelf') facts.hasHiddenCallers = true;
      if (
        node.type === 'Identifier' &&
        node.name &&
        namespaces.has(node.name) &&
        isValueUse(node, parent)
      ) {
        uses.add(node.name);
      }
    });
  }
  facts.memberTags = [...members];
  facts.namespaceValueUses = [...uses];
  return facts;
}

/** `<svelte:options customElement>` / `accessors` publish the props to outside code. */
function exposesProps(options: unknown): boolean {
  if (typeof options !== 'object' || options === null) return false;
  const { customElement, accessors } = options as Record<string, unknown>;
  return customElement !== undefined || accessors === true;
}

function bindingsOf(stmt: AnyNode): ImportBinding[] {
  const source = sourceOf(stmt)!;
  return (stmt.specifiers ?? []).map((spec) => ({
    source,
    local: spec.local!.name!,
    imported:
      spec.type === 'ImportNamespaceSpecifier'
        ? NAMESPACE
        : spec.type === 'ImportDefaultSpecifier'
          ? 'default'
          : nameOf(spec.imported)!,
  }));
}

function sourceOf(stmt: AnyNode): string | undefined {
  const value = stmt.source?.value;
  return typeof value === 'string' ? value : undefined;
}

/** The name of a specifier slot: an identifier, or a string literal export name. */
function nameOf(node: unknown): string | undefined {
  if (typeof node !== 'object' || node === null) return undefined;
  const { name, value } = node as AnyNode;
  return name ?? (typeof value === 'string' ? value : undefined);
}

/** Every name a `export <declaration>` introduces, destructuring included. */
function declaredNames(declaration: AnyNode): string[] {
  const id = declaration['id'] as AnyNode | undefined;
  if (id?.name) return [id.name];
  const names: string[] = [];
  for (const declarator of declaration.declarations ?? []) {
    // Over-collecting (a default value's identifiers) only shadows more names.
    visit(declarator['id'] as AnyNode, null, (node) => {
      if (node.type === 'Identifier' && node.name) names.push(node.name);
    });
  }
  return names;
}

function collectDynamicImport(node: AnyNode, out: string[]): void {
  if (node.type !== 'ImportExpression' || !node.source) return;
  if (LITERAL_IMPORT_TYPES.has(node.source.type) && typeof node.source.value === 'string') {
    out.push(node.source.value);
  }
}

function isSpecifier(parent: AnyNode | null): boolean {
  return parent !== null && /^(?:Import|Export)\w*Specifier$/.test(parent.type);
}

/** Pre-order walk over every AST node, skipping erased type-only subtrees. */
function visit(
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
