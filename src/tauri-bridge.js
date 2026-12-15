// TauriTavern & SillyTavern 宿主环境适配桥接层
// 负责：宿主就绪等待、路径无关的 Context/API 解析、窗口化 DOM 兼容头像读取、
// 本地扩展级大缓存 (TT extension.store / IndexedDB)、跨端图片保存/系统分享/剪贴板复制、聊天存档跳转

const EXTENSION_ROOT_URL = new URL('..', import.meta.url).href.replace(/\/$/, '');

let cachedScriptMod = null;
let cachedExtMod = null;

export function getExtensionWebPath() {
  return EXTENSION_ROOT_URL;
}

export function isTauriTavern() {
  return typeof window !== 'undefined' && Boolean(window.__TAURITAVERN__);
}

export function isTauriEnv() {
  return typeof window !== 'undefined' && Boolean(
    window.__TAURITAVERN__ || window.__TAURI__ || window.__TAURI_INTERNALS__
  );
}

export function isMobileDevice() {
  if (typeof navigator === 'undefined') return false;
  return /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export function isIOSDevice() {
  if (typeof navigator === 'undefined') return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

/**
 * 等待 TauriTavern Host ABI 初始化完成（兼容普通 SillyTavern 直接放行）
 */
export async function waitForHostReady() {
  try {
    const readyPromise = window.__TAURITAVERN__?.ready ?? window.__TAURITAVERN_MAIN_READY__;
    if (readyPromise && typeof readyPromise.then === 'function') {
      await Promise.race([
        readyPromise,
        new Promise(resolve => setTimeout(resolve, 8000)),
      ]);
    }
  } catch (err) {
    console.warn('[CompanionAssistant] TauriTavern ready wait warning:', err);
  }
}

/**
 * 动态加载酒馆原生模块兜底（兼容不同目录层级的安装方式：
 * public/scripts/extensions/third-party/xxx 或 data/default-user/extensions/xxx 或 TauriTavern data/extensions/third-party/xxx）
 */
async function loadFallbackModules() {
  if (!cachedExtMod) {
    const extCandidates = [
      '/scripts/extensions.js',
      new URL('../../../extensions.js', `${EXTENSION_ROOT_URL}/index.js`).href,
    ];
    for (const url of extCandidates) {
      try {
        cachedExtMod = await import(url);
        if (cachedExtMod) break;
      } catch { /* ignore */ }
    }
  }
  if (!cachedScriptMod) {
    const scriptCandidates = [
      '/script.js',
      new URL('../../../../script.js', `${EXTENSION_ROOT_URL}/index.js`).href,
    ];
    for (const url of scriptCandidates) {
      try {
        cachedScriptMod = await import(url);
        if (cachedScriptMod) break;
      } catch { /* ignore */ }
    }
  }
}

/**
 * 获取酒馆上下文（优先使用官方全局 window.SillyTavern.getContext()）
 */
export function getSTContext() {
  try {
    if (window.SillyTavern && typeof window.SillyTavern.getContext === 'function') {
      return window.SillyTavern.getContext();
    }
    if (cachedExtMod && typeof cachedExtMod.getContext === 'function') {
      return cachedExtMod.getContext();
    }
  } catch (err) {
    console.warn('[CompanionAssistant] getSTContext warning:', err);
  }
  return null;
}

/**
 * 确保回退模块已初始化（仅在缺少全局方法时加载）
 */
export async function ensureHostBindings() {
  await waitForHostReady();
  const ctx = getSTContext();
  if (!ctx || !ctx.extensionSettings || typeof ctx.saveSettingsDebounced !== 'function') {
    await loadFallbackModules();
  }
}

/**
 * 获取 extension_settings 根对象（即随 settings.json 持久化并与 TT-Sync 跨端同步的对象）
 */
export function getExtensionSettingsRoot() {
  const ctx = getSTContext();
  if (ctx && ctx.extensionSettings && typeof ctx.extensionSettings === 'object') {
    return ctx.extensionSettings;
  }
  if (cachedExtMod && cachedExtMod.extension_settings && typeof cachedExtMod.extension_settings === 'object') {
    return cachedExtMod.extension_settings;
  }
  if (window.extension_settings && typeof window.extension_settings === 'object') {
    return window.extension_settings;
  }
  // 极端兜底内存对象
  window.__cas_fallback_settings = window.__cas_fallback_settings || {};
  return window.__cas_fallback_settings;
}

/**
 * 触发酒馆防抖保存 settings.json（驱动 TT-Sync 同步）
 */
export function triggerSaveSettings() {
  try {
    const ctx = getSTContext();
    if (ctx && typeof ctx.saveSettingsDebounced === 'function') {
      ctx.saveSettingsDebounced();
      return;
    }
    if (cachedScriptMod && typeof cachedScriptMod.saveSettingsDebounced === 'function') {
      cachedScriptMod.saveSettingsDebounced();
      return;
    }
    if (typeof window.saveSettingsDebounced === 'function') {
      window.saveSettingsDebounced();
    }
  } catch (err) {
    console.warn('[CompanionAssistant] triggerSaveSettings error:', err);
  }
}

/**
 * 获取酒馆请求 Headers（含 CSRF Token）
 */
export function getRequestHeadersSafe() {
  const base = { 'Content-Type': 'application/json' };
  try {
    const ctx = getSTContext();
    if (ctx && typeof ctx.getRequestHeaders === 'function') {
      return Object.assign(base, ctx.getRequestHeaders());
    }
    if (cachedScriptMod && typeof cachedScriptMod.getRequestHeaders === 'function') {
      return Object.assign(base, cachedScriptMod.getRequestHeaders());
    }
    if (typeof window.getRequestHeaders === 'function') {
      return Object.assign(base, window.getRequestHeaders());
    }
  } catch { /* ignore */ }
  return base;
}

/**
 * 获取全部角色列表数组（保留原索引与 avatar 标识）
 */
export function getAllCharacters() {
  const ctx = getSTContext();
  const raw = ctx?.characters ?? window.characters ?? window.characters_data ?? [];
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') return Object.values(raw);
  return [];
}

/**
 * 判断某角色卡是否依然存在
 */
export function characterExists(avatar) {
  if (!avatar) return false;
  return getAllCharacters().some(c => c && c.avatar === avatar);
}

/**
 * 兼容 TauriTavern 窗口化 DOM 的权威当前角色信息读取
 * 返回 { characterId, index, avatar, name, avatarUrl } 或 null（未选角色/群聊）
 */
export function getCurrentCharacterInfo() {
  const ctx = getSTContext();
  const chars = getAllCharacters();

  let rawId = ctx?.characterId ?? ctx?.character_id ?? ctx?.selected_character ?? window.this_chid;
  // 若当前处于群聊且无单人 characterId
  if ((rawId === undefined || rawId === null || rawId === '') && ctx?.groupId) {
    return null;
  }

  let charObj = null;
  let charIndex = -1;

  if (rawId !== undefined && rawId !== null && rawId !== '') {
    if (typeof rawId === 'string' && rawId.toLowerCase().endsWith('.png')) {
      charIndex = chars.findIndex(c => c && c.avatar === rawId);
      if (charIndex >= 0) charObj = chars[charIndex];
    } else {
      const idx = Number(rawId);
      if (Number.isInteger(idx) && idx >= 0 && chars[idx]) {
        charIndex = idx;
        charObj = chars[idx];
      }
    }
  }

  // 角色名优先级：context.characters[idx].name -> context.name2 -> DOM 消息 -> 顶栏角色名
  let name = charObj?.name || (ctx?.characterId !== undefined ? ctx?.name2 : '') || '';
  if (!name) {
    const messages = document.querySelectorAll('#chat .mes');
    for (const msg of messages) {
      if (msg.getAttribute('is_user') !== 'true') {
        const chName = msg.getAttribute('ch_name');
        if (chName) { name = chName; break; }
      }
    }
  }
  if (!name) {
    const selectedTitle = document.querySelector('#rm_button_selected_ch h2');
    if (selectedTitle?.textContent) name = selectedTitle.textContent.trim();
  }

  const avatar = charObj?.avatar || (typeof rawId === 'string' && rawId.endsWith('.png') ? rawId : null);
  if (!avatar && charIndex < 0) return null;

  // 角色头像 URL：优先 DOM 中已解析好的真实 src（兼容 Tauri 自定义协议 asset:// 或代理路径），否则标准 /characters/ 路径
  let avatarUrl = null;
  const domMsgs = document.querySelectorAll('#chat .mes');
  for (const msg of domMsgs) {
    if (msg.getAttribute('is_user') !== 'true') {
      const img = msg.querySelector('.avatar img');
      if (img && img.src) {
        avatarUrl = img.src;
        break;
      }
    }
  }
  if (!avatarUrl && avatar) {
    avatarUrl = `/characters/${encodeURIComponent(avatar)}`;
  }

  return {
    rawId,
    index: charIndex,
    avatar,
    name: name || '未知角色',
    avatarUrl,
  };
}

/**
 * 根据角色 avatar 文件名构造安全的头像 URL
 */
export function getCharacterAvatarUrlByFile(avatarFile) {
  if (!avatarFile) return '../img/char-default.png';
  return `/characters/${encodeURIComponent(avatarFile)}`;
}

/**
 * 兼容 TauriTavern 窗口化 DOM 的用户头像 URL 读取
 */
export function getUserAvatarUrl() {
  // 1. 当前可见聊天消息中的用户头像（含 Tauri 资源路径）
  const messages = document.querySelectorAll('#chat .mes');
  for (const msg of messages) {
    if (msg.getAttribute('is_user') === 'true') {
      const img = msg.querySelector('.avatar img');
      if (img && img.src) return img.src;
    }
  }
  // 2. Persona 面板当前选中的用户头像
  const selectedPersona = document.querySelector('#user_avatar_block .avatar-container.selected img') ||
    document.querySelector('.avatar-container.selected img[src*="User Avatars"]') ||
    document.querySelector('.avatar-container[data-avatar-id="user-default.png"] img');
  if (selectedPersona && selectedPersona.src) return selectedPersona.src;

  // 3. 酒馆全局 user_avatar 变量
  const ua = window.user_avatar || getSTContext()?.userAvatar;
  if (ua && typeof ua === 'string') {
    if (ua.startsWith('http') || ua.startsWith('/') || ua.startsWith('data:')) return ua;
    return `/User Avatars/${encodeURIComponent(ua)}`;
  }
  return null;
}

/**
 * 时间切片主线程让步器：防止大量数据处理或正则扫描锁死 TauriTavern WebView
 */
export function yieldToMain() {
  return new Promise(resolve => setTimeout(resolve, 0));
}

export function createTimeSlicer(budgetMs = 12) {
  let lastYield = performance.now();
  return async function maybeYield() {
    const now = performance.now();
    if (now - lastYield >= budgetMs) {
      await yieldToMain();
      lastYield = performance.now();
    }
  };
}

/**
 * 带超时与外部 AbortSignal 联动的 fetch
 */
export async function fetchJsonWithAbort(url, options = {}, timeoutMs = 30000, externalSignal = null) {
  if (externalSignal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }
    return await resp.json();
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * 拉取指定角色的聊天存档元数据列表（带 metadata: true 请求支持检查点识别）
 */
export async function fetchCharacterChatsList(avatar, charIndex = -1, signal = null) {
  if (!avatar) return [];
  try {
    const data = await fetchJsonWithAbort('/api/characters/chats', {
      method: 'POST',
      headers: getRequestHeadersSafe(),
      body: JSON.stringify({ avatar_url: avatar, metadata: true }),
    }, 25000, signal);

    if (!data || data.error === true) return [];
    const list = Array.isArray(data) ? data : Object.values(data);
    return list
      .filter(item => item && typeof item === 'object' && item.file_name)
      .sort((a, b) => String(b.file_name).localeCompare(String(a.file_name)));
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
    // 回退酒馆原生 getPastCharacterChats
    if (charIndex >= 0 && cachedScriptMod && typeof cachedScriptMod.getPastCharacterChats === 'function') {
      try {
        const res = await cachedScriptMod.getPastCharacterChats(charIndex);
        return Array.isArray(res) ? res : [];
      } catch { /* ignore */ }
    }
    return [];
  }
}

/**
 * 读取单个聊天文件的全部有效消息数组
 * 优先兼容标准 /api/chats/get，标准化不同后端返回格式
 */
export async function fetchChatMessages(avatar, charName, fileName, signal = null) {
  const cleanFileName = String(fileName || '').replace(/\.jsonl?$/i, '');
  if (!cleanFileName || !avatar) return [];

  const chatData = await fetchJsonWithAbort('/api/chats/get', {
    method: 'POST',
    headers: getRequestHeadersSafe(),
    body: JSON.stringify({
      ch_name: charName,
      avatar_url: avatar,
      file_name: cleanFileName,
    }),
  }, 45000, signal);

  if (Array.isArray(chatData)) return chatData;
  if (chatData && typeof chatData === 'object') {
    if (Array.isArray(chatData.chat)) return chatData.chat;
    if (Array.isArray(chatData.messages)) return chatData.messages;
    return Object.values(chatData).filter(
      item => item && typeof item === 'object' && (item.mes !== undefined || item.is_user !== undefined)
    );
  }
  return [];
}

/**
 * 一键切换到指定角色并打开对应聊天存档（供陪伴日历点击存档跳转）
 */
export async function jumpToCharacterChat(avatar, fileName) {
  const cleanFile = String(fileName || '').replace(/\.jsonl?$/i, '');
  await ensureHostBindings();
  const ctx = getSTContext();
  const chars = getAllCharacters();
  const id = chars.findIndex(c => c && c.avatar === avatar);
  if (id < 0) throw new Error('角色已不存在，请刷新记录');

  const list = await fetchCharacterChatsList(avatar, id);
  const exists = list.some(f => String(f?.file_name || '').replace(/\.jsonl?$/i, '') === cleanFile);
  if (!exists) throw new Error('该聊天存档已删除或改名，请刷新日历记录');

  if (ctx?.isGenerating) throw new Error('请等待当前回复生成完成后再跳转');

  if (ctx && typeof ctx.selectCharacterById === 'function') {
    await ctx.selectCharacterById(id, { chatFile: cleanFile });
  } else if (cachedScriptMod && typeof cachedScriptMod.openCharacterChat === 'function') {
    if (String(ctx?.characterId) !== String(id) && typeof cachedScriptMod.selectCharacterById === 'function') {
      await cachedScriptMod.selectCharacterById(String(id));
    }
    await cachedScriptMod.openCharacterChat(cleanFile);
  } else {
    throw new Error('当前酒馆版本暂不支持自动切换存档');
  }
}

/**
 * 原生确认弹窗（优先使用酒馆 Popup，兼容 iOS / Tauri 桌面端）
 */
export async function showConfirmDialog(message) {
  try {
    const ctx = getSTContext();
    if (ctx && typeof ctx.callGenericPopup === 'function' && ctx.POPUP_TYPE) {
      const res = await ctx.callGenericPopup(message, ctx.POPUP_TYPE.CONFIRM);
      return res === (ctx.POPUP_RESULT?.AFFIRMATIVE ?? 1);
    }
  } catch { /* fallback */ }
  return window.confirm(message);
}

/**
 * 轻提示封装
 */
export function notifyToast(type, message) {
  if (typeof window.toastr !== 'undefined' && typeof window.toastr[type] === 'function') {
    window.toastr[type](message);
  } else {
    console.log(`[CompanionAssistant][${type}]`, message);
  }
}

/**
 * DataURL 转 Blob
 */
export function dataUrlToBlob(dataUrl) {
  const commaIdx = dataUrl.indexOf(',');
  const header = dataUrl.slice(0, commaIdx);
  const mime = (header.match(/data:([^;]+)/) || [])[1] || 'image/png';
  const bin = atob(dataUrl.slice(commaIdx + 1));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

/**
 * 跨端保存或系统分享图片（适配 Tauri 移动端 Web Share API、桌面端 Blob 下载及长按兜底）
 */
export async function saveOrShareImage(dataUrl, filename = '陪伴卡片.png', preferSystemShare = false) {
  if (!dataUrl) return;
  const blob = dataUrlToBlob(dataUrl);

  // 移动端或用户主动点击“系统分享”时，优先尝试 Web Share API (可直接存手机相册或发微信/QQ)
  if (preferSystemShare || (isTauriEnv() && isMobileDevice())) {
    try {
      const file = new File([blob], filename, { type: 'image/png' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          files: [file],
          title: filename,
        });
        return;
      }
    } catch (err) {
      if (err?.name === 'AbortError') return; // 用户取消分享面板不报错
    }
  }

  try {
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.download = filename;
    link.href = objectUrl;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 12000);
  } catch {
    const link = document.createElement('a');
    link.download = filename;
    link.href = dataUrl;
    link.click();
  }

  if (isTauriEnv() || isMobileDevice()) {
    notifyToast('info', '若未弹出下载提示，可点击「复制图片」或长按预览图保存');
  }
}

/**
 * 一键复制高清卡片到系统剪贴板（桌面端 Tauri / 浏览器极佳体验）
 */
export async function copyImageToClipboard(dataUrl) {
  if (!dataUrl) return false;
  try {
    if (!navigator.clipboard || typeof window.ClipboardItem === 'undefined') {
      notifyToast('warning', '当前环境不支持直接复制图片，请长按图片或使用保存按钮');
      return false;
    }
    const blob = dataUrlToBlob(dataUrl);
    await navigator.clipboard.write([
      new window.ClipboardItem({ [blob.type || 'image/png']: blob }),
    ]);
    notifyToast('success', '图片已复制到剪贴板');
    return true;
  } catch (err) {
    console.warn('[CompanionAssistant] Clipboard copy failed:', err);
    notifyToast('warning', '复制失败，请长按预览图复制或点击保存图片');
    return false;
  }
}

/**
 * 导出 JSON 备份文件（兼容 Tauri 移动端系统分享导出）
 */
export async function exportJsonBackupFile(payloadObj, filename) {
  const jsonText = JSON.stringify(payloadObj, null, 2);
  const blob = new Blob([jsonText], { type: 'application/json' });

  if (isTauriEnv() && isMobileDevice()) {
    try {
      const file = new File([blob], filename, { type: 'application/json' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: filename });
        return;
      }
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ============================================================================
// 本地楼层短指纹库（不写入 settings.json，防止配置文件膨胀；
// 优先使用 TauriTavern extension.store，自动回退 IndexedDB）
// ============================================================================
const IDB_NAME = 'CompanionAssistantLocalCache';
const IDB_STORE = 'fileFloorHashes';
let idbPromise = null;

function openLocalHashDB() {
  if (idbPromise) return idbPromise;
  idbPromise = new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') { resolve(null); return; }
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return idbPromise;
}

export async function getLocalFileRecords(avatarKey) {
  if (!avatarKey) return null;
  // 1. 尝试 TauriTavern extension.store (若宿主暴露标准 getJson / get 接口)
  try {
    const ttStore = window.__TAURITAVERN__?.api?.extension?.store;
    if (ttStore && typeof ttStore.getJson === 'function') {
      const val = await ttStore.getJson('companion_assistant_hashes', avatarKey);
      if (val && typeof val === 'object') return val;
    }
  } catch { /* fallback to IDB */ }

  const db = await openLocalHashDB();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(avatarKey);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function setLocalFileRecords(avatarKey, data) {
  if (!avatarKey) return;
  try {
    const ttStore = window.__TAURITAVERN__?.api?.extension?.store;
    if (ttStore && typeof ttStore.setJson === 'function') {
      await ttStore.setJson('companion_assistant_hashes', avatarKey, data);
    }
  } catch { /* fallback to IDB */ }

  const db = await openLocalHashDB();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(data, avatarKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearAllLocalFileRecords() {
  try {
    const db = await openLocalHashDB();
    if (db) {
      await new Promise((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    }
  } catch { /* ignore */ }
}
