import test from 'node:test';
import assert from 'node:assert/strict';
import { parseNiftyOptionSymbol, parseInstrumentsCsv } from '../src/instrumentParser.js';
import { MegaBullClient } from '../src/megabullClient.js';
import { validateBracketInput, BracketEngine } from '../src/bracketEngine.js';
import { createStrikeFlowServer } from '../src/server.js';

test('parseNiftyOptionSymbol parses compact and spaced NIFTY option symbols', () => {
  const c1 = parseNiftyOptionSymbol('NIFTY26JAN24000CE', 'NIFTY26JAN24000CE');
  assert.equal(c1.isNiftyOption, true);
  assert.equal(c1.strike, 24000);
  assert.equal(c1.optionType, 'CE');
  assert.equal(c1.expiryCode, '26JAN');

  const c2 = parseNiftyOptionSymbol('NIFTY26D3024550PE', '');
  assert.equal(c2.isNiftyOption, true);
  assert.equal(c2.strike, 24550);
  assert.equal(c2.optionType, 'PE');

  const c3 = parseNiftyOptionSymbol('NIFTY 30 DEC 25000 CE', 'NIFTY 30 DEC 25000 CE');
  assert.equal(c3.isNiftyOption, true);
  assert.equal(c3.strike, 25000);
  assert.equal(c3.optionType, 'CE');

  const c4 = parseNiftyOptionSymbol('NIFTY31DEC2624500CE', '');
  assert.equal(c4.isNiftyOption, true);
  assert.equal(c4.strike, 24500);
  assert.equal(c4.optionType, 'CE');
  assert.equal(c4.expiryCode, '31DEC26');

  const c5 = parseNiftyOptionSymbol('NIFTY 31 DEC 2026 CE 24500', '');
  assert.equal(c5.isNiftyOption, true);
  assert.equal(c5.strike, 24500);
  assert.equal(c5.optionType, 'CE');

  // Exclude non-NIFTY50 indices/equities
  const bank = parseNiftyOptionSymbol('BANKNIFTY26JAN52000CE', 'BANKNIFTY26JAN52000CE');
  assert.equal(bank.isNiftyOption, false);

  const fin = parseNiftyOptionSymbol('FINNIFTY26JAN23000PE', 'FINNIFTY26JAN23000PE');
  assert.equal(fin.isNiftyOption, false);
});

test('parseInstrumentsCsv handles minimal 3-column MegaBull CSV', () => {
  const csv = [
    'tradingSymbol,instrumentName,instrumentToken',
    'RELIANCE,RELIANCE INDUSTRIES LTD,738561',
    'NIFTY26JAN24500CE,NIFTY26JAN24500CE,50001',
    'NIFTY26JAN24500PE,NIFTY26JAN24500PE,50002',
    'BANKNIFTY26JAN51000CE,BANKNIFTY26JAN51000CE,50003',
  ].join('\n');

  const parsed = parseInstrumentsCsv(csv);
  assert.equal(parsed.totalCount, 4);
  assert.equal(parsed.niftyOptions.length, 2);
  assert.equal(parsed.niftyOptions[0].instrumentToken, '50001');
  assert.equal(parsed.niftyOptions[0].strike, 24500);
  assert.equal(parsed.niftyOptions[0].optionType, 'CE');
  assert.equal(parsed.niftyOptions[1].optionType, 'PE');
});

test('MegaBullClient.buildOrderPayload matches OpenAPI OrderRequest schema', () => {
  const limit = MegaBullClient.buildOrderPayload({
    instrumentToken: '50001',
    qty: 75,
    type: 'BUY',
    duration: 'MIS',
    orderType: 'LIMIT',
    price: 125.5,
  });
  assert.deepEqual(limit, {
    instrumentToken: '50001',
    qty: 75,
    type: 'BUY',
    duration: 'MIS',
    orderType: 'LIMIT',
    price: 125.5,
  });

  const sl = MegaBullClient.buildOrderPayload({
    instrumentToken: '50001',
    qty: 75,
    type: 'SELL',
    duration: 'MIS',
    orderType: 'SL',
    triggerPrice: 95,
  });
  assert.deepEqual(sl, {
    instrumentToken: '50001',
    qty: 75,
    type: 'SELL',
    duration: 'MIS',
    orderType: 'SL',
    price: 0,
    triggerPrice: 95,
  });
});

