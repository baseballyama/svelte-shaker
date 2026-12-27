import * as compiler from '@rsvelte/rsvelte/compiler';
import adapter from '@sveltejs/adapter-static';
import { sveltekit } from '@sveltejs/kit/vite';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { shaker } from 'svelte-shaker/vite';
import { defineConfig } from 'vite';

// GitHub Pages serves a project site under /<repo>/. The deploy workflow sets
// BASE_PATH=/svelte-shaker; local dev/build use the root.
// SvelteKit rejects a base that does not start with `/`.
const base = (process.env.BASE_PATH ?? '') as '' | `/${string}`;

export default defineConfig({
  plugins: [
    // Dogfooding: the site tree-shakes its own components with svelte-shaker,
    // then hands the slimmed source to the Svelte compiler, which here is rsvelte.
    shaker(),
    sveltekit({
      preprocess: vitePreprocess(),
      adapter: adapter({ fallback: '404.html', precompress: false }),
      paths: { base },
      appDir: 'app',
      compiler,
    }),
  ],
  // The shaker engine and svelte/compiler are bundled for the browser.
  optimizeDeps: { include: ['svelte-shaker', 'svelte/compiler'] },
});
