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

test('validateBracketInput validates trailingStopLoss parameters and allows optional target', () => {
  const noSl = validateBracketInput({
    instrumentToken: '45001',
    qty: 65,
    side: 'BUY',
    entryOrderType: 'MKT',
    target: 140,
    strategy: 'SAFE_OCO',
    trailingStopLoss: { enabled: true, activationPoints: 2, stepPoints: 1, trailByPoints: 0.25 },
  }, 120, 65);
  assert.equal(noSl.valid, false);
  assert.match(noSl.errors.join(' '), /Stop-Loss is required/);

  const entryOnly = validateBracketInput({
    instrumentToken: '45001',
    qty: 65,
    side: 'BUY',
    entryOrderType: 'MKT',
    strategy: 'ENTRY_ONLY',
    trailingStopLoss: { enabled: true },
  }, 120, 65);
  assert.equal(entryOnly.valid, false);
  assert.match(entryOnly.errors.join(' '), /ENTRY_ONLY/);

  const badParams = validateBracketInput({
    instrumentToken: '45001',
    qty: 65,
    side: 'BUY',
    entryOrderType: 'MKT',
    stopLoss: 110,
    strategy: 'SAFE_OCO',
    trailingStopLoss: { enabled: true, activationPoints: -1, stepPoints: 0, trailByPoints: -0.25 },
  }, 120, 65);
  assert.equal(badParams.valid, false);
  assert.equal(badParams.errors.length, 3);

  const validNoTarget = validateBracketInput({
    instrumentToken: '45001',
    qty: 65,
    side: 'BUY',
    entryOrderType: 'MKT',
    stopLoss: 145,
    strategy: 'SAFE_OCO',
    trailingStopLoss: { enabled: true, activationPoints: 2, stepPoints: 1, trailByPoints: 0.25 },
  }, 150, 65);
  assert.equal(validNoTarget.valid, true);
  assert.equal(validNoTarget.normalized.target, null);
  assert.deepEqual(validNoTarget.normalized.trailingStopLoss, {
    enabled: true,
    activationPoints: 2,
    stepPoints: 1,
    trailByPoints: 0.25,
  });
});

