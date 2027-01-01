const appState = {
  mode: 'MOCK',
  selectedOption: null,
  side: 'BUY',
  duration: 'MIS',
  entryOrderType: 'LIMIT',
  optionTypeFilter: 'ALL',
  searchItems: [],
  brackets: [],
  orders: { open: [], executed: [] },
  positions: [],
  logs: [],
  strategy: null,
  strategyLogs: [],
  stratCfgDirty: false,
};

const $ = (id) => document.getElementById(id);

function fmtInr(num) {
  if (num === null || num === undefined || Number.isNaN(Number(num))) return '--';
  return '₹' + Number(num).toLocaleString('en-IN', { maximumFractionDigits: 2 });
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = data.error || (data.details?.message?.join('; ')) || `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data;
}

// --- Connection & Mode ---
async function loadConfigAndUser() {
  const savedKey = localStorage.getItem('strikeflow_megabull_apikey');
  if (savedKey && !$('apiKeyInput').value) {
    $('apiKeyInput').value = savedKey;
  }
  const cfg = await api('/api/config');
  appState.mode = cfg.mode;
  updateModeUI();
  updateInstrumentsMeta(cfg.instrumentsMeta);
  await refreshUser();
  await searchOptions();
  await refreshBrackets();
  await refreshOrdersAndPositions();
  await loadLogs();
  await loadStrategyStatus();
  await loadStrategyLogs();
}

function updateModeUI() {
  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === appState.mode);
  });
  $('apiKeyGroup').classList.toggle('hidden', appState.mode !== 'LIVE');
  $('mockSimControls').classList.toggle('hidden', appState.mode !== 'MOCK' || !appState.selectedOption);
  $('statConn').textContent = appState.mode === 'MOCK' ? 'MOCK READY' : 'LIVE API';
  $('statConn').className = `stat-val ${appState.mode === 'MOCK' ? 'text-ok' : 'text-warn'}`;
}

function updateInstrumentsMeta(meta) {
  if (!meta) return;
  const expSelect = $('filterExpiry');
  const prev = expSelect.value;
  expSelect.innerHTML = '<option value="">All Expiries</option>';
  (meta.expiries || []).forEach((exp) => {
    const opt = document.createElement('option');
    opt.value = exp;
    opt.textContent = exp;
    expSelect.appendChild(opt);
  });
  if (prev) expSelect.value = prev;
  $('instrumentsMeta').textContent = `${meta.niftyOptionsCount || 0} NIFTY options (${meta.totalCount || 0} total) · ${meta.sourceMode || '--'}`;
}

async function refreshUser() {
  try {
    const u = await api('/api/user');
    $('statAvailable').textContent = fmtInr(u.virtualMoneyLeft);
    $('statBlocked').textContent = fmtInr(u.virtualMoneyBlocked);
    if (appState.mode === 'LIVE') {
      $('statConn').textContent = `${u.firstName || 'CONNECTED'}`;
      $('statConn').className = 'stat-val text-ok';
    }
  } catch (err) {
    if (appState.mode === 'LIVE') {
      $('statConn').textContent = 'KEY NEEDED';
      $('statConn').className = 'stat-val text-danger';
    }
  }
}

function clearSelectedOption() {
  appState.selectedOption = null;
  $('selectedCard').classList.add('empty-state');
  $('selSymbol').textContent = 'Select a NIFTY Option from the left';
  $('selMeta').textContent = 'Token: -- · Lot Size: -- · Expiry: --';
  $('selectedBadge').textContent = 'No Contract Selected';
  $('selectedBadge').className = 'badge';
  $('selLtp').textContent = '--';
  $('btnFetchSelLtp').disabled = true;
  $('btnExecute').disabled = true;
  $('mockSimControls').classList.add('hidden');
}

async function switchMode(mode) {
  clearSelectedOption();
  if (mode === 'MOCK') {
    await api('/api/config', { method: 'POST', body: JSON.stringify({ mode: 'MOCK' }) });
    appState.mode = 'MOCK';
    updateModeUI();
    await syncInstruments();
    await refreshUser();
    await refreshBrackets();
    await refreshOrdersAndPositions();
  } else {
    appState.mode = 'LIVE';
    await api('/api/config', { method: 'POST', body: JSON.stringify({ mode: 'LIVE' }) });
    updateModeUI();
    await searchOptions();
    await refreshUser();
    await refreshOrdersAndPositions();
  }
}

async function connectLiveKey() {
  const apiKey = $('apiKeyInput').value.trim();
  if (!apiKey) {
    showFormError('Please paste your MegaBull api-key first.');
    return;
  }
  localStorage.setItem('strikeflow_megabull_apikey', apiKey);
  $('btnConnectLive').disabled = true;
  $('btnConnectLive').textContent = 'Connecting...';
  try {
    const res = await api('/api/config', {
      method: 'POST',
      body: JSON.stringify({ mode: 'LIVE', apiKey, verify: true, syncInstruments: true }),
    });
    appState.mode = 'LIVE';
    updateModeUI();
    if (res.syncResult) {
      updateInstrumentsMeta({ ...res.syncResult, sourceMode: 'LIVE' });
    }
    await refreshUser();
    await searchOptions();
    await refreshOrdersAndPositions();
    showFormSuccess(`Connected to MegaBull as ${res.user?.firstName || 'Trader'}! Synced ${res.syncResult?.niftyOptionsCount || 0} NIFTY options.`);
  } catch (err) {
    showFormError(`MegaBull connection failed: ${err.message}`);
  } finally {
    $('btnConnectLive').disabled = false;
    $('btnConnectLive').textContent = 'Connect & Sync';
  }
}

async function syncInstruments() {
  $('btnSyncInstruments').disabled = true;
  try {
    const res = await api('/api/instruments/sync', { method: 'POST' });
    updateInstrumentsMeta(res);
    await searchOptions();
  } catch (err) {
    showFormError(`Instrument sync failed: ${err.message}`);
  } finally {
    $('btnSyncInstruments').disabled = false;
  }
}

// --- Options Search ---
let searchTimer = null;
function scheduleSearch() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(searchOptions, 150);
}

async function searchOptions() {
  const params = new URLSearchParams({
    q: $('searchQuery').value.trim(),
    expiry: $('filterExpiry').value,
    optionType: appState.optionTypeFilter,
    strikeMin: $('strikeMin').value,
    strikeMax: $('strikeMax').value,
    scope: $('searchScope').value,
    limit: '80',
  });
  try {
    const data = await api(`/api/options/search?${params.toString()}`);
    appState.searchItems = data.items || [];
    updateInstrumentsMeta({
      niftyOptionsCount: data.totalAvailable,
      totalCount: data.totalAvailable,
      expiries: data.expiries,
      sourceMode: data.mode,
    });
    renderOptionsTable();
  } catch (err) {
    $('optionsTableBody').innerHTML = `<tr><td colspan="5" class="empty text-danger">${err.message}</td></tr>`;
  }
}

function renderOptionsTable() {
  const tbody = $('optionsTableBody');
  if (!appState.searchItems.length) {
    const emptyMsg = appState.mode === 'LIVE'
      ? 'No live instruments loaded yet. Paste your MegaBull api-key above and click "Connect & Sync".'
      : 'No matching contracts. Try adjusting filters or Sync Instruments.';
    tbody.innerHTML = `<tr><td colspan="5" class="empty">${emptyMsg}</td></tr>`;
    return;
  }
  tbody.innerHTML = '';
  for (const item of appState.searchItems) {
    const tr = document.createElement('tr');
    if (appState.selectedOption?.instrumentToken === item.instrumentToken) {
      tr.classList.add('selected');
    }
    const optBadge = item.optionType
      ? `<span class="badge ${item.optionType === 'CE' ? 'badge-ce' : 'badge-pe'}">${item.optionType}</span>`
      : `<span class="badge">${item.segment || '--'}</span>`;
    const ltpVal = item.ltp ?? item.lastPrice;
    tr.innerHTML = `
      <td>
        <div class="sym-cell">${item.tradingSymbol}</div>
        <div class="tok-sub">Token: ${item.instrumentToken}</div>
      </td>
      <td>${item.strike ?? '--'}</td>
      <td>${optBadge}</td>
      <td>${item.expiry || '--'}</td>
      <td class="num">${ltpVal ? Number(ltpVal).toFixed(2) : '--'}</td>
    `;
    tr.addEventListener('click', () => selectOption(item));
    tbody.appendChild(tr);
  }
}

async function refreshVisibleLtps() {
  const tokens = appState.searchItems.slice(0, 20).map((i) => i.instrumentToken);
  if (!tokens.length) return;
  try {
    const map = await api('/api/ltp/batch', { method: 'POST', body: JSON.stringify({ tokens }) });
    appState.searchItems = appState.searchItems.map((it) =>
      map[it.instrumentToken] ? { ...it, ltp: map[it.instrumentToken].ltp } : it
    );
    renderOptionsTable();
    if (appState.selectedOption && map[appState.selectedOption.instrumentToken]) {
      appState.selectedOption.ltp = map[appState.selectedOption.instrumentToken].ltp;
      $('selLtp').textContent = fmtInr(appState.selectedOption.ltp);
    }
  } catch (err) {
    showFormError(`LTP refresh failed: ${err.message}`);
  }
}

async function selectOption(item) {
  appState.selectedOption = { ...item };
  renderOptionsTable();
  $('selectedCard').classList.remove('empty-state');
  $('selSymbol').textContent = item.tradingSymbol;
  $('selMeta').textContent = `Token: ${item.instrumentToken} · Lot Size: ${item.lotSize || 65} · Expiry: ${item.expiry || '--'}`;
  $('selectedBadge').textContent = item.optionType ? `${item.strike} ${item.optionType}` : item.instrumentToken;
  $('selectedBadge').className = `badge ${item.optionType === 'CE' ? 'badge-ce' : item.optionType === 'PE' ? 'badge-pe' : 'badge-accent'}`;
  $('btnFetchSelLtp').disabled = false;
  $('btnExecute').disabled = false;
  $('mockSimControls').classList.toggle('hidden', appState.mode !== 'MOCK');

  const lotSize = item.lotSize || 65;
  $('inputLotSize').value = lotSize;
  $('inputQty').value = Number($('inputLots').value || 1) * lotSize;

  await fetchSelectedLtp(true);
}

async function fetchSelectedLtp(prefillPrices = false) {
  if (!appState.selectedOption) return;
  try {
    const res = await api(`/api/ltp/${encodeURIComponent(appState.selectedOption.instrumentToken)}`);
    appState.selectedOption.ltp = res.ltp;
    $('selLtp').textContent = fmtInr(res.ltp);
    if (prefillPrices && res.ltp > 0) {
      const ltp = Number(res.ltp);
      $('inputEntryPrice').value = ltp.toFixed(2);
      if (appState.side === 'BUY') {
        $('inputStopLoss').value = Math.max(0.5, ltp * 0.85).toFixed(2);
        $('inputTarget').value = (ltp * 1.25).toFixed(2);
      } else {
        $('inputStopLoss').value = (ltp * 1.15).toFixed(2);
        $('inputTarget').value = Math.max(0.5, ltp * 0.75).toFixed(2);
      }
      updateRiskReward();
    }
  } catch (err) {
    $('selLtp').textContent = 'ERR';
  }
}

// --- Risk / Reward & Form Controls ---
function updateManualTrailingPreview(entry, sl) {
  const strat = $('inputStrategy').value;
  const isEntryOnly = strat === 'ENTRY_ONLY';
  const chk = $('chkManualTrailing');
  if (isEntryOnly && chk.checked) {
    chk.checked = false;
  }
  chk.disabled = isEntryOnly;
  $('manualTrailingBox').classList.toggle('hidden', isEntryOnly);

  const enabled = chk.checked && !isEntryOnly;
  $('manualTrailingFields').classList.toggle('hidden', !enabled);
  $('manualTslBadge').textContent = enabled ? 'ARMED' : 'OFF';
  $('manualTslBadge').className = `badge ${enabled ? 'badge-ce' : ''}`;

  const previewEl = $('manualTslPreview');
  if (!enabled) {
    previewEl.classList.add('hidden');
    return;
  }

  const actPts = Number($('inputTrailActivation').value || 0);
  const stepX = Number($('inputTrailStep').value || 1);
  const trailY = Number($('inputTrailBy').value || 0.25);
  const isBuy = appState.side === 'BUY';

  if (entry > 0) {
    const actPrice = (isBuy ? entry + actPts : Math.max(0.05, entry - actPts)).toFixed(2);
    const slTxt = sl > 0 ? `₹${sl.toFixed(2)}` : 'initial SL';
    const dir = isBuy ? 'above' : 'below';
    const moveDir = isBuy ? 'raises' : 'lowers';
    previewEl.textContent = `If LTP stays ${isBuy ? 'below' : 'above'} ₹${actPrice}, ${slTxt} holds. From ₹${actPrice} ${dir}, every ${stepX} pt move ${moveDir} SL by ${trailY} pts.`;
  } else {
    previewEl.textContent = `Activates at entry ${isBuy ? '+' : '-'}${actPts} pts; every ${stepX} pt move trails SL by ${trailY} pts.`;
  }
  previewEl.classList.remove('hidden');
}

function updateRiskReward() {
  const qty = Number($('inputQty').value || 0);
  const entry = appState.entryOrderType === 'LIMIT'
    ? Number($('inputEntryPrice').value || 0)
    : Number(appState.selectedOption?.ltp || $('inputEntryPrice').value || 0);
  const sl = Number($('inputStopLoss').value || 0);
  const tgt = Number($('inputTarget').value || 0);
  const tslEnabled = $('chkManualTrailing').checked && $('inputStrategy').value !== 'ENTRY_ONLY';

  $('rrCapital').textContent = entry > 0 && qty > 0 ? fmtInr(entry * qty) : '₹0';

  let risk = 0;
  let reward = 0;
  if (entry > 0 && qty > 0) {
    if (sl > 0) {
      risk = appState.side === 'BUY' ? (entry - sl) * qty : (sl - entry) * qty;
    }
    if (tgt > 0) {
      reward = appState.side === 'BUY' ? (tgt - entry) * qty : (entry - tgt) * qty;
    }
  }

  $('rrRisk').textContent = risk > 0 ? fmtInr(risk) : '₹0';
  $('rrReward').textContent = reward > 0 ? fmtInr(reward) : (tslEnabled && tgt <= 0 ? 'Trailing (Open)' : '₹0');
  $('rrRatio').textContent = risk > 0 && reward > 0
    ? `1 : ${(reward / risk).toFixed(2)}`
    : (tslEnabled && tgt <= 0 ? 'Trailing' : '--');

  updateManualTrailingPreview(entry, sl);

  const execBtn = $('btnExecute');
  execBtn.classList.toggle('sell-mode', appState.side === 'SELL');
  const strat = $('inputStrategy').value;
  if (strat === 'ENTRY_ONLY') {
    execBtn.textContent = `Place Single ${appState.side} Order`;
  } else if (tslEnabled && tgt <= 0) {
    execBtn.textContent = `Execute ${appState.side} Entry + Trailing SL`;
  } else if (tslEnabled) {
    execBtn.textContent = `Execute ${appState.side} Entry + Trailing SL + Target`;
  } else {
    execBtn.textContent = `Execute ${appState.side} Entry + SL + Target`;
  }
}

function showFormError(msg) {
  $('formSuccess').classList.add('hidden');
  $('formError').textContent = msg;
  $('formError').classList.remove('hidden');
}

function showFormSuccess(msg) {
  $('formError').classList.add('hidden');
  $('formSuccess').textContent = msg;
  $('formSuccess').classList.remove('hidden');
}

async function submitBracketOrder(e) {
  e.preventDefault();
  if (!appState.selectedOption) return;
  $('formError').classList.add('hidden');
  $('formSuccess').classList.add('hidden');

  const strategy = $('inputStrategy').value;
  const tslEnabled = $('chkManualTrailing').checked && strategy !== 'ENTRY_ONLY';

  const payload = {
    instrumentToken: appState.selectedOption.instrumentToken,
    tradingSymbol: appState.selectedOption.tradingSymbol,
    lotSize: Number($('inputLotSize').value || 65),
    qty: Number($('inputQty').value),
    side: appState.side,
    duration: appState.duration,
    entryOrderType: appState.entryOrderType,
    entryPrice: appState.entryOrderType === 'LIMIT' ? Number($('inputEntryPrice').value) : undefined,
    stopLoss: $('inputStopLoss').value ? Number($('inputStopLoss').value) : undefined,
    target: $('inputTarget').value ? Number($('inputTarget').value) : undefined,
    strategy,
    trailingStopLoss: tslEnabled ? {
      enabled: true,
      activationPoints: Number($('inputTrailActivation').value),
      stepPoints: Number($('inputTrailStep').value),
      trailByPoints: Number($('inputTrailBy').value),
    } : { enabled: false },
  };

  $('btnExecute').disabled = true;
  try {
    const bracket = await api('/api/brackets/execute', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    showFormSuccess(`Submitted ${bracket.id} — Status: ${bracket.status}`);
    await Promise.all([refreshBrackets(), refreshOrdersAndPositions(), refreshUser()]);
  } catch (err) {
    showFormError(err.message);
  } finally {
    $('btnExecute').disabled = false;
  }
}

// --- Brackets, Orders, Positions ---
async function refreshBrackets() {
  appState.brackets = await api('/api/brackets');
  renderBrackets();
}

function renderBrackets() {
  $('countBrackets').textContent = appState.brackets.length;
  const container = $('bracketsList');
  if (!appState.brackets.length) {
    container.innerHTML = '<div class="empty-card">No brackets executed yet. Pick a NIFTY option and execute a trade.</div>';
    return;
  }

  container.innerHTML = '';
  for (const b of appState.brackets) {
    const card = document.createElement('div');
    card.className = 'card';

    const refEntry = b.entryFillPrice ?? b.entryPrice;
    let livePnlText = '--';
    let livePnlClass = '';
    if (b.realizedPnl !== null && b.realizedPnl !== undefined) {
      livePnlText = fmtInr(b.realizedPnl);
      livePnlClass = b.realizedPnl >= 0 ? 'text-ok' : 'text-danger';
    } else if (b.status === 'ACTIVE_PROTECTED' && refEntry && b.lastLtp) {
      const unrl = (b.side === 'BUY' ? b.lastLtp - refEntry : refEntry - b.lastLtp) * b.qty;
      livePnlText = `${fmtInr(unrl)} (Unrl)`;
      livePnlClass = unrl >= 0 ? 'text-ok' : 'text-danger';
    }

    const isActive = b.status === 'ENTRY_PENDING' || b.status === 'ACTIVE_PROTECTED';
    const eventsHtml = (b.events || []).slice(-4).map((ev) => `<div>• ${ev.message}</div>`).join('');

    const slText = b.stopLoss
      ? (b.initialStopLoss && b.initialStopLoss !== b.stopLoss ? `₹${b.stopLoss} (init ₹${b.initialStopLoss})` : `₹${b.stopLoss}`)
      : '--';
    const tgtText = b.target ? `₹${b.target}` : (b.trailing?.enabled ? 'Open (TSL)' : '--');

    let tslHtml = '';
    if (b.trailing?.enabled) {
      const tr = b.trailing;
      if (tr.activated) {
        const diff = b.initialStopLoss != null && b.stopLoss != null
          ? Math.abs(b.stopLoss - b.initialStopLoss).toFixed(2)
          : '0.00';
        tslHtml = `<div class="tsl-pill-row is-active">TSL ACTIVE · Peak ₹${tr.peakPrice ?? '--'} · Steps: ${tr.stepsApplied ?? 0} · SL shifted ${b.side === 'BUY' ? '+' : '-'}₹${diff}</div>`;
      } else {
        tslHtml = `<div class="tsl-pill-row">TSL ARMED · Activates @ ${tr.activationPrice ? '₹' + tr.activationPrice : `Entry ${b.side === 'BUY' ? '+' : '-'}${tr.activationPoints}`} (+${tr.trailByPoints} per +${tr.stepPoints})</div>`;
      }
    }

    card.innerHTML = `
      <div class="card-top">
        <div>
          <div class="card-title">${b.tradingSymbol} · ${b.side} ${b.qty} (${b.duration})</div>
          <div class="tok-sub">${b.id} · ${b.strategy} · Mode: ${b.mode}</div>
        </div>
        <span class="status-pill st-${b.status}">${b.status}</span>
      </div>
      <div class="levels-grid">
        <div><span>Entry (${b.entryOrderType})</span>${refEntry ? '₹' + refEntry : 'MKT'}</div>
        <div><span>Stop-Loss</span>${slText}</div>
        <div><span>Target</span>${tgtText}</div>
        <div><span>LTP / P&amp;L</span><span class="${livePnlClass}">${b.lastLtp ? '₹' + b.lastLtp : '--'} · ${livePnlText}</span></div>
      </div>
      ${tslHtml}
      ${isActive ? `
        <div class="card-actions">
          ${b.status === 'ACTIVE_PROTECTED' ? `<button class="btn btn-xs btn-primary" data-sqoff="${b.id}">Square Off MKT</button>` : ''}
          <button class="btn btn-xs btn-danger-soft" data-cancel-brk="${b.id}">Cancel Pending</button>
        </div>
      ` : ''}
      <div class="event-log">${eventsHtml}</div>
    `;
    container.appendChild(card);
  }

  container.querySelectorAll('[data-sqoff]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/brackets/${encodeURIComponent(btn.dataset.sqoff)}/square-off`, { method: 'POST' });
      await Promise.all([refreshBrackets(), refreshOrdersAndPositions(), refreshUser()]);
    });
  });

  container.querySelectorAll('[data-cancel-brk]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api(`/api/brackets/${encodeURIComponent(btn.dataset.cancelBrk)}/cancel`, { method: 'POST' });
      await Promise.all([refreshBrackets(), refreshOrdersAndPositions(), refreshUser()]);
    });
  });
}

