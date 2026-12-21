// 全局陪伴排行榜模块（0ms 持久化缓存秒开、仅对变更角色后台静默增量同步、一键实时去重切换、Top 5 排行榜长图渲染）

import {
  syncHostThemeVars,
  getHostThemeSnapshot,
} from './tauri-bridge.js';
import {
  getSettings,
  isDedupEnabled,
  updateSettings,
  ensureLocalCacheMirrorHydrated,
} from './storage.js';
import {
  scanGlobalLeaderboard,
  getCachedLeaderboardInstant,
  getLeaderboardCacheStatus,
  cancelScopedScan,
  isScanActive,
  attachScanListeners,
} from './scanner.js';
import { escapeHtml } from './date-utils.js';

function formatRankWordsParts(words) {
  const w = Number.isFinite(Number(words)) ? Math.max(0, Math.round(Number(words))) : 0;
  if (w >= 10000) {
    const val = (w / 10000).toFixed(w >= 100000 ? 1 : 2);
    return { value: val, unit: '万字' };
  }
  return { value: String(w), unit: '字' };
}

export function renderGlobalLeaderboardList(dataList, tab, preserveScroll = false) {
  const $ = window.jQuery;
  const $list = $('#cas-global-list');
  const $shareBtn = $('#cas-global-share-btn');
  const prevScroll = preserveScroll ? ($list.scrollTop() || 0) : 0;

  if (!dataList || dataList.length === 0) {
    $list.html('<div class="cas-global-empty">暂无有效陪伴数据</div>');
    $shareBtn.addClass('disabled').attr('title', '数据不足，无法生成排行榜');
    return;
  }

  if (dataList.length <= 1) {
    $shareBtn.addClass('disabled').attr('title', '至少需要 2 位角色才可生成排行榜长图');
  } else {
    $shareBtn.removeClass('disabled').attr('title', '生成排行榜分享长图');
  }

  const sorted = dataList.slice().sort((a, b) => {
    if (tab === 'messages') return b.messages - a.messages || b.days - a.days;
    if (tab === 'days') return b.days - a.days || b.messages - a.messages;
    if (tab === 'words' || tab === 'size') return (b.words || 0) - (a.words || 0) || b.messages - a.messages;
    return 0;
  });

  const htmlFragments = sorted.map((stat, index) => {
    const topClass = index < 3 ? `top-${index + 1}` : '';
    let valueHtml = '';
    let descHtml = '';

    if (tab === 'messages') {
      valueHtml = `${stat.messages} <span class="cas-rank-unit">条</span>`;
      descHtml = `陪伴 ${stat.days} 天`;
    } else if (tab === 'days') {
      valueHtml = `${stat.days} <span class="cas-rank-unit">天</span>`;
      let firstMeetStr = '未知';
      if (stat.firstTimeRaw) {
        const dt = new Date(stat.firstTimeRaw);
        if (!Number.isNaN(dt.getTime())) {
          firstMeetStr = `${dt.getFullYear()}.${String(dt.getMonth() + 1).padStart(2, '0')}.${String(dt.getDate()).padStart(2, '0')}`;
        }
      }
      descHtml = `初遇 ${firstMeetStr}`;
    } else if (tab === 'words' || tab === 'size') {
      const wp = formatRankWordsParts(stat.words);
      valueHtml = `${wp.value} <span class="cas-rank-unit">${wp.unit}</span>`;
      descHtml = `${stat.messages} 条对话`;
    }

    const avatarHtml = stat.deleted
      ? '<div class="cas-rank-avatar cas-rank-avatar-deleted" title="角色卡已删除"><i class="fa-solid fa-ghost"></i></div>'
      : `<img class="cas-rank-avatar" src="${escapeHtml(stat.avatar)}" onerror="this.src='../img/char-default.png'" />`;

    return `
      <div class="cas-rank-item cas-rank-item-clickable ${topClass}" data-avatar-key="${escapeHtml(stat.avatarKey || '')}" data-deleted="${stat.deleted ? '1' : '0'}" title="点击查看「${escapeHtml(stat.name)}」的相伴足迹">
        <div class="cas-rank-number">${index + 1}</div>
        ${avatarHtml}
        <div class="cas-rank-info">
          <div class="cas-rank-name">${escapeHtml(stat.name)}</div>
          <div class="cas-rank-desc">${descHtml}</div>
        </div>
        <div class="cas-rank-value">${valueHtml}</div>
        <i class="fa-solid fa-chevron-right cas-rank-chevron" aria-hidden="true"></i>
      </div>
    `;
  });

  $list.html(htmlFragments.join(''));
  $list.scrollTop(preserveScroll ? prevScroll : 0);
}

