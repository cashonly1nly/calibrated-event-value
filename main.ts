// Sandbox entrypoint for predicted-predictions-week-01 (Node 22+, standard library only).
// The make.fun grading sandbox runs offline with env_secrets: false, so this file does
// exactly one thing: copy the bind receipt PREDICTED.json from the repository root
// (MAKEFUN_BOT_DIR, default /bot) to the output directory (MAKEFUN_OUTPUT_DIR,
// default /output). The live trading bot is node/bot.mjs and runs on the entrant's
// own machine; nothing here reads secrets or touches the network.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const sourcePath = join(BOT_DIR, 'PREDICTED.json');
const targetPath = join(OUTPUT_DIR, 'PREDICTED.json');

try {
  // Fail loudly on a malformed receipt instead of handing the grader a file it
  // cannot bind: PREDICTED.json must be JSON carrying handle, order and receipt.
  const raw = readFileSync(sourcePath, 'utf8');
  if (raw.trim().length === 0) {
    throw new Error('PREDICTED.json is empty');
  }
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  for (const field of ['handle', 'order', 'receipt']) {
    if (parsed[field] === undefined || parsed[field] === null || parsed[field] === '') {
      throw new Error(`PREDICTED.json is missing required field "${field}"`);
    }
  }

  mkdirSync(OUTPUT_DIR, { recursive: true });
  // Write to a sibling temp file and rename, so a crash mid-copy can never
  // leave a truncated PREDICTED.json in the output directory.
  const tmpPath = join(OUTPUT_DIR, '.PREDICTED.json.tmp');
  try {
    writeFileSync(tmpPath, raw, 'utf8');
    renameSync(tmpPath, targetPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
  // The handle is public (it is in the committed receipt); log it with the
  // byte count so sandbox logs prove which receipt was handed over.
  console.log(`Copied PREDICTED.json for @${String(parsed.handle)} (${Buffer.byteLength(raw, 'utf8')} bytes) to ${targetPath}`);
} catch (err) {
  console.error(`PREDICTED.json could not be copied from ${BOT_DIR}: ${(err as Error).message}`);
  process.exit(1);
}