test('validateBracketInput enforces directional SL/Target and lot size rules', () => {
  const badLot = validateBracketInput({
    instrumentToken: '45001',
    qty: 50,
    side: 'BUY',
    duration: 'MIS',
    entryOrderType: 'LIMIT',
    entryPrice: 120,
    stopLoss: 100,
    target: 150,
    strategy: 'SAFE_OCO',
  }, 120, 65);
  assert.equal(badLot.valid, false);
  assert.match(badLot.errors[0], /multiple of lot size/);

  const badSl = validateBracketInput({
    instrumentToken: '45001',
    qty: 65,
    side: 'BUY',
    duration: 'MIS',
    entryOrderType: 'LIMIT',
    entryPrice: 120,
    stopLoss: 130,
    target: 150,
    strategy: 'SAFE_OCO',
  }, 120, 65);
  assert.equal(badSl.valid, false);
  assert.match(badSl.errors[0], /BELOW entry price/);

  const goodSell = validateBracketInput({
    instrumentToken: '45001',
    qty: 65,
    side: 'SELL',
    duration: 'MIS',
    entryOrderType: 'LIMIT',
    entryPrice: 120,
    stopLoss: 140,
    target: 90,
    strategy: 'DUAL_OCO',
  }, 120, 65);
  assert.equal(goodSell.valid, true);
});