async function refreshOrdersAndPositions() {
  try {
    const [orders, positions] = await Promise.all([api('/api/orders'), api('/api/positions')]);
    appState.orders = orders || { open: [], executed: [] };
    appState.positions = positions || [];
    renderOrdersAndPositions();
  } catch {
    // Ignore when Live API key is not configured yet
  }
}

function renderOrdersAndPositions() {
  const open = appState.orders.open || [];
  const exec = appState.orders.executed || [];
  $('countOrders').textContent = open.length + exec.length;

  const openEl = $('openOrdersList');
  openEl.innerHTML = open.length ? '' : '<div class="muted">No pending open orders.</div>';
  open.forEach((o) => {
    const div = document.createElement('div');
    div.className = 'card';
    div.innerHTML = `
      <div class="card-top">
        <div class="card-title">#${o.id} · ${o.instrumentName} (${o.type} ${o.qty})</div>
        <span class="status-pill st-${o.status}">${o.status}</span>
      </div>
      <div class="tok-sub">${o.executionType} · Price: ${o.price || 0} ${o.triggerPrice ? '· Trigger: ' + o.triggerPrice : ''} · ${o.duration}</div>
      <div class="card-actions">
        <button class="btn btn-xs btn-danger-soft" data-cancel-ord="${o.id}">Cancel Order</button>
      </div>
    `;
    openEl.appendChild(div);
  });
  openEl.querySelectorAll('[data-cancel-ord]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api('/api/orders/cancel', { method: 'PUT', body: JSON.stringify({ orderIds: [Number(btn.dataset.cancelOrd)] }) });
      await refreshOrdersAndPositions();
    });
  });

  const posEl = $('positionsList');
  posEl.innerHTML = appState.positions.length ? '' : '<div class="muted">No positions today.</div>';
  appState.positions.forEach((p) => {
    const div = document.createElement('div');
    div.className = 'card';
    div.innerHTML = `
      <div class="card-top">
        <div class="card-title">${p.instrumentName} (${p.type})</div>
        <span class="status-pill">${p.qty} qty</span>
      </div>
      <div class="tok-sub">Avg: ₹${p.priceAvg} · Realized P&amp;L: <strong class="${p.pl >= 0 ? 'text-ok' : 'text-danger'}">${fmtInr(p.pl)}</strong> · ${p.duration}</div>
    `;
    posEl.appendChild(div);
  });

  const execEl = $('executedOrdersList');
  execEl.innerHTML = exec.length ? '' : '<div class="muted">No executed orders today.</div>';
  exec.slice(0, 20).forEach((o) => {
    const div = document.createElement('div');
    div.className = 'card';
    div.innerHTML = `
      <div class="card-top">
        <div class="card-title">#${o.id} · ${o.instrumentName} (${o.type} ${o.qty})</div>
        <span class="status-pill st-${o.status}">${o.status}</span>
      </div>
      <div class="tok-sub">${o.executionType} · Fill: ₹${o.price} · ${o.duration}</div>
    `;
    execEl.appendChild(div);
  });
}

