import { createRequire } from 'node:module';
import { formatBreezeExpiry, getIstParts } from './istClock.js';
import {
  createReadOnlyBreezeProxy,
  installIciciSecurityGuard,
  getSecurityGuardStatus,
} from './iciciSecurityGuard.js';

installIciciSecurityGuard();

const require = createRequire(import.meta.url);

function loadBreezeConstructor() {
  const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  const mod = require('breezeconnect');
  // breezeconnect sets NODE_TLS_REJECT_UNAUTHORIZED='0' on load; restore if previously unset
  if (prevTls === undefined) {
    delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  } else {
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
  }
  return mod.BreezeConnect;
}

/**
 * Normalizes a Breeze option contract descriptor from an instrument selection.
 */
export function toBreezeOptionContract(option) {
  const expiry = formatBreezeExpiry(option.expiry);
  const optType = String(option.optionType || '').toUpperCase();
  return {
    key: `${option.strike}${optType}`,
    optionType: optType,
    stockCode: 'NIFTY',
    exchangeCode: 'NFO',
    productType: 'options',
    expiryDateIso: expiry.iso,
    expiryDateDmy: expiry.dmy,
    expiryDateDmyUpper: expiry.dmyUpper,
    strikePrice: String(option.strike),
    right: optType === 'CE' ? 'call' : 'put',
    wsRight: optType === 'CE' ? 'Call' : 'Put',
  };
}

/**
 * Live ICICI Direct Breeze API Client (Market Data only — never places orders).
 */
export class BreezeClient {
  /**
   * @param {{
   *   appKey?: string,
   *   secretKey?: string,
   *   sessionToken?: string,
   *   sdkFactory?: (opts: { appKey: string }) => object,
   *   onLog?: (entry: object) => void,
   *   onStatusChange?: (status: object) => void,
   * }} [options]
   */
  constructor(options = {}) {
    this.mode = 'LIVE';
    this.appKey = options.appKey || process.env.BREEZE_APP_KEY || '';
    this.secretKey = options.secretKey || process.env.BREEZE_SECRET_KEY || '';
    this.sessionToken = options.sessionToken || process.env.BREEZE_SESSION_TOKEN || '';
    this.sdkFactory = options.sdkFactory || null;
    this.onLog = options.onLog || (() => {});
    this.onStatusChange = options.onStatusChange || (() => {});

    this.breeze = null;
    this.connected = false;
    this.wsConnected = false;
    this.lastError = null;
    this.lastCheckedAt = null;
    this.wsSubscriptions = new Map(); // wsToken -> contract metadata
    this.pollTimer = null;
    this._tickCallback = null;
  }

