// 跨端同步存储层（基于 SillyTavern / TauriTavern extension_settings，支持 TT-Sync 电脑/手机双向直接继承）
// 统一管理：插件设置、已删除聊天存档账本、紧凑型增量统计与每日日历快照、旧版数据迁移与备份导入导出

import {
  EXTENSION_KEY,
  LEGACY_EXTENSION_KEY,
  BACKUP_TYPE,
  LEGACY_BACKUP_TYPE,
  DEFAULT_SETTINGS,
  MIN_VALID_TIMESTAMP,
  CACHE_SCHEMA_VER,
} from './constants.js';
import {
  getExtensionSettingsRoot,
  triggerSaveSettings,
  characterExists,
  getCurrentCharacterInfo,
  getLocalSyncCacheMirror,
  setLocalSyncCacheMirror,
  clearAllLocalFileRecords,
} from './tauri-bridge.js';
import { inferParentChatId, parseChatItemsCount } from './dedup.js';

let storageDirty = false;
let batchSaveTimer = null;
let mirrorHydratePromise = null;

/**
 * 确保并获取 extension_settings.companion_assistant 结构树
 */
export function getPluginStore() {
  const root = getExtensionSettingsRoot();
  if (!root[EXTENSION_KEY] || typeof root[EXTENSION_KEY] !== 'object') {
    root[EXTENSION_KEY] = {};
  }
  const store = root[EXTENSION_KEY];
  if (!store.v) store.v = 2;

  // 1. 设置项（深拷贝补全默认值，并将旧版双开关平滑归并为唯一 dedupEnabled 总开关）
  if (!store.settings || typeof store.settings !== 'object') {
    store.settings = {};
  }
  if (store.settings.dedupEnabled === undefined) {
    if (typeof store.settings.dedupBranches === 'boolean' || typeof store.settings.dedupFloors === 'boolean') {
      store.settings.dedupEnabled = Boolean(store.settings.dedupBranches || store.settings.dedupFloors);
    } else {
      store.settings.dedupEnabled = true;
    }
  }
  for (const [k, defVal] of Object.entries(DEFAULT_SETTINGS)) {
    if (store.settings[k] === undefined) {
      store.settings[k] = (defVal && typeof defVal === 'object') ? { ...defVal } : defVal;
    } else if (defVal && typeof defVal === 'object' && typeof store.settings[k] === 'object') {
      store.settings[k] = { ...defVal, ...store.settings[k] };
    }
  }
  store.settings.dedupBranches = Boolean(store.settings.dedupEnabled);
  store.settings.dedupFloors = Boolean(store.settings.dedupEnabled);

  // 2. 已删除聊天与初遇时间兜底账本
  if (!store.archive || typeof store.archive !== 'object') {
    store.archive = { chars: {} };
  }
  if (!store.archive.chars || typeof store.archive.chars !== 'object') {
    store.archive.chars = {};
  }

  // 3. 角色级紧凑增量缓存（随 TT-Sync 跨端继承：手机端零重扫直接读取统计与日历）
  if (!store.cache || typeof store.cache !== 'object') {
    store.cache = { chars: {} };
  }
  if (!store.cache.chars || typeof store.cache.chars !== 'object') {
    store.cache.chars = {};
  }

  return store;
}

export function getSettings() {
  return getPluginStore().settings;
}

export function isDedupEnabled(settings = getSettings()) {
  if (typeof settings?.dedupEnabled === 'boolean') return settings.dedupEnabled;
  return Boolean(settings?.dedupBranches || settings?.dedupFloors);
}

export function updateSettings(patch) {
  const settings = getSettings();
  const nextPatch = { ...patch };
  if (typeof nextPatch.dedupEnabled === 'boolean') {
    nextPatch.dedupBranches = nextPatch.dedupEnabled;
    nextPatch.dedupFloors = nextPatch.dedupEnabled;
  } else if (typeof nextPatch.dedupBranches === 'boolean' || typeof nextPatch.dedupFloors === 'boolean') {
    const unified = Boolean(
      (typeof nextPatch.dedupBranches === 'boolean' ? nextPatch.dedupBranches : settings.dedupBranches) ||
      (typeof nextPatch.dedupFloors === 'boolean' ? nextPatch.dedupFloors : settings.dedupFloors)
    );
    nextPatch.dedupEnabled = unified;
    nextPatch.dedupBranches = unified;
    nextPatch.dedupFloors = unified;
  }
  Object.assign(settings, nextPatch);
  markStorageDirty(true);
  return settings;
}

