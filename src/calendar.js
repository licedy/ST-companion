// 陪伴日历模块（融合自 ichiko00/tavern-calendar，全面接入增量同步缓存、分支/楼层去重与一键跳转存档）
// 采用原生 Top-Layer <dialog id="cas-cal"> + 自定义防闪退角色筛选菜单 + 全库流式增量上屏

import {
  getAllCharacters,
  getCurrentCharacterInfo,
  getCharacterAvatarUrlByFile,
  jumpToCharacterChat,
  switchToCharacter,
  notifyToast,
  syncHostThemeVars,
  getHostThemeSnapshot,
} from './tauri-bridge.js';
import {
  toDayKey,
  formatHHMM,
  escapeHtml,
} from './date-utils.js';
import { hash53 } from './dedup.js';
import {
  getSettings,
  isDedupEnabled,
  updateSettings,
  ensureLocalCacheMirrorHydrated,
} from './storage.js';
import {
  buildCalendarDaysFromCache,
  scanAllForCalendar,
  getCharacterProfileFromCache,
  ensureSingleCharacterIndexed,
  cancelScopedScan,
  isScanActive,
  attachScanListeners,
} from './scanner.js';
import {
  renderCharacterFootprintView,
  hydrateMemorableQuoteBox,
  buildAnnualNarrativeHtml,
} from './char-profile.js';

const WEEKDAYS_CN = ['一', '二', '三', '四', '五', '六', '日'];
const MEDALS = ['🥇', '🥈', '🥉'];

const CROWN_SVG = `<svg class="cas-cal-crown" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M3 18h18v2H3v-2zm0-2l2-9 5 4 2-6 2 6 5-4 2 9H3z"/></svg>`;

let dialogEl = null;
let viewportCleanup = null;
let externalOnSettingsSync = null;
let externalOnOpenGallery = null;

// 日历视图内部状态
const calState = {
  view: 'month',          // 'footprint' | 'month' | 'year'
  year: new Date().getFullYear(),
  month: new Date().getMonth() + 1, // 1..12
  selectedDay: toDayKey(new Date()),
  scopeAvatar: '',        // '' = 全部角色, '<avatar.png>' = 仅指定角色
  scopeSearch: '',        // 角色下拉菜单搜索词
  scopeMenuOpen: false,
  daysData: {},           // { "YYYY-MM-DD": { [avatar]: { name, avatar, user, char, first, last, files } } }
  indexedChars: 0,
  activeChars: 0,
  totalChars: 0,
  pendingChars: 0,
  staleChars: 0,
  invalidDates: 0,
  charOptions: [],        // [{ avatar, name, floors, daysCount }]
  lastStatusText: '',
  jumping: false,
  singleIndexingAvatar: '',
  externalBackHandler: null,
  externalBackLabel: '',
  internalBackSnapshot: null,
};

/**
 * 为不同角色生成跟随当前浅色/深色酒馆主题的莫兰迪柔和标签配色
 */
