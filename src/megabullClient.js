/**
 * Official MegaBull Paper Trading REST API Client
 * Base URL: https://api.megabull.in
 * Auth Header: api-key: <key>
 */

export const MEGABULL_BASE_URL = 'https://api.megabull.in';

export class MegaBullApiError extends Error {
  constructor(message, status, body, endpoint) {
    super(message);
    this.name = 'MegaBullApiError';
    this.status = status;
    this.body = body;
    this.endpoint = endpoint;
  }
}

export class MegaBullClient {
  /**
   * @param {{ baseUrl?: string, onLog?: (entry: object) => void }} options
   */
  constructor(options = {}) {
    const rawBase = (options.baseUrl || MEGABULL_BASE_URL).replace(/\/+$/, '');
    let parsed;
    try {
      parsed = new URL(rawBase);
    } catch {
      throw new Error(`Invalid MegaBull baseUrl: ${rawBase}`);
    }
    const host = parsed.hostname.toLowerCase();
    const isAllowed =
      host === 'api.megabull.in' ||
      host === '127.0.0.1' ||
      host === 'localhost';
    if (!isAllowed || host.includes('icicidirect')) {
      throw new Error(`Security block: MegaBullClient refuses non-paper host "${host}".`);
    }
    this.baseUrl = rawBase;
    this.onLog = options.onLog || (() => {});
  }

  /**
   * Executes a request against MegaBull API and emits structured logs for the API inspector.
   * @param {string} apiKey
   * @param {string} method
   * @param {string} path
   * @param {unknown} [body]
   */
  async request(apiKey, method, path, body = undefined) {
    if (!apiKey || !apiKey.trim()) {
      throw new MegaBullApiError('Missing MegaBull API key. Generate one in Profile at trade.megabull.in.', 401, null, path);
    }

    const url = `${this.baseUrl}${path}`;
    const headers = {
      'api-key': apiKey.trim(),
      'Accept': 'application/json',
    };

    const fetchOpts = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      fetchOpts.body = JSON.stringify(body);
    }

    const startedAt = Date.now();
    let res;
    let rawText = '';
    let parsed = null;

    try {
      res = await fetch(url, fetchOpts);
      rawText = await res.text();
      try {
        parsed = rawText ? JSON.parse(rawText) : null;
      } catch {
        parsed = rawText;
      }
    } catch (networkErr) {
      const durationMs = Date.now() - startedAt;
      this.onLog({
        id: `${startedAt}-${Math.random().toString(36).slice(2, 7)}`,
        timestamp: new Date().toISOString(),
        mode: 'LIVE',
        method,
        path,
        requestBody: body ?? null,
        status: 0,
        durationMs,
        responseBody: { error: networkErr.message },
        ok: false,
      });
      throw new MegaBullApiError(`Network error calling ${path}: ${networkErr.message}`, 0, null, path);
    }

    const durationMs = Date.now() - startedAt;
    this.onLog({
      id: `${startedAt}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      mode: 'LIVE',
      method,
      path,
      requestBody: body ?? null,
      status: res.status,
      durationMs,
      responseBody: parsed,
      ok: res.ok,
    });

    if (!res.ok) {
      const msg =
        (parsed && Array.isArray(parsed.message) && parsed.message.join('; ')) ||
        (parsed && parsed.error) ||
        (typeof parsed === 'string' && parsed) ||
        `HTTP ${res.status}`;
      throw new MegaBullApiError(msg, res.status, parsed, path);
    }

    return parsed;
  }

  getUser(apiKey) {
    return this.request(apiKey, 'GET', '/api/user/my');
  }

  getMarketWatch(apiKey) {
    return this.request(apiKey, 'GET', '/api/marketwatch/my');
  }

  getInstrumentsDownloadUrl(apiKey) {
    return this.request(apiKey, 'GET', '/api/marketwatch/instruments');
  }

  async downloadInstrumentsCsv(apiKey) {
    const info = await this.getInstrumentsDownloadUrl(apiKey);
    if (!info || !info.downloadUrl) {
      throw new MegaBullApiError('MegaBull did not return a downloadUrl for instruments CSV.', 502, info, '/api/marketwatch/instruments');
    }

    const startedAt = Date.now();
    const res = await fetch(info.downloadUrl);
    const csvText = await res.text();
    const durationMs = Date.now() - startedAt;

    this.onLog({
      id: `${startedAt}-s3`,
      timestamp: new Date().toISOString(),
      mode: 'LIVE',
      method: 'GET',
      path: info.downloadUrl,
      requestBody: null,
      status: res.status,
      durationMs,
      responseBody: res.ok ? { csvBytes: csvText.length, preview: csvText.slice(0, 300) } : csvText.slice(0, 500),
      ok: res.ok,
    });

    if (!res.ok) {
      throw new MegaBullApiError(`Failed to download instruments CSV from S3 (HTTP ${res.status})`, res.status, csvText, info.downloadUrl);
    }
    return { downloadUrl: info.downloadUrl, csvText };
  }

  getLtp(apiKey, instrumentToken) {
    return this.request(apiKey, 'GET', `/api/marketwatch/ltp/${encodeURIComponent(instrumentToken)}`);
  }

  /**
   * Builds a clean OrderRequest matching MegaBull's OpenAPI schema.
   */
  static buildOrderPayload({ instrumentToken, qty, type, duration, orderType, price, triggerPrice }) {
    const payload = {
      instrumentToken: String(instrumentToken),
      qty: Number(qty),
      type,
      duration,
      orderType,
    };
    if (orderType === 'LIMIT') {
      payload.price = Number(price);
    } else if (orderType === 'MKT') {
      payload.price = 0;
    } else if (orderType === 'SL') {
      payload.price = price !== undefined && price !== null ? Number(price) : 0;
      payload.triggerPrice = Number(triggerPrice);
    }
    return payload;
  }

  placeOrder(apiKey, orderParams) {
    const payload = MegaBullClient.buildOrderPayload(orderParams);
    return this.request(apiKey, 'POST', '/api/order/buysell', payload);
  }

  modifyOrder(apiKey, orderId, orderParams) {
    const payload = MegaBullClient.buildOrderPayload(orderParams);
    return this.request(apiKey, 'PUT', `/api/order/buysell/${encodeURIComponent(orderId)}`, payload);
  }

  getOrders(apiKey, roomId = null) {
    const qs = roomId ? `?roomId=${encodeURIComponent(roomId)}` : '';
    return this.request(apiKey, 'GET', `/api/order/my${qs}`);
  }

  bulkCancelOrders(apiKey, orderIds, roomId = null) {
    const qs = roomId ? `?roomId=${encodeURIComponent(roomId)}` : '';
    return this.request(apiKey, 'PUT', `/api/order/bulk/cancel${qs}`, orderIds.map(Number));
  }

  getPositions(apiKey, roomId = null) {
    const qs = roomId ? `?roomId=${encodeURIComponent(roomId)}` : '';
    return this.request(apiKey, 'GET', `/api/position/my${qs}`);
  }

  getHoldings(apiKey, roomId = null) {
    const qs = roomId ? `?roomId=${encodeURIComponent(roomId)}` : '';
    return this.request(apiKey, 'GET', `/api/holding/my${qs}`);
  }
}
