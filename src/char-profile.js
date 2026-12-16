// 单人专属「相伴足迹」视图与「网易云式 · 相伴记忆签 / 时光拾音」模块
// 核心职责：
// 1. 角色相伴总览数据卡（头像、羁绊星级与评语、默契时段画像标签、字数化书浪漫参照、纪念日/去年今日彩蛋）
// 2. 启发回忆的「相伴记忆签」+ 按需轻取原存档真实对白的「时光拾音」（支持 🎲 换一句回忆 & ↗ 回到那卷存档，零缓存膨胀）
// 3. 「只显示聊过的日子」直观纵向柱状图（跳过全部空白日期，柱顶标条数与皇冠，柱底标日期与年份分隔，支持点击联动）
// 4. 聊过的每一天完整明细与一键跳转原存档，以及全年回看「年度陪伴卷首语」生成

import {
  formatDateTimeCN,
  formatHHMM,
  toDayKey,
  escapeHtml,
} from './date-utils.js';
import {
  calculateBondScore,
  getStarLevel,
  getBondText,
} from './bond-index.js';
import {
  sampleCharacterMemorableQuotes,
} from './scanner.js';

const WEEKDAYS_CN = ['一', '二', '三', '四', '五', '六', '日'];
const CROWN_MINI_SVG = `<svg class="cas-fp-crown" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M3 18h18v2H3v-2zm0-2l2-9 5 4 2-6 2 6 5-4 2 9H3z"/></svg>`;

// 记录当前会话每名角色正在展示的台词索引（支持点击「换一句」不重复轮换）
const quoteCursorByAvatar = new Map();

/**
 * 将累计字数转化为温柔具象的书本/信件厚度描述
 */
export function describeWordCountAsBook(words) {
  const w = Number(words) || 0;
  if (w <= 0) return '故事刚刚准备落笔';
  if (w < 1500) return '像一页刚刚写满的明信片';
  if (w < 8000) return '像一封夹在书页里的长信';
  if (w < 28000) return '相当于一篇温柔的中篇故事';
  if (w < 65000) {
    const mult = Math.max(1, (w / 32000).toFixed(1));
    return `约等于 ${mult} 本《小王子》的厚度`;
  }
  if (w < 160000) return '已写满一整本《边城》般的长篇故事';
  if (w < 400000) {
    const books = Math.max(1, Math.round(w / 120000));
    return `足以出版 ${books} 本沉甸甸的长篇小说`;
  }
  return '你们共同谱写了一部属于彼此的鸿篇巨著';
}

/**
 * 格式化友好字数展示（过万自动显示 X.XX 万字）
 */
export function formatWordCountFriendly(words) {
  const w = Number(words) || 0;
  if (!Number.isFinite(w) || w <= 0) return '0 字';
  if (w >= 10000) {
    return `${(w / 10000).toFixed(w >= 100000 ? 1 : 2)} 万字`;
  }
  return `${w.toLocaleString()} 字`;
}

function formatDayKeyCN(dayKey) {
  const parts = String(dayKey || '').split('-');
  if (parts.length !== 3) return dayKey || '';
  return `${Number(parts[0])}年${Number(parts[1])}月${Number(parts[2])}日`;
}

function getWeekdayCN(dayKey) {
  const parts = String(dayKey || '').split('-');
  if (parts.length !== 3) return '';
  const dt = new Date(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
  return WEEKDAYS_CN[(dt.getDay() + 6) % 7] || '';
}

function diffDaysBetweenKeys(dayKeyA, dayKeyB) {
  const a = new Date(`${dayKeyA}T00:00:00`).getTime();
  const b = new Date(`${dayKeyB}T00:00:00`).getTime();
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / 86400000);
}

/**
 * 分析你们最常相伴的时段画像与最晚深夜时刻
 */
