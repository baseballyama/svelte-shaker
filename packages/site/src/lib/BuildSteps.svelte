<script lang="ts">
  type Look = 'plain' | 'dead' | 'removed';
  interface Node {
    x: number;
    y: number;
    parent?: number;
    unused?: boolean;
  }

  // One small app, drawn three times: a root, its components, and what they import.
  const NODES: Node[] = [
    { x: 120, y: 24 },
    { x: 50, y: 82, parent: 0 },
    { x: 120, y: 82, parent: 0 },
    { x: 190, y: 82, parent: 0, unused: true },
    { x: 26, y: 140, parent: 1 },
    { x: 74, y: 140, parent: 1, unused: true },
    { x: 120, y: 140, parent: 2 },
    { x: 168, y: 140, parent: 3, unused: true },
    { x: 212, y: 140, parent: 3, unused: true },
  ];

  const STEPS: { title: string; unused: Look }[] = [
    { title: 'Build once and watch every use', unused: 'dead' },
    { title: 'Shake out what is never used', unused: 'removed' },
    { title: 'Build again and check it matches', unused: 'removed' },
  ];

  const lookOf = (node: Node, unused: Look): Look => (node.unused ? unused : 'plain');
</script>

<ol>
  {#each STEPS as { title, unused }, step (title)}
    <li>
      <svg viewBox="0 0 240 190" aria-hidden="true">
        {#each NODES as node}
          {@const parent = node.parent === undefined ? undefined : NODES[node.parent]}
          {#if parent && !(node.unused && step === 2)}
            <line
              class={lookOf(node, unused)}
              x1={parent.x}
              y1={parent.y}
              x2={node.x}
              y2={node.y}
            />
          {/if}
        {/each}
        {#each NODES as node, i}
          {#if !(node.unused && step === 2)}
            <rect
              class={lookOf(node, unused)}
              x={node.x - 15}
              y={node.y - 13}
              width="30"
              height="26"
              rx="8"
              transform={node.unused && step === 1
                ? `translate(${i % 2 ? 6 : -4} 34) rotate(${i % 2 ? 16 : -20} ${node.x} ${node.y})`
                : undefined}
            />
            {#if step === 2}
              <path d="M{node.x - 6} {node.y} l4 5 l8 -10" />
            {/if}
          {/if}
        {/each}
      </svg>
      <p><b>{step + 1}</b>{title}</p>
    </li>
  {/each}
</ol>

<style>
  ol {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: clamp(20px, 5vw, 72px);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  svg {
    display: block;
    width: 100%;
    max-width: 300px;
    margin: 0 auto;
    overflow: visible;
  }
  line {
    stroke: var(--outline);
    stroke-width: 3;
  }
  line.dead {
    stroke-dasharray: 5 5;
  }
  line.removed {
    stroke: none;
  }
  rect {
    fill: var(--accent);
    stroke: var(--outline);
    stroke-width: 3;
  }
  rect.dead {
    fill: var(--amber-soft);
    stroke-dasharray: 5 4;
  }
  rect.removed {
    fill: var(--amber-soft);
    stroke-dasharray: 5 4;
    opacity: 0.75;
  }
  path {
    fill: none;
    stroke: #fff;
    stroke-width: 3.5;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  p {
    display: flex;
    justify-content: center;
    align-items: baseline;
    gap: 10px;
    margin: 14px 0 0;
    font-size: 20px;
    font-weight: 700;
    line-height: 1.25;
  }
  b {
    font-size: 28px;
    font-weight: 800;
    color: var(--link);
  }
  @media (max-width: 720px) {
    ol {
      grid-template-columns: 1fr;
      gap: 32px;
    }
    li {
      display: grid;
      grid-template-columns: 130px 1fr;
      gap: 20px;
      align-items: center;
    }
    p {
      justify-content: start;
      margin: 0;
    }
  }
</style>