test('End-to-end StrikeFlow server: search options + SAFE_OCO Limit Entry -> Target Hit', async () => {
  const { server, bracketEngine } = createStrikeFlowServer({ initialMode: 'MOCK' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Search NIFTY 24500 CE
    const searchRes = await fetch(`${baseUrl}/api/options/search?q=24500&optionType=CE&expiry=2026-12-31`);
    assert.equal(searchRes.status, 200);
    const searchJson = await searchRes.json();
    assert.ok(searchJson.items.length >= 1);
    const option = searchJson.items[0];
    assert.equal(option.strike, 24500);
    assert.equal(option.optionType, 'CE');

    // Set deterministic initial LTP = 100
    await fetch(`${baseUrl}/api/mock/ltp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instrumentToken: option.instrumentToken, ltp: 100 }),
    });

    // 2. Execute SAFE_OCO with LIMIT entry @ 95, SL @ 80, Target @ 120
    const execRes = await fetch(`${baseUrl}/api/brackets/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instrumentToken: option.instrumentToken,
        tradingSymbol: option.tradingSymbol,
        qty: 65,
        side: 'BUY',
        duration: 'MIS',
        entryOrderType: 'LIMIT',
        entryPrice: 95,
        stopLoss: 80,
        target: 120,
        strategy: 'SAFE_OCO',
      }),
    });
    assert.equal(execRes.status, 200);
    const b1 = await execRes.json();
    assert.equal(b1.status, 'ENTRY_PENDING');

    // 3. Drop LTP to 95 -> fills LIMIT entry & arms exchange SL @ 80
    await fetch(`${baseUrl}/api/mock/ltp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instrumentToken: option.instrumentToken, ltp: 95 }),
    });

    const b2 = bracketEngine.get(b1.id);
    assert.equal(b2.status, 'ACTIVE_PROTECTED');
    assert.equal(b2.entryFillPrice, 95);
    assert.ok(b2.slOrderId, 'Exchange SL order should be placed');

    // 4. Move LTP to 121 -> triggers Target, OCO cancels SL, closes MKT
    await fetch(`${baseUrl}/api/mock/ltp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instrumentToken: option.instrumentToken, ltp: 121 }),
    });

    const b3 = bracketEngine.get(b1.id);
    assert.equal(b3.status, 'CLOSED_TARGET');
    assert.equal(b3.exitFillPrice, 121);
    assert.equal(b3.realizedPnl, (121 - 95) * 65);

    // Confirm SL order was cancelled in MegaBull orders
    const ordersRes = await fetch(`${baseUrl}/api/orders`);
    const ordersJson = await ordersRes.json();
    assert.equal(ordersJson.open.length, 0);
    const slOrd = ordersJson.executed.find((o) => o.id === b3.slOrderId);
    assert.equal(slOrd.status, 'CANCELLED');
  } finally {
    bracketEngine.stopLoop();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('End-to-end StrikeFlow server: DUAL_OCO MKT Entry -> Stop-Loss Triggered & Target Cancelled', async () => {
  const { server, bracketEngine } = createStrikeFlowServer({ initialMode: 'MOCK' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const searchRes = await fetch(`${baseUrl}/api/options/search?q=24600&optionType=PE&expiry=2026-12-31`);
    const { items } = await searchRes.json();
    const option = items[0];

    await fetch(`${baseUrl}/api/mock/ltp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instrumentToken: option.instrumentToken, ltp: 150 }),
    });

    const execRes = await fetch(`${baseUrl}/api/brackets/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instrumentToken: option.instrumentToken,
        tradingSymbol: option.tradingSymbol,
        qty: 65,
        side: 'BUY',
        duration: 'MIS',
        entryOrderType: 'MKT',
        stopLoss: 130,
        target: 185,
        strategy: 'DUAL_OCO',
      }),
    });
    assert.equal(execRes.status, 200);
    const b1 = await execRes.json();
    assert.equal(b1.status, 'ACTIVE_PROTECTED');
    assert.ok(b1.slOrderId);
    assert.ok(b1.targetOrderId);

    // Price hits SL = 128
    await fetch(`${baseUrl}/api/mock/ltp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instrumentToken: option.instrumentToken, ltp: 128 }),
    });

    const b2 = bracketEngine.get(b1.id);
    assert.equal(b2.status, 'CLOSED_SL');
    assert.equal(b2.realizedPnl, (128 - 150) * 65);

    const ordersRes = await fetch(`${baseUrl}/api/orders`);
    const ordersJson = await ordersRes.json();
    assert.equal(ordersJson.open.length, 0);
    const tgtOrd = ordersJson.executed.find((o) => o.id === b2.targetOrderId);
    assert.equal(tgtOrd.status, 'CANCELLED');
  } finally {
    bracketEngine.stopLoop();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('End-to-end StrikeFlow server: SAFE_OCO MKT Entry -> Stop-Loss Hit closes order cleanly', async () => {
  const { server, bracketEngine } = createStrikeFlowServer({ initialMode: 'MOCK' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const searchRes = await fetch(`${baseUrl}/api/options/search?q=24500&optionType=PE&expiry=2026-12-31`);
    const { items } = await searchRes.json();
    const option = items[0];

    await fetch(`${baseUrl}/api/mock/ltp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instrumentToken: option.instrumentToken, ltp: 100 }),
    });

    const execRes = await fetch(`${baseUrl}/api/brackets/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instrumentToken: option.instrumentToken,
        tradingSymbol: option.tradingSymbol,
        qty: 65,
        side: 'BUY',
        duration: 'MIS',
        entryOrderType: 'MKT',
        stopLoss: 85,
        target: 130,
        strategy: 'SAFE_OCO',
      }),
    });
    assert.equal(execRes.status, 200);
    const b1 = await execRes.json();
    assert.equal(b1.status, 'ACTIVE_PROTECTED');

    // Drop LTP to 84 (below SL 85)
    await fetch(`${baseUrl}/api/mock/ltp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instrumentToken: option.instrumentToken, ltp: 84 }),
    });

    const b2 = bracketEngine.get(b1.id);
    assert.equal(b2.status, 'CLOSED_SL');
    assert.equal(b2.exitFillPrice, 84);
    assert.equal(b2.realizedPnl, (84 - 100) * 65);

    const ordersRes = await fetch(`${baseUrl}/api/orders`);
    const ordersJson = await ordersRes.json();
    assert.equal(ordersJson.open.length, 0);
  } finally {
    bracketEngine.stopLoop();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('End-to-end StrikeFlow server: DUAL_OCO MKT Entry -> Target Hit cancels SL cleanly', async () => {
  const { server, bracketEngine } = createStrikeFlowServer({ initialMode: 'MOCK' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const searchRes = await fetch(`${baseUrl}/api/options/search?q=24500&optionType=CE&expiry=2026-12-31`);
    const { items } = await searchRes.json();
    const option = items[0];

    await fetch(`${baseUrl}/api/mock/ltp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instrumentToken: option.instrumentToken, ltp: 100 }),
    });

    const execRes = await fetch(`${baseUrl}/api/brackets/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instrumentToken: option.instrumentToken,
        tradingSymbol: option.tradingSymbol,
        qty: 65,
        side: 'BUY',
        duration: 'MIS',
        entryOrderType: 'MKT',
        stopLoss: 85,
        target: 125,
        strategy: 'DUAL_OCO',
      }),
    });
    assert.equal(execRes.status, 200);
    const b1 = await execRes.json();
    assert.equal(b1.status, 'ACTIVE_PROTECTED');

    // Raise LTP to 125 -> Target LIMIT fills and SL is cancelled
    await fetch(`${baseUrl}/api/mock/ltp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instrumentToken: option.instrumentToken, ltp: 125 }),
    });

    const b2 = bracketEngine.get(b1.id);
    assert.equal(b2.status, 'CLOSED_TARGET');
    assert.equal(b2.exitFillPrice, 125);
    assert.equal(b2.realizedPnl, (125 - 100) * 65);

    const ordersRes = await fetch(`${baseUrl}/api/orders`);
    const ordersJson = await ordersRes.json();
    assert.equal(ordersJson.open.length, 0);
    const slOrd = ordersJson.executed.find((o) => o.id === b2.slOrderId);
    assert.equal(slOrd.status, 'CANCELLED');
  } finally {
    bracketEngine.stopLoop();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('BracketEngine guarantees MegaBull MKT exit if LTP hits SL while exchange SL is still PENDING', async () => {
  let currentLtp = 100;
  let nextId = 1;
  const orders = [];

  const stubAdapter = {
    mode: 'LIVE',
    async getLtp() {
      return { instrumentToken: '999', ltp: currentLtp };
    },
    async placeOrder(p) {
      const ord = {
        id: nextId++,
        instrumentToken: p.instrumentToken,
        instrumentName: 'NIFTY_TEST',
        executionType: p.orderType,
        qty: p.qty,
        type: p.type,
        duration: p.duration,
        // Simulate exchange SL staying PENDING while MKT fills immediately
        status: p.orderType === 'MKT' ? 'COMPLETE' : 'PENDING',
        price: p.orderType === 'MKT' ? currentLtp : 0,
      };
      orders.push(ord);
      return ord;
    },
    async getOrders() {
      return {
        open: orders.filter((o) => o.status === 'PENDING'),
        executed: orders.filter((o) => o.status !== 'PENDING'),
      };
    },
    async bulkCancelOrders(ids) {
      return ids.map((id) => {
        const o = orders.find((x) => x.id === id);
        if (o && o.status === 'PENDING') {
          o.status = 'CANCELLED';
          return { id, status: 'SUCCESS', instrumentName: o.instrumentName, msg: null };
        }
        return { id, status: 'FAILED', instrumentName: null, msg: 'Not pending' };
      });
    },
  };

  const engine = new BracketEngine({ adapterProvider: () => stubAdapter });
  const bracket = await engine.execute({
    instrumentToken: '999',
    tradingSymbol: 'NIFTY_TEST',
    qty: 75,
    side: 'BUY',
    duration: 'MIS',
    entryOrderType: 'MKT',
    stopLoss: 85,
    target: 130,
    strategy: 'SAFE_OCO',
  }, 75);
  engine.stopLoop();

  assert.equal(bracket.status, 'ACTIVE_PROTECTED');
  // LTP drops below SL (83 <= 85), even though stub exchange SL stayed PENDING
  currentLtp = 83;
  await engine.pollOnce({ skipTick: true });

  const closed = engine.get(bracket.id);
  assert.equal(closed.status, 'CLOSED_SL');
  assert.equal(closed.exitFillPrice, 83);
  assert.equal(orders[1].status, 'CANCELLED'); // SL order cancelled
  assert.equal(orders[2].type, 'SELL');        // MKT exit placed
  assert.equal(orders[2].executionType, 'MKT');
  assert.equal(orders[2].status, 'COMPLETE');
});
