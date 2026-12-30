import { getIstParts, isTradingDay, parseTimeToSeconds } from './istClock.js';

const SCHEDULE_TIMES = Object.freeze({
  INIT: '09:00:00',
  SELECT_OPTIONS: '09:08:00',
  OPEN_CANDLES_START: '09:15:00',
  CALC_ENTRY_AND_MONITOR: '09:18:00',
});

/**
 * Timezone-aware (Asia/Kolkata) daily scheduler for the automated NIFTY strategy.
 * Protects against duplicate execution, late startups, weekends/holidays, and server restarts.
 */
export class MarketScheduler {
  /**
   * @param {{
   *   strategyEngine: import('./strategyEngine.js').StrategyEngine,
   *   store: import('./strategyStore.js').StrategyStore,
   *   nowProvider?: () => number,
   *   tickIntervalMs?: number,
   * }} options
   */
  constructor(options) {
    this.strategyEngine = options.strategyEngine;
    this.store = options.store;
    this.nowProvider = options.nowProvider || (() => Date.now());
    this.tickIntervalMs = options.tickIntervalMs || 1000;
    this.timer = null;
    this._running = false;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.tick().catch((err) => {
        this.strategyEngine.log('ERROR', `Scheduler tick error: ${err.message}`);
      });
    }, this.tickIntervalMs);
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Returns a human-readable next scheduled event string in IST for the dashboard.
   */
  getNextScheduledEvent() {
    const cfg = this.store.getConfig();
    if (!cfg.automationEnabled) return 'Automation disabled';

    const nowMs = this.nowProvider();
    const ist = getIstParts(nowMs);
    const dayCheck = isTradingDay(ist.dateStr, cfg.holidays);
    if (!dayCheck.valid) return `Next trading day 09:00:00 IST (${dayCheck.reason})`;

    const daily = this.strategyEngine.ensureDayInitialized(ist.dateStr);
    if (daily.state === 'TRADE_COMPLETED' || daily.state === 'NO_TRADE' || daily.state === 'ERROR') {
      return `Completed for ${ist.dateStr} (${daily.state})`;
    }

    const sec = ist.secondsOfDay;
    if (sec < parseTimeToSeconds(SCHEDULE_TIMES.INIT)) return '09:00:00 IST — Daily Initialization & API Check';
    if (sec < parseTimeToSeconds(SCHEDULE_TIMES.SELECT_OPTIONS)) return '09:08:00 IST — NIFTY LTP & CE/PE Selection';
    if (sec < parseTimeToSeconds(SCHEDULE_TIMES.OPEN_CANDLES_START)) return '09:15:00 IST — Opening Candle Collection';
    if (sec < parseTimeToSeconds(SCHEDULE_TIMES.CALC_ENTRY_AND_MONITOR)) return '09:18:00 IST — Calculate 3m OHLC & Start Monitoring';
    return `${cfg.entryCutoffIst || '15:00:00'} IST — Entry Cutoff (${daily.state})`;
  }

  /**
   * Runs one scheduler evaluation cycle using the current IST time.
   * Safe to call repeatedly; prevents concurrent/duplicate execution.
   */
  async tick() {
    if (this._running) return this.strategyEngine.getSnapshot();
    const cfg = this.store.getConfig();
    if (!cfg.automationEnabled) return this.strategyEngine.getSnapshot();

    this._running = true;
    try {
      const nowMs = this.nowProvider();
      const ist = getIstParts(nowMs);
      const dateIst = ist.dateStr;
      const daily = this.strategyEngine.ensureDayInitialized(dateIst);

      if (daily.state === 'TRADE_COMPLETED' || daily.state === 'NO_TRADE' || daily.state === 'ERROR') {
        return this.strategyEngine.getSnapshot();
      }

      const dayCheck = isTradingDay(dateIst, cfg.holidays);
      if (!dayCheck.valid) {
        this.strategyEngine.transition('NO_TRADE', `Non-trading day: ${dayCheck.reason}`);
        return this.strategyEngine.getSnapshot();
      }

      const sec = ist.secondsOfDay;
      const tInit = parseTimeToSeconds(SCHEDULE_TIMES.INIT);
      const tSelect = parseTimeToSeconds(SCHEDULE_TIMES.SELECT_OPTIONS);
      const tOpen = parseTimeToSeconds(SCHEDULE_TIMES.OPEN_CANDLES_START);
      const tCalc = parseTimeToSeconds(SCHEDULE_TIMES.CALC_ENTRY_AND_MONITOR);
      const tCutoff = parseTimeToSeconds(cfg.entryCutoffIst || '15:00:00');

      // Late-start safety: if server/automation starts AFTER 09:18:00 IST without having
      // completed opening setup, do not blindly execute missed events or trade on stale/unverified workflow.
      if (sec >= tCalc && daily.state === 'IDLE') {
        this.strategyEngine.log('STRATEGY', `Server/automation started late (${ist.timeStr} IST >= 09:18:00 IST) with IDLE state; marking ${dateIst} as NO_TRADE to avoid stale entry.`);
        this.strategyEngine.transition('NO_TRADE', `Late startup after 09:18:00 IST (${ist.timeStr} IST) — skipped safely`);
        return this.strategyEngine.getSnapshot();
      }

      // Also if started late between 09:15 and 09:18 while still IDLE (missed 09:00 API check & 09:08 strike selection)
      if (sec >= tOpen && daily.state === 'IDLE') {
        this.strategyEngine.log('STRATEGY', `Server/automation started after 09:15:00 IST (${ist.timeStr} IST) with IDLE state; skipping ${dateIst} safely.`);
        this.strategyEngine.transition('NO_TRADE', `Late startup after 09:15:00 IST (${ist.timeStr} IST) — skipped safely`);
        return this.strategyEngine.getSnapshot();
      }

      if (sec >= tInit && !daily.completedMilestones?.init && daily.state === 'IDLE') {
        await this.strategyEngine.runDailyInitialization(dateIst);
      }

      const afterInit = this.store.getDaily();
      if (sec >= tSelect && !afterInit.completedMilestones?.selectOptions && afterInit.state === 'API_CHECK') {
        await this.strategyEngine.runOptionSelection(dateIst);
      }

      const afterSelect = this.store.getDaily();
      if (sec >= tOpen && !afterSelect.completedMilestones?.openStart && afterSelect.state === 'WAITING_FOR_OPEN') {
        await this.strategyEngine.startOpeningCandleCollection();
      }

      const afterOpen = this.store.getDaily();
      if (sec >= tCalc && !afterOpen.completedMilestones?.calcEntry && afterOpen.state === 'COLLECTING_OPENING_CANDLES') {
        await this.strategyEngine.calculateEntryLevelsAndStartMonitoring(dateIst);
      }

      const afterCalc = this.store.getDaily();
      if (sec >= tCutoff && afterCalc.state === 'MONITORING_CE_PE') {
        await this.strategyEngine.breezeProvider().unsubscribeAll();
        this.strategyEngine.transition('NO_TRADE', `Entry cutoff ${cfg.entryCutoffIst || '15:00:00'} IST reached without trigger`);
      }

      return this.strategyEngine.getSnapshot();
    } finally {
      this._running = false;
    }
  }
}
