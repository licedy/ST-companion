// 陪伴日历模块（融合自 ichiko00/tavern-calendar，全面接入增量同步缓存、分支/楼层去重与一键跳转存档）
// 采用原生 Top-Layer <dialog id="cas-cal"> + visualViewport 动态视口同步，彻底免疫宿主 CSS transform 裁切

import {
  getAllCharacters,
  getCurrentCharacterInfo,
  getCharacterAvatarUrlByFile,
  jumpToCharacterChat,
  notifyToast,
} from './tauri-bridge.js';
import {
  toDayKey,
  formatHHMM,
  escapeHtml,
} from './date-utils.js';
import { hash53 } from './dedup.js';
import {
  getSettings,
  updateSettings,
} from './storage.js';
import {
  buildCalendarDaysFromCache,
  scanAllForCalendar,
  cancelScopedScan,
  isScanActive,
} from './scanner.js';

const WEEKDAYS_CN = ['一', '二', '三', '四', '五', '六', '日'];
const MEDALS = ['🥇', '🥈', '🥉'];

const CROWN_SVG = `<svg class="cas-cal-crown" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M3 18h18v2H3v-2zm0-2l2-9 5 4 2-6 2 6 5-4 2 9H3z"/></svg>`;

let dialogEl = null;
let viewportCleanup = null;
let externalOnSettingsSync = null;

// 日历视图内部状态
const calState = {
  view: 'month',          // 'month' | 'year'
  year: new Date().getFullYear(),
  month: new Date().getMonth() + 1, // 1..12
  selectedDay: toDayKey(new Date()),
  scopeAvatar: '',        // '' = 全部角色, '<avatar.png>' = 仅指定角色
  daysData: {},           // { "YYYY-MM-DD": { [avatar]: { name, avatar, user, char, first, last, files } } }
  scannedChars: 0,
  invalidDates: 0,
  lastStatusText: '',
  jumping: false,
};

/**
 * 为不同角色生成稳定、高辨识度的柔和色相
 */
function getCharColorHsl(avatarKey) {
  const hue = hash53(String(avatarKey || 'default')) % 360;
  return `hsl(${hue}, 72%, 62%)`;
}

function getCharColorBg(avatarKey) {
  const hue = hash53(String(avatarKey || 'default')) % 360;
  return `hsla(${hue}, 72%, 56%, 0.16)`;
}

function clampYear(y) {
  const n = parseInt(y, 10);
  if (Number.isNaN(n)) return new Date().getFullYear();
  return Math.max(100, Math.min(9999, n));
}

