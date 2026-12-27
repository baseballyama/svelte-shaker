import { sveltekit } from '@sveltejs/kit/vite';
import { shaker } from 'svelte-shaker/vite';
import { defineConfig } from 'vite';

export default defineConfig({ plugins: [shaker(), sveltekit()] });