export function getArchive() {
  return getPluginStore().archive;
}

export function getSyncCache() {
  return getPluginStore().cache;
}

export function getCharSyncCache(avatarKey, charName = '') {
  if (!avatarKey) return null;
  const cache = getSyncCache();
  if (!cache.chars[avatarKey] || typeof cache.chars[avatarKey] !== 'object') {
    cache.chars[avatarKey] = {
      name: charName || '',
      et: null,
      wordRatio: 0,
      files: {},
      summary: null,
    };
  }
  const entry = cache.chars[avatarKey];
  if (!entry.files || typeof entry.files !== 'object') entry.files = {};
  if (charName && charName !== '未知角色' && entry.name !== charName) {
    entry.name = charName;
  }
  return entry;
}

/**
 * 标记存储有变更；批量扫描期间传 immediate=false，避免在循环中高频写 settings.json
 */
export function markStorageDirty(autoFlush = false) {
  storageDirty = true;
  if (autoFlush) {
    clearTimeout(batchSaveTimer);
    batchSaveTimer = setTimeout(() => {
      flushStorageSave();
    }, 600);
  }
}

/**
 * 将累积的内存变更一次性提交给酒馆持久化，并同步写入本地 IndexedDB 秒级镜像（防止关窗/刷新早于酒馆防抖写盘导致丢进度）
 */
export function flushStorageSave() {
  clearTimeout(batchSaveTimer);
  if (!storageDirty) return;
  storageDirty = false;
  triggerSaveSettings();
  try {
    const charsMap = getPluginStore().cache?.chars;
    if (charsMap && typeof charsMap === 'object') {
      setLocalSyncCacheMirror(charsMap).catch(() => {});
    }
  } catch { /* ignore */ }
}

/**
 * 从本地 IndexedDB 秒存镜像补齐尚未落入 settings.json 的最新扫描进度（幂等，仅在启动/首次扫描前执行一次）
 */
export function ensureLocalCacheMirrorHydrated() {
  if (mirrorHydratePromise) return mirrorHydratePromise;
  mirrorHydratePromise = (async () => {
    try {
      const mirrorChars = await getLocalSyncCacheMirror();
      if (!mirrorChars || typeof mirrorChars !== 'object') return;
      const store = getPluginStore();
      const targetChars = store.cache.chars;
      let restored = 0;

      for (const [avatar, mEntry] of Object.entries(mirrorChars)) {
        if (!avatar || !mEntry || typeof mEntry !== 'object') continue;
        const mHasFiniteSummary = Boolean(
          mEntry.summary?.ver === CACHE_SCHEMA_VER &&
          typeof mEntry.summary?.raw?.w === 'number' &&
          Number.isFinite(mEntry.summary.raw.w) &&
          typeof mEntry.summary?.dedup?.w === 'number' &&
          Number.isFinite(mEntry.summary.dedup.w)
        );
        const mHasValid =
          mHasFiniteSummary ||
          mEntry.lbSnap?.ver === CACHE_SCHEMA_VER ||
          (mEntry.empty === true && mEntry.ver === CACHE_SCHEMA_VER);
        if (!mHasValid) continue;

        const cur = targetChars[avatar];
        const curHasSummary = Boolean(
          cur?.summary?.ver === CACHE_SCHEMA_VER &&
          typeof cur.summary?.raw?.w === 'number' &&
          Number.isFinite(cur.summary.raw.w) &&
          typeof cur.summary?.dedup?.w === 'number' &&
          Number.isFinite(cur.summary.dedup.w)
        );
        const curHasEmpty = cur?.empty === true && cur?.ver === CACHE_SCHEMA_VER;
        const mHasSummary = mHasFiniteSummary;

        // 若 settings.json 中已有跨端同步来的有效 summary/empty，仅在本地镜像时间戳明确更新时才覆盖，确保电脑<->手机同步数据 100% 优先保留
        if (!cur || (!curHasSummary && !curHasEmpty && mHasSummary)) {
          targetChars[avatar] = mEntry;
          restored++;
        } else if ((mEntry.updatedAt || 0) > (cur.updatedAt || 0) && (mHasSummary || !curHasSummary)) {
          targetChars[avatar] = mEntry;
          restored++;
        }
      }

      if (restored > 0) {
        storageDirty = true;
        triggerSaveSettings();
      }
    } catch { /* ignore */ }
  })();
  return mirrorHydratePromise;
}

