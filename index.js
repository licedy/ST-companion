// 【陪伴助手】主入口（SillyTavern & TauriTavern 原生模块化扩展）
// 职责：样式与字体注入、跨端同步初始化、主面板与各子模块（扫描引擎、十款分享卡片、全局排行、陪伴日历、存档账本）事件装配

import {
  FONT_URLS,
  PRELOAD_FONT_FAMILIES,
  PRELOADER_SAMPLE_TEXT,
} from './src/constants.js';
import {
  getExtensionWebPath,
  ensureHostBindings,
  getSTContext,
  getCurrentCharacterInfo,
  showConfirmDialog,
  notifyToast,
  saveOrShareImage,
  copyImageToClipboard,
  exportJsonBackupFile,
  syncHostThemeVars,
  observeHostThemeChanges,
} from './src/tauri-bridge.js';
import {
  formatDateTimeCN,
  escapeHtml,
} from './src/date-utils.js';
import {
  getSettings,
  isDedupEnabled,
  updateSettings,
  migrateFromLegacy,
  hasLegacyDataAvailable,
  resetIncrementalCache,
  handleChatDeletedEvent,
  countFrozenArchiveEntries,
  getFrozenArchiveGroups,
  deleteArchiveCharacterRecords,
  deleteSelectedArchiveEntries,
  clearAllFrozenArchiveRecords,
  buildBackupPayload,
  mergeImportedBackup,
} from './src/storage.js';
import {
  scanCurrentCharacterFast,
  scanCharacterIncremental,
  buildCurrentCharacterDiagnostics,
  startScopedAbortController,
  cancelScopedScan,
} from './src/scanner.js';
import { renderBondIndexUI } from './src/bond-index.js';
import {
  initColorPickerSystem,
  isDraggingColorPicker,
  syncColorSelectorVisibility,
} from './src/color-picker.js';
import {
  generateShareCardImage,
  updatePreviewModalTheme,
} from './src/card-renderer.js';
import { bindGlobalLeaderboardEvents } from './src/leaderboard.js';
import {
  openCompanionCalendar,
  syncQuickCalendarLauncher,
} from './src/calendar.js';
import {
  openSerendipityModal,
  syncQuickSerendipityLauncher,
} from './src/serendipity.js';
import {
  maybeShowDailyGreeting,
  openDailyGreeting,
  dismissDailyGreeting,
} from './src/daily-greeting.js';
import {
  openCompanionGallery,
  syncQuickGalleryLauncher,
} from './src/gallery.js';

