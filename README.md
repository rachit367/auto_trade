# Alpha Upstox — AI Trading Automation System

> Telegram signal → LLM parsing → Upstox execution → P&L tracking — fully automated.

Reads trading signals from a Telegram group, uses an LLM to parse them into structured trade actions, and executes them on Upstox. Supports **Sandbox** (paper trading) and **Live** (real money) modes switchable from the dashboard at runtime — no restart needed.

---

## How It Works

```
Telegram Group
     ↓  raw signal message  (e.g. "nifty 27000 call 27 march buy")
LLM  (OpenRouter / OpenAI)
     ↓  structured JSON  { symbol, strike, type, expiry_date, entry, SL, targets }
Instrument Lookup  (MongoDB — Upstox NSE master)
     ↓  exact contract  e.g. NSE_FO|NIFTY26MAR27000CE  (expiry-aware)
Upstox API  →  LIMIT order placed  →  SL + target orders
     ↓
Dashboard  (SSE real-time push)
     ↓  live LTP, P&L, order book, journal
```

---

## Quick Start

**Double-click `start.bat`** — that's it.

The bat file automatically:
- Checks Node.js is installed
- Runs `npm install` if `node_modules` is missing
- Copies `.env.example` → `.env` if no `.env` exists
- Starts the server
- Opens `http://localhost:3000` in your browser after 3 seconds

---

## Prerequisites

| Requirement | Where to get |
|---|---|
| **Node.js v18+** | https://nodejs.org |
| **MongoDB** | Running locally on port 27017 (or Atlas URI) |
| **Upstox Developer Account** | https://account.upstox.com/developer/apps |
| **Telegram API credentials** | https://my.telegram.org |
| **OpenRouter API key** | https://openrouter.ai (free models available) |

---

## Configuration (`.env`)

### Telegram
```env
TELEGRAM_API_ID=           # from https://my.telegram.org
TELEGRAM_API_HASH=         # from https://my.telegram.org
TELEGRAM_PHONE_NUMBER=     # e.g. +919999999999
TELEGRAM_SESSION_STRING=   # auto-generated on first run — see below
TELEGRAM_GROUP_ID=         # e.g. -1001234567890 (negative number)
TELEGRAM_FETCH_INTERVAL=30 # seconds between polls
```

**First run — Telegram auth:**
1. Leave `TELEGRAM_SESSION_STRING` blank
2. Start the bot — it will prompt for OTP
3. Copy the printed session string into `.env` → restart. No login again after that.

### LLM
```env
LLM_PROVIDER=openrouter          # or: openai
OPENROUTER_API_KEY=              # from https://openrouter.ai
OPENROUTER_MODEL=stepfun/step-3.5-flash:free
OPENROUTER_FALLBACK_MODEL=arcee-ai/trinity-large-preview:free
```

