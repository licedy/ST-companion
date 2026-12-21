// 「时光画廊」周 / 月 / 年头号主角展陈馆与高清画册海报渲染模块
// 职责：
// 1. 从已有跨端同步按日缓存 0ms 聚合「每月主角（十二月度肖像画廊）」「每周主角（活跃周陪伴流转）」「历年主角（年度纪念堂）」
// 2. 点击任意画卡直达该角色的单人「相伴足迹」，支持一键返回画廊原滚动位置
// 3. 支持将当前视图（含可选填的一句画册寄语，留空自动不显示）一键绘制为高清 2x 展馆海报 PNG 保存或分享

import {
  getAllCharacters,
  getCharacterAvatarUrlByFile,
  notifyToast,
  syncHostThemeVars,
  getHostThemeSnapshot,
} from './tauri-bridge.js';
import {
  toDayKey,
  escapeHtml,
} from './date-utils.js';
import {
  getSettings,
  isDedupEnabled,
  updateSettings,
  ensureLocalCacheMirrorHydrated,
} from './storage.js';
import {
  buildCalendarDaysFromCache,
  scanAllForCalendar,
  isScanActive,
  attachScanListeners,
} from './scanner.js';

const MONTHS_CN = ['一月', '二月', '三月', '四月', '五月', '六月', '七月', '八月', '九月', '十月', '十一月', '十二月'];
const EPIGRAPH_STORAGE_KEY = 'cas_gallery_epigraph_note';
const CROWN_MINI_SVG = `<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M3 18h18v2H3v-2zm0-2l2-9 5 4 2-6 2 6 5-4 2 9H3z"/></svg>`;

let dialogEl = null;
let viewportCleanup = null;
let externalOnSettingsSync = null;
let externalOnOpenFootprint = null;
let externalShowPreview = null;

const galState = {
  mode: 'month',         // 'month' | 'week' | 'year'
  year: new Date().getFullYear(),
  availableYears: [new Date().getFullYear()],
  weekOrder: 'desc',     // 'desc' (最新周优先) | 'asc' (时间正序)
  epigraph: '',
  daysData: {},
  indexedChars: 0,
  activeChars: 0,
  totalChars: 0,
  pendingChars: 0,
  externalBackHandler: null,
  externalBackLabel: '',
  exporting: false,
};