  _log(method, endpoint, requestBody, ok, responseBody, durationMs = 0) {
    this.onLog({
      id: `brz-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      mode: 'BREEZE',
      method,
      path: endpoint,
      requestBody: requestBody ?? null,
      status: ok ? 200 : 500,
      durationMs,
      responseBody,
      ok,
    });
  }

  getStatus() {
    return {
      mode: 'LIVE',
      configured: Boolean(this.appKey && this.secretKey && this.sessionToken),
      connected: this.connected,
      wsConnected: this.wsConnected,
      hasAppKey: Boolean(this.appKey),
      hasSecretKey: Boolean(this.secretKey),
      hasSessionToken: Boolean(this.sessionToken),
      userId: this.breeze?.userId || null,
      lastCheckedAt: this.lastCheckedAt,
      lastError: this.lastError,
      securityGuard: getSecurityGuardStatus(),
    };
  }

  setCredentials({ appKey, secretKey, sessionToken }) {
    if (typeof appKey === 'string') this.appKey = appKey.trim();
    if (typeof secretKey === 'string') this.secretKey = secretKey.trim();
    if (typeof sessionToken === 'string') this.sessionToken = sessionToken.trim();
    this.connected = false;
    this.lastError = null;
    this.onStatusChange(this.getStatus());
  }

  async connect(creds = null) {
    if (creds) this.setCredentials(creds);
    if (!this.appKey || !this.secretKey || !this.sessionToken) {
      this.connected = false;
      this.lastError = 'Missing Breeze credentials (appKey, secretKey, or sessionToken).';
      this.onStatusChange(this.getStatus());
      throw new Error(this.lastError);
    }

    const startedAt = Date.now();
    try {
      const BreezeCtor = this.sdkFactory
        ? null
        : loadBreezeConstructor();
      const instance = this.sdkFactory
        ? this.sdkFactory({ appKey: this.appKey })
        : new BreezeCtor({ appKey: this.appKey });

      await instance.generateSession(this.secretKey, this.sessionToken);

      // Wrap in fail-closed read-only Proxy and disable all order/fund SDK methods
      this.breeze = createReadOnlyBreezeProxy(instance);
      this.connected = true;
      this.lastError = null;
      this.lastCheckedAt = new Date().toISOString();
      this._log('POST', 'breeze:generateSession', { appKey: `${this.appKey.slice(0, 4)}...` }, true, { userId: instance.userId || 'OK' }, Date.now() - startedAt);
      this.onStatusChange(this.getStatus());
      return this.getStatus();
    } catch (err) {
      this.connected = false;
      this.lastError = typeof err === 'string' ? err : (err?.message || 'Breeze session generation failed');
      this._log('POST', 'breeze:generateSession', null, false, { error: this.lastError }, Date.now() - startedAt);
      this.onStatusChange(this.getStatus());
      throw new Error(`Breeze authentication failed: ${this.lastError}`);
    }
  }

  async checkConnectivity() {
    if (!this.breeze || !this.connected) {
      await this.connect();
    }
    const spot = await this.getNiftySpotLtp();
    this.lastCheckedAt = new Date().toISOString();
    this.onStatusChange(this.getStatus());
    return { ok: true, spot };
  }

  async getNiftySpotLtp() {
    if (!this.breeze || !this.connected) {
      throw new Error('Breeze session not connected.');
    }
    const startedAt = Date.now();
    const params = {
      stockCode: 'NIFTY',
      exchangeCode: 'NSE',
      productType: 'cash',
      expiryDate: '',
      right: '',
      strikePrice: '',
    };
    const resp = await this.breeze.getQuotes(params);
    const ok = resp && resp.Status === 200 && Array.isArray(resp.Success) && resp.Success.length > 0;
    this._log('GET', 'breeze:quotes(NIFTY)', params, ok, resp, Date.now() - startedAt);
    if (!ok) {
      const errMsg = resp?.Error || 'Failed to fetch NIFTY spot quote from Breeze';
      this.lastError = errMsg;
      throw new Error(errMsg);
    }
    const row = resp.Success[0];
    const ltp = Number(row.ltp ?? row.last ?? row.close);
    if (!Number.isFinite(ltp) || ltp <= 0) {
      throw new Error(`Invalid NIFTY spot LTP from Breeze: ${row.ltp}`);
    }
    return {
      symbol: 'NIFTY',
      ltp,
      timestampMs: Date.now(),
      raw: row,
    };
  }

  async getOptionQuote(contract) {
    if (!this.breeze || !this.connected) {
      throw new Error('Breeze session not connected.');
    }
    const startedAt = Date.now();
    const params = {
      stockCode: contract.stockCode || 'NIFTY',
      exchangeCode: contract.exchangeCode || 'NFO',
      productType: contract.productType || 'options',
      expiryDate: contract.expiryDateIso,
      right: contract.right,
      strikePrice: String(contract.strikePrice),
    };
    const resp = await this.breeze.getQuotes(params);
    const ok = resp && resp.Status === 200 && Array.isArray(resp.Success) && resp.Success.length > 0;
    this._log('GET', `breeze:quotes(${contract.key || contract.strikePrice})`, params, ok, ok ? { ltp: resp.Success[0].ltp } : resp, Date.now() - startedAt);
    if (!ok) {
      throw new Error(resp?.Error || `Breeze option quote failed for ${contract.strikePrice} ${contract.right}`);
    }
    const row = resp.Success[0];
    const ltp = Number(row.ltp ?? row.last);
    if (!Number.isFinite(ltp) || ltp <= 0) {
      throw new Error(`Invalid option LTP from Breeze for ${contract.strikePrice} ${contract.right}: ${row.ltp}`);
    }
    return {
      optionType: contract.optionType,
      ltp,
      timestampMs: Date.now(),
      source: 'REST_QUOTE',
      raw: row,
    };
  }

  async getHistoricalOneMinCandles(contract, fromUtcIso, toUtcIso) {
    if (!this.breeze || !this.connected) {
      throw new Error('Breeze session not connected.');
    }
    const startedAt = Date.now();
    const params = {
      interval: '1minute',
      fromDate: fromUtcIso,
      toDate: toUtcIso,
      stockCode: contract.stockCode || 'NIFTY',
      exchangeCode: contract.exchangeCode || 'NFO',
      productType: contract.productType || 'options',
      expiryDate: contract.expiryDateIso,
      right: contract.right,
      strikePrice: String(contract.strikePrice),
    };
    const resp = await this.breeze.getHistoricalDatav2(params);
    const ok = resp && resp.Status === 200 && Array.isArray(resp.Success);
    this._log(
      'GET',
      `breeze:historicalDatav2(${contract.strikePrice}${contract.optionType || ''})`,
      params,
      ok,
      ok ? { count: resp.Success.length } : resp,
      Date.now() - startedAt
    );
    if (!ok) {
      throw new Error(resp?.Error || `Breeze historical 1m data failed for ${contract.strikePrice} ${contract.right}`);
    }
    return resp.Success;
  }

  _resolveWsToken(contract) {
    const nfoDict = this.breeze?.stockScriptDictList?.[4];
    if (!nfoDict) return null;
    const rightCode = contract.optionType === 'CE' ? 'CE' : 'PE';
    const candidates = [
      `OPT-NIFTY-${contract.expiryDateDmy}-${contract.strikePrice}-${rightCode}`,
      `OPT-NIFTY-${contract.expiryDateDmyUpper}-${contract.strikePrice}-${rightCode}`,
    ];
    for (const c of candidates) {
      if (nfoDict[c]) return `4.1!${nfoDict[c]}`;
    }
    const targetUpper = candidates[1].toUpperCase();
    for (const [k, tok] of Object.entries(nfoDict)) {
      if (k.toUpperCase() === targetUpper) {
        return `4.1!${tok}`;
      }
    }
    return null;
  }

  async subscribeOptionTicks(contracts, onTick, { pollFallbackMs = 1500 } = {}) {
    if (!this.breeze || !this.connected) {
      throw new Error('Breeze session not connected.');
    }
    this._tickCallback = onTick;
    this.wsSubscriptions.clear();

    if (!this.wsConnected) {
      try {
        this.breeze.wsConnect();
        this.wsConnected = true;
      } catch (err) {
        this.wsConnected = false;
        this._log('WS', 'breeze:wsConnect', null, false, { error: err.message });
      }
    }

    if (this.breeze) {
      this.breeze.onTicks = (tick) => {
        if (!tick || !this._tickCallback) return;
        const ltp = Number(tick.last ?? tick.ltp);
        if (!Number.isFinite(ltp) || ltp <= 0) return;
        const sym = String(tick.symbol || tick.Symbol || '');
        const sub = this.wsSubscriptions.get(sym);
        if (!sub) return;
        this._tickCallback({
          optionType: sub.optionType,
          symbol: sym,
          ltp,
          timestampMs: Date.now(),
          ltt: tick.ltt || null,
          source: 'WS',
        });
      };
    }

    for (const contract of contracts) {
      if (!this.wsConnected) continue;
      try {
        const wsToken = this._resolveWsToken(contract);
        if (wsToken) {
          this.wsSubscriptions.set(wsToken, contract);
          await this.breeze.subscribeFeeds({ stockToken: wsToken });
          this._log('WS', 'breeze:subscribeFeeds', { stockToken: wsToken, optionType: contract.optionType }, true, { subscribed: true });
        } else {
          const dict = this.breeze.getStockTokenValue({
            exchangeCode: 'NFO',
            stockCode: 'NIFTY',
            productType: 'options',
            expiryDate: contract.expiryDateDmy,
            strikePrice: String(contract.strikePrice),
            right: contract.wsRight,
            getExchangeQuotes: true,
            getMarketDepth: false,
          });
          if (dict?.exch_quote_token) {
            this.wsSubscriptions.set(dict.exch_quote_token, contract);
            await this.breeze.subscribeFeeds({ stockToken: dict.exch_quote_token });
            this._log('WS', 'breeze:subscribeFeeds', { stockToken: dict.exch_quote_token, optionType: contract.optionType }, true, { subscribed: true });
          }
        }
      } catch (err) {
        this._log('WS', 'breeze:subscribeFeeds', { contract: contract.key }, false, { error: String(err) });
      }
    }

    // Keep lightweight REST quote fallback polling so strategy still receives fresh prices if WS stalls
    this._startQuotePollFallback(contracts, pollFallbackMs);
    this.onStatusChange(this.getStatus());
  }

  _startQuotePollFallback(contracts, pollFallbackMs) {
    this._stopQuotePollFallback();
    if (!pollFallbackMs || pollFallbackMs <= 0) return;
    this.pollTimer = setInterval(async () => {
      if (!this.connected || !this._tickCallback) return;
      for (const c of contracts) {
        try {
          const q = await this.getOptionQuote(c);
          this._tickCallback({
            optionType: c.optionType,
            symbol: c.key,
            ltp: q.ltp,
            timestampMs: q.timestampMs,
            source: 'REST_POLL',
          });
        } catch {
          // handled by stale data / error checks
        }
      }
    }, pollFallbackMs);
  }

  _stopQuotePollFallback() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  async unsubscribeAll() {
    this._stopQuotePollFallback();
    if (this.breeze && this.wsConnected) {
      for (const wsToken of this.wsSubscriptions.keys()) {
        try {
          await this.breeze.unsubscribeFeeds({ stockToken: wsToken });
        } catch {
          // ignore
        }
      }
    }
    this.wsSubscriptions.clear();
    this._tickCallback = null;
  }

  disconnect() {
    this._stopQuotePollFallback();
    this.wsSubscriptions.clear();
    this._tickCallback = null;
    if (this.breeze && this.wsConnected) {
      try {
        this.breeze.wsDisconnect();
      } catch {
        // ignore
      }
    }
    this.wsConnected = false;
    this.onStatusChange(this.getStatus());
  }
}

/**
 * Deterministic Mock Breeze Client for offline testing and MOCK simulator mode.
 * Reads option LTPs from MockMegaBullBroker (or overrides) and serves deterministic 1m candles.
 */
export class MockBreezeClient {
  /**
   * @param {{
   *   mockBroker: object,
   *   nowProvider?: () => number,
   *   onLog?: (entry: object) => void,
   * }} options
   */
  constructor(options) {
    this.mode = 'MOCK';
    this.mockBroker = options.mockBroker;
    this.nowProvider = options.nowProvider || (() => Date.now());
    this.onLog = options.onLog || (() => {});
    this.connected = true;
    this.wsConnected = false;
    this.lastError = null;
    this.lastCheckedAt = new Date(this.nowProvider()).toISOString();
    this.candlesByOption = new Map(); // key: "CE" | "PE" | token -> Array<candle>
    this.contractsByType = new Map();
    this._tickCallback = null;
    this._pollTimer = null;
    this.simulateDisconnect = false;
  }

  _log(method, endpoint, requestBody, ok, responseBody) {
    this.onLog({
      id: `mbrz-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date(this.nowProvider()).toISOString(),
      mode: 'BREEZE_MOCK',
      method,
      path: endpoint,
      requestBody: requestBody ?? null,
      status: ok ? 200 : 503,
      durationMs: 1,
      responseBody,
      ok,
    });
  }

