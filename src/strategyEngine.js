import { formatIstLogTime, getIstParts, isTradingDay, parseTimeToSeconds } from './istClock.js';
import { selectStrategyContracts } from './instrumentSelector.js';
import { createEmptyDailyState } from './strategyStore.js';

export const STRATEGY_STATES = Object.freeze([
  'IDLE',
  'INITIALIZING',
  'API_CHECK',
  'SELECTING_OPTIONS',
  'WAITING_FOR_OPEN',
  'COLLECTING_OPENING_CANDLES',
  'CALCULATING_ENTRY_LEVELS',
  'MONITORING_CE_PE',
  'CE_TRIGGERED',
  'PE_TRIGGERED',
  'ENTRY_PENDING',
  'POSITION_OPEN',
  'EXIT_PENDING',
  'TARGET_HIT',
  'STOPLOSS_HIT',
  'TRADE_COMPLETED',
  'NO_TRADE',
  'ERROR',
]);

export const ALLOWED_TRANSITIONS = Object.freeze({
  IDLE: ['INITIALIZING', 'NO_TRADE', 'ERROR'],
  INITIALIZING: ['API_CHECK', 'NO_TRADE', 'ERROR'],
  API_CHECK: ['SELECTING_OPTIONS', 'NO_TRADE', 'ERROR'],
  SELECTING_OPTIONS: ['WAITING_FOR_OPEN', 'NO_TRADE', 'ERROR'],
  WAITING_FOR_OPEN: ['COLLECTING_OPENING_CANDLES', 'NO_TRADE', 'ERROR'],
  COLLECTING_OPENING_CANDLES: ['CALCULATING_ENTRY_LEVELS', 'NO_TRADE', 'ERROR'],
  CALCULATING_ENTRY_LEVELS: ['MONITORING_CE_PE', 'NO_TRADE', 'ERROR'],
  MONITORING_CE_PE: ['CE_TRIGGERED', 'PE_TRIGGERED', 'NO_TRADE', 'ERROR'],
  CE_TRIGGERED: ['ENTRY_PENDING', 'NO_TRADE', 'ERROR'],
  PE_TRIGGERED: ['ENTRY_PENDING', 'NO_TRADE', 'ERROR'],
  ENTRY_PENDING: ['POSITION_OPEN', 'TRADE_COMPLETED', 'NO_TRADE', 'ERROR'],
  POSITION_OPEN: ['EXIT_PENDING', 'TARGET_HIT', 'STOPLOSS_HIT', 'TRADE_COMPLETED', 'ERROR'],
  EXIT_PENDING: ['TARGET_HIT', 'STOPLOSS_HIT', 'TRADE_COMPLETED', 'ERROR'],
  TARGET_HIT: ['TRADE_COMPLETED', 'ERROR'],
  STOPLOSS_HIT: ['TRADE_COMPLETED', 'ERROR'],
  TRADE_COMPLETED: [],
  NO_TRADE: [],
  ERROR: ['NO_TRADE'],
});

const TERMINAL_STATES = new Set(['TRADE_COMPLETED', 'NO_TRADE']);

/**
 * Core First-3-Minute-Candle NIFTY Options Strategy Engine.
 * Enforces validated state transitions, strict IST timestamps,
 * first-trigger mutual exclusion, and safe no-trade fallbacks.
 */
export class StrategyEngine {
  /**
   * @param {{
   *   store: import('./strategyStore.js').StrategyStore,
   *   breezeProvider: () => object,
   *   megabullAdapterProvider: () => object,
   *   marketData: import('./marketData.js').MarketDataService,
   *   tradeManager: import('./tradeManager.js').TradeManager,
   *   instrumentsProvider: () => Array<object>,
   *   syncInstrumentsFn: () => Promise<object>,
   *   nowProvider?: () => number,
   *   onStateChange?: (daily: object) => void,
   *   onLog?: (entry: object) => void,
   * }} options
   */
  constructor(options) {
    this.store = options.store;
    this.breezeProvider = options.breezeProvider;
    this.megabullAdapterProvider = options.megabullAdapterProvider;
    this.marketData = options.marketData;
    this.tradeManager = options.tradeManager;
    this.instrumentsProvider = options.instrumentsProvider;
    this.syncInstrumentsFn = options.syncInstrumentsFn;
    this.nowProvider = options.nowProvider || (() => Date.now());
    this.onStateChange = options.onStateChange || (() => {});
    this.onLog = options.onLog || (() => {});

    this._triggerLock = false;
  }