function clampMonth(m) {
  const n = parseInt(m, 10);
  if (Number.isNaN(n)) return new Date().getMonth() + 1;
  return Math.max(1, Math.min(12, n));
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function makeMonthPrefix(year, month) {
  return `${year}-${pad2(month)}-`;
}

/**
 * 同步移动端/桌面端 visualViewport 到 <dialog> CSS 变量，防止软键盘或宿主缩放导致错位
 */
function attachVisualViewportSync(dlg) {
  if (viewportCleanup) viewportCleanup();
  const updateViewportVars = () => {
    if (!dlg || !dlg.open) return;
    const vv = window.visualViewport;
    const vw = vv ? vv.width : window.innerWidth;
    const vh = vv ? vv.height : window.innerHeight;
    const vtop = vv ? vv.offsetTop : 0;
    const vleft = vv ? vv.offsetLeft : 0;
    dlg.style.setProperty('--cas-cal-vw', `${vw}px`);
    dlg.style.setProperty('--cas-cal-vh', `${vh}px`);
    dlg.style.setProperty('--cas-cal-vtop', `${vtop}px`);
    dlg.style.setProperty('--cas-cal-vleft', `${vleft}px`);
  };

  updateViewportVars();
  const vv = window.visualViewport;
  if (vv) {
    vv.addEventListener('resize', updateViewportVars);
    vv.addEventListener('scroll', updateViewportVars);
  }
  window.addEventListener('resize', updateViewportVars);

  viewportCleanup = () => {
    if (vv) {
      vv.removeEventListener('resize', updateViewportVars);
      vv.removeEventListener('scroll', updateViewportVars);
    }
    window.removeEventListener('resize', updateViewportVars);
    viewportCleanup = null;
  };
}

/**
 * 从同步缓存刷新内存日历数据（0 网络请求，毫秒级响应）
 */
function reloadCalendarFromSyncCache(autoLocateLatest = false) {
  const snap = buildCalendarDaysFromCache(calState.scopeAvatar);
  calState.daysData = snap.days || {};
  calState.scannedChars = snap.scannedChars || 0;
  calState.invalidDates = snap.invalidDates || 0;

  const allDayKeys = Object.keys(calState.daysData).sort();
  if (autoLocateLatest && allDayKeys.length > 0) {
    const curPrefix = makeMonthPrefix(calState.year, calState.month);
    const hasInCurrentMonth = allDayKeys.some(k => k.startsWith(curPrefix));
    if (!hasInCurrentMonth) {
      const latestKey = allDayKeys[allDayKeys.length - 1];
      const [yStr, mStr] = latestKey.split('-');
      calState.year = clampYear(yStr);
      calState.month = clampMonth(mStr);
      calState.selectedDay = latestKey;
    } else if (!calState.daysData[calState.selectedDay]) {
      const monthKeys = allDayKeys.filter(k => k.startsWith(curPrefix));
      if (monthKeys.length > 0) {
        calState.selectedDay = monthKeys[monthKeys.length - 1];
      }
    }
  }
}

/**
 * 计算某个月份的汇总指标、角色前三名奖牌与最忙碌皇冠日
 */
function computeMonthMetrics(year, month) {
  const prefix = makeMonthPrefix(year, month);
  let totalFloors = 0;
  let activeDays = 0;
  let busiestDayKey = '';
  let busiestDayFloors = 0;
  const charTotals = new Map(); // avatar -> { avatar, name, floors }

  for (const [dayKey, charMap] of Object.entries(calState.daysData)) {
    if (!dayKey.startsWith(prefix)) continue;
    let daySum = 0;
    for (const rec of Object.values(charMap)) {
      const f = (rec.user || 0) + (rec.char || 0);
      if (f <= 0) continue;
      daySum += f;
      const prev = charTotals.get(rec.avatar) || { avatar: rec.avatar, name: rec.name, floors: 0 };
      prev.floors += f;
      charTotals.set(rec.avatar, prev);
    }
    if (daySum > 0) {
      activeDays++;
      totalFloors += daySum;
      if (daySum >= busiestDayFloors) {
        busiestDayFloors = daySum;
        busiestDayKey = dayKey;
      }
    }
  }

  const rankedChars = Array.from(charTotals.values()).sort((a, b) => b.floors - a.floors);
  const medalMap = new Map();
  rankedChars.slice(0, 3).forEach((item, idx) => {
    if (item.floors > 0) medalMap.set(item.avatar, MEDALS[idx]);
  });

  return {
    totalFloors,
    activeDays,
    busiestDayKey: busiestDayFloors > 0 ? busiestDayKey : '',
    busiestDayFloors,
    rankedChars,
    medalMap,
  };
}

/**
 * 计算全年的 1~12 月份统计与年度角色榜首
 */
function computeYearMetrics(year) {
  const yearPrefix = `${year}-`;
  const months = Array.from({ length: 12 }, (_, idx) => ({
    month: idx + 1,
    floors: 0,
    activeDays: 0,
    busiestDay: '',
    busiestFloors: 0,
  }));

  let annualFloors = 0;
  let annualActiveDays = 0;
  const charTotals = new Map();

  for (const [dayKey, charMap] of Object.entries(calState.daysData)) {
    if (!dayKey.startsWith(yearPrefix)) continue;
    const mIdx = parseInt(dayKey.slice(5, 7), 10) - 1;
    if (mIdx < 0 || mIdx >= 12) continue;

    let daySum = 0;
    for (const rec of Object.values(charMap)) {
      const f = (rec.user || 0) + (rec.char || 0);
      if (f <= 0) continue;
      daySum += f;
      const prev = charTotals.get(rec.avatar) || { avatar: rec.avatar, name: rec.name, floors: 0 };
      prev.floors += f;
      charTotals.set(rec.avatar, prev);
    }

    if (daySum > 0) {
      annualFloors += daySum;
      annualActiveDays++;
      const mBucket = months[mIdx];
      mBucket.floors += daySum;
      mBucket.activeDays++;
      if (daySum >= mBucket.busiestFloors) {
        mBucket.busiestFloors = daySum;
        mBucket.busiestDay = dayKey;
      }
    }
  }

  const activeMonths = months.filter(m => m.floors > 0).length;
  const maxMonthFloors = Math.max(0, ...months.map(m => m.floors));

  // 为全年楼层最高的前 3 个活跃月份颁发金银铜牌
  const sortedActiveMonths = months
    .filter(m => m.floors > 0)
    .slice()
    .sort((a, b) => b.floors - a.floors);
  const monthRankMap = new Map();
  sortedActiveMonths.slice(0, 3).forEach((m, idx) => {
    monthRankMap.set(m.month, idx + 1);
  });

  const topChar = Array.from(charTotals.values()).sort((a, b) => b.floors - a.floors)[0] || null;

  return {
    annualFloors,
    annualActiveDays,
    activeMonths,
    maxMonthFloors,
    months,
    monthRankMap,
    topChar,
  };
}

/**
 * 构建并确保 <dialog id="cas-cal"> 挂载于 document.documentElement
 */
function ensureCalendarDialog() {
  if (dialogEl && document.documentElement.contains(dialogEl)) {
    return dialogEl;
  }

  const existing = document.getElementById('cas-cal');
  if (existing) existing.remove();

  const dlg = document.createElement('dialog');
  dlg.id = 'cas-cal';
  dlg.innerHTML = `
    <div class="cas-cal-shell">
      <!-- 顶栏 -->
      <header class="cas-cal-header">
        <div class="cas-cal-brand">
          <span class="cas-cal-brand-icon"><i class="fa-regular fa-calendar-check"></i></span>
          <div class="cas-cal-brand-titles">
            <h3>陪伴日历</h3>
            <span id="cas-cal-subtitle" class="cas-cal-subtitle">按日回看每一段相伴足迹</span>
          </div>
        </div>
        <div class="cas-cal-header-actions">
          <div class="cas-cal-seg" role="tablist" aria-label="视图切换">
            <button type="button" class="cas-cal-seg-btn active" data-cal-view="month">月历回看</button>
            <button type="button" class="cas-cal-seg-btn" data-cal-view="year">全年回看</button>
          </div>
          <button type="button" id="cas-cal-close" class="cas-cal-icon-btn" title="关闭日历" aria-label="关闭">
            <i class="fa-solid fa-xmark"></i>
          </button>
        </div>
      </header>

      <!-- 工具控制栏：日期导航 + 角色筛选 + 去重联动 -->
      <div class="cas-cal-toolbar">
        <div class="cas-cal-nav-group">
          <button type="button" id="cas-cal-prev" class="cas-cal-nav-btn" title="上一页">‹</button>
          <div class="cas-cal-ym-inputs">
            <input type="number" id="cas-cal-year-input" min="100" max="9999" aria-label="年份" />
            <span class="cas-cal-ym-unit">年</span>
            <span id="cas-cal-month-wrap" class="cas-cal-month-wrap">
              <input type="number" id="cas-cal-month-input" min="1" max="12" aria-label="月份" />
              <span class="cas-cal-ym-unit">月</span>
            </span>
          </div>
          <button type="button" id="cas-cal-next" class="cas-cal-nav-btn" title="下一页">›</button>
          <button type="button" id="cas-cal-today" class="cas-cal-today-btn">今天</button>
        </div>

        <div class="cas-cal-filter-group">
          <select id="cas-cal-scope" class="cas-cal-select" title="筛选展示范围">
            <option value="">全部角色</option>
          </select>
          <label class="cas-cal-dedup-toggle" title="与陪伴助手设置实时联动：合并分支公共前置楼层并剔除刷屏重复楼层">
            <input type="checkbox" id="cas-cal-dedup-chk" />
            <span>合并重复分支/楼层</span>
          </label>
        </div>
      </div>

      <!-- 增量扫描进度条（仅扫描时显示，带随时停止按钮） -->
      <div id="cas-cal-progress-wrap" class="cas-cal-progress-wrap" style="display: none;">
        <div class="cas-cal-progress-info">
          <span id="cas-cal-progress-text">正在增量整理聊天记录...</span>
          <button type="button" id="cas-cal-stop-btn" class="cas-cal-stop-btn">
            <i class="fa-solid fa-stop"></i> 停止（保存已扫进度）
          </button>
        </div>
        <div class="cas-cal-progress-track">
          <div id="cas-cal-progress-bar" class="cas-cal-progress-bar" style="width: 0%;"></div>
        </div>
      </div>

      <!-- 主体内容区 -->
      <div id="cas-cal-body" class="cas-cal-body">
        <!-- 月历视图：左侧日历网格 + 右侧当日议程 -->
        <div id="cas-cal-month-section" class="cas-cal-month-layout">
          <div class="cas-cal-grid-pane">
            <div id="cas-cal-month-podium" class="cas-cal-month-podium"></div>
            <div class="cas-cal-weekdays">
              ${WEEKDAYS_CN.map(w => `<div>${w}</div>`).join('')}
            </div>
            <div id="cas-cal-days-grid" class="cas-cal-days-grid"></div>
          </div>
          <aside id="cas-cal-agenda-pane" class="cas-cal-agenda-pane"></aside>
        </div>

        <!-- 全年视图 -->
        <div id="cas-cal-year-section" class="cas-cal-year-layout" style="display: none;"></div>
      </div>

      <!-- 底栏：缓存状态诊断 + 增量刷新 -->
      <footer class="cas-cal-footer">
        <div id="cas-cal-status" class="cas-cal-status"></div>
        <div class="cas-cal-footer-btns">
          <button type="button" id="cas-cal-refresh" class="cas-cal-refresh-btn" title="仅扫描新增或变动过的聊天存档">
            <i class="fa-solid fa-arrows-rotate"></i> 增量刷新
          </button>
        </div>
      </footer>
    </div>
  `;

  document.documentElement.appendChild(dlg);
  dialogEl = dlg;
  bindCalendarDialogEvents(dlg);
  return dlg;
}

/**
 * 渲染范围下拉框（全部角色 vs 当前选中角色）
 */
function refreshScopeSelector() {
  if (!dialogEl) return;
  const select = dialogEl.querySelector('#cas-cal-scope');
  if (!select) return;

  const curChar = getCurrentCharacterInfo();
  const prevVal = calState.scopeAvatar;
  let html = '<option value="">全部角色</option>';

  if (curChar && curChar.avatar) {
    html += `<option value="${escapeHtml(curChar.avatar)}">仅当前：${escapeHtml(curChar.name)}</option>`;
  } else if (prevVal) {
    html += `<option value="${escapeHtml(prevVal)}">仅指定角色</option>`;
  }

  select.innerHTML = html;
  if (prevVal && Array.from(select.options).some(o => o.value === prevVal)) {
    select.value = prevVal;
  } else {
    calState.scopeAvatar = '';
    select.value = '';
  }
}

/**
 * 渲染整个日历内部视图
 */
function renderCalendarUI() {
  if (!dialogEl) return;
  const settings = getSettings();

  // 1. 同步顶栏视图分段按钮与输入框
  dialogEl.querySelectorAll('.cas-cal-seg-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.calView === calState.view);
  });

  const yearInput = dialogEl.querySelector('#cas-cal-year-input');
  const monthInput = dialogEl.querySelector('#cas-cal-month-input');
  const monthWrap = dialogEl.querySelector('#cas-cal-month-wrap');
  if (yearInput && document.activeElement !== yearInput) yearInput.value = calState.year;
  if (monthInput && document.activeElement !== monthInput) monthInput.value = calState.month;
  if (monthWrap) monthWrap.style.display = calState.view === 'month' ? 'inline-flex' : 'none';

  const dedupChk = dialogEl.querySelector('#cas-cal-dedup-chk');
  if (dedupChk) {
    dedupChk.checked = Boolean(settings.dedupBranches || settings.dedupFloors);
  }

  const monthSec = dialogEl.querySelector('#cas-cal-month-section');
  const yearSec = dialogEl.querySelector('#cas-cal-year-section');

  if (calState.view === 'month') {
    monthSec.style.display = '';
    yearSec.style.display = 'none';
    renderMonthView();
    renderAgendaPane();
  } else {
    monthSec.style.display = 'none';
    yearSec.style.display = '';
    renderYearView();
  }

  renderFooterStatus();
}