  getStatus() {
    return {
      mode: 'MOCK',
      configured: true,
      connected: !this.simulateDisconnect && this.connected,
      wsConnected: !this.simulateDisconnect && this.wsConnected,
      hasAppKey: true,
      hasSecretKey: true,
      hasSessionToken: true,
      userId: 'MOCK_BREEZE',
      lastCheckedAt: this.lastCheckedAt,
      lastError: this.simulateDisconnect ? 'Mock Breeze disconnected' : this.lastError,
    };
  }

  setDisconnected(flag) {
    this.simulateDisconnect = Boolean(flag);
    this.connected = !this.simulateDisconnect;
    if (this.simulateDisconnect) this.wsConnected = false;
  }

  setMockCandles(optionType, candles) {
    this.candlesByOption.set(String(optionType).toUpperCase(), candles);
  }

  clearMockCandles() {
    this.candlesByOption.clear();
  }

  async connect() {
    if (this.simulateDisconnect) {
      throw new Error('Mock Breeze connection failed');
    }
    this.connected = true;
    this.lastCheckedAt = new Date(this.nowProvider()).toISOString();
    return this.getStatus();
  }

  async checkConnectivity() {
    if (this.simulateDisconnect) {
      this._log('GET', 'breeze:checkConnectivity', null, false, { error: 'Disconnected' });
      throw new Error('Breeze API disconnected');
    }
    const spot = await this.getNiftySpotLtp();
    this.lastCheckedAt = new Date(this.nowProvider()).toISOString();
    return { ok: true, spot };
  }