/**
 * 清空增量扫描缓存（不影响已删除聊天账本与个人设置），用于强制全量重新校准
 */
export async function resetIncrementalCache() {
  const store = getPluginStore();
  store.cache = { chars: {} };
  await clearAllLocalFileRecords();
  markStorageDirty(true);
  flushStorageSave();
}

// ============================================================================
// 原版「羁绊助手 / 酒馆日历」本地与服务端旧数据无损迁移
// ============================================================================

/**
 * 检测是否存在可迁移的原版数据
 */
export function hasLegacyDataAvailable() {
  try {
    const root = getExtensionSettingsRoot();
    if (root[LEGACY_EXTENSION_KEY]?.archive?.chars &&
      Object.keys(root[LEGACY_EXTENSION_KEY].archive.chars).length > 0) {
      return true;
    }
    if (localStorage.getItem('ccs-encounter-cache-v1') || localStorage.getItem('ccs-settings-v1')) {
      return true;
    }
  } catch { /* ignore */ }
  return false;
}

/**
 * 从原版羁绊助手（extension_settings['chat-companion-stats'] + localStorage）合并迁移数据
 * silentAuto=true 时仅在首次初始化且当前库为空时静默自动继承一次
 */
export function migrateFromLegacy(silentAuto = false) {
  const store = getPluginStore();
  if (silentAuto && store.migratedLegacyV1) {
    return { charsMigrated: 0, entriesMigrated: 0 };
  }

  let charsMigrated = 0;
  let entriesMigrated = 0;
  const now = Date.now();

  try {
    // 1. 迁移原版 localStorage 设置与卡片风格
    const rawStyle = localStorage.getItem('ccs-share-style');
    if (rawStyle && (!silentAuto || store.settings.shareStyle === 'modern-light')) {
      store.settings.shareStyle = rawStyle;
    }
    const rawCcsSettings = localStorage.getItem('ccs-settings-v1');
    if (rawCcsSettings) {
      const parsed = JSON.parse(rawCcsSettings);
      if (parsed && typeof parsed === 'object') {
        if (typeof parsed.excludeCheckpoints === 'boolean') {
          store.settings.dedupEnabled = parsed.excludeCheckpoints;
          store.settings.dedupBranches = parsed.excludeCheckpoints;
          store.settings.dedupFloors = parsed.excludeCheckpoints;
        }
        if (typeof parsed.showDeletedChats === 'boolean') {
          store.settings.showDeletedChats = parsed.showDeletedChats;
        }
      }
    }
    const rawTcalMerge = localStorage.getItem('tcal-merge-copies');
    if (rawTcalMerge === 'true') {
      store.settings.dedupEnabled = true;
      store.settings.dedupBranches = true;
      store.settings.dedupFloors = true;
    }

    // 2. 迁移原版 localStorage 中的初遇时间缓存与字数密度缓存 -> 同步层 cache
    const rawEncCache = localStorage.getItem('ccs-encounter-cache-v1');
    if (rawEncCache) {
      const parsed = JSON.parse(rawEncCache);
      for (const [avatar, val] of Object.entries(parsed?.encounters || {})) {
        if (val && val.t && val.t > MIN_VALID_TIMESTAMP && val.t <= now) {
          const cEntry = getCharSyncCache(avatar);
          if (!cEntry.et || val.t < cEntry.et) {
            cEntry.et = val.t;
            charsMigrated++;
          }
        }
      }
      for (const [avatar, ratio] of Object.entries(parsed?.wordRatios || {})) {
        if (typeof ratio === 'number' && ratio > 0) {
          const cEntry = getCharSyncCache(avatar);
          if (!cEntry.wordRatio) cEntry.wordRatio = ratio;
        }
      }
    }

    // 3. 迁移原版 extension_settings['chat-companion-stats'].archive 已删除聊天账本
    const root = getExtensionSettingsRoot();
    const legacyChars = root[LEGACY_EXTENSION_KEY]?.archive?.chars;
    if (legacyChars && typeof legacyChars === 'object') {
      for (const [avatar, incRec] of Object.entries(legacyChars)) {
        const merged = mergeSingleCharacterArchive(store.archive, avatar, incRec, now);
        if (merged > 0) {
          charsMigrated++;
          entriesMigrated += merged;
        }
      }
    }

    store.migratedLegacyV1 = true;
    markStorageDirty(true);
    flushStorageSave();
  } catch (err) {
    console.warn('[CompanionAssistant] Legacy migration warning:', err);
  }

  return { charsMigrated, entriesMigrated };
}