/**
 * 渲染月历网格与月度前三奖牌榜
 */
function renderMonthView() {
  const podiumEl = dialogEl.querySelector('#cas-cal-month-podium');
  const gridEl = dialogEl.querySelector('#cas-cal-days-grid');
  if (!podiumEl || !gridEl) return;

  const { year, month } = calState;
  const metrics = computeMonthMetrics(year, month);

  // 月度概览 + Top3 角色奖牌条
  if (metrics.totalFloors === 0) {
    if (calState.scannedChars === 0 && getAllCharacters().length > 0) {
      podiumEl.innerHTML = `
        <div class="cas-cal-podium-empty">
          <span>尚未建立日历索引，正在准备增量整理（也可随时点击右下角「增量刷新」）</span>
        </div>
      `;
    } else {
      podiumEl.innerHTML = `
        <div class="cas-cal-podium-empty">
          <span>${year} 年 ${month} 月暂无对话记录</span>
        </div>
      `;
    }
  } else {
    const topChips = metrics.rankedChars.slice(0, 3).map((c, idx) => `
      <span class="cas-cal-podium-chip" style="--char-color:${getCharColorHsl(c.avatar)};--char-bg:${getCharColorBg(c.avatar)};">
        <span class="cas-cal-medal">${MEDALS[idx]}</span>
        <span class="cas-cal-podium-name">${escapeHtml(c.name)}</span>
        <span class="cas-cal-podium-count">${c.floors} 楼</span>
      </span>
    `).join('');

    podiumEl.innerHTML = `
      <div class="cas-cal-podium-summary">
        <span>本月相伴 <b>${metrics.activeDays}</b> 天 · 共 <b>${metrics.totalFloors}</b> 楼</span>
      </div>
      <div class="cas-cal-podium-list">${topChips}</div>
    `;
  }

  // 计算当月网格（周一为首列）
  const firstDayOfMonth = new Date(year, month - 1, 1);
  const daysInMonth = new Date(year, month, 0).getDate();
  const startOffset = (firstDayOfMonth.getDay() + 6) % 7; // 周一=0 .. 周日=6
  const totalCells = Math.ceil((startOffset + daysInMonth) / 7) * 7;
  const todayKey = toDayKey(new Date());

  const prevMonthDate = new Date(year, month - 1, 0);
  const prevMonthDays = prevMonthDate.getDate();

  const cellsHtml = [];

  for (let i = 0; i < totalCells; i++) {
    let cellYear = year;
    let cellMonth = month;
    let dayNum = i - startOffset + 1;
    let isOutside = false;

    if (dayNum < 1) {
      isOutside = true;
      const d = new Date(year, month - 2, prevMonthDays + dayNum);
      cellYear = d.getFullYear();
      cellMonth = d.getMonth() + 1;
      dayNum = d.getDate();
    } else if (dayNum > daysInMonth) {
      isOutside = true;
      const d = new Date(year, month, dayNum - daysInMonth);
      cellYear = d.getFullYear();
      cellMonth = d.getMonth() + 1;
      dayNum = d.getDate();
    }

    const dayKey = `${cellYear}-${pad2(cellMonth)}-${pad2(dayNum)}`;
    const dayBucket = calState.daysData[dayKey] || null;
    const charEntries = dayBucket
      ? Object.values(dayBucket)
        .map(r => ({ ...r, total: (r.user || 0) + (r.char || 0) }))
        .filter(r => r.total > 0)
        .sort((a, b) => b.total - a.total)
      : [];

    const dayTotal = charEntries.reduce((s, r) => s + r.total, 0);
    const isToday = dayKey === todayKey;
    const isSelected = dayKey === calState.selectedDay;
    const isBusiest = !isOutside && dayKey === metrics.busiestDayKey && dayTotal > 0;

    const classes = [
      'cas-cal-day',
      isOutside ? 'is-outside' : '',
      isToday ? 'is-today' : '',
      isSelected ? 'is-selected' : '',
      dayTotal > 0 ? 'has-data' : '',
      isBusiest ? 'is-busiest' : '',
    ].filter(Boolean).join(' ');

    const visibleChips = charEntries.slice(0, 3).map(r => {
      const medal = !isOutside ? (metrics.medalMap.get(r.avatar) || '') : '';
      return `
        <div class="cas-cal-chip" style="--char-color:${getCharColorHsl(r.avatar)};--char-bg:${getCharColorBg(r.avatar)};" title="${escapeHtml(r.name)}: ${r.total} 楼">
          <span class="cas-cal-chip-dot"></span>
          <span class="cas-cal-chip-name">${medal ? `${medal}` : ''}${escapeHtml(r.name)}</span>
          <span class="cas-cal-chip-num">${r.total}</span>
        </div>
      `;
    }).join('');

    const overflowCount = charEntries.length - 3;
    const overflowHtml = overflowCount > 0
      ? `<div class="cas-cal-chip-more">+${overflowCount} 位 · 共 ${dayTotal} 楼</div>`
      : '';

    cellsHtml.push(`
      <button type="button" class="${classes}" data-day-key="${dayKey}">
        <div class="cas-cal-day-top">
          <span class="cas-cal-day-num">${dayNum}</span>
          ${isBusiest ? `<span class="cas-cal-crown-wrap" title="本月聊得最嗨的一天（${dayTotal} 楼）">${CROWN_SVG}</span>` : (dayTotal > 0 ? `<span class="cas-cal-day-sum">${dayTotal}楼</span>` : '')}
        </div>
        <div class="cas-cal-day-chips">
          ${visibleChips}
          ${overflowHtml}
        </div>
      </button>
    `);
  }

  gridEl.innerHTML = cellsHtml.join('');
}