test('Trailing SL: before reaching entry+2 (152), actual initial SL (145) holds and executes cleanly', async () => {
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
        stopLoss: 145,
        strategy: 'SAFE_OCO',
        trailingStopLoss: { enabled: true, activationPoints: 2, stepPoints: 1, trailByPoints: 0.25 },
      }),
    });
    assert.equal(execRes.status, 200);
    const b1 = await execRes.json();
    assert.equal(b1.stopLoss, 145);
    assert.equal(b1.target, null);
    assert.equal(b1.trailing.activated, false);
    assert.equal(b1.trailing.activationPrice, 152);

    // Move to 151.95 (below 152 activation threshold) -> must NOT trail
    await fetch(`${baseUrl}/api/mock/ltp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instrumentToken: option.instrumentToken, ltp: 151.95 }),
    });
    const bMid = bracketEngine.get(b1.id);
    assert.equal(bMid.trailing.activated, false);
    assert.equal(bMid.stopLoss, 145);

    // Drop to 145 -> initial SL triggers
    await fetch(`${baseUrl}/api/mock/ltp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instrumentToken: option.instrumentToken, ltp: 145 }),
    });
    const bClosed = bracketEngine.get(b1.id);
    assert.equal(bClosed.status, 'CLOSED_SL');
    assert.equal(bClosed.exitFillPrice, 145);
    assert.equal(bClosed.realizedPnl, (145 - 150) * 65);
  } finally {
    bracketEngine.stopLoop();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Trailing SL: activates at 152, trails +0.25 per +1 pt, holds on pullback, modifies SL order, exits at trailed SL', async () => {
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
        stopLoss: 145,
        strategy: 'SAFE_OCO',
        trailingStopLoss: { enabled: true, activationPoints: 2, stepPoints: 1, trailByPoints: 0.25 },
      }),
    });
    const b1 = await execRes.json();

    const setLtp = (ltp) => fetch(`${baseUrl}/api/mock/ltp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instrumentToken: option.instrumentToken, ltp }),
    });

    // At 152.00 -> activates, SL remains 145.00
    await setLtp(152);
    let b = bracketEngine.get(b1.id);
    assert.equal(b.trailing.activated, true);
    assert.equal(b.trailing.stepsApplied, 0);
    assert.equal(b.stopLoss, 145);

    // At 153.00 -> +1 pt above 152 -> SL moves to 145.25
    await setLtp(153);
    b = bracketEngine.get(b1.id);
    assert.equal(b.trailing.stepsApplied, 1);
    assert.equal(b.stopLoss, 145.25);

    // At 155.40 -> +3.4 pts above 152 -> 3 steps -> SL moves to 145.75
    await setLtp(155.40);
    b = bracketEngine.get(b1.id);
    assert.equal(b.trailing.stepsApplied, 3);
    assert.equal(b.trailing.peakPrice, 155.40);
    assert.equal(b.stopLoss, 145.75);

    // Verify exchange SL order in mockBroker was updated via PUT modifyOrder
    const ordRes = await fetch(`${baseUrl}/api/orders`);
    const ordJson = await ordRes.json();
    const openSl = ordJson.open.find((o) => o.id === b.slOrderId);
    assert.ok(openSl);
    assert.equal(openSl.triggerPrice, 145.75);

    // Pullback to 152.10 -> SL must NOT move backward
    await setLtp(152.10);
    b = bracketEngine.get(b1.id);
    assert.equal(b.stopLoss, 145.75);
    assert.equal(b.trailing.peakPrice, 155.40);

    // Drop to 145.70 -> hits trailed SL 145.75 and closes cleanly
    await setLtp(145.70);
    b = bracketEngine.get(b1.id);
    assert.equal(b.status, 'CLOSED_SL');
    assert.equal(b.exitFillPrice, 145.70);
    assert.equal(b.realizedPnl, Number(((145.70 - 150) * 65).toFixed(2)));
  } finally {
    bracketEngine.stopLoop();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Trailing SL works with SELL side and with Target + Trailing SL in DUAL_OCO', async () => {
  const { server, bracketEngine } = createStrikeFlowServer({ initialMode: 'MOCK' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const searchRes = await fetch(`${baseUrl}/api/options/search?q=24600&optionType=PE&expiry=2026-12-31`);
    const { items } = await searchRes.json();
    const option = items[0];

    const setLtp = (ltp) => fetch(`${baseUrl}/api/mock/ltp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instrumentToken: option.instrumentToken, ltp }),
    });

    // SELL MKT @ 150, Initial SL 155, activation 2 (148), X=1, Y=0.25
    await setLtp(150);
    const sellRes = await fetch(`${baseUrl}/api/brackets/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instrumentToken: option.instrumentToken,
        tradingSymbol: option.tradingSymbol,
        qty: 65,
        side: 'SELL',
        duration: 'MIS',
        entryOrderType: 'MKT',
        stopLoss: 155,
        strategy: 'SAFE_OCO',
        trailingStopLoss: { enabled: true, activationPoints: 2, stepPoints: 1, trailByPoints: 0.25 },
      }),
    });
    const bSell = await sellRes.json();
    assert.equal(bSell.trailing.activationPrice, 148);

    await setLtp(146); // 2 steps below 148 -> SL lowers by 0.50 to 154.50
    assert.equal(bracketEngine.get(bSell.id).stopLoss, 154.50);

    await setLtp(154.60); // Reverses and hits trailed SL 154.50
    const closedSell = bracketEngine.get(bSell.id);
    assert.equal(closedSell.status, 'CLOSED_SL');
    assert.equal(closedSell.exitFillPrice, 154.60);

    // Now BUY DUAL_OCO with BOTH Target (160) + Trailing SL
    await setLtp(150);
    const buyRes = await fetch(`${baseUrl}/api/brackets/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        instrumentToken: option.instrumentToken,
        tradingSymbol: option.tradingSymbol,
        qty: 65,
        side: 'BUY',
        duration: 'MIS',
        entryOrderType: 'MKT',
        stopLoss: 145,
        target: 160,
        strategy: 'DUAL_OCO',
        trailingStopLoss: { enabled: true, activationPoints: 2, stepPoints: 1, trailByPoints: 0.25 },
      }),
    });
    const bDual = await buyRes.json();
    await setLtp(154); // SL trails to 145.50
    assert.equal(bracketEngine.get(bDual.id).stopLoss, 145.50);

    await setLtp(160); // Target hits and cancels trailed SL
    const closedDual = bracketEngine.get(bDual.id);
    assert.equal(closedDual.status, 'CLOSED_TARGET');
    const ordJson = await (await fetch(`${baseUrl}/api/orders`)).json();
    assert.equal(ordJson.open.length, 0);
  } finally {
    bracketEngine.stopLoop();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('BracketEngine high-speed processLtpTick coalesces modifyOrder and exits MKT immediately if modify fails or SL breached', async () => {
  let currentLtp = 150;
  let nextId = 1;
  const orders = [];
  const modifyCalls = [];

  const stubAdapter = {
    mode: 'LIVE',
    async getLtp() {
      return { instrumentToken: '999', ltp: currentLtp };
    },
    async placeOrder(p) {
      const ord = {
        id: nextId++,
        instrumentToken: p.instrumentToken,
        instrumentName: 'NIFTY_FAST_TSL',
        executionType: p.orderType,
        qty: p.qty,
        type: p.type,
        duration: p.duration,
        status: p.orderType === 'MKT' ? 'COMPLETE' : 'PENDING',
        price: p.orderType === 'MKT' ? currentLtp : 0,
        triggerPrice: p.triggerPrice,
      };
      orders.push(ord);
      return ord;
    },
    async modifyOrder(id, p) {
      modifyCalls.push(p.triggerPrice);
      await new Promise((r) => setTimeout(r, 15));
      const o = orders.find((x) => x.id === id);
      if (o && o.status === 'PENDING') {
        o.triggerPrice = p.triggerPrice;
        return { ...o };
      }
      throw new Error('Order not pending');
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

  const engine = new BracketEngine({ adapterProvider: () => stubAdapter, pollIntervalMs: 50 });
  const bracket = await engine.execute({
    instrumentToken: '999',
    tradingSymbol: 'NIFTY_FAST_TSL',
    qty: 65,
    side: 'BUY',
    duration: 'MIS',
    entryOrderType: 'MKT',
    stopLoss: 145,
    strategy: 'SAFE_OCO',
    trailingStopLoss: { enabled: true, activationPoints: 2, stepPoints: 1, trailByPoints: 0.25 },
  }, 65);
  engine.stopLoop();

  // Rapid burst of ticks arriving back-to-back before modifyOrder resolves
  currentLtp = 152; await engine.processLtpTick('999', 152);
  currentLtp = 153; await engine.processLtpTick('999', 153);
  currentLtp = 154; await engine.processLtpTick('999', 154);
  currentLtp = 156; await engine.processLtpTick('999', 156);

  assert.equal(engine.get(bracket.id).stopLoss, 146.00);
  await new Promise((r) => setTimeout(r, 50));
  // Last synced SL must be the highest (146.00), coalesced without downgrading
  assert.equal(modifyCalls[modifyCalls.length - 1], 146.00);
  assert.ok(modifyCalls.length <= 2, `Expected coalesced modify calls, got ${modifyCalls.length}`);

  // Instant breach via processLtpTick -> exits MKT at 145.95
  currentLtp = 145.95;
  await engine.processLtpTick('999', 145.95);
  const closed = engine.get(bracket.id);
  assert.equal(closed.status, 'CLOSED_SL');
  assert.equal(closed.exitFillPrice, 145.95);
});
