/**
 * Bracket / OCO Execution Engine for MegaBull API.
 *
 * Since MegaBull's POST /api/order/buysell only supports single-leg MKT / LIMIT / SL orders,
 * this engine orchestrates the full Entry + Stop-Loss + Target workflow:
 *  - SAFE_OCO: Places Entry (MKT/LIMIT) -> once COMPLETE, places exchange SL order and
 *    monitors live LTP for Target / Trailing Stop-Loss; cancels SL & fires MKT exit when hit.
 *  - DUAL_OCO: Places Entry (MKT/LIMIT) -> once COMPLETE, places BOTH exchange SL and
 *    exchange Target LIMIT orders; cancels the sibling via bulk/cancel as soon as one fills.
 *  - ENTRY_ONLY: Places only the single entry order.
 */

export const DEFAULT_TRAILING_CONFIG = Object.freeze({
  enabled: false,
  activationPoints: 2,
  stepPoints: 1,
  trailByPoints: 0.25,
});

function parseOptionalNumber(val, fallback = null) {
  if (val === undefined || val === null || val === '') return fallback;
  return Number(val);
}

export function normalizeTrailingConfig(raw = null) {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_TRAILING_CONFIG };
  }
  return {
    enabled: Boolean(raw.enabled),
    activationPoints: parseOptionalNumber(raw.activationPoints, DEFAULT_TRAILING_CONFIG.activationPoints),
    stepPoints: parseOptionalNumber(raw.stepPoints, DEFAULT_TRAILING_CONFIG.stepPoints),
    trailByPoints: parseOptionalNumber(raw.trailByPoints, DEFAULT_TRAILING_CONFIG.trailByPoints),
  };
}

function buildTrailingRuntime(cfg, persisted = null) {
  const norm = normalizeTrailingConfig(cfg);
  if (persisted && typeof persisted === 'object') {
    return {
      ...norm,
      activated: Boolean(persisted.activated),
      activationPrice: persisted.activationPrice ?? null,
      peakPrice: persisted.peakPrice ?? null,
      stepsApplied: Number(persisted.stepsApplied || 0),
      lastUpdatedAt: persisted.lastUpdatedAt ?? null,
    };
  }
  return {
    ...norm,
    activated: false,
    activationPrice: null,
    peakPrice: null,
    stepsApplied: 0,
    lastUpdatedAt: null,
  };
}

export function validateBracketInput(input, currentLtp = null, lotSize = null) {
  const errors = [];
  const qty = Number(input.qty);
  const side = input.side;
  const duration = input.duration || 'MIS';
  const entryOrderType = input.entryOrderType || 'MKT';
  const strategy = input.strategy || 'SAFE_OCO';
  const entryPrice = input.entryPrice !== undefined && input.entryPrice !== '' && input.entryPrice !== null ? Number(input.entryPrice) : null;
  const stopLoss = input.stopLoss !== undefined && input.stopLoss !== '' && input.stopLoss !== null ? Number(input.stopLoss) : null;
  const target = input.target !== undefined && input.target !== '' && input.target !== null ? Number(input.target) : null;
  const slPoints = input.slPoints !== undefined && input.slPoints !== null && input.slPoints !== '' ? Number(input.slPoints) : null;
  const targetPoints = input.targetPoints !== undefined && input.targetPoints !== null && input.targetPoints !== '' ? Number(input.targetPoints) : null;
  const trailingStopLoss = normalizeTrailingConfig(input.trailingStopLoss);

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
    if (stopLoss !== null && (!Number.isFinite(stopLoss) || stopLoss <= 0)) {
      errors.push('Stop-Loss trigger price must be greater than 0.');
    }
    if (target !== null && (!Number.isFinite(target) || target <= 0)) {
      errors.push('Target price must be greater than 0.');
    }
    if (slPoints !== null && (!Number.isFinite(slPoints) || slPoints <= 0)) {
      errors.push('Stop-Loss points must be greater than 0.');
    }
    if (targetPoints !== null && (!Number.isFinite(targetPoints) || targetPoints <= 0)) {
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

    if (trailingStopLoss.enabled) {
      if (stopLoss === null && slPoints === null) {
        errors.push('Stop-Loss is required when Trailing Stop-Loss is enabled.');
      }
      if (!Number.isFinite(trailingStopLoss.activationPoints) || trailingStopLoss.activationPoints < 0) {
        errors.push('Trailing activation points must be 0 or greater.');
      }
      if (!Number.isFinite(trailingStopLoss.stepPoints) || trailingStopLoss.stepPoints <= 0) {
        errors.push('Trailing step points (X) must be greater than 0.');
      }
      if (!Number.isFinite(trailingStopLoss.trailByPoints) || trailingStopLoss.trailByPoints <= 0) {
        errors.push('Trailing SL increment (Y) must be greater than 0.');
      }
    }
  } else if (trailingStopLoss.enabled) {
    errors.push('Trailing Stop-Loss cannot be used in ENTRY_ONLY mode.');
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
      trailingStopLoss,
    },
  };
}

