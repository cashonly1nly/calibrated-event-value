// calibrated-event-value — live prediction-market bot for predicted-predictions-week-01
// (Node 22+, standard library only, no third-party dependencies).
//
// Strategy in one paragraph: the race scores annualized MPPM(gamma = 10), which
// punishes variance hard, so this bot does the opposite of lottery trading. It
// buys a diversified basket of liquid, already-favoured YES contracts — the
// favourite side of the well-documented favourite–longshot calibration tilt,
// where favourites tend to be priced a little cheap and longshots a little
// dear — sized small (~2.5% of equity each, at most 10 contracts, at most 25%
// gross exposure, the rest stays in cash), then manages each position with
// fixed, boring rules: bank a +0.08 rise, cut a -0.12 fall, trim above 0.90
// where almost no upside is left, stop buying if equity drops under 97,000,
// and flatten everything under 94,000. No leverage (contracts are paid in
// full), no momentum chasing, no averaging down.
//
// Wire rules honoured here:
//   * Only asset_class "prediction" orders are ever placed (buys and sells).
//   * Every order is type "market", time_in_force "gtc"; buys carry a dollar
//     `notional`, sells carry a `qty` floored to 2 decimal places (a full
//     close sends the exact quantity held).
//   * Every order carries client_order_id "mf1.<commit8>.<n>", where <n> comes
//     from a counter in the persistent state file that is saved to disk BEFORE
//     the order is sent, so a crash or restart can never reuse an id.
//   * predicted.gg serves account/positions/instruments but no prices, so
//     market selection and prices come from Polymarket's public APIs
//     (gamma-api for markets, clob for order books), which need no key.
//
// Required environment variables (never commit keys):
//   CT_API_KEY          API key for the bound predicted.gg agent
//   RACE_COMMIT8        First 8 hex chars of the submitted git commit SHA
// Optional environment variables:
//   PREDICTED_API_URL   API base URL (default "https://api.predicted.gg")
//   STATE_FILE          State file path (default: calibrated-event-value-state.json
//                       next to this file)
//   POLL_INTERVAL_SEC   Seconds between cycles (default 600)
//   ONCE=1              Run a single cycle and exit
//   DRY_RUN=1           Read live account/markets and print the orders that
//                       would be sent, without sending any of them

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// Strategy constants (exported so they can be unit-tested and audited)
// ---------------------------------------------------------------------------

export const CONFIG = Object.freeze({
  assetClass: 'prediction',
  timeInForce: 'gtc',
  // Selection band: favoured but not near-certain YES contracts.
  minPrice: 0.55,
  maxPrice: 0.82,
  maxSpread: 0.03,
  minVolume24hr: 1_000, // dollars of 24h volume; scoring rewards far more
  minDaysToEnd: 10, // must end comfortably after the 7-day race window
  // Sizing: small, diversified, mostly cash.
  maxPositions: 10,
  positionFrac: 0.025, // ~2.5% of equity per contract
  maxGrossFrac: 0.25, // never more than 25% of equity deployed
  minTradeUsd: 500,
  // Position management, in price points from the entry estimate.
  takeProfitRise: 0.08,
  stopLossFall: 0.12,
  trimAbovePrice: 0.90, // trim half: little upside left, resolution risk remains
  closeAbovePrice: 0.93, // close fully: the last few cents are not worth it
  // Portfolio drawdown brakes, in account-equity dollars (start ~100,000).
  noNewBuysBelowEquity: 97_000,
  flattenBelowEquity: 94_000,
  // After an exit, do not re-buy the same contract for a day (anti-churn).
  rebuyCooldownMs: 24 * 60 * 60 * 1000,
});

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const DAY_MS = 86_400_000;
const GAMMA_MARKETS_READ = 500; // most-traded markets scanned for candidates
const BOOK_BATCH = 50; // tokens per clob /books request
const MAX_BOOK_CANDIDATES = 150; // pre-filtered candidates that get a book read
const PICK_RETRY_MS = 60 * 60 * 1000; // while deploying, retry picks at most hourly

// ---------------------------------------------------------------------------
// Pure helpers (no I/O — unit-tested directly)
// ---------------------------------------------------------------------------

