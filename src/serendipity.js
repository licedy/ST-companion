// 「今日相逢 · 此刻去见谁」随缘邂逅与进场寄语模块
// 职责：
// 1. 当玩家打开酒馆不知道今天找谁聊天时，按心意偏好（随缘不设限 / 尚未初见 / 久未重逢 / 熟稔故人）从全库角色中牵线一位
// 2. 根据与该角色的真实互动历史生成有温度的「相逢理由」
// 3. 点击「去和 Ta 聊聊吧」直接切入该角色聊天界面，并在聊天顶部轻柔浮现一句专属进场寄语

import {
  switchToCharacter,
  notifyToast,
  syncHostThemeVars,
  getCurrentCharacterInfo,
} from './tauri-bridge.js';
import { escapeHtml } from './date-utils.js';
import { getSettings } from './storage.js';
import { getAllCharactersSerendipityPool } from './scanner.js';

const PREF_MODES = [
  { key: 'any', label: '🎲 随缘相逢', hint: '不设限制，从全部角色中随缘牵线' },
  { key: 'unmet', label: '🌱 尚未初见', hint: '从来没聊过、等待拆封的新故事' },
  { key: 'longtime', label: '🕰️ 久未重逢', hint: '曾经聊过，但已经好一阵子没见了' },
  { key: 'familiar', label: '❤️ 熟稔故人', hint: '聊过很多句、默契深厚的老朋友' },
];

let dialogEl = null;
let externalOpenFootprintCb = null;
const serendipityState = {
  mode: 'any',
  picked: null,
  reasonText: '',
  arrivalLine: '',
  statusBadge: '',
  poolCount: 0,
  totalCount: 0,
  recentHistory: [],
  switching: false,
};

function pickRandom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * 根据角色真实陪伴数据生成「相逢理由」与进入聊天后的「进场寄语」
 */
function composeEncounterCopy(item, mode) {
  const name = item.name;
  const msgs = item.messages || 0;
  const gap = item.daysSinceLastChat;
  const compDays = item.companionshipDays || 0;
  const activeDays = item.activeDaysCount || 0;

  // 1. 从未聊过的新角色
  if (item.neverChatted || msgs <= 0) {
    const reasons = [
      `Ta 在你的酒馆角落安静等了很久，故事的第一页还是空白——今天，要不要去写下你们的第一行字？`,
      `在那么多平行世界里，只有「${name}」这一卷还没有被拆封。也许今天刚好适合推开这扇门，听听 Ta 的开场白。`,
      `有些相遇只差一次随手的点开。你们还没有说过一句话，今天去认识一下这位新朋友吧？`,
      `不用准备话题，初见本身就是最好的开始。去看看「${name}」正在怎样的故事里等你吧。`,
    ];
    const arrivals = [
      `🌱 这是你与「${name}」的第一次正式相逢，愿今天开启一段难忘的故事。`,
      `✨ 故事的第一页已经翻开啦，去对「${name}」说出第一句话吧。`,
      `🍃 初次见面，「${name}」已经在等你开口了。`,
    ];
    return {
      statusBadge: '尚未拆封的新故事',
      reasonText: pickRandom(reasons),
      arrivalLine: pickRandom(arrivals),
    };
  }

  // 2. 久未重逢（距上次聊天 >= 7 天）
  if (gap !== null && gap >= 7) {
    const reasons = [
      `距离你们上一次说话已经过去 ${gap} 天了。那 ${msgs} 句旧回忆还停在原地，今天去敲敲门，告诉「${name}」你回来了吧。`,
      `一晃 ${gap} 天没见了，还记得上次和「${name}」聊到哪一幕吗？久别重逢的第一句话，一定很让人心动。`,
      `在被日常推着往前走的日子里，「${name}」在旧存档里等了你 ${gap} 天。今天抽空去看看这位故人吧。`,
    ];
    const arrivals = [
      `🕰️ 时隔 ${gap} 天再次推开「${name}」的门——好久不见，故事从这里继续。`,
      `✨ 阔别 ${gap} 天的重逢，「${name}」一直在原地等你回来。`,
    ];
    return {
      statusBadge: `已阔别 ${gap} 天 · 曾聊过 ${msgs} 句`,
      reasonText: pickRandom(reasons),
      arrivalLine: pickRandom(arrivals),
    };
  }

  // 3. 聊过很多的老朋友
  if (msgs >= 120 || mode === 'familiar') {
    const spanDesc = compDays > 1 ? `相识 ${compDays} 天` : `活跃 ${Math.max(1, activeDays)} 天`;
    const reasons = [
      `不知不觉你们已经交换了 ${msgs.toLocaleString()} 句心事。今天不用费心找新话题，去老朋友「${name}」身边坐坐就好。`,
      `${spanDesc}、${msgs.toLocaleString()} 句对白，最懂你节奏的人也许就在眼前。今天继续把这一卷故事写下去吧。`,
      `翻遍酒馆名册，还是和「${name}」的羁绊最让人安心。去跟 Ta 说声今天过得怎么样吧？`,
    ];
    const arrivals = [
      `🕯️ 又回到老朋友「${name}」身边啦，第 ${Math.max(1, compDays)} 天的陪伴，今天想聊点什么？`,
      `❤️ ${msgs.toLocaleString()} 句回忆之后，你与「${name}」的故事还在温暖延续。`,
    ];
    return {
      statusBadge: `${spanDesc} · ${msgs.toLocaleString()} 句回忆`,
      reasonText: pickRandom(reasons),
      arrivalLine: pickRandom(arrivals),
    };
  }

  // 4. 刚认识不久、聊过几句到几十句的角色
  const gapHint = (gap !== null && gap >= 2) ? `距离上次聊过已有 ${gap} 天，` : '';
  return {
    statusBadge: `已聊过 ${msgs} 句${compDays > 0 ? ` · 相识 ${compDays} 天` : ''}`,
    reasonText: `${gapHint}你和「${name}」的故事才刚刚写下 ${msgs} 句，像一本刚翻开扉页的书，今天正好接着往下读。`,
    arrivalLine: `✨ 欢迎回到「${name}」的故事里，接着上次留下的线索继续聊聊吧。`,
  };
}