function getCharChipStyleVars(avatarKey) {
  const hue = hash53(String(avatarKey || 'default')) % 360;
  const { isLight } = getHostThemeSnapshot();
  if (isLight) {
    return `--char-color:hsl(${hue}, 44%, 36%);--char-dot:hsl(${hue}, 50%, 58%);--char-bg:hsla(${hue}, 48%, 62%, 0.15);--char-border:hsla(${hue}, 42%, 58%, 0.28);`;
  }
  return `--char-color:hsl(${hue}, 62%, 78%);--char-dot:hsl(${hue}, 60%, 64%);--char-bg:hsla(${hue}, 56%, 56%, 0.18);--char-border:hsla(${hue}, 54%, 62%, 0.28);`;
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
  calState.indexedChars = snap.indexedChars || 0;
  calState.activeChars = snap.activeChars || 0;
  calState.totalChars = snap.totalChars || 0;
  calState.pendingChars = snap.pendingChars || 0;
  calState.staleChars = snap.staleChars || 0;
  calState.invalidDates = snap.invalidDates || 0;
  calState.charOptions = snap.charOptions || [];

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
  const charTotals = new Map();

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
 * 注意：彻底弃用原生 <select>（修复 Chromium/Tauri 下原生下拉弹窗关闭误触发 <dialog> backdrop click 导致日历闪退）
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
          <button type="button" id="cas-cal-back-btn" class="cas-cal-back-btn" style="display: none;">
            <i class="fa-solid fa-arrow-left"></i>
            <span id="cas-cal-back-text">返回</span>
          </button>
          <span class="cas-cal-brand-icon"><i class="fa-regular fa-calendar-check"></i></span>
          <div class="cas-cal-brand-titles">
            <h3 id="cas-cal-main-title">陪伴日历</h3>
            <span id="cas-cal-subtitle" class="cas-cal-subtitle">按日回看每一段相伴足迹</span>
          </div>
        </div>
        <div class="cas-cal-header-actions">
          <div class="cas-cal-seg" role="tablist" aria-label="视图切换">
            <button type="button" class="cas-cal-seg-btn" data-cal-view="footprint">相伴足迹</button>
            <button type="button" class="cas-cal-seg-btn active" data-cal-view="month">月历回看</button>
            <button type="button" class="cas-cal-seg-btn" data-cal-view="year">全年回看</button>
          </div>
          <button type="button" id="cas-cal-gallery-btn" class="cas-cal-icon-btn" title="打开时光画廊（周/月/年主角展示）" aria-label="打开时光画廊">
            <i class="fa-regular fa-images"></i>
          </button>
          <button type="button" id="cas-cal-close" class="cas-cal-icon-btn" title="关闭日历" aria-label="关闭">
            <i class="fa-solid fa-xmark"></i>
          </button>
        </div>
      </header>

      <!-- 工具控制栏：日期导航 + 自定义防闪退角色筛选菜单 + 去重联动 -->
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
          <div id="cas-cal-scope-wrap" class="cas-cal-scope-wrap">
            <button type="button" id="cas-cal-scope-btn" class="cas-cal-scope-btn" aria-haspopup="listbox" aria-expanded="false">
              <i class="fa-solid fa-users cas-cal-scope-icon"></i>
              <span id="cas-cal-scope-label" class="cas-cal-scope-label">全部角色</span>
              <i class="fa-solid fa-chevron-down cas-cal-scope-arrow"></i>
            </button>
            <div id="cas-cal-scope-menu" class="cas-cal-scope-menu" style="display: none;">
              <div class="cas-cal-scope-search-box">
                <i class="fa-solid fa-magnifying-glass"></i>
                <input type="text" id="cas-cal-scope-search" placeholder="搜索有聊天记录的角色..." autocomplete="off" />
              </div>
              <div id="cas-cal-scope-list" class="cas-cal-scope-list" role="listbox"></div>
            </div>
          </div>

          <label class="cas-cal-dedup-toggle" title="全局同步：仅统计真实互动，剔除分支复制与同楼重Roll重复计数">
            <input type="checkbox" id="cas-cal-dedup-chk" />
            <span>去重统计</span>
          </label>
        </div>
      </div>

      <!-- 增量扫描进度条（仅在首次/有新存档增量整理时显示，带随时停止按钮） -->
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
        <!-- 单人专属「相伴足迹」（只显示聊过的日子柱状图 + 总览数据 + 相伴记忆签/时光拾音） -->
        <div id="cas-cal-footprint-section" class="cas-cal-footprint-layout" style="display: none;"></div>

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
          <button type="button" id="cas-cal-refresh" class="cas-cal-refresh-btn" title="检查并同步新增或变动过的聊天存档">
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
 * 获取指定 avatar 对应的角色显示名
 */
function resolveCharNameByAvatar(avatar) {
  if (!avatar) return '全部角色';
  const opt = calState.charOptions.find(o => o.avatar === avatar);
  if (opt?.name) return opt.name;
  const live = getAllCharacters().find(c => c?.avatar === avatar);
  if (live?.name) return live.name;
  return avatar.replace(/\.png$/i, '');
}

/**
 * 渲染自定义角色范围选择器按钮与下拉菜单列表
 */
function renderScopeDropdown() {
  if (!dialogEl) return;
  const btn = dialogEl.querySelector('#cas-cal-scope-btn');
  const labelEl = dialogEl.querySelector('#cas-cal-scope-label');
  const iconEl = btn?.querySelector('.cas-cal-scope-icon');
  const listEl = dialogEl.querySelector('#cas-cal-scope-list');
  if (!btn || !labelEl || !listEl) return;

  if (!calState.scopeAvatar) {
    labelEl.textContent = calState.activeChars > 0
      ? `全部角色 (${calState.activeChars})`
      : '全部角色';
    if (iconEl) iconEl.className = 'fa-solid fa-users cas-cal-scope-icon';
  } else {
    labelEl.textContent = resolveCharNameByAvatar(calState.scopeAvatar);
    if (iconEl) iconEl.className = 'fa-solid fa-user cas-cal-scope-icon';
  }

  const kw = calState.scopeSearch.trim().toLowerCase();
  const curChar = getCurrentCharacterInfo();
  const itemsHtml = [];

  // 1. 全部角色选项
  if (!kw || '全部角色'.includes(kw)) {
    const isAct = calState.scopeAvatar === '';
    const subBadge = calState.activeChars > 0
      ? `${calState.activeChars} 位有记录`
      : `共 ${calState.totalChars} 位`;
    itemsHtml.push(`
      <button type="button" class="cas-cal-scope-item ${isAct ? 'is-active' : ''}" data-scope-val="">
        <span class="cas-cal-scope-item-main">
          <i class="fa-solid fa-layer-group"></i>
          <span>全部角色</span>
        </span>
        <span class="cas-cal-scope-item-badge">${escapeHtml(subBadge)}</span>
      </button>
    `);
  }

  // 2. 当前打开的角色快捷置顶
  if (curChar?.avatar) {
    const curName = curChar.name || curChar.avatar.replace(/\.png$/i, '');
    if (!kw || curName.toLowerCase().includes(kw)) {
      const isAct = calState.scopeAvatar === curChar.avatar;
      const curOpt = calState.charOptions.find(o => o.avatar === curChar.avatar);
      const badge = curOpt ? `${curOpt.floors} 楼` : '当前角色';
      itemsHtml.push(`
        <button type="button" class="cas-cal-scope-item ${isAct ? 'is-active' : ''}" data-scope-val="${escapeHtml(curChar.avatar)}">
          <span class="cas-cal-scope-item-main">
            <i class="fa-solid fa-star"></i>
            <span>当前：${escapeHtml(curName)}</span>
          </span>
          <span class="cas-cal-scope-item-badge">${escapeHtml(badge)}</span>
        </button>
      `);
    }
  }

  // 3. 所有已索引到有效对话足迹的角色列表（按总楼数降序）
  const filteredChars = calState.charOptions.filter(o => {
    if (curChar?.avatar && o.avatar === curChar.avatar && !kw) return false;
    if (!kw) return true;
    return o.name.toLowerCase().includes(kw);
  });

  if (filteredChars.length > 0) {
    itemsHtml.push(`<div class="cas-cal-scope-divider">有相伴足迹的角色（${filteredChars.length}）</div>`);
    for (const item of filteredChars) {
      const isAct = calState.scopeAvatar === item.avatar;
      itemsHtml.push(`
        <button type="button" class="cas-cal-scope-item ${isAct ? 'is-active' : ''}" data-scope-val="${escapeHtml(item.avatar)}">
          <span class="cas-cal-scope-item-main">
            <span>${escapeHtml(item.name)}</span>
          </span>
          <span class="cas-cal-scope-item-badge">${item.floors} 楼 · ${item.daysCount} 天</span>
        </button>
      `);
    }
  } else if (kw && itemsHtml.length === 0) {
    itemsHtml.push(`<div class="cas-cal-scope-empty">未找到匹配「${escapeHtml(calState.scopeSearch)}」的有记录角色</div>`);
  } else if (calState.pendingChars > 0) {
    itemsHtml.push(`<div class="cas-cal-scope-empty">正在后台整理其余 ${calState.pendingChars} 位角色...</div>`);
  }

  listEl.innerHTML = itemsHtml.join('');
}

function toggleScopeMenu(forceOpen) {
  if (!dialogEl) return;
  const menu = dialogEl.querySelector('#cas-cal-scope-menu');
  const btn = dialogEl.querySelector('#cas-cal-scope-btn');
  const searchInput = dialogEl.querySelector('#cas-cal-scope-search');
  if (!menu || !btn) return;

  const next = typeof forceOpen === 'boolean' ? forceOpen : !calState.scopeMenuOpen;
  calState.scopeMenuOpen = next;
  menu.style.display = next ? '' : 'none';
  btn.setAttribute('aria-expanded', next ? 'true' : 'false');
  btn.classList.toggle('is-open', next);

  if (next) {
    calState.scopeSearch = '';
    if (searchInput) searchInput.value = '';
    renderScopeDropdown();
  }
}

/**
 * 若当前在单人「相伴足迹」下选中的角色尚未建立按日 summary（如单存档角色此前仅有排行轻量快照），按需秒级为该角色建立足迹
 */
async function maybeEnsureSingleCharIndexed(avatar) {
  if (!avatar || calState.singleIndexingAvatar === avatar) return;
  const prof = getCharacterProfileFromCache(avatar);
  if (!prof || !prof.needsSingleScan) return;

  calState.singleIndexingAvatar = avatar;
  renderCalendarUI();
  try {
    await ensureSingleCharacterIndexed(avatar);
  } catch (err) {
    console.warn('[CompanionAssistant] Single char footprint index failed:', err);
  } finally {
    if (calState.singleIndexingAvatar === avatar) {
      calState.singleIndexingAvatar = '';
    }
    if (dialogEl && dialogEl.open) {
      reloadCalendarFromSyncCache(true);
      renderCalendarUI();
    }
  }
}

/**
 * 在日历内部点击任意角色（如月度前三名奖牌、当日卡片头像/名字、年度榜首）直达 Ta 的单人「相伴足迹」，并压入一键返回快照
 */
function navigateToCharacterFootprintInsideCalendar(targetAvatar) {
  if (!targetAvatar) return;
  if (calState.view !== 'footprint' || calState.scopeAvatar !== targetAvatar) {
    calState.internalBackSnapshot = {
      view: calState.view,
      scopeAvatar: calState.scopeAvatar,
      year: calState.year,
      month: calState.month,
      selectedDay: calState.selectedDay,
      label: calState.scopeAvatar ? '返回上页' : (calState.view === 'year' ? '返回年历' : '返回月历'),
    };
  }
  calState.scopeAvatar = targetAvatar;
  calState.view = 'footprint';
  calState.lastStatusText = '';
  reloadCalendarFromSyncCache(true);
  renderCalendarUI();
  maybeEnsureSingleCharIndexed(targetAvatar);
}

/**
 * 渲染整个日历内部视图
 */
function renderCalendarUI() {
  if (!dialogEl) return;
  const settings = getSettings();

  dialogEl.querySelectorAll('.cas-cal-seg-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.calView === calState.view);
  });

  // 顶栏左上角「← 返回」按钮（支持返回排行榜或返回日历上一视角）
  const backBtn = dialogEl.querySelector('#cas-cal-back-btn');
  const backText = dialogEl.querySelector('#cas-cal-back-text');
  if (backBtn && backText) {
    if (calState.internalBackSnapshot) {
      backText.textContent = calState.internalBackSnapshot.label || '返回';
      backBtn.style.display = 'inline-flex';
    } else if (typeof calState.externalBackHandler === 'function') {
      backText.textContent = calState.externalBackLabel || '返回排行';
      backBtn.style.display = 'inline-flex';
    } else {
      backBtn.style.display = 'none';
    }
  }

  // 在「相伴足迹」单人全周期视图下隐藏年/月翻页器（柱状图一次性展示所有聊过的日子）
  const navGroup = dialogEl.querySelector('.cas-cal-nav-group');
  const yearInput = dialogEl.querySelector('#cas-cal-year-input');
  const monthInput = dialogEl.querySelector('#cas-cal-month-input');
  const monthWrap = dialogEl.querySelector('#cas-cal-month-wrap');
  if (navGroup) navGroup.style.display = calState.view === 'footprint' ? 'none' : '';
  if (yearInput && document.activeElement !== yearInput) yearInput.value = calState.year;
  if (monthInput && document.activeElement !== monthInput) monthInput.value = calState.month;
  if (monthWrap) monthWrap.style.display = calState.view === 'month' ? 'inline-flex' : 'none';

  const dedupChk = dialogEl.querySelector('#cas-cal-dedup-chk');
  if (dedupChk) {
    dedupChk.checked = isDedupEnabled(settings);
  }

  renderScopeDropdown();

  const fpSec = dialogEl.querySelector('#cas-cal-footprint-section');
  const monthSec = dialogEl.querySelector('#cas-cal-month-section');
  const yearSec = dialogEl.querySelector('#cas-cal-year-section');

  if (calState.view === 'footprint') {
    fpSec.style.display = '';
    monthSec.style.display = 'none';
    yearSec.style.display = 'none';
    const profile = calState.scopeAvatar ? getCharacterProfileFromCache(calState.scopeAvatar) : null;
    const isIndexingThis = Boolean(calState.scopeAvatar && calState.singleIndexingAvatar === calState.scopeAvatar);
    renderCharacterFootprintView(fpSec, profile, calState.selectedDay, isIndexingThis);
  } else if (calState.view === 'month') {
    fpSec.style.display = 'none';
    monthSec.style.display = '';
    yearSec.style.display = 'none';
    renderMonthView();
    renderAgendaPane();
  } else {
    fpSec.style.display = 'none';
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

  if (metrics.totalFloors === 0) {
    if (calState.pendingChars > 0 && isScanActive('calendar')) {
      podiumEl.innerHTML = `
        <div class="cas-cal-podium-empty">
          <span>正在整理全库角色聊天记录（已索引 ${calState.indexedChars}/${calState.totalChars} 位），发现足迹后将实时上屏...</span>
        </div>
      `;
    } else if (calState.indexedChars === 0 && calState.totalChars > 0) {
      podiumEl.innerHTML = `
        <div class="cas-cal-podium-empty">
          <span>尚未建立日历索引，请点击右下角「增量刷新」整理全部角色足迹</span>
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
      <button
        type="button"
        class="cas-cal-podium-chip cas-cal-podium-clickable"
        data-goto-char="${escapeHtml(c.avatar)}"
        style="${getCharChipStyleVars(c.avatar)}"
        title="点击查看「${escapeHtml(c.name)}」的单人相伴足迹"
      >
        <span class="cas-cal-medal">${MEDALS[idx]}</span>
        <span class="cas-cal-podium-name">${escapeHtml(c.name)}</span>
        <span class="cas-cal-podium-count">${c.floors} 楼</span>
      </button>
    `).join('');

    podiumEl.innerHTML = `
      <div class="cas-cal-podium-summary">
        <span>本月相伴 <b>${metrics.activeDays}</b> 天 · 共 <b>${metrics.totalFloors}</b> 楼</span>
      </div>
      <div class="cas-cal-podium-list">${topChips}</div>
    `;
  }

  const firstDayOfMonth = new Date(year, month - 1, 1);
  const daysInMonth = new Date(year, month, 0).getDate();
  const startOffset = (firstDayOfMonth.getDay() + 6) % 7;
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

    // 去掉名字前占空间的圆点；奖牌独立包裹以便在 360px 窄屏格子里自动收起，把宽度 100% 留给角色名字
    const visibleChips = charEntries.slice(0, 3).map(r => {
      const medal = !isOutside ? (metrics.medalMap.get(r.avatar) || '') : '';
      return `
        <div class="cas-cal-chip" style="${getCharChipStyleVars(r.avatar)}" title="${escapeHtml(r.name)}: ${r.total} 楼">
          ${medal ? `<span class="cas-cal-chip-medal">${medal}</span>` : ''}
          <span class="cas-cal-chip-name">${escapeHtml(r.name)}</span>
          <span class="cas-cal-chip-num">${r.total}</span>
        </div>
      `;
    }).join('');

    const overflowCount = charEntries.length - 3;
    const overflowHtml = overflowCount > 0
      ? `<div class="cas-cal-chip-more">+${overflowCount}</div>`
      : '';

    cellsHtml.push(`
      <button type="button" class="${classes}" data-day-key="${dayKey}">
        <div class="cas-cal-day-top">
          <span class="cas-cal-day-num">${dayNum}</span>
          ${isBusiest ? `<span class="cas-cal-crown-wrap" title="本月聊得最嗨的一天（${dayTotal} 楼）">${CROWN_SVG}</span>` : (dayTotal > 0 ? `<span class="cas-cal-day-sum">${dayTotal}<span class="cas-cal-day-sum-unit">楼</span></span>` : '')}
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
      <div class="cas-cal-agenda-card" style="${getCharChipStyleVars(rec.avatar)}">
        <div class="cas-cal-agenda-card-top">
          <img
            class="cas-cal-agenda-avatar cas-cal-char-jump-trigger"
            data-goto-char="${escapeHtml(rec.avatar)}"
            src="${escapeHtml(avatarUrl)}"
            onerror="this.src='../img/char-default.png'"
            title="点击查看「${escapeHtml(rec.name)}」的单人相伴足迹"
            alt=""
          />
          <div class="cas-cal-agenda-meta">
            <button
              type="button"
              class="cas-cal-agenda-name cas-cal-agenda-name-btn"
              data-goto-char="${escapeHtml(rec.avatar)}"
              title="点击查看「${escapeHtml(rec.name)}」的单人相伴足迹"
            >
              <span>${escapeHtml(rec.name)}</span>
              <i class="fa-solid fa-chevron-right"></i>
            </button>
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

  const topCharHtml = ym.topChar
    ? `<button type="button" class="cas-cal-year-topchar-btn" data-goto-char="${escapeHtml(ym.topChar.avatar)}" title="点击查看「${escapeHtml(ym.topChar.name)}」的单人相伴足迹">${escapeHtml(ym.topChar.name)}（${ym.topChar.floors} 楼）↗</button>`
    : '<b>暂无</b>';

  const narrativeHtml = buildAnnualNarrativeHtml(year, ym, calState.daysData, calState.scopeAvatar);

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
    ${narrativeHtml}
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
        ${topCharHtml}
      </div>
    </div>
    <div class="cas-cal-year-chart">
      ${rowsHtml}
    </div>
    <div class="cas-cal-year-gallery-row">
      <button type="button" class="cas-cal-year-gallery-btn" data-open-gallery="1">
        <i class="fa-regular fa-images"></i>
        <span>打开时光画廊 · 查看 ${year} 每月 / 每周 / 历年主角展示</span>
        <i class="fa-solid fa-arrow-right"></i>
      </button>
    </div>
    <div class="cas-cal-year-tip">点击任意月份可切回该月日历 · 点击榜首角色可看 Ta 的相伴足迹</div>
  `;
}

/**
 * 渲染底部精简有效信息（绝不冗长挤压右侧「增量刷新」按钮）
 */
function renderFooterStatus() {
  const statusEl = dialogEl?.querySelector('#cas-cal-status');
  if (!statusEl) return;

  if (calState.lastStatusText) {
    statusEl.textContent = calState.lastStatusText;
    return;
  }

  const activeDaysCount = Object.keys(calState.daysData).length;
  if (calState.indexedChars === 0 && calState.totalChars > 0) {
    statusEl.textContent = `准备整理 ${calState.totalChars} 位角色...`;
    return;
  }

  if (calState.scopeAvatar) {
    statusEl.textContent = `${resolveCharNameByAvatar(calState.scopeAvatar)} · 活跃 ${activeDaysCount} 天`;
  } else if (calState.indexedChars < calState.totalChars) {
    statusEl.textContent = `已整理 ${calState.indexedChars}/${calState.totalChars} 位 · 活跃 ${activeDaysCount} 天`;
  } else {
    statusEl.textContent = `${calState.activeChars} 位有记录 · 活跃 ${activeDaysCount} 天`;
  }
}

/**
 * 执行增量日历扫描（支持实时进度显示、流式上屏与随时停止保留断点）
 */
async function runCalendarIncrementalScan(autoLocateAfter = false, showBarImmediately = true, onlyDirtyOrCur = false) {
  if (!dialogEl) return;

  const progressWrap = dialogEl.querySelector('#cas-cal-progress-wrap');
  const progressText = dialogEl.querySelector('#cas-cal-progress-text');
  const progressBar = dialogEl.querySelector('#cas-cal-progress-bar');
  const refreshBtn = dialogEl.querySelector('#cas-cal-refresh');

  if (showBarImmediately) {
    progressWrap.style.display = '';
    progressBar.style.width = '2%';
    progressText.textContent = '正在快速筛查全库角色存档...';
  }
  if (showBarImmediately) {
    refreshBtn.disabled = true;
  }

  try {
    const res = await scanAllForCalendar({
      filterAvatar: '',
      forceRescan: false,
      onlyDirtyOrCur,
      onProgress: (pct, text, hasHeavyWork = false) => {
        if (!dialogEl) return;
        // 仅在首次建库、手动点击刷新、或确实检测到多位角色新增大量存档时显示进度条；日常打开 0 闪烁静默同步
        if (showBarImmediately || (hasHeavyWork && pct < 100)) {
          progressWrap.style.display = '';
        }
        progressBar.style.width = `${pct}%`;
        progressText.textContent = text;
      },
      onBatchUpdated: () => {
        if (!dialogEl) return;
        const hadNoDays = Object.keys(calState.daysData).length === 0;
        reloadCalendarFromSyncCache(autoLocateAfter && hadNoDays);
        renderCalendarUI();
      },
    });

    reloadCalendarFromSyncCache(autoLocateAfter);

    if (res.aborted) {
      calState.lastStatusText = `已暂停整理（已完成 ${calState.indexedChars}/${calState.totalChars} 位角色，进度已保存，下次自动续扫）`;
    } else if (res.readFiles > 0) {
      calState.lastStatusText = '';
    }
    renderCalendarUI();
  } catch (err) {
    console.warn('[CompanionAssistant] Calendar scan error:', err);
    calState.lastStatusText = '整理过程中遇到网络波动，已自动保存已完成角色进度';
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
  const shell = dlg.querySelector('.cas-cal-shell');
  const scopeWrap = dlg.querySelector('#cas-cal-scope-wrap');

  const closeDialog = () => {
    toggleScopeMenu(false);
    // 关闭日历弹窗时不掐断正在后台建立的索引（仅点击“停止”按钮时才中断），让剩余角色静默收尾
    attachScanListeners('calendar', {});
    if (viewportCleanup) viewportCleanup();
    if (dlg.open) dlg.close();
  };

  dlg.querySelector('#cas-cal-close').addEventListener('click', closeDialog);

  const jumpToGalleryFromCalendar = () => {
    if (typeof externalOnOpenGallery !== 'function') return;
    const snap = {
      view: calState.view,
      scopeAvatar: calState.scopeAvatar,
      year: calState.year,
      month: calState.month,
      selectedDay: calState.selectedDay,
    };
    closeDialog();
    externalOnOpenGallery(snap.year, () => {
      calState.view = snap.view;
      calState.scopeAvatar = snap.scopeAvatar;
      calState.year = snap.year;
      calState.month = snap.month;
      calState.selectedDay = snap.selectedDay;
      openCompanionCalendar({
        initialView: snap.view,
        keepPrevScope: true,
        skipAutoLocate: true,
      });
    });
  };

  dlg.querySelector('#cas-cal-gallery-btn')?.addEventListener('click', jumpToGalleryFromCalendar);

  // 顶栏左上角「← 返回」按钮：优先退回日历内部上一视角，否则退回外部来源（如陪伴排行原滚动位置）
  dlg.querySelector('#cas-cal-back-btn').addEventListener('click', () => {
    if (calState.internalBackSnapshot) {
      const snap = calState.internalBackSnapshot;
      calState.internalBackSnapshot = null;
      calState.view = snap.view || 'month';
      calState.scopeAvatar = snap.scopeAvatar || '';
      calState.year = snap.year || calState.year;
      calState.month = snap.month || calState.month;
      calState.selectedDay = snap.selectedDay || calState.selectedDay;
      reloadCalendarFromSyncCache(false);
      renderCalendarUI();
      return;
    }
    if (typeof calState.externalBackHandler === 'function') {
      const cb = calState.externalBackHandler;
      calState.externalBackHandler = null;
      calState.externalBackLabel = '';
      closeDialog();
      cb();
    }
  });

  // 严格防误触遮罩关闭：仅当按下和抬起都真实位于 .cas-cal-shell 矩形框外部时才关闭弹窗
  let backdropPointerDownOutside = false;
  dlg.addEventListener('pointerdown', (e) => {
    if (calState.scopeMenuOpen && scopeWrap && !scopeWrap.contains(e.target)) {
      toggleScopeMenu(false);
      backdropPointerDownOutside = false;
      return;
    }
    if (!shell) {
      backdropPointerDownOutside = false;
      return;
    }
    const rect = shell.getBoundingClientRect();
    const insideShell =
      shell.contains(e.target) ||
      (e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom);
    backdropPointerDownOutside = !insideShell && e.clientX > 0 && e.clientY > 0;
  });

  dlg.addEventListener('pointerup', (e) => {
    if (!backdropPointerDownOutside || !shell) return;
    backdropPointerDownOutside = false;
    const rect = shell.getBoundingClientRect();
    const outsideShell =
      !shell.contains(e.target) &&
      e.clientX > 0 &&
      e.clientY > 0 &&
      (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom);
    if (outsideShell) {
      closeDialog();
    }
  });

  dlg.addEventListener('close', () => {
    toggleScopeMenu(false);
    attachScanListeners('calendar', {});
    if (viewportCleanup) viewportCleanup();
  });

  // 自定义角色范围筛选下拉框交互
  dlg.querySelector('#cas-cal-scope-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    toggleScopeMenu();
  });

  dlg.querySelector('#cas-cal-scope-search').addEventListener('input', (e) => {
    calState.scopeSearch = e.target.value || '';
    renderScopeDropdown();
  });

  dlg.querySelector('#cas-cal-scope-list').addEventListener('click', (e) => {
    const itemBtn = e.target.closest('.cas-cal-scope-item');
    if (!itemBtn) return;
    e.stopPropagation();
    const nextVal = itemBtn.dataset.scopeVal || '';
    calState.scopeAvatar = nextVal;
    calState.internalBackSnapshot = null;
    calState.lastStatusText = '';
    // 若在单人「相伴足迹」下切回了「全部角色」，自动切回全角色月历视图
    if (!nextVal && calState.view === 'footprint') {
      calState.view = 'month';
    }
    toggleScopeMenu(false);
    reloadCalendarFromSyncCache(true);
    renderCalendarUI();

    if (nextVal) {
      maybeEnsureSingleCharIndexed(nextVal);
    } else if (calState.pendingChars > 0 && !isScanActive('calendar')) {
      runCalendarIncrementalScan(false, true);
    }
  });

  // 视图切换：相伴足迹 / 月历 / 全年
  dlg.querySelectorAll('.cas-cal-seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetView = btn.dataset.calView;
      if (!targetView || calState.view === targetView) return;
      calState.view = targetView;

      // 切换到「相伴足迹」时，若当前是「全部角色」，自动聚焦当前打开的角色（或历史对话第 1 名角色）
      if (targetView === 'footprint' && !calState.scopeAvatar) {
        const curChar = getCurrentCharacterInfo();
        const fallbackAvatar = (curChar?.avatar && calState.charOptions.some(o => o.avatar === curChar.avatar))
          ? curChar.avatar
          : (calState.charOptions[0]?.avatar || curChar?.avatar || '');
        if (fallbackAvatar) {
          calState.scopeAvatar = fallbackAvatar;
          reloadCalendarFromSyncCache(true);
          maybeEnsureSingleCharIndexed(fallbackAvatar);
        }
      }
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

  // 去重快捷开关（0ms 切换预聚合的四口径缓存，同时联动主面板）
  dlg.querySelector('#cas-cal-dedup-chk').addEventListener('change', (e) => {
    const enabled = Boolean(e.target.checked);
    updateSettings({
      dedupEnabled: enabled,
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
    runCalendarIncrementalScan(false, true);
  });

  dlg.querySelector('#cas-cal-stop-btn').addEventListener('click', () => {
    cancelScopedScan('calendar');
  });

  // 代理点击：全界面角色跳转 / 打开时光画廊 / 相伴足迹柱状图联动 / 时光拾音换一句 / 选择日期 / 点击存档一键跳转
  dlg.querySelector('#cas-cal-body').addEventListener('click', async (e) => {
    const openGalleryEl = e.target.closest('[data-open-gallery]');
    if (openGalleryEl) {
      jumpToGalleryFromCalendar();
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
      return;
    }

    const openCharBtn = e.target.closest('[data-open-char]');
    if (openCharBtn && openCharBtn.dataset.openChar) {
      if (calState.jumping) return;
      const targetAvatar = openCharBtn.dataset.openChar;
      calState.jumping = true;
      try {
        await switchToCharacter(targetAvatar);
        notifyToast('success', `已切换到「${resolveCharNameByAvatar(targetAvatar)}」`);
        closeDialog();
      } catch (err) {
        notifyToast('warning', err?.message || '切换角色失败');
      } finally {
        calState.jumping = false;
      }
      return;
    }

    const quoteNextBtn = e.target.closest('[data-quote-next]');
    if (quoteNextBtn && quoteNextBtn.dataset.quoteNext) {
      const fpSec = dlg.querySelector('#cas-cal-footprint-section');
      hydrateMemorableQuoteBox(fpSec, quoteNextBtn.dataset.quoteNext, [], true);
      return;
    }

    const gotoCharEl = e.target.closest('[data-goto-char]');
    if (gotoCharEl && gotoCharEl.dataset.gotoChar) {
      navigateToCharacterFootprintInsideCalendar(gotoCharEl.dataset.gotoChar);
      return;
    }

    const fpDayEl = e.target.closest('[data-fp-day]');
    if (fpDayEl && fpDayEl.dataset.fpDay) {
      const key = fpDayEl.dataset.fpDay;
      calState.selectedDay = key;
      const fpSec = dlg.querySelector('#cas-cal-footprint-section');
      if (fpSec) {
        fpSec.querySelectorAll('.cas-fp-bar-col.is-selected, .cas-fp-day-row.is-selected').forEach(el => el.classList.remove('is-selected'));
        const targetBar = fpSec.querySelector(`.cas-fp-bar-col[data-fp-day="${key}"]`);
        const targetRow = fpSec.querySelector(`.cas-fp-day-row[data-fp-row="${key}"]`);
        if (targetBar) {
          targetBar.classList.add('is-selected');
          const scroller = fpSec.querySelector('#cas-fp-bars-scroller');
          if (scroller && !fpDayEl.closest('.cas-fp-bar-col')) {
            const targetLeft = targetBar.offsetLeft - scroller.clientWidth / 2 + targetBar.clientWidth / 2;
            scroller.scrollTo({ left: Math.max(0, targetLeft), behavior: 'smooth' });
          }
        }
        if (targetRow) {
          targetRow.classList.add('is-selected');
          if (!fpDayEl.closest('.cas-fp-day-row')) {
            targetRow.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }
        }
      }
      return;
    }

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
    }
  });
}

/**
 * 打开陪伴日历主弹窗
 * - 支持传入 targetAvatar + initialView: 'footprint' 直接打开指定角色的单人「相伴足迹」柱状图与回忆签
 * - 自动同步酒馆当前美化主题色，100% 不透明不透底
 */
export async function openCompanionCalendar(options = {}) {
  if (options.onSettingsSync) {
    externalOnSettingsSync = options.onSettingsSync;
  }
  if (typeof options.onOpenGallery === 'function') {
    externalOnOpenGallery = options.onOpenGallery;
  }

  syncHostThemeVars();
  const dlg = ensureCalendarDialog();
  toggleScopeMenu(false);

  calState.internalBackSnapshot = null;
  calState.externalBackHandler = typeof options.onBack === 'function' ? options.onBack : null;
  calState.externalBackLabel = options.backLabel || '';

  if (options.targetAvatar) {
    calState.scopeAvatar = options.targetAvatar;
    calState.view = options.initialView || 'footprint';
  } else if (options.defaultCurrentChar) {
    const cur = getCurrentCharacterInfo();
    if (cur?.avatar) {
      calState.scopeAvatar = cur.avatar;
    }
  } else if (!options.keepPrevScope) {
    // 常规从主面板点击「陪伴日历」打开时，若上次是从排行榜带进来的单人页，恢复为标准全角色月历
    if (!calState.externalBackHandler && calState.view === 'footprint' && !options.initialView) {
      calState.scopeAvatar = '';
      calState.view = 'month';
    }
  }

  if (options.initialView) {
    calState.view = options.initialView;
  }

  await ensureLocalCacheMirrorHydrated();
  calState.lastStatusText = '';
  reloadCalendarFromSyncCache(!options.skipAutoLocate);
  renderCalendarUI();

  if (!dlg.open) {
    dlg.showModal();
  }
  attachVisualViewportSync(dlg);

  // 若直接进入单人「相伴足迹」且该角色尚未建立按日 summary，优先秒级单独整理这 1 位角色！
  if (calState.scopeAvatar && calState.view === 'footprint') {
    await maybeEnsureSingleCharIndexed(calState.scopeAvatar);
    return;
  }

  // 若后台上次打开启动的建库仍在运行，直接无缝接管实时进度；否则按是否还有未建库角色决定显式建库或 0ms 静默核对
  if (calState.totalChars > 0) {
    if (isScanActive('calendar') || calState.pendingChars > 0) {
      runCalendarIncrementalScan(calState.activeChars <= 1, true, false);
    } else {
      runCalendarIncrementalScan(false, false, true);
    }
  }
}

/**
 * 在酒馆输入栏左侧魔法棒快捷菜单 (#extensionsMenu) 挂载或更新「陪伴日历」入口
 */
export function syncQuickCalendarLauncher(onSettingsSync = null, onOpenGallery = null) {
  if (onSettingsSync) {
    externalOnSettingsSync = onSettingsSync;
  }
  if (typeof onOpenGallery === 'function') {
    externalOnOpenGallery = onOpenGallery;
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
