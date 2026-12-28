import { describe, expect, it } from 'vitest';
import { analyze, svelteShaker, type Literal } from './engine';
import { memGraph } from './mem-graph';

// What the engine makes of an expression, seen from outside: whether a value passed to a
// prop is known, and which arm of an `{#if}` survives.

const source = (value: Literal): string =>
  value === undefined ? 'undefined' : `${JSON.stringify(value)}`;
const UNKNOWN = 'unknown';

/** The value of `expression` where the names in `env` are props of one known value. */
async function evaluate(
  expression: string,
  env: Record<string, Literal> = {},
): Promise<Literal | typeof UNKNOWN> {
  const names = Object.keys(env);
  const passed = names.map((name) => `${name}={${source(env[name])}}`).join(' ');
  const { resolve, readFile } = memGraph({
    '/App.svelte': `<script>import Owner from './Owner.svelte';</script><Owner ${passed}/>`,
    '/Owner.svelte':
      `<script lang="ts">import Child from './Child.svelte'; let { ${names.join(', ')} } = $props();</script>` +
      `<Child v={${expression}} />`,
    '/Child.svelte': `<script>let { v } = $props();</script>{v}`,
  });
  const { plans } = await analyze('/App.svelte', resolve, readFile);
  const { constFold } = plans.get('/Child.svelte')!;
  return constFold.has('v') ? constFold.get('v') : UNKNOWN;
}

/** What `test` is, over every value in `sets` that its names can take. */
async function decide(
  test: string,
  sets: Record<string, Literal[]>,
): Promise<boolean | typeof UNKNOWN> {
  const names = Object.keys(sets);
  const sites = Math.max(...names.map((name) => sets[name]!.length));
  const site = (i: number): string =>
    names.map((name) => `${name}={${source(sets[name]![i % sets[name]!.length])}}`).join(' ');
  const { resolve, readFile } = memGraph({
    '/App.svelte':
      `<script>import Child from './Child.svelte';</script>` +
      Array.from({ length: sites }, (_, i) => `<Child ${site(i)} />`).join(''),
    '/Child.svelte': `<script>let { ${names.join(', ')} } = $props();</script>{#if ${test}}YES{:else}NO{/if}`,
  });
  const child = (await svelteShaker('/App.svelte', resolve, readFile))['/Child.svelte']!;
  const [yes, no] = [child.includes('YES'), child.includes('NO')];
  expect(yes || no).toBe(true);
  return yes && no ? UNKNOWN : yes;
}

/** A test may only be decided when it holds for EVERY value a prop can take. */
describe('a test over the values a prop can take', () => {
  const variant = { variant: ['primary', 'secondary'] };

  it.each([
    ["variant === 'danger'", false],
    ["variant == 'danger'", false],
    ["variant === 'primary'", UNKNOWN],
    ["variant === 'secondary'", UNKNOWN],
    ["variant !== 'danger'", true],
    ["variant != 'danger'", true],
    ["variant !== 'primary'", UNKNOWN],
    ["variant === 'danger' && variant === 'primary'", false],
    ["variant !== 'danger' || variant === 'primary'", true],
    ["!(variant === 'danger')", true],
    ["variant === 'primary' || variant === 'secondary'", true],
    ['1 + 1 === 2', true],
  ])('%s', async (test, expected) => {
    expect(await decide(test, variant)).toBe(expected);
  });

  it('is decided by a single value', async () => {
    expect(await decide("v === 'only'", { v: ['only'] })).toBe(true);
    expect(await decide("size === 'lg'", { size: ['lg'], ...variant })).toBe(true);
  });

  it('is left alone where the values disagree, for ordering and arithmetic too', async () => {
    expect(await decide('n > 1', { n: [1, 2] })).toBe(UNKNOWN);
    expect(await decide('n + 1 === 2', { n: [1, 2] })).toBe(UNKNOWN);
  });
});

/** A value the source cannot spell has to stay unknown: folding it would change a render. */
describe('the values the engine knows', () => {
  it.each(['1n', '/ab+c/g', '1e999', 'dynamic'])('not %s', async (expression) => {
    expect(await evaluate(expression)).toBe(UNKNOWN);
  });

  it('null, and numbers that are not finite', async () => {
    expect(await evaluate('null')).toBe(null);
    expect(await evaluate('1 / 0')).toBe(Infinity);
    expect(await evaluate('-1 / 0')).toBe(-Infinity);
    expect(await evaluate('0 / 0')).toBe(NaN);
  });
});

/** `x as T`, `x!` and `x satisfies T` are gone at runtime, so they must not hide a value. */
describe('a TypeScript assertion', () => {
  it('has the value it wraps', async () => {
    expect(await evaluate("'chips' as const")).toBe('chips');
    expect(await evaluate('x!', { x: 7 })).toBe(7);
    expect(await evaluate("'ok' satisfies string")).toBe('ok');
    expect(await evaluate("('a' as const)!")).toBe('a');
  });

  it.each(['dynamic as string', '1n as any', '(/ab+c/g) as any'])(
    'gives no value to %s',
    async (expression) => {
      expect(await evaluate(expression)).toBe(UNKNOWN);
    },
  );
});
