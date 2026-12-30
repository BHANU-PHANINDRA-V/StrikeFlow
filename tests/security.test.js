import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';

import {
  installIciciSecurityGuard,
  getSecurityGuardStatus,
  assertIciciRequestAllowed,
  IciciSecurityViolationError,
  BLOCKED_BREEZE_SDK_METHODS,
} from '../src/iciciSecurityGuard.js';
import { BreezeClient } from '../src/breezeClient.js';
import { MegaBullClient } from '../src/megabullClient.js';
import { TradeManager } from '../src/tradeManager.js';
import { BracketEngine } from '../src/bracketEngine.js';
import { StrategyStore } from '../src/strategyStore.js';
import { createStrikeFlowServer } from '../src/server.js';

const require = createRequire(import.meta.url);
let axios = null;
try {
  axios = require('axios');
} catch {
  try {
    axios = createRequire(require.resolve('breezeconnect'))('axios');
  } catch {
    axios = null;
  }
}

installIciciSecurityGuard();

test('Security Guard allows strictly read-only ICICI Direct market-data GET URLs', () => {
  assert.doesNotThrow(() => assertIciciRequestAllowed('GET', 'https://api.icicidirect.com/breezeapi/api/v1/customerdetails'));
  assert.doesNotThrow(() => assertIciciRequestAllowed('GET', 'https://api.icicidirect.com/breezeapi/api/v1/quotes'));
  assert.doesNotThrow(() => assertIciciRequestAllowed('GET', 'https://breezeapi.icicidirect.com/api/v2/historicalcharts?interval=1minute'));
  assert.doesNotThrow(() => assertIciciRequestAllowed('GET', 'https://directlink.icicidirect.com/MotherAppMaster/SecurityMaster.zip'));
  assert.doesNotThrow(() => assertIciciRequestAllowed('GET', 'https://livestream.icicidirect.com/socket.io/?EIO=4&transport=websocket'));
});

test('Security Guard blocks ALL ICICI Direct order/squareoff/funds/margin URLs across fetch, http, https, and axios', async () => {
  // 1. fetch() to Breeze order endpoint
  assert.throws(
    () => fetch('https://api.icicidirect.com/breezeapi/api/v1/order', { method: 'POST' }),
    IciciSecurityViolationError
  );
  assert.throws(
    () => fetch('https://api.icicidirect.com/breezeapi/api/v1/order', { method: 'GET' }),
    IciciSecurityViolationError
  );
  assert.throws(
    () => fetch('https://api.icicidirect.com/breezeapi/api/v1/squareoff', { method: 'POST' }),
    IciciSecurityViolationError
  );
  assert.throws(
    () => fetch('https://api.icicidirect.com/breezeapi/api/v1/funds', { method: 'POST' }),
    IciciSecurityViolationError
  );
  assert.throws(
    () => fetch('https://api.icicidirect.com/breezeapi/api/v1/margin', { method: 'POST' }),
    IciciSecurityViolationError
  );
  // 2. Non-GET on allowed quotes endpoint
  assert.throws(
    () => fetch('https://api.icicidirect.com/breezeapi/api/v1/quotes', { method: 'POST' }),
    IciciSecurityViolationError
  );
  // 3. Path traversal / URL encoding obfuscation
  assert.throws(
    () => fetch('https://api.icicidirect.com/breezeapi/api/v1/quotes/../order', { method: 'GET' }),
    IciciSecurityViolationError
  );
  assert.throws(
    () => fetch('https://api.icicidirect.com/breezeapi/api/v1/%6frder', { method: 'GET' }),
    IciciSecurityViolationError
  );
  // 4. Host header spoofing (plain object, Headers instance, and tuple array)
  assert.throws(
    () => fetch('https://127.0.0.1/breezeapi/api/v1/order', { method: 'POST', headers: { Host: 'api.icicidirect.com' } }),
    IciciSecurityViolationError
  );
  assert.throws(
    () => fetch('https://127.0.0.1/breezeapi/api/v1/order', { method: 'POST', headers: new Headers({ HOST: 'api.icicidirect.com' }) }),
    IciciSecurityViolationError
  );
  assert.throws(
    () => fetch('https://127.0.0.1/breezeapi/api/v1/order', { method: 'POST', headers: [['host', 'api.icicidirect.com']] }),
    IciciSecurityViolationError
  );
  // 5. https.request & https.get & http.request & http.get
  assert.throws(
    () => https.request('https://api.icicidirect.com/breezeapi/api/v1/order', { method: 'POST' }),
    IciciSecurityViolationError
  );
  assert.throws(
    () => https.request({ hostname: 'api.icicidirect.com', path: '/breezeapi/api/v1/order', method: 'PUT' }),
    IciciSecurityViolationError
  );
  assert.throws(
    () => https.get('https://livefeeds.icicidirect.com/socket.io/'),
    IciciSecurityViolationError
  );
  assert.throws(
    () => http.request('http://api.icicidirect.com/breezeapi/api/v1/order', { method: 'DELETE' }),
    IciciSecurityViolationError
  );
  // 6. CJS axios (used inside breezeconnect, when installed)
  if (axios) {
    await assert.rejects(
      () => axios.post('https://api.icicidirect.com/breezeapi/api/v1/order', { stock_code: 'NIFTY' }),
      IciciSecurityViolationError
    );
  }

  const status = getSecurityGuardStatus();
  assert.equal(status.installed, true);
  assert.equal(status.breezeOrdersBlocked, true);
  assert.ok(status.blockedCount >= 10);
});

