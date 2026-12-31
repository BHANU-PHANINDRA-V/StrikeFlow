/**
 * Parses MegaBull instrument CSV text and extracts NIFTY options metadata.
 */

const MONTH_MAP = {
  JAN: '01', FEB: '02', MAR: '03', APR: '04', MAY: '05', JUN: '06',
  JUL: '07', AUG: '08', SEP: '09', OCT: '10', NOV: '11', DEC: '12',
};

/**
 * Splits a single CSV line handling quoted values.
 * @param {string} line
 * @returns {string[]}
 */
export function parseCsvLine(line) {
  const result = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

/**
 * Extracts NIFTY option attributes (strike, optionType, expiryLabel) from a trading symbol or name.
 * Supports common NSE formats such as:
 * - NIFTY26JAN24000CE / NIFTY2610824500PE / NIFTY26D3024000CE
 * - NIFTY 30 DEC 24000 CE / NIFTY 24000 CE 30DEC26
 * @param {string} tradingSymbol
 * @param {string} instrumentName
 * @returns {{ isNiftyOption: boolean, strike: number|null, optionType: 'CE'|'PE'|null, expiryCode: string|null }}
 */
export function parseNiftyOptionSymbol(tradingSymbol = '', instrumentName = '') {
  const sym = tradingSymbol.toUpperCase().replace(/\s+/g, '');
  const name = instrumentName.toUpperCase().trim();

  const isNifty =
    (sym.startsWith('NIFTY') && !sym.startsWith('NIFTYNXT') && !sym.startsWith('NIFTYIT') && !sym.startsWith('NIFTYMID')) ||
    (/^NIFTY\b/.test(name) && !/^NIFTY\s*(NXT|IT|MID|FIN|BANK)/.test(name));

  if (!isNifty) {
    return { isNiftyOption: false, strike: null, optionType: null, expiryCode: null };
  }

  // Format 1a: Compact NSE symbol like NIFTY26JAN24000CE, NIFTY2610824500PE, NIFTY26O1525000CE
  let match = sym.match(/^NIFTY(\d{2}(?:[A-Z]{3}|[A-Z0-9]\d{2}))(\d{4,6}(?:\.\d+)?)(CE|PE)$/);
  if (match) {
    return {
      isNiftyOption: true,
      expiryCode: match[1],
      strike: Number(match[2]),
      optionType: match[3],
    };
  }

  // Format 1b: DDMMMYY or DDMMMYYYY before strike, e.g. NIFTY31DEC2624500CE or NIFTY31DEC202624500CE
  match = sym.match(/^NIFTY(\d{1,2}[A-Z]{3}(?:20\d{2}|\d{2}))(\d{4,6}(?:\.\d+)?)(CE|PE)$/);
  if (match) {
    return {
      isNiftyOption: true,
      expiryCode: match[1],
      strike: Number(match[2]),
      optionType: match[3],
    };
  }

  // Format 2: Spaced or hyphenated display name / symbol like:
  // "NIFTY 30 DEC 24000 CE", "NIFTY 31 DEC 2026 CE 24500", "NIFTY-31Dec2026-24500-CE"
  const upperBoth = `${tradingSymbol} ${instrumentName}`.toUpperCase().replace(/[-_]/g, ' ');
  const typeMatch = upperBoth.match(/\b(CE|PE)\b/) || sym.match(/(CE|PE)$/);
  if (!typeMatch) {
    return { isNiftyOption: false, strike: null, optionType: null, expiryCode: null };
  }
  const optionType = typeMatch[1];

  const expirySpaced = upperBoth.match(/\b(\d{1,2}\s*[A-Z]{3}(?:\s*\d{2,4})?|\d{4}-\d{2}-\d{2}|[A-Z]{3}\s*\d{2,4})\b/);
  const expiryCode = expirySpaced ? expirySpaced[1].replace(/\s+/g, '') : null;

  const withoutExpiry = expirySpaced ? upperBoth.replace(expirySpaced[0], ' ') : upperBoth;
  const spacedStrike =
    withoutExpiry.match(/\b(\d{4,6}(?:\.\d+)?)\s*(?:CE|PE)\b/) ||
    withoutExpiry.match(/\b(?:CE|PE)\s*(\d{4,6}(?:\.\d+)?)\b/);
  let strike = spacedStrike ? Number(spacedStrike[1]) : null;
  if (!strike && sym.endsWith(optionType)) {
    const tailDigits = sym.slice(0, -2).match(/(\d{4,6})$/);
    if (tailDigits) strike = Number(tailDigits[1]);
  }

  if (strike === null) {
    return { isNiftyOption: false, strike: null, optionType: null, expiryCode: null };
  }

  return {
    isNiftyOption: true,
    strike,
    optionType,
    expiryCode,
  };
}

const NSE_WEEKLY_MONTH_MAP = {
  '1': '01', '2': '02', '3': '03', '4': '04', '5': '05', '6': '06',
  '7': '07', '8': '08', '9': '09', O: '10', N: '11', D: '12',
};

/**
 * Formats an expiry string into a clean ISO YYYY-MM-DD label whenever determinable.
 * Handles ISO dates, NSE compact weekly codes (e.g. "27105", "26O15", "26D30"),
 * DDMMMYY codes (e.g. "31DEC26"), and monthly codes combined with instrumentName day ("NIFTY 25 JAN 20950 CE").
 * @param {string|null} rawExpiry
 * @param {string|null} expiryCode
 * @param {string|null} [instrumentName]
 * @returns {string}
 */
export function normalizeExpiryLabel(rawExpiry, expiryCode, instrumentName = '') {
  if (rawExpiry && rawExpiry !== 'null') {
    const isoMatch = rawExpiry.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
    return rawExpiry;
  }
  if (!expiryCode) return 'UNKNOWN';

  // Weekly compact NSE format: YYMDD where M is 1-9 or O/N/D (e.g. 27105 -> 2027-01-05, 26O15 -> 2026-10-15)
  const weekly = expiryCode.match(/^(\d{2})([1-9OND])(\d{2})$/);
  if (weekly && NSE_WEEKLY_MONTH_MAP[weekly[2]]) {
    return `20${weekly[1]}-${NSE_WEEKLY_MONTH_MAP[weekly[2]]}-${weekly[3]}`;
  }

  // DDMMMYY or DDMMMYYYY (e.g. 31DEC26 -> 2026-12-31)
  const ddmmyy = expiryCode.match(/^(\d{1,2})([A-Z]{3})(\d{2,4})$/);
  if (ddmmyy && MONTH_MAP[ddmmyy[2]]) {
    const year = ddmmyy[3].length === 2 ? `20${ddmmyy[3]}` : ddmmyy[3];
    return `${year}-${MONTH_MAP[ddmmyy[2]]}-${ddmmyy[1].padStart(2, '0')}`;
  }

  // Monthly format YYMMM (e.g. 27JAN) — extract day from instrumentName if present ("NIFTY 25 JAN 20950 CE")
  const monthly = expiryCode.match(/^(\d{2})([A-Z]{3})$/);
  if (monthly && MONTH_MAP[monthly[2]]) {
    const mm = MONTH_MAP[monthly[2]];
    const nameMatch = String(instrumentName || '').toUpperCase().match(new RegExp(`\\b(\\d{1,2})\\s*${monthly[2]}\\b`));
    if (nameMatch) {
      return `20${monthly[1]}-${mm}-${nameMatch[1].padStart(2, '0')}`;
    }
    return `20${monthly[1]}-${monthly[2]}`;
  }
  return expiryCode;
}

/**
 * Parses full CSV text from MegaBull instruments endpoint.
 * Handles dynamic column headers while prioritizing tradingSymbol, instrumentName, instrumentToken.
 * @param {string} csvText
 * @returns {{ totalCount: number, instruments: Array<object>, niftyOptions: Array<object> }}
 */
export function parseInstrumentsCsv(csvText) {
  const lines = csvText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) {
    return { totalCount: 0, instruments: [], niftyOptions: [] };
  }

  const headers = parseCsvLine(lines[0]).map((h) => h.replace(/^\uFEFF/, ''));
  const colIndex = {};
  headers.forEach((h, idx) => {
    colIndex[h] = idx;
    colIndex[h.toLowerCase()] = idx;
  });

  const getCol = (row, ...names) => {
    for (const name of names) {
      const idx = colIndex[name] ?? colIndex[name.toLowerCase()];
      if (idx !== undefined && row[idx] !== undefined) return row[idx];
    }
    return '';
  };

  const instruments = [];
  const niftyOptions = [];

  for (let i = 1; i < lines.length; i++) {
    const row = parseCsvLine(lines[i]);
    if (row.length < 2) continue;

    const tradingSymbol = getCol(row, 'tradingSymbol', 'tradingsymbol', 'symbol');
    const instrumentName = getCol(row, 'instrumentName', 'instrumentname', 'displayName', 'name');
    const instrumentToken = getCol(row, 'instrumentToken', 'instrumenttoken', 'token');
    if (!instrumentToken) continue;

    const exchange = getCol(row, 'exchange') || null;
    const segment = getCol(row, 'segment') || null;
    const rawExpiry = getCol(row, 'expiry') || null;
    const rawLotSize = getCol(row, 'lotSize', 'lotsize', 'lot_size');
    const rawStrike = getCol(row, 'strike', 'strikePrice');
    const rawOptType = getCol(row, 'optionType', 'option_type', 'instrumentType');
    const rawLastPrice = getCol(row, 'lastPrice', 'last_price');

    const item = {
      instrumentToken: String(instrumentToken),
      tradingSymbol: tradingSymbol || instrumentName,
      instrumentName: instrumentName || tradingSymbol,
      exchange,
      segment,
      lotSize: rawLotSize ? Number(rawLotSize) : null,
      lastPrice: rawLastPrice ? Number(rawLastPrice) : null,
    };

    instruments.push(item);

    const parsed = parseNiftyOptionSymbol(item.tradingSymbol, item.instrumentName);
    const explicitOpt = (rawOptType === 'CE' || rawOptType === 'PE') ? rawOptType : null;
    const isNiftyOpt =
      parsed.isNiftyOption ||
      (segment === 'NFO-OPT' && /^NIFTY\b/i.test(item.tradingSymbol) && explicitOpt !== null);

    if (isNiftyOpt) {
      const strike = rawStrike && Number(rawStrike) > 0 ? Number(rawStrike) : parsed.strike;
      const optionType = explicitOpt || parsed.optionType;
      if (strike && optionType) {
        niftyOptions.push({
          ...item,
          exchange: exchange || 'NFO',
          segment: segment || 'NFO-OPT',
          strike,
          optionType,
          expiry: normalizeExpiryLabel(rawExpiry, parsed.expiryCode, item.instrumentName),
          lotSize: item.lotSize || null,
        });
      }
    }
  }

  niftyOptions.sort((a, b) => {
    if (a.expiry !== b.expiry) return a.expiry.localeCompare(b.expiry);
    if (a.strike !== b.strike) return a.strike - b.strike;
    return a.optionType.localeCompare(b.optionType);
  });

  return {
    totalCount: instruments.length,
    instruments,
    niftyOptions,
  };
}
