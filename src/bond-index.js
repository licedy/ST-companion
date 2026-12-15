// 详细统计（今日对话、最高连聊、最嗨高峰日）与羁绊指数星级评语模块

import { BOND_TEXT_LIBRARY } from './constants.js';
import { toDayKey } from './date-utils.js';

function randomFrom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * 从按日消息计数字典 { "YYYY-MM-DD": count } 计算今日对话、最长连聊、当前连聊与高峰日
 */
export function calculateAdvancedStatsFromDayMap(dayMap) {
  if (!dayMap || typeof dayMap !== 'object') return null;
  const dates = Object.keys(dayMap).filter(k => (dayMap[k] || 0) > 0).sort();
  if (dates.length === 0) return null;

  // 1. 聊得最嗨的一天（相同最高条数取最近一天）
  let peakDate = dates[0];
  let peakCount = dayMap[peakDate];
  for (const d of dates) {
    if (dayMap[d] >= peakCount) {
      peakDate = d;
      peakCount = dayMap[d];
    }
  }

  // 2. 历史最高连聊天数
  let longestStreak = 1;
  let tempStreak = 1;
  const dateObjs = dates.map(d => new Date(`${d}T00:00:00`));
  let lastObj = dateObjs[0];

  for (let i = 1; i < dateObjs.length; i++) {
    const diffDays = Math.round((dateObjs[i] - lastObj) / (1000 * 60 * 60 * 24));
    if (diffDays === 1) {
      tempStreak++;
    } else if (diffDays > 1) {
      longestStreak = Math.max(longestStreak, tempStreak);
      tempStreak = 1;
    }
    lastObj = dateObjs[i];
  }
  longestStreak = Math.max(longestStreak, tempStreak);

  // 3. 今日对话 & 当前连聊天数（从今天或昨天向前连续回溯）
  const now = new Date();
  const todayStr = toDayKey(now);
  const todayMessages = dayMap[todayStr] || 0;

  const todayZero = new Date(`${todayStr}T00:00:00`);
  const yesterdayObj = new Date(todayZero);
  yesterdayObj.setDate(yesterdayObj.getDate() - 1);
  const yesterdayStr = toDayKey(yesterdayObj);

  let currentStreak = 0;
  if (dayMap[todayStr] || dayMap[yesterdayStr]) {
    const startStr = dayMap[todayStr] ? todayStr : yesterdayStr;
    const cursor = new Date(`${startStr}T00:00:00`);
    while (true) {
      const k = toDayKey(cursor);
      if (dayMap[k] > 0) {
        currentStreak++;
        cursor.setDate(cursor.getDate() - 1);
      } else {
        break;
      }
    }
  }

  return {
    peakDate,
    peakCount,
    longestStreak,
    currentStreak,
    todayMessages,
  };
}

export function calculateBondScore(data) {
  const {
    totalMessages = 0,
    companionshipDays = 0,
    currentStreakDays = 0,
    peakDayMessages = 0,
    messagesToday = 0,
    memoryMB = 0,
  } = data;

  const chatScore = Math.min(Math.log10(totalMessages + 1) / Math.log10(3000), 1);
  const streakScore = Math.min(Math.sqrt(currentStreakDays) / Math.sqrt(30), 1);
  const daysScore = Math.min(Math.log10(companionshipDays + 1) / Math.log10(365), 1);
  const memoryScore = Math.min(Math.sqrt(memoryMB) / Math.sqrt(50), 1);
  const peakScore = Math.min(Math.log10(peakDayMessages + 1) / Math.log10(300), 1);
  const todayScore = messagesToday > 0 ? 1 : 0;

  const bondScore =
    chatScore * 35 +
    streakScore * 25 +
    daysScore * 15 +
    peakScore * 15 +
    memoryScore * 5 +
    todayScore * 5;

  return Math.round(Math.max(0, Math.min(bondScore, 100)));
}

export function getStarLevel(score) {
  if (score <= 20) return 1;
  if (score <= 40) return 2;
  if (score <= 60) return 3;
  if (score <= 80) return 4;
  return 5;
}

export function getBondText(data, starLevel) {
  const {
    totalMessages = 0,
    companionshipDays = 0,
    currentStreakDays = 0,
    peakDayMessages = 0,
    messagesToday = 0,
  } = data;

  if (messagesToday === 0 && currentStreakDays === 0 && totalMessages > 50) {
    return randomFrom(BOND_TEXT_LIBRARY.cooling);
  }
  if (companionshipDays <= 3 && peakDayMessages >= 100) {
    return randomFrom(BOND_TEXT_LIBRARY.shortBurst);
  }
  if (peakDayMessages >= 200) {
    return randomFrom(BOND_TEXT_LIBRARY.veryHighPeak);
  }
  if (currentStreakDays >= 7) {
    return randomFrom(BOND_TEXT_LIBRARY.strongStreak);
  }
  if (companionshipDays >= 60 && totalMessages < 100) {
    return randomFrom(BOND_TEXT_LIBRARY.longGentle);
  }
  if (starLevel >= 5) {
    return randomFrom(BOND_TEXT_LIBRARY.deepBond);
  }
  if (messagesToday > 0) {
    return randomFrom(BOND_TEXT_LIBRARY.activeToday);
  }
  return randomFrom(BOND_TEXT_LIBRARY.default);
}

/**
 * 渲染详细统计弹窗中的羁绊星级与动态评语
 */
export function renderBondIndexUI(advancedStats) {
  const $ = window.jQuery;
  const $bond = $('#cas-bond-index');
  if (!advancedStats || !$bond.length) {
    $bond.hide();
    return;
  }

  const totalMessages = parseInt($('#cas-messages').text(), 10) || 0;
  const companionshipDays = parseInt($('#cas-days').text(), 10) || 0;
  const currentStreakDays = advancedStats.currentStreak || 0;
  const peakDayMessages = advancedStats.peakCount || 0;
  const messagesToday = advancedStats.todayMessages || 0;

  const sizeText = $('#cas-total-size').text() || '';
  let memoryMB = 0;
  const mbMatch = sizeText.match(/([\d.]+)\s*MB/i);
  const kbMatch = sizeText.match(/([\d.]+)\s*KB/i);
  if (mbMatch) memoryMB = parseFloat(mbMatch[1]);
  else if (kbMatch) memoryMB = parseFloat(kbMatch[1]) / 1024;

  const bondData = {
    totalMessages,
    companionshipDays,
    currentStreakDays,
    peakDayMessages,
    messagesToday,
    memoryMB,
  };

  const score = calculateBondScore(bondData);
  const starLevel = getStarLevel(score);
  const dynamicText = getBondText(bondData, starLevel);

  $bond.attr('data-star-level', starLevel);

  let starsHtml = '';
  for (let i = 1; i <= 5; i++) {
    starsHtml += i <= starLevel
      ? '<span class="cas-bond-star filled">★</span>'
      : '<span class="cas-bond-star empty">★</span>';
  }
  $('#cas-bond-stars').html(starsHtml);
  $('#cas-bond-text').text(`"${dynamicText}"`);

  $bond.hide().css('animation', 'none');
  if ($bond[0]) void $bond[0].offsetWidth;
  $bond.css('animation', '').fadeIn(100);
}