// --- API Logs & Raw Tester ---
async function loadLogs() {
  appState.logs = await api('/api/logs');
  renderLogs();
}

function renderLogs() {
  $('countLogs').textContent = appState.logs.length;
  const list = $('logsList');
  list.innerHTML = '';
  for (const log of appState.logs.slice(0, 60)) {
    const div = document.createElement('div');
    div.className = 'log-item';
    div.innerHTML = `
      <div class="log-head">
        <span><strong>${log.method}</strong> ${log.path}</span>
        <span class="${log.ok ? 'text-ok' : 'text-danger'}">[${log.mode}] HTTP ${log.status} (${log.durationMs}ms)</span>
      </div>
      <div class="log-body">${log.requestBody ? 'REQ: ' + JSON.stringify(log.requestBody) + '\n' : ''}RES: ${JSON.stringify(log.responseBody)}</div>
    `;
    list.appendChild(div);
  }
}

async function sendRawRequest() {
  const method = $('rawMethod').value;
  const path = $('rawPath').value.trim();
  const bodyText = $('rawBody').value.trim();
  let parsedBody;
  if (bodyText && (method === 'POST' || method === 'PUT')) {
    try {
      parsedBody = JSON.parse(bodyText);
    } catch (err) {
      $('rawResult').textContent = `Invalid JSON body: ${err.message}`;
      $('rawResult').classList.remove('hidden');
      return;
    }
  }
  try {
    const data = await api('/api/raw', {
      method: 'POST',
      body: JSON.stringify({ method, path, body: parsedBody }),
    });
    $('rawResult').textContent = JSON.stringify(data, null, 2);
    $('rawResult').classList.remove('hidden');
  } catch (err) {
    $('rawResult').textContent = `ERROR: ${err.message}`;
    $('rawResult').classList.remove('hidden');
  }
}