### Upstox — Sandbox (default, safe for testing)
Go to [account.upstox.com/developer/apps](https://account.upstox.com/developer/apps) → **Sandbox** tab.
```env
UPSTOX_MODE=sandbox                   # always start here
UPSTOX_SANDBOX_API_KEY=              # Sandbox API Key
UPSTOX_SANDBOX_API_SECRET=           # Sandbox API Secret
UPSTOX_SANDBOX_TOKEN=                # Generate from Sandbox tab (valid 30 days)
```

### Upstox — Live (real money)
Go to [account.upstox.com/developer/apps](https://account.upstox.com/developer/apps) → **Live** tab.
Set redirect URI to `http://localhost:3000/callback`.
```env
UPSTOX_LIVE_API_KEY=                 # Live API Key
UPSTOX_LIVE_API_SECRET=              # Live API Secret
UPSTOX_LIVE_TOKEN=                   # auto-filled by OAuth — leave blank
```
> After filling in Live API Key + Secret, switch to Live from the dashboard. It will redirect you to Upstox login. Token is saved automatically.

### Upstox — Analytics (optional)
```env
UPSTOX_ANALYTICS_TOKEN=              # Historical Data API token (paid) — falls back to trading token if blank
```

### Risk Controls
```env
TRADE_LOTS=1              # lots per signal (quantity = lots × lot_size)
MAX_TRADES_PER_DAY=5      # hard cap — no new trades after this
MAX_DAILY_LOSS=10000      # auto-exit all positions if total loss hits ₹10,000
ENABLE_STOP_LOSS=true     # auto-place SL order with each entry
ENABLE_TRAILING_SL=true
ENABLE_TARGETS=true       # auto-place target order with each entry
```

### Server & Database
```env
PORT=3000
MONGODB_URI=mongodb://localhost:27017/alphabot
```

---

## Dashboard (`http://localhost:3000`)

| Feature | Detail |
|---|---|
| **Live P&L cards** | Realized + Unrealized + Total, updates in real-time via SSE |
| **Active Trades table** | Symbol, type, direction, entry, LTP, live P&L, SL, targets |
| **Exit button** | Per-trade market exit directly from dashboard |
| **Order book** | Pending/open orders with Cancel button |
| **Closed Trades journal** | Full history — entry, exit, P&L, reason |
| **Win Rate / Stats** | All-time performance from MongoDB |
| **Funds & Margin** | Available margin, used margin, net cash (live mode only) |
| **Mode toggle** | Switch Sandbox ↔ Live without restarting the server |
| **Live indicator** | Green pulsing dot = SSE connected and receiving data |

### Mode Switching (from dashboard)
- Default is always **Sandbox** — no real money, safe to run anytime
- **Switch to Live**: click button → confirm → redirected to Upstox OAuth login → token saved automatically
- **Switch to Sandbox**: instant, no auth needed
- Market data feed automatically switches (REST polling in sandbox, WebSocket in live)

---

## Sandbox vs Live

| Feature | Sandbox | Live |
|---|---|---|
| Orders | Simulated | Real money on Upstox |
| P&L updates | REST LTP poll every 5s | WebSocket real-time |
| WebSocket LTP feed | ❌ Not supported by Upstox | ✅ Auto-connects 09:15–15:30 IST |
| Portfolio WebSocket | ❌ | ✅ Real-time order fill alerts |
| Funds & Margin card | Hidden | Shown |
| Token refresh | Not needed (30-day static token) | OAuth via dashboard → Switch to Live |

---

## Signal Handling

### What the LLM understands
- **Index options**: NIFTY, BANKNIFTY, FINNIFTY, MIDCPNIFTY, SENSEX, BANKEX
- **Stock options & futures**: RELIANCE, TCS, INFY, HDFCBANK, TATAMOTORS, SBIN, etc.
- **Informal names**: auto-normalized — "BNF" → BANKNIFTY, "SBI" → SBIN, "L&T" → LT, "Reliance Industries" → RELIANCE, "HDFC Bank" → HDFCBANK, etc.
- **Expiry from message**: "27 March" → `2026-03-27`, "this week" → nearest Thursday, "March end" → last Thursday of March

### Supported actions
| Action | Effect |
|---|---|
| `NEW_TRADE` | Opens position: LIMIT order + SL order + target order |
| `EXIT_POSITION` | Exits entire position at market |
| `EARLY_EXIT` | Exit before original target |
| `UPDATE_STOP_LOSS` | Modifies SL on active trade |
| `UPDATE_TRAILING_SL` | Sets/updates trailing stop-loss |
| `UPDATE_TARGET` | Modifies target price |
| `PARTIAL_BOOK` | Books partial profits |
| `CANCEL_PENDING_ORDER` | Cancels a pending limit order |
| `NO_ACTION` | Noise / ambiguous message — ignored |

### Expiry-aware instrument matching
Given "nifty 27000 call 27 march":
1. LLM extracts: `{ symbol: NIFTY, strike: 27000, option_type: CE, expiry_date: 2026-03-27 }`
2. MongoDB queries all NIFTY 27000 CE contracts with expiry ≥ today
3. Picks the contract with expiry closest to 2026-03-27
4. Result: exact `NSE_FO|NIFTY26MAR27000CE` instrument key — no guessing

---

## Project Structure

```
alpha upstox/
├── start.bat                        ← double-click to start everything
├── server.js                        ← Express + all REST endpoints + SSE push
├── .env                             ← credentials (never commit)
├── .env.example                     ← template
├── public/
│   └── dashboard.html               ← real-time trading dashboard
├── src/
│   ├── config/config.js             ← dynamic sandbox/live getters + switchMode()
│   ├── llm/
│   │   ├── llmClient.js             ← LLM signal analysis (OpenRouter / OpenAI)
│   │   └── signalParser.js          ← JSON parser + multi-signal support
│   ├── memory/
│   │   └── tradeStateManager.js     ← in-memory P&L + state (persisted to data/)
│   ├── scheduler/
│   │   └── cronRunner.js            ← pipeline orchestrator (runs every 60s)
│   ├── telegram/
│   │   └── telegramClient.js        ← MTProto client + message deduplication
│   ├── trading/
│   │   ├── instrumentManager.js     ← NSE master sync + expiry-aware lookup + aliases
│   │   ├── marketDataManager.js     ← WebSocket (live) + REST LTP polling (sandbox)
│   │   ├── tradeEngine.js           ← order execution + SL/target management
│   │   ├── upstoxClient.js          ← full Upstox SDK wrapper (50+ functions)
│   │   ├── journalManager.js        ← MongoDB trade journal
│   │   ├── riskManager.js           ← daily loss limit + trade limits + duplicate check
│   │   └── tokenServer.js           ← OAuth /auth + /callback flow
│   └── utils/
│       ├── eventBus.js              ← internal pub/sub (SSE push)
│       ├── timeUtils.js             ← IST market hours helper
│       └── logger.js                ← Winston logger
└── data/
    └── state.json                   ← persisted trade state (auto-managed)
```

---

## REST API Reference

### Dashboard & Real-time
| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/` | Dashboard UI |
| `GET` | `/api/stream` | SSE stream — real-time P&L + trade updates |
| `GET` | `/health` | Server health + MongoDB status + mode |
| `GET` | `/status` | Current snapshot (active trades, P&L) |
| `POST` | `/api/mode` | Switch mode `{ "mode": "sandbox" \| "live" }` |
| `POST` | `/api/trades/:key/exit` | Manually exit a trade (dashboard Exit button) |
| `DELETE` | `/api/orders/:orderId` | Cancel a specific order |

### Portfolio
| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/positions` | Live positions from Upstox |
| `GET` | `/holdings` | Long-term holdings |
| `GET` | `/orders` | Today's order book |
| `GET` | `/margin?segment=SEC` | Funds and margin |
| `POST` | `/positions/exit` | Exit all positions |
| `POST` | `/orders/cancel-all` | Cancel all open orders |

### Market Data
| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/quote/ltp?symbols=NSE_FO\|...` | Last traded price |
| `GET` | `/quote/ohlc?symbols=...&interval=1d` | OHLC snapshot |
| `GET` | `/quote/full?symbols=...` | Full quote with depth + OI |
| `GET` | `/candles?instrumentKey=...&interval=day` | Historical candles |
| `GET` | `/candles/intraday?instrumentKey=...` | Today's intraday candles |
| `GET` | `/options/chain?instrumentKey=...&expiryDate=...` | Option chain |

### Journal & Stats
| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/journal?limit=50` | Closed trade history from MongoDB |
| `GET` | `/stats` | Win rate, total P&L, trade counts |

---

## Troubleshooting

| Problem | Fix |
|---|---|
| Page shows "Connecting..." | Ensure server is running. Open `http://localhost:3000` — not the file directly |
| No trades being taken | Check logs — LLM may return NO_ACTION. Verify Telegram group ID is correct |
| P&L stuck at ₹0 (sandbox) | Normal until a trade is open. REST LTP polling starts within 5s of first trade |
| MongoDB error on start | Run `mongod` in a terminal to start MongoDB |
| Instrument not found | Wait for "Master Data Sync Complete" in logs — NSE master downloads on startup |
| Live token expired | Click **Switch to Live** on dashboard → re-login via Upstox OAuth |
| Telegram OTP not received | Check phone number includes country code e.g. `+91...` |

---

## Disclaimer

Trading involves significant financial risk. This bot is for educational and automation purposes only. Always test thoroughly in sandbox mode before going live. The developers are not responsible for any financial losses.
