import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { istDateTimeToUtc, isTradingDay, getIstParts } from '../src/istClock.js';
import { BreezeClient, MockBreezeClient } from '../src/breezeClient.js';
import { buildAndValidateThreeMinCandle, MarketDataService } from '../src/marketData.js';
import { selectStrategyContracts, calculateAtmStrike } from '../src/instrumentSelector.js';
import { StrategyStore } from '../src/strategyStore.js';
import { StrategyEngine } from '../src/strategyEngine.js';
import { TradeManager } from '../src/tradeManager.js';
import { MarketScheduler } from '../src/marketScheduler.js';
import { BracketEngine } from '../src/bracketEngine.js';
import { MockMegaBullBroker } from '../src/mockBroker.js';
import { parseInstrumentsCsv } from '../src/instrumentParser.js';
import { createStrikeFlowServer } from '../src/server.js';

const TEST_DATE = '2026-12-30'; // Wednesday (valid trading day, before 2026-12-31 mock expiry)

function makeClock(timeStr = '09:00:00', dateStr = TEST_DATE) {
  let nowMs = istDateTimeToUtc(dateStr, timeStr).epochMs;
  return {
    now: () => nowMs,
    setTime: (nextTimeStr, nextDateStr = dateStr) => {
      nowMs = istDateTimeToUtc(nextDateStr, nextTimeStr).epochMs;
    },
    advanceMs: (ms) => {
      nowMs += ms;
    },
  };
}

function makeAdapter(mockBroker) {
  return {
    mode: 'MOCK',
    tickIfMock: () => {},
    getUser: async () => mockBroker.getUser(),
    downloadInstrumentsCsv: async () => mockBroker.downloadInstrumentsCsv(),
    getLtp: async (tok) => mockBroker.getLtp(tok),
    placeOrder: async (p) => mockBroker.placeOrder(p),
    modifyOrder: async (id, p) => mockBroker.modifyOrder(id, p),
    getOrders: async () => mockBroker.getOrders(),
    bulkCancelOrders: async (ids) => mockBroker.bulkCancelOrders(ids),
    getPositions: async () => mockBroker.getPositions(),
  };
}

function buildTestHarness({ storePath = null, timeStr = '09:00:00', dateStr = TEST_DATE, customAdapter = null } = {}) {
  const clock = makeClock(timeStr, dateStr);
  const mockBroker = new MockMegaBullBroker({ autoTick: false });
  const parsed = parseInstrumentsCsv(mockBroker.csvText);
  const adapter = customAdapter || makeAdapter(mockBroker);

  const store = new StrategyStore({ filePath: storePath });
  store.updateConfig({ automationEnabled: true });

  const mockBreeze = new MockBreezeClient({ mockBroker, nowProvider: clock.now });
  const marketData = new MarketDataService({
    breezeProvider: () => mockBreeze,
    nowProvider: clock.now,
    maxLtpAgeMs: 15000,
  });

  let tradeManager;
  const bracketEngine = new BracketEngine({
    adapterProvider: () => adapter,
    onUpdate: (b) => tradeManager.handleBracketUpdate(b),
  });

  let engine;
  tradeManager = new TradeManager({
    bracketEngine,
    adapterProvider: () => adapter,
    store,
    nowProvider: clock.now,
    onLog: (cat, msg, data) => engine.log(cat, msg, data),
    onTradeEvent: (ev) => engine.handleTradeEvent(ev),
  });

  engine = new StrategyEngine({
    store,
    breezeProvider: () => mockBreeze,
    megabullAdapterProvider: () => adapter,
    marketData,
    tradeManager,
    instrumentsProvider: () => parsed.niftyOptions,
    syncInstrumentsFn: async () => ({ ok: true }),
    nowProvider: clock.now,
  });

  const scheduler = new MarketScheduler({
    strategyEngine: engine,
    store,
    nowProvider: clock.now,
  });

  return {
    clock,
    mockBroker,
    adapter,
    parsed,
    store,
    mockBreeze,
    marketData,
    bracketEngine,
    tradeManager,
    engine,
    scheduler,
  };
}

function standardCandles(dateStr, baseHigh = 120) {
  return [
    { datetime: `${dateStr} 09:15:00`, open: baseHigh - 5, high: baseHigh - 1, low: baseHigh - 7, close: baseHigh - 2, volume: 100 },
    { datetime: `${dateStr} 09:16:00`, open: baseHigh - 2, high: baseHigh, low: baseHigh - 4, close: baseHigh - 1, volume: 120 },
    { datetime: `${dateStr} 09:17:00`, open: baseHigh - 1, high: baseHigh - 0.5, low: baseHigh - 3, close: baseHigh - 1.5, volume: 110 },
  ];
}

async function advanceThroughOpening(h, { ceHigh = 120.5, peHigh = 135.2 } = {}) {
  h.mockBreeze.setMockCandles('CE', standardCandles(TEST_DATE, ceHigh));
  h.mockBreeze.setMockCandles('PE', standardCandles(TEST_DATE, peHigh));

  h.clock.setTime('09:00:00');
  await h.scheduler.tick();
  h.clock.setTime('09:08:00');
  await h.scheduler.tick();
  h.clock.setTime('09:15:00');
  await h.scheduler.tick();
  h.clock.setTime('09:18:01');
  await h.scheduler.tick();
}

