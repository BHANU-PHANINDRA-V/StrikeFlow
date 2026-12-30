import { getIstParts, istDateTimeToUtc, parseBreezeIstDatetime } from './istClock.js';

const OPENING_MINUTES = ['09:15', '09:16', '09:17'];

/**
 * Normalizes a raw Breeze candle record into numeric OHLC with IST metadata.
 * @param {object} raw
 */
export function normalizeCandle(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const ist = parseBreezeIstDatetime(raw.datetime || raw.time || raw.timestamp);
  if (!ist) return null;

  const open = Number(raw.open);
  const high = Number(raw.high);
  const low = Number(raw.low);
  const close = Number(raw.close);
  const volume = raw.volume !== undefined ? Number(raw.volume) : 0;

  return {
    datetimeIst: `${ist.dateStr} ${ist.timeStr}`,
    dateStr: ist.dateStr,
    minuteKey: `${String(ist.hour).padStart(2, '0')}:${String(ist.minute).padStart(2, '0')}`,
    epochMs: ist.epochMs,
    open,
    high,
    low,
    close,
    volume: Number.isFinite(volume) ? volume : 0,
  };
}

/**
 * Validates OHLC numerical integrity for a single candle.
 * @param {object} c
 */
export function isValidOhlcValues(c) {
  if (!c) return false;
  const nums = [c.open, c.high, c.low, c.close];
  if (nums.some((n) => !Number.isFinite(n) || n <= 0)) return false;
  if (c.high < c.low) return false;
  if (c.high < Math.max(c.open, c.close)) return false;
  if (c.low > Math.min(c.open, c.close)) return false;
  return true;
}

/**
 * Validates the three 1-minute opening candles (09:15, 09:16, 09:17 IST)
 * and builds the local 3-minute opening candle.
 *
 * Rules:
 * - All 3 candles (09:15, 09:16, 09:17) must be present.
 * - All timestamps must belong to `tradingDateIst`.
 * - No duplicates or missing minutes.
 * - All OHLC values must be finite, positive, and structurally valid.
 *
 * @param {Array<object>} rawCandles
 * @param {string} tradingDateIst YYYY-MM-DD
 */
export function buildAndValidateThreeMinCandle(rawCandles, tradingDateIst) {
  if (!Array.isArray(rawCandles) || rawCandles.length === 0) {
    return { valid: false, reason: 'No one-minute candles returned.', candles: [], threeMinCandle: null };
  }

  const normalized = [];
  for (const raw of rawCandles) {
    const c = normalizeCandle(raw);
    if (!c) {
      return { valid: false, reason: `Invalid candle timestamp: ${raw?.datetime}`, candles: [], threeMinCandle: null };
    }
    if (c.dateStr !== tradingDateIst) {
      continue;
    }
    if (OPENING_MINUTES.includes(c.minuteKey)) {
      normalized.push(c);
    }
  }

  // Check duplicates
  const byMinute = new Map();
  for (const c of normalized) {
    if (byMinute.has(c.minuteKey)) {
      return {
        valid: false,
        reason: `Duplicate ${c.minuteKey} IST candle detected.`,
        candles: normalized,
        threeMinCandle: null,
      };
    }
    if (!isValidOhlcValues(c)) {
      return {
        valid: false,
        reason: `Invalid OHLC values in ${c.minuteKey} IST candle.`,
        candles: normalized,
        threeMinCandle: null,
      };
    }
    byMinute.set(c.minuteKey, c);
  }

  // Check missing minutes
  const missing = OPENING_MINUTES.filter((m) => !byMinute.has(m));
  if (missing.length > 0) {
    return {
      valid: false,
      reason: `Missing opening candle(s) for ${missing.map((m) => `${m} IST`).join(', ')}.`,
      candles: Array.from(byMinute.values()),
      threeMinCandle: null,
    };
  }

  const c915 = byMinute.get('09:15');
  const c916 = byMinute.get('09:16');
  const c917 = byMinute.get('09:17');

  const threeMinCandle = {
    tradingDate: tradingDateIst,
    startIst: `${tradingDateIst} 09:15:00`,
    endIst: `${tradingDateIst} 09:18:00`,
    open: c915.open,
    high: Math.max(c915.high, c916.high, c917.high),
    low: Math.min(c915.low, c916.low, c917.low),
    close: c917.close,
    volume: c915.volume + c916.volume + c917.volume,
    complete: true,
    sourceCandles: [c915, c916, c917],
  };

  if (!isValidOhlcValues(threeMinCandle)) {
    return {
      valid: false,
      reason: 'Aggregated 3-minute OHLC failed structural validation.',
      candles: [c915, c916, c917],
      threeMinCandle: null,
    };
  }

  return {
    valid: true,
    reason: 'All three opening 1-minute candles (09:15, 09:16, 09:17 IST) validated.',
    candles: [c915, c916, c917],
    threeMinCandle,
  };
}

/**
 * Coordinates Breeze market data requests, 3-minute opening candle construction,
 * and live LTP freshness checks.
 */
export class MarketDataService {
  /**
   * @param {{
   *   breezeProvider: () => object,
   *   nowProvider?: () => number,
   *   maxLtpAgeMs?: number,
   *   onLog?: (msg: string, meta?: object) => void,
   * }} options
   */
  constructor(options) {
    this.breezeProvider = options.breezeProvider;
    this.nowProvider = options.nowProvider || (() => Date.now());
    this.maxLtpAgeMs = options.maxLtpAgeMs || 15000;
    this.onLog = options.onLog || (() => {});
    this.latestTicks = new Map(); // 'CE' | 'PE' -> { ltp, timestampMs, source }
  }

  clearTicks() {
    this.latestTicks.clear();
  }

  recordTick(tick) {
    if (!tick || !tick.optionType) return null;
    const ltp = Number(tick.ltp);
    if (!Number.isFinite(ltp) || ltp <= 0) return null;
    const entry = {
      optionType: String(tick.optionType).toUpperCase(),
      ltp,
      timestampMs: tick.timestampMs ?? this.nowProvider(),
      source: tick.source || 'WS',
    };
    this.latestTicks.set(entry.optionType, entry);
    return entry;
  }

  getLatestTick(optionType) {
    return this.latestTicks.get(String(optionType).toUpperCase()) || null;
  }

  isTickFresh(tick, nowMs = this.nowProvider()) {
    if (!tick || !Number.isFinite(tick.ltp) || tick.ltp <= 0) return false;
    const ageMs = nowMs - tick.timestampMs;
    return ageMs >= -5000 && ageMs <= this.maxLtpAgeMs;
  }

  async fetchOpeningThreeMinCandle(breezeContract, tradingDateIst = null) {
    const dateIst = tradingDateIst || getIstParts(this.nowProvider()).dateStr;
    const { utcIso: fromUtc } = istDateTimeToUtc(dateIst, '09:15:00');
    const { utcIso: toUtc } = istDateTimeToUtc(dateIst, '09:18:00');
    const breeze = this.breezeProvider();
    const raw = await breeze.getHistoricalOneMinCandles(breezeContract, fromUtc, toUtc);
    return buildAndValidateThreeMinCandle(raw, dateIst);
  }
}