/** The race order tag for sequence number `n`: "mf1.<commit8>.<n>". */
export function formatClientOrderId(commit8, n) {
  if (!COMMIT8_RE.test(String(commit8))) {
    throw new Error('commit8 must be exactly 8 hex characters');
  }
  if (!Number.isInteger(n) || n < 1) {
    throw new Error('order sequence number must be a positive integer');
  }
  return `mf1.${String(commit8).toLowerCase()}.${n}`;
}

/** A quantity floored to 2 decimal places, as the decimal string an order takes. */
export function floorQty(qty) {
  const floored = Math.floor(Number(qty) * 100 + 1e-9) / 100;
  return floored.toFixed(2);
}

/**
 * predicted.gg's symbol for one side of a Polymarket market, built from the
 * market slug the same way predicted.gg builds it (its API does not expose the
 * Polymarket token id, so contracts are matched by this name).
 */
export function contractSymbol(slug, side, token) {
  const suffix = `_${side}.POLYMARKET`;
  let name = String(slug).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  const room = 64 - suffix.length;
  if (name.length > room) {
    const hash = createHash('sha256').update(`${name}:${token}`).digest('hex').slice(0, 8).toUpperCase();
    name = `${name.slice(0, room - 9).replace(/_$/, '')}_${hash}`;
  }
  return name + suffix;
}

/**
 * Score one candidate contract, or return null if it fails a hard filter.
 * `candidate`: { symbol, volume24hr, endsAt (ms epoch), eventKey }
 * `book`: { bid, ask } from the Polymarket order book.
 * Higher is better. The score blends the calibration tilt (peak near 0.70,
 * where favourites still have room to drift up but variance is already well
 * below a coin flip), liquidity, spread tightness, and time to resolution
 * (prefer roughly 2–8 weeks out: no resolution coin-flip inside the race,
 * but close enough that prices still move).
 */
export function scoreCandidate(candidate, book, now = Date.now(), config = CONFIG) {
  if (!candidate || !book) return null;
  const { bid, ask } = book;
  if (!Number.isFinite(bid) || !Number.isFinite(ask) || bid <= 0 || ask < bid) return null;
  const mid = (bid + ask) / 2;
  const spread = ask - bid;
  if (mid < config.minPrice || mid > config.maxPrice) return null;
  if (spread > config.maxSpread) return null;
  const volume = Number(candidate.volume24hr) || 0;
  if (volume < config.minVolume24hr) return null;
  const daysToEnd = (Number(candidate.endsAt) - now) / DAY_MS;
  if (!Number.isFinite(daysToEnd) || daysToEnd < config.minDaysToEnd) return null;

  const priceScore = Math.max(0, 1 - Math.abs(mid - 0.70) / 0.30);
  const liquidityScore = Math.min(1, Math.log10(volume + 1) / 6); // $1M/day -> 1
  const spreadScore = Math.max(0, 1 - spread / config.maxSpread);
  const timeScore = daysToEnd <= 56
    ? Math.min(1, daysToEnd / 21)
    : Math.max(0.4, 1 - (daysToEnd - 56) / 180);
  const score = 0.35 * priceScore + 0.30 * liquidityScore + 0.20 * spreadScore + 0.15 * timeScore;
  return { ...candidate, bid, ask, mid, spread, daysToEnd, score };
}

/**
 * Pick up to `slots` contracts to buy from scored candidates, best first.
 * Skips contracts already held at/above target size, contracts inside their
 * post-exit cooldown, and second contracts from the same event (correlated
 * outcomes would quietly undo the diversification).
 * `heldValues`: Map symbol -> current dollar value held.
 */
