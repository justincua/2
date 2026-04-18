const state = { bots: [], summary: null, refreshMs: 2000 };
const summaryGrid = document.getElementById('summaryGrid');
const botCards = document.getElementById('botCards');
const searchInput = document.getElementById('searchInput');
const botCount = document.getElementById('botCount');
const appName = document.getElementById('appName');
const serverClock = document.getElementById('serverClock');

init();

async function init() {
  bindTabs();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
  await loadMeta();
  await refresh();
  setInterval(refresh, state.refreshMs);
  setInterval(() => {
    serverClock.textContent = new Date().toLocaleTimeString('vi-VN');
  }, 1000);
  searchInput.addEventListener('input', renderBots);
}

async function loadMeta() {
  try {
    const res = await fetch('/api/public/meta', { cache: 'no-store' });
    const data = await res.json();
    if (data.appName) appName.textContent = data.appName;
    if (data.refreshMs) state.refreshMs = data.refreshMs;
  } catch {}
}

async function refresh() {
  try {
    const res = await fetch('/api/public/bots', { cache: 'no-store' });
    const data = await res.json();
    if (!data.ok) return;
    state.bots = data.bots || [];
    state.summary = data.summary || {};
    renderSummary();
    renderBots();
  } catch {
    summaryGrid.innerHTML = `<div class="empty">Không tải được dữ liệu.</div>`;
  }
}

function renderSummary() {
  const s = state.summary || {};
  const items = [
    ['Tổng bot', s.totalBots ?? 0, 'Bot đang có dữ liệu'],
    ['Online', s.onlineBots ?? 0, 'Bot cập nhật dưới 15 giây'],
    ['Lãi ngày', money(s.totalDayProfit), 'Tổng realProfit'],
    ['Floating', money(s.totalFloating), 'Tổng floating'],
    ['Paused', s.pausedBots ?? 0, 'Bot đang tạm dừng'],
    ['DD TB', `${num(s.avgDd)}%`, 'Drawdown trung bình']
  ];
  summaryGrid.innerHTML = items.map(([label, value, sub]) => `
    <div class="kpi">
      <div class="kpi-label">${escapeHtml(label)}</div>
      <div class="kpi-value">${escapeHtml(String(value))}</div>
      <div class="kpi-sub">${escapeHtml(sub)}</div>
    </div>
  `).join('');
}

function renderBots() {
  const q = searchInput.value.trim().toLowerCase();
  const filtered = state.bots.filter(bot => {
    if (!q) return true;
    return [bot.bot, bot.symbol, bot.id, bot.botKey].join(' ').toLowerCase().includes(q);
  });

  botCount.textContent = `${filtered.length} bot`;
  if (!filtered.length) {
    botCards.innerHTML = `<div class="empty">Chưa có bot nào.</div>`;
    return;
  }

  botCards.innerHTML = filtered.map(bot => {
    const onlineBadge = bot.online ? '<span class="badge green">ONLINE</span>' : '<span class="badge red">OFFLINE</span>';
    const statusBadge = badgeByStatus(bot.status);
    const signal = signalText(bot.sigall);
    const signalClass = bot.sigall === 1 ? 'tag-signal-buy' : bot.sigall === -1 ? 'tag-signal-sell' : 'tag-signal-wait';
    return `
      <div class="bot-card">
        <div class="bot-head">
          <div>
            <div class="bot-name">${escapeHtml(bot.bot)}</div>
            <div class="bot-meta">${escapeHtml(bot.symbol)} · ID ${escapeHtml(bot.id || '-')}</div>
          </div>
          <div class="pill small">${escapeHtml(timeAgo(bot.updatedAt))}</div>
        </div>
        <div class="badges">${onlineBadge}${statusBadge}<span class="badge blue">${escapeHtml(bot.timeMode || 'time')}</span></div>
        <div class="bot-grid">
          ${metric('Balance', money(bot.balance))}
          ${metric('Equity', money(bot.equity))}
          ${metric('Lãi ngày', coloredMoney(bot.realProfit))}
          ${metric('Floating', coloredMoney(bot.floating))}
          ${metric('DD', `${num(bot.dd)}%`)}
          ${metric('Orders', String(bot.orders ?? 0))}
          ${metric('Buy / Sell', `${bot.buy ?? 0} / ${bot.sell ?? 0}`)}
          ${metric('Signal', `<span class="${signalClass}">${signal}</span>`)}
          ${metric('Target', money(bot.target))}
          ${metric('Còn thiếu', money(bot.remain))}
        </div>
        <div class="bot-foot">
          <div><span class="muted">Action:</span> ${escapeHtml(bot.action || '-')}</div>
          <div style="margin-top:6px"><span class="muted">Hedge:</span> ${escapeHtml(bot.hedge || '-')}</div>
        </div>
      </div>
    `;
  }).join('');
}

function bindTabs() {
  document.querySelectorAll('.bottom-nav button').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.bottom-nav button').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      const tab = btn.dataset.tab;
      document.getElementById('tab-home').classList.toggle('hidden', tab !== 'home');
      document.getElementById('tab-bots').classList.toggle('hidden', tab !== 'bots');
      document.getElementById('tab-info').classList.toggle('hidden', tab !== 'info');
    });
  });
}

function metric(label, value) {
  return `<div class="metric"><div class="metric-label">${label}</div><div class="metric-value">${value}</div></div>`;
}
function badgeByStatus(status) {
  const s = String(status || '').toUpperCase();
  if (s === 'RUNNING') return '<span class="badge green">RUNNING</span>';
  if (s === 'PAUSED') return '<span class="badge yellow">PAUSED</span>';
  return `<span class="badge">${escapeHtml(s || 'UNKNOWN')}</span>`;
}
function signalText(v) { return v === 1 ? 'BUY' : v === -1 ? 'SELL' : 'WAIT'; }
function money(v) { return num(v).toFixed(2); }
function coloredMoney(v) {
  const n = num(v);
  const cls = n > 0 ? 'good' : n < 0 ? 'bad' : 'muted';
  return `<span class="${cls}">${n.toFixed(2)}</span>`;
}
function num(v) { return Number(v || 0); }
function timeAgo(iso) {
  if (!iso) return '-';
  const diff = Math.max(0, Date.now() - new Date(iso).getTime());
  const sec = Math.floor(diff / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.floor(hr / 24)}d`;
}
function escapeHtml(str) {
  return String(str).replace(/[&<>'"]/g, s => ({ '&':'&amp;','<':'&lt;','>':'&gt;',"'":'&#39;','"':'&quot;' }[s]));
}