test('IST clock & option selection select ATM - 200 CE and ATM + 200 PE dynamically', () => {
  const ist = getIstParts(istDateTimeToUtc('2026-12-30', '09:08:00').epochMs);
  assert.equal(ist.dateStr, '2026-12-30');
  assert.equal(ist.timeStr, '09:08:00');

  assert.equal(calculateAtmStrike(25612, [25400, 25500, 25600, 25700, 25800]), 25600);
  const mockBroker = new MockMegaBullBroker({ autoTick: false });
  const parsed = parseInstrumentsCsv(mockBroker.csvText);
  const sel = selectStrategyContracts({
    niftyLtp: 24520,
    niftyOptions: parsed.niftyOptions,
    tradingDateIst: TEST_DATE,
  });
  assert.equal(sel.atmStrike, 24500);
  assert.equal(sel.expiry, '2026-12-31');
  assert.equal(sel.ce.strike, 24300);
  assert.equal(sel.ce.optionType, 'CE');
  assert.equal(sel.pe.strike, 24700);
  assert.equal(sel.pe.optionType, 'PE');
  assert.equal(sel.ce.breeze.right, 'call');
  assert.equal(sel.pe.breeze.right, 'put');
  assert.equal(sel.ce.breeze.expiryDateIso, '2026-12-31T06:00:00.000Z');

  // Verify live 3-column MegaBull CSV compact weekly & monthly codes (no lotSize/expiry columns)
  const liveCsv = [
    'tradingSymbol,instrumentName,instrumentToken',
    'NIFTY2710525600CE,NIFTY 05 JAN 25600 CE,11242001',
    'NIFTY2710526000PE,NIFTY 05 JAN 26000 PE,11242002',
    'NIFTY27JAN25800CE,NIFTY 25 JAN 25800 CE,15140001',
  ].join('\n');
  const liveParsed = parseInstrumentsCsv(liveCsv);
  const liveSel = selectStrategyContracts({
    niftyLtp: 25800,
    niftyOptions: liveParsed.niftyOptions,
    tradingDateIst: '2027-01-01',
    fallbackLotSize: 65,
  });
  assert.equal(liveSel.expiry, '2027-01-05');
  assert.equal(liveSel.ce.strike, 25600);
  assert.equal(liveSel.pe.strike, 26000);
  assert.equal(liveSel.ce.lotSize, 65);
  assert.equal(liveSel.ce.breeze.expiryDateIso, '2027-01-05T06:00:00.000Z');
  assert.equal(liveSel.ce.breeze.expiryDateDmy, '05-Jan-2027');
});

test('1. CE triggers first -> executes CE only, disables PE, sets Target=+10 & SL=-5', async () => {
  const h = buildTestHarness();
  try {
    await advanceThroughOpening(h, { ceHigh: 120.50, peHigh: 135.20 });
    const d1 = h.store.getDaily();
    assert.equal(d1.state, 'MONITORING_CE_PE');
    assert.equal(d1.triggers.CE, 120.60);
    assert.equal(d1.triggers.PE, 135.30);

    // Pre-set MockBroker LTP to 121.00 for CE so MKT fills at 121.00
    h.mockBroker.setMockLtp(d1.selection.ce.instrumentToken, 121.00);
    h.clock.setTime('09:19:05');
    h.mockBreeze.emitTick('CE', 121.00);
    await new Promise((r) => setTimeout(r, 20));

    // Subsequent PE tick crossing trigger must be ignored
    h.mockBreeze.emitTick('PE', 140.00);
    await new Promise((r) => setTimeout(r, 20));

    const d2 = h.store.getDaily();
    assert.equal(d2.triggeredSide, 'CE');
    assert.equal(d2.disabledSide, 'PE');
    assert.equal(d2.state, 'POSITION_OPEN');
    assert.equal(d2.trade.actualEntryPrice, 121.00);
    assert.equal(d2.trade.target, 131.00);
    assert.equal(d2.trade.stopLoss, 116.00);

    const orders = h.mockBroker.getOrders();
    const entries = orders.executed.filter((o) => o.type === 'BUY');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].instrumentToken, d1.selection.ce.instrumentToken);
  } finally {
    h.bracketEngine.stopLoop();
    h.mockBreeze.disconnect();
  }
});

test('2. PE triggers first -> executes PE only, disables CE', async () => {
  const h = buildTestHarness();
  try {
    await advanceThroughOpening(h, { ceHigh: 120.50, peHigh: 135.20 });
    const d1 = h.store.getDaily();

    h.mockBroker.setMockLtp(d1.selection.pe.instrumentToken, 136.00);
    h.clock.setTime('09:20:00');
    h.mockBreeze.emitTick('PE', 136.00);
    await new Promise((r) => setTimeout(r, 20));

    h.mockBreeze.emitTick('CE', 125.00);
    await new Promise((r) => setTimeout(r, 20));

    const d2 = h.store.getDaily();
    assert.equal(d2.triggeredSide, 'PE');
    assert.equal(d2.disabledSide, 'CE');
    assert.equal(d2.state, 'POSITION_OPEN');
    assert.equal(d2.trade.actualEntryPrice, 136.00);
    assert.equal(d2.trade.target, 146.00);
    assert.equal(d2.trade.stopLoss, 131.00);
  } finally {
    h.bracketEngine.stopLoop();
    h.mockBreeze.disconnect();
  }
});

test('3. Neither option triggers before entry cutoff -> NO_TRADE', async () => {
  const h = buildTestHarness();
  try {
    await advanceThroughOpening(h, { ceHigh: 120.50, peHigh: 135.20 });
    h.clock.setTime('10:30:00');
    h.mockBreeze.emitTick('CE', 118.00);
    h.mockBreeze.emitTick('PE', 130.00);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(h.store.getDaily().state, 'MONITORING_CE_PE');

    h.clock.setTime('15:00:00');
    await h.scheduler.tick();
    assert.equal(h.store.getDaily().state, 'NO_TRADE');
    assert.equal(h.mockBroker.getOrders().executed.length, 0);
  } finally {
    h.bracketEngine.stopLoop();
    h.mockBreeze.disconnect();
  }
});

