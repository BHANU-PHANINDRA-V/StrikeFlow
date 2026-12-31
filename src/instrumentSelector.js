import { toBreezeOptionContract } from './breezeClient.js';

/**
 * Calculates the nearest ATM strike from NIFTY spot LTP.
 * Prefers exact nearest strike from `availableStrikes` if provided; otherwise rounds to `step` (default 50).
 * @param {number} niftyLtp
 * @param {number[]} [availableStrikes]
 * @param {number} [step]
 * @returns {number}
 */
export function calculateAtmStrike(niftyLtp, availableStrikes = [], step = 50) {
  const spot = Number(niftyLtp);
  if (!Number.isFinite(spot) || spot <= 0) {
    throw new Error(`Invalid NIFTY LTP for ATM calculation: ${niftyLtp}`);
  }

  const uniqueStrikes = Array.from(
    new Set((availableStrikes || []).map(Number).filter((n) => Number.isFinite(n) && n > 0))
  ).sort((a, b) => a - b);

  if (uniqueStrikes.length > 0) {
    let best = uniqueStrikes[0];
    let bestDiff = Math.abs(spot - best);
    for (const strike of uniqueStrikes) {
      const diff = Math.abs(spot - strike);
      if (diff < bestDiff) {
        best = strike;
        bestDiff = diff;
      }
    }
    return best;
  }

  return Math.round(spot / step) * step;
}

/**
 * Selects the nearest active weekly expiry (>= tradingDateIst) from MegaBull NIFTY options.
 * @param {Array<object>} niftyOptions
 * @param {string} tradingDateIst YYYY-MM-DD
 * @returns {string}
 */
export function selectNearestWeeklyExpiry(niftyOptions, tradingDateIst) {
  if (!Array.isArray(niftyOptions) || niftyOptions.length === 0) {
    throw new Error('No NIFTY options available in instrument master.');
  }

  const isoExpiries = Array.from(
    new Set(
      niftyOptions
        .map((o) => o.expiry)
        .filter((e) => typeof e === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(e) && e >= tradingDateIst)
    )
  ).sort();

  if (isoExpiries.length === 0) {
    throw new Error(`No valid upcoming NIFTY expiry found on or after ${tradingDateIst}.`);
  }

  return isoExpiries[0];
}

function findClosestOption(candidates, targetStrike) {
  if (!candidates.length) return null;
  const exact = candidates.find((c) => Number(c.strike) === targetStrike);
  if (exact) return { option: exact, exact: true };

  let best = candidates[0];
  let bestDiff = Math.abs(Number(best.strike) - targetStrike);
  for (const c of candidates) {
    const diff = Math.abs(Number(c.strike) - targetStrike);
    if (diff < bestDiff) {
      best = c;
      bestDiff = diff;
    }
  }
  return { option: best, exact: false };
}

function buildSelectedContract(megaBullOpt, fallbackLotSize = 65) {
  const breeze = toBreezeOptionContract(megaBullOpt);
  return {
    tradingSymbol: megaBullOpt.tradingSymbol,
    instrumentName: megaBullOpt.instrumentName,
    strike: Number(megaBullOpt.strike),
    optionType: megaBullOpt.optionType,
    expiry: megaBullOpt.expiry,
    instrumentToken: String(megaBullOpt.instrumentToken),
    lotSize: Number(megaBullOpt.lotSize || fallbackLotSize),
    exchange: megaBullOpt.exchange || 'NFO',
    segment: megaBullOpt.segment || 'NFO-OPT',
    breeze: {
      ...breeze,
      megabullToken: String(megaBullOpt.instrumentToken),
    },
  };
}

/**
 * Selects ATM, nearest weekly expiry, CE (ATM - 200), and PE (ATM + 200) contracts
 * using the MegaBull instrument master and maps each to Breeze identifiers.
 *
 * @param {{
 *   niftyLtp: number,
 *   niftyOptions: Array<object>,
 *   tradingDateIst: string,
 *   ceOffset?: number,
 *   peOffset?: number,
 *   fallbackLotSize?: number,
 * }} params
 */
export function selectStrategyContracts({
  niftyLtp,
  niftyOptions,
  tradingDateIst,
  ceOffset = -200,
  peOffset = 200,
  fallbackLotSize = 65,
}) {
  const expiry = selectNearestWeeklyExpiry(niftyOptions, tradingDateIst);
  const forExpiry = niftyOptions.filter((o) => o.expiry === expiry);
  if (forExpiry.length === 0) {
    throw new Error(`No NIFTY option contracts found for expiry ${expiry}.`);
  }

  const availableStrikes = forExpiry.map((o) => Number(o.strike));
  const atmStrike = calculateAtmStrike(niftyLtp, availableStrikes);

  const desiredCeStrike = atmStrike + ceOffset;
  const desiredPeStrike = atmStrike + peOffset;

  const cePool = forExpiry.filter((o) => o.optionType === 'CE');
  const pePool = forExpiry.filter((o) => o.optionType === 'PE');

  const ceMatch = findClosestOption(cePool, desiredCeStrike);
  const peMatch = findClosestOption(pePool, desiredPeStrike);

  if (!ceMatch || !peMatch) {
    throw new Error(`Could not locate CE (${desiredCeStrike}) and PE (${desiredPeStrike}) for expiry ${expiry}.`);
  }

  const ce = buildSelectedContract(ceMatch.option, fallbackLotSize);
  const pe = buildSelectedContract(peMatch.option, fallbackLotSize);

  return {
    niftyLtp: Number(niftyLtp),
    atmStrike,
    expiry,
    desiredCeStrike,
    desiredPeStrike,
    ceExactMatch: ceMatch.exact,
    peExactMatch: peMatch.exact,
    ce,
    pe,
  };
}
