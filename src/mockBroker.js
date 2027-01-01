/**
 * Local MegaBull-compatible Paper Trading Simulator for offline / after-hours testing.
 * Mirrors exact schemas from https://api.megabull.in/api-docs/api-key.
 */

const LOT_SIZE = 65;

function buildMockCsvAndPrices() {
  const rows = ['tradingSymbol,instrumentName,instrumentToken,exchange,segment,expiry,lotSize,strike,optionType,lastPrice'];
  const prices = new Map();

  // NIFTY Spot
  rows.push('NIFTY 50,NIFTY 50,256265,NSE,INDICES,,1,,,24500.00');
  prices.set('256265', {
    instrumentToken: '256265',
    displayName: 'NIFTY 50',
    exchange: 'NSE',
    ltp: 24500.0,
  });

  const expiries = [
    { code: '26DEC31', iso: '2026-12-31' },
    { code: '27JAN07', iso: '2027-01-07' },
    { code: '27JAN28', iso: '2027-01-28' },
  ];

  const strikes = [];
  for (let s = 23800; s <= 25200; s += 100) {
    strikes.push(s);
  }

  let tokenSeq = 45001;
  expiries.forEach((exp, expIdx) => {
    const timePremium = 65 + expIdx * 75;
    strikes.forEach((strike) => {
      const spot = 24500;
      const ceIntrinsic = Math.max(0, spot - strike);
      const peIntrinsic = Math.max(0, strike - spot);
      const moneyness = Math.abs(spot - strike) / 100;
      const extrinsic = Math.max(8, Number((timePremium * Math.exp(-0.18 * moneyness)).toFixed(2)));

      const cePrice = Number((ceIntrinsic + extrinsic).toFixed(2));
      const pePrice = Number((peIntrinsic + extrinsic).toFixed(2));

      const ceSym = `NIFTY${exp.code}${strike}CE`;
      const ceTok = String(tokenSeq++);
      rows.push(`${ceSym},NIFTY ${exp.iso} ${strike} CE,${ceTok},NFO,NFO-OPT,${exp.iso},${LOT_SIZE},${strike},CE,${cePrice}`);
      prices.set(ceTok, { instrumentToken: ceTok, displayName: ceSym, exchange: 'NFO', ltp: cePrice });

      const peSym = `NIFTY${exp.code}${strike}PE`;
      const peTok = String(tokenSeq++);
      rows.push(`${peSym},NIFTY ${exp.iso} ${strike} PE,${peTok},NFO,NFO-OPT,${exp.iso},${LOT_SIZE},${strike},PE,${pePrice}`);
      prices.set(peTok, { instrumentToken: peTok, displayName: peSym, exchange: 'NFO', ltp: pePrice });
    });
  });

  return { csvText: rows.join('\n'), prices };
}

export class MockMegaBullBroker {
  constructor(options = {}) {
    this.onLog = options.onLog || (() => {});
    const { csvText, prices } = buildMockCsvAndPrices();
    this.csvText = csvText;
    this.prices = prices;
    this.virtualMoney = 500000;
    this.orders = [];
    this.positions = new Map();
    this.nextOrderId = 1001;
    this.autoTick = options.autoTick !== false;
  }

  _log(method, path, requestBody, status, responseBody) {
    this.onLog({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      mode: 'MOCK',
      method,
      path,
      requestBody: requestBody ?? null,
      status,
      durationMs: 2,
      responseBody,
      ok: status >= 200 && status < 300,
    });
  }

  tickPrices() {
    for (const [token, info] of this.prices.entries()) {
      if (token === '256265') continue;
      const pct = (Math.random() - 0.49) * 0.015;
      const next = Math.max(0.5, Math.round((info.ltp * (1 + pct)) * 20) / 20);
      info.ltp = Number(next.toFixed(2));
    }
    this._evaluatePendingOrders();
  }

  setMockLtp(instrumentToken, newLtp) {
    const info = this.prices.get(String(instrumentToken));
    if (!info) throw new Error(`Unknown mock instrument token: ${instrumentToken}`);
    info.ltp = Number(Number(newLtp).toFixed(2));
    this._evaluatePendingOrders();
    return { ...info };
  }

