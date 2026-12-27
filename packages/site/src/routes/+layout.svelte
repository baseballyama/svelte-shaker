<script lang="ts">
  import '../app.css';
  import { base } from '$app/paths';
  import { onMount } from 'svelte';
  let { children } = $props();

  let theme = $state<'light' | 'dark'>('light');
  onMount(() => {
    theme = (document.documentElement.dataset.theme as 'light' | 'dark') || 'light';
  });
  function toggleTheme() {
    theme = theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem('theme', theme);
    } catch {
      /* ignore */
    }
  }
</script>

<header>
  <a class="wordmark" href="{base}/">svelte&#8209;shaker</a>
  <nav>
    <a href="https://github.com/baseballyama/svelte-shaker">GitHub</a>
    <button onclick={toggleTheme}>{theme === 'dark' ? 'Light' : 'Dark'}</button>
  </nav>
</header>

{@render children()}

<footer>MIT licensed</footer>

<style>
  header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 16px clamp(16px, 4vw, 48px);
  }
  .wordmark {
    color: var(--ink);
    font-size: 24px;
    font-weight: 800;
    text-decoration: none;
  }
  nav {
    display: flex;
    align-items: center;
    gap: 20px;
    font-weight: 700;
  }
  nav a {
    color: var(--ink);
  }
  button {
    padding: 4px 16px;
    border: 2px solid var(--outline);
    border-radius: 999px;
    background: transparent;
    color: var(--ink);
    font-size: 16px;
    font-weight: 700;
  }
  footer {
    margin-top: 120px;
    padding: 28px;
    background: var(--steel);
    text-align: center;
    font-size: 16px;
  }
</style>
