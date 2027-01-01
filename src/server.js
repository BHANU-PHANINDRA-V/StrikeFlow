import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MegaBullClient, MegaBullApiError } from './megabullClient.js';
import { MockMegaBullBroker } from './mockBroker.js';
import { parseInstrumentsCsv } from './instrumentParser.js';
import { BracketEngine } from './bracketEngine.js';
import { BreezeClient, MockBreezeClient } from './breezeClient.js';
import { MarketDataService } from './marketData.js';
import { StrategyStore } from './strategyStore.js';
import { TradeManager } from './tradeManager.js';
import { StrategyEngine } from './strategyEngine.js';
import { MarketScheduler } from './marketScheduler.js';
import { getIstParts } from './istClock.js';
import { installIciciSecurityGuard, getSecurityGuardStatus, onSecurityViolation } from './iciciSecurityGuard.js';

installIciciSecurityGuard();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 2 * 1024 * 1024) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(Object.assign(new Error('Invalid JSON payload'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export function createStrikeFlowServer(options = {}) {
  const nowProvider = options.nowProvider || (() => Date.now());
  const envMegaKey = (process.env.MEGABULL_API_KEY || '').trim();
  const hasEnvBreeze = Boolean(
    (process.env.BREEZE_APP_KEY || '').trim() &&
    (process.env.BREEZE_SECRET_KEY || '').trim() &&
    (process.env.BREEZE_SESSION_TOKEN || '').trim()
  );
  const resolvedMode = options.initialMode || (envMegaKey ? 'LIVE' : 'MOCK');
  const resolvedBreezeMode = options.initialBreezeMode || (hasEnvBreeze ? 'LIVE' : (resolvedMode === 'LIVE' ? 'LIVE' : 'MOCK'));

  const state = {
    mode: resolvedMode, // 'MOCK' | 'LIVE'
    breezeMode: resolvedBreezeMode,
    apiKey: options.initialApiKey || envMegaKey,
    logs: [],
    sseClients: new Set(),
    instrumentsCache: {
      syncedAt: null,
      sourceMode: null,
      downloadUrl: null,
      totalCount: 0,
      instruments: [],
      niftyOptions: [],
      expiries: [],
    },
  };

  function pushLog(entry) {
    state.logs.unshift(entry);
    if (state.logs.length > 200) state.logs.length = 200;
    broadcast('log', entry);
  }

  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of state.sseClients) {
      try {
        client.write(payload);
      } catch {
        state.sseClients.delete(client);
      }
    }
  }

  const liveClient = new MegaBullClient({ onLog: pushLog });
  const mockBroker = new MockMegaBullBroker({ onLog: pushLog });

  // Pre-seed instruments cache from MockBroker only in MOCK mode
  if (state.mode === 'MOCK') {
    const parsed = parseInstrumentsCsv(mockBroker.csvText);
    const expiries = Array.from(new Set(parsed.niftyOptions.map((o) => o.expiry))).sort();
    state.instrumentsCache = {
      syncedAt: new Date().toISOString(),
      sourceMode: 'MOCK',
      downloadUrl: 'mock://Instrument-prod.csv',
      totalCount: parsed.totalCount,
      instruments: parsed.instruments,
      niftyOptions: parsed.niftyOptions,
      expiries,
    };
  } else if (state.apiKey && options.enableScheduler !== false) {
    syncInstruments().catch(() => {});
  }

  function getAdapter(overrideApiKey = null) {
    const key = overrideApiKey || state.apiKey;
    if (state.mode === 'LIVE') {
      return {
        mode: 'LIVE',
        getUser: () => liveClient.getUser(key),
        getMarketWatch: () => liveClient.getMarketWatch(key),
        downloadInstrumentsCsv: () => liveClient.downloadInstrumentsCsv(key),
        getLtp: (token) => liveClient.getLtp(key, token),
        placeOrder: (p) => liveClient.placeOrder(key, p),
        modifyOrder: (id, p) => liveClient.modifyOrder(key, id, p),
        getOrders: (roomId) => liveClient.getOrders(key, roomId),
        bulkCancelOrders: (ids, roomId) => liveClient.bulkCancelOrders(key, ids, roomId),
        getPositions: (roomId) => liveClient.getPositions(key, roomId),
        getHoldings: (roomId) => liveClient.getHoldings(key, roomId),
        rawRequest: (method, apiPath, body) => liveClient.request(key, method, apiPath, body),
      };
    }

    return {
      mode: 'MOCK',
      tickIfMock: () => mockBroker.tickPrices(),
      getUser: async () => mockBroker.getUser(),
      getMarketWatch: async () => [],
      downloadInstrumentsCsv: async () => mockBroker.downloadInstrumentsCsv(),
      getLtp: async (token) => mockBroker.getLtp(token),
      placeOrder: async (p) => mockBroker.placeOrder(p),
      modifyOrder: async (id, p) => mockBroker.modifyOrder(id, p),
      getOrders: async () => mockBroker.getOrders(),
      bulkCancelOrders: async (ids) => mockBroker.bulkCancelOrders(ids),
      getPositions: async () => mockBroker.getPositions(),
      getHoldings: async () => [],
      rawRequest: async (method, apiPath) => {
        throw Object.assign(new Error(`Raw pass-through only available in LIVE mode (requested ${method} ${apiPath})`), { status: 400 });
      },
    };
  }

  let tradeManager = null;
  const bracketEngine = new BracketEngine({
    adapterProvider: () => getAdapter(),
    onUpdate: (bracket) => {
      broadcast('bracket', bracket);
      if (tradeManager) tradeManager.handleBracketUpdate(bracket);
    },
  });

  const strategyStore = new StrategyStore({
    filePath: options.strategyStorePath,
  });

  const liveBreeze = new BreezeClient({
    sdkFactory: options.breezeSdkFactory,
    onLog: pushLog,
    onStatusChange: () => broadcast('strategy', getStrategyPayload()),
  });
  const mockBreeze = new MockBreezeClient({
    mockBroker,
    nowProvider,
    onLog: pushLog,
  });

  function getBreezeClient() {
    return state.breezeMode === 'LIVE' ? liveBreeze : mockBreeze;
  }

  const marketData = new MarketDataService({
    breezeProvider: () => getBreezeClient(),
    nowProvider,
    maxLtpAgeMs: strategyStore.getConfig().maxLtpAgeMs,
  });

  let strategyEngine = null;
  tradeManager = new TradeManager({
    bracketEngine,
    adapterProvider: () => getAdapter(),
    store: strategyStore,
    nowProvider,
    onLog: (cat, msg, data) => strategyEngine?.log(cat, msg, data),
    onTradeEvent: (ev) => strategyEngine?.handleTradeEvent(ev),
  });

  strategyEngine = new StrategyEngine({
    store: strategyStore,
    breezeProvider: () => getBreezeClient(),
    megabullAdapterProvider: () => getAdapter(),
    marketData,
    tradeManager,
    instrumentsProvider: () => state.instrumentsCache.niftyOptions,
    syncInstrumentsFn: () => syncInstruments(),
    nowProvider,
    onStateChange: () => broadcast('strategy', getStrategyPayload()),
    onLog: (entry) => broadcast('strategy_log', entry),
  });

  const marketScheduler = new MarketScheduler({
    strategyEngine,
    store: strategyStore,
    nowProvider,
    tickIntervalMs: options.schedulerTickMs || 1000,
  });

  function getStrategyPayload() {
    return {
      ...strategyEngine.getSnapshot(),
      breezeMode: state.breezeMode,
      megabullMode: state.mode,
      nextScheduledEvent: marketScheduler.getNextScheduledEvent(),
      securityGuard: getSecurityGuardStatus(),
    };
  }

  const unsubSecurity = onSecurityViolation((ev) => {
    strategyEngine.log('ERROR', `SECURITY GUARD BLOCKED ICICI DIRECT CALL: ${ev.reason}`, ev);
    broadcast('strategy', getStrategyPayload());
  });

  if (options.enableScheduler !== false) {
    marketScheduler.start();
    const todayIst = getIstParts(nowProvider()).dateStr;
    const cfg = strategyStore.getConfig();
    const persisted = strategyStore.getDaily();
    if (cfg.automationEnabled && persisted.tradingDate === todayIst) {
      strategyEngine.resumeAfterRestart().catch((err) => {
        strategyEngine.log('ERROR', `Restart recovery error: ${err.message}`);
      });
    } else if (cfg.automationEnabled) {
      marketScheduler.tick().catch((err) => {
        strategyEngine.log('ERROR', `Startup scheduler error: ${err.message}`);
      });
    }
  }

  async function syncInstruments(overrideApiKey = null) {
    const adapter = getAdapter(overrideApiKey);
    const { downloadUrl, csvText } = await adapter.downloadInstrumentsCsv();
    const parsed = parseInstrumentsCsv(csvText);
    const expiries = Array.from(new Set(parsed.niftyOptions.map((o) => o.expiry))).sort();

    state.instrumentsCache = {
      syncedAt: new Date().toISOString(),
      sourceMode: adapter.mode,
      downloadUrl,
      totalCount: parsed.totalCount,
      instruments: parsed.instruments,
      niftyOptions: parsed.niftyOptions,
      expiries,
    };

    return {
      syncedAt: state.instrumentsCache.syncedAt,
      sourceMode: state.instrumentsCache.sourceMode,
      downloadUrl: state.instrumentsCache.downloadUrl,
      totalCount: state.instrumentsCache.totalCount,
      niftyOptionsCount: parsed.niftyOptions.length,
      expiries,
    };
  }

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = parsedUrl.pathname;
    const method = req.method || 'GET';

    try {
      // Health check
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, mode: state.mode });
      }

      // SSE Stream
      if (method === 'GET' && pathname === '/api/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ mode: state.mode })}\n\n`);
        state.sseClients.add(res);
        req.on('close', () => state.sseClients.delete(res));
        return;
      }

      // Config & Mode
      if (method === 'GET' && pathname === '/api/config') {
        return sendJson(res, 200, {
          mode: state.mode,
          hasApiKey: Boolean(state.apiKey),
          maskedApiKey: state.apiKey ? `${state.apiKey.slice(0, 4)}...${state.apiKey.slice(-4)}` : null,
          instrumentsMeta: {
            syncedAt: state.instrumentsCache.syncedAt,
            sourceMode: state.instrumentsCache.sourceMode,
            totalCount: state.instrumentsCache.totalCount,
            niftyOptionsCount: state.instrumentsCache.niftyOptions.length,
            expiries: state.instrumentsCache.expiries,
          },
        });
      }

      if (method === 'POST' && pathname === '/api/config') {
        const body = await readJsonBody(req);
        if (body.mode && (body.mode === 'MOCK' || body.mode === 'LIVE')) {
          const prevMode = state.mode;
          state.mode = body.mode;
          if (state.mode === 'LIVE' && prevMode !== 'LIVE' && state.instrumentsCache.sourceMode === 'MOCK') {
            state.instrumentsCache = {
              syncedAt: null,
              sourceMode: 'LIVE',
              downloadUrl: null,
              totalCount: 0,
              instruments: [],
              niftyOptions: [],
              expiries: [],
            };
          }
        }
        if (typeof body.apiKey === 'string') {
          state.apiKey = body.apiKey.trim();
        }

        let user = null;
        let syncResult = null;
        if (body.verify) {
          const adapter = getAdapter();
          user = await adapter.getUser();
          if (body.syncInstruments !== false) {
            syncResult = await syncInstruments();
          }
        } else if (state.mode === 'MOCK' && state.instrumentsCache.sourceMode !== 'MOCK') {
          syncResult = await syncInstruments();
        }

        return sendJson(res, 200, {
          mode: state.mode,
          hasApiKey: Boolean(state.apiKey),
          maskedApiKey: state.apiKey ? `${state.apiKey.slice(0, 4)}...${state.apiKey.slice(-4)}` : null,
          user,
          syncResult,
        });
      }

      // Account / User
      if (method === 'GET' && pathname === '/api/user') {
        const user = await getAdapter().getUser();
        return sendJson(res, 200, user);
      }

      // Sync Instruments
      if (method === 'POST' && pathname === '/api/instruments/sync') {
        const summary = await syncInstruments();
        return sendJson(res, 200, summary);
      }

      // Search NIFTY Options (or all instruments)
      if (method === 'GET' && pathname === '/api/options/search') {
        const q = (parsedUrl.searchParams.get('q') || '').trim().toUpperCase();
        const expiry = (parsedUrl.searchParams.get('expiry') || '').trim();
        const optionType = (parsedUrl.searchParams.get('optionType') || '').trim().toUpperCase();
        const strikeMin = parsedUrl.searchParams.get('strikeMin') ? Number(parsedUrl.searchParams.get('strikeMin')) : null;
        const strikeMax = parsedUrl.searchParams.get('strikeMax') ? Number(parsedUrl.searchParams.get('strikeMax')) : null;
        const scope = parsedUrl.searchParams.get('scope') || 'nifty_options';
        const limit = Math.min(200, Math.max(1, Number(parsedUrl.searchParams.get('limit') || 60)));

        const source = scope === 'all' ? state.instrumentsCache.instruments : state.instrumentsCache.niftyOptions;

        const filtered = [];
        for (const item of source) {
          if (expiry && item.expiry !== expiry) continue;
          if (optionType && optionType !== 'ALL' && item.optionType !== optionType) continue;
          if (strikeMin !== null && !Number.isNaN(strikeMin) && (item.strike === null || item.strike < strikeMin)) continue;
          if (strikeMax !== null && !Number.isNaN(strikeMax) && (item.strike === null || item.strike > strikeMax)) continue;
          if (q) {
            const hay = `${item.tradingSymbol} ${item.instrumentName} ${item.instrumentToken} ${item.strike ?? ''}`.toUpperCase();
            const terms = q.split(/\s+/).filter(Boolean);
            if (!terms.every((t) => hay.includes(t))) continue;
          }
          filtered.push(item);
          if (filtered.length >= limit) break;
        }

        // Attach mock live prices when in MOCK mode
        const enriched = filtered.map((item) => {
          if (state.mode === 'MOCK') {
            const mockPrice = mockBroker.prices.get(item.instrumentToken);
            if (mockPrice) return { ...item, ltp: mockPrice.ltp };
          }
          return item;
        });

        return sendJson(res, 200, {
          mode: state.mode,
          syncedAt: state.instrumentsCache.syncedAt,
          totalAvailable: source.length,
          expiries: state.instrumentsCache.expiries,
          items: enriched,
        });
      }

      // Live LTP single & batch
      if (method === 'GET' && pathname.startsWith('/api/ltp/')) {
        const token = decodeURIComponent(pathname.slice('/api/ltp/'.length));
        const data = await getAdapter().getLtp(token);
        return sendJson(res, 200, data);
      }

      if (method === 'POST' && pathname === '/api/ltp/batch') {
        const body = await readJsonBody(req);
        const tokens = Array.isArray(body.tokens) ? body.tokens.slice(0, 25) : [];
        const adapter = getAdapter();
        const results = await Promise.allSettled(tokens.map((t) => adapter.getLtp(String(t))));
        const map = {};
        results.forEach((r, idx) => {
          if (r.status === 'fulfilled') map[String(tokens[idx])] = r.value;
        });
        return sendJson(res, 200, map);
      }

      // Mock price override for testing Entry/SL/Target triggers deterministically
      if (method === 'POST' && pathname === '/api/mock/ltp') {
        if (state.mode !== 'MOCK') {
          return sendJson(res, 400, { error: 'Mock LTP override only works in MOCK mode.' });
        }
        const body = await readJsonBody(req);
        const updated = mockBroker.setMockLtp(body.instrumentToken, body.ltp);
        await bracketEngine.pollOnce({ skipTick: true });
        return sendJson(res, 200, updated);
      }

      if (method === 'POST' && pathname === '/api/mock/tick') {
        if (state.mode !== 'MOCK') {
          return sendJson(res, 400, { error: 'Mock tick only works in MOCK mode.' });
        }
        mockBroker.tickPrices();
        await bracketEngine.pollOnce();
        return sendJson(res, 200, { ok: true });
      }

      // Orders & Positions
      if (method === 'GET' && pathname === '/api/orders') {
        const roomId = parsedUrl.searchParams.get('roomId');
        const data = await getAdapter().getOrders(roomId);
        return sendJson(res, 200, data);
      }

      if (method === 'POST' && pathname === '/api/orders/place') {
        const body = await readJsonBody(req);
        const data = await getAdapter().placeOrder(body);
        return sendJson(res, 200, data);
      }

      if (method === 'PUT' && pathname === '/api/orders/cancel') {
        const body = await readJsonBody(req);
        const ids = Array.isArray(body.orderIds) ? body.orderIds : [];
        const data = await getAdapter().bulkCancelOrders(ids, body.roomId || null);
        return sendJson(res, 200, data);
      }

      if (method === 'PUT' && pathname.startsWith('/api/orders/')) {
        const orderId = decodeURIComponent(pathname.slice('/api/orders/'.length));
        const body = await readJsonBody(req);
        const data = await getAdapter().modifyOrder(orderId, body);
        return sendJson(res, 200, data);
      }

      if (method === 'GET' && pathname === '/api/positions') {
        const roomId = parsedUrl.searchParams.get('roomId');
        const data = await getAdapter().getPositions(roomId);
        return sendJson(res, 200, data);
      }

      if (method === 'GET' && pathname === '/api/marketwatch') {
        const data = await getAdapter().getMarketWatch();
        return sendJson(res, 200, data);
      }

      // Bracket OCO Engine
      if (method === 'GET' && pathname === '/api/brackets') {
        return sendJson(res, 200, bracketEngine.list());
      }

      if (method === 'POST' && pathname === '/api/brackets/execute') {
        const body = await readJsonBody(req);
        const inst = state.instrumentsCache.instruments.find((i) => i.instrumentToken === String(body.instrumentToken))
          || state.instrumentsCache.niftyOptions.find((i) => i.instrumentToken === String(body.instrumentToken));
        const lotSize = inst?.lotSize || 65;
        const bracket = await bracketEngine.execute(body, lotSize);
        return sendJson(res, 200, bracket);
      }

      if (method === 'POST' && pathname.match(/^\/api\/brackets\/[^/]+\/cancel$/)) {
        const id = decodeURIComponent(pathname.split('/')[3]);
        const bracket = await bracketEngine.cancelBracket(id);
        return sendJson(res, 200, bracket);
      }

      if (method === 'POST' && pathname.match(/^\/api\/brackets\/[^/]+\/square-off$/)) {
        const id = decodeURIComponent(pathname.split('/')[3]);
        const bracket = await bracketEngine.squareOffBracket(id);
        return sendJson(res, 200, bracket);
      }

      // Raw MegaBull API Tester & Inspector Logs
      if (method === 'POST' && pathname === '/api/raw') {
        const body = await readJsonBody(req);
        const targetMethod = (body.method || 'GET').toUpperCase();
        const targetPath = body.path || '/api/user/my';
        if (!targetPath.startsWith('/api/')) {
          return sendJson(res, 400, { error: 'Path must start with /api/' });
        }
        const data = await getAdapter().rawRequest(targetMethod, targetPath, body.body);
        return sendJson(res, 200, data);
      }

      if (method === 'GET' && pathname === '/api/logs') {
        return sendJson(res, 200, state.logs);
      }

      if (method === 'DELETE' && pathname === '/api/logs') {
        state.logs = [];
        return sendJson(res, 200, { ok: true });
      }

      // --- Automated Strategy API ---
      if (method === 'GET' && pathname === '/api/security/status') {
        return sendJson(res, 200, getSecurityGuardStatus());
      }

      if (method === 'GET' && pathname === '/api/strategy/status') {
        return sendJson(res, 200, getStrategyPayload());
      }

      if (method === 'POST' && pathname === '/api/strategy/config') {
        const body = await readJsonBody(req);
        if (body.paperMode === false) {
          return sendJson(res, 400, { error: 'Real-money orders are disabled. StrikeFlow strategy runs strictly in paper-trading mode.' });
        }
        const patch = {};
        if (typeof body.automationEnabled === 'boolean') patch.automationEnabled = body.automationEnabled;
        if (body.lots !== undefined) patch.lots = Math.max(1, Math.floor(Number(body.lots) || 1));
        if (body.targetPoints !== undefined) {
          if (body.targetPoints === null || body.targetPoints === '') {
            patch.targetPoints = null;
          } else {
            const tp = Number(body.targetPoints);
            if (!Number.isFinite(tp) || tp <= 0) {
              return sendJson(res, 400, { error: 'targetPoints must be greater than 0, or null to disable Target.' });
            }
            patch.targetPoints = tp;
          }
        }
        if (body.stopLossPoints !== undefined) {
          const slp = Number(body.stopLossPoints);
          if (!Number.isFinite(slp) || slp <= 0) {
            return sendJson(res, 400, { error: 'stopLossPoints must be greater than 0.' });
          }
          patch.stopLossPoints = slp;
        }
        if (body.triggerBuffer !== undefined && Number(body.triggerBuffer) >= 0) patch.triggerBuffer = Number(body.triggerBuffer);
        if (typeof body.entryCutoffIst === 'string' && /^\d{2}:\d{2}(:\d{2})?$/.test(body.entryCutoffIst)) {
          patch.entryCutoffIst = body.entryCutoffIst.length === 5 ? `${body.entryCutoffIst}:00` : body.entryCutoffIst;
        }
        if (Array.isArray(body.holidays)) patch.holidays = body.holidays;
        if (body.trailingStopLoss && typeof body.trailingStopLoss === 'object') {
          const t = body.trailingStopLoss;
          const tPatch = {};
          if (t.enabled !== undefined) tPatch.enabled = Boolean(t.enabled);
          if (t.activationPoints !== undefined && t.activationPoints !== null && t.activationPoints !== '') {
            const ap = Number(t.activationPoints);
            if (!Number.isFinite(ap) || ap < 0) {
              return sendJson(res, 400, { error: 'trailingStopLoss.activationPoints must be 0 or greater.' });
            }
            tPatch.activationPoints = ap;
          }
          if (t.stepPoints !== undefined && t.stepPoints !== null && t.stepPoints !== '') {
            const sp = Number(t.stepPoints);
            if (!Number.isFinite(sp) || sp <= 0) {
              return sendJson(res, 400, { error: 'trailingStopLoss.stepPoints (X) must be greater than 0.' });
            }
            tPatch.stepPoints = sp;
          }
          if (t.trailByPoints !== undefined && t.trailByPoints !== null && t.trailByPoints !== '') {
            const tb = Number(t.trailByPoints);
            if (!Number.isFinite(tb) || tb <= 0) {
              return sendJson(res, 400, { error: 'trailingStopLoss.trailByPoints (Y) must be greater than 0.' });
            }
            tPatch.trailByPoints = tb;
          }
          patch.trailingStopLoss = tPatch;
        }

        const updated = strategyStore.updateConfig(patch);
        const tgtStr = updated.targetPoints != null ? `+${updated.targetPoints}` : 'None';
        const tsl = updated.trailingStopLoss;
        const tslStr = tsl?.enabled
          ? `ON(+${tsl.trailByPoints}/+${tsl.stepPoints} from +${tsl.activationPoints})`
          : 'OFF';
        strategyEngine.log('STRATEGY', `Automation config updated (enabled=${updated.automationEnabled}, lots=${updated.lots}, target=${tgtStr}, SL=-${updated.stopLossPoints}, TSL=${tslStr}).`);
        if (updated.automationEnabled) {
          await marketScheduler.tick();
        }
        const payload = getStrategyPayload();
        broadcast('strategy', payload);
        return sendJson(res, 200, payload);
      }

      if (method === 'POST' && pathname === '/api/strategy/breeze/connect') {
        const body = await readJsonBody(req);
        if (body.breezeMode === 'MOCK') {
          state.breezeMode = 'MOCK';
          await mockBreeze.connect();
        } else {
          state.breezeMode = 'LIVE';
          await liveBreeze.connect({
            appKey: body.appKey,
            secretKey: body.secretKey,
            sessionToken: body.sessionToken,
          });
        }
        strategyEngine.log('API_RES', `Breeze data provider set to ${state.breezeMode} (${getBreezeClient().getStatus().connected ? 'CONNECTED' : 'DISCONNECTED'}).`);
        const payload = getStrategyPayload();
        broadcast('strategy', payload);
        return sendJson(res, 200, payload);
      }

      if (method === 'POST' && pathname === '/api/strategy/breeze/mode') {
        const body = await readJsonBody(req);
        if (body.breezeMode === 'MOCK' || body.breezeMode === 'LIVE') {
          state.breezeMode = body.breezeMode;
        }
        const payload = getStrategyPayload();
        broadcast('strategy', payload);
        return sendJson(res, 200, payload);
      }

      if (method === 'POST' && pathname === '/api/strategy/emergency-stop') {
        const body = await readJsonBody(req);
        await strategyEngine.emergencyStop(body.reason || 'Manual emergency stop triggered');
        const payload = getStrategyPayload();
        broadcast('strategy', payload);
        return sendJson(res, 200, payload);
      }

      if (method === 'GET' && pathname === '/api/strategy/logs') {
        return sendJson(res, 200, strategyStore.getLogs());
      }

      if (method === 'DELETE' && pathname === '/api/strategy/logs') {
        strategyStore.clearLogs();
        return sendJson(res, 200, { ok: true });
      }

      if (method === 'POST' && pathname === '/api/strategy/tick') {
        const snap = await marketScheduler.tick();
        return sendJson(res, 200, { ...snap, breezeMode: state.breezeMode, megabullMode: state.mode, nextScheduledEvent: marketScheduler.getNextScheduledEvent() });
      }

      // Static frontend files
      const safeRelPath = pathname === '/' ? '/index.html' : pathname;
      const resolvedPath = path.resolve(PUBLIC_DIR, `.${safeRelPath}`);
      if (!resolvedPath.startsWith(PUBLIC_DIR)) {
        return sendJson(res, 403, { error: 'Forbidden' });
      }
      if (fs.existsSync(resolvedPath) && fs.statSync(resolvedPath).isFile()) {
        const ext = path.extname(resolvedPath);
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        fs.createReadStream(resolvedPath).pipe(res);
        return;
      }

      return sendJson(res, 404, { error: `Not found: ${method} ${pathname}` });
    } catch (err) {
      const status = err instanceof MegaBullApiError ? (err.status || 502) : (err.status || 500);
      return sendJson(res, status, {
        error: err.message || 'Internal server error',
        details: err.body || err.validationErrors || null,
      });
    }
  });

  server.on('close', () => {
    unsubSecurity();
    bracketEngine.stopLoop();
    marketScheduler.stop();
    liveBreeze.disconnect();
    mockBreeze.disconnect();
  });

  return {
    server,
    state,
    bracketEngine,
    mockBroker,
    strategyStore,
    strategyEngine,
    marketScheduler,
    tradeManager,
    marketData,
    liveBreeze,
    mockBreeze,
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const PORT = Number(process.env.PORT || 3456);
  const HOST = process.env.HOST || '0.0.0.0';
  const { server } = createStrikeFlowServer();
  server.listen(PORT, HOST, () => {
    const browserHost = HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST;
    console.log(`StrikeFlow MegaBull Terminal running at http://${browserHost}:${PORT} (listening on ${HOST}:${PORT})`);
  });
}
