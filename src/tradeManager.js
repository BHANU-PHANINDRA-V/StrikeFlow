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
    this._lastLoggedStatus = null;
    this._lastLoggedActivated = false;
    this._lastLoggedSl = null;
  }

  _setWatchedBracket(bracket) {
    this._watchedBracketId = bracket.id;
    this._lastForwardedStatus = null;
    this._lastLoggedStatus = bracket.status;
    this._lastLoggedActivated = Boolean(bracket.trailing?.activated);
    this._lastLoggedSl = bracket.stopLoss ?? null;
  }

  _log(category, msg, data = null) {
    this.onLog(category, `[${formatIstLogTime(this.nowProvider())}] ${msg}`, data);
  }

  /**
   * Handles BracketEngine updates for the active automated trade.
   */
  handleBracketUpdate(bracket) {
    if (!bracket || bracket.id !== this._watchedBracketId) return;
    const t = bracket.trailing;
    const statusKey = `${bracket.status}:${bracket.entryOrderId}:${bracket.entryFillPrice}:${bracket.slOrderId}:${bracket.targetOrderId}:${bracket.exitOrderId}:${bracket.exitFillPrice}:${bracket.stopLoss}:${t?.activated}:${t?.stepsApplied}:${t?.peakPrice}`;
    if (statusKey === this._lastForwardedStatus) return;
    this._lastForwardedStatus = statusKey;

    if (bracket.status === 'ACTIVE_PROTECTED') {
      if (this._lastLoggedStatus !== 'ACTIVE_PROTECTED') {
        const tgtLabel = bracket.target != null ? `₹${bracket.target}` : 'None (Trailing)';
        this._log('ORDER', `Entry order #${bracket.entryOrderId} filled at ₹${bracket.entryFillPrice}. Target=${tgtLabel}, SL=₹${bracket.stopLoss} armed.`, {
          bracketId: bracket.id,
          slOrderId: bracket.slOrderId,
          targetOrderId: bracket.targetOrderId,
        });
      }
      if (!this._lastLoggedActivated && t?.activated) {
        this._log('STRATEGY', `Trailing SL activated @ threshold ₹${t.activationPrice} (+₹${t.trailByPoints} per +₹${t.stepPoints}).`, {
          bracketId: bracket.id,
          activationPrice: t.activationPrice,
        });
        this._lastLoggedActivated = true;
      }
      if (this._lastLoggedSl !== null && bracket.stopLoss !== null && bracket.stopLoss !== this._lastLoggedSl) {
        this._log('ORDER', `Trailing SL updated ₹${this._lastLoggedSl} -> ₹${bracket.stopLoss} (Peak ₹${t?.peakPrice ?? bracket.lastLtp}).`, {
          bracketId: bracket.id,
          stopLoss: bracket.stopLoss,
          stepsApplied: t?.stepsApplied ?? 0,
        });
      }
      this._lastLoggedSl = bracket.stopLoss ?? null;
    } else if (bracket.status === 'CLOSED_TARGET' && this._lastLoggedStatus !== 'CLOSED_TARGET') {
      this._log('ORDER', `Target hit! Exit #${bracket.exitOrderId} @ ₹${bracket.exitFillPrice}. Realized P&L: ₹${bracket.realizedPnl}`, {
        bracketId: bracket.id,
        realizedPnl: bracket.realizedPnl,
      });
    } else if (bracket.status === 'CLOSED_SL' && this._lastLoggedStatus !== 'CLOSED_SL') {
      const label = t?.activated ? 'Trailing Stop-Loss' : 'Stop-Loss';
      this._log('ORDER', `${label} hit! Exit #${bracket.exitOrderId} @ ₹${bracket.exitFillPrice}. Realized P&L: ₹${bracket.realizedPnl}`, {
        bracketId: bracket.id,
        realizedPnl: bracket.realizedPnl,
      });
    } else if (bracket.status === 'ERROR' && this._lastLoggedStatus !== 'ERROR') {
      const lastEv = bracket.events?.[bracket.events.length - 1]?.message || 'Bracket error';
      this._log('ERROR', `Trade execution error: ${lastEv}`, { bracketId: bracket.id });
    }
    this._lastLoggedStatus = bracket.status;

    this.onTradeEvent({
      bracketId: bracket.id,
      bracketStatus: bracket.status,
      entryOrderId: bracket.entryOrderId,
      entryOrderStatus: bracket.status === 'ENTRY_PENDING' ? 'PENDING' : (bracket.entryFillPrice != null ? 'COMPLETE' : bracket.status),
      actualEntryPrice: bracket.entryFillPrice,
      qty: bracket.qty,
      target: bracket.target,
      initialStopLoss: bracket.initialStopLoss,
      stopLoss: bracket.stopLoss,
      trailing: bracket.trailing ? { ...bracket.trailing } : null,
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
    trailingStopLoss = null,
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
        return await this._attachOrder(existing, contract, qty, lotSize, triggerPrice, targetPoints, stopLossPoints, trailingStopLoss, idempotencyKey);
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
          return await this._attachOrder(reconciled, contract, qty, lotSize, triggerPrice, targetPoints, stopLossPoints, trailingStopLoss, idempotencyKey);
        }
        throw placeErr;
      }

      this.store.recordExecutedTradeKey(idempotencyKey);
      return await this._attachOrder(entryOrder, contract, qty, lotSize, triggerPrice, targetPoints, stopLossPoints, trailingStopLoss, idempotencyKey);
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

  async _attachOrder(entryOrder, contract, qty, lotSize, triggerPrice, targetPoints, stopLossPoints, trailingStopLoss, idempotencyKey) {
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
        trailingStopLoss,
      }, { ...entryOrder, status: 'PENDING' });
      this._setWatchedBracket(bracket);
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
      trailingStopLoss,
    }, entryOrder);

    this._setWatchedBracket(bracket);

    if (bracket.status === 'ACTIVE_PROTECTED') {
      const tgtText = bracket.target != null ? `₹${bracket.target}` : 'None (Trailing)';
      const tslText = bracket.trailing?.enabled
        ? `, TSL (+${bracket.trailing.trailByPoints}/+${bracket.trailing.stepPoints} from +${bracket.trailing.activationPoints})`
        : '';
      this._log('ORDER', `Entry order #${entryOrder.id} COMPLETE @ ₹${bracket.entryFillPrice}. Target=${tgtText}, SL=₹${bracket.stopLoss}${tslText}`);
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
      initialStopLoss: bracket.initialStopLoss,
      stopLoss: bracket.stopLoss,
      trailing: bracket.trailing ? { ...bracket.trailing } : null,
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
        this._setWatchedBracket(existingBracket);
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

    const existingSlOrder = trade.slOrderId
      ? all.find((o) => String(o.id) === String(trade.slOrderId) && !isRejectedStatus(o.status)) || null
      : null;
    const existingTgtOrder = trade.targetOrderId
      ? all.find((o) => String(o.id) === String(trade.targetOrderId) && !isRejectedStatus(o.status)) || null
      : null;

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
      trailingStopLoss: cfg.trailingStopLoss,
      persistedStopLoss: trade.stopLoss,
      persistedInitialStopLoss: trade.initialStopLoss,
      persistedTrailing: trade.trailing,
      persistedSlOrder: existingSlOrder,
      persistedTgtOrder: existingTgtOrder,
    }, entryOrder);
    this._setWatchedBracket(bracket);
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