  log(category, message, meta = null) {
    const nowMs = this.nowProvider();
    const formatted = message.startsWith('[') ? message : `[${formatIstLogTime(nowMs)}] ${message}`;
    const entry = {
      id: `strat-${nowMs}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date(nowMs).toISOString(),
      istTime: formatIstLogTime(nowMs),
      category,
      message: formatted,
      meta,
      state: this.store.getDaily().state,
    };
    this.store.appendLog(entry);
    this.onLog(entry);
    return entry;
  }

  getSnapshot() {
    const nowMs = this.nowProvider();
    const ist = getIstParts(nowMs);
    return {
      istNow: ist.isoIst,
      istTimeLabel: `${ist.timeStr} IST`,
      istDate: ist.dateStr,
      config: this.store.getConfig(),
      daily: this.store.getDaily(),
      breezeStatus: this.breezeProvider().getStatus(),
    };
  }

  /**
   * Validates and executes a state transition.
   */
  transition(nextState, reason = null, patch = {}) {
    if (!STRATEGY_STATES.includes(nextState)) {
      throw new Error(`Unknown strategy state: ${nextState}`);
    }
    const daily = this.store.getDaily();
    const current = daily.state;
    if (current !== nextState) {
      const allowed = ALLOWED_TRANSITIONS[current] || [];
      if (!allowed.includes(nextState)) {
        throw new Error(`Invalid strategy state transition: ${current} -> ${nextState}`);
      }
    }

    const nowIso = new Date(this.nowProvider()).toISOString();
    const istTime = formatIstLogTime(this.nowProvider());
    const history = [...(daily.stateHistory || [])];
    if (current !== nextState) {
      history.push({ from: current, to: nextState, istTime, at: nowIso, reason: reason || null });
    }

    const updated = this.store.setDaily({
      ...daily,
      ...patch,
      state: nextState,
      reason: reason ?? daily.reason,
      stateHistory: history.slice(-50),
    });

    if (current !== nextState) {
      this.log('STATE', `State changed: ${current} -> ${nextState}${reason ? ` (${reason})` : ''}`);
    }
    this.onStateChange(updated);
    return updated;
  }

  ensureDayInitialized(tradingDateIst) {
    const daily = this.store.getDaily();
    if (daily.tradingDate !== tradingDateIst) {
      this.marketData.clearTicks();
      this._triggerLock = false;
      const fresh = this.store.resetForNewDay(tradingDateIst);
      this.onStateChange(fresh);
      return fresh;
    }
    return daily;
  }

  /**
   * Step 1 (09:00 AM IST): Daily initialization, trading day validation, API checks, instrument sync.
   */
  async runDailyInitialization(tradingDateIst = null) {
    const dateIst = tradingDateIst || getIstParts(this.nowProvider()).dateStr;
    const daily = this.ensureDayInitialized(dateIst);
    if (daily.completedMilestones?.init) return daily;
    if (TERMINAL_STATES.has(daily.state) || daily.state !== 'IDLE') return daily;

    const cfg = this.store.getConfig();
    const dayCheck = isTradingDay(dateIst, cfg.holidays);
    if (!dayCheck.valid) {
      this.transition('NO_TRADE', `Non-trading day: ${dayCheck.reason}`, {
        completedMilestones: { ...daily.completedMilestones, init: true },
      });
      return this.store.getDaily();
    }

    try {
      this.log('STRATEGY', 'Daily initialization started.');
      this.transition('INITIALIZING', 'Daily initialization started');
      this.transition('API_CHECK', 'Checking Breeze & MegaBull connectivity');

      const breeze = this.breezeProvider();
      let breezeRes;
      try {
        breezeRes = await breeze.checkConnectivity();
        this.log('API_RES', `Breeze connection successful (NIFTY Spot: ₹${breezeRes.spot?.ltp}).`);
      } catch (err) {
        this.log('ERROR', `Breeze connection failed: ${err.message}`);
        this.transition('ERROR', `Breeze connectivity error: ${err.message}`, {
          lastError: err.message,
          apiStatus: { breeze: { ok: false, error: err.message }, megabull: daily.apiStatus?.megabull || null },
        });
        return this.store.getDaily();
      }

      const megabull = this.megabullAdapterProvider();
      let user;
      try {
        user = await megabull.getUser();
        await this.syncInstrumentsFn();
        this.log('API_RES', `MegaBull connection successful (${user?.firstName || 'OK'}, instruments loaded).`);
      } catch (err) {
        this.log('ERROR', `MegaBull connection failed: ${err.message}`);
        this.transition('ERROR', `MegaBull connectivity error: ${err.message}`, {
          lastError: err.message,
          apiStatus: { breeze: { ok: true }, megabull: { ok: false, error: err.message } },
        });
        return this.store.getDaily();
      }

      const updated = this.store.getDaily();
      this.store.setDaily({
        ...updated,
        completedMilestones: { ...updated.completedMilestones, init: true },
        apiStatus: {
          breeze: { ok: true, checkedAt: new Date(this.nowProvider()).toISOString() },
          megabull: { ok: true, checkedAt: new Date(this.nowProvider()).toISOString() },
        },
      });
      this.onStateChange(this.store.getDaily());
      return this.store.getDaily();
    } catch (err) {
      this.log('ERROR', `Initialization error: ${err.message}`);
      if (!TERMINAL_STATES.has(this.store.getDaily().state)) {
        this.transition('ERROR', err.message, { lastError: err.message });
      }
      return this.store.getDaily();
    }
  }

  /**
   * Step 2 (09:08 AM IST): Retrieve NIFTY LTP, ATM, weekly expiry, CE (ATM-200) and PE (ATM+200).
   */
  async runOptionSelection(tradingDateIst = null) {
    const dateIst = tradingDateIst || getIstParts(this.nowProvider()).dateStr;
    const daily = this.store.getDaily();
    if (daily.completedMilestones?.selectOptions) return daily;
    if (daily.state !== 'API_CHECK') return daily;

    try {
      this.transition('SELECTING_OPTIONS', 'Fetching NIFTY spot and selecting CE/PE contracts');
      const breeze = this.breezeProvider();
      const spot = await breeze.getNiftySpotLtp();
      this.log('MARKET_DATA', `NIFTY LTP retrieved: ₹${spot.ltp}`);

      const cfg = this.store.getConfig();
      const niftyOptions = this.instrumentsProvider();
      let fallbackLotSize = Number(cfg.defaultNiftyLotSize || 65);
      try {
        const positions = await this.megabullAdapterProvider().getPositions();
        const niftyPos = Array.isArray(positions)
          ? positions.find((p) => /^NIFTY\b/i.test(p.instrumentName || '') && Number(p.lotSize) > 0)
          : null;
        if (niftyPos) fallbackLotSize = Number(niftyPos.lotSize);
      } catch {
        // use configured fallback lot size
      }
      const selection = selectStrategyContracts({
        niftyLtp: spot.ltp,
        niftyOptions,
        tradingDateIst: dateIst,
        ceOffset: cfg.ceOffset,
        peOffset: cfg.peOffset,
        fallbackLotSize,
      });

      this.log('STRATEGY', `ATM strike identified: ${selection.atmStrike} (Expiry: ${selection.expiry})`);
      this.log('STRATEGY', `CE and PE contracts selected: ${selection.ce.tradingSymbol} & ${selection.pe.tradingSymbol}`, {
        ce: selection.ce.tradingSymbol,
        pe: selection.pe.tradingSymbol,
      });

      const cur = this.store.getDaily();
      this.store.setDaily({
        ...cur,
        selection,
        completedMilestones: { ...cur.completedMilestones, selectOptions: true },
      });

      this.transition('WAITING_FOR_OPEN', 'Waiting for 09:15 IST market open');
      return this.store.getDaily();
    } catch (err) {
      this.log('ERROR', `Option selection failed: ${err.message}`);
      this.transition('ERROR', `Option selection failed: ${err.message}`, { lastError: err.message });
      return this.store.getDaily();
    }
  }

  /**
   * Step 3a (09:15 AM IST): Mark opening candle collection window active.
   */
  async startOpeningCandleCollection() {
    const daily = this.store.getDaily();
    if (daily.completedMilestones?.openStart) return daily;
    if (daily.state !== 'WAITING_FOR_OPEN') return daily;

    this.log('MARKET_DATA', 'Opening candle collection started (09:15–09:17 IST).');
    const cur = this.store.getDaily();
    this.store.setDaily({
      ...cur,
      completedMilestones: { ...cur.completedMilestones, openStart: true },
    });
    this.transition('COLLECTING_OPENING_CANDLES', 'Collecting 09:15, 09:16, 09:17 IST 1m candles');
    return this.store.getDaily();
  }

  /**
   * Step 3b & 4 (09:18 AM IST): Validate 1m candles, build 3m OHLC, calculate triggers, start monitoring.
   */
  async calculateEntryLevelsAndStartMonitoring(tradingDateIst = null) {
    const dateIst = tradingDateIst || getIstParts(this.nowProvider()).dateStr;
    const daily = this.store.getDaily();
    if (daily.completedMilestones?.calcEntry) return daily;
    if (daily.state !== 'COLLECTING_OPENING_CANDLES') return daily;

    const { ce, pe } = daily.selection || {};
    if (!ce || !pe) {
      this.transition('NO_TRADE', 'Missing CE/PE selection before 09:18 calculation');
      return this.store.getDaily();
    }

    try {
      this.transition('CALCULATING_ENTRY_LEVELS', 'Validating 09:15–09:17 IST 1m candles');

      const [ceRes, peRes] = await Promise.all([
        this.marketData.fetchOpeningThreeMinCandle(ce.breeze, dateIst),
        this.marketData.fetchOpeningThreeMinCandle(pe.breeze, dateIst),
      ]);

      if (!ceRes.valid || !peRes.valid) {
        const errReasons = [
          !ceRes.valid ? `CE (${ce.tradingSymbol}): ${ceRes.reason}` : null,
          !peRes.valid ? `PE (${pe.tradingSymbol}): ${peRes.reason}` : null,
        ].filter(Boolean).join(' | ');

        this.log('ERROR', `Opening candle validation failed — safe NO_TRADE: ${errReasons}`);
        const cur = this.store.getDaily();
        this.store.setDaily({
          ...cur,
          openingCandles: {
            CE: ceRes.threeMinCandle,
            PE: peRes.threeMinCandle,
            validated: false,
            validationError: errReasons,
          },
          completedMilestones: { ...cur.completedMilestones, calcEntry: true },
        });
        this.transition('NO_TRADE', `Invalid/incomplete opening candle: ${errReasons}`);
        return this.store.getDaily();
      }

      const cfg = this.store.getConfig();
      const buf = Number(cfg.triggerBuffer ?? 0.10);
      const ceTrigger = Number((ceRes.threeMinCandle.high + buf).toFixed(2));
      const peTrigger = Number((peRes.threeMinCandle.high + buf).toFixed(2));

      this.log('MARKET_DATA', `Opening candle validated for CE & PE.`);
      this.log('STRATEGY', `CE trigger calculated: ₹${ceTrigger} (3m High ₹${ceRes.threeMinCandle.high} + ₹${buf.toFixed(2)})`);
      this.log('STRATEGY', `PE trigger calculated: ₹${peTrigger} (3m High ₹${peRes.threeMinCandle.high} + ₹${buf.toFixed(2)})`);

      const cur = this.store.getDaily();
      this.store.setDaily({
        ...cur,
        openingCandles: {
          CE: ceRes.threeMinCandle,
          PE: peRes.threeMinCandle,
          validated: true,
          validationError: null,
        },
        triggers: {
          CE: ceTrigger,
          PE: peTrigger,
        },
        completedMilestones: { ...cur.completedMilestones, calcEntry: true },
      });

      await this._startLiveMonitoring();
      return this.store.getDaily();
    } catch (err) {
      this.log('ERROR', `Error computing opening candles: ${err.message}`);
      this.transition('ERROR', `Opening candle failure: ${err.message}`, { lastError: err.message });
      return this.store.getDaily();
    }
  }

  async _startLiveMonitoring() {
    const daily = this.store.getDaily();
    const { ce, pe } = daily.selection || {};
    if (!ce || !pe) return;

    this.transition('MONITORING_CE_PE', 'Monitoring live CE and PE LTPs for first trigger');
    this.log('STRATEGY', `Monitoring started for ${ce.tradingSymbol} (trigger ₹${daily.triggers.CE}) and ${pe.tradingSymbol} (trigger ₹${daily.triggers.PE}).`);

    const breeze = this.breezeProvider();
    await breeze.subscribeOptionTicks([ce.breeze, pe.breeze], (tick) => {
      this.handleLiveTick(tick).catch((err) => {
        this.log('ERROR', `Live tick handler error: ${err.message}`);
      });
    });
  }

  /**
   * Streams real-time Breeze WS ticks for the single active position contract into BracketEngine
   * for sub-second Trailing Stop-Loss & exit reaction.
   */
  async _startPositionTickStream(contract) {
    if (!contract?.breeze || !contract?.instrumentToken) return;
    const breeze = this.breezeProvider();
    if (!breeze?.getStatus?.().connected) return;
    try {
      await breeze.subscribeOptionTicks([contract.breeze], (tick) => {
        if (!tick || !Number.isFinite(Number(tick.ltp))) return;
        if (tick.optionType && tick.optionType !== contract.optionType) return;
        const cur = this.store.getDaily();
        if (cur.state !== 'POSITION_OPEN') return;
        this.tradeManager.bracketEngine.processLtpTick(contract.instrumentToken, tick.ltp).catch((err) => {
          this.log('ERROR', `Position tick handler error: ${err.message}`);
        });
      }, { pollFallbackMs: 0 });
    } catch (err) {
      this.log('STRATEGY', `Position WS tick stream unavailable (${err.message}); using fast MegaBull polling.`);
    }
  }

  /**
   * Re-subscribes live monitoring after a server restart while in MONITORING_CE_PE.
   */
  async resumeAfterRestart() {
    const daily = this.store.getDaily();
    if (daily.state === 'MONITORING_CE_PE') {
      this.log('STRATEGY', 'Resuming CE/PE trigger monitoring after server restart.');
      await this._startLiveMonitoring();
    } else if (daily.state === 'ENTRY_PENDING' || daily.state === 'POSITION_OPEN' || daily.state === 'EXIT_PENDING') {
      this.log('STRATEGY', `Recovering active trade (${daily.state}) after server restart.`);
      const bracket = await this.tradeManager.recoverFromPersistedTrade(daily);
      if (bracket && this.store.getDaily().state === 'POSITION_OPEN') {
        const contract = daily.triggeredSide === 'CE' ? daily.selection?.ce : daily.selection?.pe;
        await this._startPositionTickStream(contract);
      }
    }
  }

  /**
   * Evaluates a batch of simultaneous CE+PE prices (e.g., 1-minute snapshot) where ordering
   * cannot be distinguished. If both crossed at once, enforces documented safe NO_TRADE rule.
   */
  async evaluateSimultaneousSnapshot(cePrice, pePrice, timestampMs = this.nowProvider()) {
    const daily = this.store.getDaily();
    if (daily.state !== 'MONITORING_CE_PE') return daily;

    const ceHit = Number(cePrice) >= Number(daily.triggers.CE);
    const peHit = Number(pePrice) >= Number(daily.triggers.PE);

    if (ceHit && peHit) {
      await this.breezeProvider().unsubscribeAll();
      this.log('STRATEGY', `Both CE (₹${cePrice} >= ₹${daily.triggers.CE}) and PE (₹${pePrice} >= ₹${daily.triggers.PE}) triggered in same interval with unknown sequence — applying safe NO_TRADE rule.`);
      this.transition('NO_TRADE', 'Ambiguous simultaneous CE & PE trigger in same interval');
      return this.store.getDaily();
    }

    if (ceHit) {
      return this.handleLiveTick({ optionType: 'CE', ltp: cePrice, timestampMs, source: 'SNAPSHOT' });
    }
    if (peHit) {
      return this.handleLiveTick({ optionType: 'PE', ltp: pePrice, timestampMs, source: 'SNAPSHOT' });
    }
    return daily;
  }

  /**
   * Evaluates a single live option LTP tick against its trigger level.
   */
  async handleLiveTick(tick) {
    const daily = this.store.getDaily();
    if (daily.state !== 'MONITORING_CE_PE') return daily;
    if (this._triggerLock) return daily;

    const recorded = this.marketData.recordTick(tick);
    if (!recorded) return daily;

    const nowMs = this.nowProvider();
    const curDaily = this.store.getDaily();
    const livePrices = {
      ...(curDaily.livePrices || {}),
      [recorded.optionType]: {
        ltp: recorded.ltp,
        timestampMs: recorded.timestampMs,
        istTime: formatIstLogTime(recorded.timestampMs),
        source: recorded.source,
      },
    };
    this.store.setDaily({ ...curDaily, livePrices });
    this.onStateChange(this.store.getDaily());

    // Reject stale LTP ticks
    if (!this.marketData.isTickFresh(recorded, nowMs)) {
      this.log('ERROR', `Ignored stale ${recorded.optionType} LTP ₹${recorded.ltp} (age ${nowMs - recorded.timestampMs}ms > max ${this.marketData.maxLtpAgeMs}ms).`);
      return this.store.getDaily();
    }

    // Check entry cutoff
    const cfg = this.store.getConfig();
    const istNow = getIstParts(nowMs);
    const cutoffSecs = parseTimeToSeconds(cfg.entryCutoffIst || '15:00:00');
    if (istNow.secondsOfDay >= cutoffSecs) {
      await this.breezeProvider().unsubscribeAll();
      this.transition('NO_TRADE', `Entry cutoff ${cfg.entryCutoffIst} IST reached without trigger`);
      return this.store.getDaily();
    }

    // Check Breeze disconnect safety
    const breezeStatus = this.breezeProvider().getStatus();
    if (!breezeStatus.connected) {
      await this.breezeProvider().unsubscribeAll();
      this.transition('ERROR', 'Breeze disconnected during live monitoring');
      return this.store.getDaily();
    }

    const side = recorded.optionType;
    const triggerPrice = curDaily.triggers?.[side];
    if (triggerPrice == null || recorded.ltp < triggerPrice) {
      return this.store.getDaily();
    }

    // First valid trigger detected!
    this._triggerLock = true;
    const otherSide = side === 'CE' ? 'PE' : 'CE';
    const contract = side === 'CE' ? curDaily.selection?.ce : curDaily.selection?.pe;

    try {
      await this.breezeProvider().unsubscribeAll();
      this.log('STRATEGY', `${side} trigger detected! ${contract?.tradingSymbol} LTP ₹${recorded.ltp} >= ₹${triggerPrice}. Permanently disabling ${otherSide} for today.`);

      const trigState = side === 'CE' ? 'CE_TRIGGERED' : 'PE_TRIGGERED';
      this.transition(trigState, `${side} triggered at ₹${recorded.ltp}`, {
        triggeredSide: side,
        disabledSide: otherSide,
        trade: {
          ...curDaily.trade,
          triggerPrice,
        },
      });

      this.transition('ENTRY_PENDING', `Submitting entry order for ${contract?.tradingSymbol}`);

      const execRes = await this.tradeManager.executeEntry({
        tradingDate: curDaily.tradingDate,
        side,
        contract,
        triggerPrice,
        lots: cfg.lots,
        targetPoints: cfg.targetPoints,
        stopLossPoints: cfg.stopLossPoints,
        trailingStopLoss: cfg.trailingStopLoss,
        paperMode: cfg.paperMode,
      });

      if (execRes.duplicateBlocked) {
        return this.store.getDaily();
      }

      if (execRes.status === 'REJECTED') {
        this.transition('ERROR', `Entry order rejected: ${execRes.error}`, {
          lastError: execRes.error,
          trade: {
            ...this.store.getDaily().trade,
            idempotencyKey: execRes.idempotencyKey,
            entryOrderId: execRes.entryOrderId,
            entryOrderStatus: execRes.entryOrderStatus,
            qty: execRes.qty,
            lotSize: execRes.lotSize,
          },
        });
        return this.store.getDaily();
      }

      const d = this.store.getDaily();
      this.store.setDaily({
        ...d,
        trade: {
          ...d.trade,
          idempotencyKey: execRes.idempotencyKey,
          bracketId: execRes.bracketId,
          entryOrderId: execRes.entryOrderId,
          entryOrderStatus: execRes.entryOrderStatus,
          qty: execRes.qty,
          lotSize: execRes.lotSize,
          actualEntryPrice: execRes.actualEntryPrice ?? null,
          target: execRes.target ?? null,
          initialStopLoss: execRes.initialStopLoss ?? null,
          stopLoss: execRes.stopLoss ?? null,
          trailing: execRes.trailing ?? null,
          slOrderId: execRes.slOrderId ?? null,
          targetOrderId: execRes.targetOrderId ?? null,
          exitOrderId: execRes.exitOrderId ?? null,
          exitFillPrice: execRes.exitFillPrice ?? null,
          realizedPnl: execRes.realizedPnl ?? null,
        },
      });

      if (execRes.status === 'ACTIVE_PROTECTED') {
        const tgtStr = execRes.target != null ? `₹${execRes.target}` : 'None';
        this.transition('POSITION_OPEN', `Entry filled @ ₹${execRes.actualEntryPrice}; Target=${tgtStr}, SL=₹${execRes.stopLoss}`);
        await this._startPositionTickStream(contract);
      } else if (execRes.status === 'CLOSED_TARGET') {
        this.transition('POSITION_OPEN', `Entry filled @ ₹${execRes.actualEntryPrice}`);
        this.transition('TARGET_HIT', `Target hit @ ₹${execRes.exitFillPrice}`);
        this.transition('TRADE_COMPLETED', `Trade completed (Target hit, P&L ₹${execRes.realizedPnl})`);
      } else if (execRes.status === 'CLOSED_SL') {
        this.transition('POSITION_OPEN', `Entry filled @ ₹${execRes.actualEntryPrice}`);
        this.transition('STOPLOSS_HIT', `Stop-Loss hit @ ₹${execRes.exitFillPrice}`);
        this.transition('TRADE_COMPLETED', `Trade completed (SL hit, P&L ₹${execRes.realizedPnl})`);
      } else {
        this.onStateChange(this.store.getDaily());
      }

      return this.store.getDaily();
    } catch (err) {
      this.log('ERROR', `Entry execution error: ${err.message}`);
      if (!TERMINAL_STATES.has(this.store.getDaily().state)) {
        this.transition('ERROR', `Entry execution failed: ${err.message}`, { lastError: err.message });
      }
      return this.store.getDaily();
    } finally {
      this._triggerLock = false;
    }
  }

  /**
   * Handles async BracketEngine updates (pending entry fill, SL hit, Target hit).
   */
  handleTradeEvent(tradeUpdate) {
    const daily = this.store.getDaily();
    if (TERMINAL_STATES.has(daily.state)) return daily;

    const mergedTrade = {
      ...daily.trade,
      bracketId: tradeUpdate.bracketId ?? daily.trade.bracketId,
      entryOrderId: tradeUpdate.entryOrderId ?? daily.trade.entryOrderId,
      entryOrderStatus: tradeUpdate.entryOrderStatus ?? daily.trade.entryOrderStatus,
      actualEntryPrice: tradeUpdate.actualEntryPrice ?? daily.trade.actualEntryPrice,
      qty: tradeUpdate.qty ?? daily.trade.qty,
      target: tradeUpdate.target !== undefined ? tradeUpdate.target : daily.trade.target,
      initialStopLoss: tradeUpdate.initialStopLoss ?? daily.trade.initialStopLoss,
      stopLoss: tradeUpdate.stopLoss ?? daily.trade.stopLoss,
      trailing: tradeUpdate.trailing !== undefined ? tradeUpdate.trailing : daily.trade.trailing,
      slOrderId: tradeUpdate.slOrderId ?? daily.trade.slOrderId,
      targetOrderId: tradeUpdate.targetOrderId ?? daily.trade.targetOrderId,
      exitOrderId: tradeUpdate.exitOrderId ?? daily.trade.exitOrderId,
      exitFillPrice: tradeUpdate.exitFillPrice ?? daily.trade.exitFillPrice,
      exitStatus: tradeUpdate.bracketStatus ?? daily.trade.exitStatus,
      realizedPnl: tradeUpdate.realizedPnl ?? daily.trade.realizedPnl,
    };

    this.store.setDaily({ ...daily, trade: mergedTrade });

    const bStatus = tradeUpdate.bracketStatus;
    if (bStatus === 'ACTIVE_PROTECTED' && daily.state === 'ENTRY_PENDING') {
      this.transition('POSITION_OPEN', `Entry filled @ ₹${mergedTrade.actualEntryPrice}`);
      const contract = daily.triggeredSide === 'CE' ? daily.selection?.ce : daily.selection?.pe;
      this._startPositionTickStream(contract).catch(() => {});
    } else if (bStatus === 'EXITING' && daily.state === 'POSITION_OPEN') {
      this.transition('EXIT_PENDING', 'Exit order triggered');
    } else if (bStatus === 'CLOSED_TARGET') {
      this.breezeProvider().unsubscribeAll().catch(() => {});
      if (daily.state === 'ENTRY_PENDING') this.transition('POSITION_OPEN', 'Entry filled');
      if (this.store.getDaily().state === 'POSITION_OPEN' || this.store.getDaily().state === 'EXIT_PENDING') {
        this.transition('TARGET_HIT', `Target ₹${mergedTrade.target} hit @ ₹${mergedTrade.exitFillPrice}`);
        this.transition('TRADE_COMPLETED', `Trade completed (Target hit, P&L ₹${mergedTrade.realizedPnl})`);
      }
    } else if (bStatus === 'CLOSED_SL') {
      this.breezeProvider().unsubscribeAll().catch(() => {});
      if (daily.state === 'ENTRY_PENDING') this.transition('POSITION_OPEN', 'Entry filled');
      if (this.store.getDaily().state === 'POSITION_OPEN' || this.store.getDaily().state === 'EXIT_PENDING') {
        const slLabel = mergedTrade.trailing?.activated ? 'Trailing Stop-Loss' : 'Stop-Loss';
        this.transition('STOPLOSS_HIT', `${slLabel} ₹${mergedTrade.stopLoss} hit @ ₹${mergedTrade.exitFillPrice}`);
        this.transition('TRADE_COMPLETED', `Trade completed (SL hit, P&L ₹${mergedTrade.realizedPnl})`);
      }
    } else if (bStatus === 'CLOSED_MANUAL' || bStatus === 'CANCELLED') {
      this.breezeProvider().unsubscribeAll().catch(() => {});
      if (this.store.getDaily().state !== 'TRADE_COMPLETED') {
        this.transition('TRADE_COMPLETED', `Trade closed (${bStatus})`);
      }
    } else if (bStatus === 'ERROR') {
      this.breezeProvider().unsubscribeAll().catch(() => {});
      if (!TERMINAL_STATES.has(this.store.getDaily().state)) {
        this.transition('ERROR', 'Bracket engine reported ERROR');
      }
    } else {
      this.onStateChange(this.store.getDaily());
    }

    return this.store.getDaily();
  }

  /**
   * Emergency stop: disables automation, stops Breeze subscription, squares off or cancels active trade,
   * and marks the day NO_TRADE / TRADE_COMPLETED so no new entry occurs.
   */
  async emergencyStop(reason = 'Manual emergency stop triggered') {
    this.log('STRATEGY', reason);
    this.store.updateConfig({ automationEnabled: false });
    try {
      await this.breezeProvider().unsubscribeAll();
    } catch {
      // ignore
    }

    const daily = this.store.getDaily();
    try {
      await this.tradeManager.emergencyStop(daily);
    } catch (err) {
      this.log('ERROR', `Emergency stop square-off failed: ${err.message}`);
    }

    const latest = this.store.getDaily();
    if (!TERMINAL_STATES.has(latest.state)) {
      if (latest.state === 'POSITION_OPEN' || latest.state === 'EXIT_PENDING' || latest.state === 'ENTRY_PENDING') {
        this.transition('TRADE_COMPLETED', reason);
      } else {
        this.transition('NO_TRADE', reason);
      }
    }
    return this.getSnapshot();
  }
}
