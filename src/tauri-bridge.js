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
 * 读取单个聊天文件的全部行数组（含第 0 行 chat_metadata 头与全部消息对象）
 * 严格校验服务端返回结构：若后端因超大文件或异常返回 { error } 等非消息结构，明确抛出异常触发无损元数据保底，绝不静默伪装为空数组 []
 */
export async function fetchChatMessages(avatar, charName, fileName, signal = null, timeoutMs = 60000) {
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
  }, timeoutMs, signal);

  if (!chatData) {
    throw new Error('Empty chat payload returned from /api/chats/get');
  }
  if (Array.isArray(chatData)) return chatData;
  if (typeof chatData === 'object') {
    if (chatData.error) {
      throw new Error(typeof chatData.error === 'string' ? chatData.error : 'Backend error reading chat file');
    }
    if (Array.isArray(chatData.chat)) return chatData.chat;
    if (Array.isArray(chatData.messages)) return chatData.messages;
    const keys = Object.keys(chatData);
    // SillyTavern 后端在遇到 0 字节空白新建存档时会返回空对象 {}，应正常视为空数组而非抛错
    if (keys.length === 0) return [];
    const vals = Object.values(chatData).filter(
      item => item && typeof item === 'object' && (item.mes !== undefined || item.is_user !== undefined || item.chat_metadata !== undefined)
    );
    if (vals.length > 0) return vals;
    throw new Error('Unrecognized non-array chat payload from /api/chats/get');
  }
  throw new Error('Invalid chat response type');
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
 * 切换到指定角色的当前/默认聊天界面（支持尚未聊过 0 存档的新角色，供「今日相逢」一键进场）
 */
export async function switchToCharacter(avatar, preferredFileName = '') {
  await ensureHostBindings();
  const ctx = getSTContext();
  const chars = getAllCharacters();
  const id = chars.findIndex(c => c && c.avatar === avatar);
  if (id < 0) throw new Error('未找到该角色卡，可能已被移除');
  if (ctx?.isGenerating) throw new Error('请等待当前回复生成完成后再切换角色');

  const cleanFile = String(preferredFileName || '').replace(/\.jsonl?$/i, '').trim();
  if (cleanFile) {
    try {
      await jumpToCharacterChat(avatar, cleanFile);
      return;
    } catch {
      // 若指定文件不存在则回退为打开该角色默认/最新聊天
    }
  }

  if (ctx && typeof ctx.selectCharacterById === 'function') {
    await ctx.selectCharacterById(id);
    return;
  }
  if (cachedScriptMod && typeof cachedScriptMod.selectCharacterById === 'function') {
    await cachedScriptMod.selectCharacterById(String(id));
    return;
  }
  const domCard = document.querySelector(`.character_select[chid="${id}"]`);
  if (domCard) {
    domCard.click();
    return;
  }
  throw new Error('当前酒馆版本暂不支持自动切换角色');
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

const SYNC_MIRROR_KEY = '__cas_sync_cache_mirror__';

export async function getLocalSyncCacheMirror() {
  try {
    const ttStore = window.__TAURITAVERN__?.api?.extension?.store;
    if (ttStore && typeof ttStore.getJson === 'function') {
      const val = await ttStore.getJson('companion_assistant_hashes', SYNC_MIRROR_KEY);
      if (val && typeof val === 'object') return val;
    }
  } catch { /* fallback to IDB */ }

  const db = await openLocalHashDB();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).get(SYNC_MIRROR_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function setLocalSyncCacheMirror(charsMap) {
  if (!charsMap || typeof charsMap !== 'object') return;
  try {
    const ttStore = window.__TAURITAVERN__?.api?.extension?.store;
    if (ttStore && typeof ttStore.setJson === 'function') {
      await ttStore.setJson('companion_assistant_hashes', SYNC_MIRROR_KEY, charsMap);
    }
  } catch { /* fallback to IDB */ }

  const db = await openLocalHashDB();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).put(charsMap, SYNC_MIRROR_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearAllLocalFileRecords() {
  try {
    const ttStore = window.__TAURITAVERN__?.api?.extension?.store;
    if (ttStore && typeof ttStore.setJson === 'function') {
      await ttStore.setJson('companion_assistant_hashes', SYNC_MIRROR_KEY, {});
    }
  } catch { /* ignore */ }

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

// ============================================================================
// 酒馆实景 DOM & Custom CSS 智能主题取色与不透明底色合成引擎
// ============================================================================
let lastThemeSnapshot = {
  isLight: false,
  hue: 336,
  sat: 38,
  modalBg: '#22242c',
  cardBg: '#2a2d37',
  textColor: '#f1f2f6',
  accentColor: '#7c9eff',
};

function parseCssColorToRgba(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s === 'transparent' || s === 'none' || s === 'initial' || s === 'inherit') return null;

  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      const r = parseInt(hex[0] + hex[0], 16);
      const g = parseInt(hex[1] + hex[1], 16);
      const b = parseInt(hex[2] + hex[2], 16);
      const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
      if ([r, g, b].some(Number.isNaN)) return null;
      return { r, g, b, a };
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      if ([r, g, b].some(Number.isNaN)) return null;
      return { r, g, b, a };
    }
    return null;
  }

  const m = s.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.%]+))?\s*\)/i);
  if (m) {
    const r = Math.max(0, Math.min(255, Math.round(parseFloat(m[1]))));
    const g = Math.max(0, Math.min(255, Math.round(parseFloat(m[2]))));
    const b = Math.max(0, Math.min(255, Math.round(parseFloat(m[3]))));
    let a = 1;
    if (m[4] !== undefined) {
      a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]);
      if (Number.isNaN(a)) a = 1;
    }
    if (a <= 0.01) return null;
    return { r, g, b, a: Math.max(0, Math.min(1, a)) };
  }
  return null;
}