/**
 * 渲染右侧/下方「这一天的相伴」每日议程详情与一键跳转存档按钮
 */
function renderAgendaPane() {
  const pane = dialogEl.querySelector('#cas-cal-agenda-pane');
  if (!pane) return;

  const dayKey = calState.selectedDay;
  const parts = String(dayKey || '').split('-');
  let titleStr = dayKey || '未选择日期';
  if (parts.length === 3) {
    const dt = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
    const wk = WEEKDAYS_CN[(dt.getDay() + 6) % 7] || '';
    titleStr = `${Number(parts[0])}年${Number(parts[1])}月${Number(parts[2])}日 · 周${wk}`;
  }

  const dayBucket = calState.daysData[dayKey] || {};
  const records = Object.values(dayBucket)
    .map(r => ({ ...r, total: (r.user || 0) + (r.char || 0) }))
    .filter(r => r.total > 0)
    .sort((a, b) => b.total - a.total);

  const totalFloors = records.reduce((s, r) => s + r.total, 0);

  if (records.length === 0) {
    pane.innerHTML = `
      <div class="cas-cal-agenda-head">
        <h4>${escapeHtml(titleStr)}</h4>
        <span>当日无对话记录</span>
      </div>
      <div class="cas-cal-agenda-empty">
        <i class="fa-regular fa-moon"></i>
        <p>这一天没有留下聊天足迹</p>
        <span>点击左侧带有角色标签的日期可查看详情并一键跳转原存档</span>
      </div>
    `;
    return;
  }

  const cardsHtml = records.map(rec => {
    const fTime = formatHHMM(rec.first);
    const lTime = formatHHMM(rec.last);
    let timeSpanText = '';
    if (fTime && lTime) {
      timeSpanText = fTime === lTime ? fTime : `${fTime} — ${lTime}`;
    } else if (fTime || lTime) {
      timeSpanText = fTime || lTime;
    }

    const avatarUrl = getCharacterAvatarUrlByFile(rec.avatar);
    const filesHtml = (rec.files || []).map(fileId => `
      <button
        type="button"
        class="cas-cal-jump-btn"
        data-jump-avatar="${escapeHtml(rec.avatar)}"
        data-jump-file="${escapeHtml(fileId)}"
        title="切换到该角色并打开存档：${escapeHtml(fileId)}"
      >
        <span class="cas-cal-jump-arrow">↗</span>
        <span class="cas-cal-jump-name">${escapeHtml(fileId)}</span>
      </button>
    `).join('');

    return `
      <div class="cas-cal-agenda-card" style="--char-color:${getCharColorHsl(rec.avatar)};--char-bg:${getCharColorBg(rec.avatar)};">
        <div class="cas-cal-agenda-card-top">
          <img class="cas-cal-agenda-avatar" src="${escapeHtml(avatarUrl)}" onerror="this.src='../img/char-default.png'" alt="" />
          <div class="cas-cal-agenda-meta">
            <div class="cas-cal-agenda-name">${escapeHtml(rec.name)}</div>
            <div class="cas-cal-agenda-sub">
              <span>你 ${rec.user} 楼 · 角色 ${rec.char} 楼</span>
              ${timeSpanText ? `<span class="cas-cal-agenda-time"><i class="fa-regular fa-clock"></i> ${timeSpanText}</span>` : ''}
            </div>
          </div>
          <div class="cas-cal-agenda-total">${rec.total}<span>楼</span></div>
        </div>
        ${filesHtml ? `<div class="cas-cal-agenda-files">${filesHtml}</div>` : ''}
      </div>
    `;
  }).join('');

  pane.innerHTML = `
    <div class="cas-cal-agenda-head">
      <h4>${escapeHtml(titleStr)}</h4>
      <span>共 ${records.length} 位角色 · ${totalFloors} 楼</span>
    </div>
    <div class="cas-cal-agenda-list">
      ${cardsHtml}
    </div>
  `;
}

