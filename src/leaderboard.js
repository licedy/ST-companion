// 全局陪伴排行榜模块（流式加载、随时可中断关闭、Top 5 排行榜长图渲染）

import { scanGlobalLeaderboard, cancelScopedScan } from './scanner.js';
import { escapeHtml } from './date-utils.js';

export function renderGlobalLeaderboardList(dataList, tab) {
  const $ = window.jQuery;
  const $list = $('#cas-global-list');
  const $shareBtn = $('#cas-global-share-btn');
  $list.empty().scrollTop(0);

  if (!dataList || dataList.length === 0) {
    $list.html('<div style="text-align: center; padding: 40px; opacity: 0.6;">暂无陪伴数据</div>');
    $shareBtn.addClass('disabled').attr('title', '数据不足，无法生成排行榜');
    return;
  }

  if (dataList.length <= 1) {
    $shareBtn.addClass('disabled').attr('title', '数据不足，无法生成排行榜');
  } else {
    $shareBtn.removeClass('disabled').removeAttr('title');
  }

  dataList.sort((a, b) => {
    if (tab === 'messages') return b.messages - a.messages;
    if (tab === 'days') return b.days - a.days;
    if (tab === 'size') return b.sizeRaw - a.sizeRaw;
    return 0;
  });

  const htmlFragments = dataList.map((stat, index) => {
    const topClass = index < 3 ? `top-${index + 1}` : '';
    let valueHtml = '';
    let descHtml = '';

    if (tab === 'messages') {
      valueHtml = `${stat.messages} <span style="font-size: 0.8em; opacity: 0.7;">条</span>`;
      descHtml = `陪伴 ${stat.days} 天`;
    } else if (tab === 'days') {
      valueHtml = `${stat.days} <span style="font-size: 0.8em; opacity: 0.7;">天</span>`;
      let firstMeetStr = '未知';
      if (stat.firstTimeRaw) {
        const dt = new Date(stat.firstTimeRaw);
        if (!Number.isNaN(dt.getTime())) {
          firstMeetStr = `${dt.getFullYear()}.${String(dt.getMonth() + 1).padStart(2, '0')}.${String(dt.getDate()).padStart(2, '0')}`;
        }
      }
      descHtml = `初遇 ${firstMeetStr}`;
    } else if (tab === 'size') {
      const parts = String(stat.formattedSize || '0 B').split(' ');
      valueHtml = `${parts[0] || '0'} <span style="font-size: 0.8em; opacity: 0.7;">${parts[1] || 'B'}</span>`;
      descHtml = `${stat.messages} 条对话`;
    }

    const avatarHtml = stat.deleted
      ? '<div class="cas-rank-avatar cas-rank-avatar-deleted" title="角色卡已删除"><i class="fa-solid fa-ghost"></i></div>'
      : `<img class="cas-rank-avatar" src="${escapeHtml(stat.avatar)}" onerror="this.src='../img/char-default.png'" />`;

    return `
      <div class="cas-rank-item ${topClass}">
        <div class="cas-rank-number">${index + 1}</div>
        ${avatarHtml}
        <div class="cas-rank-info">
          <div class="cas-rank-name">${escapeHtml(stat.name)}</div>
          <div class="cas-rank-desc">${descHtml}</div>
        </div>
        <div class="cas-rank-value">${valueHtml}</div>
      </div>
    `;
  });

  $list.html(htmlFragments.join(''));
}