export class BracketEngine {
  /**
   * @param {{
   *   adapterProvider: () => object,
   *   onUpdate?: (bracket: object) => void,
   *   pollIntervalMs?: number,
   *   mockTickIntervalMs?: number,
   * }} options
   */
  constructor(options) {
    this.adapterProvider = options.adapterProvider;
    this.onUpdate = options.onUpdate || (() => {});
    this.pollIntervalMs = Math.max(50, Number(options.pollIntervalMs || process.env.BRACKET_POLL_MS || 200));
    this.mockTickIntervalMs = Math.max(200, Number(options.mockTickIntervalMs || 1500));
    this.brackets = new Map();
    this.timer = null;
    this.polling = false;
    this._loopActive = false;
    this._lastMockTickAt = 0;
    this._syncState = new WeakMap();
  }

  _getSyncState(bracket) {
    let s = this._syncState.get(bracket);
    if (!s) {
      s = { syncing: false, pending: false, syncedSl: null, promise: null };
      this._syncState.set(bracket, s);
    }
    return s;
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
      if (bracket.events.length > 100) {
        bracket.events.splice(0, bracket.events.length - 100);
      }
    }
    this.onUpdate({
      ...bracket,
      trailing: bracket.trailing ? { ...bracket.trailing } : null,
      events: [...bracket.events],
    });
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
      initialStopLoss: cfg.stopLoss,
      trailing: buildTrailingRuntime(cfg.trailingStopLoss),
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
    const trailNote = bracket.trailing.enabled
      ? ` [Trailing SL: +${bracket.trailing.trailByPoints} per +${bracket.trailing.stepPoints} from entry ${bracket.side === 'BUY' ? '+' : '-'}${bracket.trailing.activationPoints}]`
      : '';
    this._emit(bracket, `Creating ${cfg.strategy} bracket for ${cfg.tradingSymbol} (${cfg.side} ${cfg.qty} @ ${cfg.entryOrderType === 'MKT' ? 'MKT' : cfg.entryPrice})${trailNote}`);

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

  _applyFillDerivedLevels(bracket, { preserveExistingStopLoss = false } = {}) {
    if (bracket.entryFillPrice == null) return;
    const isBuy = bracket.side === 'BUY';

    if (!preserveExistingStopLoss) {
      if (bracket.slPoints != null) {
        const sl = isBuy
          ? bracket.entryFillPrice - bracket.slPoints
          : bracket.entryFillPrice + bracket.slPoints;
        bracket.stopLoss = Math.max(0.05, Number(sl.toFixed(2)));
      }
      if (bracket.stopLoss != null && bracket.initialStopLoss == null) {
        bracket.initialStopLoss = bracket.stopLoss;
      }
    } else if (bracket.initialStopLoss == null && bracket.stopLoss != null) {
      bracket.initialStopLoss = bracket.stopLoss;
    }

    if (bracket.targetPoints != null) {
      const tgt = isBuy
        ? bracket.entryFillPrice + bracket.targetPoints
        : bracket.entryFillPrice - bracket.targetPoints;
      bracket.target = Math.max(0.05, Number(tgt.toFixed(2)));
    }

    if (bracket.trailing?.enabled && bracket.initialStopLoss != null) {
      if (bracket.trailing.activationPrice == null) {
        bracket.trailing.activationPrice = Math.max(
          0.05,
          Number((isBuy
            ? bracket.entryFillPrice + bracket.trailing.activationPoints
            : bracket.entryFillPrice - bracket.trailing.activationPoints).toFixed(2))
        );
      }
      if (bracket.trailing.peakPrice == null) {
        bracket.trailing.peakPrice = bracket.entryFillPrice;
      }
      if (bracket.trailing.activationPoints === 0) {
        bracket.trailing.activated = true;
      }
    }
  }