  async getNiftySpotLtp() {
    if (this.simulateDisconnect) throw new Error('Breeze API disconnected');
    const spotInfo = this.mockBroker.prices.get('256265');
    const ltp = spotInfo ? spotInfo.ltp : 24500;
    this._log('GET', 'breeze:quotes(NIFTY)', { stockCode: 'NIFTY' }, true, { ltp });
    return {
      symbol: 'NIFTY',
      ltp,
      timestampMs: this.nowProvider(),
    };
  }

  async getOptionQuote(contract) {
    if (this.simulateDisconnect) throw new Error('Breeze API disconnected');
    const token = contract.megabullToken;
    const info = token ? this.mockBroker.prices.get(String(token)) : null;
    if (!info) {
      throw new Error(`Mock option quote missing for ${contract.key}`);
    }
    return {
      optionType: contract.optionType,
      ltp: info.ltp,
      timestampMs: this.nowProvider(),
      source: 'MOCK_QUOTE',
    };
  }

  async getHistoricalOneMinCandles(contract, fromUtcIso) {
    if (this.simulateDisconnect) {
      this._log('GET', 'breeze:historicalDatav2', { contract: contract.key }, false, { error: 'Disconnected' });
      throw new Error('Breeze API disconnected');
    }
    const optType = String(contract.optionType || '').toUpperCase();
    if (this.candlesByOption.has(optType)) {
      const candles = this.candlesByOption.get(optType);
      this._log('GET', `breeze:historicalDatav2(${contract.key})`, { fromUtcIso }, true, { count: candles.length });
      return candles;
    }

    // Generate clean realistic 9:15, 9:16, 9:17 IST candles anchored to mockBroker price
    const istDate = getIstParts(new Date(fromUtcIso).getTime()).dateStr;
    const base = contract.megabullToken && this.mockBroker.prices.get(String(contract.megabullToken))
      ? this.mockBroker.prices.get(String(contract.megabullToken)).ltp
      : 100;
    const generated = [
      {
        datetime: `${istDate} 09:15:00`,
        open: Number((base - 2).toFixed(2)),
        high: Number((base + 3).toFixed(2)),
        low: Number((base - 3.5).toFixed(2)),
        close: Number((base + 1).toFixed(2)),
        volume: 1200,
      },
      {
        datetime: `${istDate} 09:16:00`,
        open: Number((base + 1).toFixed(2)),
        high: Number((base + 5).toFixed(2)),
        low: Number((base - 1).toFixed(2)),
        close: Number((base + 2.5).toFixed(2)),
        volume: 1450,
      },
      {
        datetime: `${istDate} 09:17:00`,
        open: Number((base + 2.5).toFixed(2)),
        high: Number((base + 4).toFixed(2)),
        low: Number((base + 0.5).toFixed(2)),
        close: Number((base + 2).toFixed(2)),
        volume: 1320,
      },
    ];
    this._log('GET', `breeze:historicalDatav2(${contract.key})`, { fromUtcIso }, true, { count: generated.length });
    return generated;
  }

