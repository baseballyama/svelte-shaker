import { defineConfig } from 'vite';
import * as compiler from '@rsvelte/rsvelte/compiler';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { shaker } from 'svelte-shaker/vite';

// https://vitejs.dev/config/
export default defineConfig({
  // `shaker` must come immediately before `svelte()`, so it reads and slims the
  // `.svelte` source exactly as the Svelte compiler is about to receive it.
  // `verbose` prints a per-file shake report so `pnpm build` visibly shows
  // what got folded/removed — see src/lib/Badge.svelte for what's exercised.
  plugins: [shaker({ verbose: true }), svelte({ compiler })],
  build: {
    minify: false,
  },
});