(function initCompanionAssistant() {
  if (window.companion_assistant_loaded) return;
  window.companion_assistant_loaded = true;

  const extensionWebPath = getExtensionWebPath();

  /**
   * 注入陪伴日历样式表与卡片 WebFont 样式（幂等去重）
   */
  function injectStylesAndFonts() {
    const calCssHref = `${extensionWebPath}/styles-calendar.css`;
    if (!document.querySelector(`link[href="${calCssHref}"]`)) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = calCssHref;
      document.head.appendChild(link);
    }

    const galCssHref = `${extensionWebPath}/styles-gallery.css`;
    if (!document.querySelector(`link[href="${galCssHref}"]`)) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = galCssHref;
      document.head.appendChild(link);
    }

    for (const url of FONT_URLS) {
      if (!document.querySelector(`link[href="${url}"]`)) {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = url;
        document.head.appendChild(link);
      }
    }

    if (!document.getElementById('cas-font-preloader-container')) {
      const container = document.createElement('div');
      container.id = 'cas-font-preloader-container';
      container.className = 'cas-font-loader';
      container.setAttribute('aria-hidden', 'true');
      for (const fam of PRELOAD_FONT_FAMILIES) {
        const item = document.createElement('div');
        item.style.fontFamily = `"${fam}"`;
        item.textContent = PRELOADER_SAMPLE_TEXT;
        container.appendChild(item);
      }
      document.body.appendChild(container);
    }
  }

  // 当前预览弹窗状态
  let currentPreviewDataUrl = '';
  let currentPreviewFilename = '陪伴卡片.png';
  let currentPreviewIsGlobalRank = false;
  let previewRenderSeq = 0;
  let statsRefreshTimer = null;
  let statsRefreshSeq = 0;

  /**
   * 同步设置项状态到主面板徽章、复选框与设置模态框控件
   */
  function syncSettingsToUI() {
    const $ = window.jQuery;
    const s = getSettings();

    // 卡片勾选项
    const checks = s.shareChecks || {};
    $('#cas-share-start').prop('checked', checks.start !== false);
    $('#cas-share-messages').prop('checked', checks.messages !== false);
    $('#cas-share-words').prop('checked', checks.words !== false);
    $('#cas-share-days').prop('checked', checks.days !== false);
    $('#cas-share-size').prop('checked', checks.size !== false);
    $('#cas-share-user-avatar').prop('checked', checks.userAvatar !== false);

    // 卡片默认风格
    if (s.shareStyle && $(`#cas-style-select option[value="${s.shareStyle}"]`).length) {
      $('#cas-style-select').val(s.shareStyle);
    }

    // 设置弹窗开关（全局唯一去重开关）
    const dedupOn = isDedupEnabled(s);
    $('#cas-dedup-enabled').prop('checked', dedupOn);
    $('#cas-show-deleted').prop('checked', Boolean(s.showDeletedChats));
    $('#cas-quick-cal-toggle').prop('checked', Boolean(s.showQuickCalendarBtn));
    $('#cas-daily-greeting-toggle').prop('checked', s.dailyGreetingEnabled !== false);

    // 主面板右上角可勾选「去重」胶囊开关
    $('#cas-panel-dedup-chk').prop('checked', dedupOn);
    $('#cas-panel-dedup-pill').toggleClass('is-checked', dedupOn);

    // 原版迁移行提示
    $('#cas-migrate-legacy-row').toggle(hasLegacyDataAvailable());

    // 更新已删除记录条数角标
    refreshArchiveCountBadge();

    // 同步魔法棒快捷菜单中的「陪伴日历」「时光画廊」与「今日相逢」入口
    syncQuickCalendarLauncher(
      () => {
        syncSettingsToUI();
        updateStatsUI();
      },
      (targetYear, reopenCalendar) => {
        openCompanionGallery({
          ...getGalleryCallbacks(),
          initialYear: targetYear,
          onBack: reopenCalendar,
          backLabel: '返回日历',
        });
      }
    );
    syncQuickGalleryLauncher(getGalleryCallbacks());
    syncQuickSerendipityLauncher((targetAvatar, onBack, backLabel) => {
      openCharacterFootprint(targetAvatar, onBack, backLabel);
    });
  }

  /**
   * 统一构建「时光画廊」所需的回调集合（设置同步、单人足迹跳转、海报高清预览）
   */
  function getGalleryCallbacks() {
    return {
      onSettingsSync: () => {
        syncSettingsToUI();
        updateStatsUI();
      },
      onOpenFootprint: (targetAvatar, onBack, backLabel) => {
        openCharacterFootprint(targetAvatar, onBack, backLabel);
      },
      showPreview: (dataUrl, filename, isGlobal) => {
        showPreviewModal(dataUrl, filename, isGlobal);
      },
    };
  }

  /**
   * 直接打开指定角色的单人「相伴足迹」视图（供陪伴排行、今日相逢等跨模块跳转调用）
   */
  function openCharacterFootprint(targetAvatar, onBack = null, backLabel = '') {
    if (!targetAvatar) return;
    openCompanionCalendar({
      targetAvatar,
      initialView: 'footprint',
      onBack,
      backLabel,
      onSettingsSync: () => {
        syncSettingsToUI();
        updateStatsUI();
      },
    });
  }

  function refreshArchiveCountBadge() {
    const $ = window.jQuery;
    const count = countFrozenArchiveEntries();
    $('#cas-archive-count').text(count > 0 ? `（${count} 条）` : '（暂无）');
    $('#cas-archive-manage-btn').prop('disabled', count === 0);
  }

  /**
   * 将单角色统计结果渲染至主面板 DOM
   */
  function applyStatsResultToPanel(res) {
    const $ = window.jQuery;
    if (!res) {
      $('#cas-character').text('未选择角色');
      $('#cas-start').text('尚未互动');
      $('#cas-messages').text('0');
      $('#cas-words').text('0');
      $('#cas-days').text('0');
      $('#cas-total-size').text('--');
      $('#cas-tip').hide();
      return;
    }

    $('#cas-character').text(res.name || '未知角色');
    if (!res.messageCount || res.messageCount <= 0) {
      $('#cas-start').text('尚未互动');
      $('#cas-messages').text('0');
      $('#cas-words').text('0');
      $('#cas-days').text('0');
      $('#cas-total-size').text('0 B');
      $('#cas-tip').hide();
      return;
    }

    $('#cas-start').text(res.firstTime ? formatDateTimeCN(res.firstTime) : '未知时间');
    $('#cas-messages').text(String(res.messageCount));
    $('#cas-words').text(String(res.wordCount));
    $('#cas-days').text(String(res.days));
    $('#cas-total-size').text(res.formattedSize || '--');

    if (res.needsDeepDedupHint && !res.exactDedupApplied) {
      $('#cas-tip-text').text('当前角色历史存档较多，暂按分支去重快速显示；点击右侧可完成楼层精准去重校准。');
      $('#cas-calibrate-now').show();
      $('#cas-tip').show();
    } else {
      $('#cas-tip').hide();
    }
  }

  /**
   * 刷新当前角色面板统计（毫秒级同步缓存命中 / 防卡死轻量刷新）
   */
  async function updateStatsUI() {
    const seq = ++statsRefreshSeq;
    const charInfo = getCurrentCharacterInfo();
    if (!charInfo || !charInfo.avatar) {
      applyStatsResultToPanel(null);
      return;
    }

    window.jQuery('#cas-character').text(charInfo.name || '读取中...');

    try {
      const res = await scanCurrentCharacterFast();
      if (seq !== statsRefreshSeq) return;
      applyStatsResultToPanel(res);
      refreshArchiveCountBadge();
    } catch (err) {
      if (err?.name === 'AbortError') return;
      console.warn('[CompanionAssistant] updateStatsUI error:', err);
    }
  }

  function scheduleStatsUpdate(delayMs = 450) {
    clearTimeout(statsRefreshTimer);
    statsRefreshTimer = setTimeout(() => {
      if (getSTContext()?.isGenerating) {
        // AI 正在流式输出期间延迟刷新，绝不抢占渲染帧导致打字卡顿
        scheduleStatsUpdate(1000);
        return;
      }
      updateStatsUI();
    }, delayMs);
  }

  // ============================================================================
  // 分享卡片预览弹窗与轮播交互
  // ============================================================================

  function getCarouselStylesList() {
    const $ = window.jQuery;
    const styles = [];
    $('#cas-style-select option').each(function () {
      if ($(this).css('display') !== 'none' && $(this).attr('style')?.includes('display: none') !== true) {
        styles.push($(this).val());
      }
    });
    return styles;
  }

  function renderCarouselDots(activeStyle) {
    const $ = window.jQuery;
    const styles = getCarouselStylesList();
    const $dots = $('#cas-carousel-dots');
    $dots.empty();
    for (const st of styles) {
      const $dot = $('<div class="cas-carousel-dot"></div>').attr('data-style', st);
      if (st === activeStyle) $dot.addClass('active');
      $dots.append($dot);
    }
  }

  /**
   * 打开统一图片预览弹窗（支持单角色 10 款卡片轮播 & 全局排行榜分享图预览）
   */
  function showPreviewModal(dataUrl, filename, isGlobalRank = false) {
    const $ = window.jQuery;
    currentPreviewDataUrl = dataUrl;
    currentPreviewFilename = filename || '陪伴卡片.png';
    currentPreviewIsGlobalRank = isGlobalRank;

    syncHostThemeVars();
    updatePreviewModalTheme();

    const $container = $('#cas-preview-container');
    $container.empty().append($('<img>').attr('src', dataUrl).attr('alt', filename));

    // 检测是否支持移动端系统原生分享面板
    const canSystemShare = Boolean(navigator.share && navigator.canShare);
    $('#cas-system-share').toggle(canSystemShare);

    if (isGlobalRank) {
      $('#cas-style-select, #cas-carousel-prev, #cas-carousel-next, #cas-carousel-dots').hide();
      $('.cas-color-selector').hide();
    } else {
      const curStyle = $('#cas-style-select').val() || getSettings().shareStyle || 'modern-light';
      $('#cas-style-select, #cas-carousel-dots').show();
      $('#cas-carousel-prev, #cas-carousel-next').css('display', '');
      syncColorSelectorVisibility(curStyle);
      renderCarouselDots(curStyle);
    }

    $('#cas-preview-modal').addClass('cas-modal-visible').show();
    $('body').addClass('cas-no-scroll');
  }

  /**
   * 重新生成当前选中的单角色卡片风格（带过渡动画）
   */
  async function regenerateCurrentStylePreview(slideDirection = '') {
    const $ = window.jQuery;
    if (currentPreviewIsGlobalRank) return;

    const seq = ++previewRenderSeq;
    const style = $('#cas-style-select').val() || 'modern-light';
    updateSettings({ shareStyle: style });
    syncColorSelectorVisibility(style);
    renderCarouselDots(style);

    const $img = $('#cas-preview-container img');
    if (slideDirection === 'next') $img.addClass('slide-hide-left');
    else if (slideDirection === 'prev') $img.addClass('slide-hide-right');
    else $('#cas-preview-container').addClass('loading-preview');

    try {
      const dataUrl = await generateShareCardImage(style);
      if (seq !== previewRenderSeq) return;
      const charName = getCurrentCharacterInfo()?.name || $('#cas-character').text() || '角色';
      currentPreviewDataUrl = dataUrl;
      currentPreviewFilename = `陪伴卡片_${charName}_${style}.png`;

      const $newImg = $('<img>').attr('src', dataUrl).attr('alt', currentPreviewFilename);
      if (slideDirection === 'next') $newImg.addClass('slide-hide-right');
      else if (slideDirection === 'prev') $newImg.addClass('slide-hide-left');

      $('#cas-preview-container').removeClass('loading-preview').empty().append($newImg);
      requestAnimationFrame(() => {
        $newImg.removeClass('slide-hide-left slide-hide-right');
      });
    } catch (err) {
      console.error('[CompanionAssistant] Card generation error:', err);
      $('#cas-preview-container').removeClass('loading-preview');
      notifyToast('error', '生成分享卡片失败，请重试');
    }
  }

  function stepCarouselStyle(delta) {
    const $ = window.jQuery;
    if (currentPreviewIsGlobalRank) return;
    const styles = getCarouselStylesList();
    if (!styles.length) return;
    const cur = $('#cas-style-select').val();
    const idx = Math.max(0, styles.indexOf(cur));
    const nextIdx = (idx + delta + styles.length) % styles.length;
    $('#cas-style-select').val(styles[nextIdx]);
    $('#cas-custom-picker-popover').fadeOut(120);
    regenerateCurrentStylePreview(delta > 0 ? 'next' : 'prev');
  }

  // ============================================================================
  // 已删除存档管理弹窗渲染
  // ============================================================================

  function renderArchiveManageList() {
    const $ = window.jQuery;
    const groups = getFrozenArchiveGroups();
    const $list = $('#cas-archive-list');
    const $footer = $('#cas-archive-footer');
    $('#cas-archive-select-all').prop('checked', false);

    if (groups.length === 0) {
      $list.html('<div class="cas-archive-empty">暂无已删除的聊天记录</div>');
      $footer.hide();
      return;
    }

    $footer.show();
    const html = groups.map(group => {
      const statusTag = group.charDeleted ? ' <span style="opacity:0.6;font-weight:normal;">(角色卡已删)</span>' : '';
      const rows = group.entries.map(e => {
        const goneDate = e.gone ? formatDateTimeCN(new Date(e.gone)) : '角色已移除';
        const sizePart = e.fs ? ` · ${escapeHtml(e.fs)}` : '';
        return `
          <label class="cas-archive-row">
            <input type="checkbox" class="cas-archive-check" data-avatar="${escapeHtml(group.avatar)}" data-chat-id="${escapeHtml(e.id)}" />
            <div class="cas-archive-info">
              <div class="cas-archive-file">${escapeHtml(e.id)}</div>
              <div class="cas-archive-meta">${e.n} 楼${sizePart} · 记录于 ${escapeHtml(goneDate)}</div>
            </div>
          </label>
        `;
      }).join('');

      return `
        <div class="cas-archive-group">
          <div class="cas-archive-group-head">
            <div class="cas-archive-group-name">${escapeHtml(group.name)}${statusTag}</div>
            <i class="fa-solid fa-trash-can cas-archive-char-delete" data-avatar="${escapeHtml(group.avatar)}" data-name="${escapeHtml(group.name)}" title="清除该角色全部已删除记录"></i>
          </div>
          ${rows}
        </div>
      `;
    }).join('');

    $list.html(html);
  }

  // ============================================================================
  // 绑定全部界面交互事件
  // ============================================================================

  function bindAllUIEvents() {
    const $ = window.jQuery;

    // 1. 面板手动刷新按钮 & 主面板顶栏「去重」直接勾选切换
    $('#cas-refresh').on('click', () => {
      updateStatsUI();
    });

    $('#cas-panel-dedup-chk').on('change', function () {
      updateSettings({ dedupEnabled: $(this).is(':checked') });
      syncSettingsToUI();
      updateStatsUI();
    });

    // 2. 大存档一键精准楼层去重校准按钮
    $('#cas-calibrate-now').on('click', async function () {
      const charInfo = getCurrentCharacterInfo();
      if (!charInfo?.avatar) return;
      const $btn = $(this);
      $btn.prop('disabled', true).text('校准中...');
      const ctrl = startScopedAbortController('panel');
      try {
        const res = await scanCharacterIncremental(charInfo.avatar, charInfo.name, null, {
          charIndex: charInfo.index,
          signal: ctrl.signal,
          onFileProgress: (cur, total) => {
            $('#cas-tip-text').text(`正在增量建立楼层去重指纹 (${cur}/${total})...`);
          },
        });
        applyStatsResultToPanel(res);
        notifyToast('success', '已完成当前角色的精准去重校准，数据将随 TauriTavern 自动跨端同步');
      } catch (err) {
        if (err?.name !== 'AbortError') {
          notifyToast('warning', '校准未完成，请稍后重试');
        }
      } finally {
        $btn.prop('disabled', false).text('立即校准');
      }
    });

    // 3. 分享卡片勾选项同步持久化
    const shareCheckIds = {
      '#cas-share-start': 'start',
      '#cas-share-messages': 'messages',
      '#cas-share-words': 'words',
      '#cas-share-days': 'days',
      '#cas-share-size': 'size',
      '#cas-share-user-avatar': 'userAvatar',
    };
    for (const [selector, key] of Object.entries(shareCheckIds)) {
      $(selector).on('change', function () {
        const cur = getSettings().shareChecks || {};
        updateSettings({
          shareChecks: { ...cur, [key]: $(this).is(':checked') },
        });
      });
    }

    // 4. 查看更多（详细统计 + 羁绊指数）
    function closeAdvancedModal() {
      cancelScopedScan('deep');
      $('body').removeClass('cas-no-scroll');
      $('#cas-advanced-modal').removeClass('cas-modal-visible').hide();
    }

    $('#cas-view-more').on('click', async () => {
      const charInfo = getCurrentCharacterInfo();
      if (!charInfo?.avatar) {
        notifyToast('info', '请先选择一位角色');
        return;
      }

      syncHostThemeVars();
      $('#cas-advanced-character-name').text(`${charInfo.name} · 详细统计`);
      $('#cas-advanced-error').hide();
      $('#cas-advanced-content').hide();
      $('#cas-advanced-progress-text').text('正在增量分析回忆...');
      $('#cas-advanced-progress-bar').css('width', '5%');
      $('#cas-advanced-loading').show();
      $('#cas-advanced-modal').addClass('cas-modal-visible').show();
      $('body').addClass('cas-no-scroll');

      const ctrl = startScopedAbortController('deep');
      try {
        const res = await scanCharacterIncremental(charInfo.avatar, charInfo.name, null, {
          charIndex: charInfo.index,
          signal: ctrl.signal,
          onFileProgress: (cur, total) => {
            const pct = Math.round((cur / Math.max(1, total)) * 100);
            $('#cas-advanced-progress-text').text(`正在增量分析回忆 (${cur}/${total})...`);
            $('#cas-advanced-progress-bar').css('width', `${pct}%`);
          },
        });

        if (!$('#cas-advanced-modal').hasClass('cas-modal-visible')) return;
        $('#cas-advanced-loading').hide();

        // 同步回填主面板，保证主面板与详细统计 100% 口径一致
        applyStatsResultToPanel(res);

        if (!res || !res.advanced || res.messageCount <= 0) {
          $('#cas-advanced-error').text('当前角色还没有实质对话互动，快去开启一段回忆吧。').show();
          return;
        }

        $('#cas-today-messages').html(`${res.advanced.todayMessages} <span class="cas-advanced-unit">条</span>`);
        $('#cas-longest-streak').html(`${res.advanced.longestStreak} <span class="cas-advanced-unit">天</span>`);
        $('#cas-peak-date').text(res.advanced.peakDate || '--');
        $('#cas-peak-count').html(`${res.advanced.peakCount} <span class="cas-advanced-unit">条消息</span>`);
        $('#cas-advanced-content').show();
        renderBondIndexUI(res.advanced);
      } catch (err) {
        if (err?.name === 'AbortError') return;
        console.warn('[CompanionAssistant] Deep stats error:', err);
        $('#cas-advanced-loading').hide();
        $('#cas-advanced-error').text('分析过程中遇到异常，请点击重试。').show();
      }
    });

    $('#cas-advanced-stop-btn').on('click', () => {
      cancelScopedScan('deep');
      $('#cas-advanced-loading').hide();
      $('#cas-advanced-error').text('已手动停止分析。').show();
    });
    $('#cas-advanced-close').on('click', closeAdvancedModal);
    $('#cas-advanced-modal').on('click', function (e) {
      if (e.target === this) closeAdvancedModal();
    });

    // 5. 生成分享卡片与预览模态框事件
    function closePreviewModal() {
      $('#cas-custom-picker-popover').hide();
      $('body').removeClass('cas-no-scroll');
      $('#cas-preview-modal').removeClass('cas-modal-visible').hide();
    }

    $('#cas-share').on('click', async function () {
      const charInfo = getCurrentCharacterInfo();
      if (!charInfo?.avatar) {
        notifyToast('info', '请先选择一位角色');
        return;
      }
      const $btn = $(this);
      if ($btn.prop('disabled')) return;
      $btn.prop('disabled', true).val('生成中...');
      try {
        const style = $('#cas-style-select').val() || getSettings().shareStyle || 'modern-light';
        const dataUrl = await generateShareCardImage(style);
        const filename = `陪伴卡片_${charInfo.name}_${style}.png`;
        showPreviewModal(dataUrl, filename, false);
      } catch (err) {
        console.error('[CompanionAssistant] Generate share card failed:', err);
        notifyToast('error', '生成卡片失败，请重试');
      } finally {
        $btn.prop('disabled', false).val('生成卡片');
      }
    });

    $('#cas-style-select').on('change', () => {
      $('#cas-custom-picker-popover').fadeOut(120);
      regenerateCurrentStylePreview('');
    });

    $('#cas-carousel-prev').on('click', () => stepCarouselStyle(-1));
    $('#cas-carousel-next').on('click', () => stepCarouselStyle(1));
    $('#cas-carousel-dots').on('click', '.cas-carousel-dot', function () {
      const targetStyle = $(this).attr('data-style');
      if (!targetStyle || targetStyle === $('#cas-style-select').val()) return;
      $('#cas-style-select').val(targetStyle);
      $('#cas-custom-picker-popover').fadeOut(120);
      regenerateCurrentStylePreview('');
    });

    // 移动端左右滑动切换卡片主题
    let touchStartX = 0;
    let touchStartY = 0;
    $('#cas-preview-container').on('touchstart', (e) => {
      const t = e.originalEvent?.touches?.[0];
      if (!t) return;
      touchStartX = t.clientX;
      touchStartY = t.clientY;
    });
    $('#cas-preview-container').on('touchend', (e) => {
      if (currentPreviewIsGlobalRank) return;
      const t = e.originalEvent?.changedTouches?.[0];
      if (!t) return;
      const dx = t.clientX - touchStartX;
      const dy = t.clientY - touchStartY;
      if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.3) {
        stepCarouselStyle(dx < 0 ? 1 : -1);
      }
    });

    $('#cas-download').on('click', () => {
      saveOrShareImage(currentPreviewDataUrl, currentPreviewFilename, false);
    });
    $('#cas-system-share').on('click', () => {
      saveOrShareImage(currentPreviewDataUrl, currentPreviewFilename, true);
    });
    $('#cas-copy-img').on('click', () => {
      copyImageToClipboard(currentPreviewDataUrl);
    });
    $('#cas-cancel').on('click', closePreviewModal);
    $('#cas-preview-modal').on('click', function (e) {
      if (isDraggingColorPicker()) return;
      if (e.target === this) closePreviewModal();
    });

    // 初始化自定义调色器系统
    initColorPickerSystem(() => regenerateCurrentStylePreview(''));

    // 6. 陪伴日历、「时光画廊」与「今日相逢」按钮
    $('#cas-open-calendar').on('click', () => {
      openCompanionCalendar({
        onSettingsSync: () => {
          syncSettingsToUI();
          updateStatsUI();
        },
        onOpenGallery: (targetYear, reopenCalendar) => {
          openCompanionGallery({
            ...getGalleryCallbacks(),
            initialYear: targetYear,
            onBack: reopenCalendar,
            backLabel: '返回日历',
          });
        },
      });
    });

    $('#cas-open-gallery').on('click', () => {
      openCompanionGallery(getGalleryCallbacks());
    });

    $('#cas-open-serendipity').on('click', () => {
      openSerendipityModal({
        onOpenFootprint: (targetAvatar, onBack, backLabel) => {
          openCharacterFootprint(targetAvatar, onBack, backLabel);
        },
      });
    });

    // 7. 全局陪伴排行榜（支持弹窗内去重开关联动 + 点击任意角色直达单人「相伴足迹」+ 一键打开「时光画廊」并原位返回）
    bindGlobalLeaderboardEvents(
      (dataUrl, filename, isGlobal) => {
        showPreviewModal(dataUrl, filename, isGlobal);
      },
      () => {
        syncSettingsToUI();
        updateStatsUI();
      },
      (avatarKey, reopenLeaderboard) => {
        openCharacterFootprint(avatarKey, reopenLeaderboard, '返回排行');
      },
      (reopenLeaderboard) => {
        openCompanionGallery({
          ...getGalleryCallbacks(),
          onBack: reopenLeaderboard,
          backLabel: '返回排行',
        });
      }
    );

    // 8. 设置模态框与去重开关（切换即刻 0ms 从四口径缓存重算面板！）
    function closeSettingsModal() {
      $('body').removeClass('cas-no-scroll');
      $('#cas-settings-modal').removeClass('cas-modal-visible').hide();
    }

    $('#cas-settings-btn').on('click', () => {
      syncHostThemeVars();
      syncSettingsToUI();
      $('#cas-settings-modal').addClass('cas-modal-visible').show();
      $('body').addClass('cas-no-scroll');
    });
    $('#cas-settings-close').on('click', closeSettingsModal);
    $('#cas-settings-modal').on('click', function (e) {
      if (e.target === this) closeSettingsModal();
    });

    $('#cas-dedup-enabled').on('change', function () {
      updateSettings({ dedupEnabled: $(this).is(':checked') });
      syncSettingsToUI();
      updateStatsUI();
    });

    $('#cas-show-deleted').on('change', function () {
      updateSettings({ showDeletedChats: $(this).is(':checked') });
      syncSettingsToUI();
      updateStatsUI();
    });

    $('#cas-quick-cal-toggle').on('change', function () {
      updateSettings({ showQuickCalendarBtn: $(this).is(':checked') });
      syncQuickCalendarLauncher(
        () => {
          syncSettingsToUI();
          updateStatsUI();
        },
        (targetYear, reopenCalendar) => {
          openCompanionGallery({
            ...getGalleryCallbacks(),
            initialYear: targetYear,
            onBack: reopenCalendar,
            backLabel: '返回日历',
          });
        }
      );
      syncQuickGalleryLauncher(getGalleryCallbacks());
      syncQuickSerendipityLauncher((targetAvatar, onBack, backLabel) => {
        openCharacterFootprint(targetAvatar, onBack, backLabel);
      });
    });

    $('#cas-daily-greeting-toggle').on('change', function () {
      const enabled = $(this).is(':checked');
      updateSettings({ dailyGreetingEnabled: enabled });
      if (!enabled) dismissDailyGreeting();
    });

    $('#cas-daily-greeting-preview').on('click', () => {
      closeSettingsModal();
      openDailyGreeting({
        force: true,
        markSeen: false,
        onOpenFootprint: (targetAvatar, onBack, backLabel) => {
          openCharacterFootprint(targetAvatar, onBack, backLabel);
        },
      });
    });

    // 9. 数据备份导出 / 导入 / 原版迁移 / 重置缓存
    $('#cas-export-data').on('click', async () => {
      const payload = buildBackupPayload();
      const dateTag = new Date().toISOString().slice(0, 10);
      await exportJsonBackupFile(payload, `陪伴助手备份_${dateTag}.json`);
      notifyToast('success', '备份文件已准备导出');
    });

    $('#cas-import-data').on('click', () => {
      $('#cas-import-file').val('').trigger('click');
    });

    $('#cas-import-file').on('change', function (e) {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(String(reader.result || '{}'));
          const { mergedEntries } = mergeImportedBackup(parsed);
          syncSettingsToUI();
          updateStatsUI();
          notifyToast('success', `备份导入成功（合并已删账本 ${mergedEntries} 项，同步缓存与设置已更新）`);
        } catch (err) {
          notifyToast('error', err?.message || '导入失败：文件格式不正确');
        }
      };
      reader.readAsText(file);
    });

    $('#cas-migrate-legacy').on('click', () => {
      const { charsMigrated, entriesMigrated } = migrateFromLegacy(false);
      syncSettingsToUI();
      updateStatsUI();
      notifyToast('success', `已完成原版数据合并（涉及 ${charsMigrated} 位角色 / ${entriesMigrated} 条记录）`);
    });

    $('#cas-copy-diagnostics').on('click', async function () {
      const $btn = $(this);
      const prevVal = $btn.val();
      $btn.prop('disabled', true).val('生成中...');
      try {
        const report = await buildCurrentCharacterDiagnostics();
        let copied = false;
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          try {
            await navigator.clipboard.writeText(report);
            copied = true;
          } catch { /* fallback below */ }
        }
        if (!copied) {
          try {
            const ta = document.createElement('textarea');
            ta.value = report;
            ta.setAttribute('readonly', 'readonly');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            copied = document.execCommand('copy');
            ta.remove();
          } catch { /* ignore */ }
        }
        updateStatsUI();
        if (copied) {
          notifyToast('success', '已复制当前角色统计诊断摘要（不含任何聊天正文）');
        } else {
          const ctx = getSTContext();
          if (ctx && typeof ctx.callGenericPopup === 'function') {
            await ctx.callGenericPopup(
              `<div style="text-align:left;"><div style="margin-bottom:8px;font-weight:600;">当前角色统计诊断（长按全选复制，不含聊天正文）</div><textarea readonly style="width:100%;height:260px;font-size:12px;font-family:monospace;">${escapeHtml(report)}</textarea></div>`,
              ctx.POPUP_TYPE?.TEXT ?? 1
            );
          } else {
            notifyToast('info', '剪贴板权限受限，请在控制台查看诊断摘要');
            console.log(report);
          }
        }
      } catch (err) {
        notifyToast('warning', err?.message || '生成诊断摘要失败');
      } finally {
        $btn.prop('disabled', false).val(prevVal);
      }
    });

    $('#cas-reset-cache').on('click', async () => {
      const ok = await showConfirmDialog('确定要重置增量统计与日历缓存吗？\n（已删除的聊天记录和插件设置不会被清除）');
      if (!ok) return;
      await resetIncrementalCache();
      updateStatsUI();
      notifyToast('success', '增量缓存已重置');
    });

    // 10. 已删除聊天记录管理弹窗
    function closeArchiveModal() {
      $('#cas-archive-modal').removeClass('cas-modal-visible').hide();
    }

    $('#cas-archive-manage-btn').on('click', () => {
      syncHostThemeVars();
      renderArchiveManageList();
      $('#cas-archive-modal').addClass('cas-modal-visible').show();
    });
    $('#cas-archive-close').on('click', closeArchiveModal);
    $('#cas-archive-modal').on('click', function (e) {
      if (e.target === this) closeArchiveModal();
    });

    $('#cas-archive-select-all').on('change', function () {
      const checked = $(this).is(':checked');
      $('#cas-archive-list .cas-archive-check').prop('checked', checked);
    });

    $('#cas-archive-list').on('click', '.cas-archive-char-delete', async function () {
      const avatar = $(this).attr('data-avatar');
      const name = $(this).attr('data-name') || avatar;
      const ok = await showConfirmDialog(`确定不再统计「${name}」名下的全部已删除聊天记录吗？`);
      if (!ok) return;
      deleteArchiveCharacterRecords(avatar);
      renderArchiveManageList();
      refreshArchiveCountBadge();
      updateStatsUI();
    });

    $('#cas-archive-delete-selected').on('click', async () => {
      const items = [];
      $('#cas-archive-list .cas-archive-check:checked').each(function () {
        items.push({
          avatar: $(this).attr('data-avatar'),
          id: $(this).attr('data-chat-id'),
        });
      });
      if (items.length === 0) {
        notifyToast('info', '请先勾选要移除的记录');
        return;
      }
      const ok = await showConfirmDialog(`确定移除选中的 ${items.length} 条已删除聊天记录吗？`);
      if (!ok) return;
      deleteSelectedArchiveEntries(items);
      renderArchiveManageList();
      refreshArchiveCountBadge();
      updateStatsUI();
    });

    $('#cas-archive-clear-all').on('click', async () => {
      const ok = await showConfirmDialog('确定清空全部已删除的聊天记录吗？此操作不可撤销。');
      if (!ok) return;
      clearAllFrozenArchiveRecords();
      renderArchiveManageList();
      refreshArchiveCountBadge();
      updateStatsUI();
    });
  }

  /**
   * 绑定酒馆与 TauriTavern 宿主生命周期事件（低开销防抖，流式输出期间零抢占）
   */
  function bindHostLifecycleEvents() {
    const ctx = getSTContext();
    const evSource = ctx?.eventSource;
    const evTypes = ctx?.eventTypes || ctx?.event_types || {};

    let hookedByEventBus = false;

    if (evSource && typeof evSource.on === 'function') {
      const refreshEvents = [
        evTypes.CHAT_CHANGED || 'chat_id_changed',
        evTypes.CHARACTER_MESSAGE_RENDERED || 'character_message_rendered',
        evTypes.USER_MESSAGE_RENDERED || 'user_message_rendered',
        evTypes.MESSAGE_DELETED || 'message_deleted',
        evTypes.MESSAGE_SWIPED || 'message_swiped',
      ];

      for (const evtName of new Set(refreshEvents)) {
        if (evtName) {
          evSource.on(evtName, () => scheduleStatsUpdate(350));
          hookedByEventBus = true;
        }
      }

      const deletedEvt = evTypes.CHAT_DELETED || 'chat_deleted';
      evSource.on(deletedEvt, (fileName) => {
        if (handleChatDeletedEvent(fileName)) {
          refreshArchiveCountBadge();
          scheduleStatsUpdate(300);
        }
      });
    }

    // 轻量兜底：仅当宿主未暴露完整事件总线时，监听 #chat 直接子节点变化（严禁监听 subtree 避免流式输出卡顿）
    if (!hookedByEventBus) {
      const chatEl = document.getElementById('chat');
      if (chatEl) {
        const obs = new MutationObserver(() => scheduleStatsUpdate(700));
        obs.observe(chatEl, { childList: true, subtree: false });
      }
    }
  }

  // ============================================================================
  // 启动挂载流程
  // ============================================================================
  window.jQuery(async () => {
    try {
      injectStylesAndFonts();
      await ensureHostBindings();

      // 首次运行静默无损继承原版数据至跨端同步存储层
      migrateFromLegacy(true);

      const settingsHtml = await window.jQuery.get(`${extensionWebPath}/settings.html`);
      const $mountTarget = window.jQuery('#extensions_settings2').length
        ? window.jQuery('#extensions_settings2')
        : window.jQuery('#extensions_settings');
      $mountTarget.append(settingsHtml);

      // 将全屏模态框提升到 body 顶层，避免受侧边栏抽屉 overflow / transform 影响
      window.jQuery('#cas-preview-modal, #cas-global-modal, #cas-settings-modal, #cas-archive-modal, #cas-advanced-modal')
        .appendTo('body');

      bindAllUIEvents();
      syncHostThemeVars();
      observeHostThemeChanges();
      syncSettingsToUI();
      bindHostLifecycleEvents();

      // 延迟重试一次魔法棒菜单挂载与主题重采样（兼容自定义美化 CSS 异步渲染完成后的实景取色）
      setTimeout(() => {
        syncHostThemeVars();
        syncQuickCalendarLauncher(
          () => {
            syncSettingsToUI();
            updateStatsUI();
          },
          (targetYear, reopenCalendar) => {
            openCompanionGallery({
              ...getGalleryCallbacks(),
              initialYear: targetYear,
              onBack: reopenCalendar,
              backLabel: '返回日历',
            });
          }
        );
        syncQuickGalleryLauncher(getGalleryCallbacks());
        syncQuickSerendipityLauncher((targetAvatar, onBack, backLabel) => {
          openCharacterFootprint(targetAvatar, onBack, backLabel);
        });
      }, 1500);

      // 初始刷新当前角色统计
      scheduleStatsUpdate(250);

      // 每天首次打开酒馆时，轻柔弹出角色打招呼浮卡（不遮挡操作）
      maybeShowDailyGreeting({
        onOpenFootprint: (targetAvatar, onBack, backLabel) => {
          openCharacterFootprint(targetAvatar, onBack, backLabel);
        },
      });
    } catch (err) {
      console.error('[CompanionAssistant] Initialization failed:', err);
    }
  });
})();