function mergeSingleCharacterArchive(targetArchive, avatar, incRec, now) {
  if (!incRec || typeof incRec !== 'object') return 0;
  const rec = targetArchive.chars[avatar] = targetArchive.chars[avatar] || { name: '', chats: {} };
  if (!rec.chats || typeof rec.chats !== 'object') rec.chats = {};
  let added = 0;

  if (!rec.name && incRec.name) {
    rec.name = String(incRec.name);
  }
  const incFm = parseInt(incRec.fm, 10) || 0;
  if (incFm > MIN_VALID_TIMESTAMP && incFm <= now && (!rec.fm || incFm < rec.fm)) {
    rec.fm = incFm;
    added++;
  }

  for (const [id, e] of Object.entries(incRec.chats || {})) {
    if (!e || typeof e !== 'object') continue;
    const incN = parseChatItemsCount(e.n);
    if (incN <= 1) continue;
    const cur = rec.chats[id];
    if (cur && !cur.gone) continue; // 本地活文件以实时为准
    if (!cur || incN > parseChatItemsCount(cur.n)) {
      rec.chats[id] = {
        itg: e.itg ? String(e.itg) : (cur?.itg || null),
        n: incN,
        fs: e.fs ? String(e.fs) : '',
        lm: e.lm ? String(e.lm) : '',
        mc: e.mc ? String(e.mc) : (cur?.mc || null),
        gone: e.gone ? (parseInt(e.gone, 10) || now) : null,
      };
      added++;
    }
  }
  return added;
}

// ============================================================================
// 已删除聊天存档账本：常驻快照、冻结认领与管理
// ============================================================================

/**
 * 更新某角色的聊天存档账本（注意：仅标记 dirty，不在循环内立即触发写盘！）
 * 若开启了 showDeletedChats，则将已删除（gone）的聊天合成为同构条目一并返回。
 */
