// What the demo shows, kept apart from `demo.ts` so the page does not load the engine.

/** A way the demo app can use `<Button>`, beyond the plain one it always has. */
export type Use = 'danger' | 'loading';

export interface DemoLine {
  text: string;
  /** `gone`: only before the shake; `new`: only after it. */
  kind: 'kept' | 'gone' | 'new';
  /** Stable across states for a source line, so that it can animate back in. */
  key: string;
}

export interface DemoState {
  button: DemoLine[];
  spinnerDropped: boolean;
  before: number;
  after: number;
}

export const BASE_USE = '<Button>Save</Button>';
export const USES: Record<Use, string> = {
  danger: '<Button variant="danger">Delete</Button>',
  loading: '<Button loading>Saving</Button>',
};
export const IMPORT = `import Button from './Button.svelte';`;

export const stateKey = (used: Record<Use, boolean>): string =>
  `${used.danger ? 'danger' : ''}+${used.loading ? 'loading' : ''}`;

export const SPINNER = `<i class="spinner"></i>

<style>
  .spinner {
    width: 1em;
    height: 1em;
    border: 2px solid;
    border-top-color: transparent;
    border-radius: 50%;
    animation: spin 1s linear infinite;
  }
  @keyframes spin {
    to { rotate: 1turn }
  }
</style>
`;
