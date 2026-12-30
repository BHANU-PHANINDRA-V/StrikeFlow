/**
 * Asia/Kolkata (IST, UTC+05:30) timezone utilities and NSE trading-day calendar.
 * Never depends on the host OS local timezone.
 */

export const IST_TIMEZONE = 'Asia/Kolkata';
export const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

const istFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: IST_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
  weekday: 'short',
});

const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Extracts IST date/time components for any Date or epoch ms.
 * @param {Date|number} [input]
 */
export function getIstParts(input = Date.now()) {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid timestamp for IST conversion: ${input}`);
  }
  const parts = {};
  for (const p of istFormatter.formatToParts(date)) {
    if (p.type !== 'literal') {
      parts[p.type] = p.value;
    }
  }
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  // Intl hour12:false can return "24" for midnight in some ICU builds
  const hour = Number(parts.hour) === 24 ? 0 : Number(parts.hour);
  const minute = Number(parts.minute);
  const second = Number(parts.second);
  const dateStr = `${parts.year}-${parts.month}-${parts.day}`;
  const timeStr = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;
  const secondsOfDay = hour * 3600 + minute * 60 + second;

  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    weekday: parts.weekday,
    dateStr,
    timeStr,
    secondsOfDay,
    isoIst: `${dateStr}T${timeStr}+05:30`,
    epochMs: date.getTime(),
  };
}

/**
 * Formats an epoch ms or Date as "[HH:MM:SS IST]".
 * @param {Date|number} [input]
 */
export function formatIstLogTime(input = Date.now()) {
  const { timeStr } = getIstParts(input);
  return `${timeStr} IST`;
}

/**
 * Parses an IST date + time into UTC epoch ms and UTC ISO string.
 * @param {string} dateStr YYYY-MM-DD
 * @param {string} timeStr HH:MM or HH:MM:SS
 */
export function istDateTimeToUtc(dateStr, timeStr = '00:00:00') {
  const normalizedTime = timeStr.length === 5 ? `${timeStr}:00` : timeStr;
  const parsed = new Date(`${dateStr}T${normalizedTime}+05:30`);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid IST date/time: ${dateStr} ${timeStr}`);
  }
  return {
    epochMs: parsed.getTime(),
    utcIso: parsed.toISOString(),
  };
}

/**
 * Parses a Breeze historical candle datetime string ("YYYY-MM-DD HH:MM:SS" in IST, or ISO)
 * into IST parts and epoch ms.
 * @param {string} rawDatetime
 */
export function parseBreezeIstDatetime(rawDatetime) {
  if (!rawDatetime || typeof rawDatetime !== 'string') return null;
  const trimmed = rawDatetime.trim();

  // Format 1: "YYYY-MM-DD HH:MM:SS" (Breeze historicalcharts IST format)
  const m = trimmed.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})$/);
  if (m) {
    const dt = new Date(`${m[1]}T${m[2]}+05:30`);
    if (Number.isNaN(dt.getTime())) return null;
    return getIstParts(dt);
  }

  // Format 2: ISO with timezone offset or Z
  const iso = new Date(trimmed);
  if (!Number.isNaN(iso.getTime())) {
    return getIstParts(iso);
  }

  return null;
}

/**
 * Converts YYYY-MM-DD to Breeze REST expiry ISO string ("YYYY-MM-DDT06:00:00.000Z")
 * and Breeze WebSocket/SecurityMaster DD-MMM-YYYY string ("31-Dec-2026").
 * @param {string} expiryIsoDate YYYY-MM-DD
 */
export function formatBreezeExpiry(expiryIsoDate) {
  const m = String(expiryIsoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return { iso: '', dmy: '', dmyUpper: '' };
  const [, yyyy, mm, dd] = m;
  const monIdx = Number(mm) - 1;
  const mon = MONTH_ABBR[monIdx] || 'Jan';
  return {
    iso: `${yyyy}-${mm}-${dd}T06:00:00.000Z`,
    dmy: `${dd}-${mon}-${yyyy}`,
    dmyUpper: `${dd}-${mon.toUpperCase()}-${yyyy}`,
  };
}

/**
 * Validates whether a given IST date is a valid NSE trading day
 * (not Saturday/Sunday and not in the configured holiday set).
 * @param {string} dateStr YYYY-MM-DD in IST
 * @param {string[]} [holidays] Array of YYYY-MM-DD strings
 */
export function isTradingDay(dateStr, holidays = []) {
  const { epochMs } = istDateTimeToUtc(dateStr, '12:00:00');
  const { weekday } = getIstParts(epochMs);
  if (weekday === 'Sat' || weekday === 'Sun') {
    return { valid: false, reason: `Weekend (${weekday})` };
  }
  const holidaySet = new Set((holidays || []).map((h) => String(h).trim()));
  if (holidaySet.has(dateStr)) {
    return { valid: false, reason: `Market holiday (${dateStr})` };
  }
  return { valid: true, reason: 'Regular trading day' };
}

/**
 * Converts HH:MM or HH:MM:SS into seconds since midnight IST.
 * @param {string} hhmmss
 */
export function parseTimeToSeconds(hhmmss) {
  const parts = String(hhmmss).split(':').map(Number);
  const h = parts[0] || 0;
  const m = parts[1] || 0;
  const s = parts[2] || 0;
  return h * 3600 + m * 60 + s;
}