/**
 * 渲染「全年回看」1~12 月横向柱状图与年度概览
 */
function renderYearView() {
  const yearSec = dialogEl.querySelector('#cas-cal-year-section');
  if (!yearSec) return;

  const { year } = calState;
  const ym = computeYearMetrics(year);

  const topCharText = ym.topChar
    ? `${escapeHtml(ym.topChar.name)}（${ym.topChar.floors} 楼）`
    : '暂无';

  const rowsHtml = ym.months.map(m => {
    const rank = ym.monthRankMap.get(m.month) || 0;
    const medal = rank > 0 ? MEDALS[rank - 1] : '';
    const pct = ym.maxMonthFloors > 0 ? Math.max(2, Math.round((m.floors / ym.maxMonthFloors) * 100)) : 0;
    const rankClass = rank > 0 ? `is-rank-${rank}` : '';

    return `
      <button type="button" class="cas-cal-year-row ${rankClass} ${m.floors > 0 ? 'has-data' : ''}" data-pick-month="${m.month}" data-busiest-day="${m.busiestDay || ''}">
        <div class="cas-cal-year-mname">
          <span>${m.month}月</span>
          ${medal ? `<span class="cas-cal-year-medal">${medal}</span>` : ''}
        </div>
        <div class="cas-cal-year-bar-track">
          ${m.floors > 0 ? `<div class="cas-cal-year-bar-fill" style="width: ${pct}%;"></div>` : ''}
        </div>
        <div class="cas-cal-year-mstats">
          <b>${m.floors} 楼</b>
          <span>${m.activeDays} 天活跃</span>
        </div>
      </button>
    `;
  }).join('');

  yearSec.innerHTML = `
    <div class="cas-cal-year-cards">
      <div class="cas-cal-year-stat">
        <span>${year} 全年总楼层</span>
        <b>${ym.annualFloors.toLocaleString()} 楼</b>
      </div>
      <div class="cas-cal-year-stat">
        <span>全年相伴天数</span>
        <b>${ym.annualActiveDays} 天</b>
      </div>
      <div class="cas-cal-year-stat">
        <span>活跃月份</span>
        <b>${ym.activeMonths} / 12 个月</b>
      </div>
      <div class="cas-cal-year-stat">
        <span>年度最多相伴</span>
        <b>${topCharText}</b>
      </div>
    </div>
    <div class="cas-cal-year-chart">
      ${rowsHtml}
    </div>
    <div class="cas-cal-year-tip">点击任意月份即可切回该月详细日历视图</div>
  `;
}