  async subscribeOptionTicks(contracts, onTick, { pollFallbackMs = 1000 } = {}) {
    if (this.simulateDisconnect) throw new Error('Breeze WebSocket disconnected');
    this.wsConnected = true;
    this._tickCallback = onTick;
    this.contractsByType.clear();
    for (const c of contracts) {
      this.contractsByType.set(c.optionType, c);
    }
    this._stopPoll();
    if (pollFallbackMs > 0) {
      this._pollTimer = setInterval(() => {
        if (this.simulateDisconnect || !this._tickCallback) return;
        for (const c of this.contractsByType.values()) {
          const info = c.megabullToken ? this.mockBroker.prices.get(String(c.megabullToken)) : null;
          if (info) {
            this._tickCallback({
              optionType: c.optionType,
              symbol: c.key,
              ltp: info.ltp,
              timestampMs: this.nowProvider(),
              source: 'MOCK_WS',
            });
          }
        }
      }, pollFallbackMs);
    }
  }

  /**
   * Injects a synthetic live tick directly (used in deterministic tests & simulator).
   */
  emitTick(optionType, ltp, timestampMs = null) {
    if (this.simulateDisconnect || !this._tickCallback) return;
    const optType = String(optionType).toUpperCase();
    const c = this.contractsByType.get(optType);
    if (!c) return;
    if (c.megabullToken && this.mockBroker?.prices.has(String(c.megabullToken))) {
      this.mockBroker.setMockLtp(c.megabullToken, ltp);
    }
    this._tickCallback({
      optionType: optType,
      symbol: c.key || optType,
      ltp: Number(ltp),
      timestampMs: timestampMs ?? this.nowProvider(),
      source: 'MOCK_WS',
    });
  }

  _stopPoll() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  async unsubscribeAll() {
    this._stopPoll();
    this.contractsByType.clear();
    this._tickCallback = null;
  }

  disconnect() {
    this._stopPoll();
    this.contractsByType.clear();
    this._tickCallback = null;
    this.wsConnected = false;
  }
}
