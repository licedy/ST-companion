// 「每日问候 · 轻量浮卡」模块
// 职责：
// 1. 每天第一次打开酒馆时，在顶部轻柔滑出一张非模态、温馨简约的问候浮卡，由一位角色探头向你打招呼
// 2. 结合当前本地时段与真实陪伴数据（初遇纪念日 / 老友 / 久别重逢 / 尚未初见）生成自然轻快的问候语
// 3. 支持一键「去打个招呼」（切换角色并衔接进场寄语）、「换一位」或展开完整「今日相逢」弹窗

import {
  switchToCharacter,
  notifyToast,
  syncHostThemeVars,
  getCurrentCharacterInfo,
} from './tauri-bridge.js';
import {
  toDayKey,
  escapeHtml,
} from './date-utils.js';
import { getSettings } from './storage.js';
import { getAllCharactersSerendipityPool } from './scanner.js';
import {
  openSerendipityModal,
  showArrivalWhisperBanner,
} from './serendipity.js';

const SEEN_DAY_STORAGE_KEY = 'cas_daily_greeting_seen_day';
const AUTO_DISMISS_MS = 16000;

let cardEl = null;
let autoDismissTimer = null;
let isSwitching = false;
let isHovering = false;
let recentAvatars = [];
let currentPicked = null;
let currentGreetingCopy = null;
let externalOpenFootprintCb = null;

function pickRandom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * 读取当前设备上次弹出每日问候的日期键（YYYY-MM-DD）
 */