function analyzeCompanionshipHabit(activeDaysList) {
  if (!Array.isArray(activeDaysList) || activeDaysList.length === 0) {
    return {
      personaTag: '',
      lateNightDaysCount: 0,
      latestNightRecord: null,
      longestSpanRecord: null,
      biggestReunion: null,
      longestStreakRange: null,
    };
  }

  let dawnDays = 0;      // 00:00 ~ 05:29
  let lateNightDays = 0; // 22:00 ~ 23:59
  let daytimeDays = 0;   // 08:00 ~ 18:59

  // 最晚熬夜评分：将 00:00~05:29 映射为 2400~2929，选出真正熬得最晚的那一晚
  let latestNightScore = -1;
  let latestNightRecord = null;

  for (const d of activeDaysList) {
    const f = d.first;
    const l = d.last;
    const hasDawn = (f >= 0 && f < 530) || (l >= 0 && l < 530);
    const hasLate = (f >= 2200 && f <= 2359) || (l >= 2200 && l <= 2359);
    if (hasDawn) dawnDays++;
    else if (hasLate) lateNightDays++;
    else if (f >= 800 && f < 1900) daytimeDays++;

    for (const candidateHHMM of [l, f]) {
      if (candidateHHMM < 0 || candidateHHMM > 2359) continue;
      let nightScore = -1;
      if (candidateHHMM < 530) {
        nightScore = 2400 + candidateHHMM; // 凌晨 04:28 => 2828
      } else if (candidateHHMM >= 2230) {
        nightScore = candidateHHMM;        // 深夜 23:45 => 2345
      }
      if (nightScore > latestNightScore) {
        latestNightScore = nightScore;
        latestNightRecord = {
          ...d,
          nightHHMM: candidateHHMM,
          isDawn: candidateHHMM < 530,
        };
      }
    }
  }

  // 计算最长连续相伴起止区间与最久阔别重逢
  let bestStreakLen = 1;
  let bestStreakStart = activeDaysList[0].dayKey;
  let bestStreakEnd = activeDaysList[0].dayKey;
  let curStreakLen = 1;
  let curStreakStart = activeDaysList[0].dayKey;

  let biggestGapDays = 0;
  let biggestReunion = null;

  for (let i = 1; i < activeDaysList.length; i++) {
    const prev = activeDaysList[i - 1];
    const cur = activeDaysList[i];
    const gap = diffDaysBetweenKeys(prev.dayKey, cur.dayKey);
    if (gap === 1) {
      curStreakLen++;
      if (curStreakLen >= bestStreakLen) {
        bestStreakLen = curStreakLen;
        bestStreakStart = curStreakStart;
        bestStreakEnd = cur.dayKey;
      }
    } else if (gap > 1) {
      curStreakLen = 1;
      curStreakStart = cur.dayKey;
      if (gap >= 7 && gap >= biggestGapDays) {
        biggestGapDays = gap;
        biggestReunion = {
          gapDays: gap - 1,
          dayKey: cur.dayKey,
          total: cur.total,
          files: cur.files,
        };
      }
    }
  }

  let personaTag = '🕯️ 温暖相伴';
  const totalDays = activeDaysList.length;
  if (dawnDays >= 2 || (dawnDays === 1 && totalDays <= 3)) {
    personaTag = '🌙 凌晨守夜人';
  } else if (dawnDays + lateNightDays >= Math.ceil(totalDays * 0.45)) {
    personaTag = '🌌 深夜倾听者';
  } else if (bestStreakLen >= 7) {
    personaTag = '💌 朝夕不缺席';
  } else if (daytimeDays >= Math.ceil(totalDays * 0.5)) {
    personaTag = '☀️ 晴日慢时光';
  }

  return {
    personaTag,
    lateNightDaysCount: dawnDays + lateNightDays,
    latestNightRecord,
    biggestReunion,
    longestStreakRange: bestStreakLen >= 2
      ? { len: bestStreakLen, start: bestStreakStart, end: bestStreakEnd }
      : null,
  };
}

/**
 * 检测「纪念日 / 历史上的今天」暖心彩蛋
 */
