// 单角色 10 款主题分享卡片高清 Canvas 渲染模块
// 100% 完整保留原版全部 10 种视觉风格、字体预加载、SVG 动态重着色与排版细节

import {
  getExtensionWebPath,
  getCurrentCharacterInfo,
  getUserAvatarUrl,
  isIOSDevice,
} from './tauri-bridge.js';
import { toChineseNumber, formatAncientSize } from './date-utils.js';

export function isLightThemeActive() {
  try {
    const bodyColor = window.getComputedStyle(document.body).color;
    if (bodyColor) {
      const rgb = bodyColor.match(/\d+/g);
      if (rgb && rgb.length >= 3) {
        const lum = (0.2126 * +rgb[0] + 0.7152 * +rgb[1] + 0.0722 * +rgb[2]) / 255;
        return lum < 0.5;
      }
    }
    const bodyBg = window.getComputedStyle(document.body).backgroundColor;
    if (bodyBg && bodyBg !== 'transparent' && bodyBg !== 'rgba(0, 0, 0, 0)') {
      const rgb = bodyBg.match(/\d+/g);
      if (rgb && rgb.length >= 3) {
        const lum = (0.2126 * +rgb[0] + 0.7152 * +rgb[1] + 0.0722 * +rgb[2]) / 255;
        return lum > 0.5;
      }
    }
    const smartBodyColor = window.getComputedStyle(document.documentElement || document.body)
      .getPropertyValue('--SmartThemeBodyColor').trim();
    if (smartBodyColor) {
      let rgb = null;
      if (smartBodyColor.startsWith('#')) {
        const hex = smartBodyColor.slice(1);
        if (hex.length === 3) {
          rgb = [parseInt(hex[0] + hex[0], 16), parseInt(hex[1] + hex[1], 16), parseInt(hex[2] + hex[2], 16)];
        } else if (hex.length === 6) {
          rgb = [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
        }
      } else {
        rgb = smartBodyColor.match(/\d+/g);
      }
      if (rgb && rgb.length >= 3) {
        const lum = (0.2126 * +rgb[0] + 0.7152 * +rgb[1] + 0.0722 * +rgb[2]) / 255;
        return lum < 0.5;
      }
    }
  } catch { /* ignore */ }
  return Boolean(window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches);
}

export function updatePreviewModalTheme() {
  const $ = window.jQuery;
  const $modal = $('#cas-preview-modal');
  if (isLightThemeActive()) {
    $modal.addClass('cas-light-theme').removeClass('cas-dark-theme');
  } else {
    $modal.removeClass('cas-light-theme').addClass('cas-dark-theme');
  }
}

function getSafeFontStack(fontName, fallbackStack = '"PingFang SC", "Microsoft YaHei", sans-serif') {
  try {
    if (document.fonts && typeof document.fonts.check === 'function') {
      if (document.fonts.check(`12px "${fontName}"`)) {
        return `"${fontName}", ${fallbackStack}`;
      }
    }
  } catch { /* ignore */ }
  return fallbackStack;
}

function drawVerticalText(ctx, text, x, y, lineHeight) {
  for (let i = 0; i < text.length; i++) {
    ctx.fillText(text[i], x, y + i * lineHeight);
  }
}

function loadAssetImg(url) {
  return new Promise((resolve) => {
    if (!url) { resolve(null); return; }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const timeout = setTimeout(() => resolve(null), 5000);
    img.onload = () => { clearTimeout(timeout); resolve(img); };
    img.onerror = () => { clearTimeout(timeout); resolve(null); };
    img.src = url;
  });
}

async function loadRecoloredSvg(url, color) {
  if (!color || color.toLowerCase() === '#ffffff' || color.toLowerCase() === 'white') {
    return loadAssetImg(url);
  }
  try {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    let svgText = await resp.text();
    svgText = svgText.replace(/fill=["']white["']/gi, `fill="${color}"`);
    svgText = svgText.replace(/stroke=["']white["']/gi, `stroke="${color}"`);
    const encoded = btoa(unescape(encodeURIComponent(svgText)));
    return loadAssetImg(`data:image/svg+xml;base64,${encoded}`);
  } catch {
    return loadAssetImg(url);
  }
}

async function loadRecoloredBlackSvg(url, color) {
  if (!color || color.toLowerCase() === '#000000' || color.toLowerCase() === 'black') {
    return loadAssetImg(url);
  }
  try {
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    let svgText = await resp.text();
    svgText = svgText.replace(/fill=["']black["']/gi, `fill="${color}"`);
    svgText = svgText.replace(/stroke=["']black["']/gi, `stroke="${color}"`);
    svgText = svgText.replace(/fill=["']#000000["']/gi, `fill="${color}"`);
    svgText = svgText.replace(/stroke=["']#000000["']/gi, `stroke="${color}"`);
    svgText = svgText.replace(/fill\s*:\s*#000000/gi, `fill:${color}`);
    svgText = svgText.replace(/stroke\s*:\s*#000000/gi, `stroke:${color}`);
    svgText = svgText.replace(/fill\s*:\s*black/gi, `fill:${color}`);
    svgText = svgText.replace(/stroke\s*:\s*black/gi, `stroke:${color}`);
    const encoded = btoa(unescape(encodeURIComponent(svgText)));
    return loadAssetImg(`data:image/svg+xml;base64,${encoded}`);
  } catch {
    return loadAssetImg(url);
  }
}

/**
 * 渲染当前选中风格的分享卡片 PNG DataURL
 */
export async function generateShareCardImage(shareStyle) {
  const $ = window.jQuery;
  const extensionWebPath = getExtensionWebPath();

  const isDark = shareStyle === 'modern-dark' || shareStyle === 'dark';
  const isPixel = shareStyle === 'pixel-pink';
  const isPocketSticker = shareStyle === 'pocket-sticker';
  const isY2k = shareStyle === 'nostalgic-y2k';
  const isSpaceTime = shareStyle === 'space-time';
  const isIndexTag = shareStyle === 'index-tag';
  const isModern = shareStyle === 'modern-light' || shareStyle === 'modern-dark' || shareStyle === 'modern';
  const isAncient = shareStyle === 'ancient';
  const isClassicNight = shareStyle === 'classic-night';

  const charInfo = getCurrentCharacterInfo();
  const charName = charInfo?.name || $('#cas-character').text() || '未知角色';
  const isIOS = isIOSDevice();

  if (document.fonts?.ready) {
    await document.fonts.ready;
  }

  const sampleEl = document.querySelector('.cas-global-title') || document.body;
  const baseFontFamily = getComputedStyle(sampleEl).fontFamily || '"LXGW Neo XiHei", "PingFang SC", sans-serif';

  const canvas = document.getElementById('cas-canvas');
  const ctx = canvas.getContext('2d');
  ctx.font = `400 16px ${baseFontFamily}`;

  // 触发动态子集字体预加载
  try {
    const statsText = '0123456789. 初遇时间聊天对话相伴天数聊天字数回忆大小条天字MB个点约点分陪伴助手';
    const allText = statsText + (charName || '角色名') + '我您你';
    const sf = 2;
    const $preloader = $('#cas-font-preloader-container');
    if (document.fonts && typeof document.fonts.load === 'function') {
      if (isIndexTag) {
        if ($preloader.length) $preloader.find('div[style*="TW-Sung"]').text(allText);
        await document.fonts.load(`400 ${68 * sf}px "TW-Sung"`, allText);
        await document.fonts.load(`400 ${40 * sf}px "TW-Sung"`, allText);
      } else if (isSpaceTime) {
        if ($preloader.length) {
          $preloader.find('div[style*="Unbounded Sans"]').text(allText);
          $preloader.find('div[style*="Gajraj One"]').text(allText);
          $preloader.find('div[style*="Cubic 11"]').text(allText);
        }
        await document.fonts.load(`400 ${98 * sf}px "Unbounded Sans"`, allText);
        await document.fonts.load(`400 ${37 * sf}px "Gajraj One"`, allText);
        await document.fonts.load(`400 ${34 * sf}px "Cubic 11"`, allText);
      } else if (isY2k) {
        if ($preloader.length) {
          $preloader.find('div[style*="Cubic 11"]').text(allText);
          $preloader.find('div[style*="Xiaolai"]').text(allText);
        }
        await document.fonts.load(`400 ${34 * sf}px "Cubic 11"`, allText);
        await document.fonts.load(`400 ${45 * sf}px "Xiaolai"`, allText);
      } else if (isPocketSticker) {
        if ($preloader.length) $preloader.find('div[style*="PING FANG GONG ZI TI"]').text(allText);
        await document.fonts.load(`400 ${100 * sf}px "PING FANG GONG ZI TI"`, allText);
        await document.fonts.load(`400 ${40 * sf}px "PING FANG GONG ZI TI"`, allText);
      }
    }
  } catch { /* ignore font preload error */ }

  const scaleFactor = 2;
  const width = (isPocketSticker || isY2k || isSpaceTime || isIndexTag) ? 896 * scaleFactor : 663 * scaleFactor;

  const pixelText = '#6B3E26';
  const pixelBoxBg = '#FFFFFF';
  const tealColor = isDark ? '#2F3033' : '#F7F9FB';
  const contentAreaBg = isDark ? '#1C1D1E' : '#EFF2F4';
  const statBoxColor = isPixel ? pixelBoxBg : (isDark ? '#2F3033' : '#F7F9FB');
  const shadowColor = isDark ? 'rgba(19, 19, 19, 0.6)' : 'rgba(218, 227, 232, 0.6)';
  const statLabelColor = isPixel ? '#1A1A1A' : (isDark ? '#FAFBF7' : '#131313');
  const statValueColor = isPixel ? '#1A1A1A' : (isDark ? '#FAFBF7' : '#131313');
  const charNameColor = isPixel ? pixelText : (isDark ? '#FAFBF7' : '#131313');

  const activeSpaceTimeColor = $('.cas-spacetime-swatch.active').attr('data-color') || '#ffffff';
  const activeIndexTagColor = $('.cas-indextag-swatch.active').attr('data-color') || '#000000';

  const insAssets = {};
  const pixelAssets = {};
  const ancientAssets = {};
  const pocketAssets = {};
  const y2kAssets = {};
  const spaceTimeAssets = {};
  const indexTagAssets = {};

  if (isAncient) {
    ancientAssets.bg = await loadAssetImg(`${extensionWebPath}/assets/ancient-bg.png`);
  }
  if (isPocketSticker) {
    const activePocketColor = $('#cas-color-selector .cas-color-swatch.active').data('color') || 'blue';
    const bgImage = activePocketColor === 'blue' ? 'sticker-bg-blue.png' : 'sticker-bg.png';
    pocketAssets.bg = await loadAssetImg(`${extensionWebPath}/assets/${bgImage}`);
    pocketAssets.decor = await loadAssetImg(`${extensionWebPath}/assets/heart-decor.svg`);
  }
  if (isY2k) {
    const activeY2kColor = $('.cas-y2k-swatch.active').data('color') || 'purple';
    const y2kBgImage = activeY2kColor === 'blue' ? 'nostagic_bg_blue.png' : 'nostagic_bg.png';
    const y2kAssetList = {
      bg: `${extensionWebPath}/assets/nostalgicpurple/${y2kBgImage}`,
      calendar: `${extensionWebPath}/assets/nostalgicpurple/calendaricon.svg`,
      chat: `${extensionWebPath}/assets/nostalgicpurple/chaticon.svg`,
      disc: `${extensionWebPath}/assets/nostalgicpurple/discicon.svg`,
      number: `${extensionWebPath}/assets/nostalgicpurple/number.svg`,
    };
    await Promise.all(Object.entries(y2kAssetList).map(async ([k, url]) => {
      y2kAssets[k] = await loadAssetImg(url);
    }));
  }
  if (isSpaceTime) {
    const list = {
      bg: `${extensionWebPath}/assets/futuristiccard/futurebg_origin.svg`,
      frame: `${extensionWebPath}/assets/futuristiccard/avatarframe.svg`,
    };
    await Promise.all(Object.entries(list).map(async ([k, url]) => {
      spaceTimeAssets[k] = await loadRecoloredSvg(url, activeSpaceTimeColor);
    }));
  }
  if (isIndexTag) {
    indexTagAssets.bg = await loadRecoloredBlackSvg(`${extensionWebPath}/assets/indextag/tagcard_bg.svg`, activeIndexTagColor);
  }
  if (shareStyle === 'ins') {
    insAssets.bg = await loadAssetImg(`${extensionWebPath}/assets/mesh-bg.svg`);
  }
  if (isPixel) {
    const list = {
      header: `${extensionWebPath}/assets/headerbackground.png`,
      chats: `${extensionWebPath}/assets/chats.png`,
      days: `${extensionWebPath}/assets/days.png`,
      characters: `${extensionWebPath}/assets/characters.png`,
      size: `${extensionWebPath}/assets/size.png`,
      decor: `${extensionWebPath}/assets/decor.png`,
    };
    await Promise.all(Object.entries(list).map(async ([k, url]) => {
      pixelAssets[k] = await loadAssetImg(url);
    }));
  }

  const insIcons = {
    heart: 'M18 10C18 10 14.5 5 9.5 5C4 5 3 11 3 14.5C3 19 8.5 24 18 31C27.5 24 33 19 33 14.5C33 11 32 5 26.5 5C21.5 5 18 10 18 10Z',
    comment: 'M3 17C3 9.26801 9.26801 3 17 3C24.732 3 31 9.26801 31 17C31 24.732 24.732 31 17 31C14.757 31 12.6366 30.4716 10.7584 29.5392L3 32L5.80803 24.976C4.01186 22.75 3 19.9983 3 17Z',
    share: 'M32 4L4 16L15 21L20 32L32 4ZM15 21L32 4',
    bookmark: 'M8 3V32L18 25L28 32V3H8Z',
    more: 'M5.69238 14C7.73155 14 9.38477 15.6532 9.38477 17.6924C9.38473 19.7315 7.73153 21.3847 5.69238 21.3848C3.6532 21.3848 2.00004 19.7316 2 17.6924C2 15.6532 3.65318 14 5.69238 14ZM18 14C20.0392 14 21.6924 15.6532 21.6924 17.6924C21.6924 19.7316 20.0392 21.3848 18 21.3848C15.9608 21.3848 14.3076 19.7316 14.3076 17.6924C14.3076 15.6532 15.9608 14 18 14ZM30.3076 14C32.3468 14 34 15.6532 34 17.6924C34 19.7316 32.3468 21.3848 30.3076 21.3848C28.2684 21.3847 26.6152 19.7316 26.6152 17.6924C26.6152 15.6532 28.2684 14 30.3076 14Z',
  };

  const statsItems = [
    { id: 'cas-share-messages', label: '\u804a\u5929\u5bf9\u8bdd', value: $('#cas-messages').text(), unit: '\u6761' },
    { id: 'cas-share-days', label: '\u76f8\u4f34\u5929\u6570', value: $('#cas-days').text(), unit: '\u5929' },
    { id: 'cas-share-words', label: '\u804a\u5929\u5b57\u6570', value: $('#cas-words').text(), unit: '\u5b57' },
    {
      id: 'cas-share-size',
      label: '\u56de\u5fc6\u5927\u5c0f',
      value: (() => {
        const val = $('#cas-total-size').text();
        const match = val.match(/^([\d.]+)\s*(\w+)$/);
        return match ? match[1] : val;
      })(),
      unit: (() => {
        const val = $('#cas-total-size').text();
        const match = val.match(/^([\d.]+)\s*(\w+)$/);
        return match ? match[2] : '';
      })(),
    },
  ];

  if (isAncient || isPixel || isY2k || isClassicNight || isIndexTag) {
    statsItems.unshift({
      id: 'cas-share-start',
      label: '\u521d\u9047\u65f6\u95f4',
      value: $('#cas-start').text().replace(/\u7ea6/g, '').replace(/\u70b9/g, ':').replace(/\u5206/g, ''),
    });
  }

  let stats = statsItems.filter(s => $(`#${s.id}`).is(':checked'));

  if (isPixel || isY2k || isClassicNight || isSpaceTime) {
    stats = stats.filter(s => s.id !== 'cas-share-start');
  }

  if (isPocketSticker || isY2k || isSpaceTime || isIndexTag) {
    stats = stats.map(s => {
      let newValue = s.value;
      let newUnit = s.unit;
      if (s.id === 'cas-share-words') {
        const num = parseInt(String(s.value).replace(/,/g, ''), 10) || 0;
        if (num >= 10000) {
          let formatted = (num / 10000).toFixed(1);
          if (formatted.endsWith('.0')) formatted = formatted.slice(0, -2);
          if (isSpaceTime || isIndexTag) {
            newValue = `${formatted}W`;
            newUnit = '\u5b57';
          } else {
            newValue = `${formatted}w`;
          }
        }
      }
      if (s.id === 'cas-share-start' && isIndexTag) {
        const rawStart = $('#cas-start').text();
        const dateMatch = rawStart.match(/(\d{4})\u5e74(\d{1,2})\u6708(\d{1,2})\u65e5/);
        newValue = dateMatch
          ? `${dateMatch[1]}.${dateMatch[2].padStart(2, '0')}.${dateMatch[3].padStart(2, '0')}`
          : rawStart.replace(/\u7ea6/g, '').trim().split(' ')[0].replace(/[-/]/g, '.');
        newUnit = '';
      }
      return { ...s, value: newValue, unit: newUnit };
    });
  }

  if (isAncient) {
    stats = stats.map(s => {
      let newLabel = s.label;
      let newValue = s.value;
      let newUnit = s.unit;
      if (s.id === 'cas-share-start') {
        newLabel = '初见';
        const rawText = $('#cas-start').text().replace(/点/g, ':').replace(/分/g, '').replace(/-/g, '/');
        const dt = new Date(rawText);
        if (!Number.isNaN(dt.getTime())) {
          newValue = `${toChineseNumber(dt.getFullYear())}年${toChineseNumber(dt.getMonth() + 1)}月${toChineseNumber(dt.getDate())}日`;
        } else {
          const match = rawText.match(/(\d{4}).*?(\d{1,2}).*?(\d{1,2})/);
          if (match) {
            newValue = `${toChineseNumber(parseInt(match[1], 10))}年${toChineseNumber(parseInt(match[2], 10))}月${toChineseNumber(parseInt(match[3], 10))}日`;
          } else {
            newValue = rawText === '尚未互动' ? '尚未互动' : '未知';
          }
        }
        newUnit = '';
      } else if (s.id === 'cas-share-messages') {
        newLabel = '对话';
        newValue = toChineseNumber(parseInt(s.value, 10) || 0);
        newUnit = '则';
      } else if (s.id === 'cas-share-days') {
        newLabel = '相伴';
        newValue = toChineseNumber(parseInt(s.value, 10) || 0);
        newUnit = '日';
      } else if (s.id === 'cas-share-words') {
        newLabel = '字数';
        newValue = `约${toChineseNumber(parseInt(String(s.value).replace(/,/g, ''), 10) || 0)}`;
        newUnit = '字';
      } else if (s.id === 'cas-share-size') {
        newLabel = '忆存';
        newValue = formatAncientSize($('#cas-total-size').text());
        newUnit = '';
      }
      return { ...s, label: newLabel, value: newValue, unit: newUnit };
    });
  }

  if (isClassicNight) {
    const startDateText = $('#cas-start').text();
    const showStartInCard = $('#cas-share-start').is(':checked');
    const classicLines = [];
    if (showStartInCard && startDateText && startDateText !== '尚未互动') {
      classicLines.push(`与 ${charName} 初遇于`);
      classicLines.push(startDateText);
    } else {
      classicLines.push(`与 ${charName}`);
    }
    stats.forEach(s => {
      if (s.id === 'cas-share-start') return;
      if (s.id === 'cas-share-messages') classicLines.push(`共对话 ${s.value} ${s.unit}`);
      else if (s.id === 'cas-share-words') classicLines.push(`共聊天约 ${s.value} ${s.unit}`);
      else if (s.id === 'cas-share-days') classicLines.push(`相伴 ${s.value} ${s.unit}`);
      else if (s.id === 'cas-share-size') classicLines.push(`回忆大小 ${s.value} ${s.unit}`);
    });
    stats._classicLines = classicLines;
  }

  const baseHeaderH_Pixel = 324;
  const baseHeaderPadding = 16;
  const baseBoxH_Pixel = 90;
  const baseBoxGap_Pixel = 20;
  const baseHeaderToBoxGap = 24;

  const headerH = (shareStyle === 'ins' ? 144 : (isPixel ? (baseHeaderH_Pixel + baseHeaderPadding) : 214)) * scaleFactor;
  const footerH = (shareStyle === 'ins' ? 92 : 48) * scaleFactor;
  const boxW = isPocketSticker ? 600 * scaleFactor : (isPixel ? 615 * scaleFactor : 519 * scaleFactor);
  const boxH = (isPocketSticker ? 50 : (isPixel ? baseBoxH_Pixel : 80)) * scaleFactor;
  const boxGap = (isPocketSticker ? 30 : (shareStyle === 'ins' ? 24 : (isPixel ? baseBoxGap_Pixel : 32))) * scaleFactor;
  const headerToBoxGap = baseHeaderToBoxGap * scaleFactor;

  let totalStatsH;
  if (shareStyle === 'ins') {
    totalStatsH = 500 * scaleFactor;
  } else if (isPixel) {
    const statsContentH = stats.length > 0
      ? (stats.length * boxH + (stats.length - 1) * boxGap + headerToBoxGap)
      : 0;
    totalStatsH = statsContentH + (40 * scaleFactor);
  } else {
    totalStatsH = stats.length > 0 ? (stats.length * boxH + (stats.length - 1) * boxGap + 80 * scaleFactor) : 0;
  }

  let height = headerH + totalStatsH + (isPixel ? 0 : footerH);
  if (isAncient) {
    height = 816 * scaleFactor;
  } else if (isPocketSticker || isY2k || isSpaceTime || isIndexTag) {
    height = 1216 * scaleFactor;
  } else if (isClassicNight) {
    const classicLines = stats._classicLines || [];
    height = 300 * scaleFactor + classicLines.length * (45 * scaleFactor) + 20 * scaleFactor + 30 * scaleFactor;
  }

  canvas.width = width;
  canvas.height = height;

  function roundRect(x, y, w, h, r, fill = true, stroke = false) {
    if (r === 0) {
      ctx.beginPath();
      ctx.rect(x, y, w, h);
      if (fill) ctx.fill();
      if (stroke) ctx.stroke();
      return;
    }
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
    if (fill) ctx.fill();
    if (stroke) ctx.stroke();
  }

  ctx.save();
  if (isAncient || isClassicNight || isSpaceTime || isIndexTag) {
    ctx.beginPath();
    ctx.rect(0, 0, width, height);
  } else {
    roundRect(0, 0, width, height, 16 * scaleFactor, false, false);
  }
  ctx.clip();

  try {
    if (document.fonts && typeof document.fonts.load === 'function') {
      const statChars = Array.from(new Set(stats.map(s => (s.label + s.value + (s.unit || '')).split('')).flat())).join('');
      const fontPromises = [
        document.fonts.load('400 32px "LXGW Neo XiHei"', `${charName}${statChars}初遇`),
        document.fonts.load('700 32px "LXGW Neo XiHei"', statChars),
        document.fonts.load('400 32px "PING FANG SHAO HUA"', statChars),
        document.fonts.load('400 32px "Cubic 11"', `${charName}${statChars}初遇`),
        document.fonts.load('400 32px "MaoKenTangYuan (beta)"', `${charName}${statChars}初遇`),
        document.fonts.load('700 32px "MaoKenTangYuan (beta)"', statChars),
        document.fonts.load('400 32px "Xiaolai"', `${charName}${statChars}初遇`),
        document.fonts.load('700 32px "Xiaolai"', statChars),
        document.fonts.load('400 48px "Long Cang"', '初遇'),
        document.fonts.load('400 32px "PING FANG GONG ZI TI"', `${charName}${statChars}初见`),
        document.fonts.load('400 32px "Unbounded Sans"', `${charName}${statChars}`),
        document.fonts.load('700 32px "Unbounded Sans"', `${charName}${statChars}`),
        document.fonts.load('400 32px "Gajraj One"', '0123456789.'),
        document.fonts.load('400 32px "TW-Sung"', `${charName}${statChars}初遇聊天对话相伴天数字数回忆大小条天字MB`),
      ];
      await Promise.race([Promise.all(fontPromises), new Promise(r => setTimeout(r, 1500))]);
    }
  } catch { /* ignore */ }

  // 1. 背景绘制
  if (isAncient) {
    if (ancientAssets.bg) ctx.drawImage(ancientAssets.bg, 0, 0, width, height);
    else { ctx.fillStyle = '#f0e6d2'; ctx.fillRect(0, 0, width, height); }
  } else if (isClassicNight) {
    ctx.fillStyle = '#1f2937';
    ctx.fillRect(0, 0, width, height);
    const borderW = 6 * scaleFactor;
    const gradient = ctx.createLinearGradient(0, 0, width, height);
    gradient.addColorStop(0, '#3b82f6');
    gradient.addColorStop(1, '#8b5cf6');
    ctx.strokeStyle = gradient;
    ctx.lineWidth = borderW;
    ctx.strokeRect(borderW / 2, borderW / 2, width - borderW, height - borderW);
  } else if (isPocketSticker || isY2k || isSpaceTime || isIndexTag) {
    if (!isIndexTag) {
      ctx.fillStyle = '#1A1A1A';
      ctx.fillRect(0, 0, width, height);
    }
    if (isSpaceTime && spaceTimeAssets.bg) ctx.drawImage(spaceTimeAssets.bg, 0, 0, width, height);
    else if (isIndexTag && indexTagAssets.bg) ctx.drawImage(indexTagAssets.bg, 0, 0, width, height);
    else if (isY2k && y2kAssets.bg) ctx.drawImage(y2kAssets.bg, 0, 0, width, height);
    else if (isPocketSticker && pocketAssets.bg) ctx.drawImage(pocketAssets.bg, 0, 0, width, height);
  } else {
    ctx.fillStyle = (shareStyle === 'ins') ? '#FFFFFF' : (isPixel ? '#F1BDC3' : tealColor);
    if (shareStyle === 'ins') roundRect(0, 0, width, height, 24 * scaleFactor);
    else ctx.fillRect(0, 0, width, height);
  }

  // 2. 内容区底板
  if (shareStyle === 'ins') {
    if (insAssets.bg) ctx.drawImage(insAssets.bg, 0, headerH, width, totalStatsH);
    else { ctx.fillStyle = '#fdfbfb'; ctx.fillRect(0, headerH, width, totalStatsH); }
  } else if (!isPixel && !isAncient && !isClassicNight && !isPocketSticker && !isY2k && !isSpaceTime && !isIndexTag && stats.length > 0) {
    ctx.fillStyle = contentAreaBg;
    const contentAreaW = 599 * scaleFactor;
    const contentAreaX = (width - contentAreaW) / 2;
    roundRect(contentAreaX, headerH, contentAreaW, totalStatsH, 24 * scaleFactor);
  }

  const avatarUrl = charInfo?.avatarUrl || null;
  const userAvatarUrl = getUserAvatarUrl();

  // 3. 分主题精细绘制
  if (isClassicNight) {
    const [charImg, userImg] = await Promise.all([loadAssetImg(avatarUrl), loadAssetImg(userAvatarUrl)]);
    const showUser = $('#cas-share-user-avatar').is(':checked') && userImg;

    const cnAvatarW = 90 * scaleFactor;
    const cnAvatarH = 120 * scaleFactor;
    const cnCornerR = 10 * scaleFactor;
    const cnAvatarY = 40 * scaleFactor;
    const cnSpacing = 200 * scaleFactor;

    const drawCNAvatar = (img, x) => {
      ctx.fillStyle = '#2a3441';
      roundRect(x, cnAvatarY, cnAvatarW, cnAvatarH, cnCornerR);
      const borderGrad = ctx.createLinearGradient(x, cnAvatarY, x, cnAvatarY + cnAvatarH);
      borderGrad.addColorStop(0, '#3b82f6');
      borderGrad.addColorStop(1, '#8b5cf6');
      ctx.strokeStyle = borderGrad;
      ctx.lineWidth = 2 * scaleFactor;
      roundRect(x, cnAvatarY, cnAvatarW, cnAvatarH, cnCornerR, false, true);
      if (img) {
        ctx.save();
        roundRect(x, cnAvatarY, cnAvatarW, cnAvatarH, cnCornerR, false, false);
        ctx.clip();
        const scale = Math.max(cnAvatarW / img.width, cnAvatarH / img.height);
        const sw = img.width * scale;
        const sh = img.height * scale;
        ctx.drawImage(img, x + (cnAvatarW - sw) / 2, cnAvatarY + (cnAvatarH - sh) / 2, sw, sh);
        ctx.restore();
      }
    };

    const cnLeftX = width / 2 - cnSpacing / 2 - cnAvatarW;
    const cnRightX = width / 2 + cnSpacing / 2;
    if (showUser) drawCNAvatar(userImg, cnLeftX);
    drawCNAvatar(charImg, showUser ? cnRightX : (width / 2 - cnAvatarW / 2));

    if (showUser) {
      const cnLineY = cnAvatarY + cnAvatarH / 2;
      const cnLineStartX = cnLeftX + cnAvatarW + 10 * scaleFactor;
      const cnLineEndX = cnRightX - 10 * scaleFactor;
      const lineGrad = ctx.createLinearGradient(cnLineStartX, cnLineY, cnLineEndX, cnLineY);
      lineGrad.addColorStop(0, '#3b82f6');
      lineGrad.addColorStop(1, '#8b5cf6');
      ctx.beginPath();
      ctx.strokeStyle = lineGrad;
      ctx.lineWidth = 2 * scaleFactor;
      ctx.setLineDash([5 * scaleFactor, 3 * scaleFactor]);
      ctx.moveTo(cnLineStartX, cnLineY);
      ctx.lineTo(cnLineEndX, cnLineY);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.save();
      ctx.translate(width / 2, cnLineY);
      const lockSize = 30 * scaleFactor;
      const lockGrad = ctx.createLinearGradient(-lockSize / 2, -lockSize / 2, lockSize / 2, lockSize / 2);
      lockGrad.addColorStop(0, '#3b82f6');
      lockGrad.addColorStop(1, '#8b5cf6');
      ctx.strokeStyle = lockGrad;
      ctx.fillStyle = lockGrad;
      ctx.lineWidth = 3 * scaleFactor;
      const archW = lockSize * 0.6;
      ctx.beginPath();
      ctx.moveTo(-archW / 2, -lockSize / 4);
      ctx.bezierCurveTo(-archW / 2, -lockSize / 2, archW / 2, -lockSize / 2, archW / 2, -lockSize / 4);
      ctx.stroke();
      const lockW = lockSize * 0.7;
      const lockH = lockSize * 0.6;
      const lockR = 5 * scaleFactor;
      ctx.beginPath();
      ctx.moveTo(-lockW / 2 + lockR, -lockSize / 4);
      ctx.arcTo(lockW / 2, -lockSize / 4, lockW / 2, -lockSize / 4 + lockH, lockR);
      ctx.arcTo(lockW / 2, -lockSize / 4 + lockH, -lockW / 2, -lockSize / 4 + lockH, lockR);
      ctx.arcTo(-lockW / 2, -lockSize / 4 + lockH, -lockW / 2, -lockSize / 4, lockR);
      ctx.arcTo(-lockW / 2, -lockSize / 4, lockW / 2, -lockSize / 4, lockR);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(0, 0, 3 * scaleFactor, 0, Math.PI * 2);
      ctx.fillStyle = '#1f2937';
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(0, 3 * scaleFactor);
      ctx.lineTo(0, 8 * scaleFactor);
      ctx.strokeStyle = '#1f2937';
      ctx.stroke();
      ctx.restore();
    }

    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffffff';
    ctx.font = `bold ${32 * scaleFactor}px ${baseFontFamily}`;
    ctx.fillText('我的陪伴', width / 2, 200 * scaleFactor);

    ctx.beginPath();
    ctx.strokeStyle = '#4b5563';
    ctx.lineWidth = 2 * scaleFactor;
    ctx.moveTo(width * 0.22, 220 * scaleFactor);
    ctx.lineTo(width * 0.78, 220 * scaleFactor);
    ctx.stroke();

    const classicLines = stats._classicLines || [];
    ctx.font = `${26 * scaleFactor}px ${baseFontFamily}`;
    ctx.fillStyle = '#ffffff';
    classicLines.forEach((text, index) => {
      ctx.fillText(text, width / 2, 260 * scaleFactor + index * (45 * scaleFactor));
    });

    ctx.font = `${16 * scaleFactor}px ${baseFontFamily}`;
    ctx.fillStyle = '#6b7280';
    ctx.fillText('SillyTavern陪伴助手', width / 2, height - 30 * scaleFactor);

    ctx.restore();
    return canvas.toDataURL('image/png');
  }

  if (isAncient) {
    ctx.save();
    ctx.fillStyle = '#2c2824';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';

    ctx.font = `400 ${100 * scaleFactor}px "PING FANG GONG ZI TI", "Long Cang", sans-serif`;
    drawVerticalText(ctx, charName || '角色名', 579 * scaleFactor, 50 * scaleFactor, 110 * scaleFactor);

    const gridCenters = [465.5, 387.5, 306.5, 226.0, 144.0, 70.5].map(x => x * scaleFactor);
    const statYStart = 136 * scaleFactor;
    const statFontSize = 43 * scaleFactor;
    const statLineHeight = 45 * scaleFactor;
    const labelValueGap = 64 * scaleFactor;

    ctx.font = `400 ${statFontSize}px "PING FANG GONG ZI TI", "LXGW Neo XiHei", sans-serif`;
    stats.forEach((stat, i) => {
      if (i >= gridCenters.length) return;
      const cx = gridCenters[i];
      drawVerticalText(ctx, stat.label, cx, statYStart, statLineHeight);
      const valueYStart = statYStart + stat.label.length * statLineHeight + labelValueGap;
      drawVerticalText(ctx, stat.value + (stat.unit || ''), cx, valueYStart, statLineHeight);
    });
    ctx.restore();
    ctx.restore();
    return canvas.toDataURL('image/png');
  }

  // 其余 8 款风格公共头像加载
  const [charImg, userImg] = await Promise.all([loadAssetImg(avatarUrl), loadAssetImg(userAvatarUrl)]);

  const drawRoundedAvatar = (img, x, y, w, h, r) => {
    ctx.save();
    roundRect(x, y, w, h, r, false, false);
    ctx.clip();
    if (img) {
      const scale = Math.max(w / img.width, h / img.height);
      const sw = img.width * scale;
      const sh = img.height * scale;
      ctx.drawImage(img, x + (w - sw) / 2, y + (h - sh) / 2, sw, sh);
    } else {
      ctx.fillStyle = '#e0e0e0';
      ctx.fillRect(x, y, w, h);
    }
    ctx.restore();
  };

  const showUser = $('#cas-share-user-avatar').is(':checked') && userImg;
  const showEncounterDate = $('#cas-share-start').is(':checked');
  const centerY = headerH / 2;

  if (shareStyle === 'ins') {
    const avatarW = 72 * scaleFactor;
    const avatarH = 72 * scaleFactor;
    const avatarY = (headerH - avatarH) / 2;
    const startX = 24 * scaleFactor;

    const drawInsAvatar = (img, x, y) => {
      if (!img) return;
      ctx.save();
      ctx.beginPath();
      ctx.arc(x + avatarW / 2, y + avatarH / 2, avatarW / 2 + 4 * scaleFactor, 0, Math.PI * 2);
      ctx.fillStyle = '#FFFFFF';
      ctx.fill();
      ctx.lineWidth = 1 * scaleFactor;
      ctx.strokeStyle = '#EFEFEF';
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(x + avatarW / 2, y + avatarH / 2, avatarW / 2, 0, Math.PI * 2);
      ctx.clip();
      const r = Math.max(avatarW / img.width, avatarH / img.height);
      const sx = (img.width - avatarW / r) / 2;
      const sy = (img.height - avatarH / r) / 2;
      ctx.drawImage(img, sx, sy, avatarW / r, avatarH / r, x, y, avatarW, avatarH);
      ctx.restore();
    };

    if (showUser) {
      drawInsAvatar(userImg, startX + 44 * scaleFactor, avatarY);
      drawInsAvatar(charImg, startX, avatarY);
    } else {
      drawInsAvatar(charImg, startX, avatarY);
    }

    const textX = startX + (showUser ? (avatarW + 60 * scaleFactor) : (avatarW + 16 * scaleFactor));
    ctx.textAlign = 'left';
    ctx.fillStyle = '#131313';
    ctx.font = `400 ${24 * scaleFactor}px "LXGW Neo XiHei", sans-serif`;

    if (showEncounterDate) {
      ctx.fillText(charName, textX, avatarY + 28 * scaleFactor);
      ctx.fillStyle = '#5E5E5E';
      ctx.font = `400 ${22 * scaleFactor}px "LXGW Neo XiHei", sans-serif`;
      ctx.fillText(`初遇 ${$('#cas-start').text()}`, textX, avatarY + 60 * scaleFactor);
    } else {
      ctx.fillText(charName, textX, centerY + 8 * scaleFactor);
    }

    ctx.save();
    ctx.translate(width - 48 * scaleFactor, centerY);
    ctx.fillStyle = '#4F4F4F';
    const p = new Path2D(insIcons.more);
    ctx.scale(scaleFactor, scaleFactor);
    ctx.translate(-18, -18);
    ctx.fill(p);
    ctx.restore();
  } else if (isPixel) {
    if (pixelAssets.header) {
      ctx.drawImage(pixelAssets.header, 16 * scaleFactor, 16 * scaleFactor, 631 * scaleFactor, 324 * scaleFactor);
    }
    const avatarSize = 102 * scaleFactor;
    drawRoundedAvatar(charImg, 145 * scaleFactor, 70 * scaleFactor, avatarSize, avatarSize, 5 * scaleFactor);
    if (showUser) {
      drawRoundedAvatar(userImg, 415 * scaleFactor, 70 * scaleFactor, avatarSize, avatarSize, 5 * scaleFactor);
    }
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillStyle = '#773831';
    ctx.font = `400 ${34 * scaleFactor}px "Cubic 11", sans-serif`;
    ctx.fillText(charName || '角色名', width / 2, 206 * scaleFactor);
    if (showEncounterDate) {
      ctx.font = `400 ${26 * scaleFactor}px "Cubic 11", sans-serif`;
      ctx.fillText(`初遇于 ${$('#cas-start').text()}`, width / 2, 258 * scaleFactor);
    }
    ctx.textBaseline = 'alphabetic';
  } else if (isPocketSticker) {
    const avatarW = 188 * scaleFactor;
    const avatarH = 271 * scaleFactor;
    const charAvatarX = 226 * scaleFactor;
    const userAvatarX = 482 * scaleFactor;
    const avatarY = 58 * scaleFactor;

    drawRoundedAvatar(charImg, charAvatarX, avatarY, avatarW, avatarH, 0);
    if (showUser) drawRoundedAvatar(userImg, userAvatarX, avatarY, avatarW, avatarH, 0);

    if (pocketAssets.decor) {
      const decorAspect = pocketAssets.decor.height / pocketAssets.decor.width;
      const decorW = 115 * scaleFactor;
      const decorH = decorW * decorAspect;
      const gapCenterX = (charAvatarX + avatarW + userAvatarX) / 2;
      ctx.drawImage(pocketAssets.decor, gapCenterX - decorW / 2, avatarY + avatarH / 2 - decorH / 2, decorW, decorH);
    }

    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillStyle = 'rgba(0, 0, 0, 0.95)';
    ctx.font = `400 ${45 * scaleFactor}px "Xiaolai", sans-serif`;
    ctx.fillText(charName || '角色名', width / 2, 377 * scaleFactor);
    if (showEncounterDate) {
      ctx.font = `400 ${26 * scaleFactor}px "Xiaolai", sans-serif`;
      ctx.fillText(`初遇于 ${$('#cas-start').text()}`, width / 2, 440 * scaleFactor);
    }
    ctx.textBaseline = 'alphabetic';
  } else if (isY2k) {
    const y2kActiveColor = $('.cas-y2k-swatch.active').data('color') || 'purple';
    const y2kColor = y2kActiveColor === 'blue' ? '#3D608E' : '#7E3D8E';

    ctx.textAlign = 'left';
    ctx.textBaseline = 'top';
    ctx.fillStyle = y2kColor;
    ctx.font = `400 ${34 * scaleFactor}px "Cubic 11", sans-serif`;
    ctx.fillText(`${charName || '角色名'}_chatlog.png`, 107 * scaleFactor, 71 * scaleFactor);

    if (showEncounterDate) {
      ctx.textAlign = 'center';
      ctx.font = `400 ${32 * scaleFactor}px "Cubic 11", sans-serif`;
      const rawStart = $('#cas-start').text();
      const dm = rawStart.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
      const formattedDate = dm
        ? `${dm[1]}/${dm[2].padStart(2, '0')}/${dm[3].padStart(2, '0')}`
        : rawStart.replace(/约/g, '').split(' ')[0];
      ctx.fillText(`First Encounter ${formattedDate}`, width / 2, 225 * scaleFactor);
    }
    ctx.textBaseline = 'alphabetic';

    const drawY2kAvatar = (img, x, y) => {
      const avatarSize = 170 * scaleFactor;
      const borderSize = 4 * scaleFactor;
      ctx.fillStyle = y2kColor;
      ctx.fillRect(x - borderSize, y - borderSize, avatarSize + borderSize * 2, avatarSize + borderSize * 2);
      ctx.save();
      if (img) {
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(x, y, avatarSize, avatarSize);
        ctx.beginPath();
        ctx.rect(x, y, avatarSize, avatarSize);
        ctx.clip();
        const scale = Math.max(avatarSize / img.width, avatarSize / img.height);
        const sw = img.width * scale;
        const sh = img.height * scale;
        ctx.drawImage(img, x + (avatarSize - sw) / 2, y + (avatarSize - sh) / 2, sw, sh);
        ctx.globalCompositeOperation = 'hard-light';
        const overlayRgb = y2kActiveColor === 'blue' ? '61, 96, 142' : '126, 61, 142';
        ctx.fillStyle = `rgba(${overlayRgb}, 0.18)`;
        ctx.fillRect(x, y, avatarSize, avatarSize);
      } else {
        ctx.fillStyle = '#e0e0e0';
        ctx.fillRect(x, y, avatarSize, avatarSize);
      }
      ctx.restore();
    };

    if (showUser) drawY2kAvatar(userImg, 632 * scaleFactor, 943 * scaleFactor);
    drawY2kAvatar(charImg, 501 * scaleFactor, 831 * scaleFactor);
  } else if (isSpaceTime) {
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillStyle = activeSpaceTimeColor;
    ctx.font = `400 ${98 * scaleFactor}px "Unbounded Sans", sans-serif`;
    ctx.fillText(charName || '角色名', width / 2, 117 * scaleFactor - (isIOS ? 17 * scaleFactor : 0));

    const rawStart = $('#cas-start').text();
    const dm = rawStart.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
    const formattedDate = dm
      ? `${dm[1]}.${dm[2].padStart(2, '0')}.${dm[3].padStart(2, '0')}`
      : rawStart.replace(/约/g, '').trim().split(' ')[0].replace(/[-/]/g, '.');

    ctx.fillStyle = '#1A1A1A';
    ctx.font = `400 ${37 * scaleFactor}px "Gajraj One", sans-serif`;
    ctx.fillText(formattedDate, width / 2, 546 * scaleFactor - (isIOS ? 15 * scaleFactor : 0));
    ctx.textBaseline = 'alphabetic';

    const drawBeveledAvatar = (img, x, y) => {
      const avatarSize = 210 * scaleFactor;
      const bevel = 20 * scaleFactor;
      ctx.save();
      ctx.beginPath();
      ctx.moveTo(x + bevel, y);
      ctx.lineTo(x + avatarSize - bevel, y);
      ctx.lineTo(x + avatarSize, y + bevel);
      ctx.lineTo(x + avatarSize, y + avatarSize - bevel);
      ctx.lineTo(x + avatarSize - bevel, y + avatarSize);
      ctx.lineTo(x + bevel, y + avatarSize);
      ctx.lineTo(x, y + avatarSize - bevel);
      ctx.lineTo(x, y + bevel);
      ctx.closePath();
      ctx.clip();
      if (img) {
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(x, y, avatarSize, avatarSize);
        const scale = Math.max(avatarSize / img.width, avatarSize / img.height);
        const sw = img.width * scale;
        const sh = img.height * scale;
        ctx.drawImage(img, x + (avatarSize - sw) / 2, y + (avatarSize - sh) / 2, sw, sh);
      } else {
        ctx.fillStyle = '#e0e0e0';
        ctx.fillRect(x, y, avatarSize, avatarSize);
      }
      ctx.restore();
    };

    if (showUser) {
      drawBeveledAvatar(charImg, 206 * scaleFactor, 285 * scaleFactor);
      if (spaceTimeAssets.frame) ctx.drawImage(spaceTimeAssets.frame, 191 * scaleFactor, 270 * scaleFactor, 240 * scaleFactor, 240 * scaleFactor);
      drawBeveledAvatar(userImg, 480 * scaleFactor, 285 * scaleFactor);
      if (spaceTimeAssets.frame) ctx.drawImage(spaceTimeAssets.frame, 465 * scaleFactor, 270 * scaleFactor, 240 * scaleFactor, 240 * scaleFactor);
    } else {
      drawBeveledAvatar(charImg, 343 * scaleFactor, 285 * scaleFactor);
      if (spaceTimeAssets.frame) ctx.drawImage(spaceTimeAssets.frame, 328 * scaleFactor, 270 * scaleFactor, 240 * scaleFactor, 240 * scaleFactor);
    }
  } else if (isIndexTag) {
    const drawSquareAvatar = (img, x, y) => {
      const avatarSize = 235 * scaleFactor;
      ctx.save();
      if (img) {
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(x, y, avatarSize, avatarSize);
        ctx.beginPath();
        ctx.rect(x, y, avatarSize, avatarSize);
        ctx.clip();
        const scale = Math.max(avatarSize / img.width, avatarSize / img.height);
        const sw = img.width * scale;
        const sh = img.height * scale;
        ctx.drawImage(img, x + (avatarSize - sw) / 2, y + (avatarSize - sh) / 2, sw, sh);
      } else {
        ctx.fillStyle = '#e0e0e0';
        ctx.fillRect(x, y, avatarSize, avatarSize);
      }
      ctx.restore();
    };

    drawSquareAvatar(charImg, 134 * scaleFactor, 102 * scaleFactor);
    if (showUser) drawSquareAvatar(userImg, 407 * scaleFactor, 102 * scaleFactor);

    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.fillStyle = activeIndexTagColor;
    ctx.font = `400 ${68 * scaleFactor}px ${getSafeFontStack('TW-Sung')}`;
    ctx.fillText(charName || '角色名', 428.5 * scaleFactor, 473 * scaleFactor - (isIOS ? 10 * scaleFactor : 0));
    ctx.restore();
  } else {
    // 简约日间 / 简约夜间
    const avatarW = 100 * scaleFactor;
    const avatarH = 100 * scaleFactor;
    const avatarGap = -27 * scaleFactor;
    const avatarY = (headerH - avatarH) / 2;

    const drawModernAvatar = (img, x, y) => {
      ctx.fillStyle = isDark ? '#37393B' : 'rgba(220, 221, 220, 1)';
      ctx.beginPath();
      ctx.arc(x + avatarW / 2, y + avatarH / 2, avatarW / 2 + 6 * scaleFactor, 0, Math.PI * 2);
      ctx.fill();

      ctx.save();
      ctx.shadowColor = isDark ? 'rgba(19, 19, 19, 0.8)' : 'rgba(175, 183, 188, 0.8)';
      ctx.shadowBlur = 18 * scaleFactor;
      ctx.shadowOffsetY = 12 * scaleFactor;
      ctx.fillStyle = isDark ? '#131313' : '#FFFFFF';
      ctx.beginPath();
      ctx.arc(x + avatarW / 2, y + avatarH / 2, avatarW / 2, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      ctx.save();
      ctx.beginPath();
      ctx.arc(x + avatarW / 2, y + avatarH / 2, avatarW / 2, 0, Math.PI * 2);
      ctx.clip();
      if (img) {
        const r = Math.max(avatarW / img.width, avatarH / img.height);
        const sx = (img.width - avatarW / r) / 2;
        const sy = (img.height - avatarH / r) / 2;
        ctx.drawImage(img, sx, sy, avatarW / r, avatarH / r, x, y, avatarW, avatarH);
      } else {
        ctx.fillStyle = '#ddd';
        ctx.fill();
      }
      ctx.restore();
    };

    if (!showEncounterDate) {
      const combinedW = showUser ? (avatarW * 2 + avatarGap) : avatarW;
      const centerX = (width - combinedW) / 2;
      if (showUser) drawModernAvatar(userImg, centerX + avatarW + avatarGap, avatarY);
      drawModernAvatar(charImg, centerX, avatarY);
    } else {
      const startX = 48 * scaleFactor;
      if (showUser) drawModernAvatar(userImg, startX + avatarW + avatarGap, avatarY);
      drawModernAvatar(charImg, startX, avatarY);

      const infoX = 246 * scaleFactor;
      ctx.textAlign = 'left';
      ctx.fillStyle = charNameColor;
      ctx.font = `400 ${31 * scaleFactor}px ${baseFontFamily}`;
      ctx.fillText(charName, infoX, centerY - 12 * scaleFactor);

      ctx.save();
      ctx.globalAlpha = 0.7;
      ctx.fillStyle = statLabelColor;
      ctx.font = `400 ${25 * scaleFactor}px ${baseFontFamily}`;
      ctx.fillText(`初遇 ${$('#cas-start').text()}`, infoX, centerY + 36 * scaleFactor);
      ctx.restore();
    }
  }

  // 4. 统计条目循环绘制
  const insContentH = 500 * scaleFactor;
  const actualStatsH = stats.length * boxH + (stats.length > 0 ? (stats.length - 1) * boxGap : 0);
  const statsStartY = (shareStyle === 'ins')
    ? (headerH + (insContentH - actualStatsH) / 2)
    : (isPixel
      ? (baseHeaderPadding + baseHeaderH_Pixel + baseHeaderToBoxGap) * scaleFactor
      : (isPocketSticker
        ? 550 * scaleFactor
        : (isModern ? (headerH + 40 * scaleFactor) : (headerH + 140 * scaleFactor))));

  const boxX = (width - boxW) / 2;

  stats.forEach((stat, i) => {
    const cy = statsStartY + i * (boxH + boxGap);

    if (shareStyle === 'ins') {
      ctx.textAlign = 'left';
      ctx.fillStyle = '#131313';
      ctx.font = `400 ${45 * scaleFactor}px "PING FANG SHAO HUA", sans-serif`;
      ctx.fillText(`${stat.label}   ${stat.value} ${stat.unit || ''}`, 40 * scaleFactor, cy + boxH / 2 + 10 * scaleFactor);
    } else if (isPocketSticker) {
      const pocketPositions = {
        '聊天对话': { x: 194.8 * scaleFactor, y: 614.58 * scaleFactor, rotation: -4.48 },
        '相伴天数': { x: 588.41 * scaleFactor, y: 658.19 * scaleFactor, rotation: 6.3 },
        '聊天字数': { x: 170.0 * scaleFactor, y: 940.53 * scaleFactor, rotation: -4.48 },
        '回忆大小': { x: 546.0 * scaleFactor, y: 979.45 * scaleFactor, rotation: 6.3 },
      };
      const pos = pocketPositions[stat.label] || { x: 100 * scaleFactor, y: cy, rotation: 0 };

      ctx.save();
      ctx.translate(pos.x, pos.y);
      ctx.rotate(pos.rotation * Math.PI / 180);
      ctx.fillStyle = 'rgba(0, 0, 0, 0.95)';

      const labelSize = 28 * scaleFactor;
      const valSize = 56 * scaleFactor;
      const unitSize = 24 * scaleFactor;

      ctx.font = `400 ${labelSize}px "Xiaolai", sans-serif`;
      const labelW = ctx.measureText(stat.label).width;
      ctx.font = `700 ${valSize}px "Xiaolai", sans-serif`;
      const valW = ctx.measureText(stat.value).width;
      ctx.font = `400 ${unitSize}px "Xiaolai", sans-serif`;
      const unitW = stat.unit ? ctx.measureText(stat.unit).width : 0;

      const valueAndUnitW = valW + (stat.unit ? 8 * scaleFactor : 0) + unitW;
      const centerX = Math.max(labelW, valueAndUnitW) / 2;

      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.font = `400 ${labelSize}px "Xiaolai", sans-serif`;
      ctx.fillText(stat.label, centerX, -10 * scaleFactor);

      const valY = labelSize + 15 * scaleFactor + valSize;
      const groupStartX = centerX - valueAndUnitW / 2;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      ctx.font = `700 ${valSize}px "Xiaolai", sans-serif`;
      ctx.fillText(stat.value, groupStartX, valY);

      if (stat.unit) {
        ctx.font = `400 ${unitSize}px "Xiaolai", sans-serif`;
        ctx.fillText(stat.unit, groupStartX + valW + 8 * scaleFactor, valY);
      }
      ctx.restore();
    } else if (isY2k) {
      const iconMap = {
        '聊天对话': y2kAssets.chat,
        '相伴天数': y2kAssets.calendar,
        '聊天字数': y2kAssets.number,
        '回忆大小': y2kAssets.disc,
      };
      const icon = iconMap[stat.label];
      const iconSize = 72 * scaleFactor;
      const baseX = 115 * scaleFactor;
      const rowY = 305 * scaleFactor + i * (iconSize + 24 * scaleFactor);

      if (icon) ctx.drawImage(icon, baseX, rowY, iconSize, iconSize);

      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      const y2kStatColor = ($('.cas-y2k-swatch.active').data('color') || 'purple') === 'blue' ? '#3D608E' : '#7E3D8E';
      ctx.fillStyle = y2kStatColor;
      ctx.font = `400 ${40 * scaleFactor}px "Cubic 11", sans-serif`;

      const labelX = baseX + iconSize + 16 * scaleFactor;
      const textY = rowY + iconSize / 2;
      ctx.fillText(stat.label, labelX, textY);
      const labelWidth = ctx.measureText(stat.label).width;
      ctx.fillText(`${stat.value}${stat.unit || ''}`, labelX + labelWidth + 24 * scaleFactor, textY);
    } else if (isSpaceTime) {
      const spaceTimeSlots = [677, 809, 941, 1073].map(v => v * scaleFactor);
      const rowY = spaceTimeSlots[i];
      if (rowY !== undefined) {
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = activeSpaceTimeColor;
        ctx.font = `400 ${40 * scaleFactor}px "Unbounded Sans", sans-serif`;
        ctx.fillText(stat.label, 205 * scaleFactor, rowY);
        ctx.textAlign = 'right';
        ctx.fillText(`${stat.value}${stat.unit ? ` ${stat.unit}` : ''}`, 673 * scaleFactor, rowY);
      }
    } else if (isIndexTag) {
      const indexTagSlots = [620, 730, 839, 948, 1057].map(v => v * scaleFactor);
      if (indexTagSlots[i] !== undefined) {
        const rowY = indexTagSlots[i] + 24 * scaleFactor;
        ctx.save();
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = activeIndexTagColor;
        ctx.font = `400 ${40 * scaleFactor}px ${getSafeFontStack('TW-Sung')}`;
        const labelMap = {
          'cas-share-start': '初遇时间',
          'cas-share-messages': '聊天对话',
          'cas-share-days': '相伴天数',
          'cas-share-words': '聊天字数',
          'cas-share-size': '回忆大小',
        };
        ctx.fillText(labelMap[stat.id] || stat.label, 174 * scaleFactor, rowY);
        ctx.textAlign = 'right';
        ctx.fillText(`${stat.value}${stat.unit ? ` ${stat.unit}` : ''}`, 682 * scaleFactor, rowY);
        ctx.restore();
      }
    } else if (isPixel) {
      const assetMap = {
        '聊天对话': 'chats',
        '相伴天数': 'days',
        '聊天字数': 'characters',
        '回忆大小': 'size',
      };
      const statImg = pixelAssets[assetMap[stat.label]];
      if (statImg) ctx.drawImage(statImg, boxX, cy, boxW, boxH);

      ctx.textAlign = 'left';
      ctx.fillStyle = '#333333';
      ctx.font = `400 ${30 * scaleFactor}px "Cubic 11", sans-serif`;
      ctx.fillText(stat.label, boxX + 50 * scaleFactor, cy + boxH / 2 + 5 * scaleFactor);

      ctx.textAlign = 'right';
      ctx.fillStyle = '#EFFFFF';
      const valueX = boxX + boxW - 35 * scaleFactor;
      const valueY = cy + boxH / 2 + 5 * scaleFactor;

      if (stat.unit) {
        ctx.font = `400 ${24 * scaleFactor}px "Cubic 11", sans-serif`;
        ctx.fillText(stat.unit, valueX, valueY);
        const unitW = ctx.measureText(stat.unit).width;
        ctx.font = `400 ${28 * scaleFactor}px "Cubic 11", sans-serif`;
        ctx.fillText(stat.value, valueX - unitW - 8 * scaleFactor, valueY);
      } else {
        ctx.font = `400 ${28 * scaleFactor}px "Cubic 11", sans-serif`;
        ctx.fillText(stat.value, valueX, valueY);
      }
    } else {
      ctx.save();
      ctx.shadowColor = shadowColor;
      ctx.shadowBlur = 24 * scaleFactor;
      ctx.shadowOffsetY = 12 * scaleFactor;
      ctx.fillStyle = statBoxColor;
      roundRect(boxX, cy, boxW, boxH, 24 * scaleFactor);
      ctx.restore();

      ctx.textAlign = 'left';
      ctx.fillStyle = statLabelColor;
      ctx.font = `400 ${28 * scaleFactor}px ${baseFontFamily}`;
      ctx.fillText(stat.label, boxX + 32 * scaleFactor, cy + boxH / 2 + 8 * scaleFactor);

      ctx.textAlign = 'right';
      const valueX = boxX + boxW - 32 * scaleFactor;
      if (stat.unit) {
        ctx.save();
        ctx.globalAlpha = 0.7;
        ctx.fillStyle = statLabelColor;
        ctx.font = `400 ${24 * scaleFactor}px ${baseFontFamily}`;
        ctx.fillText(stat.unit, valueX, cy + boxH / 2 + 8 * scaleFactor);
        ctx.restore();
        const unitWidth = ctx.measureText(stat.unit).width;
        ctx.fillStyle = statValueColor;
        ctx.font = `700 ${28 * scaleFactor}px ${baseFontFamily}`;
        ctx.fillText(stat.value, valueX - unitWidth - 8 * scaleFactor, cy + boxH / 2 + 8 * scaleFactor);
      } else {
        ctx.fillStyle = statValueColor;
        ctx.font = `700 ${28 * scaleFactor}px ${baseFontFamily}`;
        ctx.fillText(stat.value, valueX, cy + boxH / 2 + 8 * scaleFactor);
      }
    }
  });

  if (isPixel && pixelAssets.decor) {
    const dw = 120 * scaleFactor;
    const dh = (pixelAssets.decor.height / pixelAssets.decor.width) * dw;
    ctx.drawImage(pixelAssets.decor, 0, height - dh, dw, dh);
  }

  if (shareStyle === 'ins') {
    const footerY = height - footerH;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, footerY, width, footerH);

    const iconY = footerY + 30 * scaleFactor;
    const startX = 32 * scaleFactor;
    const iconGap = 20 * scaleFactor;
    const iconSize = 36 * scaleFactor;

    const drawSvgIcon = (path, x, y) => {
      ctx.save();
      ctx.translate(x, y);
      const p = new Path2D(path);
      ctx.scale(iconSize / 36, iconSize / 36);
      ctx.strokeStyle = '#333333';
      ctx.lineWidth = 3;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.stroke(p);
      ctx.restore();
    };

    drawSvgIcon(insIcons.heart, startX, iconY);
    drawSvgIcon(insIcons.comment, startX + iconSize + iconGap, iconY);
    drawSvgIcon(insIcons.share, startX + (iconSize + iconGap) * 2, iconY);
    drawSvgIcon(insIcons.bookmark, width - startX - iconSize, iconY);
  }

  ctx.restore();
  return canvas.toDataURL('image/png');
}