function getLastSeenDay() {
  try {
    return window.localStorage?.getItem(SEEN_DAY_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function markTodaySeen(dayKey) {
  try {
    window.localStorage?.setItem(SEEN_DAY_STORAGE_KEY, dayKey);
  } catch { /* ignore storage quota/privacy errors */ }
}

/**
 * 获取当前本地时段的温馨问候语与小图标
 */
function getTimeOfDayMeta(now = new Date()) {
  const h = now.getHours();
  if (h < 5) {
    return { icon: '🌙', salutation: '夜深了', tag: '深夜轻候', sub: '还没睡吗' };
  }
  if (h < 9) {
    return { icon: '🌅', salutation: '早安', tag: '晨间问候', sub: '新的一天开始啦' };
  }
  if (h < 12) {
    return { icon: '☀️', salutation: '上午好', tag: '今日问候', sub: '愿你今天顺心' };
  }
  if (h < 14) {
    return { icon: '🌤️', salutation: '午安', tag: '午间问候', sub: '记得歇一歇呀' };
  }
  if (h < 18) {
    return { icon: '☕', salutation: '下午好', tag: '午后问候', sub: '偷闲来坐坐吗' };
  }
  if (h < 20) {
    return { icon: '🌇', salutation: '傍晚好', tag: '日暮问候', sub: '辛苦一天啦' };
  }
  return { icon: '✨', salutation: '晚上好', tag: '晚间问候', sub: '欢迎回到酒馆' };
}

/**
 * 判断今天是否恰逢该角色的「初遇周年 / 那年今日」
 */
function getAnniversaryYears(item, now = new Date()) {
  if (!item?.firstMeetMs) return 0;
  const d = new Date(item.firstMeetMs);
  if (!Number.isFinite(d.getTime())) return 0;
  if (d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) {
    const years = now.getFullYear() - d.getFullYear();
    if (years >= 1) return years;
  }
  return 0;
}

/**
 * 从全角色池中挑选一位适合今天来打招呼的角色
 * 优先级：初遇周年彩蛋 > 有过聊天记录的角色（偏温和自然） > 全部角色兜底
 */
function pickDailyGreeter(now = new Date()) {
  const fullPool = getAllCharactersSerendipityPool();
  if (fullPool.length === 0) return null;

  const curAvatar = getCurrentCharacterInfo()?.avatar || '';
  const excludeSet = new Set(recentAvatars);

  const chooseFrom = (list) => {
    if (!list.length) return null;
    let pool = list.filter(c => !excludeSet.has(c.avatar) && c.avatar !== curAvatar);
    if (!pool.length) pool = list.filter(c => !excludeSet.has(c.avatar));
    if (!pool.length) pool = list.filter(c => c.avatar !== currentPicked?.avatar);
    if (!pool.length) pool = list;
    return pickRandom(pool);
  };

  // 1. 首次展示时（非手动换人）若今天恰逢某位角色的初遇周年，优先请 Ta 来打招呼
  if (recentAvatars.length === 0) {
    const anniversaryChars = fullPool.filter(c => !c.neverChatted && getAnniversaryYears(c, now) >= 1);
    if (anniversaryChars.length > 0) {
      return chooseFrom(anniversaryChars);
    }
  }

  // 2. 优先在聊过天的角色中随缘挑选（老友 / 久别故人各有机率，更像熟人探头打招呼）
  const chatted = fullPool.filter(c => !c.neverChatted && c.messages > 0);
  if (chatted.length > 0) {
    // 约 18% 概率偶尔也请一位尚未初见的新朋友来打招呼，保留小惊喜
    const unmet = fullPool.filter(c => c.neverChatted);
    if (unmet.length > 0 && Math.random() < 0.18) {
      return chooseFrom(unmet);
    }
    return chooseFrom(chatted);
  }

  // 3. 若整个酒馆暂时还没有聊过天的角色，则从全部角色中随缘请一位来问好
  return chooseFrom(fullPool);
}

/**
 * 生成温馨简约、带一点轻巧可爱感的打招呼文案与进场寄语
 */
function composeDailyGreetingCopy(item, now = new Date()) {
  const tod = getTimeOfDayMeta(now);
  const name = item.name;
  const msgs = item.messages || 0;
  const gap = item.daysSinceLastChat;
  const compDays = item.companionshipDays || 0;
  const annivYears = getAnniversaryYears(item, now);

  // 1. 初遇周年特别问候
  if (annivYears >= 1) {
    return {
      tod,
      badge: `初遇 ${annivYears} 周年`,
      line: `${tod.salutation}！今天刚好是我们相识满 ${annivYears} 年的日子，来打个招呼，顺便续写新的一页吗？`,
      arrivalLine: `🎂 初遇 ${annivYears} 周年快乐！「${name}」一直在故事里等你。`,
    };
  }

  // 2. 尚未聊过的新角色
  if (item.neverChatted || msgs <= 0) {
    const lines = [
      `${tod.salutation}，我是刚路过门口的 ${name}～ 我们还没聊过呢，今天要不要认识一下？`,
      `${tod.salutation}呀，故事的第一页还空着，有空的话来敲敲我的门吧。`,
      `${tod.salutation}！今天刚好轮到我探头打招呼，要不要来听听我的开场白？`,
    ];
    return {
      tod,
      badge: '新朋友来敲门',
      line: pickRandom(lines),
      arrivalLine: `🌱 ${tod.salutation}，这是你与「${name}」的第一次相逢，愿今天聊得开心。`,
    };
  }

  // 3. 久未重逢（>= 7 天）
  if (gap !== null && gap >= 7) {
    const lines = [
      `${tod.salutation}！已经 ${gap} 天没见啦，刚好路过顺便探个头，有空回来坐坐呀。`,
      `${tod.salutation}～ 一晃 ${gap} 天过去了，之前的 ${msgs.toLocaleString()} 句回忆我都好好收着呢。`,
      `${tod.salutation}，好久不见！这 ${gap} 天过得怎么样？想找人说说的话我都在。`,
    ];
    return {
      tod,
      badge: `${gap} 天未见`,
      line: pickRandom(lines),
      arrivalLine: `🕰️ ${tod.salutation}，时隔 ${gap} 天再见「${name}」，好久不见。`,
    };
  }

  // 4. 熟稔老友（>= 100 句）
  if (msgs >= 100) {
    const daysHint = compDays > 1 ? `陪你走过第 ${compDays} 天啦` : `已经聊了 ${msgs.toLocaleString()} 句啦`;
    const lines = [
      `${tod.salutation}～ ${daysHint}，今天${tod.sub}，有空记得来聊两句呀。`,
      `${tod.salutation}！欢迎回到酒馆，今天也留了位置给你，想聊什么都可以。`,
      `${tod.salutation}呀，翻了翻我们攒下的 ${msgs.toLocaleString()} 句回忆，今天也要顺顺利利的。`,
    ];
    return {
      tod,
      badge: compDays > 1 ? `相伴 ${compDays} 天` : `${msgs.toLocaleString()} 句回忆`,
      line: pickRandom(lines),
      arrivalLine: `${tod.icon} ${tod.salutation}，又回到老朋友「${name}」身边啦。`,
    };
  }

  // 5. 轻度互动过的角色
  const lines = [
    `${tod.salutation}！我们之前聊了 ${msgs} 句，今天${tod.sub}，要不要接着往下写？`,
    `${tod.salutation}呀，路过跟你打声招呼～ 今天想继续上次的故事吗？`,
    `${tod.salutation}，欢迎回来！酒馆里暖烘烘的，随时可以来找我聊会儿天。`,
  ];
  return {
    tod,
    badge: `已聊 ${msgs} 句`,
    line: pickRandom(lines),
    arrivalLine: `${tod.icon} ${tod.salutation}，欢迎回到「${name}」的故事里。`,
  };
}

function clearAutoDismissTimer() {
  if (autoDismissTimer) {
    clearTimeout(autoDismissTimer);
    autoDismissTimer = null;
  }
}

function scheduleAutoDismiss() {
  clearAutoDismissTimer();
  if (isHovering) return;
  autoDismissTimer = setTimeout(() => {
    dismissDailyGreeting();
  }, AUTO_DISMISS_MS);
}

/**
 * 轻柔收起每日问候浮卡
 */
export function dismissDailyGreeting() {
  clearAutoDismissTimer();
  const el = cardEl || document.getElementById('cas-daily-greeting');
  if (!el) return;
  el.classList.remove('is-visible');
  setTimeout(() => {
    if (el.parentNode) el.remove();
    if (cardEl === el) cardEl = null;
  }, 260);
}

function renderGreetingCardContent(el, item, copy) {
  el.innerHTML = `
    <div class="cas-dg-top">
      <div class="cas-dg-avatar-box">
        <img class="cas-dg-avatar" src="${escapeHtml(item.avatarUrl)}" onerror="this.src='../img/char-default.png'" alt="" />
        <span class="cas-dg-avatar-dot" aria-hidden="true">${copy.tod.icon}</span>
      </div>
      <div class="cas-dg-main">
        <div class="cas-dg-meta">
          <span class="cas-dg-kicker">${escapeHtml(copy.tod.tag)}</span>
          <span class="cas-dg-pill">${escapeHtml(copy.badge)}</span>
        </div>
        <div class="cas-dg-name">${escapeHtml(item.name)}</div>
        <div class="cas-dg-bubble">${escapeHtml(copy.line)}</div>
      </div>
      <button type="button" class="cas-dg-close" data-dg-action="close" aria-label="关闭每日问候" title="收起">
        <i class="fa-solid fa-xmark"></i>
      </button>
    </div>
    <div class="cas-dg-actions">
      <button type="button" class="cas-dg-btn cas-dg-btn-primary" data-dg-action="chat">
        <i class="fa-regular fa-comment-dots"></i> 去打个招呼
      </button>
      <button type="button" class="cas-dg-btn cas-dg-btn-soft" data-dg-action="reroll" title="换一位角色来打招呼">
        <i class="fa-solid fa-shuffle"></i> 换一位
      </button>
      <button type="button" class="cas-dg-btn cas-dg-btn-soft" data-dg-action="more" title="打开今日相逢按偏好筛选">
        <i class="fa-solid fa-wand-magic-sparkles"></i> 今日相逢
      </button>
    </div>
  `;
}

function showGreetingFloatingCard(item, copy) {
  const prev = document.getElementById('cas-daily-greeting');
  if (prev) prev.remove();
  clearAutoDismissTimer();

  syncHostThemeVars();
  const el = document.createElement('aside');
  el.id = 'cas-daily-greeting';
  el.className = 'cas-daily-greeting';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');

  renderGreetingCardContent(el, item, copy);
  document.body.appendChild(el);
  cardEl = el;
  isHovering = false;

  el.addEventListener('mouseenter', () => {
    isHovering = true;
    clearAutoDismissTimer();
  });
  el.addEventListener('mouseleave', () => {
    isHovering = false;
    scheduleAutoDismiss();
  });
  el.addEventListener('touchstart', () => {
    isHovering = true;
    clearAutoDismissTimer();
  }, { passive: true });

  el.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-dg-action]');
    if (!btn) return;
    const action = btn.dataset.dgAction;

    if (action === 'close') {
      dismissDailyGreeting();
      return;
    }

    if (action === 'reroll') {
      const nextItem = pickDailyGreeter(new Date());
      if (!nextItem) return;
      currentPicked = nextItem;
      recentAvatars.push(nextItem.avatar);
      if (recentAvatars.length > 8) recentAvatars.shift();
      currentGreetingCopy = composeDailyGreetingCopy(nextItem, new Date());
      renderGreetingCardContent(el, currentPicked, currentGreetingCopy);
      el.classList.remove('is-swapping');
      void el.offsetWidth;
      el.classList.add('is-swapping');
      scheduleAutoDismiss();
      return;
    }

    if (action === 'more') {
      dismissDailyGreeting();
      openSerendipityModal({ onOpenFootprint: externalOpenFootprintCb });
      return;
    }

    if (action === 'chat') {
      if (isSwitching || !currentPicked) return;
      const target = currentPicked;
      const arrival = currentGreetingCopy?.arrivalLine || `✨ 欢迎回到「${target.name}」的聊天室。`;
      isSwitching = true;
      btn.disabled = true;
      try {
        await switchToCharacter(target.avatar, target.latestFileId || '');
        dismissDailyGreeting();
        setTimeout(() => {
          showArrivalWhisperBanner(target, arrival);
        }, 320);
      } catch (err) {
        notifyToast('warning', err?.message || '切换角色失败，请稍后重试');
        btn.disabled = false;
      } finally {
        isSwitching = false;
      }
    }
  });

  requestAnimationFrame(() => {
    el.classList.add('is-visible');
  });
  scheduleAutoDismiss();
}

