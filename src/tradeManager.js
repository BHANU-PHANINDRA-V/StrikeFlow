import { formatIstLogTime } from './istClock.js';

function isRejectedStatus(status) {
  const s = String(status || '').toUpperCase();
  return s === 'REJECTED' || s === 'FAILED' || s === 'CANCELLED';
}

function isPartialStatus(order) {
  const s = String(order?.status || '').toUpperCase();
  if (s === 'PARTIAL' || s === 'PARTIALLY_FILLED' || s === 'PARTIAL_FILL') return true;
  if (order?.filledQty !== undefined && order?.qty !== undefined && Number(order.filledQty) > 0 && Number(order.filledQty) < Number(order.qty) && s !== 'COMPLETE') {
    return true;
  }
  return false;
}

/**
 * Manages paper-trading entry execution, order reconciliation, idempotency,
 * and OCO Stop-Loss / Target orchestration via the existing BracketEngine & MegaBull adapter.
 */
export class TradeManager {
  /**
   * @param {{
   *   bracketEngine: import('./bracketEngine.js').BracketEngine,
   *   adapterProvider: () => object,
   *   store: import('./strategyStore.js').StrategyStore,
   *   nowProvider?: () => number,
   *   onLog?: (category: string, msg: string, data?: object) => void,
   *   onTradeEvent?: (tradeUpdate: object) => void,
   * }} options
   */
  constructor(options) {
    this.bracketEngine = options.bracketEngine;
    this.adapterProvider = options.adapterProvider;
    this.store = options.store;
    this.nowProvider = options.nowProvider || (() => Date.now());
    this.onLog = options.onLog || (() => {});
    this.onTradeEvent = options.onTradeEvent || (() => {});
    this.inFlightKeys = new Set();
    this._watchedBracketId = null;
    this._lastForwardedStatus = null;
  }

  _log(category, msg, data = null) {
    this.onLog(category, `[${formatIstLogTime(this.nowProvider())}] ${msg}`, data);
  }

  /**
   * Handles BracketEngine updates for the active automated trade.
   */
  handleBracketUpdate(bracket) {
    if (!bracket || bracket.id !== this._watchedBracketId) return;
    const statusKey = `${bracket.status}:${bracket.entryOrderId}:${bracket.entryFillPrice}:${bracket.slOrderId}:${bracket.targetOrderId}:${bracket.exitOrderId}:${bracket.exitFillPrice}`;
    if (statusKey === this._lastForwardedStatus) return;
    this._lastForwardedStatus = statusKey;

    if (bracket.status === 'ACTIVE_PROTECTED') {
      this._log('ORDER', `Entry order #${bracket.entryOrderId} filled at ₹${bracket.entryFillPrice}. Target=₹${bracket.target}, SL=₹${bracket.stopLoss} armed.`, {
        bracketId: bracket.id,
        slOrderId: bracket.slOrderId,
        targetOrderId: bracket.targetOrderId,
      });
    } else if (bracket.status === 'CLOSED_TARGET') {
      this._log('ORDER', `Target hit! Exit #${bracket.exitOrderId} @ ₹${bracket.exitFillPrice}. Realized P&L: ₹${bracket.realizedPnl}`, {
        bracketId: bracket.id,
        realizedPnl: bracket.realizedPnl,
      });
    } else if (bracket.status === 'CLOSED_SL') {
      this._log('ORDER', `Stop-Loss hit! Exit #${bracket.exitOrderId} @ ₹${bracket.exitFillPrice}. Realized P&L: ₹${bracket.realizedPnl}`, {
        bracketId: bracket.id,
        realizedPnl: bracket.realizedPnl,
      });
    } else if (bracket.status === 'ERROR') {
      const lastEv = bracket.events?.[bracket.events.length - 1]?.message || 'Bracket error';
      this._log('ERROR', `Trade execution error: ${lastEv}`, { bracketId: bracket.id });
    }

    this.onTradeEvent({
      bracketId: bracket.id,
      bracketStatus: bracket.status,
      entryOrderId: bracket.entryOrderId,
      entryOrderStatus: bracket.status === 'ENTRY_PENDING' ? 'PENDING' : (bracket.entryFillPrice != null ? 'COMPLETE' : bracket.status),
      actualEntryPrice: bracket.entryFillPrice,
      qty: bracket.qty,
      target: bracket.target,
      stopLoss: bracket.stopLoss,
      slOrderId: bracket.slOrderId,
      targetOrderId: bracket.targetOrderId,
      exitOrderId: bracket.exitOrderId,
      exitFillPrice: bracket.exitFillPrice,
      realizedPnl: bracket.realizedPnl,
    });
  }