export function applyChatArchiveSnapshot(avatarKey, charName, chats, autoFlush = false) {
  if (!avatarKey || typeof avatarKey !== 'string' || !Array.isArray(chats)) return chats;
  try {
    const archive = getArchive();
    const settings = getSettings();
    const rec = archive.chars[avatarKey] = archive.chars[avatarKey] || { name: '', chats: {} };
    if (!rec.chats || typeof rec.chats !== 'object') rec.chats = {};
    let dirty = false;

    if (charName && charName !== '未知角色' && rec.name !== charName) {
      rec.name = charName;
      dirty = true;
    }

    const liveIds = new Set();
    for (const chat of chats) {
      const id = String(chat.file_name || '').replace(/\.jsonl?$/i, '');
      if (id) liveIds.add(id);
    }

    // 冻结已消失的文件；≤1 楼的纯开场白废档直接清理
    for (const [id, e] of Object.entries(rec.chats)) {
      if (liveIds.has(id)) continue;
      if (parseChatItemsCount(e.n) <= 1) {
        delete rec.chats[id];
        dirty = true;
        continue;
      }
      if (!e.gone) {
        e.gone = Date.now();
        dirty = true;
      }
    }

    // 更新在世文件快照 + 依据 integrity 认领改名/重新导入的旧档
    for (const chat of chats) {
      const id = String(chat.file_name || '').replace(/\.jsonl?$/i, '');
      if (!id) continue;
      const itg = chat.chat_metadata?.integrity || null;
      let old = rec.chats[id];

      if (!old && itg) {
        const claims = Object.keys(rec.chats).filter(
          k => rec.chats[k].gone && rec.chats[k].itg === itg && !liveIds.has(k)
        );
        if (claims.length === 1) {
          old = rec.chats[claims[0]];
          delete rec.chats[claims[0]];
          dirty = true;
        }
      }

      const entry = {
        itg: itg || old?.itg || null,
        n: parseChatItemsCount(chat.chat_items),
        fs: chat.file_size || '',
        lm: chat.last_mes || '',
        mc: inferParentChatId(chat, liveIds) || old?.mc || null,
        gone: null,
      };

      if (
        !old ||
        old.itg !== entry.itg ||
        old.n !== entry.n ||
        old.fs !== entry.fs ||
        old.lm !== entry.lm ||
        old.mc !== entry.mc ||
        old.gone
      ) {
        rec.chats[id] = entry;
        dirty = true;
      }
    }

    if (dirty) markStorageDirty(autoFlush);

    if (!settings.showDeletedChats) return chats;

    const merged = chats.slice();
    for (const [id, e] of Object.entries(rec.chats)) {
      if (!e.gone) continue;
      merged.push({
        file_name: `${id}.jsonl`,
        chat_items: e.n,
        file_size: e.fs,
        last_mes: e.lm,
        chat_metadata: {
          main_chat: e.mc || undefined,
          integrity: e.itg || undefined,
        },
        cas_archived: true,
      });
    }
    return merged;
  } catch (err) {
    console.warn('[CompanionAssistant] applyChatArchiveSnapshot error:', err);
    return chats;
  }
}

/**
 * 合并账本记录的最早初遇时间兜底
 */
export function mergeArchiveFirstMet(avatarKey, currentFirstTime, autoFlush = false) {
  if (!avatarKey || typeof avatarKey !== 'string') return currentFirstTime;
  try {
    const archive = getArchive();
    const rec = archive.chars[avatarKey];
    if (!rec) return currentFirstTime;

    const curDate = currentFirstTime instanceof Date
      ? currentFirstTime
      : (currentFirstTime ? new Date(currentFirstTime) : null);
    const curMs = (curDate && Number.isFinite(curDate.getTime()) && curDate.getTime() > MIN_VALID_TIMESTAMP)
      ? curDate.getTime()
      : null;

    const best = (rec.fm && curMs) ? Math.min(rec.fm, curMs) : (rec.fm || curMs);
    if (!best) return currentFirstTime;

    if (best !== rec.fm) {
      rec.fm = best;
      markStorageDirty(autoFlush);
    }
    return getSettings().showDeletedChats ? new Date(best) : currentFirstTime;
  } catch {
    return currentFirstTime;
  }
}

/**
 * 响应酒馆 CHAT_DELETED 事件：即时冻结被删存档
 */
export function handleChatDeletedEvent(fileName) {
  try {
    const id = String(fileName || '').replace(/\.jsonl?$/i, '');
    if (!id) return false;
    const archive = getArchive();
    const curChar = getCurrentCharacterInfo();
    const curAvatar = curChar?.avatar;
    const hasLive = a => {
      const e = archive.chars[a]?.chats?.[id];
      return Boolean(e && !e.gone);
    };
    const owners = (curAvatar && hasLive(curAvatar))
      ? [curAvatar]
      : Object.keys(archive.chars).filter(hasLive);

    if (owners.length !== 1) return false;
    const rec = archive.chars[owners[0]];
    const e = rec.chats[id];
    if ((parseInt(e.n, 10) || 0) <= 1) delete rec.chats[id];
    else e.gone = Date.now();
    markStorageDirty(true);
    return true;
  } catch {
    return false;
  }
}

/**
 * 统计当前账本中已删除（含角色已删）的存档总条数
 */