function detectAnniversaryEgg(profile) {
  const now = new Date();
  const todayKey = toDayKey(now);
  const todayMMDD = todayKey.slice(5); // "MM-DD"
  const curYear = todayKey.slice(0, 4);

  // 1. 历史上的今天（往年同月同日聊过天）
  for (const d of (profile.activeDaysList || [])) {
    if (d.dayKey.slice(5) === todayMMDD && d.dayKey.slice(0, 4) !== curYear) {
      return `✨ 历史上的今天（${d.dayKey.slice(0, 4)}年${Number(todayMMDD.slice(0, 2))}月${Number(todayMMDD.slice(3))}日），你们也曾在这里聊过 ${d.total} 句对话`;
    }
  }

  // 2. 相伴整百天 / 整周年纪念
  const days = profile.days || 0;
  if (days > 0 && days % 365 === 0) {
    return `🎂 今天是你们初遇满 ${days / 365} 周年的纪念日！`;
  }
  if (days >= 100 && days % 100 === 0) {
    return `🎉 今天恰好是你们相识的第 ${days} 天纪念日！`;
  }
  if (days === 30 || days === 52 || days === 99 || days === 520 || days === 1314) {
    return `💫 今天是你们相伴的第 ${days} 天`;
  }
  return '';
}

/**
 * 构建网易云式「相伴记忆签」条目列表（0 额外扫描，毫秒级直出，每条均可点击联动）
 */
function buildMemoryCapsules(profile, habit) {
  const list = [];
  const activeDays = profile.activeDaysList || [];
  if (activeDays.length === 0) return list;

  // 1. 初遇记忆
  const firstDay = activeDays[0];
  const firstMeetStr = profile.firstTime ? formatDateTimeCN(profile.firstTime) : formatDayKeyCN(firstDay.dayKey);
  list.push({
    icon: '🌱',
    label: '初遇那一刻',
    textHtml: `<b>${escapeHtml(firstMeetStr)}</b>，你们写下了故事的第一行字，至今已走过 <b>${profile.days || 1}</b> 天。`,
    dayKey: firstDay.dayKey,
    fileId: firstDay.files?.[0] || '',
  });

  // 2. 聊得最多（最炽热）的一天
  let peakRec = activeDays[0];
  for (const d of activeDays) {
    if (d.total >= peakRec.total) peakRec = d;
  }
  if (peakRec) {
    const fStr = formatHHMM(peakRec.first);
    const lStr = formatHHMM(peakRec.last);
    const spanPart = (fStr && lStr && fStr !== lStr)
      ? `从 <b>${fStr}</b> 聊到 <b>${lStr}</b>，`
      : (fStr ? `在 <b>${fStr}</b> ` : '');
    list.push({
      icon: '🔥',
      label: '聊得最多的一天',
      textHtml: `<b>${formatDayKeyCN(peakRec.dayKey)}</b> 是你们最忘我的一天，${spanPart}往返了 <b>${peakRec.total}</b> 句心事。`,
      dayKey: peakRec.dayKey,
      fileId: peakRec.files?.[0] || '',
    });
  }

  // 3. 聊得最晚的一次深夜守候
  if (habit.latestNightRecord) {
    const nr = habit.latestNightRecord;
    const tStr = formatHHMM(nr.nightHHMM);
    const prefix = nr.isDawn ? '凌晨' : '深夜';
    list.push({
      icon: '🌙',
      label: '最晚的一次守候',
      textHtml: `还记得 <b>${formatDayKeyCN(nr.dayKey)} ${prefix} ${tStr}</b> 吗？万籁俱寂的时候，<b>${escapeHtml(profile.name)}</b> 还在陪你说话。`,
      dayKey: nr.dayKey,
      fileId: nr.files?.[0] || '',
    });
  }

  // 4. 久别重逢 或 最长连续相伴
  if (habit.biggestReunion) {
    const re = habit.biggestReunion;
    list.push({
      icon: '💌',
      label: '久别重逢',
      textHtml: `曾时隔 <b>${re.gapDays} 天</b>未见，在 <b>${formatDayKeyCN(re.dayKey)}</b> 你们再次重逢，那天一口气聊了 <b>${re.total}</b> 句。`,
      dayKey: re.dayKey,
      fileId: re.files?.[0] || '',
    });
  } else if (habit.longestStreakRange) {
    const sr = habit.longestStreakRange;
    list.push({
      icon: '🕯️',
      label: '连续相伴',
      textHtml: `从 <b>${formatDayKeyCN(sr.start)}</b> 到 <b>${formatDayKeyCN(sr.end)}</b>，你们曾连续 <b>${sr.len} 天</b>未曾缺席彼此的日常。`,
      dayKey: sr.end,
      fileId: '',
    });
  }

  return list;
}