  /**
   * Executes a single idempotent paper entry for the first triggered option.
   * Reconciles uncertain network errors via MegaBull getOrders() before failing.
   */
  async executeEntry({
    tradingDate,
    side,
    contract,
    triggerPrice,
    lots = 1,
    targetPoints = 10,
    stopLossPoints = 5,
    paperMode = true,
  }) {
    if (!paperMode) {
      throw new Error('Safety block: Real-money execution is disabled. Paper mode must remain true.');
    }
    const adapter = this.adapterProvider();
    if (!adapter || (adapter.mode !== 'MOCK' && adapter.mode !== 'LIVE') || typeof adapter.placeOrder !== 'function') {
      throw new Error('Safety block: Execution adapter must be MegaBull Paper API or Mock Simulator.');
    }
    if (adapter.breeze || adapter.generateSession || adapter.getHistoricalOneMinCandles) {
      throw new Error('Safety block: Cannot execute orders through a Breeze market-data client.');
    }
    if (!contract || !contract.instrumentToken) {
      throw new Error('Safety block: Cannot place entry order with incomplete contract selection.');
    }

    const lotSize = Number(contract.lotSize);
    if (!Number.isInteger(lotSize) || lotSize <= 0) {
      throw new Error(`Safety block: Invalid lot size (${contract.lotSize}) for ${contract.tradingSymbol}.`);
    }
    const numLots = Math.max(1, Number(lots) || 1);
    const qty = numLots * lotSize;
    const idempotencyKey = `${tradingDate}:${side}:${contract.instrumentToken}`;

    if (this.inFlightKeys.has(idempotencyKey) || this.store.hasExecutedTradeKey(idempotencyKey)) {
      this._log('STRATEGY', `Duplicate entry blocked by idempotency guard (${idempotencyKey}).`);
      return { duplicateBlocked: true, idempotencyKey };
    }

    // Also block if any trade key already exists for today's tradingDate
    const daily = this.store.getDaily();
    if (daily?.tradingDate === tradingDate && daily?.trade?.entryOrderId) {
      this._log('STRATEGY', `Duplicate entry blocked: order #${daily.trade.entryOrderId} already exists for ${tradingDate}.`);
      return { duplicateBlocked: true, idempotencyKey };
    }

    this.inFlightKeys.add(idempotencyKey);

    try {
      // Pre-check existing MegaBull orders to protect against duplicate submission after crash/retry
      const existing = await this._findMatchingExistingOrder(adapter, contract.instrumentToken, qty);
      if (existing) {
        this._log('ORDER', `Found existing MegaBull order #${existing.id} (${existing.status}); reconciling instead of placing duplicate.`);
        this.store.recordExecutedTradeKey(idempotencyKey);
        return await this._attachOrder(existing, contract, qty, lotSize, triggerPrice, targetPoints, stopLossPoints, idempotencyKey);
      }

      this._log('ORDER', `Submitting paper BUY MKT entry for ${contract.tradingSymbol} (qty=${qty}, trigger=₹${triggerPrice}).`);

      let entryOrder;
      try {
        entryOrder = await adapter.placeOrder({
          instrumentToken: contract.instrumentToken,
          qty,
          type: 'BUY',
          duration: 'MIS',
          orderType: 'MKT',
          price: 0,
        });
      } catch (placeErr) {
        // Uncertain status (network/timeout): reconcile with MegaBull before deciding
        this._log('ERROR', `Entry order request failed (${placeErr.message}); reconciling with MegaBull orders...`);
        const reconciled = await this._findMatchingExistingOrder(adapter, contract.instrumentToken, qty);
        if (reconciled) {
          this._log('ORDER', `Reconciliation found order #${reconciled.id} (${reconciled.status}) on MegaBull.`);
          this.store.recordExecutedTradeKey(idempotencyKey);
          return await this._attachOrder(reconciled, contract, qty, lotSize, triggerPrice, targetPoints, stopLossPoints, idempotencyKey);
        }
        throw placeErr;
      }

      this.store.recordExecutedTradeKey(idempotencyKey);
      return await this._attachOrder(entryOrder, contract, qty, lotSize, triggerPrice, targetPoints, stopLossPoints, idempotencyKey);
    } finally {
      this.inFlightKeys.delete(idempotencyKey);
    }
  }

  async _findMatchingExistingOrder(adapter, instrumentToken, qty) {
    try {
      const payload = await adapter.getOrders();
      const all = [...(payload?.open || []), ...(payload?.executed || [])];
      return all.find(
        (o) =>
          String(o.instrumentToken) === String(instrumentToken) &&
          o.type === 'BUY' &&
          Number(o.qty) === Number(qty) &&
          !isRejectedStatus(o.status)
      ) || null;
    } catch {
      return null;
    }
  }

