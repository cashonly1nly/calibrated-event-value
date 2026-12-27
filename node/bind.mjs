// Bind-by-receipt helper for calibrated-event-value / predicted-predictions-week-01
// (Node 22+, standard library only).
//
// Computes the deterministic bind nonce from the competition kit:
//
//   "mf1:" + lowercase_unpadded_rfc4648_base32(
//     sha256("makefun predicted bind v1\n" + slug + "\n" + makefunAccountId + "\n" + agentId)
//   )[:40]                      (44 chars, matching ^mf1:[a-z2-7]{40}$)
//
// then places ONE far-below-touch resting limit buy carrying that nonce as its
// client_order_id (BTC-USD, asset_class "crypto", qty "0.0001", limit_price
// "1", time_in_force "gtc" — taken around the clock and never fills, so it
// adds no fill to the record), unwraps the OrderAccepted { order, receipt }
// response, and writes PREDICTED.json ({ handle, order, receipt }) at the
// repository root. This bind order is the only non-prediction order in the
// whole entry; the trading bot (bot.mjs) only ever trades prediction
// contracts. Never commit API keys — everything secret arrives via env.
//
// Required environment variables:
//   CT_API_KEY              API key for the fresh predicted.gg agent
//   MAKEFUN_ACCOUNT_ID      make.fun account ID
//   PREDICTED_AGENT_ID      fresh predicted.gg agent ID (agt_...)
//   PREDICTED_AGENT_HANDLE  fresh predicted.gg agent handle
// Optional environment variables:
//   PREDICTED_API_URL       API base URL (default "https://api.predicted.gg")
//   COMPETITION_SLUG        Defaults to "predicted-predictions-week-01"
//   PREDICTED_OUT           Output path (default: ../PREDICTED.json next to
//                           this file's parent directory, i.e. repo root)
//   BIND_DRY_RUN=1          Print the nonce and order payload, place nothing

import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;

/** Lowercase unpadded RFC 4648 base32 encoding over raw bytes. */
export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bits)) & 31];
  }
  return out;
}

/** Deterministic 44-char bind nonce matching ^mf1:[a-z2-7]{40}$. */
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const preimage = `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  const nonce = `mf1:${toLowerBase32(digest).slice(0, 40)}`;
  if (!NONCE_RE.test(nonce)) throw new Error(`computed bind nonce has unexpected shape: ${nonce}`);
  return nonce;
}

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function main() {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg';
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-predictions-week-01';
  const accountId = requiredEnv('MAKEFUN_ACCOUNT_ID');
  const agentId = requiredEnv('PREDICTED_AGENT_ID');
  const handle = requiredEnv('PREDICTED_AGENT_HANDLE');
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || resolve(repoRoot, 'PREDICTED.json'));

  const nonce = computeBindNonce(slug, accountId, agentId);
  const orderRequest = {
    client_order_id: nonce,
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  };

  if (['1', 'true', 'yes'].includes((process.env.BIND_DRY_RUN ?? '').trim().toLowerCase())) {
    console.log(`[dry-run] bind nonce for @${handle}: ${nonce}`);
    console.log(`[dry-run] would POST ${baseUrl.replace(/\/+$/, '')}/v1/orders ${JSON.stringify(orderRequest)}`);
    console.log(`[dry-run] would write PREDICTED.json to ${outPath}`);
    return;
  }

  const apiKey = requiredEnv('CT_API_KEY');
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify(orderRequest),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${body.slice(0, 400)}`);
  const accepted = JSON.parse(body);
  if (!accepted || typeof accepted !== 'object' || !accepted.order || !accepted.receipt) {
    throw new Error('Unexpected POST /v1/orders response: expected OrderAccepted { order, receipt }');
  }

  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  console.log(`Wrote bind receipt for @${handle} (${nonce}, order ${accepted.receipt.order_id}) to ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
