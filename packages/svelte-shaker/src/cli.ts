#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { captureApp } from './rehearsal.js';

const USAGE = `Usage: svelte-shaker capture [--config <file>] [--mode <mode>]

Record how the app uses its components, for the linter, without building it.
Run it where you run \`vite build\`; the options are the same.`;

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string', short: 'c' },
      mode: { type: 'string', short: 'm' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, ...rest] = positionals;
  if (values.help) {
    console.log(USAGE);
    return;
  }
  if (command !== 'capture' || rest.length > 0) throw new Error(USAGE);
  console.log(`Saved ${await captureApp({ configFile: values.config, mode: values.mode })}`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
