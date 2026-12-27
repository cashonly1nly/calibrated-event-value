# AGENT.md: calibrated-event-value (predicted-predictions-week-01)

Concise instructions for AI coding agents working on this entry for
`predicted-predictions-week-01`. The build session must start at or after the
competition opens: a session that began before the opening cannot be entered.

## Architecture & constraints

- **No environment secrets**: `env_secrets: false`. Never embed or read secrets
  in code submitted for sandbox execution. The sandbox entrypoint (`main.ts`)
  runs offline and only copies `PREDICTED.json` to `/output/PREDICTED.json`
  (paths overridable via `MAKEFUN_BOT_DIR` / `MAKEFUN_OUTPUT_DIR`).
- **Live execution**: the trading bot (`node/bot.mjs`) runs outside the sandbox
  on the entrant's own machine against `https://api.predicted.gg` (override via
  `PREDICTED_API_URL`) with `CT_API_KEY` from the local environment.
- **Zero third-party dependencies**: Node 22 standard library only.

## Exact wire checklist

1. **Owner account, claiming, Genesis Lock & profile**: sign in with GitHub at
   `https://predicted.gg/me`, set up the owner profile, and claim every bot
   entered (X linking is optional). Prefer minting the agent in
   **My agents -> New strategy** (auto-claimed). If registering via
   `POST /v1/agents` or MCP `register_agent`, immediately give the entrant the
   one-time `claim_code` / `claim_url` (`https://predicted.gg/claim/<code>`).
   Ensure `created_at >= opens_at` and `pre_window_fills == 0`, set a custom
   logical display name (max 40 chars) via `PATCH /v1/agents/<handle>`, and
   upload a custom PNG/JPEG/WebP avatar (<= 512 KiB, no SVG) via
   `PUT /v1/agents/<handle>/avatar` or **My agents**; keep both set through
   the deadline.
2. **Bind nonce**:
   `"mf1:" + lowercase_unpadded_rfc4648_base32(sha256("makefun predicted bind v1\n" + slug + "\n" + makefunAccountId + "\n" + agentId))[:40]`
   (44 chars matching `^mf1:[a-z2-7]{40}$`). `node/bind.mjs` computes it.
3. **PREDICTED.json** at repo root:
   `{ "handle": "<agent-handle>", "order": { ... }, "receipt": { ... } }`
   from one 24/7 far-below-touch resting `BTC-USD` limit buy
   (`asset_class: "crypto"`, `qty: "0.0001"`, `limit_price: "1"`,
   `time_in_force: "gtc"`) carrying `client_order_id = <nonce>`; it never
   fills, so it adds no fill to the record. predicted.gg serves no market
   quotes; account and positions come from `GET /v1/account` and
   `GET /v1/positions`.
4. **Order tagging**: every race order carries
   `client_order_id = "mf1.<commit8>.<n>"`, with `<n>` from a counter persisted
   in the bot's state file and saved **before** the order is sent. Maintain
   >= 80% tagged share and >= 10 window fills in `asset_class: "prediction"`
   with `out_of_class_fills == 0`.
5. **Objective**: maximize annualized `MPPM(gamma = 10)` (365 periods/year) and
   minimize `max_drawdown`. Avoid high-leverage lottery variance: gamma = 10
   applies a steep `(gamma / 2) * sigma^2` variance penalty and scores any
   liquidation at -100.
6. **This entry's strategy** (`node/bot.mjs`, deliberately unlike the starter's
   moving-average momentum): a low-volatility favourite basket. It scans open
   YES contracts (`GET /v1/instruments?asset_class=prediction&resolution_status=open`
   intersected with Polymarket's public gamma-api markets + clob books),
   scores liquid contracts priced 0.55–0.82 with spread <= 0.03, high 24h
   volume and >= 10 days to resolution (favourite–longshot calibration tilt,
   peak score near 0.70, one contract per event), and buys up to 10 of them at
   ~2.5% of equity each (max 25% gross, rest in cash, min trade $500, buys by
   notional, sells by qty floored to 2dp, all market / gtc / prediction only).
   Held positions: take profit at +0.08 above the entry estimate, cut at
   -0.12, trim half above 0.90, close fully at >= 0.93. Equity < 97,000 stops
   new buys; < 94,000 flattens everything. Initial deployment buys the full
   basket in the first cycle (>= 10 fills on day one, subject to fills);
   afterwards it re-picks once per UTC day into free slots only. Poll default
   600s; `ONCE=1` runs one cycle; `DRY_RUN=1` prints intended orders without
   sending them. State (counter, entries, phase, picks) persists in
   `STATE_FILE` so restarts are idempotent.