/**
 * 渲染单人「相伴足迹」完整界面 HTML 到指定容器中
 */
export function renderCharacterFootprintView(containerEl, profile, selectedDayKey = '', isIndexing = false) {
  if (!containerEl) return;

  if (!profile) {
    containerEl.innerHTML = `
      <div class="cas-fp-empty-box">
        <i class="fa-regular fa-compass"></i>
        <p>请在上方选择一位角色查看 Ta 的专属相伴足迹</p>
      </div>
    `;
    return;
  }

  if (isIndexing) {
    containerEl.innerHTML = `
      <div class="cas-fp-empty-box">
        <div class="cas-themed-spinner" style="margin: 0 auto 10px;"></div>
        <p>正在为「${escapeHtml(profile.name)}」整理每日相伴足迹...</p>
      </div>
    `;
    return;
  }

  const activeDays = profile.activeDaysList || [];
  const habit = analyzeCompanionshipHabit(activeDays);
  const anniversaryEgg = detectAnniversaryEgg(profile);
  const capsules = buildMemoryCapsules(profile, habit);

  // 计算羁绊星级与评语
  const memoryMB = (profile.totalSizeBytes || 0) / (1024 * 1024);
  const bondData = {
    totalMessages: profile.messageCount || 0,
    companionshipDays: profile.days || 0,
    currentStreakDays: profile.advanced?.currentStreak || 0,
    peakDayMessages: profile.advanced?.peakCount || 0,
    messagesToday: profile.advanced?.todayMessages || 0,
    memoryMB,
  };
  const bondScore = calculateBondScore(bondData);
  const starLevel = (profile.messageCount || 0) > 0 ? getStarLevel(bondScore) : 0;
  const bondQuote = starLevel > 0 ? getBondText(bondData, starLevel) : '尚未留下对话足迹，去开启第一句问候吧';
  const starsHtml = starLevel > 0
    ? Array.from({ length: 5 }, (_, idx) => `<span class="cas-fp-star ${idx < starLevel ? 'is-on' : ''}">★</span>`).join('')
    : '';

  const avatarHtml = profile.isDeletedChar
    ? `<div class="cas-fp-avatar cas-fp-avatar-deleted"><i class="fa-solid fa-ghost"></i></div>`
    : `<img class="cas-fp-avatar" src="${escapeHtml(profile.avatarUrl)}" onerror="this.src='../img/char-default.png'" alt="" />`;

  const firstMeetText = profile.firstTime ? formatDateTimeCN(profile.firstTime) : '尚未记录初遇时间';
  const wordMain = formatWordCountFriendly(profile.wordCount || 0);
  const wordBookDesc = describeWordCountAsBook(profile.wordCount || 0);

  let peakDayShort = '--';
  if (profile.advanced?.peakDate) {
    peakDayShort = profile.advanced.peakDate.slice(5).replace('-', '.');
  }

  // 默认高亮日：若当前传入的 selectedDayKey 在活跃日内则用它，否则默认高亮最近聊过的一天
  const activeKeySet = new Set(activeDays.map(d => d.dayKey));
  const focusDayKey = activeKeySet.has(selectedDayKey)
    ? selectedDayKey
    : (activeDays.length > 0 ? activeDays[activeDays.length - 1].dayKey : '');

  // 构建「只显示聊过的日子」柱状图
  let chartSectionHtml = '';
  let timelineSectionHtml = '';

  if (activeDays.length === 0) {
    const emptyReason = profile.isDeletedChar
      ? '该角色卡已从酒馆移除，目前保留已删除存档汇总数据，暂无逐日分布明细。'
      : (profile.messageCount > 0
        ? '该角色的聊天消息未包含可识别的日期时间戳，已为您完整保留上方总览数据。'
        : '你们还没有正式聊过天，点击右上角「去找 Ta 聊聊」开启第一页故事吧！');
    chartSectionHtml = `
      <div class="cas-fp-card cas-fp-no-days">
        <p>${escapeHtml(emptyReason)}</p>
      </div>
    `;
  } else {
    let maxFloors = 1;
    let peakDayKey = activeDays[0].dayKey;
    for (const d of activeDays) {
      if (d.total >= maxFloors) {
        maxFloors = d.total;
        peakDayKey = d.dayKey;
      }
    }

    let prevYear = '';
    const barsHtml = activeDays.map((d) => {
      const [yStr, mStr, dStr] = d.dayKey.split('-');
      const showYearTag = yStr !== prevYear;
      prevYear = yStr;

      // 兼顾视觉层次的平方根混合比例：既能一眼看出高低差距，又不会让十几条的日子被几百条的峰值压成看不见的 1px
      const linearRatio = d.total / Math.max(1, maxFloors);
      const hybridPct = Math.max(11, Math.round((Math.sqrt(linearRatio) * 0.55 + linearRatio * 0.45) * 100));
      const isPeak = d.dayKey === peakDayKey && d.total > 0;
      const isFocused = d.dayKey === focusDayKey;
      const userPctInBar = d.total > 0 ? Math.round((d.user / d.total) * 100) : 50;

      return `
        <button
          type="button"
          class="cas-fp-bar-col ${isFocused ? 'is-selected' : ''} ${isPeak ? 'is-peak' : ''}"
          data-fp-day="${d.dayKey}"
          title="${d.dayKey}：共 ${d.total} 条（你 ${d.user} / Ta ${d.char}）"
        >
          <span class="cas-fp-bar-val">
            ${isPeak ? CROWN_MINI_SVG : ''}
            <span>${d.total}</span>
          </span>
          <span class="cas-fp-bar-track">
            <span class="cas-fp-bar-fill" style="height: ${hybridPct}%; --user-ratio: ${userPctInBar}%;"></span>
          </span>
          <span class="cas-fp-bar-date">${Number(mStr)}.${String(Number(dStr)).padStart(2, '0')}</span>
          <span class="cas-fp-bar-year">${showYearTag ? `${yStr}` : '&nbsp;'}</span>
        </button>
      `;
    }).join('');

    chartSectionHtml = `
      <section class="cas-fp-card cas-fp-chart-card">
        <div class="cas-fp-section-head">
          <div>
            <h4>相伴足迹柱状图 · 只看聊过的 ${activeDays.length} 天</h4>
            <span class="cas-fp-section-sub">已自动跳过空白未聊日期，点击任意柱子可定位当天详情与存档</span>
          </div>
          <span class="cas-fp-chart-legend">最高 ${maxFloors} 条</span>
        </div>
        <div class="cas-fp-bars-scroller" id="cas-fp-bars-scroller">
          <div class="cas-fp-bars-stage ${activeDays.length <= 8 ? 'is-compact' : ''}">
            ${barsHtml}
          </div>
        </div>
      </section>
    `;

    // 下方：所有聊过日子的明细列表（倒序排列，最新聊过的在最上面，与柱状图双向联动）
    const daysDesc = activeDays.slice().reverse();
    const rowsHtml = daysDesc.map((d) => {
      const isFocused = d.dayKey === focusDayKey;
      const isPeak = d.dayKey === peakDayKey && d.total > 0;
      const wk = getWeekdayCN(d.dayKey);
      const fTime = formatHHMM(d.first);
      const lTime = formatHHMM(d.last);
      const timeText = (fTime && lTime)
        ? (fTime === lTime ? fTime : `${fTime} — ${lTime}`)
        : (fTime || lTime || '');
      const isLate = (d.first >= 0 && d.first < 530) || (d.last >= 0 && d.last < 530);

      const filesBtns = (d.files || []).map(fileId => `
        <button
          type="button"
          class="cas-cal-jump-btn cas-fp-jump-mini"
          data-jump-avatar="${escapeHtml(profile.avatar)}"
          data-jump-file="${escapeHtml(fileId)}"
          title="打开当时的聊天存档：${escapeHtml(fileId)}"
        >
          <span>↗</span>
          <span class="cas-cal-jump-name">${escapeHtml(fileId)}</span>
        </button>
      `).join('');

      return `
        <div class="cas-fp-day-row ${isFocused ? 'is-selected' : ''}" data-fp-row="${d.dayKey}">
          <div class="cas-fp-day-row-main" data-fp-day="${d.dayKey}">
            <div class="cas-fp-day-left">
              <div class="cas-fp-day-title">
                <b>${d.dayKey}</b>
                <span class="cas-fp-day-wk">周${wk}</span>
                ${isPeak ? `<span class="cas-fp-tag is-gold">👑 最高纪录</span>` : ''}
                ${isLate ? `<span class="cas-fp-tag is-night">🌙 凌晨相伴</span>` : ''}
              </div>
              <div class="cas-fp-day-meta">
                <span>你 ${d.user} 条 · Ta ${d.char} 条</span>
                ${timeText ? `<span><i class="fa-regular fa-clock"></i> ${timeText}</span>` : ''}
              </div>
            </div>
            <div class="cas-fp-day-right">
              <span class="cas-fp-day-total">${d.total}<small>条</small></span>
            </div>
          </div>
          ${filesBtns ? `<div class="cas-fp-day-files">${filesBtns}</div>` : ''}
        </div>
      `;
    }).join('');

    timelineSectionHtml = `
      <section class="cas-fp-card cas-fp-days-card">
        <div class="cas-fp-section-head">
          <div>
            <h4>我们聊过的每一天（共 ${activeDays.length} 天）</h4>
            <span class="cas-fp-section-sub">点击右侧存档按钮可直接跳回那一天的聊天现场</span>
          </div>
        </div>
        <div class="cas-fp-days-list" id="cas-fp-days-list">
          ${rowsHtml}
        </div>
      </section>
    `;
  }

  // 相伴记忆签 + 时光拾音区块
  const capsulesHtml = capsules.length > 0
    ? `
      <section class="cas-fp-card cas-fp-memories-card">
        <div class="cas-fp-section-head">
          <div>
            <h4>✨ 相伴记忆签 · 时光回响</h4>
            <span class="cas-fp-section-sub">从你们的时间轴里拾起的特别瞬间（点击可定位日期或回看原档）</span>
          </div>
        </div>
        <div class="cas-fp-capsules-grid">
          ${capsules.map(c => `
            <div class="cas-fp-capsule" data-fp-day="${escapeHtml(c.dayKey || '')}">
              <div class="cas-fp-capsule-top">
                <span class="cas-fp-capsule-badge">${c.icon} ${escapeHtml(c.label)}</span>
                ${c.fileId && !profile.isDeletedChar ? `
                  <button
                    type="button"
                    class="cas-fp-capsule-jump cas-cal-jump-btn"
                    data-jump-avatar="${escapeHtml(profile.avatar)}"
                    data-jump-file="${escapeHtml(c.fileId)}"
                  >↗ 回看那天</button>
                ` : ''}
              </div>
              <div class="cas-fp-capsule-body">${c.textHtml}</div>
            </div>
          `).join('')}
        </div>

        ${!profile.isDeletedChar && profile.messageCount > 1 ? `
          <div id="cas-fp-quote-box" class="cas-fp-quote-box" data-quote-avatar="${escapeHtml(profile.avatar)}">
            <div class="cas-fp-quote-loading">正在从旧存档中拾取一句往日对白...</div>
          </div>
        ` : ''}
      </section>
    `
    : '';

  containerEl.innerHTML = `
    <div class="cas-fp-wrap">
      ${anniversaryEgg ? `<div class="cas-fp-anniv-banner">${escapeHtml(anniversaryEgg)}</div>` : ''}

      <!-- 1. 顶部单人相伴总览卡 -->
      <section class="cas-fp-card cas-fp-hero">
        <div class="cas-fp-hero-top">
          ${avatarHtml}
          <div class="cas-fp-hero-info">
            <div class="cas-fp-hero-name-row">
              <h3 class="cas-fp-hero-name">${escapeHtml(profile.name)}</h3>
              ${starsHtml ? `<span class="cas-fp-stars" title="羁绊评分 ${bondScore}">${starsHtml}</span>` : ''}
              ${habit.personaTag ? `<span class="cas-fp-persona-badge">${escapeHtml(habit.personaTag)}</span>` : ''}
            </div>
            <div class="cas-fp-hero-quote">“${escapeHtml(bondQuote)}”</div>
            <div class="cas-fp-hero-first">初遇：${escapeHtml(firstMeetText)}</div>
          </div>
          ${!profile.isDeletedChar ? `
            <button
              type="button"
              class="cas-fp-chat-now-btn"
              data-open-char="${escapeHtml(profile.avatar)}"
              title="立即切换到该角色的聊天窗口"
            >
              <i class="fa-regular fa-comment-dots"></i>
              <span>去找 Ta 聊聊</span>
            </button>
          ` : ''}
        </div>

        <div class="cas-fp-metrics-grid">
          <div class="cas-fp-metric">
            <span class="cas-fp-metric-label">对话总数</span>
            <b class="cas-fp-metric-val">${(profile.messageCount || 0).toLocaleString()} <small>条</small></b>
            <span class="cas-fp-metric-sub">你 ${profile.userMessageCount || 0} · Ta ${profile.charMessageCount || 0}</span>
          </div>
          <div class="cas-fp-metric">
            <span class="cas-fp-metric-label">聊过的日子</span>
            <b class="cas-fp-metric-val">${profile.activeDaysCount || 0} <small>天</small></b>
            <span class="cas-fp-metric-sub">初遇至今 ${profile.days || 0} 天</span>
          </div>
          <div class="cas-fp-metric">
            <span class="cas-fp-metric-label">共同写下字数</span>
            <b class="cas-fp-metric-val">${escapeHtml(wordMain)}</b>
            <span class="cas-fp-metric-sub" title="${escapeHtml(wordBookDesc)}">${escapeHtml(wordBookDesc)}</span>
          </div>
          <div class="cas-fp-metric">
            <span class="cas-fp-metric-label">高光与连聊</span>
            <b class="cas-fp-metric-val">${profile.advanced?.peakCount || 0} <small>条/日</small></b>
            <span class="cas-fp-metric-sub">最长连聊 ${profile.advanced?.longestStreak || 0} 天 · 峰值 ${escapeHtml(peakDayShort)} · ${escapeHtml(profile.formattedSize || '0 B')}</span>
          </div>
        </div>
      </section>

      <!-- 2. 只显示聊过日子的柱状图 -->
      ${chartSectionHtml}

      <!-- 3. 网易云式相伴记忆签 + 时光拾音台词 -->
      ${capsulesHtml}

      <!-- 4. 聊过的每一天明细与一键跳转存档 -->
      ${timelineSectionHtml}
    </div>
  `;

  // 自动将柱状图横向滚动至当前聚焦的柱子（默认最右侧最新一天）
  requestAnimationFrame(() => {
    const scroller = containerEl.querySelector('#cas-fp-bars-scroller');
    const activeBar = containerEl.querySelector('.cas-fp-bar-col.is-selected');
    if (scroller && activeBar) {
      const targetLeft = activeBar.offsetLeft - scroller.clientWidth / 2 + activeBar.clientWidth / 2;
      scroller.scrollLeft = Math.max(0, targetLeft);
    }
  });

  // 后台异步加载该角色的「时光拾音 · 往日对白」（绝不阻塞上方柱状图渲染）
  if (!profile.isDeletedChar && profile.messageCount > 1) {
    const preferredFiles = [];
    if (habit.latestNightRecord?.files?.[0]) preferredFiles.push(habit.latestNightRecord.files[0]);
    for (const c of capsules) {
      if (c.fileId && !preferredFiles.includes(c.fileId)) preferredFiles.push(c.fileId);
    }
    hydrateMemorableQuoteBox(containerEl, profile.avatar, preferredFiles, false);
  }
}

