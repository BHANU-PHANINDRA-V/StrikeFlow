import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_TRAILING_CONFIG } from './bracketEngine.js';

export const DEFAULT_CONFIG = {
  automationEnabled: process.env.AUTO_ENABLE_STRATEGY !== 'false',
  paperMode: true,
  lots: 1,
  defaultNiftyLotSize: 65,
  targetPoints: 10,
  stopLossPoints: 5,
  triggerBuffer: 0.10,
  ceOffset: -200,
  peOffset: 200,
  entryCutoffIst: '15:00:00',
  maxLtpAgeMs: 15000,
  trailingStopLoss: { ...DEFAULT_TRAILING_CONFIG },
  holidays: [],
};

function mergeTrailingConfig(base, raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const pickPositive = (val, fallback) => {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Number(val);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const pickNonNegative = (val, fallback) => {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Number(val);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  return {
    enabled: src.enabled !== undefined ? Boolean(src.enabled) : Boolean(base.enabled),
    activationPoints: pickNonNegative(src.activationPoints, base.activationPoints),
    stepPoints: pickPositive(src.stepPoints, base.stepPoints),
    trailByPoints: pickPositive(src.trailByPoints, base.trailByPoints),
  };
}

export function createEmptyDailyState(tradingDate = null) {
  return {
    tradingDate,
    state: 'IDLE',
    stateHistory: [],
    completedMilestones: {},
    apiStatus: {
      breeze: null,
      megabull: null,
    },
    selection: null,
    openingCandles: {
      CE: null,
      PE: null,
      validated: false,
      validationError: null,
    },
    triggers: {
      CE: null,
      PE: null,
    },
    livePrices: {
      CE: null,
      PE: null,
    },
    triggeredSide: null,
    disabledSide: null,
    trade: {
      idempotencyKey: null,
      bracketId: null,
      entryOrderId: null,
      entryOrderStatus: null,
      triggerPrice: null,
      actualEntryPrice: null,
      qty: null,
      lotSize: null,
      target: null,
      initialStopLoss: null,
      stopLoss: null,
      trailing: null,
      slOrderId: null,
      targetOrderId: null,
      exitOrderId: null,
      exitFillPrice: null,
      exitStatus: null,
      realizedPnl: null,
    },
    reason: null,
    lastError: null,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Persists automated strategy config, daily state, and strategy logs to JSON on disk
 * so server restarts recover without re-running completed steps or placing duplicate orders.
 */
export class StrategyStore {
  /**
   * @param {{ filePath?: string | null }} [options]
   */
  constructor(options = {}) {
    this.filePath = options.filePath === undefined
      ? path.resolve(process.cwd(), 'data', 'strategy-state.json')
      : options.filePath;

    this.data = {
      config: { ...DEFAULT_CONFIG, trailingStopLoss: { ...DEFAULT_CONFIG.trailingStopLoss } },
      daily: createEmptyDailyState(null),
      logs: [],
      executedTradeKeys: [],
    };

    if (this.filePath) {
      this._load();
    }
  }

  _load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = fs.readFileSync(this.filePath, 'utf8');
      if (!raw.trim()) return;
      const parsed = JSON.parse(raw);
      if (parsed.config) {
        this.data.config = {
          ...DEFAULT_CONFIG,
          ...parsed.config,
          paperMode: true,
          trailingStopLoss: mergeTrailingConfig(DEFAULT_CONFIG.trailingStopLoss, parsed.config.trailingStopLoss),
        };
      }
      if (parsed.daily) {
        this.data.daily = {
          ...createEmptyDailyState(parsed.daily.tradingDate || null),
          ...parsed.daily,
        };
      }
      if (Array.isArray(parsed.logs)) {
        this.data.logs = parsed.logs.slice(0, 500);
      }
      if (Array.isArray(parsed.executedTradeKeys)) {
        this.data.executedTradeKeys = parsed.executedTradeKeys.slice(-200);
      }
    } catch {
      // Keep clean default state if store file is unreadable/corrupt
    }
  }

  save() {
    if (!this.filePath) return;
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(this.data, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  getConfig() {
    return {
      ...this.data.config,
      trailingStopLoss: { ...this.data.config.trailingStopLoss },
      holidays: [...(this.data.config.holidays || [])],
    };
  }

  updateConfig(patch) {
    if (patch && patch.paperMode === false) {
      throw new Error('Safety block: Real-money trading is disabled. paperMode must remain true.');
    }
    const next = {
      ...this.data.config,
      ...patch,
      paperMode: true,
      trailingStopLoss: mergeTrailingConfig(this.data.config.trailingStopLoss, patch?.trailingStopLoss),
    };
    if (Array.isArray(patch.holidays)) {
      next.holidays = patch.holidays.map((h) => String(h).trim()).filter(Boolean);
    }
    this.data.config = next;
    this.save();
    return this.getConfig();
  }

  getDaily() {
    return this.data.daily;
  }

  setDaily(dailyState) {
    this.data.daily = {
      ...dailyState,
      updatedAt: new Date().toISOString(),
    };
    this.save();
    return this.data.daily;
  }

  resetForNewDay(tradingDate) {
    this.data.daily = createEmptyDailyState(tradingDate);
    this.save();
    return this.data.daily;
  }

  hasExecutedTradeKey(key) {
    return this.data.executedTradeKeys.includes(key);
  }

  recordExecutedTradeKey(key) {
    if (!key) return;
    if (!this.data.executedTradeKeys.includes(key)) {
      this.data.executedTradeKeys.push(key);
      if (this.data.executedTradeKeys.length > 200) {
        this.data.executedTradeKeys = this.data.executedTradeKeys.slice(-200);
      }
      this.save();
    }
  }

  appendLog(entry) {
    this.data.logs.unshift(entry);
    if (this.data.logs.length > 500) {
      this.data.logs.length = 500;
    }
    this.save();
  }

  getLogs() {
    return this.data.logs;
  }

  clearLogs() {
    this.data.logs = [];
    this.save();
  }
}
