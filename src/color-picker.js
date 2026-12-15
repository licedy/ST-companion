// 自定义悬浮高级调色器模块（支持 2D SV 面板、色相条、Alpha 透明度及 Hex/RGBA 双向绑定）

import { getSettings, updateSettings } from './storage.js';

let draggingColorPicker = false;

export function isDraggingColorPicker() {
  return draggingColorPicker;
}

function hsvToRgb(h, s, v) {
  h /= 360;
  s /= 100;
  v /= 100;
  let r = 0, g = 0, b = 0;
  const i = Math.floor(h * 6);
  const f = h * 6 - i;
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const t = v * (1 - (1 - f) * s);
  switch (i % 6) {
    case 0: r = v; g = t; b = p; break;
    case 1: r = q; g = v; b = p; break;
    case 2: r = p; g = v; b = t; break;
    case 3: r = p; g = q; b = v; break;
    case 4: r = t; g = p; b = v; break;
    case 5: r = v; g = p; b = q; break;
  }
  return {
    r: Math.round(r * 255),
    g: Math.round(g * 255),
    b: Math.round(b * 255),
  };
}

function rgbToHsv(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const v = max;
  const d = max - min;
  const s = max === 0 ? 0 : d / max;
  let h = 0;
  if (max !== min) {
    switch (max) {
      case r: h = (g - b) / d + (g < b ? 6 : 0); break;
      case g: h = (b - r) / d + 2; break;
      case b: h = (r - g) / d + 4; break;
    }
    h /= 6;
  }
  return {
    h: Math.round(h * 360),
    s: Math.round(s * 100),
    v: Math.round(v * 100),
  };
}

function rgbToHex(r, g, b) {
  const toHex = x => {
    const hex = Math.round(x).toString(16);
    return hex.length === 1 ? `0${hex}` : hex;
  };
  return `${toHex(r)}${toHex(g)}${toHex(b)}`.toUpperCase();
}