function loadSavedEpigraph() {
  try {
    return window.localStorage?.getItem(EPIGRAPH_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function saveEpigraph(val) {
  const clean = String(val || '').slice(0, 80);
  galState.epigraph = clean;
  try {
    window.localStorage?.setItem(EPIGRAPH_STORAGE_KEY, clean);
  } catch { /* ignore */ }
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function firstCharMonogram(name) {
  const s = String(name || '').trim();
  if (!s) return '伴';
  return Array.from(s)[0];
}

/**
 * 构建在世角色头像查找表（已删角色自动回退至首字艺术底板，确保 0 破图）
 */
function buildCharMetaLookup() {
  const map = new Map();
  for (const c of getAllCharacters()) {
    if (c?.avatar) {
      map.set(c.avatar, {
        name: c.name || c.avatar.replace(/\.png$/i, ''),
        avatarUrl: getCharacterAvatarUrlByFile(c.avatar),
        deleted: false,
      });
    }
  }
  return map;
}

function resolveCharDisplay(avatar, fallbackName, lookup) {
  const hit = lookup.get(avatar);
  if (hit) {
    return {
      avatar,
      name: hit.name || fallbackName || avatar.replace(/\.png$/i, ''),
      avatarUrl: hit.avatarUrl,
      deleted: false,
    };
  }
  return {
    avatar,
    name: fallbackName || String(avatar || '').replace(/\.png$/i, '') || '未知角色',
    avatarUrl: '',
    deleted: true,
  };
}

/**
 * 渲染带首字回退底板的肖像 HTML（符合 Zero-Broken-Image 规范）
 */
function renderPortraitMediaHtml(avatarUrl, name) {
  const initial = escapeHtml(firstCharMonogram(name));
  if (!avatarUrl) {
    return `
      <div class="cas-gal-media">
        <div class="cas-gal-monogram" style="display:flex;">${initial}</div>
      </div>
    `;
  }
  return `
    <div class="cas-gal-media">
      <img
        src="${escapeHtml(avatarUrl)}"
        alt="${escapeHtml(name)}"
        referrerpolicy="no-referrer"
        onerror="this.style.display='none';if(this.nextElementSibling)this.nextElementSibling.style.display='flex';"
      />
      <div class="cas-gal-monogram">${initial}</div>
    </div>
  `;
}

/**
 * 从同步缓存提取全量按日数据并梳理可选年份
 */
function reloadGalleryDataFromCache(autoPickLatestYear = false) {
  const snap = buildCalendarDaysFromCache('');
  galState.daysData = snap.days || {};
  galState.indexedChars = snap.indexedChars || 0;
  galState.activeChars = snap.activeChars || 0;
  galState.totalChars = snap.totalChars || 0;
  galState.pendingChars = snap.pendingChars || 0;

  const yearSet = new Set();
  for (const dayKey of Object.keys(galState.daysData)) {
    const y = parseInt(dayKey.slice(0, 4), 10);
    if (y >= 1990 && y <= 2100) yearSet.add(y);
  }
  const curY = new Date().getFullYear();
  if (yearSet.size === 0) yearSet.add(curY);

  const yearsAsc = Array.from(yearSet).sort((a, b) => a - b);
  galState.availableYears = yearsAsc;

  if (autoPickLatestYear || !yearSet.has(galState.year)) {
    galState.year = yearsAsc[yearsAsc.length - 1];
  }
}

/**
 * 1. 计算指定年份的「十二月度肖像画廊」与「年度焦点主角」
 */
function computeMonthlyShowcase(year) {
  const lookup = buildCharMetaLookup();
  const prefix = `${year}-`;
  const now = new Date();
  const nowY = now.getFullYear();
  const nowM = now.getMonth() + 1;

  const monthBuckets = Array.from({ length: 12 }, (_, idx) => ({
    month: idx + 1,
    monthLabel: `${pad2(idx + 1)} · ${MONTHS_CN[idx]}`,
    shortMonth: MONTHS_CN[idx],
    totalFloors: 0,
    activeDays: 0,
    charMap: new Map(),
  }));

  const annualCharMap = new Map();
  let annualTotalFloors = 0;
  let annualActiveDays = 0;

  for (const [dayKey, charMap] of Object.entries(galState.daysData)) {
    if (!dayKey.startsWith(prefix)) continue;
    const mIdx = parseInt(dayKey.slice(5, 7), 10) - 1;
    if (mIdx < 0 || mIdx >= 12) continue;

    const mb = monthBuckets[mIdx];
    let daySum = 0;

    for (const rec of Object.values(charMap)) {
      const f = (rec.user || 0) + (rec.char || 0);
      if (f <= 0) continue;
      daySum += f;

      const mPrev = mb.charMap.get(rec.avatar) || { avatar: rec.avatar, name: rec.name, floors: 0, activeDays: 0 };
      mPrev.floors += f;
      mPrev.activeDays += 1;
      mb.charMap.set(rec.avatar, mPrev);

      const yPrev = annualCharMap.get(rec.avatar) || { avatar: rec.avatar, name: rec.name, floors: 0, activeDays: 0, crownedMonths: 0 };
      yPrev.floors += f;
      yPrev.activeDays += 1;
      annualCharMap.set(rec.avatar, yPrev);
    }

    if (daySum > 0) {
      mb.totalFloors += daySum;
      mb.activeDays += 1;
      annualTotalFloors += daySum;
      annualActiveDays += 1;
    }
  }

  let peakMonthFloors = 0;
  let peakMonthNum = 0;
  let activeMonthsCount = 0;

  const months = monthBuckets.map(mb => {
    const ranked = Array.from(mb.charMap.values())
      .sort((a, b) => b.floors - a.floors || b.activeDays - a.activeDays)
      .map(item => ({
        ...item,
        ...resolveCharDisplay(item.avatar, item.name, lookup),
      }));

    const champion = ranked[0] || null;
    if (champion) {
      activeMonthsCount++;
      const yRec = annualCharMap.get(champion.avatar);
      if (yRec) yRec.crownedMonths += 1;
      if (mb.totalFloors > peakMonthFloors) {
        peakMonthFloors = mb.totalFloors;
        peakMonthNum = mb.month;
      }
    }

    const isFuture = year > nowY || (year === nowY && mb.month > nowM);
    return {
      month: mb.month,
      monthLabel: mb.monthLabel,
      shortMonth: mb.shortMonth,
      totalFloors: mb.totalFloors,
      activeDays: mb.activeDays,
      champion,
      runnersUp: ranked.slice(1, 3),
      extraCompanions: Math.max(0, ranked.length - 1),
      emptyState: isFuture ? '留白待续' : '静谧无言',
      isPeakMonth: false,
    };
  });

  if (peakMonthNum > 0 && activeMonthsCount >= 2) {
    const target = months[peakMonthNum - 1];
    if (target) target.isPeakMonth = true;
  }

  const annualRanked = Array.from(annualCharMap.values())
    .sort((a, b) => b.floors - a.floors || b.crownedMonths - a.crownedMonths || b.activeDays - a.activeDays)
    .map(item => ({
      ...item,
      ...resolveCharDisplay(item.avatar, item.name, lookup),
    }));

  return {
    year,
    annualTotalFloors,
    annualActiveDays,
    activeMonthsCount,
    annualCompanionsCount: annualRanked.length,
    yearHero: annualRanked[0] || null,
    months,
  };
}

/**
 * 2. 计算指定年份的「每周主角（活跃周陪伴流转）」
 */
function computeWeeklyShowcase(year) {
  const lookup = buildCharMetaLookup();
  const prefix = `${year}-`;
  const weekBuckets = new Map();

  for (const [dayKey, charMap] of Object.entries(galState.daysData)) {
    if (!dayKey.startsWith(prefix)) continue;
    const [yStr, mStr, dStr] = dayKey.split('-');
    const dt = new Date(Number(yStr), Number(mStr) - 1, Number(dStr));
    if (Number.isNaN(dt.getTime())) continue;

    const dowMonday0 = (dt.getDay() + 6) % 7;
    const monday = new Date(dt.getFullYear(), dt.getMonth(), dt.getDate() - dowMonday0);
    const sunday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6);
    const weekKey = toDayKey(monday);

    let daySum = 0;
    let bucket = weekBuckets.get(weekKey);
    if (!bucket) {
      bucket = {
        weekKey,
        monday,
        sunday,
        rangeLabel: `${pad2(monday.getMonth() + 1)}.${pad2(monday.getDate())} – ${pad2(sunday.getMonth() + 1)}.${pad2(sunday.getDate())}`,
        totalFloors: 0,
        activeDays: 0,
        charMap: new Map(),
      };
      weekBuckets.set(weekKey, bucket);
    }

    for (const rec of Object.values(charMap)) {
      const f = (rec.user || 0) + (rec.char || 0);
      if (f <= 0) continue;
      daySum += f;
      const prev = bucket.charMap.get(rec.avatar) || { avatar: rec.avatar, name: rec.name, floors: 0, activeDays: 0 };
      prev.floors += f;
      prev.activeDays += 1;
      bucket.charMap.set(rec.avatar, prev);
    }

    if (daySum > 0) {
      bucket.totalFloors += daySum;
      bucket.activeDays += 1;
    }
  }

  // 计算该年自然周序号（以当年 1 月 1 日所在周一为第 1 周基准）
  const jan1 = new Date(year, 0, 1);
  const jan1Monday = new Date(year, 0, 1 - ((jan1.getDay() + 6) % 7));

  const weeksAsc = Array.from(weekBuckets.values())
    .filter(w => w.totalFloors > 0)
    .sort((a, b) => a.weekKey.localeCompare(b.weekKey));

  const winCounter = new Map();
  const weeks = weeksAsc.map(w => {
    const diffDays = Math.round((w.monday.getTime() - jan1Monday.getTime()) / 86400000);
    const weekNum = Math.max(1, Math.floor(diffDays / 7) + 1);

    const ranked = Array.from(w.charMap.values())
      .sort((a, b) => b.floors - a.floors || b.activeDays - a.activeDays)
      .map(item => ({
        ...item,
        ...resolveCharDisplay(item.avatar, item.name, lookup),
      }));

    const champion = ranked[0];
    if (champion) {
      const prevWin = winCounter.get(champion.avatar) || { avatar: champion.avatar, name: champion.name, weeksWon: 0 };
      prevWin.weeksWon += 1;
      winCounter.set(champion.avatar, prevWin);
    }

    const sharePct = champion && w.totalFloors > 0
      ? Math.min(100, Math.max(10, Math.round((champion.floors / w.totalFloors) * 100)))
      : 100;

    return {
      weekKey: w.weekKey,
      weekNum,
      rangeLabel: w.rangeLabel,
      totalFloors: w.totalFloors,
      activeDays: w.activeDays,
      champion,
      runnerUp: ranked[1] || null,
      extraCompanions: Math.max(0, ranked.length - 1),
      sharePct,
    };
  });

  const topWeeklyChar = Array.from(winCounter.values())
    .sort((a, b) => b.weeksWon - a.weeksWon)[0] || null;

  return {
    year,
    totalActiveWeeks: weeks.length,
    topWeeklyChar,
    weeks: galState.weekOrder === 'desc' ? weeks.slice().reverse() : weeks,
  };
}

/**
 * 3. 计算跨年份「历年主角纪念堂」
 */
function computeYearlyShowcase() {
  const lookup = buildCharMetaLookup();
  const yearsDesc = galState.availableYears.slice().sort((a, b) => b - a);
  const yearCards = [];

  for (const y of yearsDesc) {
    const ms = computeMonthlyShowcase(y);
    if (ms.annualTotalFloors <= 0 || !ms.yearHero) continue;

    // 汇总当年全部角色排行以提取同行第 2~4 名
    const prefix = `${y}-`;
    const charTotals = new Map();
    for (const [dayKey, charMap] of Object.entries(galState.daysData)) {
      if (!dayKey.startsWith(prefix)) continue;
      for (const rec of Object.values(charMap)) {
        const f = (rec.user || 0) + (rec.char || 0);
        if (f <= 0) continue;
        const prev = charTotals.get(rec.avatar) || { avatar: rec.avatar, name: rec.name, floors: 0, activeDays: 0 };
        prev.floors += f;
        prev.activeDays += 1;
        charTotals.set(rec.avatar, prev);
      }
    }

    const ranked = Array.from(charTotals.values())
      .sort((a, b) => b.floors - a.floors || b.activeDays - a.activeDays)
      .map(item => ({
        ...item,
        ...resolveCharDisplay(item.avatar, item.name, lookup),
      }));

    yearCards.push({
      year: y,
      totalFloors: ms.annualTotalFloors,
      activeDays: ms.annualActiveDays,
      activeMonths: ms.activeMonthsCount,
      totalChars: ms.annualCompanionsCount,
      champion: ms.yearHero,
      coStars: ranked.slice(1, 5),
    });
  }

  return yearCards;
}

/**
 * 渲染画廊主界面
 */
function renderGalleryUI() {
  if (!dialogEl) return;
  const settings = getSettings();

  // 返回按钮
  const backBtn = dialogEl.querySelector('#cas-gal-back-btn');
  const backText = dialogEl.querySelector('#cas-gal-back-text');
  if (backBtn && backText) {
    if (typeof galState.externalBackHandler === 'function') {
      backText.textContent = galState.externalBackLabel || '返回';
      backBtn.style.display = 'inline-flex';
    } else {
      backBtn.style.display = 'none';
    }
  }

  // 分段按钮激活态
  dialogEl.querySelectorAll('.cas-gal-seg-btn').forEach(btn => {
    btn.classList.toggle('is-active', btn.dataset.galMode === galState.mode);
  });

  // 年份切换器与周排序按钮显隐
  const yearNav = dialogEl.querySelector('#cas-gal-year-nav');
  const yearLabel = dialogEl.querySelector('#cas-gal-year-label');
  const prevYearBtn = dialogEl.querySelector('#cas-gal-year-prev');
  const nextYearBtn = dialogEl.querySelector('#cas-gal-year-next');
  const orderBtn = dialogEl.querySelector('#cas-gal-order-btn');
  const dedupChk = dialogEl.querySelector('#cas-gal-dedup-chk');

  if (dedupChk) dedupChk.checked = isDedupEnabled(settings);

  if (yearNav) {
    yearNav.style.display = galState.mode === 'year' ? 'none' : 'inline-flex';
  }
  if (yearLabel) {
    yearLabel.textContent = `${galState.year} 年`;
  }
  if (prevYearBtn && nextYearBtn) {
    const minY = Math.min(...galState.availableYears);
    const maxY = Math.max(...galState.availableYears, new Date().getFullYear());
    prevYearBtn.disabled = galState.year <= minY;
    nextYearBtn.disabled = galState.year >= maxY;
  }
  if (orderBtn) {
    orderBtn.style.display = galState.mode === 'week' ? 'inline-flex' : 'none';
    orderBtn.textContent = galState.weekOrder === 'desc' ? '最新优先' : '时间正序';
  }

  const stage = dialogEl.querySelector('#cas-gal-stage');
  const exportBtn = dialogEl.querySelector('#cas-gal-export-btn');
  if (!stage) return;

  if (Object.keys(galState.daysData).length === 0) {
    if (exportBtn) exportBtn.disabled = true;
    const loadingHint = (galState.pendingChars > 0 || isScanActive('calendar'))
      ? `正在整理角色陪伴足迹（${galState.indexedChars}/${galState.totalChars} 位），稍候将自动呈现画廊...`
      : '当前还没有找到带日期的聊天互动记录，去和角色聊几句再来逛画廊吧。';
    stage.innerHTML = `<div class="cas-gal-empty-state">${escapeHtml(loadingHint)}</div>`;
    return;
  }

  if (galState.mode === 'month') {
    const ms = computeMonthlyShowcase(galState.year);
    if (exportBtn) exportBtn.disabled = ms.annualTotalFloors <= 0;

    const heroHtml = ms.yearHero ? `
      <article class="cas-gal-hero" data-gal-char="${escapeHtml(ms.yearHero.avatar)}" title="点击查看「${escapeHtml(ms.yearHero.name)}」的单人相伴足迹">
        <div class="cas-gal-hero-portrait">
          ${renderPortraitMediaHtml(ms.yearHero.avatarUrl, ms.yearHero.name)}
        </div>
        <div class="cas-gal-hero-body">
          <div class="cas-gal-kicker">${ms.year} 年度焦点主角 · 全年相伴 ${ms.annualActiveDays} 天 · 共 ${ms.annualTotalFloors.toLocaleString()} 条</div>
          <div class="cas-gal-hero-name-row">
            <h4 class="cas-gal-hero-name">${escapeHtml(ms.yearHero.name)}</h4>
            <span class="cas-gal-hero-jump">查看足迹 ›</span>
          </div>
          <p class="cas-gal-hero-copy">
            在 ${ms.year} 年有记录的 ${ms.activeMonthsCount} 个月里，Ta 有 ${ms.yearHero.crownedMonths} 个月都是陪你说话最多的人，共留下 ${ms.yearHero.floors.toLocaleString()} 条对话（相伴 ${ms.yearHero.activeDays} 天）。
          </p>
        </div>
      </article>
    ` : '';

    const cardsHtml = ms.months.map(m => {
      if (!m.champion) {
        return `
          <div class="cas-gal-mcard is-empty">
            <div class="cas-gal-empty-month">${escapeHtml(m.monthLabel)}</div>
            <div class="cas-gal-empty-center">
              <span class="cas-gal-empty-ornament">◇</span>
              <span class="cas-gal-empty-label">${escapeHtml(m.emptyState)}</span>
            </div>
            <div></div>
          </div>
        `;
      }

      const c = m.champion;
      let runnerLine = '';
      if (m.runnersUp.length > 0) {
        const firstRunner = m.runnersUp[0].name;
        runnerLine = m.extraCompanions > 1
          ? `同行：${firstRunner} 等 ${m.extraCompanions} 人`
          : `同行：${firstRunner}`;
      }

      return `
        <article
          class="cas-gal-mcard has-protagonist"
          data-gal-char="${escapeHtml(c.avatar)}"
          title="${m.year || ms.year}年${m.month}月榜首：${escapeHtml(c.name)}（${c.floors} 条 / ${c.activeDays} 天）· 点击查看相伴足迹"
        >
          ${renderPortraitMediaHtml(c.avatarUrl, c.name)}
          <div class="cas-gal-mcard-scrim-top"></div>
          <div class="cas-gal-mcard-scrim-bottom"></div>
          <div class="cas-gal-mcard-head">
            <span class="cas-gal-mcard-month">${escapeHtml(m.monthLabel)}</span>
            ${m.isPeakMonth ? `<span class="cas-gal-mcard-peak" title="全年最热烈月份">${CROWN_MINI_SVG}</span>` : ''}
          </div>
          <div class="cas-gal-mcard-foot">
            <div class="cas-gal-mcard-name">${escapeHtml(c.name)}</div>
            <div class="cas-gal-mcard-meta">${c.floors.toLocaleString()} 条 · 相伴 ${c.activeDays} 天</div>
            ${runnerLine ? `<div class="cas-gal-mcard-runners">${escapeHtml(runnerLine)}</div>` : ''}
          </div>
        </article>
      `;
    }).join('');

    stage.innerHTML = `
      ${heroHtml}
      <div class="cas-gal-month-grid">${cardsHtml}</div>
      <div class="cas-gal-epigraph-bar">
        <label class="cas-gal-epigraph-label" for="cas-gal-epigraph-input">画册寄语</label>
        <input
          type="text"
          id="cas-gal-epigraph-input"
          class="cas-gal-epigraph-input"
          maxlength="80"
          placeholder="选填：写一句年度心情，生成海报时附在画册底部（留空则不显示）"
          value="${escapeHtml(galState.epigraph)}"
        />
      </div>
    `;
    return;
  }

  if (galState.mode === 'week') {
    const ws = computeWeeklyShowcase(galState.year);
    if (exportBtn) exportBtn.disabled = ws.weeks.length === 0;

    if (ws.weeks.length === 0) {
      stage.innerHTML = `<div class="cas-gal-empty-state">${galState.year} 年暂无按周对话记录，可切换上方年份查看。</div>`;
      return;
    }

    const topWinnerDesc = ws.topWeeklyChar
      ? ` · 周榜首最多：<b>${escapeHtml(ws.topWeeklyChar.name)}</b>（${ws.topWeeklyChar.weeksWon} 周）`
      : '';

    const weekCardsHtml = ws.weeks.map(w => {
      const c = w.champion;
      const runnerDesc = w.runnerUp
        ? ` · 次席 ${w.runnerUp.name} (${w.runnerUp.floors})`
        : '';

      return `
        <article class="cas-gal-wcard" data-gal-char="${escapeHtml(c.avatar)}" title="点击查看「${escapeHtml(c.name)}」的单人相伴足迹">
          <div class="cas-gal-wcard-portrait">
            ${renderPortraitMediaHtml(c.avatarUrl, c.name)}
          </div>
          <div class="cas-gal-wcard-body">
            <div class="cas-gal-wcard-top">
              <span class="cas-gal-wcard-week">第 ${w.weekNum} 周 · ${escapeHtml(w.rangeLabel)}</span>
              <span>周共 ${w.totalFloors.toLocaleString()} 条</span>
            </div>
            <div class="cas-gal-wcard-name">${escapeHtml(c.name)}</div>
            <div class="cas-gal-wcard-meta">${c.floors.toLocaleString()} 条 · 相伴 ${c.activeDays} 天${escapeHtml(runnerDesc)}</div>
            <div class="cas-gal-wcard-bar">
              <div class="cas-gal-wcard-bar-fill" style="width:${w.sharePct}%;"></div>
            </div>
          </div>
        </article>
      `;
    }).join('');

    stage.innerHTML = `
      <div class="cas-gal-section-lead">
        ${galState.year} 年共走过 <b>${ws.totalActiveWeeks}</b> 个有故事的周${topWinnerDesc}
      </div>
      <div class="cas-gal-week-grid">${weekCardsHtml}</div>
    `;
    return;
  }

  // galState.mode === 'year'（历年主角纪念堂）
  const yearCards = computeYearlyShowcase();
  if (exportBtn) exportBtn.disabled = yearCards.length === 0;

  if (yearCards.length === 0) {
    stage.innerHTML = `<div class="cas-gal-empty-state">暂无历年陪伴数据</div>`;
    return;
  }

  const yHtml = yearCards.map(yc => {
    const c = yc.champion;
    const coStarsHtml = yc.coStars.length > 0 ? `
      <div class="cas-gal-ycard-costars">
        <span class="cas-gal-costar-label">年度同行：</span>
        ${yc.coStars.map(cs => `
          <button type="button" class="cas-gal-costar-item" data-gal-char="${escapeHtml(cs.avatar)}" title="查看「${escapeHtml(cs.name)}」的相伴足迹">
            <span class="cas-gal-costar-ava">${renderPortraitMediaHtml(cs.avatarUrl, cs.name)}</span>
            <span class="cas-gal-costar-text"><b>${escapeHtml(cs.name)}</b><span>${cs.floors.toLocaleString()} 条</span></span>
          </button>
        `).join('')}
      </div>
    ` : '';

    const crownNote = c.crownedMonths > 0 ? ` · 在 ${c.crownedMonths} 个月里位居榜首` : '';

    return `
      <section class="cas-gal-ycard">
        <div class="cas-gal-ycard-main" data-gal-char="${escapeHtml(c.avatar)}" title="点击查看「${escapeHtml(c.name)}」的单人相伴足迹">
          <div class="cas-gal-ycard-portrait">
            ${renderPortraitMediaHtml(c.avatarUrl, c.name)}
          </div>
          <div class="cas-gal-ycard-info">
            <div class="cas-gal-ycard-yearline">
              <span class="cas-gal-ycard-year">${yc.year}</span>
              <span class="cas-gal-ycard-totals">全年 ${yc.totalFloors.toLocaleString()} 条 · 活跃 ${yc.activeDays} 天 · 相遇 ${yc.totalChars} 位角色</span>
            </div>
            <h4 class="cas-gal-ycard-name">${escapeHtml(c.name)}</h4>
            <div class="cas-gal-ycard-stats">
              ${yc.year} 年度头号主角 · 共对话 ${c.floors.toLocaleString()} 条 · 相伴 ${c.activeDays} 天${crownNote}
            </div>
          </div>
        </div>
        ${coStarsHtml}
      </section>
    `;
  }).join('');

  stage.innerHTML = `
    <div class="cas-gal-year-list">${yHtml}</div>
    <div class="cas-gal-epigraph-bar">
      <label class="cas-gal-epigraph-label" for="cas-gal-epigraph-input">画册寄语</label>
      <input
        type="text"
        id="cas-gal-epigraph-input"
        class="cas-gal-epigraph-input"
        maxlength="80"
        placeholder="选填：写一句纪念寄语，生成海报时附在画册底部（留空则不显示）"
        value="${escapeHtml(galState.epigraph)}"
      />
    </div>
  `;
}

// ============================================================================
// 高清 2x 画册海报 Canvas 渲染（支持十二月度肖像画册 / 活跃周记 / 历年纪念堂）
// ============================================================================

function loadCanvasImageSafe(url) {
  return new Promise((resolve) => {
    if (!url) {
      resolve(null);
      return;
    }
    const img = new Image();
    img.crossOrigin = 'Anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function drawRoundedRectPath(ctx, x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rad, y);
  ctx.lineTo(x + w - rad, y);
  ctx.arcTo(x + w, y, x + w, y + rad, rad);
  ctx.lineTo(x + w, y + h - rad);
  ctx.arcTo(x + w, y + h, x + w - rad, y + h, rad);
  ctx.lineTo(x + rad, y + h);
  ctx.arcTo(x, y + h, x, y + h - rad, rad);
  ctx.lineTo(x, y + rad);
  ctx.arcTo(x, y, x + rad, y, rad);
  ctx.closePath();
}

function drawCoverImageOrMonogram(ctx, img, name, x, y, w, h, r, themeSnap, sf) {
  ctx.save();
  drawRoundedRectPath(ctx, x, y, w, h, r);
  ctx.clip();

  if (img && img.width > 0 && img.height > 0) {
    const targetRatio = w / h;
    const imgRatio = img.width / img.height;
    let dw = w;
    let dh = h;
    let dx = x;
    let dy = y;
    if (imgRatio > targetRatio) {
      dw = h * imgRatio;
      dx = x - (dw - w) / 2;
    } else {
      dh = w / imgRatio;
      dy = y - (dh - h) / 2;
    }
    ctx.drawImage(img, dx, dy, dw, dh);
  } else {
    ctx.fillStyle = themeSnap.isLight ? 'rgba(207, 148, 174, 0.22)' : 'rgba(207, 148, 174, 0.26)';
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = themeSnap.accentTextColor || themeSnap.accentColor || '#b06787';
    ctx.font = `700 ${Math.round(Math.min(w, h) * 0.34)}px "Plus Jakarta Sans", "PingFang SC", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(firstCharMonogram(name), x + w / 2, y + h / 2 + 1 * sf);
  }
  ctx.restore();
}

function truncateTextToWidth(ctx, text, maxW) {
  const str = String(text || '');
  if (ctx.measureText(str).width <= maxW) return str;
  const chars = Array.from(str);
  let out = '';
  for (const ch of chars) {
    if (ctx.measureText(out + ch + '…').width > maxW) break;
    out += ch;
  }
  return out + '…';
}

async function generateGalleryPosterImage() {
  if (document.fonts?.ready) await document.fonts.ready;
  syncHostThemeVars();
  const themeSnap = getHostThemeSnapshot();
  const settings = getSettings();
  const isDedup = isDedupEnabled(settings);

  const sampleEl = document.querySelector('#cas-gallery .cas-gal-title') || document.body;
  const fontStack = getComputedStyle(sampleEl).fontFamily || '"Plus Jakarta Sans", "LXGW Neo XiHei", "PingFang SC", sans-serif';

  const sf = 2;
  const modalBg = themeSnap.modalBg || '#f4eff2';
  const cardBg = themeSnap.cardBg || '#ffffff';
  const textColor = themeSnap.textColor || '#332e31';
  const accentColor = themeSnap.accentColor || '#cf94ae';
  const accentTextColor = themeSnap.accentTextColor || accentColor;
  const borderColor = themeSnap.isLight ? 'rgba(55, 45, 50, 0.11)' : 'rgba(255, 255, 255, 0.13)';
  const mutedColor = themeSnap.isLight ? 'rgba(55, 45, 50, 0.56)' : 'rgba(245, 240, 243, 0.58)';
  const noteText = String(galState.epigraph || '').trim();

  // 模式 A：十二月度肖像画册海报（默认 & 最常用）
  if (galState.mode === 'month') {
    const ms = computeMonthlyShowcase(galState.year);
    if (ms.annualTotalFloors <= 0) return null;

    const urlsToLoad = new Set();
    if (ms.yearHero?.avatarUrl) urlsToLoad.add(ms.yearHero.avatarUrl);
    for (const m of ms.months) {
      if (m.champion?.avatarUrl) urlsToLoad.add(m.champion.avatarUrl);
    }
    const imgCache = new Map();
    await Promise.all(Array.from(urlsToLoad).map(async (u) => {
      imgCache.set(u, await loadCanvasImageSafe(u));
    }));

    const baseW = 760;
    const pad = 28;
    const headerH = 74;
    const heroH = ms.yearHero ? 104 : 0;
    const heroGap = ms.yearHero ? 18 : 0;
    const cols = 4;
    const gap = 14;
    const cardW = (baseW - pad * 2 - gap * (cols - 1)) / cols;
    const cardH = Math.round(cardW * 1.32);
    const gridH = cardH * 3 + gap * 2;
    const noteH = noteText ? 68 : 0;
    const footerH = 36;
    const baseH = pad + headerH + heroH + heroGap + gridH + noteH + footerH + pad - 6;

    const canvas = document.createElement('canvas');
    canvas.width = baseW * sf;
    canvas.height = baseH * sf;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = modalBg;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    // 1. 顶部标题区
    let curY = pad * sf;
    ctx.fillStyle = textColor;
    ctx.font = `700 ${26 * sf}px ${fontStack}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillText(`${ms.year} · 时光画廊`, pad * sf, curY);

    ctx.fillStyle = mutedColor;
    ctx.font = `500 ${13 * sf}px ${fontStack}`;
    const subLeft = `全年相伴 ${ms.annualActiveDays} 天 · 共 ${ms.annualTotalFloors.toLocaleString()} 条对话 · ${ms.annualCompanionsCount} 位同行角色`;
    ctx.fillText(subLeft, pad * sf, curY + 36 * sf);

    if (isDedup) {
      ctx.textAlign = 'right';
      ctx.fillText('真实互动去重口径', (baseW - pad) * sf, curY + 36 * sf);
    }

    curY += headerH * sf;

    // 2. 年度总主角横幅
    if (ms.yearHero) {
      const hx = pad * sf;
      const hy = curY;
      const hw = (baseW - pad * 2) * sf;
      const hh = heroH * sf;

      drawRoundedRectPath(ctx, hx, hy, hw, hh, 14 * sf);
      ctx.fillStyle = cardBg;
      ctx.fill();
      ctx.strokeStyle = borderColor;
      ctx.lineWidth = sf;
      ctx.stroke();

      const pW = 64 * sf;
      const pH = 82 * sf;
      const pX = hx + 13 * sf;
      const pY = hy + (hh - pH) / 2;
      drawCoverImageOrMonogram(ctx, imgCache.get(ms.yearHero.avatarUrl), ms.yearHero.name, pX, pY, pW, pH, 9 * sf, themeSnap, sf);

      const tx = pX + pW + 16 * sf;
      const maxTw = hw - (pW + 44 * sf);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillStyle = accentTextColor;
      ctx.font = `600 ${12 * sf}px ${fontStack}`;
      ctx.fillText(`${ms.year} 年度焦点主角 · 霸榜 ${ms.yearHero.crownedMonths} 个月`, tx, hy + 16 * sf);

      ctx.fillStyle = textColor;
      ctx.font = `700 ${20 * sf}px ${fontStack}`;
      ctx.fillText(truncateTextToWidth(ctx, ms.yearHero.name, maxTw), tx, hy + 36 * sf);

      ctx.fillStyle = mutedColor;
      ctx.font = `500 ${12.5 * sf}px ${fontStack}`;
      ctx.fillText(`全年与 Ta 共留下 ${ms.yearHero.floors.toLocaleString()} 条对话 · 相伴 ${ms.yearHero.activeDays} 天`, tx, hy + 66 * sf);

      curY += (heroH + heroGap) * sf;
    }

    // 3. 十二月度 4×3 肖像画卡
    ms.months.forEach((m, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const cx = (pad + col * (cardW + gap)) * sf;
      const cy = curY + row * (cardH + gap) * sf;
      const cw = cardW * sf;
      const ch = cardH * sf;

      if (!m.champion) {
        drawRoundedRectPath(ctx, cx, cy, cw, ch, 13 * sf);
        ctx.fillStyle = cardBg;
        ctx.fill();
        ctx.strokeStyle = borderColor;
        ctx.lineWidth = sf;
        ctx.stroke();

        ctx.save();
        ctx.setLineDash([4 * sf, 4 * sf]);
        drawRoundedRectPath(ctx, cx + 8 * sf, cy + 8 * sf, cw - 16 * sf, ch - 16 * sf, 8 * sf);
        ctx.strokeStyle = borderColor;
        ctx.stroke();
        ctx.restore();

        ctx.fillStyle = mutedColor;
        ctx.font = `600 ${11.5 * sf}px ${fontStack}`;
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillText(m.monthLabel, cx + 14 * sf, cy + 14 * sf);

        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = `500 ${12 * sf}px ${fontStack}`;
        ctx.fillText(m.emptyState, cx + cw / 2, cy + ch / 2 + 4 * sf);
        return;
      }

      const c = m.champion;
      drawCoverImageOrMonogram(ctx, imgCache.get(c.avatarUrl), c.name, cx, cy, cw, ch, 13 * sf, themeSnap, sf);

      // 顶部与底部对比度遮罩
      ctx.save();
      drawRoundedRectPath(ctx, cx, cy, cw, ch, 13 * sf);
      ctx.clip();

      const topGrad = ctx.createLinearGradient(0, cy, 0, cy + ch * 0.34);
      topGrad.addColorStop(0, 'rgba(14, 12, 15, 0.62)');
      topGrad.addColorStop(1, 'rgba(14, 12, 15, 0)');
      ctx.fillStyle = topGrad;
      ctx.fillRect(cx, cy, cw, ch * 0.34);

      const botGrad = ctx.createLinearGradient(0, cy + ch * 0.42, 0, cy + ch);
      botGrad.addColorStop(0, 'rgba(14, 12, 15, 0)');
      botGrad.addColorStop(0.55, 'rgba(14, 12, 15, 0.66)');
      botGrad.addColorStop(1, 'rgba(14, 12, 15, 0.92)');
      ctx.fillStyle = botGrad;
      ctx.fillRect(cx, cy + ch * 0.42, cw, ch * 0.58);
      ctx.restore();

      drawRoundedRectPath(ctx, cx, cy, cw, ch, 13 * sf);
      ctx.strokeStyle = borderColor;
      ctx.lineWidth = sf;
      ctx.stroke();

      ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
      ctx.font = `700 ${11.5 * sf}px ${fontStack}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      ctx.fillText(m.monthLabel, cx + 11 * sf, cy + 10 * sf);

      if (m.isPeakMonth) {
        ctx.fillStyle = '#ffd978';
        ctx.textAlign = 'right';
        ctx.font = `700 ${10.5 * sf}px ${fontStack}`;
        ctx.fillText('★ 峰值月', cx + cw - 11 * sf, cy + 10 * sf);
      }

      const innerW = cw - 22 * sf;
      const hasRunner = m.runnersUp.length > 0;
      const nameY = hasRunner ? (cy + ch - 49 * sf) : (cy + ch - 36 * sf);

      ctx.textAlign = 'left';
      ctx.fillStyle = '#ffffff';
      ctx.font = `700 ${15 * sf}px ${fontStack}`;
      ctx.fillText(truncateTextToWidth(ctx, c.name, innerW), cx + 11 * sf, nameY);

      ctx.fillStyle = 'rgba(255, 255, 255, 0.86)';
      ctx.font = `500 ${11 * sf}px ${fontStack}`;
      ctx.fillText(`${c.floors.toLocaleString()} 条 · 相伴 ${c.activeDays} 天`, cx + 11 * sf, nameY + 19 * sf);

      if (hasRunner) {
        const rText = m.extraCompanions > 1
          ? `同行：${m.runnersUp[0].name} 等 ${m.extraCompanions} 人`
          : `同行：${m.runnersUp[0].name}`;
        ctx.fillStyle = 'rgba(255, 255, 255, 0.65)';
        ctx.font = `400 ${10 * sf}px ${fontStack}`;
        ctx.fillText(truncateTextToWidth(ctx, rText, innerW), cx + 11 * sf, nameY + 34 * sf);
      }
    });

    curY += gridH * sf;

    // 4. 选填寄语（留空绝不画空框）
    if (noteText) {
      const ny = curY + 16 * sf;
      const nh = 46 * sf;
      const nw = (baseW - pad * 2) * sf;
      drawRoundedRectPath(ctx, pad * sf, ny, nw, nh, 11 * sf);
      ctx.fillStyle = cardBg;
      ctx.fill();
      ctx.strokeStyle = borderColor;
      ctx.lineWidth = sf;
      ctx.stroke();

      ctx.fillStyle = textColor;
      ctx.font = `500 ${13 * sf}px ${fontStack}`;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(truncateTextToWidth(ctx, `“ ${noteText} ”`, nw - 28 * sf), (pad + 14) * sf, ny + nh / 2);
      curY = ny + nh;
    }

    // 5. 底部留款
    ctx.fillStyle = mutedColor;
    ctx.font = `500 ${11.5 * sf}px ${fontStack}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillText('陪伴助手 · 时光画廊纪念册', (baseW / 2) * sf, curY + 14 * sf);

    return {
      dataUrl: canvas.toDataURL('image/png'),
      filename: `时光画廊_${ms.year}_十二月主角.png`,
    };
  }

  // 模式 B & C：历年主角纪念堂 / 每周主角近期展列海报
  const isYearly = galState.mode === 'year';
  const rows = isYearly
    ? computeYearlyShowcase().map(yc => ({
      badge: `${yc.year} 年度主角`,
      subRight: `全年 ${yc.totalFloors.toLocaleString()} 条 · ${yc.activeDays} 天`,
      champion: yc.champion,
      detail: `与 Ta 对话 ${yc.champion.floors.toLocaleString()} 条 · 相伴 ${yc.champion.activeDays} 天${yc.coStars.length ? ` · 同行：${yc.coStars.slice(0, 2).map(s => s.name).join('、')}` : ''}`,
    }))
    : computeWeeklyShowcase(galState.year).weeks.slice(0, 12).map(w => ({
      badge: `第 ${w.weekNum} 周 · ${w.rangeLabel}`,
      subRight: `周共 ${w.totalFloors.toLocaleString()} 条`,
      champion: w.champion,
      detail: `${w.champion.floors.toLocaleString()} 条 · 相伴 ${w.champion.activeDays} 天${w.runnerUp ? ` · 次席 ${w.runnerUp.name}` : ''}`,
    }));

  if (rows.length === 0) return null;

  const imgCache = new Map();
  await Promise.all(rows.map(async (r) => {
    const u = r.champion?.avatarUrl;
    if (u && !imgCache.has(u)) imgCache.set(u, await loadCanvasImageSafe(u));
  }));

  const baseW = 620;
  const pad = 26;
  const headerH = 70;
  const rowH = 92;
  const rowGap = 12;
  const listH = rows.length * rowH + (rows.length - 1) * rowGap;
  const noteH = (isYearly && noteText) ? 62 : 0;
  const footerH = 34;
  const baseH = pad + headerH + listH + noteH + footerH + pad - 6;

  const canvas = document.createElement('canvas');
  canvas.width = baseW * sf;
  canvas.height = baseH * sf;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = modalBg;
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  let curY = pad * sf;
  ctx.fillStyle = textColor;
  ctx.font = `700 ${24 * sf}px ${fontStack}`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'top';
  ctx.fillText(isYearly ? '时光画廊 · 历年主角纪念堂' : `${galState.year} · 每周主角留影（近 ${rows.length} 周）`, pad * sf, curY);

  ctx.fillStyle = mutedColor;
  ctx.font = `500 ${12.5 * sf}px ${fontStack}`;
  ctx.fillText(isDedup ? '真实互动去重口径' : '全量互动记录口径', pad * sf, curY + 34 * sf);
  curY += headerH * sf;

  rows.forEach((r) => {
    const rx = pad * sf;
    const ry = curY;
    const rw = (baseW - pad * 2) * sf;
    const rh = rowH * sf;

    drawRoundedRectPath(ctx, rx, ry, rw, rh, 13 * sf);
    ctx.fillStyle = cardBg;
    ctx.fill();
    ctx.strokeStyle = borderColor;
    ctx.lineWidth = sf;
    ctx.stroke();

    const pW = 54 * sf;
    const pH = 70 * sf;
    const pX = rx + 12 * sf;
    const pY = ry + (rh - pH) / 2;
    drawCoverImageOrMonogram(ctx, imgCache.get(r.champion.avatarUrl), r.champion.name, pX, pY, pW, pH, 8 * sf, themeSnap, sf);

    const tx = pX + pW + 14 * sf;
    const maxW = rw - (pW + 40 * sf);

    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillStyle = accentTextColor;
    ctx.font = `600 ${12 * sf}px ${fontStack}`;
    ctx.fillText(r.badge, tx, ry + 13 * sf);

    ctx.textAlign = 'right';
    ctx.fillStyle = mutedColor;
    ctx.font = `500 ${11.5 * sf}px ${fontStack}`;
    ctx.fillText(r.subRight, rx + rw - 14 * sf, ry + 13 * sf);

    ctx.textAlign = 'left';
    ctx.fillStyle = textColor;
    ctx.font = `700 ${18 * sf}px ${fontStack}`;
    ctx.fillText(truncateTextToWidth(ctx, r.champion.name, maxW), tx, ry + 34 * sf);

    ctx.fillStyle = mutedColor;
    ctx.font = `500 ${12 * sf}px ${fontStack}`;
    ctx.fillText(truncateTextToWidth(ctx, r.detail, maxW), tx, ry + 60 * sf);

    curY += (rowH + rowGap) * sf;
  });

  curY -= rowGap * sf;

  if (isYearly && noteText) {
    const ny = curY + 14 * sf;
    const nh = 44 * sf;
    const nw = (baseW - pad * 2) * sf;
    drawRoundedRectPath(ctx, pad * sf, ny, nw, nh, 10 * sf);
    ctx.fillStyle = cardBg;
    ctx.fill();
    ctx.strokeStyle = borderColor;
    ctx.stroke();

    ctx.fillStyle = textColor;
    ctx.font = `500 ${12.5 * sf}px ${fontStack}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(truncateTextToWidth(ctx, `“ ${noteText} ”`, nw - 24 * sf), (pad + 12) * sf, ny + nh / 2);
    curY = ny + nh;
  }

  ctx.fillStyle = mutedColor;
  ctx.font = `500 ${11.5 * sf}px ${fontStack}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  ctx.fillText('陪伴助手 · 时光画廊纪念册', (baseW / 2) * sf, curY + 13 * sf);

  return {
    dataUrl: canvas.toDataURL('image/png'),
    filename: isYearly ? '时光画廊_历年主角纪念堂.png' : `时光画廊_${galState.year}_每周主角.png`,
  };
}

// ============================================================================
// 弹窗 DOM 构建与事件绑定
// ============================================================================

function attachGalleryViewportSync(dlg) {
  if (viewportCleanup) viewportCleanup();
  const syncVars = () => {
    if (!dlg || !dlg.open) return;
    const vv = window.visualViewport;
    dlg.style.setProperty('--cas-gal-vw', `${vv ? vv.width : window.innerWidth}px`);
    dlg.style.setProperty('--cas-gal-vh', `${vv ? vv.height : window.innerHeight}px`);
  };
  syncVars();
  const vv = window.visualViewport;
  if (vv) {
    vv.addEventListener('resize', syncVars);
    vv.addEventListener('scroll', syncVars);
  }
  window.addEventListener('resize', syncVars);
  viewportCleanup = () => {
    if (vv) {
      vv.removeEventListener('resize', syncVars);
      vv.removeEventListener('scroll', syncVars);
    }
    window.removeEventListener('resize', syncVars);
    viewportCleanup = null;
  };
}

function ensureGalleryDialog() {
  if (dialogEl && document.documentElement.contains(dialogEl)) return dialogEl;
  const old = document.getElementById('cas-gallery');
  if (old) old.remove();

  const dlg = document.createElement('dialog');
  dlg.id = 'cas-gallery';
  dlg.innerHTML = `
    <div class="cas-gal-shell">
      <header class="cas-gal-header">
        <div class="cas-gal-brand">
          <button type="button" id="cas-gal-back-btn" class="cas-gal-back-btn" style="display: none;">
            <i class="fa-solid fa-arrow-left"></i>
            <span id="cas-gal-back-text">返回</span>
          </button>
          <h3 class="cas-gal-title">时光画廊</h3>
        </div>
        <div class="cas-gal-header-actions">
          <button type="button" id="cas-gal-export-btn" class="cas-gal-export-btn" title="将当前画廊导出为高清分享海报">
            <i class="fa-solid fa-arrow-up-from-bracket"></i>
            <span>生成海报</span>
          </button>
          <button type="button" id="cas-gal-close-btn" class="cas-gal-close-btn" aria-label="关闭" title="关闭">
            <i class="fa-solid fa-xmark"></i>
          </button>
        </div>
      </header>

      <div class="cas-gal-toolbar">
        <div class="cas-gal-seg" role="tablist" aria-label="时光画廊周期切换">
          <button type="button" class="cas-gal-seg-btn is-active" data-gal-mode="month">每月主角</button>
          <button type="button" class="cas-gal-seg-btn" data-gal-mode="week">每周主角</button>
          <button type="button" class="cas-gal-seg-btn" data-gal-mode="year">历年主角</button>
        </div>

        <div class="cas-gal-controls-right">
          <div id="cas-gal-year-nav" class="cas-gal-year-nav">
            <button type="button" id="cas-gal-year-prev" class="cas-gal-year-step" aria-label="上一年">‹</button>
            <span id="cas-gal-year-label" class="cas-gal-year-label">2026 年</span>
            <button type="button" id="cas-gal-year-next" class="cas-gal-year-step" aria-label="下一年">›</button>
          </div>
          <button type="button" id="cas-gal-order-btn" class="cas-gal-order-btn" style="display: none;">最新优先</button>
          <label class="cas-gal-dedup-label" title="全局同步：仅统计真实互动（剔除开分支复制与同楼重Roll）">
            <input type="checkbox" id="cas-gal-dedup-chk" />
            <span>去重</span>
          </label>
        </div>
      </div>

      <div id="cas-gal-sync-bar" class="cas-gal-sync-bar" style="display: none;">
        <span id="cas-gal-sync-text">正在后台整理新增角色足迹...</span>
      </div>

      <div id="cas-gal-stage" class="cas-gal-stage"></div>
    </div>
  `;

  document.documentElement.appendChild(dlg);
  dialogEl = dlg;

  const shell = dlg.querySelector('.cas-gal-shell');
  const closeGallery = () => {
    attachScanListeners('calendar', {});
    if (viewportCleanup) viewportCleanup();
    if (dlg.open) dlg.close();
  };

  dlg.querySelector('#cas-gal-close-btn').addEventListener('click', closeGallery);
  dlg.addEventListener('close', () => {
    attachScanListeners('calendar', {});
    if (viewportCleanup) viewportCleanup();
  });

  // 防误触遮罩关闭
  let downOutside = false;
  dlg.addEventListener('pointerdown', (e) => {
    if (!shell) return;
    const r = shell.getBoundingClientRect();
    const inside = shell.contains(e.target) || (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom);
    downOutside = !inside && e.clientX > 0 && e.clientY > 0;
  });
  dlg.addEventListener('pointerup', (e) => {
    if (!downOutside || !shell) return;
    downOutside = false;
    const r = shell.getBoundingClientRect();
    const outside = !shell.contains(e.target) && e.clientX > 0 && e.clientY > 0 &&
      (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom);
    if (outside) closeGallery();
  });

  // 返回来源视图
  dlg.querySelector('#cas-gal-back-btn').addEventListener('click', () => {
    if (typeof galState.externalBackHandler === 'function') {
      const cb = galState.externalBackHandler;
      galState.externalBackHandler = null;
      galState.externalBackLabel = '';
      closeGallery();
      cb();
    }
  });

  // 维度切换（每月主角 / 每周主角 / 历年主角）
  dlg.querySelectorAll('.cas-gal-seg-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const targetMode = btn.dataset.galMode;
      if (!targetMode || targetMode === galState.mode) return;
      galState.mode = targetMode;
      renderGalleryUI();
      const st = dlg.querySelector('#cas-gal-stage');
      if (st) st.scrollTop = 0;
    });
  });

  // 年份翻页
  dlg.querySelector('#cas-gal-year-prev').addEventListener('click', () => {
    const idx = galState.availableYears.indexOf(galState.year);
    if (idx > 0) {
      galState.year = galState.availableYears[idx - 1];
    } else {
      galState.year -= 1;
    }
    renderGalleryUI();
  });

  dlg.querySelector('#cas-gal-year-next').addEventListener('click', () => {
    const idx = galState.availableYears.indexOf(galState.year);
    if (idx >= 0 && idx < galState.availableYears.length - 1) {
      galState.year = galState.availableYears[idx + 1];
    } else {
      galState.year += 1;
    }
    renderGalleryUI();
  });

  // 周视图排序切换
  dlg.querySelector('#cas-gal-order-btn').addEventListener('click', () => {
    galState.weekOrder = galState.weekOrder === 'desc' ? 'asc' : 'desc';
    renderGalleryUI();
  });

  // 全局去重实时联动
  dlg.querySelector('#cas-gal-dedup-chk').addEventListener('change', (e) => {
    updateSettings({ dedupEnabled: Boolean(e.target.checked) });
    if (typeof externalOnSettingsSync === 'function') {
      externalOnSettingsSync();
    }
    reloadGalleryDataFromCache(false);
    renderGalleryUI();
  });

  // 寄语实时本地保存
  dlg.addEventListener('input', (e) => {
    if (e.target && e.target.id === 'cas-gal-epigraph-input') {
      saveEpigraph(e.target.value);
    }
  });

  // 点击任意角色画卡 -> 直达该角色单人「相伴足迹」并保留返回原位置
  dlg.querySelector('#cas-gal-stage').addEventListener('click', (e) => {
    const card = e.target.closest('[data-gal-char]');
    if (!card) return;
    const avatar = card.getAttribute('data-gal-char');
    if (!avatar || typeof externalOnOpenFootprint !== 'function') return;

    const savedMode = galState.mode;
    const savedYear = galState.year;
    const savedScroll = dlg.querySelector('#cas-gal-stage')?.scrollTop || 0;
    const savedBackFn = galState.externalBackHandler;
    const savedBackLabel = galState.externalBackLabel;

    closeGallery();
    externalOnOpenFootprint(avatar, () => {
      openCompanionGallery({
        initialMode: savedMode,
        initialYear: savedYear,
        restoreScroll: savedScroll,
        onBack: savedBackFn,
        backLabel: savedBackLabel,
      });
    }, '返回画廊');
  });

  // 生成高清画册海报
  dlg.querySelector('#cas-gal-export-btn').addEventListener('click', async () => {
    if (galState.exporting) return;
    const exportBtn = dlg.querySelector('#cas-gal-export-btn');
    galState.exporting = true;
    if (exportBtn) exportBtn.disabled = true;
    try {
      const res = await generateGalleryPosterImage();
      if (!res) {
        notifyToast('info', '当前视图暂无可导出的数据');
        return;
      }
      if (typeof externalShowPreview === 'function') {
        closeGallery();
        externalShowPreview(res.dataUrl, res.filename, true);
      }
    } catch (err) {
      console.error('[CompanionAssistant] Gallery poster export failed:', err);
      notifyToast('warning', '生成画廊海报失败，请稍后重试');
    } finally {
      galState.exporting = false;
      if (exportBtn) exportBtn.disabled = false;
    }
  });

  return dlg;
}

/**
 * 打开「时光画廊」展陈弹窗
 */
export async function openCompanionGallery(options = {}) {
  if (typeof options.onSettingsSync === 'function') externalOnSettingsSync = options.onSettingsSync;
  if (typeof options.onOpenFootprint === 'function') externalOnOpenFootprint = options.onOpenFootprint;
  if (typeof options.showPreview === 'function') externalShowPreview = options.showPreview;

  galState.epigraph = loadSavedEpigraph();
  galState.externalBackHandler = typeof options.onBack === 'function' ? options.onBack : null;
  galState.externalBackLabel = options.backLabel || '';

  if (options.initialMode) {
    galState.mode = options.initialMode;
  }

  syncHostThemeVars();
  const dlg = ensureGalleryDialog();

  await ensureLocalCacheMirrorHydrated();
  const shouldAutoPickYear = !options.initialYear;
  reloadGalleryDataFromCache(shouldAutoPickYear);
  if (options.initialYear) {
    galState.year = options.initialYear;
  }

  renderGalleryUI();
  if (!dlg.open) {
    dlg.showModal();
  }
  attachGalleryViewportSync(dlg);

  if (typeof options.restoreScroll === 'number') {
    requestAnimationFrame(() => {
      const st = dlg.querySelector('#cas-gal-stage');
      if (st) st.scrollTop = options.restoreScroll;
    });
  }

  // 若尚有未索引角色，静默增量补齐并流式刷新画廊
  if (galState.totalChars > 0) {
    const syncBar = dlg.querySelector('#cas-gal-sync-bar');
    const syncText = dlg.querySelector('#cas-gal-sync-text');
    const needVisibleSync = galState.pendingChars > 0 || isScanActive('calendar');

    if (needVisibleSync && syncBar && syncText) {
      syncText.textContent = `正在整理未索引角色足迹 (${galState.indexedChars}/${galState.totalChars})...`;
      syncBar.style.display = 'flex';
    } else if (syncBar) {
      syncBar.style.display = 'none';
    }

    try {
      await scanAllForCalendar({
        filterAvatar: '',
        forceRescan: false,
        onlyDirtyOrCur: !needVisibleSync,
        onProgress: (_pct, text, hasHeavyWork = false) => {
          if (!dlg.open || !syncBar || !syncText) return;
          if (needVisibleSync || hasHeavyWork) {
            syncText.textContent = text;
            syncBar.style.display = 'flex';
          }
        },
        onBatchUpdated: () => {
          if (!dlg.open) return;
          reloadGalleryDataFromCache(false);
          renderGalleryUI();
        },
      });
      if (dlg.open) {
        reloadGalleryDataFromCache(false);
        renderGalleryUI();
      }
    } catch { /* ignore background sync interruption */ } finally {
      if (syncBar) syncBar.style.display = 'none';
    }
  }
}

/**
 * 在酒馆聊天输入框左侧魔法棒菜单 (#extensionsMenu) 同步挂载「时光画廊」快捷入口
 */
export function syncQuickGalleryLauncher(callbacks = {}) {
  if (typeof callbacks.onSettingsSync === 'function') externalOnSettingsSync = callbacks.onSettingsSync;
  if (typeof callbacks.onOpenFootprint === 'function') externalOnOpenFootprint = callbacks.onOpenFootprint;
  if (typeof callbacks.showPreview === 'function') externalShowPreview = callbacks.showPreview;

  const show = Boolean(getSettings().showQuickCalendarBtn);
  const existing = document.getElementById('cas-gal-launch');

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
  item.id = 'cas-gal-launch';
  item.className = 'list-group-item flex-container flexGap5 interactable';
  item.tabIndex = 0;
  item.innerHTML = `
    <div class="fa-regular fa-images extensionsMenuExtensionButton"></div>
    <span>时光画廊</span>
  `;
  item.addEventListener('click', () => {
    openCompanionGallery();
  });
  menu.appendChild(item);
}