export function countFrozenArchiveEntries() {
  let count = 0;
  for (const [avatar, rec] of Object.entries(getArchive().chars)) {
    const charDeleted = !characterExists(avatar);
    for (const e of Object.values(rec.chats || {})) {
      if ((parseInt(e.n, 10) || 0) <= 1) continue;
      if (e.gone || charDeleted) count++;
    }
  }
  return count;
}

/**
 * 获取分组后的已删除存档列表供管理弹窗渲染
 */
export function getFrozenArchiveGroups() {
  const archive = getArchive();
  const groups = [];
  for (const [avatar, rec] of Object.entries(archive.chars)) {
    const charDeleted = !characterExists(avatar);
    const entries = [];
    for (const [id, e] of Object.entries(rec.chats || {})) {
      if ((parseInt(e.n, 10) || 0) <= 1) continue;
      if (!e.gone && !charDeleted) continue;
      entries.push({
        id,
        n: e.n || 0,
        fs: e.fs || '',
        gone: e.gone,
      });
    }
    if (entries.length === 0) continue;
    entries.sort((a, b) => (b.gone || 0) - (a.gone || 0));
    groups.push({
      avatar,
      name: rec.name || avatar.replace(/\.png$/i, ''),
      charDeleted,
      entries,
    });
  }
  groups.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  return groups;
}

export function deleteArchiveCharacterRecords(avatar) {
  const archive = getArchive();
  const rec = archive.chars[avatar];
  if (!rec) return;
  if (characterExists(avatar)) {
    for (const [id, e] of Object.entries(rec.chats || {})) {
      if (e.gone) delete rec.chats[id];
    }
    delete rec.fm;
  } else {
    delete archive.chars[avatar];
  }
  markStorageDirty(true);
}

export function deleteSelectedArchiveEntries(items) {
  const archive = getArchive();
  for (const { avatar, id } of items) {
    const rec = archive.chars[avatar];
    if (rec && rec.chats) delete rec.chats[id];
  }
  markStorageDirty(true);
}

export function clearAllFrozenArchiveRecords() {
  const archive = getArchive();
  for (const [avatar, rec] of Object.entries(archive.chars)) {
    if (!characterExists(avatar)) {
      delete archive.chars[avatar];
      continue;
    }
    for (const [id, e] of Object.entries(rec.chats || {})) {
      if (e.gone) delete rec.chats[id];
    }
    delete rec.fm;
  }
  markStorageDirty(true);
}

// ============================================================================
// 数据备份导出与导入（同时兼容陪伴助手 v2 与原版羁绊助手 v1 备份格式）
// ============================================================================

export function buildBackupPayload() {
  const store = getPluginStore();
  return {
    type: BACKUP_TYPE,
    version: 2,
    exportedAt: new Date().toISOString(),
    settings: store.settings,
    archive: store.archive,
    cache: store.cache,
  };
}