function hexToRgb(hex) {
  hex = String(hex || '').replace(/^#/, '');
  if (hex.length === 3) {
    hex = hex.split('').map(c => c + c).join('');
  }
  if (hex.length !== 6) return null;
  const num = parseInt(hex, 16);
  if (Number.isNaN(num)) return null;
  return {
    r: (num >> 16) & 255,
    g: (num >> 8) & 255,
    b: num & 255,
  };
}

function parseColor(colorStr) {
  colorStr = (colorStr || '#00f0ff').trim().toLowerCase();
  const rgbaMatch = colorStr.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/);
  if (rgbaMatch) {
    return {
      r: parseInt(rgbaMatch[1], 10),
      g: parseInt(rgbaMatch[2], 10),
      b: parseInt(rgbaMatch[3], 10),
      a: rgbaMatch[4] !== undefined ? parseFloat(rgbaMatch[4]) : 1.0,
    };
  }
  let hex = colorStr.replace(/^#/, '');
  if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
  if (hex.length === 8) {
    return {
      r: parseInt(hex.substring(0, 2), 16),
      g: parseInt(hex.substring(2, 4), 16),
      b: parseInt(hex.substring(4, 6), 16),
      a: parseFloat((parseInt(hex.substring(6, 8), 16) / 255).toFixed(2)),
    };
  }
  const rgb = hexToRgb(hex);
  if (rgb) return { ...rgb, a: 1.0 };
  return { r: 0, g: 240, b: 255, a: 1.0 };
}

function setupDrag(selector, onDrag) {
  const el = typeof selector === 'string' ? document.querySelector(selector) : selector;
  if (!el) return;

  function update(e) {
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const touch = e.touches ? e.touches[0] : (e.originalEvent?.touches ? e.originalEvent.touches[0] : null);
    const clientX = touch ? touch.clientX : e.clientX;
    const clientY = touch ? touch.clientY : e.clientY;
    const x = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    onDrag(x, y);
  }

  function onMouseDown(e) {
    e.preventDefault();
    draggingColorPicker = true;
    update(e);
    document.addEventListener('mousemove', update);
    document.addEventListener('mouseup', onMouseUp);
  }
  function onMouseUp() {
    document.removeEventListener('mousemove', update);
    document.removeEventListener('mouseup', onMouseUp);
    setTimeout(() => { draggingColorPicker = false; }, 60);
  }
  function onTouchStart(e) {
    if (e.cancelable) e.preventDefault();
    draggingColorPicker = true;
    update(e);
    document.addEventListener('touchmove', onTouchMove, { passive: false });
    document.addEventListener('touchend', onTouchEnd);
  }
  function onTouchMove(e) {
    if (e.cancelable) e.preventDefault();
    update(e);
  }
  function onTouchEnd() {
    document.removeEventListener('touchmove', onTouchMove);
    document.removeEventListener('touchend', onTouchEnd);
    setTimeout(() => { draggingColorPicker = false; }, 60);
  }

  el.addEventListener('mousedown', onMouseDown);
  el.addEventListener('touchstart', onTouchStart, { passive: false });
}

/**
 * 初始化卡片配色选择器与悬浮调色板，绑定预览重绘回调
 */
export function initColorPickerSystem(onPreviewRegenerate) {
  const $ = window.jQuery;
  let pickerH = 0;
  let pickerS = 100;
  let pickerV = 100;
  let pickerA = 1.0;
  let isUpdating = false;
  let debounceTimer = null;

  function triggerDebouncedPreview() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      if (typeof onPreviewRegenerate === 'function') onPreviewRegenerate();
    }, 100);
  }

  // 恢复已同步保存的配色状态
  const savedColors = getSettings().styleColors || {};
  if (savedColors.pocketSticker) {
    $('#cas-color-selector .cas-color-swatch').removeClass('active')
      .filter(`[data-color="${savedColors.pocketSticker}"]`).addClass('active');
  }
  if (savedColors.y2k) {
    $('#cas-y2k-color-selector .cas-y2k-swatch').removeClass('active')
      .filter(`[data-color="${savedColors.y2k}"]`).addClass('active');
  }
  if (savedColors.spaceTime && savedColors.spaceTime.toLowerCase() !== '#ffffff') {
    const $sw = $('#cas-spacetime-custom-swatch');
    $('#cas-spacetime-color-selector .cas-spacetime-swatch').removeClass('active');
    $sw.addClass('active').css('background-color', savedColors.spaceTime)
      .attr('data-color', savedColors.spaceTime);
  }
  if (savedColors.indexTag && savedColors.indexTag.toLowerCase() !== '#000000') {
    const $sw = $('#cas-indextag-custom-swatch');
    $('#cas-indextag-color-selector .cas-indextag-swatch').removeClass('active');
    $sw.addClass('active').css('background-color', savedColors.indexTag)
      .attr('data-color', savedColors.indexTag);
  }

  function saveStyleColorPatch(key, val) {
    const cur = getSettings().styleColors || {};
    updateSettings({ styleColors: { ...cur, [key]: val } });
  }

  function updatePickerUI(source) {
    if (isUpdating) return;
    isUpdating = true;

    const rgb = hsvToRgb(pickerH, pickerS, pickerV);
    const hex = rgbToHex(rgb.r, rgb.g, rgb.b);
    const pureRgb = hsvToRgb(pickerH, 100, 100);

    $('#cas-picker-sv-panel').css('background-color', `rgb(${pureRgb.r}, ${pureRgb.g}, ${pureRgb.b})`);
    $('#cas-picker-sv-handle').css({ left: `${pickerS}%`, top: `${100 - pickerV}%` });
    $('#cas-picker-hue-handle').css('left', `${(pickerH / 360) * 100}%`);
    $('#cas-picker-alpha-handle').css('left', `${pickerA * 100}%`);
    $('#cas-picker-alpha-gradient').css(
      'background',
      `linear-gradient(to right, transparent, rgb(${rgb.r}, ${rgb.g}, ${rgb.b}))`
    );

    if (source !== 'hex') $('#cas-picker-hex').val(hex);
    if (source !== 'r') $('#cas-picker-r').val(rgb.r);
    if (source !== 'g') $('#cas-picker-g').val(rgb.g);
    if (source !== 'b') $('#cas-picker-b').val(rgb.b);
    if (source !== 'a') $('#cas-picker-a').val(Math.round(pickerA * 100));

    const finalColor = pickerA === 1.0
      ? `#${hex}`
      : `rgba(${rgb.r}, ${rgb.g}, ${rgb.b}, ${pickerA.toFixed(2)})`;

    const $popover = $('#cas-custom-picker-popover');
    const $customSwatch = $popover.data('associated-swatch') || $('#cas-spacetime-custom-swatch');
    if (!$customSwatch.hasClass('active')) {
      $customSwatch.closest('.cas-color-selector').find('.cas-color-swatch').removeClass('active');
      $customSwatch.addClass('active');
    }
    $customSwatch.css('background-color', finalColor).attr('data-color', finalColor).data('color', finalColor);

    const isIndexTag = $customSwatch.attr('id') === 'cas-indextag-custom-swatch';
    $(isIndexTag ? '#cas-indextag-color-picker' : '#cas-spacetime-color-picker').val(`#${hex}`);
    saveStyleColorPatch(isIndexTag ? 'indexTag' : 'spaceTime', finalColor);

    isUpdating = false;
    triggerDebouncedPreview();
  }

  function initPickerFromColor(colorStr) {
    const color = parseColor(colorStr);
    const hsv = rgbToHsv(color.r, color.g, color.b);
    pickerH = hsv.h;
    pickerS = hsv.s;
    pickerV = hsv.v;
    pickerA = color.a;
    updatePickerUI();
  }

  function positionPopover() {
    const $popover = $('#cas-custom-picker-popover');
    const $swatch = $popover.data('associated-swatch') || $('#cas-spacetime-custom-swatch');
    if (!$swatch.length || !$popover.length || !$popover.is(':visible')) return;

    const rect = $swatch[0].getBoundingClientRect();
    const popW = $popover.outerWidth() || 280;
    const popH = $popover.outerHeight() || 260;

    let top = rect.bottom + 8;
    let left = rect.left + rect.width / 2 - popW / 2;

    if (left < 10) left = 10;
    else if (left + popW > window.innerWidth - 10) left = window.innerWidth - popW - 10;

    if (top + popH > window.innerHeight - 10) {
      const above = rect.top - popH - 8;
      if (above > 10) top = above;
    }
    $popover.css({ top: `${top}px`, left: `${left}px` });
  }

  // 预设色块点击
  $('.cas-color-swatch').on('click', function (e) {
    const id = $(this).attr('id');
    if (id === 'cas-spacetime-custom-swatch' || id === 'cas-indextag-custom-swatch') return;
    e.stopPropagation();

    $('#cas-custom-picker-popover').fadeOut(150);
    if ($(this).hasClass('active')) return;

    const $parent = $(this).closest('.cas-color-selector');
    $parent.find('.cas-color-swatch').removeClass('active');
    $(this).addClass('active');

    const styleType = $parent.attr('data-style');
    const colorVal = $(this).attr('data-color');
    if (styleType === 'pocket-sticker') saveStyleColorPatch('pocketSticker', colorVal);
    else if (styleType === 'nostalgic-y2k') saveStyleColorPatch('y2k', colorVal);
    else if (styleType === 'space-time') saveStyleColorPatch('spaceTime', colorVal);
    else if (styleType === 'index-tag') saveStyleColorPatch('indexTag', colorVal);

    if (typeof onPreviewRegenerate === 'function') onPreviewRegenerate();
  });

  // 自定义笔形色块点击唤出悬浮调色板
  $('.cas-custom-color-swatch').on('click', function (e) {
    e.stopPropagation();
    const $popover = $('#cas-custom-picker-popover');
    const $swatch = $(this);
    const prevId = $popover.data('associated-swatch-id');
    $popover.data('associated-swatch', $swatch);

    if (!$swatch.hasClass('active')) {
      $swatch.closest('.cas-color-selector').find('.cas-color-swatch').removeClass('active');
      $swatch.addClass('active');
    }

    if ($popover.is(':visible') && prevId === $swatch.attr('id')) {
      $popover.fadeOut(150);
    } else {
      $popover.data('associated-swatch-id', $swatch.attr('id'));
      const defColor = $swatch.attr('id') === 'cas-indextag-custom-swatch' ? '#333333' : '#00f0ff';
      const curColor = $swatch.attr('data-color') || defColor;
      initPickerFromColor(curColor);
      $popover.fadeIn(150, positionPopover);
    }
  });

  setupDrag('#cas-picker-sv-panel', (x, y) => {
    pickerS = Math.round(x * 100);
    pickerV = Math.round((1 - y) * 100);
    updatePickerUI();
  });
  setupDrag('#cas-picker-hue-panel', (x) => {
    pickerH = Math.round(x * 360) % 360;
    updatePickerUI();
  });
  setupDrag('#cas-picker-alpha-panel', (x) => {
    pickerA = parseFloat(x.toFixed(2));
    updatePickerUI();
  });

  $('#cas-picker-hex').on('input', function () {
    let val = $(this).val().trim().replace(/^#/, '');
    if (val.length === 3) val = val.split('').map(c => c + c).join('');
    if (val.length === 6) {
      const rgb = hexToRgb(val);
      if (rgb) {
        const hsv = rgbToHsv(rgb.r, rgb.g, rgb.b);
        pickerH = hsv.h; pickerS = hsv.s; pickerV = hsv.v;
        updatePickerUI('hex');
      }
    }
  });

  $('#cas-picker-r, #cas-picker-g, #cas-picker-b').on('input', function () {
    const r = Math.max(0, Math.min(255, parseInt($('#cas-picker-r').val(), 10) || 0));
    const g = Math.max(0, Math.min(255, parseInt($('#cas-picker-g').val(), 10) || 0));
    const b = Math.max(0, Math.min(255, parseInt($('#cas-picker-b').val(), 10) || 0));
    const src = $(this).attr('id').replace('cas-picker-', '');
    $(this).val(src === 'r' ? r : (src === 'g' ? g : b));
    const hsv = rgbToHsv(r, g, b);
    pickerH = hsv.h; pickerS = hsv.s; pickerV = hsv.v;
    updatePickerUI(src);
  });

  $('#cas-picker-a').on('input', function () {
    let aVal = parseInt($(this).val(), 10);
    if (Number.isNaN(aVal)) aVal = 100;
    aVal = Math.max(0, Math.min(100, aVal));
    pickerA = parseFloat((aVal / 100).toFixed(2));
    updatePickerUI('a');
  });

  $('#cas-custom-picker-popover').on('mousedown click touchstart', e => e.stopPropagation());
  $('#cas-preview-modal > .cas-preview-modal-content').on('scroll', positionPopover);
  $(window).on('resize.cas_picker', positionPopover);

  const closePopoverOutside = (e) => {
    if (draggingColorPicker) return;
    const $pop = $('#cas-custom-picker-popover');
    if (
      $pop.is(':visible') &&
      !$(e.target).closest('#cas-custom-picker-popover').length &&
      !$(e.target).closest('.cas-custom-color-swatch').length
    ) {
      $pop.fadeOut(150);
    }
  };
  $(document).on('click.cas_picker', closePopoverOutside);
  $('#cas-preview-modal').on('click', closePopoverOutside);
}

export function syncColorSelectorVisibility(style) {
  const $ = window.jQuery;
  $('#cas-color-selector').toggle(style === 'pocket-sticker');
  $('#cas-y2k-color-selector').toggle(style === 'nostalgic-y2k');
  $('#cas-spacetime-color-selector').toggle(style === 'space-time');
  $('#cas-indextag-color-selector').toggle(style === 'index-tag');
}