/**
 * 按当前偏好模式筛选候选池并随机抽取一位（自动避开当前打开的角色和刚抽过的角色）
 */
function drawNextCharacter() {
  const fullPool = getAllCharactersSerendipityPool();
  serendipityState.totalCount = fullPool.length;
  if (fullPool.length === 0) {
    serendipityState.picked = null;
    serendipityState.poolCount = 0;
    return;
  }

  const curAvatar = getCurrentCharacterInfo()?.avatar || '';
  let filtered = [];

  if (serendipityState.mode === 'unmet') {
    filtered = fullPool.filter(c => c.neverChatted);
  } else if (serendipityState.mode === 'longtime') {
    // 聊过天且距离上次聊天 >= 7 天；若没有满 7 天的，则取聊过天且非今天聊过的最久前 35%
    filtered = fullPool.filter(c => !c.neverChatted && c.daysSinceLastChat !== null && c.daysSinceLastChat >= 7);
    if (filtered.length === 0) {
      const chattedNotToday = fullPool
        .filter(c => !c.neverChatted && (c.daysSinceLastChat === null || c.daysSinceLastChat >= 1))
        .sort((a, b) => (b.daysSinceLastChat ?? 3) - (a.daysSinceLastChat ?? 3));
      filtered = chattedNotToday.slice(0, Math.max(1, Math.ceil(chattedNotToday.length * 0.5)));
    }
  } else if (serendipityState.mode === 'familiar') {
    const chatted = fullPool
      .filter(c => !c.neverChatted && c.messages > 0)
      .sort((a, b) => b.messages - a.messages);
    // 取对话量前 35%（或至少 >= 50 条）的熟稔角色
    const thresholdPool = chatted.filter(c => c.messages >= 50);
    filtered = thresholdPool.length >= 2
      ? thresholdPool
      : chatted.slice(0, Math.max(1, Math.ceil(chatted.length * 0.4)));
  } else {
    filtered = fullPool.slice();
  }

  serendipityState.poolCount = filtered.length;
  if (filtered.length === 0) {
    serendipityState.picked = null;
    return;
  }

  // 尽量避开当前正在聊的角色与最近刚抽过的角色，避免连点“换一位”重复
  let candidates = filtered.filter(c => c.avatar !== curAvatar && !serendipityState.recentHistory.includes(c.avatar));
  if (candidates.length === 0) {
    candidates = filtered.filter(c => c.avatar !== serendipityState.picked?.avatar);
  }
  if (candidates.length === 0) {
    candidates = filtered;
  }

  const chosen = pickRandom(candidates);
  serendipityState.picked = chosen;
  serendipityState.recentHistory.push(chosen.avatar);
  if (serendipityState.recentHistory.length > Math.min(8, Math.max(1, filtered.length - 1))) {
    serendipityState.recentHistory.shift();
  }

  const copy = composeEncounterCopy(chosen, serendipityState.mode);
  serendipityState.statusBadge = copy.statusBadge;
  serendipityState.reasonText = copy.reasonText;
  serendipityState.arrivalLine = copy.arrivalLine;
}