/**
 * 异步挂载或切换「时光拾音」一句往日对白
 */
export async function hydrateMemorableQuoteBox(containerEl, avatar, preferredFiles = [], stepNext = false) {
  const box = containerEl?.querySelector('#cas-fp-quote-box');
  if (!box || box.dataset.quoteAvatar !== avatar) return;

  const quotes = await sampleCharacterMemorableQuotes(avatar, preferredFiles);
  if (!containerEl.contains(box) || box.dataset.quoteAvatar !== avatar) return;

  if (!Array.isArray(quotes) || quotes.length === 0) {
    box.style.display = 'none';
    return;
  }

  let idx = quoteCursorByAvatar.get(avatar) ?? 0;
  if (stepNext) {
    idx = (idx + 1) % quotes.length;
  } else if (idx >= quotes.length) {
    idx = 0;
  }
  quoteCursorByAvatar.set(avatar, idx);

  const q = quotes[idx];
  const roleLabel = q.isUser ? '那天，你对 Ta 说' : `那天，${q.speaker} 对你说`;
  const timeBadge = q.dateStr
    ? `${q.isLateNight ? '🌙 ' : ''}${q.dateStr}`
    : '旧日存档片段';

  box.style.display = '';
  box.innerHTML = `
    <div class="cas-fp-quote-head">
      <span class="cas-fp-quote-speaker">🎙️ 时光拾音 · ${escapeHtml(roleLabel)}</span>
      <div class="cas-fp-quote-actions">
        ${quotes.length > 1 ? `
          <button type="button" class="cas-fp-quote-next-btn" data-quote-next="${escapeHtml(avatar)}">
            <i class="fa-solid fa-dice"></i> 换一句 (${idx + 1}/${quotes.length})
          </button>
        ` : ''}
        ${q.fileId ? `
          <button
            type="button"
            class="cas-fp-quote-jump-btn cas-cal-jump-btn"
            data-jump-avatar="${escapeHtml(avatar)}"
            data-jump-file="${escapeHtml(q.fileId)}"
            title="打开这句台词所在的存档：${escapeHtml(q.fileId)}"
          >↗ 回到那卷存档</button>
        ` : ''}
      </div>
    </div>
    <blockquote class="cas-fp-quote-text">“${escapeHtml(q.text)}”</blockquote>
    <div class="cas-fp-quote-foot">${escapeHtml(timeBadge)}</div>
  `;
}

