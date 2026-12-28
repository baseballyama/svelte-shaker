import { describe, expect, it } from 'vitest';
import { extractJsFacts } from '../src/facts';
import { parseModuleProgram } from '../src/parse';

// Issue #146: a module whose TEXT mentions `</script>` (in a comment, string, regex or
// template literal) must still be read.  The `<script module>` wrapper it is parsed in would
// otherwise close early on that text, and the uses of its components would be missed.

// The exact issue repro: `</script>` in a comment AND a regex, plus a string.
const SANITIZER_TS = `// Turns </script> into an entity so it is inert in markup.
export function sanitize(s: string): string {
  return s.replaceAll('</script>', '&lt;/script&gt;').replace(/<\\/script\\s*>/gi, '');
}
import Widget from './Widget.svelte';
export const w = Widget;
`;

// `</script>` inside a template literal.
const TEMPLATE_TS = `export const page = \`<div></script></div>\`;
import Tmpl from './Tmpl.svelte';
export const t = Tmpl;
`;

// A `.svelte.ts` rune module that mentions `</script>` in its text.
const RUNE_MODULE = `// a rune module that documents </script> handling
import Rune from './Rune.svelte';
export const child = Rune;
`;

// A genuinely broken module that also mentions `</script>`: neutralizing the
// closing tag must not mask the real syntax error — it still cannot be read.
const BROKEN_WITH_TAG = `// mentions </script> but is not valid TS
export const = ;
`;

// A specifier that ITSELF carries `</script`: the neutralization would rewrite it,
// so the module must count as unreadable rather than resolve a lie.
const CORRUPT_SPEC_TS = `import x from './a</script>b.svelte';
export const y = x;
`;

// Uppercase `</SCRIPT>` in the text — the neutralization is case-insensitive on
// purpose, so this valid module must still be read.
const UPPER_TAG_TS = `// mentions </SCRIPT> in uppercase
import Up from './Upper.svelte';
export const u = Up;
`;

const usesOf = (code: string): { imports: string[]; valueUses: string[] } | null => {
  const program = parseModuleProgram(code, '/m.ts');
  if (program === null) return null;
  const { imports, valueUses } = extractJsFacts(program);
  return { imports: imports.map((i) => i.source), valueUses };
};

describe('`</script>` in the text of a module (issue #146)', () => {
  it.each([
    ['a comment and a regex', SANITIZER_TS, 'Widget'],
    ['a template literal', TEMPLATE_TS, 'Tmpl'],
    ['a rune module', RUNE_MODULE, 'Rune'],
    ['uppercase', UPPER_TAG_TS, 'Upper', 'Up'],
  ])('in %s hides nothing', (_where, code, component, local = component) => {
    expect(usesOf(code)).toEqual({ imports: [`./${component}.svelte`], valueUses: [local] });
  });

  it('does not mask a syntax error', () => {
    expect(usesOf(BROKEN_WITH_TAG)).toBeNull();
  });

  it('in a specifier makes the module unreadable, rather than naming another file', () => {
    expect(usesOf(CORRUPT_SPEC_TS)).toBeNull();
  });

  it('JSX, which cannot be read, is not taken for a module without uses', () => {
    expect(usesOf('export const C = <div class="x">hi</div>;\n')).toBeNull();
  });
});