test('BreezeClient SDK Proxy blocks every order/fund/strategy method and order notification stream', async () => {
  const dummySdk = {
    userId: 'U999',
    stockScriptDictList: [{}, {}, {}, {}, {}],
    async generateSession() {},
    async getQuotes() { return { Status: 200, Success: [{ ltp: 24500 }] }; },
    async getHistoricalDatav2() { return { Status: 200, Success: [] }; },
    wsConnect() {},
    async subscribeFeeds() {},
    async unsubscribeFeeds() {},
    wsDisconnect() {},
    makeRequest() { throw new Error('Should not be reachable via Proxy'); },
    generateHeaders() { throw new Error('Should not be reachable via Proxy'); },
  };
  for (const m of BLOCKED_BREEZE_SDK_METHODS) {
    dummySdk[m] = () => {
      throw new Error(`REAL SDK METHOD ${m} SHOULD NEVER BE CALLED`);
    };
  }

  const client = new BreezeClient({
    appKey: 'k',
    secretKey: 's',
    sessionToken: 't',
    sdkFactory: () => dummySdk,
  });
  await client.connect();

  for (const m of BLOCKED_BREEZE_SDK_METHODS) {
    assert.throws(() => client.breeze[m]({}), IciciSecurityViolationError);
  }
  assert.throws(() => client.breeze.makeRequest(), IciciSecurityViolationError);
  assert.throws(() => client.breeze.generateHeaders(), IciciSecurityViolationError);
  assert.throws(() => client.breeze.subscribeFeeds({ getOrderNotification: true }), IciciSecurityViolationError);
  assert.throws(() => client.breeze.subscribeFeeds({ stockToken: 'one_click_fno' }), IciciSecurityViolationError);
  assert.throws(() => { client.breeze.userId = 'HACKED'; }, IciciSecurityViolationError);
});

test('MegaBullClient and TradeManager reject non-paper hosts or Breeze adapters', async () => {
  assert.throws(
    () => new MegaBullClient({ baseUrl: 'https://api.icicidirect.com' }),
    /refuses non-paper host/
  );
  assert.throws(
    () => new MegaBullClient({ baseUrl: 'https://api.zerodha.com' }),
    /refuses non-paper host/
  );

  const store = new StrategyStore({ filePath: null });
  const bracketEngine = new BracketEngine({ adapterProvider: () => ({ mode: 'MOCK' }) });
  const tm = new TradeManager({
    bracketEngine,
    adapterProvider: () => ({ mode: 'MOCK', placeOrder: async () => ({}), generateSession: async () => {} }),
    store,
  });
  await assert.rejects(
    () => tm.executeEntry({
      tradingDate: '2026-12-30',
      side: 'CE',
      contract: { instrumentToken: '45001', tradingSymbol: 'NIFTY26DEC3124300CE', lotSize: 75 },
      triggerPrice: 120,
      paperMode: true,
    }),
    /Cannot execute orders through a Breeze market-data client/
  );
});

test('Server exposes /api/security/status with read-only lock active', async () => {
  const { server, bracketEngine, mockBreeze } = createStrikeFlowServer({
    initialMode: 'MOCK',
    strategyStorePath: null,
    enableScheduler: false,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/security/status`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.installed, true);
    assert.equal(json.policy, 'ICICI_DIRECT_READ_ONLY_ALLOWLIST');
    assert.equal(json.breezeOrdersBlocked, true);
    assert.equal(json.paperOnlyEnforced, true);
  } finally {
    bracketEngine.stopLoop();
    mockBreeze.disconnect();
    await new Promise((resolve) => server.close(resolve));
  }
});