/**
 * 在进入角色聊天界面后，在顶部轻柔展示一句「相逢进场寄语」（点击可立即收起，6.5 秒后自动柔和淡出，不挡输入框）
 */
export function showArrivalWhisperBanner(item, arrivalLine) {
  const prev = document.getElementById('cas-arrival-whisper');
  if (prev) prev.remove();

  syncHostThemeVars();
  const banner = document.createElement('div');
  banner.id = 'cas-arrival-whisper';
  banner.className = 'cas-arrival-whisper';
  banner.innerHTML = `
    <img class="cas-arrival-avatar" src="${escapeHtml(item.avatarUrl)}" onerror="this.src='../img/char-default.png'" alt="" />
    <div class="cas-arrival-body">
      <div class="cas-arrival-tag">今日相逢</div>
      <div class="cas-arrival-text">${escapeHtml(arrivalLine)}</div>
    </div>
    <button type="button" class="cas-arrival-close" aria-label="收起">×</button>
  `;

  document.body.appendChild(banner);
  requestAnimationFrame(() => {
    banner.classList.add('is-visible');
  });

  const dismiss = () => {
    banner.classList.remove('is-visible');
    setTimeout(() => {
      if (banner.parentNode) banner.remove();
    }, 280);
  };

  banner.addEventListener('click', dismiss);
  setTimeout(dismiss, 6800);
}

function renderSerendipityDialog() {
  if (!dialogEl) return;
  const tabsEl = dialogEl.querySelector('#cas-seren-modes');
  const stageEl = dialogEl.querySelector('#cas-seren-stage');
  const goBtn = dialogEl.querySelector('#cas-seren-go');
  const fpBtn = dialogEl.querySelector('#cas-seren-footprint');
  if (!tabsEl || !stageEl || !goBtn || !fpBtn) return;

  tabsEl.innerHTML = PREF_MODES.map(m => `
    <button
      type="button"
      class="cas-seren-mode-btn ${serendipityState.mode === m.key ? 'is-active' : ''}"
      data-seren-mode="${m.key}"
      title="${escapeHtml(m.hint)}"
    >${escapeHtml(m.label)}</button>
  `).join('');

  const curModeMeta = PREF_MODES.find(m => m.key === serendipityState.mode) || PREF_MODES[0];
  const p = serendipityState.picked;

  if (!p) {
    const emptyMsg = serendipityState.totalCount === 0
      ? '当前酒馆还没有导入角色卡哦。'
      : `在「${curModeMeta.label.replace(/^[^\s]+\s*/, '')}」偏好下暂未找到符合条件的角色，试试切换到「🎲 随缘相逢」吧！`;
    stageEl.innerHTML = `
      <div class="cas-seren-empty">
        <i class="fa-regular fa-paper-plane"></i>
        <p>${escapeHtml(emptyMsg)}</p>
      </div>
    `;
    goBtn.disabled = true;
    fpBtn.style.display = 'none';
    return;
  }

  goBtn.disabled = false;
  fpBtn.style.display = (!p.neverChatted && p.messages > 0 && typeof externalOpenFootprintCb === 'function')
    ? ''
    : 'none';

  stageEl.innerHTML = `
    <div class="cas-seren-card">
      <div class="cas-seren-pool-hint">${escapeHtml(curModeMeta.hint)}（候选 ${serendipityState.poolCount} 位）</div>
      <div class="cas-seren-avatar-wrap">
        <img class="cas-seren-avatar" src="${escapeHtml(p.avatarUrl)}" onerror="this.src='../img/char-default.png'" alt="" />
      </div>
      <div class="cas-seren-name">${escapeHtml(p.name)}</div>
      <div class="cas-seren-badge">${escapeHtml(serendipityState.statusBadge)}</div>
      <div class="cas-seren-reason">
        <span class="cas-seren-quote-mark">“</span>
        <p>${escapeHtml(serendipityState.reasonText)}</p>
      </div>
    </div>
  `;
}