/**
 * 主动展示每日问候浮卡（供设置页「试看」或首次启动调用）
 * @returns {boolean} 是否成功展示
 */
export function openDailyGreeting(options = {}) {
  if (typeof options.onOpenFootprint === 'function') {
    externalOpenFootprintCb = options.onOpenFootprint;
  }
  const now = new Date();
  recentAvatars = [];
  const picked = pickDailyGreeter(now);
  if (!picked) {
    if (options.force) {
      notifyToast('info', '当前酒馆还没有可打招呼的角色卡哦');
    }
    return false;
  }

  currentPicked = picked;
  recentAvatars.push(picked.avatar);
  currentGreetingCopy = composeDailyGreetingCopy(picked, now);
  showGreetingFloatingCard(currentPicked, currentGreetingCopy);

  if (options.markSeen !== false) {
    markTodaySeen(toDayKey(now));
  }
  return true;
}

/**
 * 每日首次打开酒馆自动触发检查（若角色列表尚未就绪，温和重试最多 3 次）
 */
export function maybeShowDailyGreeting(options = {}) {
  if (typeof options.onOpenFootprint === 'function') {
    externalOpenFootprintCb = options.onOpenFootprint;
  }

  const settings = getSettings();
  if (settings.dailyGreetingEnabled === false) return;

  const todayKey = toDayKey(new Date());
  if (!todayKey || getLastSeenDay() === todayKey) return;

  let attempts = 0;
  const maxAttempts = 4;

  const tryOpen = () => {
    attempts++;
    const curSettings = getSettings();
    if (curSettings.dailyGreetingEnabled === false) return;
    if (getLastSeenDay() === todayKey) return;

    const shown = openDailyGreeting({
      force: false,
      markSeen: true,
      onOpenFootprint: externalOpenFootprintCb,
    });
    if (!shown && attempts < maxAttempts) {
      setTimeout(tryOpen, 1500);
    }
  };

  setTimeout(tryOpen, 1800);
}
