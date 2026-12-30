# StrikeFlow — MegaBull API NIFTY Options Terminal

A local trading terminal and API testing workstation built to search NIFTY options and execute **Entry + Stop-Loss + Target** bracket/OCO workflows against the [MegaBull Paper Trading REST API](https://api.megabull.in/swagger-ui.html).

## MegaBull API Verification Summary

Verified against the official OpenAPI 3.0 specification (`https://api.megabull.in/api-docs/api-key`):

1. **NIFTY Options Search — Supported (via CSV + LTP)**:
   - MegaBull does not expose a dedicated search endpoint, but `GET /api/marketwatch/instruments` returns an S3 CSV (`tradingSymbol`, `instrumentName`, `instrumentToken`, etc.).
   - StrikeFlow downloads, parses, and indexes NIFTY `CE`/`PE` options by strike, expiry, and token, and fetches live quotes via `GET /api/marketwatch/ltp/{instrumentToken}`.
2. **Entry Price + Stop-Loss + Target — Orchestrated OCO (No Single-Request Bracket Order)**:
   - `POST /api/order/buysell` accepts single-leg orders (`orderType`: `MKT`, `LIMIT`, or `SL`) with `instrumentToken`, `qty`, `type` (`BUY`/`SELL`), `duration` (`MIS`/`CNC`), `price` (for `LIMIT`), and `triggerPrice` (for `SL`).
   - MegaBull has **no native single-call Bracket Order (BO) or GTT/OCO parameter**.
   - StrikeFlow bridges this with a server-side OCO Bracket Engine:
     - **Safe OCO (Recommended)**: Places your `MKT` or `LIMIT` Entry order; once filled (`COMPLETE`), places an exchange `SL` order (`triggerPrice`) and monitors live LTP for your Target — cancelling the `SL` via `PUT /api/order/bulk/cancel` and exiting `MKT` when Target is reached.
     - **Dual Orders OCO**: Places both exchange `SL` and exchange `LIMIT` Target after entry fills, and auto-cancels the sibling order when either completes.

## Running Locally

```bash
npm start
```

Open `http://127.0.0.1:3456`:
- **Mock Simulator Mode**: Test option search, Entry/SL/Target brackets, and simulated LTP triggers offline or outside NSE market hours.
- **Live MegaBull API Mode**: Generate an `api-key` from Profile on `https://trade.megabull.in`, switch to **Live MegaBull API**, paste your key, and click **Connect & Sync**.

## Running Tests

```bash
npm test
```
