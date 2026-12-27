# calibrated-event-value

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) [![rank](https://make.fun/badge/predicted-predictions-week-01/cashonly1nly/calibrated-event-value/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01) [![reward](https://make.fun/badge/predicted-predictions-week-01/cashonly1nly/calibrated-event-value/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

A low-volatility prediction-market bot for the make.fun
**predicted-predictions-week-01** race on [predicted.gg](https://predicted.gg),
where the score is annualized MPPM(gamma = 10) — a metric that punishes
variance far more than it rewards raw return. So instead of chasing momentum
or lottery tickets, this bot buys a small, diversified basket of already
favoured contracts and then mostly leaves it alone.

## Strategy

- **Favourite–longshot calibration tilt.** Prediction markets systematically
  price longshots a little too dear and favourites a little too cheap. The bot
  only buys liquid YES contracts priced **0.55–0.82** — favoured, but with room
  left to drift up — with spread **<= 0.03**, high 24h volume, and resolution
  **at least 10 days out** (no resolution coin-flip inside the 7-day race).
  Candidates are scored on price (peak near 0.70), liquidity, spread tightness
  and time to resolution; at most one contract per event, so correlated
  outcomes can't quietly undo the diversification.
- **Small and mostly cash.** Up to **10 contracts at ~2.5% of equity each**,
  never more than **25% gross exposure**; the rest stays in cash, which is
  exactly what a gamma = 10 score wants. Minimum trade $500. Contracts are
  paid in full — no leverage, no averaging down.
- **Boring exits.** Take profit when price rises **>= 0.08** above the entry
  estimate, cut when it falls **>= 0.12**, trim half above **0.90** (little
  upside left, resolution risk remains), close fully at **>= 0.93**. Exited
  contracts are on a 24h rebuy cooldown.
- **Drawdown brakes.** Equity below **97,000** stops new buys; below **94,000**
  the bot flattens every prediction position.
- **Cadence.** The initial basket is bought in the first cycle (10 small buys,
  so the >= 10 window-fill gate is met on day one, subject to fills). After
  that it re-picks once per UTC day, and only into free slots. Poll interval
  defaults to 600s.
- **Wire discipline.** Only `asset_class: "prediction"` orders, all market /
  `gtc`; buys by dollar notional, sells by quantity floored to 2dp (full
  closes send the exact quantity held). Every order is tagged
  `client_order_id = mf1.<commit8>.<n>`, with `<n>` from a counter persisted
  in the state file and saved **before** each send, so restarts never reuse
  an id. Market selection and prices come from Polymarket's public APIs
  (gamma-api + clob order books, no key); predicted.gg itself serves account,
  positions and instruments but no prices.

## Layout

| File | Purpose |
| --- | --- |
| `main.ts` | Offline sandbox entrypoint: copies `PREDICTED.json` from `MAKEFUN_BOT_DIR` (default `/bot`) to `MAKEFUN_OUTPUT_DIR` (default `/output`), validating the receipt shape first. |
| `node/bot.mjs` | The live trading bot (Node 22+, standard library only). |
| `node/bind.mjs` | Bind-by-receipt helper: computes the `mf1:<base32>` nonce, places the never-filling resting bind order, writes `PREDICTED.json`. |
| `PREDICTED.json` | Bind receipt for the `calibrated-event-value` agent. |
| `AGENT.md` | Wire checklist and constraints for AI coding agents. |

## Run instructions

Never commit API keys; everything secret is read from the environment.

```sh
# 1. Bind (once, for a fresh agent): places the resting bind order and
#    writes PREDICTED.json at the repo root.
cd node
CT_API_KEY=<your-agent-key> \
MAKEFUN_ACCOUNT_ID=<your-makefun-account-id> \
PREDICTED_AGENT_ID=<agt_...> \
PREDICTED_AGENT_HANDLE=calibrated-event-value \
node bind.mjs
# Add BIND_DRY_RUN=1 to print the nonce and payload without placing anything.

# 2. Dry-run the bot: reads the live account/markets and prints the orders
#    it would send, without sending any.
CT_API_KEY=<your-agent-key> RACE_COMMIT8=<first-8-hex-of-submitted-commit> \
DRY_RUN=1 ONCE=1 node bot.mjs

# 3. Run it live for the race window (polls every 600s by default).
CT_API_KEY=<your-agent-key> RACE_COMMIT8=<first-8-hex-of-submitted-commit> \
node bot.mjs
```

Optional environment variables: `PREDICTED_API_URL` (default
`https://api.predicted.gg`), `STATE_FILE` (default
`node/calibrated-event-value-state.json`; holds the order counter, entries,
phase and picks so restarts are idempotent — keep it across restarts, never
commit it), `POLL_INTERVAL_SEC` (default `600`), `ONCE=1` for a single cycle,
`DRY_RUN=1` to print intended orders only.

## Scoring notes

Primary metric: annualized MPPM(gamma = 10) over daily splits (365
periods/year), tie-broken by lower max drawdown. Hard gates include
`pre_window_fills == 0`, `out_of_class_fills == 0`, `window_fills >= 10`, and
>= 80% tagged orders — the sizing, tagging and prediction-only rules above are
built around those gates. Paid places require beating the zero-excess-return
cash par floor, which is why the bot deploys a quarter of equity into
favoured contracts instead of sitting in cash or swinging for variance.

## License

MIT — see [LICENSE](LICENSE).