export async function generateGlobalShareImage(dataList, tab) {
  if (!dataList || dataList.length === 0) return null;
  if (document.fonts?.ready) await document.fonts.ready;

  const sampleEl = document.querySelector('.cas-global-title') || document.body;
  const baseFontFamily = getComputedStyle(sampleEl).fontFamily || '"LXGW Neo XiHei", "PingFang SC", sans-serif';

  const sorted = dataList.slice().sort((a, b) => {
    if (tab === 'messages') return b.messages - a.messages;
    if (tab === 'days') return b.days - a.days;
    if (tab === 'size') return b.sizeRaw - a.sizeRaw;
    return 0;
  });
  const topList = sorted.slice(0, 5);

  const scaleFactor = 2;
  const baseWidth = 500;
  const headerHeight = 90;
  const itemHeight = 82;
  const spacing = 12;
  const padding = 24;
  const baseHeight = headerHeight + topList.length * (itemHeight + spacing) + padding;

  const width = baseWidth * scaleFactor;
  const height = baseHeight * scaleFactor;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  const modalEl = document.querySelector('.cas-global-modal-content');
  const computedStyles = modalEl ? getComputedStyle(modalEl) : null;
  const modalBg = computedStyles ? computedStyles.backgroundColor : 'rgba(0,0,0,0.8)';
  const textColor = computedStyles ? computedStyles.color : '#FFFFFF';

  const bodyBg = getComputedStyle(document.body).backgroundColor || '#2A2D34';
  ctx.fillStyle = bodyBg;
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = modalBg;
  ctx.fillRect(0, 0, width, height);

  let tabName = '对话总数';
  if (tab === 'days') tabName = '相伴天数';
  if (tab === 'size') tabName = '回忆大小';

  const iconEl = document.querySelector('.cas-global-title-icon');
  const iconColor = iconEl ? getComputedStyle(iconEl).color : textColor;

  ctx.fillStyle = iconColor;
  ctx.font = `900 ${24 * scaleFactor}px "Font Awesome 6 Free", "Font Awesome 5 Free", "FontAwesome"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText('\uf521', padding * scaleFactor, padding * scaleFactor + 25 * scaleFactor);

  ctx.fillStyle = textColor;
  ctx.font = `bold ${26 * scaleFactor}px ${baseFontFamily}`;
  ctx.fillText(tabName, padding * scaleFactor + 34 * scaleFactor, padding * scaleFactor + 25 * scaleFactor);

  function drawRoundedRect(x, y, w, h, r, fillStyle) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.arcTo(x + w, y, x + w, y + r, r);
    ctx.lineTo(x + w, y + h - r);
    ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
    ctx.lineTo(x + r, y + h);
    ctx.arcTo(x, y + h, x, y + h - r, r);
    ctx.lineTo(x, y + r);
    ctx.arcTo(x, y, x + r, y, r);
    ctx.closePath();
    if (fillStyle) {
      ctx.fillStyle = fillStyle;
      ctx.fill();
    }
  }

  const avatars = await Promise.all(topList.map(stat => new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'Anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => {
      const defImg = new Image();
      defImg.src = '../img/char-default.png';
      defImg.onload = () => resolve(defImg);
      defImg.onerror = () => resolve(null);
    };
    img.src = stat.avatar || '../img/char-default.png';
  })));

  let currentY = headerHeight * scaleFactor;

  topList.forEach((stat, index) => {
    const itemX = padding * scaleFactor;
    const itemY = currentY;
    const itemW = width - padding * 2 * scaleFactor;
    const itemH = itemHeight * scaleFactor;

    let itemBg = 'rgba(128, 128, 128, 0.08)';
    const rankExample = document.querySelector('.cas-rank-item');
    if (rankExample) itemBg = getComputedStyle(rankExample).backgroundColor;

    drawRoundedRect(itemX, itemY, itemW, itemH, 16 * scaleFactor, itemBg);

    if (index < 3) {
      let gradColor = 'rgba(245, 166, 35, 0.08)';
      if (index === 1) gradColor = 'rgba(155, 155, 155, 0.08)';
      if (index === 2) gradColor = 'rgba(192, 124, 65, 0.08)';

      ctx.save();
      const sideGrad = ctx.createLinearGradient(itemX, itemY, itemX + itemW, itemY);
      sideGrad.addColorStop(0, gradColor);
      sideGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      drawRoundedRect(itemX, itemY, itemW, itemH, 16 * scaleFactor, null);
      ctx.clip();
      ctx.fillStyle = sideGrad;
      ctx.fillRect(itemX, itemY, itemW, itemH);
      ctx.restore();
    }

    const badgeSize = 34 * scaleFactor;
    const badgeX = itemX + 14 * scaleFactor;
    const badgeY = itemY + (itemH - badgeSize) / 2;
    let badgeFontSize = 20;
    let badgeOffsetX = 0;

    if (index < 3) {
      const grad = ctx.createLinearGradient(badgeX, badgeY, badgeX + badgeSize, badgeY + badgeSize);
      if (index === 0) {
        grad.addColorStop(0, '#FFE169'); grad.addColorStop(1, '#F5A623'); badgeFontSize = 22;
      } else if (index === 1) {
        grad.addColorStop(0, '#E2E2E2'); grad.addColorStop(1, '#9B9B9B');
      } else {
        grad.addColorStop(0, '#F5C695'); grad.addColorStop(1, '#C07C41');
      }
      ctx.beginPath();
      ctx.arc(badgeX + badgeSize / 2, badgeY + badgeSize / 2, badgeSize / 2, 0, Math.PI * 2);
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.fillStyle = '#FFFFFF';
      ctx.globalAlpha = 1.0;
    } else {
      ctx.fillStyle = textColor;
      ctx.globalAlpha = 0.5;
      badgeOffsetX = -2 * scaleFactor;
    }

    ctx.font = `bold ${badgeFontSize * scaleFactor}px ${baseFontFamily}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(String(index + 1), badgeX + badgeSize / 2 + badgeOffsetX, badgeY + badgeSize / 2 + scaleFactor);
    ctx.globalAlpha = 1.0;

    const avatarSize = 54 * scaleFactor;
    const avatarX = badgeX + badgeSize + 16 * scaleFactor;
    const avatarY = itemY + (itemH - avatarSize) / 2;
    const img = avatars[index];

    if (img) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(avatarX + avatarSize / 2, avatarY + avatarSize / 2, avatarSize / 2, 0, Math.PI * 2);
      ctx.clip();
      let drawW = avatarSize, drawH = avatarSize, offsetX = 0, offsetY = 0;
      if (img.width > 0 && img.height > 0) {
        const aspect = img.width / img.height;
        if (aspect > 1) { drawW = avatarSize * aspect; offsetX = -(drawW - avatarSize) / 2; }
        else { drawH = avatarSize / aspect; offsetY = -(drawH - avatarSize) / 2; }
      }
      ctx.drawImage(img, avatarX + offsetX, avatarY + offsetY, drawW, drawH);
      ctx.restore();
    }

    let valueStr = '', descStr = '', unitStr = '';
    if (tab === 'messages') {
      valueStr = String(stat.messages); unitStr = '条'; descStr = `陪伴 ${stat.days} 天`;
    } else if (tab === 'days') {
      valueStr = String(stat.days); unitStr = '天';
      let firstMeetStr = '未知';
      if (stat.firstTimeRaw) {
        const dt = new Date(stat.firstTimeRaw);
        if (!Number.isNaN(dt.getTime())) {
          firstMeetStr = `${dt.getFullYear()}.${String(dt.getMonth() + 1).padStart(2, '0')}.${String(dt.getDate()).padStart(2, '0')}`;
        }
      }
      descStr = `初遇 ${firstMeetStr}`;
    } else if (tab === 'size') {
      const sp = String(stat.formattedSize || '0 B').split(' ');
      valueStr = sp[0] || '0'; unitStr = sp[1] || 'B'; descStr = `${stat.messages} 条对话`;
    }

    const textX = avatarX + avatarSize + 16 * scaleFactor;
    ctx.fillStyle = textColor;
    ctx.font = `bold ${21 * scaleFactor}px ${baseFontFamily}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(stat.name, textX, itemY + itemH / 2 - 6 * scaleFactor);

    ctx.globalAlpha = 0.6;
    ctx.font = `400 ${16.5 * scaleFactor}px ${baseFontFamily}`;
    ctx.fillText(descStr, textX, itemY + itemH / 2 + 16 * scaleFactor);

    const rightPad = itemW - 16 * scaleFactor;
    ctx.font = `400 ${16 * scaleFactor}px ${baseFontFamily}`;
    ctx.textAlign = 'right';
    ctx.fillText(unitStr, itemX + rightPad, itemY + itemH / 2 + 6 * scaleFactor);
    ctx.globalAlpha = 1.0;

    const unitWidth = ctx.measureText(unitStr).width;
    ctx.font = `bold ${21 * scaleFactor}px ${baseFontFamily}`;
    ctx.fillText(valueStr, itemX + rightPad - unitWidth - 4 * scaleFactor, itemY + itemH / 2 + 6 * scaleFactor);

    currentY += (itemHeight + spacing) * scaleFactor;
  });

  return { dataUrl: canvas.toDataURL('image/png'), filename: `陪伴排行_${tabName}.png` };
}

/**
 * 绑定全局排行榜弹窗交互事件
 */
export function bindGlobalLeaderboardEvents(showPreviewCallback) {
  const $ = window.jQuery;

  function closeGlobalModal() {
    cancelScopedScan('leaderboard');
    $('body').removeClass('cas-no-scroll');
    $('#cas-global-modal').removeClass('cas-modal-visible').hide();
  }

  $(document).on('click', '#cas-global-stats', async function () {
    const $modal = $('#cas-global-modal');
    const $spinner = $('#cas-global-spinner');
    const $list = $('#cas-global-list');

    $('.cas-tab').removeClass('active');
    $('.cas-tab[data-tab="messages"]').addClass('active');
    $list.empty();

    $('#cas-global-progress-text').text('正在读取回忆...');
    $('#cas-global-progress-bar').css('width', '0%');
    $spinner.show();
    $modal.addClass('cas-modal-visible').show();
    $('body').addClass('cas-no-scroll');

    try {
      const statsData = await scanGlobalLeaderboard((done, total) => {
        const pct = Math.round((done / Math.max(1, total)) * 100);
        $('#cas-global-progress-text').text(`正在读取回忆... (${done}/${total})`);
        $('#cas-global-progress-bar').css('width', `${pct}%`);
      });

      if (!$modal.hasClass('cas-modal-visible')) return;
      $modal.data('tempStatsData', statsData);
      $spinner.hide();
      renderGlobalLeaderboardList(statsData, 'messages');
    } catch (err) {
      if (err?.name === 'AbortError') return;
      $spinner.hide();
      $list.html('<div style="text-align: center; padding: 32px; opacity: 0.7;">读取过程中断，请点击重试</div>');
    }
  });

  $('#cas-global-stop-btn').on('click', () => {
    cancelScopedScan('leaderboard');
    $('#cas-global-spinner').hide();
    $('#cas-global-list').html('<div style="text-align: center; padding: 32px; opacity: 0.7;">已停止读取</div>');
  });

  $('#cas-global-modal').on('click', '.cas-tab', function () {
    if ($(this).hasClass('active')) return;
    $('.cas-tab').removeClass('active');
    $(this).addClass('active');
    const targetTab = $(this).data('tab');
    const statsData = $('#cas-global-modal').data('tempStatsData');
    if (statsData) renderGlobalLeaderboardList(statsData, targetTab);
  });

  $('#cas-global-modal').on('click', '#cas-global-share-btn', async function () {
    const $btn = $(this);
    if ($btn.hasClass('loading') || $btn.hasClass('disabled')) return;
    const targetTab = $('.cas-tab.active').data('tab');
    const statsData = $('#cas-global-modal').data('tempStatsData');
    if (!statsData || !statsData.length) return;

    $btn.addClass('loading').css('opacity', '0.5');
    try {
      const result = await generateGlobalShareImage(statsData, targetTab);
      if (result && typeof showPreviewCallback === 'function') {
        showPreviewCallback(result.dataUrl, result.filename, true);
      }
    } catch (err) {
      console.error('[CompanionAssistant] Failed to generate global rank card:', err);
    } finally {
      $btn.removeClass('loading').css('opacity', '');
    }
  });

  $('#cas-global-close').on('click', closeGlobalModal);
  $('#cas-global-modal').on('click', function (e) {
    if (e.target === this) closeGlobalModal();
  });
}