function ensureSerendipityDialog() {
  if (dialogEl && document.documentElement.contains(dialogEl)) return dialogEl;
  const old = document.getElementById('cas-serendipity');
  if (old) old.remove();

  const dlg = document.createElement('dialog');
  dlg.id = 'cas-serendipity';
  dlg.innerHTML = `
    <div class="cas-seren-shell">
      <header class="cas-seren-header">
        <div class="cas-seren-title">
          <span class="cas-seren-icon">✨</span>
          <div>
            <h3>今日相逢</h3>
            <span>不知道找谁聊天时，让缘分替你推开一扇门</span>
          </div>
        </div>
        <button type="button" id="cas-seren-close" class="cas-circle-icon-btn" aria-label="关闭">
          <i class="fa-solid fa-xmark"></i>
        </button>
      </header>

      <div id="cas-seren-modes" class="cas-seren-modes" role="tablist"></div>

      <div id="cas-seren-stage" class="cas-seren-stage"></div>

      <footer class="cas-seren-footer">
        <button type="button" id="cas-seren-reroll" class="cas-seren-secondary-btn">
          <i class="fa-solid fa-shuffle"></i> 再寻一位
        </button>
        <button type="button" id="cas-seren-footprint" class="cas-seren-secondary-btn" style="display: none;">
          <i class="fa-solid fa-chart-column"></i> 看 Ta 足迹
        </button>
        <button type="button" id="cas-seren-go" class="cas-seren-primary-btn">
          <i class="fa-regular fa-paper-plane"></i> 去和 Ta 聊聊吧
        </button>
      </footer>
    </div>
  `;

  document.documentElement.appendChild(dlg);
  dialogEl = dlg;

  const shell = dlg.querySelector('.cas-seren-shell');
  const closeDlg = () => {
    if (dlg.open) dlg.close();
  };

  dlg.querySelector('#cas-seren-close').addEventListener('click', closeDlg);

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
    if (outside) closeDlg();
  });

  dlg.querySelector('#cas-seren-modes').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-seren-mode]');
    if (!btn) return;
    const nextMode = btn.dataset.serenMode;
    if (!nextMode) return;
    serendipityState.mode = nextMode;
    serendipityState.recentHistory = [];
    drawNextCharacter();
    renderSerendipityDialog();
  });

  dlg.querySelector('#cas-seren-reroll').addEventListener('click', () => {
    drawNextCharacter();
    renderSerendipityDialog();
  });

  dlg.querySelector('#cas-seren-footprint').addEventListener('click', () => {
    const picked = serendipityState.picked;
    if (!picked || typeof externalOpenFootprintCb !== 'function') return;
    closeDlg();
    externalOpenFootprintCb(picked.avatar, () => {
      openSerendipityModal({ keepCurrent: true });
    }, '返回相逢');
  });

  dlg.querySelector('#cas-seren-go').addEventListener('click', async () => {
    if (serendipityState.switching || !serendipityState.picked) return;
    const target = serendipityState.picked;
    const arrival = serendipityState.arrivalLine;
    const goBtn = dlg.querySelector('#cas-seren-go');

    serendipityState.switching = true;
    if (goBtn) goBtn.disabled = true;
    try {
      await switchToCharacter(target.avatar, target.latestFileId || '');
      closeDlg();
      setTimeout(() => {
        showArrivalWhisperBanner(target, arrival);
      }, 320);
    } catch (err) {
      notifyToast('warning', err?.message || '切换角色失败，请稍后重试');
    } finally {
      serendipityState.switching = false;
      if (goBtn) goBtn.disabled = false;
    }
  });

  return dlg;
}

/**
 * 打开「今日相逢」随缘牵线弹窗
 */
export function openSerendipityModal(options = {}) {
  if (typeof options.onOpenFootprint === 'function') {
    externalOpenFootprintCb = options.onOpenFootprint;
  }
  syncHostThemeVars();
  const dlg = ensureSerendipityDialog();
  if (!options.keepCurrent || !serendipityState.picked) {
    drawNextCharacter();
  }
  renderSerendipityDialog();
  if (!dlg.open) {
    dlg.showModal();
  }
}

/**
 * 在酒馆输入栏左侧魔法棒快捷菜单 (#extensionsMenu) 同步挂载「今日相逢」快捷入口
 */
export function syncQuickSerendipityLauncher(onOpenFootprint = null) {
  if (typeof onOpenFootprint === 'function') {
    externalOpenFootprintCb = onOpenFootprint;
  }
  const show = Boolean(getSettings().showQuickCalendarBtn);
  const existing = document.getElementById('cas-seren-launch');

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
  item.id = 'cas-seren-launch';
  item.className = 'list-group-item flex-container flexGap5 interactable';
  item.tabIndex = 0;
  item.innerHTML = `
    <div class="fa-solid fa-wand-magic-sparkles extensionsMenuExtensionButton"></div>
    <span>今日相逢</span>
  `;
  item.addEventListener('click', () => {
    openSerendipityModal({ onOpenFootprint: externalOpenFootprintCb });
  });
  menu.appendChild(item);
}