// --- Event Wiring & SSE ---
function wireEvents() {
  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchMode(btn.dataset.mode));
  });
  $('btnConnectLive').addEventListener('click', connectLiveKey);
  $('btnSyncInstruments').addEventListener('click', syncInstruments);
  $('btnCloseBanner').addEventListener('click', () => $('verifyBanner').classList.add('hidden'));

  $('searchQuery').addEventListener('input', scheduleSearch);
  $('filterExpiry').addEventListener('change', searchOptions);
  $('strikeMin').addEventListener('input', scheduleSearch);
  $('strikeMax').addEventListener('input', scheduleSearch);
  $('searchScope').addEventListener('change', searchOptions);
  $('btnRefreshChainLtp').addEventListener('click', refreshVisibleLtps);
  $('btnFetchSelLtp').addEventListener('click', () => fetchSelectedLtp(false));

  document.querySelectorAll('.opt-type-pills .pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      document.querySelectorAll('.opt-type-pills .pill').forEach((p) => p.classList.remove('active'));
      pill.classList.add('active');
      appState.optionTypeFilter = pill.dataset.opt;
      searchOptions();
    });
  });

  // Order form segmented toggles
  document.querySelectorAll('[data-side]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-side]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      appState.side = btn.dataset.side;
      updateRiskReward();
    });
  });

  document.querySelectorAll('[data-dur]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-dur]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      appState.duration = btn.dataset.dur;
    });
  });

  document.querySelectorAll('[data-etype]').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('[data-etype]').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      appState.entryOrderType = btn.dataset.etype;
      $('inputEntryPrice').disabled = appState.entryOrderType === 'MKT';
      updateRiskReward();
    });
  });

  $('inputLots').addEventListener('input', () => {
    const lots = Math.max(1, Number($('inputLots').value || 1));
    const lotSize = Math.max(1, Number($('inputLotSize').value || 1));
    $('inputQty').value = lots * lotSize;
    updateRiskReward();
  });

  $('inputLotSize').addEventListener('input', () => {
    const lots = Math.max(1, Number($('inputLots').value || 1));
    const lotSize = Math.max(1, Number($('inputLotSize').value || 1));
    $('inputQty').value = lots * lotSize;
    updateRiskReward();
  });

  ['inputQty', 'inputEntryPrice', 'inputStopLoss', 'inputTarget', 'inputStrategy', 'inputTrailActivation', 'inputTrailStep', 'inputTrailBy'].forEach((id) => {
    $(id).addEventListener('input', updateRiskReward);
    $(id).addEventListener('change', updateRiskReward);
  });

  $('chkManualTrailing').addEventListener('change', updateRiskReward);
  $('btnClearTarget').addEventListener('click', () => {
    $('inputTarget').value = '';
    updateRiskReward();
  });

  $('btnUseLtpEntry').addEventListener('click', () => {
    if (appState.selectedOption?.ltp) {
      $('inputEntryPrice').value = Number(appState.selectedOption.ltp).toFixed(2);
      updateRiskReward();
    }
  });

  // SL & Target Presets
  document.querySelectorAll('[data-sl-pct]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ref = appState.entryOrderType === 'LIMIT'
        ? Number($('inputEntryPrice').value || appState.selectedOption?.ltp || 0)
        : Number(appState.selectedOption?.ltp || 0);
      if (!ref) return;
      const pct = Number(btn.dataset.slPct);
      const val = appState.side === 'BUY' ? ref * (1 - pct) : ref * (1 + pct);
      $('inputStopLoss').value = Math.max(0.05, val).toFixed(2);
      updateRiskReward();
    });
  });

  document.querySelectorAll('[data-sl-pts]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ref = appState.entryOrderType === 'LIMIT'
        ? Number($('inputEntryPrice').value || appState.selectedOption?.ltp || 0)
        : Number(appState.selectedOption?.ltp || 0);
      if (!ref) return;
      const pts = Number(btn.dataset.slPts);
      const val = appState.side === 'BUY' ? ref - pts : ref + pts;
      $('inputStopLoss').value = Math.max(0.05, val).toFixed(2);
      updateRiskReward();
    });
  });

  document.querySelectorAll('[data-tgt-pct]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ref = appState.entryOrderType === 'LIMIT'
        ? Number($('inputEntryPrice').value || appState.selectedOption?.ltp || 0)
        : Number(appState.selectedOption?.ltp || 0);
      if (!ref) return;
      const pct = Number(btn.dataset.tgtPct);
      const val = appState.side === 'BUY' ? ref * (1 + pct) : ref * (1 - pct);
      $('inputTarget').value = Math.max(0.05, val).toFixed(2);
      updateRiskReward();
    });
  });

  document.querySelectorAll('[data-tgt-pts]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ref = appState.entryOrderType === 'LIMIT'
        ? Number($('inputEntryPrice').value || appState.selectedOption?.ltp || 0)
        : Number(appState.selectedOption?.ltp || 0);
      if (!ref) return;
      const pts = Number(btn.dataset.tgtPts);
      const val = appState.side === 'BUY' ? ref + pts : ref - pts;
      $('inputTarget').value = Math.max(0.05, val).toFixed(2);
      updateRiskReward();
    });
  });

  // Mock LTP Simulator buttons
  document.querySelectorAll('[data-pct]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!appState.selectedOption || appState.mode !== 'MOCK') return;
      const cur = Number(appState.selectedOption.ltp || 100);
      const next = Math.max(0.5, cur * (1 + Number(btn.dataset.pct)));
      const res = await api('/api/mock/ltp', {
        method: 'POST',
        body: JSON.stringify({ instrumentToken: appState.selectedOption.instrumentToken, ltp: next }),
      });
      appState.selectedOption.ltp = res.ltp;
      $('selLtp').textContent = fmtInr(res.ltp);
      await Promise.all([refreshBrackets(), refreshOrdersAndPositions(), refreshUser()]);
    });
  });

  $('btnMockLtpSet').addEventListener('click', async () => {
    if (!appState.selectedOption || appState.mode !== 'MOCK') return;
    const val = Number($('mockLtpCustom').value);
    if (!val || val <= 0) return;
    const res = await api('/api/mock/ltp', {
      method: 'POST',
      body: JSON.stringify({ instrumentToken: appState.selectedOption.instrumentToken, ltp: val }),
    });
    appState.selectedOption.ltp = res.ltp;
    $('selLtp').textContent = fmtInr(res.ltp);
    await Promise.all([refreshBrackets(), refreshOrdersAndPositions(), refreshUser()]);
  });

  $('orderForm').addEventListener('submit', submitBracketOrder);

  // Right Tabs
  document.querySelectorAll('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
      document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
      tab.classList.add('active');
      $(`tab-${tab.dataset.tab}`).classList.add('active');
    });
  });

  $('btnRefreshBrackets').addEventListener('click', refreshBrackets);
  $('btnRefreshOrders').addEventListener('click', () => Promise.all([refreshOrdersAndPositions(), refreshUser()]));
  $('btnSendRaw').addEventListener('click', sendRawRequest);
  $('btnClearLogs').addEventListener('click', async () => {
    await api('/api/logs', { method: 'DELETE' });
    appState.logs = [];
    renderLogs();
  });

  // SSE stream
  const evtSource = new EventSource('/api/stream');
  evtSource.addEventListener('bracket', (e) => {
    const updated = JSON.parse(e.data);
    const idx = appState.brackets.findIndex((b) => b.id === updated.id);
    if (idx >= 0) appState.brackets[idx] = updated;
    else appState.brackets.unshift(updated);
    renderBrackets();
    refreshOrdersAndPositions();
    refreshUser();
  });
  evtSource.addEventListener('log', (e) => {
    const entry = JSON.parse(e.data);
    appState.logs.unshift(entry);
    if (appState.logs.length > 200) appState.logs.length = 200;
    renderLogs();
  });
  evtSource.addEventListener('strategy', (e) => {
    appState.strategy = JSON.parse(e.data);
    renderStrategy();
  });
  evtSource.addEventListener('strategy_log', (e) => {
    const entry = JSON.parse(e.data);
    appState.strategyLogs.unshift(entry);
    if (appState.strategyLogs.length > 200) appState.strategyLogs.length = 200;
    renderStrategyLogs();
  });

  // Automated Strategy controls
  [
    'stratLotsInput',
    'stratCutoffInput',
    'stratSlInput',
    'stratTargetInput',
    'chkStratTargetEnabled',
    'chkStratTrailing',
    'stratTrailActivation',
    'stratTrailStep',
    'stratTrailBy',
  ].forEach((id) => {
    $(id).addEventListener('input', () => { appState.stratCfgDirty = true; });
    $(id).addEventListener('change', () => {
      appState.stratCfgDirty = true;
      if (id === 'chkStratTargetEnabled') {
        $('stratTargetInput').disabled = !$('chkStratTargetEnabled').checked;
      }
      if (id === 'chkStratTrailing') {
        $('stratTslFields').classList.toggle('hidden', !$('chkStratTrailing').checked);
      }
    });
  });

  $('chkAutoEnabled').addEventListener('change', async (e) => {
    try {
      const data = await api('/api/strategy/config', {
        method: 'POST',
        body: JSON.stringify({ automationEnabled: e.target.checked }),
      });
      appState.strategy = data;
      renderStrategy();
    } catch (err) {
      e.target.checked = !e.target.checked;
      showFormError(err.message);
    }
  });

  $('btnSaveStratCfg').addEventListener('click', async () => {
    const msgEl = $('stratCfgMsg');
    msgEl.classList.add('hidden');
    const targetEnabled = $('chkStratTargetEnabled').checked;
    const tslEnabled = $('chkStratTrailing').checked;
    try {
      const data = await api('/api/strategy/config', {
        method: 'POST',
        body: JSON.stringify({
          lots: Number($('stratLotsInput').value || 1),
          entryCutoffIst: $('stratCutoffInput').value.trim(),
          stopLossPoints: Number($('stratSlInput').value || 5),
          targetPoints: targetEnabled ? Number($('stratTargetInput').value || 10) : null,
          trailingStopLoss: {
            enabled: tslEnabled,
            activationPoints: Number($('stratTrailActivation').value),
            stepPoints: Number($('stratTrailStep').value),
            trailByPoints: Number($('stratTrailBy').value),
          },
        }),
      });
      appState.stratCfgDirty = false;
      appState.strategy = data;
      renderStrategy();
      msgEl.textContent = 'Saved strategy config.';
      msgEl.className = 'text-ok';
      msgEl.classList.remove('hidden');
      setTimeout(() => msgEl.classList.add('hidden'), 2500);
    } catch (err) {
      msgEl.textContent = err.message;
      msgEl.className = 'text-danger';
      msgEl.classList.remove('hidden');
    }
  });

  $('breezeModeSelect').addEventListener('change', async (e) => {
    const mode = e.target.value;
    $('breezeCredsRow').classList.toggle('hidden', mode !== 'LIVE');
    const data = await api('/api/strategy/breeze/mode', {
      method: 'POST',
      body: JSON.stringify({ breezeMode: mode }),
    });
    appState.strategy = data;
    renderStrategy();
  });

  $('btnConnectBreeze').addEventListener('click', async () => {
    $('btnConnectBreeze').disabled = true;
    $('breezeMsg').textContent = 'Connecting to Breeze...';
    try {
      const data = await api('/api/strategy/breeze/connect', {
        method: 'POST',
        body: JSON.stringify({
          breezeMode: 'LIVE',
          appKey: $('breezeAppKey').value.trim(),
          secretKey: $('breezeSecretKey').value.trim(),
          sessionToken: $('breezeSessionToken').value.trim(),
        }),
      });
      appState.strategy = data;
      $('breezeMsg').textContent = 'Breeze connected.';
      renderStrategy();
    } catch (err) {
      $('breezeMsg').textContent = err.message;
    } finally {
      $('btnConnectBreeze').disabled = false;
    }
  });

  $('btnEmergencyStop').addEventListener('click', async () => {
    const data = await api('/api/strategy/emergency-stop', {
      method: 'POST',
      body: JSON.stringify({ reason: 'Manual emergency stop from dashboard' }),
    });
    appState.strategy = data;
    renderStrategy();
  });

  $('btnClearStratLogs').addEventListener('click', async () => {
    await api('/api/strategy/logs', { method: 'DELETE' });
    appState.strategyLogs = [];
    renderStrategyLogs();
  });

  $('btnToggleAutoPanel').addEventListener('click', () => {
    const body = $('autoStrategyBody');
    const hidden = body.classList.toggle('hidden');
    $('btnToggleAutoPanel').textContent = hidden ? 'Show Strategy' : 'Hide Strategy';
  });

  setInterval(updateIstClockDisplay, 1000);
}