  async _attachOrder(entryOrder, contract, qty, lotSize, triggerPrice, targetPoints, stopLossPoints, idempotencyKey) {
    const status = String(entryOrder.status || '').toUpperCase();

    if (isRejectedStatus(status)) {
      const reason = entryOrder.msg || entryOrder.message || `Order ${status}`;
      this._log('ERROR', `Entry order #${entryOrder.id} ${status}: ${reason}`);
      return {
        idempotencyKey,
        status: 'REJECTED',
        entryOrderId: entryOrder.id,
        entryOrderStatus: status,
        error: reason,
        qty,
        lotSize,
        triggerPrice,
      };
    }

    if (isPartialStatus(entryOrder)) {
      this._log('ORDER', `Entry order #${entryOrder.id} PARTIALLY FILLED (${entryOrder.filledQty || '?'}/${qty}); keeping ENTRY_PENDING until COMPLETE.`);
      const bracket = await this.bracketEngine.attachExistingEntry({
        instrumentToken: contract.instrumentToken,
        tradingSymbol: contract.tradingSymbol,
        qty,
        side: 'BUY',
        duration: 'MIS',
        entryOrderType: 'MKT',
        strategy: 'SAFE_OCO',
        slPoints: stopLossPoints,
        targetPoints,
      }, { ...entryOrder, status: 'PENDING' });
      this._watchedBracketId = bracket.id;
      return {
        idempotencyKey,
        status: 'PARTIAL',
        bracketId: bracket.id,
        entryOrderId: entryOrder.id,
        entryOrderStatus: status,
        filledQty: entryOrder.filledQty ?? null,
        qty,
        lotSize,
        triggerPrice,
      };
    }

    const bracket = await this.bracketEngine.attachExistingEntry({
      instrumentToken: contract.instrumentToken,
      tradingSymbol: contract.tradingSymbol,
      qty,
      side: 'BUY',
      duration: 'MIS',
      entryOrderType: 'MKT',
      strategy: 'SAFE_OCO',
      slPoints: stopLossPoints,
      targetPoints,
    }, entryOrder);

    this._watchedBracketId = bracket.id;

    if (bracket.status === 'ACTIVE_PROTECTED') {
      this._log('ORDER', `Entry order #${entryOrder.id} COMPLETE @ ₹${bracket.entryFillPrice}. Target=₹${bracket.target}, SL=₹${bracket.stopLoss}`);
    } else if (bracket.status === 'CLOSED_TARGET' || bracket.status === 'CLOSED_SL') {
      this._log('ORDER', `Entry #${entryOrder.id} filled @ ₹${bracket.entryFillPrice} and exited immediately (${bracket.status}) @ ₹${bracket.exitFillPrice}.`);
    } else {
      this._log('ORDER', `Entry order #${entryOrder.id} is ${status || 'PENDING'}; monitoring MegaBull status.`);
    }

    return {
      idempotencyKey,
      status: bracket.status,
      bracketId: bracket.id,
      entryOrderId: bracket.entryOrderId,
      entryOrderStatus: entryOrder.status,
      actualEntryPrice: bracket.entryFillPrice,
      qty,
      lotSize,
      triggerPrice,
      target: bracket.target,
      stopLoss: bracket.stopLoss,
      slOrderId: bracket.slOrderId,
      targetOrderId: bracket.targetOrderId,
      exitOrderId: bracket.exitOrderId,
      exitFillPrice: bracket.exitFillPrice,
      realizedPnl: bracket.realizedPnl,
    };
  }

  /**
   * Reattaches to an active bracket after a server restart using persisted trade metadata.
   */
  async recoverFromPersistedTrade(daily) {
    const trade = daily?.trade;
    if (!trade || !trade.entryOrderId) return null;

    if (trade.bracketId) {
      const existingBracket = this.bracketEngine.get(trade.bracketId);
      if (existingBracket) {
        this._watchedBracketId = existingBracket.id;
        return existingBracket;
      }
    }

    const contract = daily.triggeredSide === 'CE' ? daily.selection?.ce : daily.selection?.pe;
    if (!contract) return null;

    const adapter = this.adapterProvider();
    const payload = await adapter.getOrders();
    const all = [...(payload?.open || []), ...(payload?.executed || [])];
    const entryOrder = all.find((o) => String(o.id) === String(trade.entryOrderId));
    if (!entryOrder) return null;

    const cfg = this.store.getConfig();
    const bracket = await this.bracketEngine.attachExistingEntry({
      id: trade.bracketId || undefined,
      instrumentToken: contract.instrumentToken,
      tradingSymbol: contract.tradingSymbol,
      qty: trade.qty || contract.lotSize,
      side: 'BUY',
      duration: 'MIS',
      entryOrderType: 'MKT',
      strategy: 'SAFE_OCO',
      slPoints: cfg.stopLossPoints,
      targetPoints: cfg.targetPoints,
    }, entryOrder);
    this._watchedBracketId = bracket.id;
    return bracket;
  }

  async emergencyStop(daily) {
    const bracketId = daily?.trade?.bracketId || this._watchedBracketId;
    if (!bracketId) return null;
    const bracket = this.bracketEngine.get(bracketId);
    if (!bracket) return null;
    if (bracket.status === 'ACTIVE_PROTECTED') {
      this._log('ORDER', `Emergency stop: squaring off active bracket ${bracket.id} at MKT.`);
      return this.bracketEngine.squareOffBracket(bracket.id);
    }
    if (bracket.status === 'ENTRY_PENDING') {
      this._log('ORDER', `Emergency stop: cancelling pending entry bracket ${bracket.id}.`);
      return this.bracketEngine.cancelBracket(bracket.id);
    }
    return bracket;
  }
}