  _evaluatePendingOrders() {
    for (const order of this.orders) {
      if (order.status !== 'PENDING') continue;
      const ltp = this.prices.get(order.instrumentToken)?.ltp;
      if (ltp === undefined) continue;

      let shouldFill = false;
      let fillPrice = ltp;

      if (order.executionType === 'LIMIT') {
        if (order.type === 'BUY' && ltp <= order._limitPrice) {
          shouldFill = true;
          fillPrice = order._limitPrice;
        } else if (order.type === 'SELL' && ltp >= order._limitPrice) {
          shouldFill = true;
          fillPrice = order._limitPrice;
        }
      } else if (order.executionType === 'SL') {
        if (order.type === 'BUY' && ltp >= order._triggerPrice) {
          shouldFill = true;
          fillPrice = ltp;
        } else if (order.type === 'SELL' && ltp <= order._triggerPrice) {
          shouldFill = true;
          fillPrice = ltp;
        }
      }

      if (shouldFill) {
        this._fillOrder(order, fillPrice);
      }
    }
  }

  _fillOrder(order, fillPrice) {
    order.status = 'COMPLETE';
    order.price = Number(fillPrice.toFixed(2));
    order.lotSize = null;
    order.modifiedTimestamp = new Date().toISOString();

    const token = order.instrumentToken;
    const lotSize = token === '256265' ? 1 : LOT_SIZE;
    let pos = this.positions.get(token);
    if (!pos) {
      pos = {
        instrumentToken: token,
        instrumentName: order.instrumentName,
        duration: order.duration,
        qty: 0,
        lotSize,
        type: 'NEUTRAL',
        priceAvg: 0,
        pl: 0,
        avgBuyPrice: 0,
        avgSellPrice: 0,
      };
      this.positions.set(token, pos);
    }

    const signedQty = order.type === 'BUY' ? order.qty : -order.qty;
    const prevQty = pos.qty;
    const newQty = prevQty + signedQty;

    if (prevQty === 0) {
      if (signedQty > 0) {
        pos.avgBuyPrice = order.price;
        pos.priceAvg = order.price;
        pos.type = 'LONG';
      } else {
        pos.avgSellPrice = order.price;
        pos.priceAvg = order.price;
        pos.type = 'SHORT';
      }
      pos.qty = newQty;
    } else if ((prevQty > 0 && signedQty > 0) || (prevQty < 0 && signedQty < 0)) {
      const totalAbs = Math.abs(prevQty) + Math.abs(signedQty);
      const weighted = (pos.priceAvg * Math.abs(prevQty) + order.price * Math.abs(signedQty)) / totalAbs;
      pos.priceAvg = Number(weighted.toFixed(2));
      if (newQty > 0) pos.avgBuyPrice = pos.priceAvg;
      else pos.avgSellPrice = pos.priceAvg;
      pos.qty = newQty;
    } else {
      // Closing or flipping
      const closedQty = Math.min(Math.abs(prevQty), Math.abs(signedQty));
      const pnlDelta = prevQty > 0
        ? (order.price - pos.priceAvg) * closedQty
        : (pos.priceAvg - order.price) * closedQty;
      pos.pl = Number((pos.pl + pnlDelta).toFixed(2));
      this.virtualMoney = Number((this.virtualMoney + pnlDelta - 20).toFixed(2));
      pos.qty = newQty;
      if (newQty === 0) {
        pos.type = 'NEUTRAL';
        pos.priceAvg = 0;
        pos.avgBuyPrice = 0;
        pos.avgSellPrice = 0;
      } else if (newQty > 0) {
        pos.type = 'LONG';
        if (prevQty < 0) {
          pos.avgBuyPrice = order.price;
          pos.avgSellPrice = 0;
          pos.priceAvg = order.price;
        }
      } else {
        pos.type = 'SHORT';
        if (prevQty > 0) {
          pos.avgSellPrice = order.price;
          pos.avgBuyPrice = 0;
          pos.priceAvg = order.price;
        }
      }
    }
  }

  _computeBlockedMargin() {
    let blocked = 0;
    for (const pos of this.positions.values()) {
      if (pos.qty !== 0) {
        blocked += Math.abs(pos.qty) * pos.priceAvg;
      }
    }
    for (const o of this.orders) {
      if (o.status === 'PENDING' && o.type === 'BUY') {
        blocked += o.qty * (o._limitPrice || o._triggerPrice || 100);
      }
    }
    return Number(blocked.toFixed(2));
  }