export function mergeImportedBackup(data) {
  if (!data || typeof data !== 'object') {
    throw new Error('无效的备份数据');
  }
  const isV2 = data.type === BACKUP_TYPE;
  const isLegacyV1 = data.type === LEGACY_BACKUP_TYPE;
  if ((!isV2 && !isLegacyV1) || !data.archive || typeof data.archive !== 'object') {
    throw new Error('不是陪伴助手或原版羁绊助手导出的备份文件');
  }

  const store = getPluginStore();
  const now = Date.now();
  let mergedEntries = 0;

  // 1. 合并已删除聊天账本
  for (const [avatar, incRec] of Object.entries(data.archive.chars || {})) {
    mergedEntries += mergeSingleCharacterArchive(store.archive, avatar, incRec, now);
  }

  // 2. 合并设置（兼容新旧字段名）
  if (data.settings && typeof data.settings === 'object') {
    if (isV2) {
      for (const k of Object.keys(DEFAULT_SETTINGS)) {
        if (data.settings[k] !== undefined) {
          store.settings[k] = data.settings[k];
        }
      }
      if (data.settings.dedupEnabled === undefined) {
        store.settings.dedupEnabled = Boolean(data.settings.dedupBranches || data.settings.dedupFloors);
      }
      store.settings.dedupBranches = Boolean(store.settings.dedupEnabled);
      store.settings.dedupFloors = Boolean(store.settings.dedupEnabled);
    } else {
      if (typeof data.settings.excludeCheckpoints === 'boolean') {
        store.settings.dedupEnabled = data.settings.excludeCheckpoints;
        store.settings.dedupBranches = data.settings.excludeCheckpoints;
        store.settings.dedupFloors = data.settings.excludeCheckpoints;
      }
      if (typeof data.settings.showDeletedChats === 'boolean') {
        store.settings.showDeletedChats = data.settings.showDeletedChats;
      }
    }
  }

  // 3. 合并增量缓存（兼容 v4 跨端完整继承与 v1 旧版备份）
  if (isV2 && data.cache?.chars && typeof data.cache.chars === 'object') {
    for (const [avatar, incCache] of Object.entries(data.cache.chars)) {
      if (!incCache || typeof incCache !== 'object') continue;
      const curCache = getCharSyncCache(avatar, incCache.name);
      const incNewer = (incCache.updatedAt || 0) >= (curCache.updatedAt || 0);

      if (incCache.et && (!curCache.et || incCache.et < curCache.et)) {
        curCache.et = incCache.et;
      }
      if (incCache.wordRatio && (!curCache.wordRatio || incNewer)) {
        curCache.wordRatio = incCache.wordRatio;
      }
      for (const [fId, fSnap] of Object.entries(incCache.files || {})) {
        if (fSnap?.ver === CACHE_SCHEMA_VER && (!curCache.files[fId] || incNewer)) {
          curCache.files[fId] = fSnap;
        }
      }
      const incSummaryValid = Boolean(
        incCache.summary?.ver === CACHE_SCHEMA_VER &&
        typeof incCache.summary?.raw?.w === 'number' &&
        Number.isFinite(incCache.summary.raw.w) &&
        typeof incCache.summary?.dedup?.w === 'number' &&
        Number.isFinite(incCache.summary.dedup.w)
      );
      const curSummaryValid = Boolean(
        curCache.summary?.ver === CACHE_SCHEMA_VER &&
        typeof curCache.summary?.raw?.w === 'number' &&
        Number.isFinite(curCache.summary.raw.w) &&
        typeof curCache.summary?.dedup?.w === 'number' &&
        Number.isFinite(curCache.summary.dedup.w)
      );
      if (incSummaryValid && (!curSummaryValid || incNewer)) {
        curCache.summary = incCache.summary;
        curCache.ver = CACHE_SCHEMA_VER;
        curCache.empty = false;
      }
      if (incCache.lbSnap?.ver === CACHE_SCHEMA_VER && (!curCache.lbSnap || curCache.lbSnap.ver !== CACHE_SCHEMA_VER || incNewer)) {
        curCache.lbSnap = incCache.lbSnap;
      }
      if (incCache.empty && incCache.ver === CACHE_SCHEMA_VER && !curCache.summary) {
        curCache.empty = true;
        curCache.ver = CACHE_SCHEMA_VER;
      }
      if (incCache.updatedAt && incNewer) {
        curCache.updatedAt = incCache.updatedAt;
      }
      if (incCache.checkedStamp && !curCache.checkedStamp && incCache.summary?.ver === CACHE_SCHEMA_VER) {
        curCache.checkedStamp = incCache.checkedStamp;
      }
    }
  } else if (isLegacyV1) {
    for (const [avatar, v] of Object.entries(data.encounters || {})) {
      if (v && v.t && v.t > MIN_VALID_TIMESTAMP && v.t <= now) {
        const curCache = getCharSyncCache(avatar);
        if (!curCache.et || v.t < curCache.et) curCache.et = v.t;
      }
    }
    for (const [avatar, ratio] of Object.entries(data.wordRatios || {})) {
      if (typeof ratio === 'number' && ratio > 0) {
        const curCache = getCharSyncCache(avatar);
        if (!curCache.wordRatio) curCache.wordRatio = ratio;
      }
    }
  }

  markStorageDirty(true);
  flushStorageSave();
  return { mergedEntries };
}
