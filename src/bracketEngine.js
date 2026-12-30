/**
 * Bracket / OCO Execution Engine for MegaBull API.
 *
 * Since MegaBull's POST /api/order/buysell only supports single-leg MKT / LIMIT / SL orders,
 * this engine orchestrates the full Entry + Stop-Loss + Target workflow:
 *  - SAFE_OCO: Places Entry (MKT/LIMIT) -> once COMPLETE, places exchange SL order and
 *    monitors live LTP for Target; cancels SL & fires MKT exit when Target hits.
 *  - DUAL_OCO: Places Entry (MKT/LIMIT) -> once COMPLETE, places BOTH exchange SL and
 *    exchange Target LIMIT orders; cancels the sibling via bulk/cancel as soon as one fills.
 *  - ENTRY_ONLY: Places only the single entry order.
 */

export function validateBracketInput(input, currentLtp = null, lotSize = null) {
  const errors = [];
  const qty = Number(input.qty);
  const side = input.side;
  const duration = input.duration || 'MIS';
  const entryOrderType = input.entryOrderType || 'MKT';
  const strategy = input.strategy || 'SAFE_OCO';
  const entryPrice = input.entryPrice !== undefined && input.entryPrice !== '' ? Number(input.entryPrice) : null;
  const stopLoss = input.stopLoss !== undefined && input.stopLoss !== '' ? Number(input.stopLoss) : null;
  const target = input.target !== undefined && input.target !== '' ? Number(input.target) : null;
  const slPoints = input.slPoints !== undefined && input.slPoints !== null ? Number(input.slPoints) : null;
  const targetPoints = input.targetPoints !== undefined && input.targetPoints !== null ? Number(input.targetPoints) : null;

  if (!input.instrumentToken) errors.push('Instrument token is required.');
  if (!['BUY', 'SELL'].includes(side)) errors.push('Side must be BUY or SELL.');
  if (!['MIS', 'CNC'].includes(duration)) errors.push('Duration must be MIS or CNC.');
  if (!['MKT', 'LIMIT'].includes(entryOrderType)) errors.push('Entry orderType must be MKT or LIMIT.');
  if (!['SAFE_OCO', 'DUAL_OCO', 'ENTRY_ONLY'].includes(strategy)) errors.push('Invalid bracket strategy.');

  if (!Number.isInteger(qty) || qty <= 0) {
    errors.push('Quantity must be a positive integer.');
  } else if (qty >= 10000) {
    errors.push('MegaBull rejects quantities >= 10000.');
  } else if (lotSize && lotSize > 1 && qty % lotSize !== 0) {
    errors.push(`Quantity (${qty}) must be a multiple of lot size (${lotSize}).`);
  }

  if (entryOrderType === 'LIMIT' && (!entryPrice || entryPrice <= 0)) {
    errors.push('Entry price must be greater than 0 for a LIMIT entry.');
  }

  const refEntry = entryOrderType === 'LIMIT' ? entryPrice : currentLtp;

  if (strategy !== 'ENTRY_ONLY') {
    if (!stopLoss && !target && !slPoints && !targetPoints) {
      errors.push('Specify at least a Stop-Loss or a Target for bracket execution.');
    }
    if (stopLoss !== null && stopLoss <= 0) {
      errors.push('Stop-Loss trigger price must be greater than 0.');
    }
    if (target !== null && target <= 0) {
      errors.push('Target price must be greater than 0.');
    }
    if (slPoints !== null && slPoints <= 0) {
      errors.push('Stop-Loss points must be greater than 0.');
    }
    if (targetPoints !== null && targetPoints <= 0) {
      errors.push('Target points must be greater than 0.');
    }

    if (refEntry && refEntry > 0) {
      if (side === 'BUY') {
        if (stopLoss !== null && stopLoss >= refEntry) {
          errors.push(`For a BUY entry (~${refEntry}), Stop-Loss (${stopLoss}) must be BELOW entry price.`);
        }
        if (target !== null && target <= refEntry) {
          errors.push(`For a BUY entry (~${refEntry}), Target (${target}) must be ABOVE entry price.`);
        }
      } else {
        if (stopLoss !== null && stopLoss <= refEntry) {
          errors.push(`For a SELL entry (~${refEntry}), Stop-Loss (${stopLoss}) must be ABOVE entry price.`);
        }
        if (target !== null && target >= refEntry) {
          errors.push(`For a SELL entry (~${refEntry}), Target (${target}) must be BELOW entry price.`);
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    normalized: {
      instrumentToken: String(input.instrumentToken),
      tradingSymbol: input.tradingSymbol || String(input.instrumentToken),
      qty,
      side,
      duration,
      entryOrderType,
      strategy,
      entryPrice,
      stopLoss,
      target,
      slPoints,
      targetPoints,
    },
  };
}

export class BracketEngine {
  /**
   * @param {{ adapterProvider: () => object, onUpdate?: (bracket: object) => void }} options
   */
  constructor(options) {
    this.adapterProvider = options.adapterProvider;
    this.onUpdate = options.onUpdate || (() => {});
    this.brackets = new Map();
    this.timer = null;
    this.polling = false;
  }

  list() {
    return Array.from(this.brackets.values()).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id) {
    return this.brackets.get(id) || null;
  }

  _emit(bracket, eventMsg = null) {
    bracket.updatedAt = new Date().toISOString();
    if (eventMsg) {
      bracket.events.push({ time: bracket.updatedAt, message: eventMsg });
    }
    this.onUpdate({ ...bracket, events: [...bracket.events] });
  }

  async execute(input, lotSize = null) {
    const adapter = this.adapterProvider();
    let currentLtp = null;
    try {
      const ltpRes = await adapter.getLtp(input.instrumentToken);
      currentLtp = ltpRes?.ltp ?? null;
    } catch {
      currentLtp = null;
    }

    const check = validateBracketInput(input, currentLtp, lotSize);
    if (!check.valid) {
      const err = new Error(check.errors.join(' '));
      err.status = 400;
      err.validationErrors = check.errors;
      throw err;
    }

    const cfg = check.normalized;
    const id = `BRK-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
    const bracket = {
      id,
      ...cfg,
      mode: adapter.mode,
      status: 'PLACING_ENTRY',
      lastLtp: currentLtp,
      entryOrderId: null,
      entryFillPrice: null,
      slOrderId: null,
      targetOrderId: null,
      exitOrderId: null,
      exitFillPrice: null,
      realizedPnl: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      events: [],
    };

    this.brackets.set(id, bracket);
    this._emit(bracket, `Creating ${cfg.strategy} bracket for ${cfg.tradingSymbol} (${cfg.side} ${cfg.qty} @ ${cfg.entryOrderType === 'MKT' ? 'MKT' : cfg.entryPrice})`);

    try {
      const entryOrder = await adapter.placeOrder({
        instrumentToken: cfg.instrumentToken,
        qty: cfg.qty,
        type: cfg.side,
        duration: cfg.duration,
        orderType: cfg.entryOrderType,
        price: cfg.entryOrderType === 'LIMIT' ? cfg.entryPrice : 0,
      });

      bracket.entryOrderId = entryOrder.id;
      if (entryOrder.status === 'COMPLETE') {
        bracket.entryFillPrice = entryOrder.price;
        this._applyFillDerivedLevels(bracket);
        this._emit(bracket, `Entry order #${entryOrder.id} COMPLETE at ₹${entryOrder.price}`);
        await this._armExits(bracket, adapter);
      } else if (entryOrder.status === 'REJECTED' || entryOrder.status === 'FAILED' || entryOrder.status === 'CANCELLED') {
        bracket.status = 'ERROR';
        this._emit(bracket, `Entry order #${entryOrder.id} ${entryOrder.status}: ${entryOrder.msg || 'Rejected'}`);
      } else {
        bracket.status = 'ENTRY_PENDING';
        this._emit(bracket, `Entry order #${entryOrder.id} is ${entryOrder.status || 'PENDING'} (${cfg.entryOrderType} @ ₹${cfg.entryPrice || 'MKT'})`);
      }

      this._ensureLoop();
      return bracket;
    } catch (err) {
      bracket.status = 'ERROR';
      this._emit(bracket, `Entry failed: ${err.message}`);
      throw err;
    }
  }

  _applyFillDerivedLevels(bracket) {
    if (bracket.entryFillPrice == null) return;
    if (bracket.slPoints != null) {
      const sl = bracket.side === 'BUY'
        ? bracket.entryFillPrice - bracket.slPoints
        : bracket.entryFillPrice + bracket.slPoints;
      bracket.stopLoss = Math.max(0.05, Number(sl.toFixed(2)));
    }
    if (bracket.targetPoints != null) {
      const tgt = bracket.side === 'BUY'
        ? bracket.entryFillPrice + bracket.targetPoints
        : bracket.entryFillPrice - bracket.targetPoints;
      bracket.target = Math.max(0.05, Number(tgt.toFixed(2)));
    }
  }

  /**
   * Reattaches an existing filled or pending entry order (e.g. after server restart or reconciled order)
   * without placing a duplicate entry order.
   */
  async attachExistingEntry(cfg, entryOrder) {
    const adapter = this.adapterProvider();
    const id = cfg.id || `BRK-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
    const bracket = {
      id,
      instrumentToken: String(cfg.instrumentToken),
      tradingSymbol: cfg.tradingSymbol || String(cfg.instrumentToken),
      qty: Number(cfg.qty),
      side: cfg.side || 'BUY',
      duration: cfg.duration || 'MIS',
      entryOrderType: cfg.entryOrderType || 'MKT',
      strategy: cfg.strategy || 'SAFE_OCO',
      entryPrice: cfg.entryPrice ?? null,
      stopLoss: cfg.stopLoss ?? null,
      target: cfg.target ?? null,
      slPoints: cfg.slPoints ?? null,
      targetPoints: cfg.targetPoints ?? null,
      mode: adapter.mode,
      status: 'ENTRY_PENDING',
      lastLtp: null,
      entryOrderId: entryOrder.id,
      entryFillPrice: entryOrder.status === 'COMPLETE' ? entryOrder.price : null,
      slOrderId: null,
      targetOrderId: null,
      exitOrderId: null,
      exitFillPrice: null,
      realizedPnl: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      events: [],
    };
    this.brackets.set(id, bracket);
    if (entryOrder.status === 'COMPLETE') {
      this._applyFillDerivedLevels(bracket);
      this._emit(bracket, `Attached COMPLETE entry #${entryOrder.id} @ ₹${entryOrder.price}`);
      await this._armExits(bracket, adapter);
    } else {
      this._emit(bracket, `Attached ${entryOrder.status || 'PENDING'} entry #${entryOrder.id}`);
    }
    this._ensureLoop();
    return bracket;
  }

  async _armExits(bracket, adapter) {
    if (bracket.strategy === 'ENTRY_ONLY') {
      bracket.status = 'ENTRY_FILLED';
      this._emit(bracket, 'Single entry completed (ENTRY_ONLY mode).');
      return;
    }

    const exitSide = bracket.side === 'BUY' ? 'SELL' : 'BUY';

    // Check latest LTP before placing SL/Target so we don't fail SL trigger validation
    let ltp = bracket.lastLtp;
    try {
      const ltpRes = await adapter.getLtp(bracket.instrumentToken);
      ltp = ltpRes?.ltp ?? ltp;
      bracket.lastLtp = ltp;
    } catch {
      // keep existing
    }

    // Immediate Target check before placing SL
    if (bracket.target !== null && ltp !== null) {
      const targetAlreadyHit = bracket.side === 'BUY' ? ltp >= bracket.target : ltp <= bracket.target;
      if (targetAlreadyHit) {
        await this._triggerExitMarket(bracket, adapter, 'CLOSED_TARGET', `LTP ₹${ltp} already at/beyond target ₹${bracket.target}; exiting MKT.`);
        return;
      }
    }

    // Immediate SL check before placing SL order (MegaBull rejects SL if trigger already breached)
    if (bracket.stopLoss !== null && ltp !== null) {
      const slAlreadyHit = bracket.side === 'BUY' ? ltp <= bracket.stopLoss : ltp >= bracket.stopLoss;
      if (slAlreadyHit) {
        await this._triggerExitMarket(bracket, adapter, 'CLOSED_SL', `LTP ₹${ltp} already breached SL ₹${bracket.stopLoss}; exiting MKT.`);
        return;
      }
    }

    // Place Stop-Loss order on MegaBull
    if (bracket.stopLoss !== null) {
      try {
        const slOrder = await adapter.placeOrder({
          instrumentToken: bracket.instrumentToken,
          qty: bracket.qty,
          type: exitSide,
          duration: bracket.duration,
          orderType: 'SL',
          price: 0,
          triggerPrice: bracket.stopLoss,
        });
        bracket.slOrderId = slOrder.id;
        this._emit(bracket, `Stop-Loss order #${slOrder.id} armed (${exitSide} SL @ ₹${bracket.stopLoss}) [${slOrder.status}]`);
        if (slOrder.status === 'COMPLETE') {
          bracket.exitOrderId = slOrder.id;
          bracket.exitFillPrice = slOrder.price;
          bracket.realizedPnl = this._calcPnl(bracket);
          bracket.status = 'CLOSED_SL';
          this._emit(bracket, `Stop-Loss #${slOrder.id} filled immediately at ₹${slOrder.price}`);
          return;
        }
      } catch (err) {
        this._emit(bracket, `Warning: Could not place exchange SL order (${err.message}). Keeping LTP watch active.`);
      }
    }

    // In DUAL_OCO mode, also place exchange LIMIT target order
    if (bracket.strategy === 'DUAL_OCO' && bracket.target !== null) {
      try {
        const tgtOrder = await adapter.placeOrder({
          instrumentToken: bracket.instrumentToken,
          qty: bracket.qty,
          type: exitSide,
          duration: bracket.duration,
          orderType: 'LIMIT',
          price: bracket.target,
        });
        bracket.targetOrderId = tgtOrder.id;
        this._emit(bracket, `Target order #${tgtOrder.id} armed (${exitSide} LIMIT @ ₹${bracket.target}) [${tgtOrder.status}]`);
        if (tgtOrder.status === 'COMPLETE') {
          if (bracket.slOrderId) {
            await this._safeCancel(adapter, [bracket.slOrderId], bracket, 'Cancelled sibling SL order');
          }
          bracket.exitOrderId = tgtOrder.id;
          bracket.exitFillPrice = tgtOrder.price;
          bracket.realizedPnl = this._calcPnl(bracket);
          bracket.status = 'CLOSED_TARGET';
          this._emit(bracket, `Target #${tgtOrder.id} filled immediately at ₹${tgtOrder.price}`);
          return;
        }
      } catch (err) {
        this._emit(bracket, `Dual Target LIMIT placement failed (${err.message}); falling back to LTP watch for target.`);
      }
    }

    bracket.status = 'ACTIVE_PROTECTED';
    this._emit(bracket, 'Bracket active & monitored (OCO protection armed).');
  }

  _calcPnl(bracket) {
    if (bracket.entryFillPrice == null || bracket.exitFillPrice == null) return null;
    const diff = bracket.side === 'BUY'
      ? bracket.exitFillPrice - bracket.entryFillPrice
      : bracket.entryFillPrice - bracket.exitFillPrice;
    return Number((diff * bracket.qty).toFixed(2));
  }

  async _safeCancel(adapter, ids, bracket, reason) {
    if (!ids.length) return [];
    try {
      const res = await adapter.bulkCancelOrders(ids);
      this._emit(bracket, `${reason}: ${JSON.stringify(res)}`);
      return Array.isArray(res) ? res : [];
    } catch (err) {
      this._emit(bracket, `Cancel attempt failed (${err.message})`);
      return [];
    }
  }

  async _triggerExitMarket(bracket, adapter, finalStatus, reason) {
    bracket.status = 'EXITING';
    this._emit(bracket, reason);

    const pendingToCancel = [bracket.slOrderId, bracket.targetOrderId].filter(Boolean);
    if (pendingToCancel.length) {
      const cancelResults = await this._safeCancel(adapter, pendingToCancel, bracket, 'OCO cancelled pending leg(s)');
      const anyFailed = cancelResults.some((r) => r.status === 'FAILED');
      if (anyFailed) {
        // Re-check order status in case SL or Target filled right before cancel arrived
        try {
          const ordersPayload = await adapter.getOrders();
          const all = [...(ordersPayload.open || []), ...(ordersPayload.executed || [])];
          const filledSl = bracket.slOrderId ? all.find((o) => String(o.id) === String(bracket.slOrderId) && o.status === 'COMPLETE') : null;
          const filledTgt = bracket.targetOrderId ? all.find((o) => String(o.id) === String(bracket.targetOrderId) && o.status === 'COMPLETE') : null;
          if (filledSl || filledTgt) {
            const filled = filledSl || filledTgt;
            bracket.exitOrderId = filled.id;
            bracket.exitFillPrice = filled.price;
            bracket.realizedPnl = this._calcPnl(bracket);
            bracket.status = filledSl ? 'CLOSED_SL' : 'CLOSED_TARGET';
            this._emit(bracket, `Order #${filled.id} already COMPLETE @ ₹${filled.price} before cancel; skipped duplicate MKT exit. P&L: ₹${bracket.realizedPnl}`);
            return;
          }
        } catch {
          // fall through to MKT exit if order lookup fails
        }
      }
    }

    const exitSide = bracket.side === 'BUY' ? 'SELL' : 'BUY';
    try {
      const exitOrder = await adapter.placeOrder({
        instrumentToken: bracket.instrumentToken,
        qty: bracket.qty,
        type: exitSide,
        duration: bracket.duration,
        orderType: 'MKT',
        price: 0,
      });
      bracket.exitOrderId = exitOrder.id;
      bracket.exitFillPrice = exitOrder.price;
      bracket.realizedPnl = this._calcPnl(bracket);
      bracket.status = finalStatus;
      this._emit(bracket, `Exit MKT order #${exitOrder.id} COMPLETE @ ₹${exitOrder.price}. Est. P&L: ₹${bracket.realizedPnl}`);
    } catch (err) {
      bracket.status = 'ERROR';
      this._emit(bracket, `Exit order failed: ${err.message}`);
    }
  }

  async cancelBracket(id) {
    const bracket = this.brackets.get(id);
    if (!bracket) throw Object.assign(new Error('Bracket not found'), { status: 404 });
    const adapter = this.adapterProvider();

    const toCancel = [];
    if (bracket.status === 'ENTRY_PENDING' && bracket.entryOrderId) toCancel.push(bracket.entryOrderId);
    if (bracket.slOrderId) toCancel.push(bracket.slOrderId);
    if (bracket.targetOrderId) toCancel.push(bracket.targetOrderId);

    if (toCancel.length) {
      await this._safeCancel(adapter, toCancel, bracket, 'User cancelled bracket orders');
    }
    bracket.status = 'CANCELLED';
    this._emit(bracket, 'Bracket cancelled by user.');
    return bracket;
  }

  async squareOffBracket(id) {
    const bracket = this.brackets.get(id);
    if (!bracket) throw Object.assign(new Error('Bracket not found'), { status: 404 });
    if (bracket.status !== 'ACTIVE_PROTECTED') {
      throw Object.assign(new Error(`Cannot square off bracket in status ${bracket.status}`), { status: 400 });
    }
    const adapter = this.adapterProvider();
    await this._triggerExitMarket(bracket, adapter, 'CLOSED_MANUAL', 'Manual square-off requested by user.');
    return bracket;
  }

  _hasActiveBrackets() {
    for (const b of this.brackets.values()) {
      if (b.status === 'ENTRY_PENDING' || b.status === 'ACTIVE_PROTECTED') return true;
    }
    return false;
  }

  _ensureLoop() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.pollOnce().catch(() => {});
    }, 1500);
  }

  stopLoop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async pollOnce({ skipTick = false } = {}) {
    if (this.polling) return;
    if (!this._hasActiveBrackets()) {
      this.stopLoop();
      return;
    }
    this.polling = true;
    try {
      const adapter = this.adapterProvider();
      if (!skipTick && adapter.tickIfMock) adapter.tickIfMock();

      const ordersPayload = await adapter.getOrders();
      const allOrders = [...(ordersPayload.open || []), ...(ordersPayload.executed || [])];
      const byId = new Map(allOrders.map((o) => [String(o.id), o]));

      for (const bracket of this.brackets.values()) {
        if (bracket.status === 'ENTRY_PENDING') {
          const entryOrder = byId.get(String(bracket.entryOrderId));
          if (entryOrder && entryOrder.status === 'COMPLETE') {
            bracket.entryFillPrice = entryOrder.price;
            this._applyFillDerivedLevels(bracket);
            this._emit(bracket, `Entry order #${entryOrder.id} filled @ ₹${entryOrder.price}`);
            await this._armExits(bracket, adapter);
          } else if (entryOrder && (entryOrder.status === 'CANCELLED' || entryOrder.status === 'FAILED' || entryOrder.status === 'REJECTED')) {
            bracket.status = entryOrder.status === 'CANCELLED' ? 'CANCELLED' : 'ERROR';
            this._emit(bracket, `Entry order #${entryOrder.id} became ${entryOrder.status}.`);
          }
        } else if (bracket.status === 'ACTIVE_PROTECTED') {
          // Check if exchange SL or Target filled
          const slOrder = bracket.slOrderId ? byId.get(String(bracket.slOrderId)) : null;
          const tgtOrder = bracket.targetOrderId ? byId.get(String(bracket.targetOrderId)) : null;

          if (slOrder && (slOrder.status === 'CANCELLED' || slOrder.status === 'FAILED')) {
            this._emit(bracket, `Exchange SL #${slOrder.id} became ${slOrder.status}; falling back to LTP SL watch.`);
            bracket.slOrderId = null;
          }
          if (tgtOrder && (tgtOrder.status === 'CANCELLED' || tgtOrder.status === 'FAILED')) {
            this._emit(bracket, `Exchange Target #${tgtOrder.id} became ${tgtOrder.status}; falling back to LTP Target watch.`);
            bracket.targetOrderId = null;
          }

          if (slOrder && slOrder.status === 'COMPLETE') {
            if (bracket.targetOrderId) {
              await this._safeCancel(adapter, [bracket.targetOrderId], bracket, 'OCO cancelled Target after SL fill');
            }
            bracket.exitOrderId = slOrder.id;
            bracket.exitFillPrice = slOrder.price;
            bracket.realizedPnl = this._calcPnl(bracket);
            bracket.status = 'CLOSED_SL';
            this._emit(bracket, `Stop-Loss #${slOrder.id} triggered & COMPLETE @ ₹${slOrder.price}. P&L: ₹${bracket.realizedPnl}`);
            continue;
          }

          if (tgtOrder && tgtOrder.status === 'COMPLETE') {
            if (bracket.slOrderId) {
              await this._safeCancel(adapter, [bracket.slOrderId], bracket, 'OCO cancelled SL after Target fill');
            }
            bracket.exitOrderId = tgtOrder.id;
            bracket.exitFillPrice = tgtOrder.price;
            bracket.realizedPnl = this._calcPnl(bracket);
            bracket.status = 'CLOSED_TARGET';
            this._emit(bracket, `Target #${tgtOrder.id} filled COMPLETE @ ₹${tgtOrder.price}. P&L: ₹${bracket.realizedPnl}`);
            continue;
          }

          // Check live LTP for watched Target / watched SL fallback
          try {
            const ltpRes = await adapter.getLtp(bracket.instrumentToken);
            const ltp = ltpRes?.ltp;
            if (ltp !== undefined && ltp !== null) {
              bracket.lastLtp = ltp;
              const targetHit = bracket.target !== null && (bracket.side === 'BUY' ? ltp >= bracket.target : ltp <= bracket.target);
              const slHit = bracket.stopLoss !== null && (bracket.side === 'BUY' ? ltp <= bracket.stopLoss : ltp >= bracket.stopLoss);

              if (targetHit) {
                await this._triggerExitMarket(bracket, adapter, 'CLOSED_TARGET', `Target ₹${bracket.target} reached (LTP ₹${ltp}); exiting in MegaBull.`);
              } else if (slHit) {
                await this._triggerExitMarket(bracket, adapter, 'CLOSED_SL', `Stop-Loss ₹${bracket.stopLoss} reached (LTP ₹${ltp}); exiting in MegaBull.`);
              } else {
                this._emit(bracket);
              }
            }
          } catch {
            // ignore transient ltp error
          }
        }
      }
    } finally {
      this.polling = false;
    }
  }
}
