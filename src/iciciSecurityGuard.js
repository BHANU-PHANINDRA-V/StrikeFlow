import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const http = require('node:http');
const https = require('node:https');
const moduleApi = require('node:module');

export class IciciSecurityViolationError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'IciciSecurityViolationError';
    this.status = 403;
    this.details = details;
  }
}

/**
 * Strict positive allowlist of ICICI Direct read-only market-data endpoints.
 * Any method other than GET, or any path/host not in this allowlist (including
 * /order, /squareoff, /funds, /margin, /preview_order, livefeeds.icicidirect.com)
 * is unconditionally blocked before leaving the Node.js process.
 */
const ALLOWED_ICICI_RULES = Object.freeze([
  { host: 'api.icicidirect.com', exactPaths: ['/breezeapi/api/v1/customerdetails', '/breezeapi/api/v1/quotes'] },
  { host: 'breezeapi.icicidirect.com', exactPaths: ['/api/v2/historicalcharts'] },
  { host: 'directlink.icicidirect.com', exactPaths: ['/MotherAppMaster/SecurityMaster.zip'] },
  { host: 'traderweb.icicidirect.com', pathPrefixes: ['/Content/File/txtFile/ScripFile/'] },
  { host: 'livestream.icicidirect.com', pathPrefixes: ['/socket.io/'] },
]);

export const BLOCKED_BREEZE_SDK_METHODS = Object.freeze([
  'placeOrder',
  'modifyOrder',
  'cancelOrder',
  'squareOff',
  'setFunds',
  'addMargin',
  'previewOrder',
  'limitCalculator',
  'marginCalculator',
  'wsConnectOrder',
  'watchStrategy',
  'unwatchStrategy',
  'notify',
  'getAggressiveLimitPrice',
  'getOrderDetail',
  'getOrderList',
  'getTradeList',
  'getTradeDetail',
  'getPortfolioHoldings',
  'getPortfolioPositions',
  'getDematHoldings',
  'getFunds',
  'getMargin',
]);

export const ALLOWED_BREEZE_SDK_METHODS = new Set([
  'generateSession',
  'getCustomerDetails',
  'getQuotes',
  'getHistoricalDatav2',
  'wsConnect',
  'wsDisconnect',
  'subscribeFeeds',
  'unsubscribeFeeds',
  'getStockTokenValue',
]);

const ALLOWED_BREEZE_READ_PROPS = new Set([
  'userId',
  'stockScriptDictList',
  'tokenScriptDictList',
  'onTicks',
  'apiSession',
  'appKey',
]);

const guardState = {
  installed: false,
  blockedCount: 0,
  recentBlocked: [],
  listeners: new Set(),
};

function recordViolation(details, error) {
  guardState.blockedCount += 1;
  const event = {
    timestamp: new Date().toISOString(),
    reason: error.message,
    ...details,
  };
  guardState.recentBlocked.unshift(event);
  if (guardState.recentBlocked.length > 50) {
    guardState.recentBlocked.length = 50;
  }
  for (const listener of guardState.listeners) {
    try {
      listener(event);
    } catch {
      // ignore listener errors
    }
  }
}

export function onSecurityViolation(listener) {
  guardState.listeners.add(listener);
  return () => guardState.listeners.delete(listener);
}

export function getSecurityGuardStatus() {
  return {
    installed: guardState.installed,
    policy: 'ICICI_DIRECT_READ_ONLY_ALLOWLIST',
    breezeOrdersBlocked: true,
    paperOnlyEnforced: true,
    blockedCount: guardState.blockedCount,
    recentBlocked: [...guardState.recentBlocked],
    allowedHosts: ALLOWED_ICICI_RULES.map((r) => r.host),
  };
}

function normalizeHostname(rawHost) {
  if (!rawHost) return '';
  return String(rawHost).trim().toLowerCase().replace(/:\d+$/, '').replace(/\.+$/, '');
}

function isIciciDirectHost(hostname) {
  const h = normalizeHostname(hostname);
  return h === 'icicidirect.com' || h.endsWith('.icicidirect.com');
}

function normalizePathname(rawPath) {
  const str = String(rawPath || '/');
  const qIdx = str.indexOf('?');
  const rawPathname = qIdx >= 0 ? str.slice(0, qIdx) : str;
  const decoded = decodeURIComponent(rawPathname);
  const parsed = new URL(decoded.startsWith('/') ? decoded : `/${decoded}`, 'https://placeholder.local');
  return parsed.pathname.replace(/\/{2,}/g, '/');
}

function extractHeaderHost(headers) {
  if (!headers) return '';
  if (typeof headers.get === 'function') {
    return normalizeHostname(headers.get('host'));
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && String(pair[0]).toLowerCase() === 'host') {
        return normalizeHostname(pair[1]);
      }
    }
    return '';
  }
  if (typeof headers === 'object') {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === 'host') {
        return normalizeHostname(v);
      }
    }
  }
  return '';
}