test('4. Both options appear to trigger within same interval -> safe NO_TRADE', async () => {
  const h = buildTestHarness();
  try {
    await advanceThroughOpening(h, { ceHigh: 120.50, peHigh: 135.20 });
    h.clock.setTime('09:21:00');
    await h.engine.evaluateSimultaneousSnapshot(122.00, 137.00);
    const d = h.store.getDaily();
    assert.equal(d.state, 'NO_TRADE');
    assert.match(d.reason, /Ambiguous simultaneous/);
    assert.equal(h.mockBroker.getOrders().executed.length, 0);
  } finally {
    h.bracketEngine.stopLoop();
    h.mockBreeze.disconnect();
  }
});

test('5, 6, 7, 8. Missing 9:15 / 9:16 / 9:17 candle or invalid OHLC -> safe NO_TRADE', async () => {
  // 5. Missing 9:15
  const r5 = buildAndValidateThreeMinCandle(standardCandles(TEST_DATE, 120).slice(1), TEST_DATE);
  assert.equal(r5.valid, false);
  assert.match(r5.reason, /09:15 IST/);

  // 6. Missing 9:16
  const all = standardCandles(TEST_DATE, 120);
  const r6 = buildAndValidateThreeMinCandle([all[0], all[2]], TEST_DATE);
  assert.equal(r6.valid, false);
  assert.match(r6.reason, /09:16 IST/);

  // 7. Missing 9:17
  const r7 = buildAndValidateThreeMinCandle([all[0], all[1]], TEST_DATE);
  assert.equal(r7.valid, false);
  assert.match(r7.reason, /09:17 IST/);

  // 8. Invalid OHLC (high < low) & duplicate candle
  const badOhlc = [...all];
  badOhlc[1] = { datetime: `${TEST_DATE} 09:16:00`, open: 110, high: 105, low: 115, close: 108 };
  const r8 = buildAndValidateThreeMinCandle(badOhlc, TEST_DATE);
  assert.equal(r8.valid, false);

  const dupOhlc = [all[0], all[0], all[2]];
  const rDup = buildAndValidateThreeMinCandle(dupOhlc, TEST_DATE);
  assert.equal(rDup.valid, false);
  assert.match(rDup.reason, /Duplicate/);

  // Engine level verification: missing 9:16 candle causes NO_TRADE
  const h = buildTestHarness();
  try {
    h.mockBreeze.setMockCandles('CE', [all[0], all[2]]);
    h.mockBreeze.setMockCandles('PE', all);
    h.clock.setTime('09:00:00'); await h.scheduler.tick();
    h.clock.setTime('09:08:00'); await h.scheduler.tick();
    h.clock.setTime('09:15:00'); await h.scheduler.tick();
    h.clock.setTime('09:18:01'); await h.scheduler.tick();
    assert.equal(h.store.getDaily().state, 'NO_TRADE');
  } finally {
    h.bracketEngine.stopLoop();
    h.mockBreeze.disconnect();
  }
});

test('9. Breeze API disconnection -> stops safely in ERROR without placing orders', async () => {
  const h = buildTestHarness();
  try {
    h.mockBreeze.setDisconnected(true);
    h.clock.setTime('09:00:00');
    await h.scheduler.tick();
    assert.equal(h.store.getDaily().state, 'ERROR');
    assert.match(h.store.getDaily().reason, /Breeze/);

    // Also test disconnect during monitoring
    const h2 = buildTestHarness();
    try {
      await advanceThroughOpening(h2);
      h2.mockBreeze.setDisconnected(true);
      h2.clock.setTime('09:20:00');
      await h2.engine.handleLiveTick({ optionType: 'CE', ltp: 150, timestampMs: h2.clock.now() });
      assert.equal(h2.store.getDaily().state, 'ERROR');
      assert.equal(h2.mockBroker.getOrders().executed.length, 0);
    } finally {
      h2.bracketEngine.stopLoop();
      h2.mockBreeze.disconnect();
    }
  } finally {
    h.bracketEngine.stopLoop();
    h.mockBreeze.disconnect();
  }
});

test('10. MegaBull API disconnection -> stops safely in ERROR without placing orders', async () => {
  const mockBroker = new MockMegaBullBroker({ autoTick: false });
  const failingAdapter = {
    ...makeAdapter(mockBroker),
    getUser: async () => { throw new Error('MegaBull unreachable (503)'); },
  };
  const h = buildTestHarness({ customAdapter: failingAdapter });
  try {
    h.clock.setTime('09:00:00');
    await h.scheduler.tick();
    assert.equal(h.store.getDaily().state, 'ERROR');
    assert.match(h.store.getDaily().reason, /MegaBull/);
  } finally {
    h.bracketEngine.stopLoop();
    h.mockBreeze.disconnect();
  }
});

test('11. Entry order rejection -> transitions to ERROR, does not arm exits', async () => {
  const mockBroker = new MockMegaBullBroker({ autoTick: false });
  const rejectAdapter = {
    ...makeAdapter(mockBroker),
    placeOrder: async (p) => ({
      id: 9001,
      instrumentToken: p.instrumentToken,
      qty: p.qty,
      type: p.type,
      status: 'REJECTED',
      msg: 'Insufficient margin',
      price: 0,
    }),
  };
  const h = buildTestHarness({ customAdapter: rejectAdapter });
  try {
    await advanceThroughOpening(h, { ceHigh: 120.0, peHigh: 140.0 });
    h.clock.setTime('09:20:00');
    await h.engine.handleLiveTick({ optionType: 'CE', ltp: 121.0, timestampMs: h.clock.now() });
    const d = h.store.getDaily();
    assert.equal(d.state, 'ERROR');
    assert.equal(d.trade.entryOrderStatus, 'REJECTED');
    assert.equal(d.trade.slOrderId, null);
  } finally {
    h.bracketEngine.stopLoop();
    h.mockBreeze.disconnect();
  }
});