  getUser() {
    const blocked = this._computeBlockedMargin();
    const res = {
      firstName: 'Demo',
      lastName: 'Trader',
      phoneNumber: '+91-9000000000',
      emailId: 'demo@strikeflow.local',
      virtualMoney: this.virtualMoney,
      virtualMoneyBlocked: blocked,
      virtualMoneyLeft: Math.max(0, Math.floor(this.virtualMoney - blocked)),
      brokerage: 20,
      partner: 0,
      notificationCount: 0,
      premiumType: 'FREE',
      premiumExpiry: null,
    };
    this._log('GET', '/api/user/my', null, 200, res);
    return res;
  }

  downloadInstrumentsCsv() {
    this._log('GET', '/api/marketwatch/instruments', null, 200, {
      downloadUrl: 'mock://Instrument-prod.csv',
      rows: this.prices.size,
    });
    return { downloadUrl: 'mock://Instrument-prod.csv', csvText: this.csvText };
  }

  getLtp(instrumentToken) {
    const info = this.prices.get(String(instrumentToken));
    if (!info) {
      const err = { status: 'BAD_REQUEST', error: 'ValidationException', message: ['Script not found!'], path: `/api/marketwatch/ltp/${instrumentToken}` };
      this._log('GET', `/api/marketwatch/ltp/${instrumentToken}`, null, 400, err);
      throw Object.assign(new Error('Script not found!'), { status: 400, body: err });
    }
    const res = { ...info };
    this._log('GET', `/api/marketwatch/ltp/${instrumentToken}`, null, 200, res);
    return res;
  }

  _validateOrderPriceRules(method, apiPath, orderParams, { type, orderType, price, triggerPrice, ltp }) {
    if (orderType === 'LIMIT' && price <= 0) {
      throw this._badRequest(method, apiPath, orderParams, 'Invalid price, Please enter LIMIT price greater than 0');
    }
    if (orderType === 'SL') {
      if (triggerPrice <= 0) {
        throw this._badRequest(method, apiPath, orderParams, 'Invalid trigger Price, Please enter trigger price greater than 0');
      }
      if (ltp !== undefined) {
        if (type === 'BUY' && triggerPrice <= ltp) {
          throw this._badRequest(method, apiPath, orderParams, 'Invalid trigger Price, Please enter trigger price greater than current price');
        }
        if (type === 'SELL' && triggerPrice >= ltp) {
          throw this._badRequest(method, apiPath, orderParams, 'Invalid trigger Price, Please enter trigger price lesser than current price');
        }
      }
    }
  }

  placeOrder(orderParams) {
    const token = String(orderParams.instrumentToken);
    const info = this.prices.get(token);
    if (!info) {
      const err = { status: 'BAD_REQUEST', error: 'OrderException', message: ['Script not found!'], path: '/api/order/buysell' };
      this._log('POST', '/api/order/buysell', orderParams, 400, err);
      throw Object.assign(new Error('Script not found!'), { status: 400, body: err });
    }

    const qty = Number(orderParams.qty);
    const lotSize = token === '256265' ? 1 : LOT_SIZE;
    if (!Number.isInteger(qty) || qty <= 0) {
      throw this._badRequest('POST', '/api/order/buysell', orderParams, 'Invalid quantity, Please enter quantity greater than 0');
    }
    if (qty % lotSize !== 0) {
      throw this._badRequest('POST', '/api/order/buysell', orderParams, `Invalid quantity, Please enter quantity based on lot size (${lotSize})`);
    }
    if (qty >= 10000) {
      throw this._badRequest('POST', '/api/order/buysell', orderParams, 'Invalid quantity, Please enter quantity lesser than 10000');
    }

    const ltp = info.ltp;
    const { type, duration, orderType } = orderParams;
    const price = Number(orderParams.price || 0);
    const triggerPrice = Number(orderParams.triggerPrice || 0);

    this._validateOrderPriceRules('POST', '/api/order/buysell', orderParams, { type, orderType, price, triggerPrice, ltp });

    const now = new Date().toISOString();
    const order = {
      id: this.nextOrderId++,
      instrumentToken: token,
      instrumentName: info.displayName,
      executionType: orderType,
      qty,
      lotSize,
      type,
      duration,
      orderType: type,
      price: orderType === 'LIMIT' ? price : 0,
      status: 'PENDING',
      msg: null,
      createdTimestamp: now,
      modifiedTimestamp: now,
      _limitPrice: price,
      _triggerPrice: triggerPrice,
    };

    // Match MegaBull rule: MKT fills immediately; BUY LIMIT >= ltp or SELL LIMIT <= ltp is marketable and fills immediately
    const isMarketableLimit =
      orderType === 'LIMIT' &&
      ((type === 'BUY' && price >= ltp) || (type === 'SELL' && price <= ltp));

    this.orders.unshift(order);
    if (orderType === 'MKT' || isMarketableLimit) {
      this._fillOrder(order, ltp);
    }

    const publicOrder = this._sanitizeOrder(order);
    this._log('POST', '/api/order/buysell', orderParams, 200, publicOrder);
    return publicOrder;
  }