/**
 * 渲染底部诊断状态文案
 */
function renderFooterStatus() {
  const statusEl = dialogEl?.querySelector('#cas-cal-status');
  if (!statusEl) return;

  if (calState.lastStatusText) {
    statusEl.textContent = calState.lastStatusText;
    return;
  }

  const totalChars = getAllCharacters().length;
  const activeDaysCount = Object.keys(calState.daysData).length;
  const settings = getSettings();
  const dedupLabel = (settings.dedupBranches || settings.dedupFloors) ? '已开启去重' : '原始不去重';

  if (calState.scannedChars === 0) {
    statusEl.textContent = `共 ${totalChars} 位角色 · 尚未建立日历缓存，请点击右侧「增量刷新」`;
  } else {
    const invHint = calState.invalidDates > 0 ? ` · 忽略无时间戳消息 ${calState.invalidDates} 条` : '';
    statusEl.textContent = `已索引 ${calState.scannedChars} 位角色 · 累计活跃 ${activeDaysCount} 天 · ${dedupLabel}${invHint}`;
  }
}

/**
 * 执行增量日历扫描（支持实时进度显示与随时停止保留断点）
 */
async function runCalendarIncrementalScan(autoLocateAfter = false) {
  if (!dialogEl || isScanActive('calendar')) return;

  const progressWrap = dialogEl.querySelector('#cas-cal-progress-wrap');
  const progressText = dialogEl.querySelector('#cas-cal-progress-text');
  const progressBar = dialogEl.querySelector('#cas-cal-progress-bar');
  const refreshBtn = dialogEl.querySelector('#cas-cal-refresh');

  progressWrap.style.display = '';
  progressBar.style.width = '2%';
  progressText.textContent = '正在准备比对增量存档...';
  refreshBtn.disabled = true;

  try {
    const res = await scanAllForCalendar({
      filterAvatar: calState.scopeAvatar,
      forceRescan: false,
      onProgress: (pct, text) => {
        if (!dialogEl) return;
        progressBar.style.width = `${pct}%`;
        progressText.textContent = text;
      },
    });

    reloadCalendarFromSyncCache(autoLocateAfter);

    if (res.aborted) {
      calState.lastStatusText = '已停止扫描（已完成的角色进度已自动保存，下次点击增量刷新可继续）';
    } else if (res.readFiles === 0) {
      calState.lastStatusText = `已是最新状态（全部 ${res.skippedFiles} 个存档均命中同步/增量缓存）`;
    } else {
      calState.lastStatusText = `增量整理完成：新读取 ${res.readFiles} 个存档，跳过未变动 ${res.skippedFiles} 个存档` +
        (res.errors > 0 ? `（${res.errors} 个读取跳过）` : '');
    }
    renderCalendarUI();
  } catch (err) {
    console.warn('[CompanionAssistant] Calendar scan error:', err);
    calState.lastStatusText = '扫描过程中遇到异常，已保存已完成部分';
    reloadCalendarFromSyncCache(false);
    renderCalendarUI();
  } finally {
    if (dialogEl) {
      progressWrap.style.display = 'none';
      refreshBtn.disabled = false;
    }
  }
}