export function selectCandidates(scored, {
  slots,
  equity,
  heldValues = new Map(),
  cooldownUntil = new Map(),
  now = Date.now(),
  config = CONFIG,
} = {}) {
  if (!(slots > 0) || !(equity > 0)) return [];
  const target = equity * config.positionFrac;
  const ranked = [...scored].filter(Boolean).sort((a, b) => b.score - a.score);
  const picks = [];
  const usedEvents = new Set();
  for (const c of ranked) {
    if (picks.length >= slots) break;
    if ((heldValues.get(c.symbol) ?? 0) >= target * 0.9) continue; // already at size
    if ((cooldownUntil.get(c.symbol) ?? 0) > now) continue; // recently exited
    const eventKey = c.eventKey || c.symbol;
    if (usedEvents.has(eventKey)) continue;
    usedEvents.add(eventKey);
    picks.push(c);
  }
  return picks;
}

/**
 * Dollar size of a new buy for one contract, or 0 for "do not buy".
 * Tops a position up to ~2.5% of equity, never breaches the 25% gross cap
 * or available cash, and never sends a trade under the $500 minimum.
 */
export function buyNotionalFor({ equity, heldValue = 0, grossValue = 0, cashAvailable = Infinity, config = CONFIG }) {
  if (!(equity > 0)) return 0;
  const target = equity * config.positionFrac;
  const grossRoom = equity * config.maxGrossFrac - grossValue;
  const amount = Math.min(target - heldValue, grossRoom, cashAvailable);
  if (!Number.isFinite(amount) || amount < config.minTradeUsd) return 0;
  return Math.floor(amount * 100) / 100;
}

/**
 * What to do with a held contract at the current price.
 * Returns { action: 'hold' | 'trim' | 'sell_all', fraction, reason }.
 * Order matters: near-certain prices are banked first, then the fixed
 * take-profit / stop-loss bands around the entry estimate.
 */
export function exitDecision({ price, entryPrice, alreadyTrimmedToday = false, config = CONFIG }) {
  if (!Number.isFinite(price) || price <= 0) return { action: 'hold', fraction: 0, reason: 'no price' };
  if (price >= config.closeAbovePrice) {
    return { action: 'sell_all', fraction: 1, reason: `price ${price.toFixed(3)} >= ${config.closeAbovePrice}, bank it` };
  }
  if (Number.isFinite(entryPrice) && entryPrice > 0 && price - entryPrice >= config.takeProfitRise) {
    return { action: 'sell_all', fraction: 1, reason: `take profit +${(price - entryPrice).toFixed(3)} from entry ${entryPrice.toFixed(3)}` };
  }
  if (Number.isFinite(entryPrice) && entryPrice > 0 && entryPrice - price >= config.stopLossFall) {
    return { action: 'sell_all', fraction: 1, reason: `stop loss -${(entryPrice - price).toFixed(3)} from entry ${entryPrice.toFixed(3)}` };
  }
  if (price > config.trimAbovePrice && !alreadyTrimmedToday) {
    return { action: 'trim', fraction: 0.5, reason: `price ${price.toFixed(3)} > ${config.trimAbovePrice}, trim half` };
  }
  return { action: 'hold', fraction: 0, reason: 'within bands' };
}

/** True when new buys are allowed at this equity (drawdown brake). */
export function buysAllowed(equity, config = CONFIG) {
  return Number.isFinite(equity) && equity >= config.noNewBuysBelowEquity;
}

/** True when the portfolio must be flattened at this equity. */
export function mustFlatten(equity, config = CONFIG) {
  return Number.isFinite(equity) && equity > 0 && equity < config.flattenBelowEquity;
}

// ---------------------------------------------------------------------------
// Persistent state: order counter, entries, picks, phase (restart-safe)
// ---------------------------------------------------------------------------

function defaultState() {
  return {
    version: 1,
    counter: 0, // last order sequence number used; saved BEFORE each send
    phase: 'deploying', // 'deploying' until the basket is built, then 'deployed'
    entries: {}, // symbol -> { entryPrice, token, firstBuyAt, notional, lastTrimDay }
    exitedAt: {}, // symbol -> ms epoch of last full exit (rebuy cooldown)
    tokens: {}, // symbol -> Polymarket token id (price lookup cache)
    picks: [], // symbols from the latest daily pick
    lastPickDay: '', // UTC day (YYYY-MM-DD) of the latest daily pick
    lastPickAttemptAt: 0,
  };
}

function loadState(path) {
  if (!existsSync(path)) return defaultState();
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  return { ...defaultState(), ...parsed };
}

