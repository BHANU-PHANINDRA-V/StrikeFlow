<div align="center">

# StrikeFlow

**Automated IST NIFTY Options Paper-Trading Terminal & OCO Execution Workstation**

[![Live Deployment](https://img.shields.io/badge/Live%20App-Render-10b981?style=for-the-badge&logo=render&logoColor=white)](https://strikeflow-a58e.onrender.com)
[![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A520.0.0-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/Tests-34%20Passing-6366f1?style=for-the-badge)](./tests)
[![Paper Trading Only](https://img.shields.io/badge/Execution-Paper%20Mode%20Only-f59e0b?style=for-the-badge)](#security--paper-trading-guarantees)

[**Launch Live Terminal →**](https://strikeflow-a58e.onrender.com) · [Strategy Rules](#automated-strategy-rules) · [Security Architecture](#security--paper-trading-guarantees) · [API Reference](#api-reference)

</div>

---

## Overview

**StrikeFlow** is a Node.js algorithmic paper-trading terminal built for **NIFTY 50 options**. It combines a **real-time manual OCO trading terminal** with a **timezone-locked (`Asia/Kolkata`) automated First-3-Minute-Candle strategy engine**:

- **Market Data (Read-Only):** ICICI Direct **Breeze API** (`breezeconnect`) for NIFTY spot quotes, 1-minute historical OHLC candles, and live WebSocket option ticks (with a built-in deterministic Mock Breeze feed for offline simulation).
- **Paper Execution:** **MegaBull Paper Trading REST API** (`https://api.megabull.in`) + a local `MockMegaBullBroker` simulator, orchestrated through a server-side **OCO Bracket Engine** (`SAFE_OCO`, `DUAL_OCO`, `ENTRY_ONLY`).
- **Strict Broker Isolation:** Process-level network and SDK guards ensure **zero real-money orders can ever be sent to ICICI Direct**.

> **Live Deployment:** https://strikeflow-a58e.onrender.com  
> *Automation is enabled automatically on startup (`AUTO_ENABLE_STRATEGY=true` by default) and runs on the `Asia/Kolkata` schedule using NIFTY lot size **65**, stopping automatically once the daily trade completes or `NO_TRADE` is reached.*

---

## Architecture

```mermaid
flowchart LR
    subgraph Data["Market Data Layer (Read-Only)"]
        B["ICICI Breeze API / MockBreezeClient"]
        MD["MarketDataService (1m -> 3m OHLC + Tick Freshness)"]
        B --> MD
    end

    subgraph Core["IST Strategy & Risk Core"]
        SCH["MarketScheduler (Asia/Kolkata)"]
        SEL["InstrumentSelector (ATM - 200 CE / ATM + 200 PE)"]
        ENG["StrategyEngine (18-State Validated FSM)"]
        STR["StrategyStore (Atomic JSON Persistence)"]
        SCH --> ENG
        SEL --> ENG
        MD --> ENG
        ENG <--> STR
    end

    subgraph Exec["Paper Execution Layer"]
        TM["TradeManager (Idempotency + Order Reconciliation)"]
        BRK["BracketEngine (SAFE_OCO / DUAL_OCO)"]
        MB["MegaBull Paper API / MockMegaBullBroker"]
        TM --> BRK --> MB
    end

    subgraph UI["Real-Time Dashboard (SSE)"]
        WEB["Automated Strategy + Manual Terminal + API Inspector"]
    end

    ENG --> TM
    ENG -.-> WEB
    BRK -.-> WEB
```

### Separation of Responsibilities

| Provider | Role in StrikeFlow | Permitted Actions |
|---|---|---|
| **ICICI Direct Breeze** | Market Data Only | `GET` NIFTY spot quotes, `GET` 1-minute historical OHLC (`getHistoricalDatav2`), read-only WebSocket quote ticks (`livestream.icicidirect.com`), and `SecurityMaster.zip` contract lookup |
| **MegaBull / Mock Broker** | Paper Execution Only | Instrument CSV download, paper order placement (`MKT` / `LIMIT` / `SL`), order status reconciliation, `PUT /api/order/bulk/cancel`, and virtual position tracking |

---

## Automated Strategy Rules

All strategy timestamps, candle windows, holidays, and schedules strictly reference **`Asia/Kolkata` (IST, UTC+05:30)** via [`src/istClock.js`](./src/istClock.js) — never the host server's local timezone.

### Daily IST Schedule

| Time (IST) | Milestone | Behavior |
|---|---|---|
| **09:00:00** | Daily Initialization | Validates trading day (skips weekends & configured holidays), checks Breeze & MegaBull connectivity, syncs NIFTY options master |
| **09:08:00** | Contract Selection | Fetches NIFTY Spot LTP, computes nearest ATM strike, selects nearest upcoming weekly expiry, picks **CE (`ATM - 200`)** and **PE (`ATM + 200`)** |
| **09:15:00** | Opening Window Start | Begins collecting the `09:15`, `09:16`, and `09:17` IST 1-minute candles |
| **09:18:00** | 3-Min Candle & Triggers | Validates all three 1-minute candles independently for CE & PE, builds local 3-minute OHLC (`O=9:15 open, H=max, L=min, C=9:17 close`), sets **`Trigger = 3m High + ₹0.10`**, starts live monitoring |
| **> 09:18:00** | Live Trigger Execution | Monitors live CE & PE option LTPs; **first contract to cross its trigger enters `BUY MKT` (1 lot default)** and permanently disables the opposite side for the day |
| **Post-Fill** | OCO Exit Management | Uses actual entry fill price: **`Target = Fill + ₹10`**, **`Stop-Loss = Fill - ₹5`** via `BracketEngine` (`SAFE_OCO`), auto-cancelling the sibling leg on exit |
| **15:00:00** | Entry Cutoff | Configurable cutoff; transitions to `NO_TRADE` if neither option triggered |

### Safety & Edge-Case Protections
- **Incomplete/Invalid Candles:** Missing `09:15`, `09:16`, or `09:17` candles, duplicate timestamps, or invalid OHLC trigger a safe `NO_TRADE` for the day.
- **Ambiguous Simultaneous Cross:** If both CE and PE appear to trigger in the same snapshot without tick-level precedence, StrikeFlow applies a documented `NO_TRADE` rule instead of guessing.
- **Stale Data & Disconnects:** Ignores ticks older than `maxLtpAgeMs` (default `15s`) and halts safely in `ERROR` on Breeze/MegaBull disconnection.
- **Idempotency & Restart Recovery:** Persists daily state atomically in `data/strategy-state.json` and enforces `tradingDate:side:token` execution keys plus `getOrders()` reconciliation before retrying uncertain network calls.
- **Late Startup Guard:** Starting automation after `09:15:00 IST` from `IDLE` marks the day `NO_TRADE` rather than entering on stale opening workflow.

---

## Security & Paper-Trading Guarantees

StrikeFlow enforces a **4-layer fail-closed architecture** in [`src/iciciSecurityGuard.js`](./src/iciciSecurityGuard.js) so **no real-money or ICICI Direct order can ever be executed**:

1. **Process-Level Network Egress Allowlist (`http`, `https`, `fetch`, `axios`):**
   - Intercepts all outgoing requests to `*.icicidirect.com` (including `Host`-header spoofing, `..` traversal, and URL-encoded paths) using non-writable descriptors.
   - Permits **only `GET`** requests to exact read-only endpoints (`customerdetails`, `quotes`, `historicalcharts`, `SecurityMaster.zip`, `livestream.icicidirect.com/socket.io/`). Any `POST`/`PUT`/`DELETE` or order/funds/margin endpoint (`/order`, `/squareoff`, `/funds`, `/margin`, `livefeeds.icicidirect.com`) throws `IciciSecurityViolationError` before opening a socket.
2. **Fail-Closed Read-Only Breeze SDK Proxy:**
   - Wraps the `breezeconnect` SDK instance in `createReadOnlyBreezeProxy()`, disabling 23 order, margin, funds, and strategy methods and rejecting order-notification WebSocket subscriptions.
3. **Execution Host Isolation:**
   - [`MegaBullClient`](./src/megabullClient.js) rejects any `baseUrl` other than `https://api.megabull.in` (or local test loopbacks) and [`TradeManager`](./src/tradeManager.js) rejects any Breeze-shaped adapter.
4. **Immutable Paper Mode:**
   - [`StrategyStore`](./src/strategyStore.js) forces `paperMode: true` on disk load and rejects `paperMode: false` via both `updateConfig()` and `POST /api/strategy/config`.

---

## Dashboard Features

- **Automated Strategy Panel (IST):** Live IST clock, 18-state FSM badge, next scheduled milestone, Breeze Feed mode (`Mock` / `Live`), NIFTY Spot / ATM / Expiry readout, CE & PE 3-minute OHLC and trigger levels, live entry/exit/P&L tracking, Emergency Stop, and SSE strategy logs.
- **Manual OCO Trading Terminal:** Full NIFTY options search (by strike, expiry, `CE`/`PE`, token), live LTP batch polling, Mock LTP simulator, `BUY`/`SELL` bracket ticket (`SAFE_OCO`, `DUAL_OCO`, `ENTRY_ONLY`), open orders & positions sync, and live HTTP API Inspector.

---

## Project Structure

```text
StrikeFlow/
├── public/
│   ├── index.html              # Automated Strategy + Manual OCO Terminal UI
│   ├── app.js                  # SSE client, search, bracket & strategy controls
│   └── styles.css              # Dark trading terminal theme
├── src/
│   ├── server.js               # HTTP server, REST APIs, SSE stream & static hosting
│   ├── breezeClient.js         # Read-only BreezeConnect wrapper + MockBreezeClient
│   ├── iciciSecurityGuard.js   # 4-layer network egress allowlist & SDK Proxy lock
│   ├── marketData.js           # 1m candle validation, 3m OHLC builder & tick freshness
│   ├── instrumentSelector.js   # ATM strike, weekly expiry & CE/PE contract mapper
│   ├── strategyEngine.js       # 18-state FSM, trigger evaluation & emergency stop
│   ├── marketScheduler.js      # IST scheduler, holiday calendar & late-start recovery
│   ├── tradeManager.js         # Idempotent entry, MegaBull reconciliation & OCO bridge
│   ├── strategyStore.js        # Atomic JSON state persistence & recovery
│   ├── istClock.js             # Asia/Kolkata timezone & NSE trading-day utilities
│   ├── megabullClient.js       # MegaBull Paper Trading REST client
│   ├── instrumentParser.js     # MegaBull CSV parser & NIFTY option normalizer
│   ├── bracketEngine.js        # OCO Entry + Stop-Loss + Target orchestration engine
│   └── mockBroker.js           # Deterministic in-memory MegaBull paper simulator
└── tests/
    ├── megabull.test.js        # MegaBull, parser & BracketEngine integration tests
    ├── security.test.js        # Network egress, SDK Proxy & paper-only security tests
    └── strategy.test.js        # End-to-end tests for all 23+ strategy & IST scenarios
```

---

## Quick Start

### Prerequisites
- **Node.js** `>= 20.0.0`

### Run Locally

```bash
git clone https://github.com/BHANU-PHANINDRA-V/StrikeFlow.git
cd StrikeFlow
npm install
npm start
```

Open `http://127.0.0.1:3456`.

### Using Live Data & Paper Execution
1. **Mock Testing (Zero Credentials):** Leave both the top bar on **Mock Simulator** and **Breeze Market Data Feed** on **Mock Breeze Feed**.
2. **Live Breeze Market Data:** Switch **Breeze Market Data Feed** to **Live Breeze API**, enter your Breeze `App Key`, `Secret Key`, and today's `Session Token`, and click **Connect Breeze**.
3. **Live MegaBull Paper Trading:** Generate an `api-key` from `https://trade.megabull.in`, switch the header toggle to **Live MegaBull API**, paste your key, and click **Connect & Sync**.
4. **Automatic Schedule:** Automation starts active by default (`09:00` → `09:08` → `09:15` → `09:18` IST) with no manual start click needed, and stops automatically once the daily trade completes or `NO_TRADE` is reached. (Set `MEGABULL_API_KEY`, `BREEZE_APP_KEY`, `BREEZE_SECRET_KEY`, and `BREEZE_SESSION_TOKEN` env vars for automatic `LIVE` mode on boot.)

### Run Automated Tests

```bash
npm test
```

Runs 34 tests across [`tests/megabull.test.js`](./tests/megabull.test.js), [`tests/security.test.js`](./tests/security.test.js), and [`tests/strategy.test.js`](./tests/strategy.test.js) with zero real orders.

---

## API Reference

| Endpoint | Method | Purpose |
|---|---|---|
| `/api/health` | `GET` | Health check (`{ ok, mode }`) |
| `/api/stream` | `GET` | Server-Sent Events stream (`bracket`, `log`, `strategy`, `strategy_log`) |
| `/api/security/status` | `GET` | Read-only ICICI Direct guard status & blocked violation count |
| `/api/strategy/status` | `GET` | Current IST clock, strategy state, selection, candles, triggers, and trade P&L |
| `/api/strategy/config` | `POST` | Enable/disable automation, set lots, cutoff, and holidays (`paperMode: false` rejected) |
| `/api/strategy/breeze/connect` | `POST` | Connect Live Breeze (`appKey`, `secretKey`, `sessionToken`) or Mock Breeze |
| `/api/strategy/emergency-stop` | `POST` | Immediately disable automation, square off/cancel active trade, and halt for the day |
| `/api/strategy/logs` | `GET` / `DELETE` | View or clear IST strategy event logs |
| `/api/options/search` | `GET` | Search NIFTY options by strike, expiry, option type (`CE`/`PE`), or token |
| `/api/brackets` & `/api/brackets/execute` | `GET` / `POST` | List or execute manual `SAFE_OCO` / `DUAL_OCO` / `ENTRY_ONLY` brackets |
| `/api/orders` & `/api/positions` | `GET` | Inspect open/executed orders and positions from MegaBull / Mock Broker |

---

## Disclaimer

This project is strictly a **paper-trading and algorithmic strategy testing workstation**. All automated and manual trades run exclusively on MegaBull's virtual-money paper environment or the local mock simulator, with real-money execution disabled at both the network and application layers.