test('12 & 13. Entry order PENDING and PARTIAL fill -> waits until COMPLETE before arming SL/Target', async () => {
  const orders = [];
  let nextId = 700;
  let currentLtp = 121;
  const mockBroker = new MockMegaBullBroker({ autoTick: false });
  const stubAdapter = {
    ...makeAdapter(mockBroker),
    getLtp: async (tok) => ({ instrumentToken: tok, ltp: currentLtp }),
    placeOrder: async (p) => {
      const ord = {
        id: nextId++,
        instrumentToken: p.instrumentToken,
        instrumentName: 'NIFTY_TEST',
        executionType: p.orderType,
        qty: p.qty,
        filledQty: p.type === 'BUY' ? 25 : 0,
        type: p.type,
        duration: p.duration,
        status: p.type === 'BUY' ? 'PARTIALLY_FILLED' : 'PENDING',
        price: 0,
      };
      orders.push(ord);
      return ord;
    },
    getOrders: async () => ({
      open: orders.filter((o) => o.status !== 'COMPLETE' && o.status !== 'CANCELLED'),
      executed: orders.filter((o) => o.status === 'COMPLETE' || o.status === 'CANCELLED'),
    }),
  };

  const h = buildTestHarness({ customAdapter: stubAdapter });
  try {
    await advanceThroughOpening(h, { ceHigh: 120.0, peHigh: 140.0 });
    h.clock.setTime('09:20:00');
    await h.engine.handleLiveTick({ optionType: 'CE', ltp: 121.0, timestampMs: h.clock.now() });

    // Must remain ENTRY_PENDING while PARTIALLY_FILLED, no SL order placed yet!
    assert.equal(h.store.getDaily().state, 'ENTRY_PENDING');
    assert.equal(orders.length, 1);

    // Order completes at ₹121.50
    orders[0].status = 'COMPLETE';
    orders[0].filledQty = 65;
    orders[0].price = 121.50;
    await h.bracketEngine.pollOnce({ skipTick: true });

    const d = h.store.getDaily();
    assert.equal(d.state, 'POSITION_OPEN');
    assert.equal(d.trade.actualEntryPrice, 121.50);
    assert.equal(d.trade.target, 131.50);
    assert.equal(d.trade.stopLoss, 116.50);
    assert.equal(orders.length, 2); // SL order now armed
  } finally {
    h.bracketEngine.stopLoop();
    h.mockBreeze.disconnect();
  }
});

test('14 & 16. Target hit (+10) -> exits MKT, cancels SL order, marks TRADE_COMPLETED with P&L', async () => {
  const h = buildTestHarness();
  try {
    await advanceThroughOpening(h, { ceHigh: 120.0, peHigh: 140.0 });
    const d1 = h.store.getDaily();
    h.mockBroker.setMockLtp(d1.selection.ce.instrumentToken, 121.0);
    h.clock.setTime('09:20:00');
    await h.engine.handleLiveTick({ optionType: 'CE', ltp: 121.0, timestampMs: h.clock.now() });

    assert.equal(h.store.getDaily().state, 'POSITION_OPEN');
    const slId = h.store.getDaily().trade.slOrderId;
    assert.ok(slId);

    // Move LTP to Target (121 + 10 = 131)
    h.mockBroker.setMockLtp(d1.selection.ce.instrumentToken, 131.25);
    await h.bracketEngine.pollOnce({ skipTick: true });

    const d2 = h.store.getDaily();
    assert.equal(d2.state, 'TRADE_COMPLETED');
    assert.equal(d2.trade.exitFillPrice, 131.25);
    assert.equal(d2.trade.realizedPnl, Number(((131.25 - 121.0) * 65).toFixed(2)));

    const orders = h.mockBroker.getOrders();
    assert.equal(orders.open.length, 0);
    const slOrder = orders.executed.find((o) => o.id === slId);
    assert.equal(slOrder.status, 'CANCELLED');
  } finally {
    h.bracketEngine.stopLoop();
    h.mockBreeze.disconnect();
  }
});

test('15. Stop-Loss hit (-5) -> exits cleanly, marks TRADE_COMPLETED with P&L', async () => {
  const h = buildTestHarness();
  try {
    await advanceThroughOpening(h, { ceHigh: 120.0, peHigh: 140.0 });
    const d1 = h.store.getDaily();
    h.mockBroker.setMockLtp(d1.selection.ce.instrumentToken, 121.0);
    h.clock.setTime('09:20:00');
    await h.engine.handleLiveTick({ optionType: 'CE', ltp: 121.0, timestampMs: h.clock.now() });

    // Move LTP to Stop-Loss (121 - 5 = 116)
    h.mockBroker.setMockLtp(d1.selection.ce.instrumentToken, 115.5);
    await h.bracketEngine.pollOnce({ skipTick: true });

    const d2 = h.store.getDaily();
    assert.equal(d2.state, 'TRADE_COMPLETED');
    assert.equal(d2.trade.exitFillPrice, 115.5);
    assert.equal(d2.trade.realizedPnl, Number(((115.5 - 121.0) * 65).toFixed(2)));
    assert.equal(h.mockBroker.getOrders().open.length, 0);
  } finally {
    h.bracketEngine.stopLoop();
    h.mockBreeze.disconnect();
  }
});