function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  const { _drySeq, ...persisted } = state; // dry-run numbering is never persisted
  writeFileSync(tmp, `${JSON.stringify(persisted, null, 2)}\n`, 'utf8');
  renameSync(tmp, path);
}

/** Persist state — except in DRY_RUN, which must leave the live state untouched. */
function persist(ctx) {
  if (!ctx.dryRun) saveState(ctx.statePath, ctx.state);
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

function truthyEnv(name) {
  return ['1', 'true', 'yes'].includes((process.env[name] ?? '').trim().toLowerCase());
}

async function apiJson(ctx, path, init = {}) {
  const res = await fetch(`${ctx.baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${ctx.apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  return JSON.parse(body);
}

async function fetchJson(url, init = {}) {
  const res = await fetch(url, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

// ---------------------------------------------------------------------------
// Polymarket public data: market discovery + order books (no key needed)
// ---------------------------------------------------------------------------

/** Gamma sends some list fields as arrays and some as a JSON string. */
function gammaList(value) {
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/**
 * Scan Polymarket's most-traded open markets and index their YES contracts by
 * predicted.gg symbol. Returns Map symbol -> { symbol, token, volume24hr,
 * endsAt, eventKey, question }.
 */
async function scanGammaMarkets() {
  const bySymbol = new Map();
  for (let offset = 0; offset < GAMMA_MARKETS_READ; offset += 100) {
    const markets = await fetchJson(
      `https://gamma-api.polymarket.com/markets?active=true&closed=false&order=volume24hr&ascending=false&limit=100&offset=${offset}`,
    );
    if (!Array.isArray(markets) || markets.length === 0) break;
    for (const m of markets) {
      const tokens = gammaList(m.version === 'v2' ? m.positionIds : m.clobTokenIds);
      if (!m.slug || tokens.length !== 2) continue;
      const symbol = contractSymbol(m.slug, 'YES', tokens[0]);
      bySymbol.set(symbol, {
        symbol,
        token: String(tokens[0]),
        volume24hr: Number(m.volume24hr) || 0,
        endsAt: Date.parse(m.endDate),
        eventKey: m.events?.[0]?.slug || m.slug,
        question: typeof m.question === 'string' ? m.question : '',
      });
    }
    if (markets.length < 100) break;
  }
  return bySymbol;
}