  /**
   * Reattaches an existing filled or pending entry order (e.g. after server restart or reconciled order)
   * without placing a duplicate entry order.
   */
  async attachExistingEntry(cfg, entryOrder) {
    const adapter = this.adapterProvider();
    const id = cfg.id || `BRK-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 5).toUpperCase()}`;
    const trailingStopLoss = normalizeTrailingConfig(cfg.trailingStopLoss);
    const hasPersistedSl = cfg.persistedStopLoss !== undefined && cfg.persistedStopLoss !== null;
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
      stopLoss: hasPersistedSl ? Number(cfg.persistedStopLoss) : (cfg.stopLoss ?? null),
      initialStopLoss: cfg.persistedInitialStopLoss ?? cfg.stopLoss ?? null,
      target: cfg.target ?? null,
      slPoints: cfg.slPoints ?? null,
      targetPoints: cfg.targetPoints ?? null,
      trailingStopLoss,
      trailing: buildTrailingRuntime(trailingStopLoss, cfg.persistedTrailing),
      mode: adapter.mode,
      status: 'ENTRY_PENDING',
      lastLtp: null,
      entryOrderId: entryOrder.id,
      entryFillPrice: entryOrder.status === 'COMPLETE' ? entryOrder.price : null,
      slOrderId: cfg.persistedSlOrder?.id ?? null,
      targetOrderId: cfg.persistedTgtOrder?.id ?? null,
      exitOrderId: null,
      exitFillPrice: null,
      realizedPnl: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      events: [],
    };
    if (cfg.persistedSlOrder?.status === 'PENDING' && cfg.persistedSlOrder.triggerPrice != null) {
      this._getSyncState(bracket).syncedSl = Number(cfg.persistedSlOrder.triggerPrice);
    }
    this.brackets.set(id, bracket);
    if (entryOrder.status === 'COMPLETE') {
      this._applyFillDerivedLevels(bracket, { preserveExistingStopLoss: hasPersistedSl });
      this._emit(bracket, `Attached COMPLETE entry #${entryOrder.id} @ ₹${entryOrder.price}`);
      if (cfg.persistedSlOrder?.status === 'COMPLETE') {
        bracket.exitOrderId = cfg.persistedSlOrder.id;
        bracket.exitFillPrice = cfg.persistedSlOrder.price;
        bracket.realizedPnl = this._calcPnl(bracket);
        bracket.status = 'CLOSED_SL';
        this._emit(bracket, `Recovered already-filled SL #${cfg.persistedSlOrder.id} @ ₹${cfg.persistedSlOrder.price}`);
      } else if (cfg.persistedTgtOrder?.status === 'COMPLETE') {
        bracket.exitOrderId = cfg.persistedTgtOrder.id;
        bracket.exitFillPrice = cfg.persistedTgtOrder.price;
        bracket.realizedPnl = this._calcPnl(bracket);
        bracket.status = 'CLOSED_TARGET';
        this._emit(bracket, `Recovered already-filled Target #${cfg.persistedTgtOrder.id} @ ₹${cfg.persistedTgtOrder.price}`);
      } else {
        await this._armExits(bracket, adapter);
      }
    } else {
      this._emit(bracket, `Attached ${entryOrder.status || 'PENDING'} entry #${entryOrder.id}`);
    }
    this._ensureLoop();
    return bracket;
  }

  /**
   * Synchronously evaluates the Trailing Stop-Loss rules for a given LTP.
   * Rules:
   *  - Remains inactive until LTP crosses entry +/- activationPoints (default +2).
   *  - Until activated, initial Stop-Loss works unchanged.
   *  - Once activated, every `stepPoints` (X) favorable move beyond activation price
   *    advances SL monotonically by `trailByPoints` (Y).
   * @returns {boolean} true if stopLoss changed
   */
  _evaluateTrailingStopLoss(bracket, ltp) {
    const tr = bracket.trailing;
    if (!tr || !tr.enabled || bracket.initialStopLoss == null || bracket.entryFillPrice == null) {
      return false;
    }
    const price = Number(ltp);
    if (!Number.isFinite(price) || price <= 0) return false;

    const isBuy = bracket.side === 'BUY';
    if (tr.activationPrice == null) {
      tr.activationPrice = Math.max(
        0.05,
        Number((isBuy
          ? bracket.entryFillPrice + tr.activationPoints
          : bracket.entryFillPrice - tr.activationPoints).toFixed(2))
      );
    }
    if (tr.peakPrice == null) {
      tr.peakPrice = bracket.entryFillPrice;
    }

    if (isBuy ? price > tr.peakPrice : price < tr.peakPrice) {
      tr.peakPrice = price;
    }

    if (!tr.activated) {
      const crossed = isBuy ? price >= tr.activationPrice : price <= tr.activationPrice;
      if (!crossed) {
        return false;
      }
      tr.activated = true;
      tr.lastUpdatedAt = new Date().toISOString();
      this._emit(
        bracket,
        `Trailing SL activated @ LTP ₹${price} (threshold ₹${tr.activationPrice}; +₹${tr.trailByPoints} per +₹${tr.stepPoints})`
      );
    }

    const moveFromActivation = isBuy
      ? tr.peakPrice - tr.activationPrice
      : tr.activationPrice - tr.peakPrice;

    if (moveFromActivation <= 0) return false;

    const steps = Math.floor((moveFromActivation + 1e-9) / tr.stepPoints);
    if (steps <= tr.stepsApplied) return false;

    const candidateSl = isBuy
      ? Math.max(0.05, Number((bracket.initialStopLoss + steps * tr.trailByPoints).toFixed(2)))
      : Math.max(0.05, Number((bracket.initialStopLoss - steps * tr.trailByPoints).toFixed(2)));

    const isImproved = isBuy ? candidateSl > bracket.stopLoss : candidateSl < bracket.stopLoss;
    if (!isImproved) {
      tr.stepsApplied = steps;
      return false;
    }

    const prevSl = bracket.stopLoss;
    bracket.stopLoss = candidateSl;
    tr.stepsApplied = steps;
    tr.lastUpdatedAt = new Date().toISOString();
    this._emit(
      bracket,
      `Trailing SL updated ₹${prevSl} -> ₹${candidateSl} (LTP ₹${price}, peak ₹${tr.peakPrice}, step #${steps})`
    );
    return true;
  }

  _syncExchangeSl(bracket, adapter) {
    if (!bracket.slOrderId || bracket.status !== 'ACTIVE_PROTECTED') return null;
    if (typeof adapter.modifyOrder !== 'function') return null;

    const sync = this._getSyncState(bracket);
    if (sync.syncing) {
      sync.pending = true;
      return sync.promise;
    }

    sync.syncing = true;
    sync.promise = (async () => {
      try {
        while (bracket.status === 'ACTIVE_PROTECTED' && bracket.slOrderId) {
          sync.pending = false;
          const targetSl = bracket.stopLoss;
          if (targetSl == null || sync.syncedSl === targetSl) break;

          const exitSide = bracket.side === 'BUY' ? 'SELL' : 'BUY';
          try {
            const mod = await adapter.modifyOrder(bracket.slOrderId, {
              instrumentToken: bracket.instrumentToken,
              qty: bracket.qty,
              type: exitSide,
              duration: bracket.duration,
              orderType: 'SL',
              price: 0,
              triggerPrice: targetSl,
            });
            sync.syncedSl = targetSl;
            if (mod && mod.status === 'COMPLETE' && bracket.status === 'ACTIVE_PROTECTED') {
              if (bracket.targetOrderId) {
                await this._safeCancel(adapter, [bracket.targetOrderId], bracket, 'OCO cancelled Target after SL fill');
              }
              bracket.exitOrderId = mod.id;
              bracket.exitFillPrice = mod.price;
              bracket.realizedPnl = this._calcPnl(bracket);
              bracket.status = 'CLOSED_SL';
              this._emit(bracket, `Trailing Stop-Loss #${mod.id} triggered @ ₹${mod.price}. P&L: ₹${bracket.realizedPnl}`);
              break;
            }
          } catch (err) {
            try {
              const ordersPayload = await adapter.getOrders();
              const all = [...(ordersPayload.open || []), ...(ordersPayload.executed || [])];
              const slOrder = all.find((o) => String(o.id) === String(bracket.slOrderId));
              if (slOrder && slOrder.status === 'COMPLETE' && bracket.status === 'ACTIVE_PROTECTED') {
                if (bracket.targetOrderId) {
                  await this._safeCancel(adapter, [bracket.targetOrderId], bracket, 'OCO cancelled Target after SL fill');
                }
                bracket.exitOrderId = slOrder.id;
                bracket.exitFillPrice = slOrder.price;
                bracket.realizedPnl = this._calcPnl(bracket);
                bracket.status = 'CLOSED_SL';
                this._emit(bracket, `Stop-Loss #${slOrder.id} already COMPLETE @ ₹${slOrder.price}. P&L: ₹${bracket.realizedPnl}`);
                break;
              }
            } catch {
              // ignore order lookup failure
            }
            this._emit(bracket, `SL modify to ₹${targetSl} deferred (${err.message}); local fast SL watch active.`);
            break;
          }

          if (!sync.pending && sync.syncedSl === bracket.stopLoss) break;
        }
      } finally {
        sync.syncing = false;
        sync.promise = null;
      }
    })();

    return sync.promise;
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

    if (ltp !== null && bracket.trailing?.enabled) {
      this._evaluateTrailingStopLoss(bracket, ltp);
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

    // Place or reattach Stop-Loss order on MegaBull
    if (bracket.stopLoss !== null) {
      if (bracket.slOrderId) {
        const sync = this._getSyncState(bracket);
        this._emit(bracket, `Reattached pending SL order #${bracket.slOrderId} (target ₹${bracket.stopLoss})`);
        if (sync.syncedSl !== bracket.stopLoss && typeof adapter.modifyOrder === 'function') {
          try {
            await adapter.modifyOrder(bracket.slOrderId, {
              instrumentToken: bracket.instrumentToken,
              qty: bracket.qty,
              type: exitSide,
              duration: bracket.duration,
              orderType: 'SL',
              price: 0,
              triggerPrice: bracket.stopLoss,
            });
            sync.syncedSl = bracket.stopLoss;
          } catch (err) {
            this._emit(bracket, `Reattached SL modify to ₹${bracket.stopLoss} skipped (${err.message}); local watch active.`);
          }
        }
      } else {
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
          this._getSyncState(bracket).syncedSl = bracket.stopLoss;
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
    }

    // In DUAL_OCO mode, also place exchange LIMIT target order (if not already reattached)
    if (bracket.strategy === 'DUAL_OCO' && bracket.target !== null && !bracket.targetOrderId) {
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
    if (bracket.status !== 'ACTIVE_PROTECTED') return;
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

  _scheduleNextPoll() {
    if (!this._loopActive || !this._hasActiveBrackets()) {
      this._loopActive = false;
      this.timer = null;
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(async () => {
      this.timer = null;
      try {
        await this.pollOnce();
      } catch {
        // ignore loop errors
      }
      if (this._loopActive) {
        this._scheduleNextPoll();
      }
    }, this.pollIntervalMs);
  }

  _ensureLoop() {
    if (!this._hasActiveBrackets()) return;
    this._loopActive = true;
    this._scheduleNextPoll();
  }

  stopLoop() {
    this._loopActive = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  async _evaluateLtpForBracket(bracket, ltp, adapter, { awaitSlSync = false } = {}) {
    if (bracket.status !== 'ACTIVE_PROTECTED') return;
    if (ltp === undefined || ltp === null || !Number.isFinite(Number(ltp)) || Number(ltp) <= 0) return;

    const price = Number(ltp);
    const tr = bracket.trailing;
    const wasActivated = Boolean(tr?.activated);
    const prevLtp = bracket.lastLtp;
    bracket.lastLtp = price;

    const slChanged = this._evaluateTrailingStopLoss(bracket, price);
    const justActivated = !wasActivated && Boolean(tr?.activated);
    const targetHit = bracket.target !== null && (bracket.side === 'BUY' ? price >= bracket.target : price <= bracket.target);
    const slHit = bracket.stopLoss !== null && (bracket.side === 'BUY' ? price <= bracket.stopLoss : price >= bracket.stopLoss);

    if (targetHit) {
      await this._triggerExitMarket(bracket, adapter, 'CLOSED_TARGET', `Target ₹${bracket.target} reached (LTP ₹${price}); exiting in MegaBull.`);
      return;
    }
    if (slHit) {
      const label = bracket.trailing?.activated ? 'Trailing Stop-Loss' : 'Stop-Loss';
      await this._triggerExitMarket(bracket, adapter, 'CLOSED_SL', `${label} ₹${bracket.stopLoss} reached (LTP ₹${price}); exiting in MegaBull.`);
      return;
    }
    if (slChanged) {
      const syncPromise = this._syncExchangeSl(bracket, adapter);
      if (awaitSlSync && syncPromise) {
        await syncPromise;
      }
    } else if (!justActivated && price !== prevLtp) {
      this._emit(bracket);
    }
  }

  /**
   * High-speed tick fast-path (called by Breeze WebSocket or live feeds) for sub-second
   * trailing stop-loss updates and immediate MKT exit triggering.
   */
  async processLtpTick(instrumentToken, ltp) {
    const token = String(instrumentToken);
    const price = Number(ltp);
    if (!Number.isFinite(price) || price <= 0) return;

    const adapter = this.adapterProvider();
    const tasks = [];
    for (const bracket of this.brackets.values()) {
      if (bracket.status === 'ACTIVE_PROTECTED' && bracket.instrumentToken === token) {
        tasks.push(this._evaluateLtpForBracket(bracket, price, adapter, { awaitSlSync: false }));
      }
    }
    if (tasks.length) {
      await Promise.all(tasks);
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
      if (!skipTick && adapter.tickIfMock) {
        const now = Date.now();
        if (now - this._lastMockTickAt >= this.mockTickIntervalMs) {
          this._lastMockTickAt = now;
          adapter.tickIfMock();
        }
      }

      const activeLtpTokens = new Set();
      for (const b of this.brackets.values()) {
        if (b.status === 'ACTIVE_PROTECTED') activeLtpTokens.add(b.instrumentToken);
      }

      const ltpMap = new Map();
      const [ordersPayload] = await Promise.all([
        adapter.getOrders(),
        ...Array.from(activeLtpTokens).map(async (tok) => {
          try {
            const res = await adapter.getLtp(tok);
            if (res?.ltp !== undefined && res?.ltp !== null) {
              ltpMap.set(tok, Number(res.ltp));
            }
          } catch {
            // ignore transient ltp error
          }
        }),
      ]);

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

          const ltp = ltpMap.get(bracket.instrumentToken);
          if (ltp !== undefined) {
            await this._evaluateLtpForBracket(bracket, ltp, adapter, { awaitSlSync: true });
          }
        }
      }
    } finally {
      this.polling = false;
    }
  }
}