/**
 * Validates any outgoing HTTP(S) / Fetch / Axios request against the ICICI Direct
 * read-only allowlist. Throws IciciSecurityViolationError on any forbidden attempt.
 *
 * @param {string} method
 * @param {string|URL} urlOrPath
 * @param {object} [headers]
 */
export function assertIciciRequestAllowed(method, urlOrPath, headers = null) {
  let parsedUrl;
  try {
    parsedUrl = urlOrPath instanceof URL ? urlOrPath : new URL(String(urlOrPath));
  } catch {
    return;
  }

  const targetHost = normalizeHostname(parsedUrl.hostname);
  const headerHost = extractHeaderHost(headers);
  const hostsToCheck = [targetHost, headerHost].filter(Boolean);

  if (!hostsToCheck.some(isIciciDirectHost)) {
    return;
  }

  const upperMethod = String(method || 'GET').toUpperCase();
  const effectiveHost = hostsToCheck.find(isIciciDirectHost);

  let pathname;
  try {
    pathname = normalizePathname(parsedUrl.pathname);
  } catch {
    const err = new IciciSecurityViolationError(
      `Blocked malformed ICICI Direct URL path: ${parsedUrl.pathname}`,
      { method: upperMethod, host: effectiveHost, path: parsedUrl.pathname }
    );
    recordViolation({ method: upperMethod, host: effectiveHost, path: parsedUrl.pathname }, err);
    throw err;
  }

  if (upperMethod !== 'GET') {
    const err = new IciciSecurityViolationError(
      `Security block: Non-GET (${upperMethod}) request to ICICI Direct (${effectiveHost}${pathname}) is forbidden.`,
      { method: upperMethod, host: effectiveHost, path: pathname }
    );
    recordViolation({ method: upperMethod, host: effectiveHost, path: pathname }, err);
    throw err;
  }

  const rule = ALLOWED_ICICI_RULES.find((r) => r.host === effectiveHost);
  if (!rule) {
    const err = new IciciSecurityViolationError(
      `Security block: ICICI Direct host "${effectiveHost}" is not in the read-only market-data allowlist.`,
      { method: upperMethod, host: effectiveHost, path: pathname }
    );
    recordViolation({ method: upperMethod, host: effectiveHost, path: pathname }, err);
    throw err;
  }

  const exactOk = Array.isArray(rule.exactPaths) && rule.exactPaths.includes(pathname);
  const prefixOk = Array.isArray(rule.pathPrefixes) && rule.pathPrefixes.some((p) => pathname.startsWith(p));
  if (!exactOk && !prefixOk) {
    const err = new IciciSecurityViolationError(
      `Security block: ICICI Direct endpoint "${effectiveHost}${pathname}" is not in the read-only market-data allowlist.`,
      { method: upperMethod, host: effectiveHost, path: pathname }
    );
    recordViolation({ method: upperMethod, host: effectiveHost, path: pathname }, err);
    throw err;
  }
}

function extractNodeRequestArgs(defaultProtocol, input, options, cb) {
  let urlObj = null;
  let opts = {};

  if (typeof input === 'string' || input instanceof URL) {
    urlObj = input instanceof URL ? input : new URL(input);
    if (options && typeof options === 'object') {
      opts = options;
    }
  } else if (input && typeof input === 'object') {
    opts = input;
  }

  const method = (opts.method || 'GET').toUpperCase();
  const protocol = opts.protocol || urlObj?.protocol || defaultProtocol;
  const hostname = opts.hostname || opts.host || urlObj?.hostname || urlObj?.host || '';
  const path = opts.path || (urlObj ? `${urlObj.pathname}${urlObj.search}` : '/');

  if (hostname) {
    const cleanHost = normalizeHostname(hostname);
    const fullUrl = `${protocol}//${cleanHost}${path.startsWith('/') ? path : `/${path}`}`;
    assertIciciRequestAllowed(method, fullUrl, opts.headers || null);
  } else if (opts.headers?.host || opts.headers?.Host) {
    const cleanHost = normalizeHostname(opts.headers.host || opts.headers.Host);
    const fullUrl = `${protocol}//${cleanHost}${path.startsWith('/') ? path : `/${path}`}`;
    assertIciciRequestAllowed(method, fullUrl, opts.headers);
  }

  return [input, options, cb];
}

/**
 * Installs irreversible process-level network egress guards across http, https,
 * global fetch, and CJS axios so ICICI Direct can never receive order/fund mutations.
 */