/**
 * 绑定日历弹窗内的所有交互事件
 */
function bindCalendarDialogEvents(dlg) {
  const closeDialog = () => {
    cancelScopedScan('calendar');
    if (viewportCleanup) viewportCleanup();
    if (dlg.open) dlg.close();
  };

  dlg.querySelector('#cas-cal-close').addEventListener('click', closeDialog);

  // 点击遮罩空白区域关闭
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg) closeDialog();
  });

  dlg.addEventListener('close', () => {
    cancelScopedScan('calendar');
    if (viewportCleanup) viewportCleanup();
  });

  // 视图切换：月历 / 全年
  dlg.querySelectorAll('.cas-cal-seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetView = btn.dataset.calView;
      if (!targetView || calState.view === targetView) return;
      calState.view = targetView;
      renderCalendarUI();
    });
  });

  // 上一月/年、下一月/年、今天
  dlg.querySelector('#cas-cal-prev').addEventListener('click', () => {
    if (calState.view === 'month') {
      calState.month--;
      if (calState.month < 1) {
        calState.month = 12;
        calState.year = clampYear(calState.year - 1);
      }
      calState.selectedDay = `${calState.year}-${pad2(calState.month)}-01`;
    } else {
      calState.year = clampYear(calState.year - 1);
    }
    renderCalendarUI();
  });

  dlg.querySelector('#cas-cal-next').addEventListener('click', () => {
    if (calState.view === 'month') {
      calState.month++;
      if (calState.month > 12) {
        calState.month = 1;
        calState.year = clampYear(calState.year + 1);
      }
      calState.selectedDay = `${calState.year}-${pad2(calState.month)}-01`;
    } else {
      calState.year = clampYear(calState.year + 1);
    }
    renderCalendarUI();
  });

  dlg.querySelector('#cas-cal-today').addEventListener('click', () => {
    const now = new Date();
    calState.year = now.getFullYear();
    calState.month = now.getMonth() + 1;
    calState.selectedDay = toDayKey(now);
    renderCalendarUI();
  });

  // 年份与月份输入框直接编辑
  const yearInput = dlg.querySelector('#cas-cal-year-input');
  const monthInput = dlg.querySelector('#cas-cal-month-input');

  const applyYearInput = () => {
    calState.year = clampYear(yearInput.value);
    yearInput.value = calState.year;
    calState.selectedDay = `${calState.year}-${pad2(calState.month)}-01`;
    renderCalendarUI();
  };
  const applyMonthInput = () => {
    calState.month = clampMonth(monthInput.value);
    monthInput.value = calState.month;
    calState.selectedDay = `${calState.year}-${pad2(calState.month)}-01`;
    renderCalendarUI();
  };

  yearInput.addEventListener('change', applyYearInput);
  monthInput.addEventListener('change', applyMonthInput);

  // 范围切换（全部角色 / 仅当前角色）
  dlg.querySelector('#cas-cal-scope').addEventListener('change', (e) => {
    calState.scopeAvatar = e.target.value || '';
    calState.lastStatusText = '';
    reloadCalendarFromSyncCache(true);
    renderCalendarUI();
  });

  // 去重快捷开关（0ms 切换预聚合的四口径缓存，同时联动主面板）
  dlg.querySelector('#cas-cal-dedup-chk').addEventListener('change', (e) => {
    const enabled = Boolean(e.target.checked);
    updateSettings({
      dedupBranches: enabled,
      dedupFloors: enabled,
    });
    calState.lastStatusText = '';
    reloadCalendarFromSyncCache(false);
    renderCalendarUI();
    if (typeof externalOnSettingsSync === 'function') {
      externalOnSettingsSync();
    }
  });

  // 增量刷新与随时停止
  dlg.querySelector('#cas-cal-refresh').addEventListener('click', () => {
    calState.lastStatusText = '';
    runCalendarIncrementalScan(false);
  });

  dlg.querySelector('#cas-cal-stop-btn').addEventListener('click', () => {
    cancelScopedScan('calendar');
  });

  // 代理点击：选择日期单元格 / 点击全年某月 / 点击存档一键跳转
  dlg.querySelector('#cas-cal-body').addEventListener('click', async (e) => {
    const dayBtn = e.target.closest('.cas-cal-day');
    if (dayBtn && dayBtn.dataset.dayKey) {
      const key = dayBtn.dataset.dayKey;
      const [yStr, mStr] = key.split('-');
      const targetY = clampYear(yStr);
      const targetM = clampMonth(mStr);
      calState.selectedDay = key;
      if (targetY !== calState.year || targetM !== calState.month) {
        calState.year = targetY;
        calState.month = targetM;
        renderCalendarUI();
      } else {
        dlg.querySelectorAll('.cas-cal-day.is-selected').forEach(el => el.classList.remove('is-selected'));
        dayBtn.classList.add('is-selected');
        renderAgendaPane();
      }
      return;
    }

    const monthRow = e.target.closest('.cas-cal-year-row');
    if (monthRow && monthRow.dataset.pickMonth) {
      calState.month = clampMonth(monthRow.dataset.pickMonth);
      calState.view = 'month';
      const busiest = monthRow.dataset.busiestDay;
      calState.selectedDay = busiest || `${calState.year}-${pad2(calState.month)}-01`;
      renderCalendarUI();
      return;
    }

    const jumpBtn = e.target.closest('.cas-cal-jump-btn');
    if (jumpBtn) {
      if (calState.jumping) return;
      const avatar = jumpBtn.dataset.jumpAvatar;
      const file = jumpBtn.dataset.jumpFile;
      if (!avatar || !file) return;

      calState.jumping = true;
      jumpBtn.classList.add('is-loading');
      try {
        await jumpToCharacterChat(avatar, file);
        notifyToast('success', `已打开存档：${file}`);
        closeDialog();
      } catch (err) {
        notifyToast('warning', err?.message || '切换存档失败');
      } finally {
        calState.jumping = false;
        jumpBtn.classList.remove('is-loading');
      }
    }
  });
}