function rgbToHslObj(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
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
    l: Math.round(l * 100),
  };
}

function calcRelLum(r, g, b) {
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

function blendOver(fg, bg) {
  const a = fg.a ?? 1;
  return {
    r: Math.round(fg.r * a + bg.r * (1 - a)),
    g: Math.round(fg.g * a + bg.g * (1 - a)),
    b: Math.round(fg.b * a + bg.b * (1 - a)),
    a: 1,
  };
}

function extractChromaticFromCustomCss() {
  try {
    const cssSources = [];
    const customStyleEl = document.getElementById('customCSS') || document.getElementById('custom-css');
    if (customStyleEl?.textContent) cssSources.push(customStyleEl.textContent);
    const puCss = window.power_user?.custom_css || getSTContext()?.powerUserSettings?.custom_css;
    if (typeof puCss === 'string' && puCss.length > 0) cssSources.push(puCss);

    const fullCss = cssSources.join('\n').slice(0, 80000);
    if (!fullCss) return null;

    const bucketCounts = new Map();
    const colorMatches = fullCss.match(/#[0-9a-fA-F]{6}\b|rgba?\([^)]+\)/g) || [];
    for (const token of colorMatches) {
      const rgba = parseCssColorToRgba(token);
      if (!rgba || rgba.a < 0.25) continue;
      const hsl = rgbToHslObj(rgba.r, rgba.g, rgba.b);
      if (hsl.s >= 16 && hsl.l >= 22 && hsl.l <= 92) {
        // 按 15 度色相桶聚合统计主题的主导有彩色
        const bucket = Math.round(hsl.h / 15) * 15;
        const entry = bucketCounts.get(bucket) || { count: 0, hSum: 0, sSum: 0 };
        entry.count++;
        entry.hSum += hsl.h;
        entry.sSum += hsl.s;
        bucketCounts.set(bucket, entry);
      }
    }

    let best = null;
    for (const entry of bucketCounts.values()) {
      if (!best || entry.count > best.count) best = entry;
    }
    if (best && best.count >= 2) {
      return {
        h: Math.round(best.hSum / best.count) % 360,
        s: Math.round(best.sSum / best.count),
      };
    }
  } catch { /* ignore */ }
  return null;
}

/**
 * 实时采样酒馆当前 DOM 与 CSS 主题，生成 100% 不透明且与用户美化完全融为一体的 --cas-* 变量集
 */
export function syncHostThemeVars() {
  try {
    if (typeof document === 'undefined' || !document.body) return lastThemeSnapshot;
    const rootEl = document.documentElement;
    const rootCs = window.getComputedStyle(rootEl);
    const bodyCs = window.getComputedStyle(document.body);

    const mesEl = document.querySelector('#chat .mes') || document.querySelector('.mes');
    const mesCs = mesEl ? window.getComputedStyle(mesEl) : null;

    // 1. 判定浅色 / 深色主题（优先看聊天气泡或正文的真实字色与背景亮度）
    const textCandidate =
      parseCssColorToRgba(mesCs?.color) ||
      parseCssColorToRgba(rootCs.getPropertyValue('--SmartThemeBodyColor')) ||
      parseCssColorToRgba(bodyCs.color);

    const blurTint = parseCssColorToRgba(rootCs.getPropertyValue('--SmartThemeBlurTintColor'));
    const chatTint = parseCssColorToRgba(rootCs.getPropertyValue('--SmartThemeChatTintColor'));
    const mesBgRaw = parseCssColorToRgba(mesCs?.backgroundColor);

    let isLight = false;
    if (mesBgRaw && mesBgRaw.a >= 0.5) {
      isLight = calcRelLum(mesBgRaw.r, mesBgRaw.g, mesBgRaw.b) > 0.55;
    } else if (textCandidate) {
      isLight = calcRelLum(textCandidate.r, textCandidate.g, textCandidate.b) < 0.45;
    } else if (blurTint) {
      isLight = calcRelLum(blurTint.r, blurTint.g, blurTint.b) > 0.55;
    }

    // 2. 提取真实主题有彩强调色（解决自定义 CSS 主题下 --SmartThemeEmColor 为死灰色的问题）
    let accentHsl = null;

    // 2a. 先检查酒馆顶栏 / 底栏 / 按钮的真实美化色（如 [kuku] 地雷系粉顶栏 #top-settings-holder / #top-bar）
    const chromeSelectors = [
      '#top-settings-holder',
      '#top-bar',
      '#send_form',
      '#extensionsMenuButton',
      '.menu_button',
    ];
    for (const sel of chromeSelectors) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const cs = window.getComputedStyle(el);
      for (const prop of [cs.backgroundColor, cs.borderColor, cs.color]) {
        const c = parseCssColorToRgba(prop);
        if (!c || c.a < 0.25) continue;
        const hsl = rgbToHslObj(c.r, c.g, c.b);
        if (hsl.s >= 14 && hsl.l >= 18 && hsl.l <= 93) {
          accentHsl = hsl;
          break;
        }
      }
      if (accentHsl) break;
    }

    // 2b. 检查 --SmartThemeEmColor / --SmartThemeQuoteColor（仅在非纯灰有彩色时采用）
    if (!accentHsl) {
      for (const varName of ['--SmartThemeEmColor', '--SmartThemeQuoteColor']) {
        const c = parseCssColorToRgba(rootCs.getPropertyValue(varName));
        if (c) {
          const hsl = rgbToHslObj(c.r, c.g, c.b);
          if (hsl.s >= 14) {
            accentHsl = hsl;
            break;
          }
        }
      }
    }

    // 2c. 扫描自定义 CSS 样式表中的高频有彩色
    if (!accentHsl) {
      accentHsl = extractChromaticFromCustomCss();
    }

    const hue = accentHsl ? accentHsl.h : (isLight ? 336 : 222);
    const rawSat = accentHsl ? accentHsl.s : (isLight ? 38 : 65);

    // 3. 合成不透明实色表面（彻底消除半透明主题透底重影，同时保持与原美化一致的柔和质感）
    let modalBg;
    let cardBg;
    let cardHover;
    let inputBg;
    let borderCol;
    let textCol;
    let mutedCol;
    let accentCol;
    let accentHoverCol;
    let accentTextCol;
    let accentSoftCol;

    if (isLight) {
      const solidBase = { r: 255, g: 255, b: 255, a: 1 };
      const mesSolid = mesBgRaw ? blendOver(mesBgRaw, solidBase) : solidBase;
      const mesLum = calcRelLum(mesSolid.r, mesSolid.g, mesSolid.b);

      // 内层卡片跟随 .mes 纯净白卡；外层弹窗采用像 P2 一样的微饱和雾面浅底托出白卡层次
      cardBg = mesLum > 0.85
        ? `rgb(${mesSolid.r}, ${mesSolid.g}, ${mesSolid.b})`
        : '#ffffff';
      modalBg = `hsl(${hue}, ${Math.min(16, Math.round(rawSat * 0.32))}%, 95%)`;
      cardHover = `hsl(${hue}, ${Math.min(22, Math.round(rawSat * 0.4))}%, 97.5%)`;
      inputBg = '#ffffff';
      borderCol = `hsl(${hue}, ${Math.min(18, Math.round(rawSat * 0.35))}%, 87%)`;

      const darkText = (textCandidate && calcRelLum(textCandidate.r, textCandidate.g, textCandidate.b) < 0.42)
        ? `rgb(${textCandidate.r}, ${textCandidate.g}, ${textCandidate.b})`
        : '#3a3538';
      textCol = darkText;
      mutedCol = 'rgba(62, 55, 59, 0.58)';

      // 调校为 P2 同款温柔高级中明度实底按钮色（如 h=336 -> #cf94ae，白字清晰柔和不刺眼）
      const btnSat = Math.max(30, Math.min(56, rawSat));
      const btnLight = (accentHsl && accentHsl.l >= 45 && accentHsl.l <= 72) ? accentHsl.l : 68;
      accentCol = `hsl(${hue}, ${btnSat}%, ${btnLight}%)`;
      accentHoverCol = `hsl(${hue}, ${btnSat}%, ${Math.max(40, btnLight - 6)}%)`;
      accentTextCol = `hsl(${hue}, ${Math.max(36, Math.min(62, btnSat + 6))}%, 48%)`;
      accentSoftCol = `hsla(${hue}, ${btnSat}%, 65%, 0.15)`;
    } else {
      const darkBase = { r: 28, g: 30, b: 37, a: 1 };
      const tintSolid = blurTint
        ? blendOver(blurTint, darkBase)
        : (chatTint ? blendOver(chatTint, darkBase) : darkBase);

      modalBg = `rgb(${tintSolid.r}, ${tintSolid.g}, ${tintSolid.b})`;
      const cardR = Math.min(255, tintSolid.r + 11);
      const cardG = Math.min(255, tintSolid.g + 12);
      const cardB = Math.min(255, tintSolid.b + 15);
      cardBg = `rgb(${cardR}, ${cardG}, ${cardB})`;
      cardHover = `rgb(${Math.min(255, cardR + 10)}, ${Math.min(255, cardG + 10)}, ${Math.min(255, cardB + 12)})`;
      inputBg = `rgb(${Math.max(14, tintSolid.r - 4)}, ${Math.max(15, tintSolid.g - 4)}, ${Math.max(18, tintSolid.b - 4)})`;
      borderCol = 'rgba(255, 255, 255, 0.12)';

      const lightText = (textCandidate && calcRelLum(textCandidate.r, textCandidate.g, textCandidate.b) > 0.5)
        ? `rgb(${textCandidate.r}, ${textCandidate.g}, ${textCandidate.b})`
        : '#f1f2f6';
      textCol = lightText;
      mutedCol = 'rgba(238, 240, 246, 0.62)';

      const btnSat = Math.max(36, Math.min(72, rawSat));
      const btnLight = (accentHsl && accentHsl.l >= 46 && accentHsl.l <= 66) ? accentHsl.l : 58;
      accentCol = `hsl(${hue}, ${btnSat}%, ${btnLight}%)`;
      accentHoverCol = `hsl(${hue}, ${btnSat}%, ${Math.min(74, btnLight + 6)}%)`;
      accentTextCol = `hsl(${hue}, ${Math.min(80, btnSat + 8)}%, 72%)`;
      accentSoftCol = `hsla(${hue}, ${btnSat}%, 60%, 0.18)`;
    }

    const vars = {
      '--cas-modal-bg': modalBg,
      '--cas-card-bg': cardBg,
      '--cas-card-hover': cardHover,
      '--cas-input-bg': inputBg,
      '--cas-border': borderCol,
      '--cas-text': textCol,
      '--cas-muted': mutedCol,
      '--cas-accent': accentCol,
      '--cas-accent-hover': accentHoverCol,
      '--cas-accent-text': accentTextCol,
      '--cas-accent-soft': accentSoftCol,
      '--cas-accent-contrast': '#ffffff',
      '--cas-shadow': isLight
        ? '0 18px 48px rgba(45, 35, 42, 0.16)'
        : '0 22px 56px rgba(0, 0, 0, 0.55)',
    };

    for (const [k, v] of Object.entries(vars)) {
      rootEl.style.setProperty(k, v);
    }
    rootEl.setAttribute('data-cas-theme', isLight ? 'light' : 'dark');

    lastThemeSnapshot = {
      isLight,
      hue,
      sat: rawSat,
      modalBg,
      cardBg,
      textColor: textCol,
      accentColor: accentCol,
      accentTextColor: accentTextCol,
    };
  } catch (err) {
    console.warn('[CompanionAssistant] syncHostThemeVars warning:', err);
  }
  return lastThemeSnapshot;
}

export function getHostThemeSnapshot() {
  return lastThemeSnapshot;
}

let themeObserverAttached = false;
export function observeHostThemeChanges() {
  if (themeObserverAttached || typeof MutationObserver === 'undefined') return;
  themeObserverAttached = true;

  let debounceTimer = null;
  const schedule = () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => syncHostThemeVars(), 250);
  };

  const obs = new MutationObserver(schedule);
  if (document.documentElement) {
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
  }
  if (document.body) {
    obs.observe(document.body, { attributes: true, attributeFilter: ['style', 'class'] });
  }
  const customStyleEl = document.getElementById('customCSS') || document.getElementById('custom-css');
  if (customStyleEl) {
    obs.observe(customStyleEl, { childList: true, characterData: true, subtree: true });
  }
}