test('17. Duplicate trigger event & uncertain network error reconciliation prevent duplicate entries', async () => {
  const h = buildTestHarness();
  try {
    await advanceThroughOpening(h, { ceHigh: 120.0, peHigh: 140.0 });
    const d1 = h.store.getDaily();
    h.mockBroker.setMockLtp(d1.selection.ce.instrumentToken, 121.0);
    h.clock.setTime('09:20:00');

    // Concurrent duplicate triggers
    await Promise.all([
      h.engine.handleLiveTick({ optionType: 'CE', ltp: 121.0, timestampMs: h.clock.now() }),
      h.engine.handleLiveTick({ optionType: 'CE', ltp: 122.0, timestampMs: h.clock.now() }),
    ]);

    const buyOrders = h.mockBroker.getOrders().executed.filter((o) => o.type === 'BUY');
    assert.equal(buyOrders.length, 1);

    // Also test network timeout after order actually succeeded on MegaBull -> reconciles cleanly
    const mockBroker2 = new MockMegaBullBroker({ autoTick: false });
    const baseAdapter = makeAdapter(mockBroker2);
    const flakyAdapter = {
      ...baseAdapter,
      placeOrder: async (p) => {
        if (p.type === 'BUY') {
          await baseAdapter.placeOrder(p);
          throw new Error('Network timeout after send');
        }
        return baseAdapter.placeOrder(p);
      },
    };
    const h2 = buildTestHarness({ customAdapter: flakyAdapter });
    try {
      await advanceThroughOpening(h2, { ceHigh: 120.0, peHigh: 140.0 });
      const ceTok = h2.store.getDaily().selection.ce.instrumentToken;
      mockBroker2.setMockLtp(ceTok, 121.0);
      h2.clock.setTime('09:20:00');
      await h2.engine.handleLiveTick({ optionType: 'CE', ltp: 121.0, timestampMs: h2.clock.now() });

      assert.equal(h2.store.getDaily().state, 'POSITION_OPEN');
      assert.equal(mockBroker2.getOrders().executed.filter((o) => o.type === 'BUY').length, 1);
    } finally {
      h2.bracketEngine.stopLoop();
      h2.mockBreeze.disconnect();
    }
  } finally {
    h.bracketEngine.stopLoop();
    h.mockBreeze.disconnect();
  }
});