function updateIstClockDisplay() {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  $('stratIstClock').textContent = `${fmt.format(new Date())} IST`;
}

async function loadStrategyStatus() {
  try {
    appState.strategy = await api('/api/strategy/status');
    renderStrategy();
  } catch {
    // ignore
  }
}

async function loadStrategyLogs() {
  try {
    appState.strategyLogs = await api('/api/strategy/logs');
    renderStrategyLogs();
  } catch {
    // ignore
  }
}

function formatOhlcText(c) {
  if (!c) return '3m OHLC: --';
  return `O:${c.open} H:${c.high} L:${c.low} C:${c.close}`;
}

function renderStrategy() {
  const s = appState.strategy;
  if (!s) return;
  const { config, daily, breezeStatus, breezeMode, megabullMode, nextScheduledEvent, istDate, securityGuard } = s;

  if (securityGuard) {
    const blocked = securityGuard.blockedCount || 0;
    $('stratIciciGuardBadge').textContent = blocked > 0
      ? `ICICI DIRECT LOCKED (${blocked} BLOCKED)`
      : 'ICICI DIRECT: READ-ONLY LOCKED';
  }

  $('stratDate').textContent = daily.tradingDate || istDate || '--';
  $('stratStatePill').textContent = daily.state;
  $('stratStatePill').className = `status-pill st-${daily.state}`;
  $('chkAutoEnabled').checked = Boolean(config.automationEnabled);
  $('stratNextEvent').textContent = nextScheduledEvent || '--';
  if (!appState.stratCfgDirty) {
    $('stratLotsInput').value = config.lots ?? 1;
    $('stratCutoffInput').value = config.entryCutoffIst || '15:00:00';
    $('stratSlInput').value = config.stopLossPoints ?? 5;
    const hasTgt = config.targetPoints !== null && config.targetPoints !== undefined;
    $('chkStratTargetEnabled').checked = hasTgt;
    $('stratTargetInput').disabled = !hasTgt;
    if (hasTgt) $('stratTargetInput').value = config.targetPoints;
    const tslCfg = config.trailingStopLoss || {};
    $('chkStratTrailing').checked = Boolean(tslCfg.enabled);
    $('stratTslFields').classList.toggle('hidden', !tslCfg.enabled);
    $('stratTrailActivation').value = tslCfg.activationPoints ?? 2;
    $('stratTrailStep').value = tslCfg.stepPoints ?? 1;
    $('stratTrailBy').value = tslCfg.trailByPoints ?? 0.25;
  }

  $('breezeModeSelect').value = breezeMode || 'MOCK';
  $('breezeCredsRow').classList.toggle('hidden', (breezeMode || 'MOCK') !== 'LIVE');

  const brOk = breezeStatus?.connected;
  $('stratBreezeConn').textContent = `${breezeMode} · ${brOk ? 'CONNECTED' : 'DISCONNECTED'}`;
  $('stratBreezeConn').className = brOk ? 'text-ok' : 'text-danger';

  const mbOk = daily.apiStatus?.megabull?.ok;
  $('stratMegaConn').textContent = `${megabullMode} · ${mbOk === true ? 'OK' : mbOk === false ? 'ERR' : 'READY'}`;
  $('stratMegaConn').className = mbOk === false ? 'text-danger' : 'text-ok';

  const sel = daily.selection;
  $('stratNiftyLtp').textContent = sel?.niftyLtp ? fmtInr(sel.niftyLtp) : '--';
  $('stratAtmStrike').textContent = sel?.atmStrike ?? '--';
  $('stratExpiry').textContent = sel?.expiry ?? '--';
  $('stratTriggeredSide').textContent = daily.triggeredSide
    ? `${daily.triggeredSide} (${daily.disabledSide} disabled)`
    : '--';

  $('stratCeSym').textContent = sel?.ce?.tradingSymbol || '--';
  $('stratPeSym').textContent = sel?.pe?.tradingSymbol || '--';
  $('stratCeOhlc').textContent = formatOhlcText(daily.openingCandles?.CE);
  $('stratPeOhlc').textContent = formatOhlcText(daily.openingCandles?.PE);
  $('stratCandleValid').textContent = daily.openingCandles?.validated
    ? 'VALIDATED'
    : daily.openingCandles?.validationError ? 'INVALID' : 'Waiting';

  $('stratCeTrig').textContent = daily.triggers?.CE ? fmtInr(daily.triggers.CE) : '--';
  $('stratPeTrig').textContent = daily.triggers?.PE ? fmtInr(daily.triggers.PE) : '--';
  $('stratCeLtp').textContent = daily.livePrices?.CE?.ltp ? fmtInr(daily.livePrices.CE.ltp) : '--';
  $('stratPeLtp').textContent = daily.livePrices?.PE?.ltp ? fmtInr(daily.livePrices.PE.ltp) : '--';

  const t = daily.trade || {};
  $('stratEntryStatus').textContent = t.entryOrderStatus || 'No Entry';
  $('stratEntryId').textContent = t.entryOrderId ? `#${t.entryOrderId}` : '--';
  $('stratActualEntry').textContent = t.actualEntryPrice ? fmtInr(t.actualEntryPrice) : '--';
  $('stratTradeQty').textContent = t.qty ?? '--';
  const tgtCfgLabel = config.targetPoints != null ? `+${config.targetPoints}` : 'Off';
  $('stratTgtSlLabel').textContent = `Target (${tgtCfgLabel}) / SL (-${config.stopLossPoints ?? 5})`;
  const tgtDisp = t.target ? `₹${t.target}` : (config.targetPoints == null && t.entryOrderId ? 'Open' : '--');
  const slDisp = t.stopLoss
    ? (t.initialStopLoss && t.initialStopLoss !== t.stopLoss ? `₹${t.stopLoss} (init ₹${t.initialStopLoss})` : `₹${t.stopLoss}`)
    : '--';
  $('stratTgtSl').textContent = `${tgtDisp} / ${slDisp}`;

  const tslEl = $('stratTslStatus');
  if (t.trailing?.enabled) {
    const tr = t.trailing;
    if (tr.activated) {
      const shifted = t.initialStopLoss != null && t.stopLoss != null
        ? (t.stopLoss - t.initialStopLoss).toFixed(2)
        : '0.00';
      tslEl.textContent = `ACTIVE · Peak ₹${tr.peakPrice ?? '--'} · Steps: ${tr.stepsApplied ?? 0} (+₹${shifted})`;
      tslEl.className = 'text-ok';
    } else {
      tslEl.textContent = `ARMED · Wait ≥ ₹${tr.activationPrice ?? '--'} (+${tr.trailByPoints} per +${tr.stepPoints})`;
      tslEl.className = 'text-warn';
    }
  } else if (config.trailingStopLoss?.enabled) {
    const cTsl = config.trailingStopLoss;
    tslEl.textContent = `ENABLED (+${cTsl.trailByPoints} per +${cTsl.stepPoints} from Entry +${cTsl.activationPoints})`;
    tslEl.className = 'text-ok';
  } else {
    tslEl.textContent = 'OFF';
    tslEl.className = 'muted';
  }

  $('stratExitStatus').textContent = t.exitStatus || '--';
  $('stratPnl').textContent = t.realizedPnl !== null && t.realizedPnl !== undefined ? fmtInr(t.realizedPnl) : '--';
  $('stratPnl').className = t.realizedPnl > 0 ? 'text-ok' : t.realizedPnl < 0 ? 'text-danger' : '';
  $('stratReason').textContent = daily.lastError || daily.reason || 'Ready.';
}

function renderStrategyLogs() {
  const list = $('stratLogsList');
  if (!appState.strategyLogs.length) {
    list.innerHTML = '<div class="muted">No strategy events yet.</div>';
    return;
  }
  list.innerHTML = '';
  for (const log of appState.strategyLogs.slice(0, 80)) {
    const div = document.createElement('div');
    div.className = `strat-log-row cat-${log.category || 'STRATEGY'}`;
    div.textContent = `[${log.category}] ${log.message}`;
    list.appendChild(div);
  }
}

wireEvents();
loadConfigAndUser();