/**
 * 打开陪伴日历主弹窗
 * - 若已有同步缓存（包括 PC 扫完同步到手机），0ms 直接展示，不发任何网络请求！
 * - 若本地与同步层完全为空（首次使用），自动启动带时间切片和「停止」按钮的温和增量扫描。
 */
export async function openCompanionCalendar(options = {}) {
  if (options.onSettingsSync) {
    externalOnSettingsSync = options.onSettingsSync;
  }

  const dlg = ensureCalendarDialog();
  refreshScopeSelector();

  if (options.defaultCurrentChar) {
    const cur = getCurrentCharacterInfo();
    if (cur?.avatar) {
      calState.scopeAvatar = cur.avatar;
      const sel = dlg.querySelector('#cas-cal-scope');
      if (sel) sel.value = cur.avatar;
    }
  }

  calState.lastStatusText = '';
  reloadCalendarFromSyncCache(true);
  renderCalendarUI();

  if (!dlg.open) {
    dlg.showModal();
  }
  attachVisualViewportSync(dlg);

  // 首次完全无任何索引数据时自动启动温和增量整理（用户随时可点停止或关闭）
  if (calState.scannedChars === 0 && getAllCharacters().length > 0) {
    runCalendarIncrementalScan(true);
  }
}

/**
 * 在酒馆输入栏左侧魔法棒快捷菜单 (#extensionsMenu) 挂载或更新「📅 陪伴日历」入口
 */
export function syncQuickCalendarLauncher(onSettingsSync = null) {
  if (onSettingsSync) {
    externalOnSettingsSync = onSettingsSync;
  }
  const show = Boolean(getSettings().showQuickCalendarBtn);
  const existing = document.getElementById('cas-cal-launch');

  if (!show) {
    if (existing) existing.style.display = 'none';
    return;
  }

  if (existing) {
    existing.style.display = '';
    return;
  }

  const menu = document.getElementById('extensionsMenu') || document.getElementById('extensions_menu');
  if (!menu) return;

  const item = document.createElement('div');
  item.id = 'cas-cal-launch';
  item.className = 'list-group-item flex-container flexGap5 interactable';
  item.tabIndex = 0;
  item.innerHTML = `
    <div class="fa-regular fa-calendar-check extensionsMenuExtensionButton"></div>
    <span>陪伴日历</span>
  `;
  item.addEventListener('click', () => {
    openCompanionCalendar({ onSettingsSync: externalOnSettingsSync });
  });
  menu.appendChild(item);
}