test('18 & 19. Server restart during monitoring and after entry recovers persisted state safely', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strikeflow-test-'));
  const storePath = path.join(tmpDir, 'strategy-state.json');

  try {
    // 18. Restart during monitoring
    const h1 = buildTestHarness({ storePath });
    await advanceThroughOpening(h1, { ceHigh: 120.0, peHigh: 140.0 });
    assert.equal(h1.store.getDaily().state, 'MONITORING_CE_PE');
    h1.bracketEngine.stopLoop();
    h1.mockBreeze.disconnect();

    const h2 = buildTestHarness({ storePath, timeStr: '09:25:00' });
    await h2.engine.resumeAfterRestart();
    assert.equal(h2.store.getDaily().state, 'MONITORING_CE_PE');

    const ceTok = h2.store.getDaily().selection.ce.instrumentToken;
    h2.mockBroker.setMockLtp(ceTok, 121.0);
    await h2.engine.handleLiveTick({ optionType: 'CE', ltp: 121.0, timestampMs: h2.clock.now() });
    assert.equal(h2.store.getDaily().state, 'POSITION_OPEN');
    const entryOrder = h2.mockBroker.getOrders().executed.find((o) => o.type === 'BUY');
    h2.bracketEngine.stopLoop();
    h2.mockBreeze.disconnect();

    // 19. Restart after entry (recovering POSITION_OPEN with active MegaBull order)
    const h3 = buildTestHarness({ storePath, timeStr: '09:30:00' });
    // Mirror the broker order into h3's mockBroker to simulate shared MegaBull state
    h3.mockBroker.setMockLtp(ceTok, 121.0);
    h3.mockBroker.orders.push({
      ...entryOrder,
      _limitPrice: 0,
      _triggerPrice: 0,
    });
    h3.mockBroker.nextOrderId = entryOrder.id + 10;
    await h3.engine.resumeAfterRestart();
    assert.equal(h3.store.getDaily().state, 'POSITION_OPEN');

    // Now price hits target -> completes trade on recovered instance
    h3.mockBroker.setMockLtp(ceTok, 131.5);
    await h3.bracketEngine.pollOnce({ skipTick: true });
    assert.equal(h3.store.getDaily().state, 'TRADE_COMPLETED');
    assert.equal(h3.store.getDaily().trade.exitFillPrice, 131.5);
    h3.bracketEngine.stopLoop();
    h3.mockBreeze.disconnect();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('20. Weekend or configured market holiday -> NO_TRADE', async () => {
  assert.equal(isTradingDay('2026-12-26', []).valid, false); // Saturday
  assert.equal(isTradingDay('2026-12-27', []).valid, false); // Sunday
  assert.equal(isTradingDay('2026-12-30', ['2026-12-30']).valid, false); // Holiday

  const hWeekend = buildTestHarness({ dateStr: '2026-12-27', timeStr: '09:00:00' });
  try {
    await hWeekend.scheduler.tick();
    assert.equal(hWeekend.store.getDaily().state, 'NO_TRADE');
  } finally {
    hWeekend.bracketEngine.stopLoop();
    hWeekend.mockBreeze.disconnect();
  }

  const hHoliday = buildTestHarness({ dateStr: '2026-12-30', timeStr: '09:00:00' });
  try {
    hHoliday.store.updateConfig({ holidays: ['2026-12-30'] });
    await hHoliday.scheduler.tick();
    assert.equal(hHoliday.store.getDaily().state, 'NO_TRADE');
    assert.match(hHoliday.store.getDaily().reason, /holiday/i);
  } finally {
    hHoliday.bracketEngine.stopLoop();
    hHoliday.mockBreeze.disconnect();
  }
});

test('21. Application started after opening-candle period -> marks day NO_TRADE safely', async () => {
  const h = buildTestHarness({ timeStr: '09:22:00' });
  try {
    await h.scheduler.tick();
    const d = h.store.getDaily();
    assert.equal(d.state, 'NO_TRADE');
    assert.match(d.reason, /Late startup/);
    assert.equal(h.mockBroker.getOrders().executed.length, 0);
  } finally {
    h.bracketEngine.stopLoop();
    h.mockBreeze.disconnect();
  }
});

test('22. Stale LTP tick is ignored and does not trigger entry', async () => {
  const h = buildTestHarness();
  try {
    await advanceThroughOpening(h, { ceHigh: 120.0, peHigh: 140.0 });
    h.clock.setTime('09:25:00');
    const staleMs = h.clock.now() - 60000; // 60s old > maxLtpAgeMs (15s)
    await h.engine.handleLiveTick({ optionType: 'CE', ltp: 130.0, timestampMs: staleMs });
    assert.equal(h.store.getDaily().state, 'MONITORING_CE_PE');
    assert.equal(h.mockBroker.getOrders().executed.length, 0);
  } finally {
    h.bracketEngine.stopLoop();
    h.mockBreeze.disconnect();
  }
});

test('23. Duplicate scheduler execution never repeats steps or opens duplicate trades', async () => {
  const h = buildTestHarness();
  try {
    h.mockBreeze.setMockCandles('CE', standardCandles(TEST_DATE, 120.0));
    h.mockBreeze.setMockCandles('PE', standardCandles(TEST_DATE, 140.0));

    h.clock.setTime('09:00:00');
    await h.scheduler.tick();
    await h.scheduler.tick();

    h.clock.setTime('09:08:00');
    await h.scheduler.tick();
    await h.scheduler.tick();

    h.clock.setTime('09:15:00');
    await h.scheduler.tick();
    await h.scheduler.tick();

    h.clock.setTime('09:18:00');
    await h.scheduler.tick();
    await h.scheduler.tick();

    assert.equal(h.store.getDaily().state, 'MONITORING_CE_PE');
    assert.equal(h.store.getDaily().stateHistory.filter((s) => s.to === 'MONITORING_CE_PE').length, 1);
  } finally {
    h.bracketEngine.stopLoop();
    h.mockBreeze.disconnect();
  }
});

test('FSM enforces strict state transitions and BreezeClient wraps SDK calls cleanly', async () => {
  const h = buildTestHarness();
  try {
    await advanceThroughOpening(h, { ceHigh: 120.0, peHigh: 140.0 });
    h.clock.setTime('09:20:00');
    await h.engine.handleLiveTick({ optionType: 'CE', ltp: 121.0, timestampMs: h.clock.now() });
    assert.throws(() => h.engine.transition('PE_TRIGGERED'), /Invalid strategy state transition/);
  } finally {
    h.bracketEngine.stopLoop();
    h.mockBreeze.disconnect();
  }

  // BreezeClient SDK wrapper verification (no real network calls)
  const calls = [];
  const client = new BreezeClient({
    appKey: 'app1',
    secretKey: 'sec1',
    sessionToken: 'tok1',
    sdkFactory: () => ({
      userId: 'U123',
      stockScriptDictList: [{}, {}, {}, {}, { 'OPT-NIFTY-31-Dec-2026-24300-CE': '998877' }],
      onTicks: null,
      async generateSession(sec, tok) { calls.push(['generateSession', sec, tok]); },
      async getQuotes(p) {
        calls.push(['getQuotes', p]);
        return { Status: 200, Success: [{ ltp: p.exchangeCode === 'NSE' ? 24500 : 120.5 }] };
      },
      async getHistoricalDatav2(p) {
        calls.push(['getHistoricalDatav2', p]);
        return { Status: 200, Success: standardCandles(TEST_DATE, 120) };
      },
      wsConnect() { calls.push(['wsConnect']); },
      async subscribeFeeds(p) { calls.push(['subscribeFeeds', p]); },
      async unsubscribeFeeds(p) { calls.push(['unsubscribeFeeds', p]); },
      wsDisconnect() { calls.push(['wsDisconnect']); },
    }),
  });

  await client.connect();
  const spot = await client.getNiftySpotLtp();
  assert.equal(spot.ltp, 24500);
  const candles = await client.getHistoricalOneMinCandles(
    { stockCode: 'NIFTY', exchangeCode: 'NFO', productType: 'options', expiryDateIso: '2026-12-31T06:00:00.000Z', expiryDateDmy: '31-Dec-2026', expiryDateDmyUpper: '31-DEC-2026', strikePrice: '24300', right: 'call', optionType: 'CE' },
    '2026-12-30T03:45:00.000Z',
    '2026-12-30T03:48:00.000Z'
  );
  assert.equal(candles.length, 3);
  const ticks = [];
  await client.subscribeOptionTicks(
    [{ optionType: 'CE', key: '24300CE', expiryDateDmy: '31-Dec-2026', expiryDateDmyUpper: '31-DEC-2026', strikePrice: '24300', wsRight: 'Call' }],
    (t) => ticks.push(t),
    { pollFallbackMs: 0 }
  );
  client.breeze.onTicks({ symbol: '4.1!998877', last: 122.4 });
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].optionType, 'CE');
  assert.equal(ticks[0].ltp, 122.4);

  // Verify ICICI Direct Breeze order/fund methods are blocked at runtime
  for (const m of ['placeOrder', 'modifyOrder', 'cancelOrder', 'squareOff', 'setFunds', 'addMargin']) {
    assert.throws(() => client.breeze[m]({}), /Safety block: Breeze\..*is disabled/);
  }
  client.disconnect();
});