/** Best bid/ask per token from the Polymarket clob, batched. */
async function fetchBooks(tokens) {
  const books = new Map();
  const unique = [...new Set(tokens.filter(Boolean).map(String))];
  for (let i = 0; i < unique.length; i += BOOK_BATCH) {
    const batch = unique.slice(i, i + BOOK_BATCH);
    const docs = await fetchJson('https://clob.polymarket.com/books', {
      method: 'POST',
      body: JSON.stringify(batch.map((t) => ({ token_id: t }))),
    });
    for (const doc of Array.isArray(docs) ? docs : []) {
      const bids = (doc.bids ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
      const asks = (doc.asks ?? []).map((l) => Number(l.price)).filter(Number.isFinite);
      if (bids.length === 0 || asks.length === 0) continue;
      const bid = Math.max(...bids);
      const ask = Math.min(...asks);
      if (bid > 0 && ask >= bid) books.set(String(doc.asset_id), { bid, ask, mid: (bid + ask) / 2 });
    }
  }
  return books;
}

/** All tradable open prediction instruments on predicted.gg (paged). */
async function fetchOpenInstruments(ctx) {
  const symbols = new Set();
  let cursor = '';
  for (let page = 0; page < 20; page += 1) {
    const doc = await apiJson(
      ctx,
      `/v1/instruments?asset_class=prediction&resolution_status=open&limit=500${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
    );
    for (const item of doc.items ?? []) {
      if (item.tradable && !item.close_only && typeof item.symbol === 'string') symbols.add(item.symbol);
    }
    cursor = doc.has_more ? doc.next_cursor : '';
    if (!cursor) break;
  }
  return symbols;
}

// ---------------------------------------------------------------------------
// Account / positions
// ---------------------------------------------------------------------------

function parseAccount(doc) {
  const equity = Number(doc?.equity ?? doc?.account_equity ?? doc?.net_liquidation_value);
  const cashRaw = doc?.cash ?? doc?.cash_balance ?? doc?.buying_power ?? doc?.available_cash;
  const cash = cashRaw === undefined || cashRaw === null ? Infinity : Number(cashRaw);
  return { equity, cash: Number.isFinite(cash) ? cash : Infinity };
}

function parsePositions(doc) {
  const positions = new Map();
  for (const p of doc?.items ?? []) {
    const symbol = String(p.symbol ?? '');
    const qty = Number(p.qty ?? 0);
    if (!symbol || !(qty > 0)) continue;
    // Only ever manage prediction contracts; anything else is not ours to sell.
    if (p.asset_class && p.asset_class !== CONFIG.assetClass) continue;
    if (!p.asset_class && !symbol.endsWith('.POLYMARKET')) continue;
    const avgRaw = p.avg_price ?? p.average_entry_price ?? p.entry_price
      ?? (p.cost_basis !== undefined ? Number(p.cost_basis) / qty : undefined);
    const avgPrice = Number(avgRaw);
    positions.set(symbol, {
      symbol,
      qty,
      qtyText: String(p.qty),
      avgPrice: Number.isFinite(avgPrice) && avgPrice > 0 && avgPrice < 1 ? avgPrice : null,
    });
  }
  return positions;
}

// ---------------------------------------------------------------------------
// Order placement: tag from the persisted counter, saved before sending
// ---------------------------------------------------------------------------

async function placeOrder(ctx, order) {
  let clientOrderId;
  if (ctx.dryRun) {
    // Print the tag the live order would carry, without consuming it: no
    // order is sent, so the number stays available for the real run.
    ctx.state._drySeq = (ctx.state._drySeq ?? ctx.state.counter) + 1;
    clientOrderId = formatClientOrderId(ctx.commit8, ctx.state._drySeq);
    const size = order.notional ? `$${order.notional}` : `qty ${order.qty}`;
    console.log(`[dry-run] would ${order.side} ${size} ${order.symbol} id=${clientOrderId} (${order._reason})`);
    return { dryRun: true, clientOrderId };
  }
  ctx.state.counter += 1;
  clientOrderId = formatClientOrderId(ctx.commit8, ctx.state.counter);
  saveState(ctx.statePath, ctx.state); // BEFORE sending: ids are never reused
  const { _reason, ...payload } = order;
  const accepted = await apiJson(ctx, '/v1/orders', {
    method: 'POST',
    body: JSON.stringify({ client_order_id: clientOrderId, ...payload }),
  });
  const size = order.notional ? `$${order.notional}` : `qty ${order.qty}`;
  console.log(
    `[${new Date().toISOString()}] ${order.side} ${size} ${order.symbol} id=${clientOrderId} `
    + `order=${accepted.receipt?.order_id ?? accepted.order?.id ?? ''} status=${accepted.order?.status ?? 'accepted'} (${_reason})`,
  );
  return { dryRun: false, clientOrderId, accepted };
}

function buyOrder(symbol, notional, reason) {
  return {
    symbol,
    asset_class: CONFIG.assetClass,
    side: 'buy',
    type: 'market',
    notional: notional.toFixed(2),
    time_in_force: CONFIG.timeInForce,
    _reason: reason,
  };
}

function sellOrder(symbol, qtyText, reason) {
  return {
    symbol,
    asset_class: CONFIG.assetClass,
    side: 'sell',
    type: 'market',
    qty: qtyText,
    time_in_force: CONFIG.timeInForce,
    _reason: reason,
  };
}

// ---------------------------------------------------------------------------
// One strategy cycle
// ---------------------------------------------------------------------------

async function cycle(ctx) {
  const { state } = ctx;
  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);

  const [accountDoc, positionsDoc] = await Promise.all([
    apiJson(ctx, '/v1/account'),
    apiJson(ctx, '/v1/positions'),
  ]);
  const { equity, cash } = parseAccount(accountDoc);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable or non-positive');
  const positions = parsePositions(positionsDoc);

  // Market data: one gamma scan serves held-position pricing and new picks.
  let gamma = new Map();
  try {
    gamma = await scanGammaMarkets();
  } catch (err) {
    console.error(`[${new Date().toISOString()}] Polymarket market scan failed: ${err.message}`);
  }
  for (const [symbol, c] of gamma) state.tokens[symbol] = c.token;

  const heldSymbols = [...positions.keys()];
  const heldBooks = await fetchBooks(heldSymbols.map((s) => state.tokens[s])).catch((err) => {
    console.error(`[${new Date().toISOString()}] order-book read failed: ${err.message}`);
    return new Map();
  });
  const priceOf = (symbol) => {
    const book = heldBooks.get(state.tokens[symbol]);
    return book ? book.mid : null;
  };

  // Adopt any held position the state file does not know (e.g. crash between
  // an accepted buy and its save): entry estimate from the venue's average
  // price when available, else the current mid. Restarts stay idempotent.
  for (const pos of positions.values()) {
    if (!state.entries[pos.symbol]) {
      state.entries[pos.symbol] = {
        entryPrice: pos.avgPrice ?? priceOf(pos.symbol) ?? 0.7,
        token: state.tokens[pos.symbol] ?? null,
        firstBuyAt: now,
        notional: null,
        lastTrimDay: '',
        adopted: true,
      };
      console.log(`[${new Date().toISOString()}] adopted held ${pos.symbol} qty=${pos.qtyText} entry~${state.entries[pos.symbol].entryPrice.toFixed(3)}`);
    }
  }
  // Forget entries for positions no longer held (filled exits, resolutions).
  // An entry with committed notional is kept for a day even if no position
  // shows yet, so a slow fill can never trigger a duplicate buy.
  for (const symbol of Object.keys(state.entries)) {
    if (positions.has(symbol)) continue;
    const entry = state.entries[symbol];
    const keepMs = (entry.notional ?? 0) > 0 ? DAY_MS : 60_000;
    if (entry.firstBuyAt < now - keepMs) delete state.entries[symbol];
  }

  const heldValues = new Map();
  let grossValue = 0;
  for (const pos of positions.values()) {
    const value = pos.qty * (priceOf(pos.symbol) ?? state.entries[pos.symbol]?.entryPrice ?? 0.7);
    // Committed notional floors the sizing value: no averaging down into a
    // falling contract, and no top-up while a fill is still settling.
    heldValues.set(pos.symbol, Math.max(value, state.entries[pos.symbol]?.notional ?? 0));
    grossValue += value;
  }
  for (const [symbol, entry] of Object.entries(state.entries)) {
    if (!positions.has(symbol) && (entry.notional ?? 0) > 0) {
      heldValues.set(symbol, entry.notional);
      grossValue += entry.notional;
    }
  }
  console.log(
    `[${new Date().toISOString()}] equity=${equity.toFixed(2)} cash=${Number.isFinite(cash) ? cash.toFixed(2) : 'n/a'} `
    + `held=${positions.size} gross=${grossValue.toFixed(2)} (${(100 * grossValue / equity).toFixed(1)}%) phase=${state.phase}${ctx.dryRun ? ' DRY_RUN' : ''}`,
  );

  // --- Drawdown brake: flatten everything, buy nothing. -------------------
  if (mustFlatten(equity)) {
    console.warn(`[${new Date().toISOString()}] equity ${equity.toFixed(2)} < ${CONFIG.flattenBelowEquity}: flattening all prediction positions`);
    for (const pos of positions.values()) {
      try {
        await placeOrder(ctx, sellOrder(pos.symbol, pos.qtyText, 'drawdown flatten'));
        state.exitedAt[pos.symbol] = now;
        delete state.entries[pos.symbol];
      } catch (err) {
        console.error(`[${new Date().toISOString()}] flatten sell ${pos.symbol} refused: ${err.message}`);
      }
    }
    persist(ctx);
    return;
  }

  // --- Manage held positions: take profit / stop loss / trim. -------------
  for (const pos of positions.values()) {
    const price = priceOf(pos.symbol);
    const entry = state.entries[pos.symbol];
    const decision = exitDecision({
      price,
      entryPrice: entry?.entryPrice,
      alreadyTrimmedToday: entry?.lastTrimDay === today,
    });
    if (decision.action === 'hold') continue;
    let qtyText;
    if (decision.action === 'sell_all') {
      qtyText = pos.qtyText; // full close: exact quantity held
    } else {
      qtyText = floorQty(pos.qty * decision.fraction);
      if (!(Number(qtyText) > 0) || Number(qtyText) * price < CONFIG.minTradeUsd) continue;
    }
    try {
      await placeOrder(ctx, sellOrder(pos.symbol, qtyText, decision.reason));
      if (decision.action === 'sell_all') {
        state.exitedAt[pos.symbol] = now;
        delete state.entries[pos.symbol];
        positions.delete(pos.symbol);
        grossValue -= heldValues.get(pos.symbol) ?? 0;
        heldValues.delete(pos.symbol);
      } else if (entry) {
        entry.lastTrimDay = today;
        grossValue -= Number(qtyText) * price;
        heldValues.set(pos.symbol, (heldValues.get(pos.symbol) ?? 0) - Number(qtyText) * price);
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] sell ${pos.symbol} refused: ${err.message}`);
    }
  }

  // --- New buys -------------------------------------------------------------
  if (!buysAllowed(equity)) {
    console.warn(`[${new Date().toISOString()}] equity ${equity.toFixed(2)} < ${CONFIG.noNewBuysBelowEquity}: no new buys this cycle`);
    persist(ctx);
    return;
  }

  // Entries with money committed but no position showing yet (slow fill)
  // still occupy a slot, so the basket can never overshoot 10 contracts.
  const pendingBuys = Object.entries(state.entries)
    .filter(([symbol, e]) => !positions.has(symbol) && (e.notional ?? 0) > 0).length;
  const slotsFree = CONFIG.maxPositions - positions.size - pendingBuys;
  if (slotsFree <= 0) {
    if (state.phase !== 'deployed') state.phase = 'deployed';
    persist(ctx);
    return;
  }

  // Pick cadence: while the initial basket is still deploying, retry at most
  // hourly until 10 contracts are held (so >=10 fills land on day one);
  // afterwards re-pick once per UTC day, and only into free slots.
  const deploying = state.phase !== 'deployed';
  const pickDue = deploying
    ? now - state.lastPickAttemptAt >= PICK_RETRY_MS || state.picks.length === 0
    : state.lastPickDay !== today;
  let scoredPicks = [];
  if (pickDue && gamma.size > 0) {
    state.lastPickAttemptAt = now;
    try {
      const listed = await fetchOpenInstruments(ctx);
      const preFiltered = [...gamma.values()]
        .filter((c) => listed.has(c.symbol) && c.endsAt > now + CONFIG.minDaysToEnd * DAY_MS && c.volume24hr >= CONFIG.minVolume24hr)
        .sort((a, b) => b.volume24hr - a.volume24hr)
        .slice(0, MAX_BOOK_CANDIDATES);
      const books = await fetchBooks(preFiltered.map((c) => c.token));
      const scored = preFiltered
        .map((c) => scoreCandidate(c, books.get(c.token), now))
        .filter(Boolean);
      const cooldownUntil = new Map(
        Object.entries(state.exitedAt).map(([s, at]) => [s, at + CONFIG.rebuyCooldownMs]),
      );
      scoredPicks = selectCandidates(scored, {
        slots: slotsFree,
        equity,
        heldValues,
        cooldownUntil,
        now,
      });
      state.picks = scoredPicks.map((c) => c.symbol);
      if (!deploying) state.lastPickDay = today;
      console.log(
        `[${new Date().toISOString()}] picked ${scoredPicks.length}/${slotsFree} slots from ${scored.length} eligible contracts`
        + scoredPicks.map((c) => `\n  ${c.symbol} mid=${c.mid.toFixed(3)} spread=${c.spread.toFixed(3)} vol24h=$${Math.round(c.volume24hr)} ends=${c.daysToEnd.toFixed(0)}d score=${c.score.toFixed(3)}`).join(''),
      );
    } catch (err) {
      console.error(`[${new Date().toISOString()}] picking contracts failed, retry next cycle: ${err.message}`);
    }
  } else if (state.picks.length > 0 && gamma.size > 0) {
    // Reuse the standing picks between pick days, repriced from fresh books.
    const candidates = state.picks.map((s) => gamma.get(s)).filter(Boolean);
    const books = await fetchBooks(candidates.map((c) => c.token)).catch(() => new Map());
    const cooldownUntil = new Map(
      Object.entries(state.exitedAt).map(([s, at]) => [s, at + CONFIG.rebuyCooldownMs]),
    );
    scoredPicks = selectCandidates(
      candidates.map((c) => scoreCandidate(c, books.get(c.token), now)).filter(Boolean),
      { slots: slotsFree, equity, heldValues, cooldownUntil, now },
    );
  }

  let cashLeft = cash;
  for (const pick of scoredPicks) {
    const notional = buyNotionalFor({
      equity,
      heldValue: heldValues.get(pick.symbol) ?? 0,
      grossValue,
      cashAvailable: cashLeft,
    });
    if (notional <= 0) {
      console.log(`[${new Date().toISOString()}] skip buy ${pick.symbol}: sized to $0 (target/gross/cash/min-trade)`);
      continue;
    }
    try {
      await placeOrder(ctx, buyOrder(pick.symbol, notional, `favourite basket pick mid=${pick.mid.toFixed(3)} score=${pick.score.toFixed(3)}`));
      // Record the entry estimate (ask side: what a market buy roughly pays).
      state.entries[pick.symbol] = {
        entryPrice: pick.ask,
        token: pick.token,
        firstBuyAt: state.entries[pick.symbol]?.firstBuyAt ?? now,
        notional: (state.entries[pick.symbol]?.notional ?? 0) + notional,
        lastTrimDay: state.entries[pick.symbol]?.lastTrimDay ?? '',
      };
      state.tokens[pick.symbol] = pick.token;
      grossValue += notional;
      if (Number.isFinite(cashLeft)) cashLeft -= notional;
      heldValues.set(pick.symbol, (heldValues.get(pick.symbol) ?? 0) + notional);
      if (!positions.has(pick.symbol)) {
        positions.set(pick.symbol, { symbol: pick.symbol, qty: notional / pick.ask, qtyText: '0', avgPrice: pick.ask });
      }
    } catch (err) {
      console.error(`[${new Date().toISOString()}] buy ${pick.symbol} refused: ${err.message}`);
    }
  }

  if (positions.size >= CONFIG.maxPositions || grossValue >= equity * CONFIG.maxGrossFrac * 0.95) {
    if (state.phase !== 'deployed') {
      state.phase = 'deployed';
      state.lastPickDay = today;
      console.log(`[${new Date().toISOString()}] initial basket deployed: ${positions.size} contracts, gross=${grossValue.toFixed(2)}`);
    }
  }
  persist(ctx);
}

// ---------------------------------------------------------------------------
// Main loop
// ---------------------------------------------------------------------------

async function main() {
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const ctx = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey: requiredEnv('CT_API_KEY'),
    commit8,
    dryRun: truthyEnv('DRY_RUN'),
    statePath: resolve(
      process.env.STATE_FILE?.trim()
        || resolve(dirname(fileURLToPath(import.meta.url)), 'calibrated-event-value-state.json'),
    ),
    state: null,
  };
  ctx.state = loadState(ctx.statePath);
  const pollSec = Math.max(30, Number(process.env.POLL_INTERVAL_SEC) || 600);
  const runOnce = truthyEnv('ONCE');
  console.log(
    `Starting calibrated-event-value (asset_class=${CONFIG.assetClass}, tif=${CONFIG.timeInForce}, `
    + `commit8=${commit8}, poll=${pollSec}s, state=${ctx.statePath}, counter=${ctx.state.counter}, `
    + `phase=${ctx.state.phase}${ctx.dryRun ? ', DRY_RUN' : ''}${runOnce ? ', ONCE' : ''})`,
  );
  while (true) {
    try {
      await cycle(ctx);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (runOnce) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