export async function generateGlobalShareImage(dataList, tab) {
  if (!dataList || dataList.length === 0) return null;
  if (document.fonts?.ready) await document.fonts.ready;

  syncHostThemeVars();
  const themeSnap = getHostThemeSnapshot();
  const settings = getSettings();
  const isDedup = isDedupEnabled(settings);

  const sampleEl = document.querySelector('.cas-global-title') || document.body;
  const baseFontFamily = getComputedStyle(sampleEl).fontFamily || '"LXGW Neo XiHei", "PingFang SC", sans-serif';

  const sorted = dataList.slice().sort((a, b) => {
    if (tab === 'messages') return b.messages - a.messages || b.days - a.days;
    if (tab === 'days') return b.days - a.days || b.messages - a.messages;
    if (tab === 'words' || tab === 'size') return (b.words || 0) - (a.words || 0) || b.messages - a.messages;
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

  // 使用 100% 不透明的主题合成底色，彻底避免导出半透明发灰/透底
  const modalBg = themeSnap.modalBg || '#f4f0f2';
  const cardBg = themeSnap.cardBg || '#ffffff';
  const textColor = themeSnap.textColor || '#3a3538';
  const accentColor = themeSnap.accentColor || '#cf94ae';

  ctx.fillStyle = modalBg;
  ctx.fillRect(0, 0, width, height);

  let tabName = '对话总数';
  if (tab === 'days') tabName = '相伴天数';
  if (tab === 'words' || tab === 'size') tabName = '字数统计';

  ctx.fillStyle = accentColor;
  ctx.font = `900 ${23 * scaleFactor}px "Font Awesome 6 Free", "Font Awesome 5 Free", "FontAwesome"`;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText('\uf521', padding * scaleFactor, padding * scaleFactor + 25 * scaleFactor);

  ctx.fillStyle = textColor;
  ctx.font = `bold ${25 * scaleFactor}px ${baseFontFamily}`;
  ctx.fillText(tabName, padding * scaleFactor + 34 * scaleFactor, padding * scaleFactor + 25 * scaleFactor);

  if (isDedup) {
    ctx.save();
    ctx.globalAlpha = 0.6;
    ctx.font = `500 ${13 * scaleFactor}px ${baseFontFamily}`;
    ctx.textAlign = 'right';
    ctx.fillText('已开启去重统计', width - padding * scaleFactor, padding * scaleFactor + 25 * scaleFactor);
    ctx.restore();
  }

  function drawRoundedRect(x, y, w, h, r, fillStyle, strokeStyle = null) {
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
    if (strokeStyle) {
      ctx.strokeStyle = strokeStyle;
      ctx.lineWidth = scaleFactor;
      ctx.stroke();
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
  const itemBorder = themeSnap.isLight ? 'rgba(60, 48, 55, 0.08)' : 'rgba(255, 255, 255, 0.1)';

  topList.forEach((stat, index) => {
    const itemX = padding * scaleFactor;
    const itemY = currentY;
    const itemW = width - padding * 2 * scaleFactor;
    const itemH = itemHeight * scaleFactor;

    drawRoundedRect(itemX, itemY, itemW, itemH, 14 * scaleFactor, cardBg, itemBorder);

    if (index < 3) {
      let gradColor = 'rgba(245, 166, 35, 0.10)';
      if (index === 1) gradColor = 'rgba(155, 155, 155, 0.10)';
      if (index === 2) gradColor = 'rgba(192, 124, 65, 0.10)';

      ctx.save();
      const sideGrad = ctx.createLinearGradient(itemX, itemY, itemX + itemW * 0.65, itemY);
      sideGrad.addColorStop(0, gradColor);
      sideGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      drawRoundedRect(itemX, itemY, itemW, itemH, 14 * scaleFactor, null);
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
    } else if (tab === 'words' || tab === 'size') {
      const wp = formatRankWordsParts(stat.words);
      valueStr = wp.value; unitStr = wp.unit; descStr = `${stat.messages} 条对话`;
    }

    const textX = avatarX + avatarSize + 16 * scaleFactor;
    ctx.fillStyle = textColor;
    ctx.font = `bold ${20 * scaleFactor}px ${baseFontFamily}`;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(stat.name, textX, itemY + itemH / 2 - 5 * scaleFactor);

    ctx.globalAlpha = 0.58;
    ctx.font = `400 ${15.5 * scaleFactor}px ${baseFontFamily}`;
    ctx.fillText(descStr, textX, itemY + itemH / 2 + 16 * scaleFactor);

    const rightPad = itemW - 16 * scaleFactor;
    ctx.font = `400 ${15 * scaleFactor}px ${baseFontFamily}`;
    ctx.textAlign = 'right';
    ctx.fillText(unitStr, itemX + rightPad, itemY + itemH / 2 + 6 * scaleFactor);
    ctx.globalAlpha = 1.0;

    const unitWidth = ctx.measureText(unitStr).width;
    ctx.fillStyle = themeSnap.accentTextColor || accentColor;
    ctx.font = `bold ${21 * scaleFactor}px ${baseFontFamily}`;
    ctx.fillText(valueStr, itemX + rightPad - unitWidth - 4 * scaleFactor, itemY + itemH / 2 + 6 * scaleFactor);

    currentY += (itemHeight + spacing) * scaleFactor;
  });

  return { dataUrl: canvas.toDataURL('image/png'), filename: `陪伴排行_${tabName}.png` };
}

/**
 * 绑定全局排行榜弹窗交互事件
 */
export function bindGlobalLeaderboardEvents(showPreviewCallback, onSettingsSync = null, onSelectCharacter = null, onOpenGallery = null) {
  const $ = window.jQuery;

  function getActiveTab() {
    return $('.cas-tab.active').data('tab') || 'messages';
  }

  function syncDedupCheckboxUI() {
    const active = isDedupEnabled(getSettings());
    $('#cas-global-dedup-chk').prop('checked', active);
    $('.cas-global-dedup-pill').toggleClass('is-checked', active);
  }

  function closeGlobalModal() {
    // 关闭弹窗时不掐断正在后台收尾的建库任务（解绑 UI 回调让其静默跑完，下次点开直接秒开；仅点击“暂停”按钮时才中断）
    attachScanListeners('leaderboard', {});
    $('#cas-global-sync-bar').hide();
    $('#cas-global-refresh-btn').removeClass('is-spinning');
    $('body').removeClass('cas-no-scroll');
    $('#cas-global-modal').removeClass('cas-modal-visible').hide();
  }

  /**
   * 执行排行榜加载：
   * - forceFull = false（日常打开）：若已有缓存立即 0ms 秒开列表，后台仅对有变动的角色增量校准！
   * - forceFull = true（手动点右上角刷新）：强制重新校验全库角色元数据
   */
  async function loadLeaderboardData(forceFull = false) {
    await ensureLocalCacheMirrorHydrated();
    const $modal = $('#cas-global-modal');
    const $spinner = $('#cas-global-spinner');
    const $syncBar = $('#cas-global-sync-bar');
    const $syncText = $('#cas-global-sync-text');
    const $list = $('#cas-global-list');
    const $refreshBtn = $('#cas-global-refresh-btn');

    const status = getLeaderboardCacheStatus();
    const canInstantOpen = !forceFull && status.hasAnyCache;

    if (canInstantOpen) {
      // 0ms 秒开已有缓存！绝不弹出全屏遮挡转圈
      const cachedList = getCachedLeaderboardInstant();
      $spinner.hide();
      $modal.data('tempStatsData', cachedList);
      renderGlobalLeaderboardList(cachedList, getActiveTab(), false);

      // 若全库均未变动，无需发任何请求
      if (status.staleOrPending === 0) {
        $syncBar.hide();
        return;
      }

      // 仅有未建库或新增角色需后台增量校验（显示真实已完成数与当前角色存档进度，关窗后后台自动续跑不重来）
      const needVisibleBar = status.pendingChars > 2 || isScanActive('leaderboard');
      $refreshBtn.addClass('is-spinning');
      if (needVisibleBar) {
        $syncText.text(`正在后台补齐未索引角色 (${status.cachedChars}/${status.totalChars})...`);
        $syncBar.show();
      } else {
        $syncBar.hide();
      }

      try {
        const freshData = await scanGlobalLeaderboard({
          forceRefresh: false,
          onProgress: (done, total, _dirty, detail = '') => {
            if (!$modal.hasClass('cas-modal-visible')) return;
            if (needVisibleBar || detail) {
              const suffix = detail ? ` · ${detail}` : '';
              $syncText.text(`正在后台补齐未索引角色 (${done}/${total}${suffix})...`);
              $syncBar.show();
            }
          },
          onBatchUpdated: (liveList) => {
            if (!$modal.hasClass('cas-modal-visible')) return;
            $modal.data('tempStatsData', liveList);
            renderGlobalLeaderboardList(liveList, getActiveTab(), true);
          },
        });
        if (!$modal.hasClass('cas-modal-visible')) return;
        $modal.data('tempStatsData', freshData);
        renderGlobalLeaderboardList(freshData, getActiveTab(), true);
      } catch (err) {
        if (err?.name !== 'AbortError') {
          console.warn('[CompanionAssistant] Incremental leaderboard sync warning:', err);
        }
      } finally {
        if ($modal.hasClass('cas-modal-visible')) {
          $syncBar.hide();
          $refreshBtn.removeClass('is-spinning');
        }
      }
      return;
    }

    // 首次无缓存建立索引，或用户手动点击右上角全量刷新
    $syncBar.hide();
    $list.empty();
    $('#cas-global-progress-text').text(forceFull ? '正在重新校验全库角色...' : '首次建立排行缓存（完成后跨端同步秒开）...');
    $('#cas-global-progress-bar').css('width', '2%');
    $spinner.show();
    $refreshBtn.addClass('is-spinning');

    try {
      const statsData = await scanGlobalLeaderboard({
        forceRefresh: forceFull,
        onProgress: (done, total, _dirty, detail = '') => {
          if (!$modal.hasClass('cas-modal-visible')) return;
          const pct = Math.round((done / Math.max(1, total)) * 100);
          const prefix = forceFull ? '正在重新校验' : '首次建立缓存';
          const suffix = detail ? ` · ${detail}` : '';
          $('#cas-global-progress-text').text(`${prefix} (${done}/${total}${suffix})...`);
          $('#cas-global-progress-bar').css('width', `${pct}%`);
        },
        onBatchUpdated: (liveList) => {
          if (!$modal.hasClass('cas-modal-visible') || forceFull) return;
          if (liveList.length >= 5) {
            $spinner.hide();
            $syncBar.show();
            $modal.data('tempStatsData', liveList);
            renderGlobalLeaderboardList(liveList, getActiveTab(), true);
          }
        },
      });

      if (!$modal.hasClass('cas-modal-visible')) return;
      $modal.data('tempStatsData', statsData);
      $spinner.hide();
      renderGlobalLeaderboardList(statsData, getActiveTab(), false);
    } catch (err) {
      if (err?.name === 'AbortError') return;
      $spinner.hide();
      const fallback = getCachedLeaderboardInstant();
      if (fallback.length > 0) {
        $modal.data('tempStatsData', fallback);
        renderGlobalLeaderboardList(fallback, getActiveTab(), false);
      } else {
        $list.html('<div class="cas-global-empty">读取过程中断，请点击右上角刷新重试</div>');
      }
    } finally {
      $refreshBtn.removeClass('is-spinning');
    }
  }

  $(document).on('click', '#cas-global-stats', async function () {
    syncHostThemeVars();
    syncDedupCheckboxUI();

    const $modal = $('#cas-global-modal');
    $('.cas-tab').removeClass('active');
    $('.cas-tab[data-tab="messages"]').addClass('active');

    $modal.addClass('cas-modal-visible').show();
    $('body').addClass('cas-no-scroll');

    await loadLeaderboardData(false);
  });

  // 手动点击右上角强制全量重新校验按钮
  $('#cas-global-modal').on('click', '#cas-global-refresh-btn', async function () {
    if ($(this).hasClass('is-spinning')) return;
    cancelScopedScan('leaderboard');
    await loadLeaderboardData(true);
  });

  // 暂停按钮：保留已扫描的角色缓存并立即展示已读出的排行结果
  $('#cas-global-stop-btn').on('click', () => {
    cancelScopedScan('leaderboard');
    $('#cas-global-spinner').hide();
    $('#cas-global-sync-bar').hide();
    $('#cas-global-refresh-btn').removeClass('is-spinning');
    const partialData = getCachedLeaderboardInstant();
    $('#cas-global-modal').data('tempStatsData', partialData);
    renderGlobalLeaderboardList(partialData, getActiveTab(), false);
  });

  // 排行榜内一键实时「去重」胶囊开关（0ms 从双口径缓存即时重排，并同步全局设置）
  $('#cas-global-modal').on('change', '#cas-global-dedup-chk', function () {
    const enabled = $(this).is(':checked');
    $('.cas-global-dedup-pill').toggleClass('is-checked', enabled);
    updateSettings({
      dedupEnabled: enabled,
    });
    if (typeof onSettingsSync === 'function') {
      onSettingsSync();
    }
    const nextData = getCachedLeaderboardInstant();
    $('#cas-global-modal').data('tempStatsData', nextData);
    renderGlobalLeaderboardList(nextData, getActiveTab(), false);
  });

  // Tab 切换（对话总数 / 相伴天数 / 字数统计）
  $('#cas-global-modal').on('click', '.cas-tab', function () {
    if ($(this).hasClass('active')) return;
    $('.cas-tab').removeClass('active');
    $(this).addClass('active');
    const targetTab = $(this).data('tab');
    const statsData = $('#cas-global-modal').data('tempStatsData') || getCachedLeaderboardInstant();
    renderGlobalLeaderboardList(statsData, targetTab, false);
  });

  // 生成 Top 5 排行榜分享图片
  $('#cas-global-modal').on('click', '#cas-global-share-btn', async function () {
    const $btn = $(this);
    if ($btn.hasClass('loading') || $btn.hasClass('disabled')) return;
    const targetTab = getActiveTab();
    const statsData = $('#cas-global-modal').data('tempStatsData') || getCachedLeaderboardInstant();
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

  // 点击排行榜任意角色行 -> 直达该角色单人「相伴足迹」，支持一键返回原滚动位置
  function reopenLeaderboardAtSavedState(savedTab, savedScroll) {
    syncHostThemeVars();
    syncDedupCheckboxUI();
    const $modal = $('#cas-global-modal');
    $('.cas-tab').removeClass('active');
    $(`.cas-tab[data-tab="${savedTab || 'messages'}"]`).addClass('active');
    $modal.addClass('cas-modal-visible').show();
    $('body').addClass('cas-no-scroll');

    const latestData = getCachedLeaderboardInstant();
    $modal.data('tempStatsData', latestData);
    renderGlobalLeaderboardList(latestData, savedTab || 'messages', false);
    requestAnimationFrame(() => {
      $('#cas-global-list').scrollTop(savedScroll || 0);
    });
  }

  $('#cas-global-modal').on('click', '.cas-rank-item-clickable', function () {
    const avatarKey = $(this).attr('data-avatar-key');
    if (!avatarKey || typeof onSelectCharacter !== 'function') return;
    const savedTab = getActiveTab();
    const savedScroll = $('#cas-global-list').scrollTop() || 0;
    closeGlobalModal();
    onSelectCharacter(avatarKey, () => {
      reopenLeaderboardAtSavedState(savedTab, savedScroll);
    });
  });

  $('#cas-global-modal').on('click', '#cas-global-gallery-btn', function () {
    if (typeof onOpenGallery !== 'function') return;
    const savedTab = getActiveTab();
    const savedScroll = $('#cas-global-list').scrollTop() || 0;
    closeGlobalModal();
    onOpenGallery(() => {
      reopenLeaderboardAtSavedState(savedTab, savedScroll);
    });
  });

  $('#cas-global-close').on('click', closeGlobalModal);
  $('#cas-global-modal').on('click', function (e) {
    if (e.target === this) closeGlobalModal();
  });
}