export function installIciciSecurityGuard() {
  if (guardState.installed) return getSecurityGuardStatus();

  const origHttpRequest = http.request;
  const origHttpsRequest = https.request;
  const origFetch = globalThis.fetch;

  const guardedHttpRequest = function guardedHttpRequest(input, options, cb) {
    extractNodeRequestArgs('http:', input, options, cb);
    return origHttpRequest.apply(this, arguments);
  };
  const guardedHttpGet = function guardedHttpGet(input, options, cb) {
    extractNodeRequestArgs('http:', input, options, cb);
    const req = origHttpRequest.apply(this, arguments);
    req.end();
    return req;
  };
  const guardedHttpsRequest = function guardedHttpsRequest(input, options, cb) {
    extractNodeRequestArgs('https:', input, options, cb);
    return origHttpsRequest.apply(this, arguments);
  };
  const guardedHttpsGet = function guardedHttpsGet(input, options, cb) {
    extractNodeRequestArgs('https:', input, options, cb);
    const req = origHttpsRequest.apply(this, arguments);
    req.end();
    return req;
  };

  Object.defineProperty(http, 'request', { value: guardedHttpRequest, writable: false, configurable: false });
  Object.defineProperty(http, 'get', { value: guardedHttpGet, writable: false, configurable: false });
  Object.defineProperty(https, 'request', { value: guardedHttpsRequest, writable: false, configurable: false });
  Object.defineProperty(https, 'get', { value: guardedHttpsGet, writable: false, configurable: false });
  moduleApi.syncBuiltinESMExports();

  if (typeof origFetch === 'function') {
    const guardedFetch = function guardedFetch(input, init = undefined) {
      const reqUrl = input instanceof Request ? input.url : String(input);
      const method = (init?.method || (input instanceof Request ? input.method : 'GET') || 'GET').toUpperCase();
      const hdrs = init?.headers || (input instanceof Request ? Object.fromEntries(input.headers.entries()) : null);
      assertIciciRequestAllowed(method, reqUrl, hdrs);
      return origFetch.apply(this, arguments);
    };
    Object.defineProperty(globalThis, 'fetch', { value: guardedFetch, writable: false, configurable: false });
  }

  try {
    let axios = null;
    try {
      axios = require('axios');
    } catch {
      const breezePath = require.resolve('breezeconnect');
      axios = moduleApi.createRequire(breezePath)('axios');
    }
    if (axios?.interceptors?.request) {
      axios.interceptors.request.use((config) => {
        const fullUrl = axios.getUri ? axios.getUri(config) : `${config.baseURL || ''}${config.url || ''}`;
        assertIciciRequestAllowed(config.method || 'GET', fullUrl, config.headers || null);
        return config;
      });
    }
  } catch {
    // axios optional if breezeconnect is not installed yet
  }

  guardState.installed = true;
  return getSecurityGuardStatus();
}

/**
 * Wraps a BreezeConnect SDK instance in a fail-closed Proxy that permits ONLY
 * read-only market-data methods and properties.
 */
export function createReadOnlyBreezeProxy(instance) {
  for (const blocked of BLOCKED_BREEZE_SDK_METHODS) {
    try {
      instance[blocked] = () => {
        const err = new IciciSecurityViolationError(
          `Safety block: Breeze.${blocked}() is disabled. ICICI Direct is strictly read-only.`,
          { method: blocked }
        );
        recordViolation({ method: blocked, host: 'breeze-sdk' }, err);
        throw err;
      };
    } catch {
      // ignore non-writable
    }
  }

  return new Proxy(instance, {
    get(target, prop, receiver) {
      if (prop === 'then') return undefined;
      if (typeof prop === 'symbol') return Reflect.get(target, prop, receiver);

      if (ALLOWED_BREEZE_SDK_METHODS.has(prop)) {
        const fn = Reflect.get(target, prop, target);
        if (typeof fn !== 'function') return fn;
        if (prop === 'subscribeFeeds') {
          return function guardedSubscribeFeeds(params = {}) {
            if (params.getOrderNotification) {
              const err = new IciciSecurityViolationError('Security block: Breeze order notification streams are disabled.');
              recordViolation({ method: 'subscribeFeeds', host: 'breeze-sdk' }, err);
              throw err;
            }
            if (params.stockToken === 'one_click_fno' || params.stockToken === 'i_click_2_gain') {
              const err = new IciciSecurityViolationError('Security block: Breeze strategy order feeds are disabled.');
              recordViolation({ method: 'subscribeFeeds', host: 'breeze-sdk' }, err);
              throw err;
            }
            return fn.call(target, { ...params, getOrderNotification: false });
          };
        }
        return fn.bind(target);
      }

      if (ALLOWED_BREEZE_READ_PROPS.has(prop)) {
        return Reflect.get(target, prop, target);
      }

      return () => {
        const err = new IciciSecurityViolationError(
          `Safety block: Breeze.${String(prop)}() is disabled. ICICI Direct is strictly read-only.`,
          { method: String(prop) }
        );
        recordViolation({ method: String(prop), host: 'breeze-sdk' }, err);
        throw err;
      };
    },
    set(target, prop, value) {
      if (prop === 'onTicks') {
        target.onTicks = value;
        return true;
      }
      throw new IciciSecurityViolationError(`Safety block: Mutating Breeze.${String(prop)} is disabled.`);
    },
  });
}