/**
 * 为「全年回看」生成网易云式年度陪伴卷首语（支持一键点击榜首角色跳转单人足迹）
 */
export function buildAnnualNarrativeHtml(year, ym, daysData, scopeAvatar = '') {
  if (!ym || ym.annualFloors <= 0) return '';

  // 统计该年度凌晨/深夜活跃天数
  const yearPrefix = `${year}-`;
  let lateNightDays = 0;
  let latestDawnHHMM = -1;
  let latestDawnDay = '';

  for (const [dayKey, charMap] of Object.entries(daysData || {})) {
    if (!dayKey.startsWith(yearPrefix)) continue;
    let dayHasNight = false;
    for (const rec of Object.values(charMap)) {
      if ((rec.first >= 0 && rec.first < 530) || (rec.last >= 0 && rec.last < 530)) {
        dayHasNight = true;
        const cand = (rec.last >= 0 && rec.last < 530) ? rec.last : rec.first;
        if (cand > latestDawnHHMM) {
          latestDawnHHMM = cand;
          latestDawnDay = dayKey;
        }
      } else if ((rec.first >= 2230 && rec.first <= 2359) || (rec.last >= 2230 && rec.last <= 2359)) {
        dayHasNight = true;
      }
    }
    if (dayHasNight) lateNightDays++;
  }

  const nightPhrase = lateNightDays > 0
    ? `有 <b>${lateNightDays}</b> 个夜晚在星光与深夜里度过${latestDawnDay ? `（最晚的一次留在了 ${Number(latestDawnDay.slice(5, 7))}月${Number(latestDawnDay.slice(8))}日 ${formatHHMM(latestDawnHHMM)}）` : ''}；`
    : '';

  const topCharPart = (!scopeAvatar && ym.topChar)
    ? `这一年与你交换心事最多的是 <button type="button" class="cas-cal-inline-char-link" data-goto-char="${escapeHtml(ym.topChar.avatar)}">${escapeHtml(ym.topChar.name)} ↗</button>（共 <b>${ym.topChar.floors}</b> 楼）。`
    : `平均每个活跃日留下了 <b>${Math.max(1, Math.round(ym.annualFloors / Math.max(1, ym.annualActiveDays)))}</b> 句对话。`;

  return `
    <div class="cas-cal-year-narrative">
      <span class="cas-cal-year-narrative-icon">✨</span>
      <p>${year} 年，共有 <b>${ym.annualActiveDays}</b> 个日子因为这些故事而不孤单。${nightPhrase}${topCharPart}</p>
    </div>
  `;
}