  modifyOrder(orderId, orderParams) {
    const order = this.orders.find((o) => o.id === Number(orderId));
    if (!order) {
      throw this._badRequest('PUT', `/api/order/buysell/${orderId}`, orderParams, 'Sorry your order not found!');
    }
    if (order.status !== 'PENDING') {
      throw this._badRequest('PUT', `/api/order/buysell/${orderId}`, orderParams, 'Sorry your order not in pending state!');
    }

    const ltp = this.prices.get(order.instrumentToken)?.ltp;
    const orderType = orderParams.orderType || order.executionType;
    const price = Number(orderParams.price ?? order._limitPrice ?? 0);
    const triggerPrice = Number(orderParams.triggerPrice ?? order._triggerPrice ?? 0);

    this._validateOrderPriceRules('PUT', `/api/order/buysell/${orderId}`, orderParams, {
      type: order.type,
      orderType,
      price,
      triggerPrice,
      ltp,
    });

    order.qty = Number(orderParams.qty ?? order.qty);
    order.executionType = orderType;
    order.duration = orderParams.duration || order.duration;
    order._limitPrice = price;
    order._triggerPrice = triggerPrice;
    order.price = order.executionType === 'LIMIT' ? order._limitPrice : 0;
    order.modifiedTimestamp = new Date().toISOString();

    this._evaluatePendingOrders();
    const publicOrder = this._sanitizeOrder(order);
    this._log('PUT', `/api/order/buysell/${orderId}`, orderParams, 200, publicOrder);
    return publicOrder;
  }

  getOrders() {
    this._evaluatePendingOrders();
    const open = this.orders.filter((o) => o.status === 'PENDING').map((o) => this._sanitizeOrder(o));
    const executed = this.orders.filter((o) => o.status !== 'PENDING').map((o) => this._sanitizeOrder(o));
    const res = { open, executed };
    this._log('GET', '/api/order/my', null, 200, res);
    return res;
  }

  bulkCancelOrders(orderIds) {
    const results = orderIds.map((rawId) => {
      const id = Number(rawId);
      const order = this.orders.find((o) => o.id === id);
      if (!order) {
        return { id, status: 'FAILED', instrumentName: null, msg: 'Sorry your order not found!' };
      }
      if (order.status !== 'PENDING') {
        return { id, status: 'FAILED', instrumentName: null, msg: 'Sorry your order not in pending state!' };
      }
      order.status = 'CANCELLED';
      order.lotSize = null;
      order.modifiedTimestamp = new Date().toISOString();
      return { id, status: 'SUCCESS', instrumentName: order.instrumentName, msg: null };
    });
    this._log('PUT', '/api/order/bulk/cancel', orderIds, 200, results);
    return results;
  }

  getPositions() {
    const list = Array.from(this.positions.values());
    this._log('GET', '/api/position/my', null, 200, list);
    return list;
  }

  _sanitizeOrder(o) {
    const { _limitPrice, _triggerPrice, ...rest } = o;
    return {
      ...rest,
      triggerPrice: o.executionType === 'SL' ? _triggerPrice : undefined,
    };
  }

  _badRequest(method, path, reqBody, message) {
    const err = { status: 'BAD_REQUEST', error: 'OrderValidationException', message: [message], path };
    this._log(method, path, reqBody, 400, err);
    return Object.assign(new Error(message), { status: 400, body: err });
  }
}