test('Server strategy HTTP endpoints: auto-enabled by default, paper-only enforced, emergency stop works', async () => {
  const clock = makeClock('09:00:00', TEST_DATE);
  const { server, bracketEngine, mockBreeze } = createStrikeFlowServer({
    initialMode: 'MOCK',
    strategyStorePath: null,
    enableScheduler: false,
    nowProvider: clock.now,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const statusRes = await fetch(`${baseUrl}/api/strategy/status`);
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json();
    assert.equal(status.config.automationEnabled, true);
    assert.equal(status.config.paperMode, true);
    assert.equal(status.daily.state, 'IDLE');

    // Reject real-money toggle both via HTTP and direct StrategyStore
    const badCfg = await fetch(`${baseUrl}/api/strategy/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ paperMode: false }),
    });
    assert.equal(badCfg.status, 400);
    assert.throws(() => new StrategyStore({ filePath: null }).updateConfig({ paperMode: false }), /Real-money trading is disabled/);

    // Enable automation & run tick at 09:00
    const enRes = await fetch(`${baseUrl}/api/strategy/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ automationEnabled: true, lots: 1 }),
    });
    assert.equal(enRes.status, 200);
    const enJson = await enRes.json();
    assert.equal(enJson.config.automationEnabled, true);
    assert.equal(enJson.daily.state, 'API_CHECK');

    // Emergency stop
    const stopRes = await fetch(`${baseUrl}/api/strategy/emergency-stop`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'Test stop' }),
    });
    assert.equal(stopRes.status, 200);
    const stopJson = await stopRes.json();
    assert.equal(stopJson.config.automationEnabled, false);
    assert.equal(stopJson.daily.state, 'NO_TRADE');
  } finally {
    bracketEngine.stopLoop();
    mockBreeze.disconnect();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('24. Automated Strategy Trailing SL: optional target=null, activates at entry+2, trails +0.25 per +1 via live WS ticks', async () => {
  const h = buildTestHarness();
  try {
    h.store.updateConfig({
      targetPoints: null,
      stopLossPoints: 5,
      trailingStopLoss: {
        enabled: true,
        activationPoints: 2,
        stepPoints: 1,
        trailByPoints: 0.25,
      },
    });

    await advanceThroughOpening(h, { ceHigh: 149.50, peHigh: 165.00 });
    const d1 = h.store.getDaily();
    assert.equal(d1.state, 'MONITORING_CE_PE');

    // Trigger CE at 150.00 -> Entry=150, Initial SL=145, Target=null
    h.mockBroker.setMockLtp(d1.selection.ce.instrumentToken, 150.00);
    h.clock.setTime('09:20:00');
    await h.engine.handleLiveTick({ optionType: 'CE', ltp: 150.00, timestampMs: h.clock.now() });

    let d = h.store.getDaily();
    assert.equal(d.state, 'POSITION_OPEN');
    assert.equal(d.trade.actualEntryPrice, 150.00);
    assert.equal(d.trade.target, null);
    assert.equal(d.trade.initialStopLoss, 145.00);
    assert.equal(d.trade.stopLoss, 145.00);
    assert.equal(d.trade.trailing.activated, false);
    assert.equal(d.trade.trailing.activationPrice, 152.00);

    // Move CE via live Breeze WS tick to 151.80 (< 152) -> must NOT activate
    h.mockBreeze.emitTick('CE', 151.80);
    await new Promise((r) => setTimeout(r, 15));
    d = h.store.getDaily();
    assert.equal(d.trade.trailing.activated, false);
    assert.equal(d.trade.stopLoss, 145.00);

    // Move CE to 152.00 -> activates, SL remains 145.00
    h.mockBreeze.emitTick('CE', 152.00);
    await new Promise((r) => setTimeout(r, 15));
    d = h.store.getDaily();
    assert.equal(d.trade.trailing.activated, true);
    assert.equal(d.trade.stopLoss, 145.00);

    // Move CE to 154.00 -> +2 pts from 152 -> SL moves to 145.50
    h.mockBreeze.emitTick('CE', 154.00);
    await new Promise((r) => setTimeout(r, 25));
    d = h.store.getDaily();
    assert.equal(d.trade.trailing.stepsApplied, 2);
    assert.equal(d.trade.stopLoss, 145.50);

    const openSl = h.mockBroker.getOrders().open.find((o) => o.id === d.trade.slOrderId);
    assert.ok(openSl);
    assert.equal(openSl.triggerPrice, 145.50);

    // Drop CE to 145.45 -> Trailing SL triggers exit via WS tick immediately
    h.mockBreeze.emitTick('CE', 145.45);
    await new Promise((r) => setTimeout(r, 25));
    d = h.store.getDaily();
    assert.equal(d.state, 'TRADE_COMPLETED');
    assert.equal(d.trade.exitFillPrice, 145.45);
    assert.equal(d.trade.realizedPnl, Number(((145.45 - 150.00) * 65).toFixed(2)));
  } finally {
    h.bracketEngine.stopLoop();
    h.mockBreeze.disconnect();
  }

  // Sub-case: Never reaches entry+2 (152) -> actual initial SL (145) closes the trade
  const hNoAct = buildTestHarness();
  try {
    hNoAct.store.updateConfig({
      targetPoints: null,
      stopLossPoints: 5,
      trailingStopLoss: { enabled: true, activationPoints: 2, stepPoints: 1, trailByPoints: 0.25 },
    });
    await advanceThroughOpening(hNoAct, { ceHigh: 149.50, peHigh: 165.00 });
    const ceTok = hNoAct.store.getDaily().selection.ce.instrumentToken;
    hNoAct.mockBroker.setMockLtp(ceTok, 150.00);
    hNoAct.clock.setTime('09:20:00');
    await hNoAct.engine.handleLiveTick({ optionType: 'CE', ltp: 150.00, timestampMs: hNoAct.clock.now() });

    hNoAct.mockBreeze.emitTick('CE', 151.90);
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(hNoAct.store.getDaily().trade.trailing.activated, false);
    assert.equal(hNoAct.store.getDaily().trade.stopLoss, 145.00);

    hNoAct.mockBreeze.emitTick('CE', 145.00);
    await new Promise((r) => setTimeout(r, 25));
    const closed = hNoAct.store.getDaily();
    assert.equal(closed.state, 'TRADE_COMPLETED');
    assert.equal(closed.trade.exitFillPrice, 145.00);
  } finally {
    hNoAct.bracketEngine.stopLoop();
    hNoAct.mockBreeze.disconnect();
  }
});

test('25. Automated Strategy Trailing SL: restart recovery preserves trailed SL & StrategyStore migrates legacy null stepPoints', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'strikeflow-tsl-'));
  const storePath = path.join(tmpDir, 'strategy-state.json');

  try {
    // Write legacy config with stepPoints: null
    fs.writeFileSync(storePath, JSON.stringify({
      config: {
        automationEnabled: true,
        paperMode: true,
        targetPoints: null,
        stopLossPoints: 5,
        trailingStopLoss: { enabled: false, stepPoints: null },
      },
    }), 'utf8');

    const migratedStore = new StrategyStore({ filePath: storePath });
    assert.deepEqual(migratedStore.getConfig().trailingStopLoss, {
      enabled: false,
      activationPoints: 2,
      stepPoints: 1,
      trailByPoints: 0.25,
    });

    const h1 = buildTestHarness({ storePath });
    h1.store.updateConfig({
      targetPoints: null,
      stopLossPoints: 5,
      trailingStopLoss: { enabled: true, activationPoints: 2, stepPoints: 1, trailByPoints: 0.25 },
    });
    await advanceThroughOpening(h1, { ceHigh: 149.50, peHigh: 165.00 });
    const ceTok = h1.store.getDaily().selection.ce.instrumentToken;
    h1.mockBroker.setMockLtp(ceTok, 150.00);
    h1.clock.setTime('09:20:00');
    await h1.engine.handleLiveTick({ optionType: 'CE', ltp: 150.00, timestampMs: h1.clock.now() });

    // Advance to 155 -> SL trails to 145.75
    h1.mockBroker.setMockLtp(ceTok, 155.00);
    await h1.bracketEngine.pollOnce({ skipTick: true });
    assert.equal(h1.store.getDaily().trade.stopLoss, 145.75);
    const entryOrder = h1.mockBroker.getOrders().executed.find((o) => o.type === 'BUY');
    const slOrder = h1.mockBroker.getOrders().open.find((o) => o.executionType === 'SL');
    h1.bracketEngine.stopLoop();
    h1.mockBreeze.disconnect();

    // Restart into h2, preserving persisted broker orders without ID collision
    const h2 = buildTestHarness({ storePath, timeStr: '09:30:00' });
    h2.mockBroker.setMockLtp(ceTok, 155.00);
    h2.mockBroker.orders.push({ ...entryOrder, _limitPrice: 0, _triggerPrice: 0 });
    if (slOrder) {
      h2.mockBroker.orders.push({ ...slOrder, _limitPrice: 0, _triggerPrice: slOrder.triggerPrice });
    }
    h2.mockBroker.nextOrderId = Math.max(entryOrder.id, slOrder?.id || 0) + 10;
    await h2.engine.resumeAfterRestart();

    const recovered = h2.store.getDaily();
    assert.equal(recovered.state, 'POSITION_OPEN');
    assert.equal(recovered.trade.initialStopLoss, 145.00);
    assert.equal(recovered.trade.stopLoss, 145.75);
    assert.equal(recovered.trade.trailing.activated, true);
    assert.equal(recovered.trade.trailing.stepsApplied, 3);
    assert.equal(recovered.trade.slOrderId, slOrder.id);
    assert.equal(h2.mockBroker.getOrders().open.length, 1); // No duplicate SL order placed!

    // Hit trailed SL 145.70 -> exits cleanly at trailed level
    h2.mockBroker.setMockLtp(ceTok, 145.70);
    await h2.bracketEngine.pollOnce({ skipTick: true });
    assert.equal(h2.store.getDaily().state, 'TRADE_COMPLETED');
    assert.equal(h2.store.getDaily().trade.exitFillPrice, 145.70);

    h2.bracketEngine.stopLoop();
    h2.mockBreeze.disconnect();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('26. HTTP /api/strategy/config configures and validates trailingStopLoss & optional targetPoints', async () => {
  const clock = makeClock('09:00:00', TEST_DATE);
  const { server, bracketEngine, mockBreeze } = createStrikeFlowServer({
    initialMode: 'MOCK',
    strategyStorePath: null,
    enableScheduler: false,
    nowProvider: clock.now,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const okRes = await fetch(`${baseUrl}/api/strategy/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetPoints: null,
        stopLossPoints: 5,
        trailingStopLoss: { enabled: true, activationPoints: 2, stepPoints: 1, trailByPoints: 0.25 },
      }),
    });
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.equal(okJson.config.targetPoints, null);
    assert.equal(okJson.config.stopLossPoints, 5);
    assert.deepEqual(okJson.config.trailingStopLoss, {
      enabled: true,
      activationPoints: 2,
      stepPoints: 1,
      trailByPoints: 0.25,
    });

    const badStep = await fetch(`${baseUrl}/api/strategy/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        trailingStopLoss: { enabled: true, stepPoints: 0 },
      }),
    });
    assert.equal(badStep.status, 400);

    const badTgt = await fetch(`${baseUrl}/api/strategy/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetPoints: -2 }),
    });
    assert.equal(badTgt.status, 400);
  } finally {
    bracketEngine.stopLoop();
    mockBreeze.disconnect();
    await new Promise((resolve) => server.close(resolve));
  }
});
