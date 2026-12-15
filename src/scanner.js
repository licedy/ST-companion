// 防卡死流式/增量统计扫描引擎
// 一次增量扫描同时服务于：主面板统计、查看更多（详细统计+羁绊指数）、全局排行、陪伴日历
// 核心保障：
// 1. 角色级活跃戳 (checkedStamp) + 文件级指纹 (sig) 双层增量命中：未变动角色 0 网络请求直接秒开
// 2. 时间切片 (Time-Slicing) 让步：每 12ms 主动释放主线程，TauriTavern 570+ 角色卡绝不假死
// 3. 排行榜双口径快照 (lbSnap: raw + dedup) 持久化：秒开排行、0ms 实时切换去重开关
// 4. 全链路 AbortController 支持随时中断 + 断点续扫检查点落盘

import {
  getAllCharacters,
  getCurrentCharacterInfo,
  getCharacterAvatarUrlByFile,
  fetchCharacterChatsList,
  fetchChatMessages,
  createTimeSlicer,
  yieldToMain,
  isTauriEnv,
  isMobileDevice,
  getLocalFileRecords,
  setLocalFileRecords,
} from './tauri-bridge.js';
import {
  parseTavernDate,
  parseTimeFromFilename,
  parseFileSizeToBytes,
  formatBytes,
  toDayKey,
  toHHMM,
  calcCompanionshipDays,
} from './date-utils.js';
import {
  hash53,
  cleanAndCountMessage,
  computeMessageFloorHash,
  computeBranchLineageHash,
  filterDuplicateBranchChats,
} from './dedup.js';
import {
  getSettings,
  getArchive,
  getSyncCache,
  getCharSyncCache,
  applyChatArchiveSnapshot,
  mergeArchiveFirstMet,
  markStorageDirty,
  flushStorageSave,
} from './storage.js';
import { calculateAdvancedStatsFromDayMap } from './bond-index.js';

// 各场景独立的 AbortController 槽位，切角色/关弹窗/点停止时立即取消对应后台任务
const activeControllers = {
  panel: null,
  deep: null,
  leaderboard: null,
  calendar: null,
};

export function startScopedAbortController(scope) {
  cancelScopedScan(scope);
  const ctrl = new AbortController();
  activeControllers[scope] = ctrl;
  return ctrl;
}

export function cancelScopedScan(scope) {
  const prev = activeControllers[scope];
  if (prev) {
    try { prev.abort(); } catch { /* ignore */ }
    activeControllers[scope] = null;
  }
}

export function isScanActive(scope) {
  return Boolean(activeControllers[scope] && !activeControllers[scope].signal.aborted);
}

function stripExt(fileName) {
  return String(fileName || '').replace(/\.jsonl?$/i, '');
}

/**
 * 提取酒馆角色对象上的轻量活跃戳（无聊天变动时恒定不变，用于跳过 500+ 未变动角色的 HTTP 请求）
 */
export function getCharActivityStamp(char) {
  if (!char || typeof char !== 'object') return '';
  return `${char.date_last_chat || 0}|${char.chat || ''}|${char.chat_size || 0}`;
}

function findCharObjByAvatar(avatar) {
  if (!avatar) return null;
  const all = getAllCharacters();
  for (let i = 0; i < all.length; i++) {
    if (all[i]?.avatar === avatar) return all[i];
  }
  return null;
}

/**
 * 构造单文件变更指纹：楼数 + 字节大小 + 最后消息摘要
 */
export function computeFileSig(chat) {
  const items = parseInt(chat?.chat_items, 10) || 0;
  const bytes = Math.round(parseFileSizeToBytes(chat?.file_size));
  const lm = String(chat?.last_mes || '').slice(0, 24);
  return `${items}|${bytes}|${lm}`;
}

/**
 * 构造角色名下所有在世存档集合的整体指纹（用于跨端同步零秒命中判断）
 */
export function computeCharacterFilesSetSig(liveChats) {
  if (!Array.isArray(liveChats) || liveChats.length === 0) return 'empty';
  const parts = liveChats
    .map(c => `${stripExt(c.file_name)}:${computeFileSig(c)}`)
    .sort();
  return `${parts.length}:${hash53(parts.join('||'))}`;
}

/**
 * 根据在世聊天元数据列表，一次性计算排行榜所需的「原始口径」与「分支去重口径」轻量快照
 */
function buildLbSnapFromLiveChats(liveChats, charCache) {
  const filesSig = computeCharacterFilesSetSig(liveChats);
  if (!Array.isArray(liveChats) || liveChats.length === 0) {
    return { filesSig: 'empty', raw: null, dedup: null };
  }

  function summarizeList(list) {
    let m = 0;
    let b = 0;
    let earliest = charCache?.et ? new Date(charCache.et) : null;
    let active = false;

    for (const c of list) {
      const n = parseInt(c.chat_items, 10) || 0;
      const bytes = Math.round(parseFileSizeToBytes(c.file_size));
      m += n;
      b += bytes;
      if (n > 1 || (n === 0 && bytes > 5 * 1024)) active = true;
      const t = parseTimeFromFilename(c.file_name);
      if (t?.dateObject && (!earliest || t.dateObject < earliest)) {
        earliest = t.dateObject;
      }
    }

    if (!earliest) {
      for (const c of list) {
        const lmDate = c.last_mes ? parseTavernDate(c.last_mes) : null;
        if (lmDate && (!earliest || lmDate < earliest)) earliest = lmDate;
      }
    }

    return {
      m,
      b,
      et: earliest ? earliest.getTime() : null,
      active: active ? 1 : 0,
    };
  }

  const dedupChats = filterDuplicateBranchChats(liveChats, charCache?.files);
  return {
    filesSig,
    raw: summarizeList(liveChats),
    dedup: summarizeList(dedupChats),
  };
}

/**
 * 从账本中获取某角色已删除（gone）的存档合成列表
 */
function getArchivedChatsForAvatar(avatar) {
  const rec = getArchive().chars?.[avatar];
  if (!rec?.chats) return [];
  const out = [];
  for (const [id, e] of Object.entries(rec.chats)) {
    if (!e?.gone) continue;
    if ((parseInt(e.n, 10) || 0) <= 1) continue;
    out.push({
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
  return out;
}

/**
 * 根据当前去重设置，从角色的预聚合 summary 中选取对应口径的数据
 * 四种预聚合口径随时切换 0ms 生效：
 * - raw: 不去重
 * - longest: 仅去除重复分支（同一家族保留最长主线）
 * - mergeDedup: 跨全部分支合并去除重复楼层（公共前置楼层只计 1 次，各分支独有剧情全保留）
 * - longestDedup: 仅保留最长主线分支 + 剔除主线内部的重复刷屏楼层
 */
export function pickModeFromSummary(summary, settings = getSettings()) {
  if (!summary) return null;
  const { dedupBranches, branchStrategy, dedupFloors } = settings;

  if (dedupBranches && dedupFloors) {
    if (branchStrategy === 'longest') {
      return summary.longestDedup || summary.mergeDedup || summary.raw;
    }
    return summary.mergeDedup || summary.longestDedup || summary.raw;
  }
  if (dedupFloors) {
    return summary.mergeDedup || summary.raw;
  }
  if (dedupBranches) {
    return summary.longest || summary.raw;
  }
  return summary.raw;
}

/**
 * 将紧凑日历字典 { "YYYY-MM-DD": [u, c, firstHHMM, lastHHMM, [fileIdx...]] } 转为按天总楼数 dayMap
 */
function compactDaysToCountMap(compactDays) {
  const dayMap = {};
  if (!compactDays || typeof compactDays !== 'object') return dayMap;
  for (const [day, arr] of Object.entries(compactDays)) {
    if (Array.isArray(arr)) {
      const total = (arr[0] || 0) + (arr[1] || 0);
      if (total > 0) dayMap[day] = total;
    }
  }
  return dayMap;
}

/**
 * 对单个角色的单个聊天文件执行分片解析
 * 返回 { fileMeta, floorTuples }
 * floorTuples 每项为紧凑 5 元组: [hash53, words, isUserBit(1|0), dayKey(""), hhmm(-1|int)]
 */
async function parseSingleChatFile(avatar, charName, chatObj, maybeYield, signal) {
  const fileId = stripExt(chatObj.file_name);
  const sig = computeFileSig(chatObj);
  const messages = await fetchChatMessages(avatar, charName, fileId, signal);

  let totalWords = 0;
  let validCount = 0;
  let userCount = 0;
  let charCount = 0;
  let earliestMs = null;
  let latestMs = null;
  let invalidDates = 0;

  const floorTuples = [];
  const floorHashesForLineage = [];

  for (let i = 0; i < messages.length; i++) {
    if ((i & 63) === 63) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      await maybeYield();
    }
    const m = messages[i];
    if (!m || typeof m !== 'object') continue;
    if (m.mes === undefined && m.is_user === undefined) continue;
    if (m.is_system === true) continue;

    const rawText = typeof m.mes === 'string' ? m.mes : String(m.mes ?? '');
    const isUser = Boolean(m.is_user);
    const { words, cleaned } = cleanAndCountMessage(rawText);

    const dt = m.send_date ? parseTavernDate(m.send_date) : null;
    const tsMs = dt ? dt.getTime() : 0;
    const dayKey = dt ? toDayKey(dt) : '';
    const hhmm = dt ? toHHMM(dt) : -1;
    if (!dt) invalidDates++;

    if (tsMs > 0) {
      if (earliestMs === null || tsMs < earliestMs) earliestMs = tsMs;
      if (latestMs === null || tsMs > latestMs) latestMs = tsMs;
    }

    const fHash = computeMessageFloorHash(isUser, cleaned, tsMs, validCount);
    if (floorHashesForLineage.length < 5) {
      floorHashesForLineage.push(fHash);
    }

    floorTuples.push([fHash, words, isUser ? 1 : 0, dayKey, hhmm]);
    totalWords += words;
    validCount++;
    if (isUser) userCount++;
    else charCount++;
  }

  if (earliestMs === null) {
    const fnTime = parseTimeFromFilename(chatObj.file_name);
    if (fnTime?.dateObject) earliestMs = fnTime.dateObject.getTime();
  }

  const headHash = computeBranchLineageHash(floorHashesForLineage);

  return {
    fileMeta: {
      sig,
      w: totalWords,
      c: validCount,
      u: userCount,
      a: charCount,
      et: earliestMs,
      lt: latestMs,
      headHash,
      inv: invalidDates,
    },
    floorTuples,
  };
}

/**
 * 基于角色所有在世文件的 floorTuples 构建 4 种去重口径的紧凑汇总快照（写入同步层）
 */
async function buildCharacterMultiModeSummary(liveChats, filesMetaMap, tuplesByFileId, filesSig, maybeYield) {
  const sortedChats = liveChats.slice().sort((a, b) => {
    const ta = parseTimeFromFilename(a.file_name)?.dateObject?.getTime() ?? filesMetaMap[stripExt(a.file_name)]?.et ?? Number.MAX_SAFE_INTEGER;
    const tb = parseTimeFromFilename(b.file_name)?.dateObject?.getTime() ?? filesMetaMap[stripExt(b.file_name)]?.et ?? Number.MAX_SAFE_INTEGER;
    return ta - tb || String(a.file_name).localeCompare(String(b.file_name));
  });

  const fileNames = sortedChats.map(c => stripExt(c.file_name));
  const fileIndexMap = new Map(fileNames.map((fn, idx) => [fn, idx]));

  const longestBranchChats = filterDuplicateBranchChats(sortedChats, filesMetaMap);
  const longestKeepSet = new Set(longestBranchChats.map(c => stripExt(c.file_name)));

  function createBucket() {
    return {
      c: 0,
      u: 0,
      a: 0,
      w: 0,
      bytes: 0,
      inv: 0,
      days: {},
    };
  }

  function addTupleToBucket(bucket, tuple, fileIdx) {
    const [, words, isUserBit, dayKey, hhmm] = tuple;
    bucket.c++;
    if (isUserBit) bucket.u++;
    else bucket.a++;
    bucket.w += words;

    if (dayKey) {
      let dEntry = bucket.days[dayKey];
      if (!dEntry) {
        dEntry = [0, 0, hhmm >= 0 ? hhmm : 9999, hhmm >= 0 ? hhmm : -1, []];
        bucket.days[dayKey] = dEntry;
      }
      if (isUserBit) dEntry[0]++;
      else dEntry[1]++;
      if (hhmm >= 0) {
        if (hhmm < dEntry[2]) dEntry[2] = hhmm;
        if (hhmm > dEntry[3]) dEntry[3] = hhmm;
      }
      if (!dEntry[4].includes(fileIdx)) {
        dEntry[4].push(fileIdx);
      }
    }
  }

  const rawB = createBucket();
  const longestB = createBucket();
  const mergeDedupB = createBucket();
  const longestDedupB = createBucket();

  const seenGlobalHashes = new Set();
  const seenLongestHashes = new Set();

  let earliestMs = null;

  for (const chat of sortedChats) {
    const fileId = stripExt(chat.file_name);
    const fileIdx = fileIndexMap.get(fileId);
    const meta = filesMetaMap[fileId];
    const tuples = tuplesByFileId[fileId] || [];
    const fileBytes = parseFileSizeToBytes(chat.file_size);
    const isKeptInLongest = longestKeepSet.has(fileId);

    if (meta?.et && (!earliestMs || meta.et < earliestMs)) {
      earliestMs = meta.et;
    }

    rawB.bytes += fileBytes;
    rawB.inv += (meta?.inv || 0);
    if (isKeptInLongest) {
      longestB.bytes += fileBytes;
      longestB.inv += (meta?.inv || 0);
      longestDedupB.inv += (meta?.inv || 0);
    }
    mergeDedupB.inv += (meta?.inv || 0);

    let fileUniqueInMerge = 0;
    let fileUniqueInLongest = 0;

    for (let i = 0; i < tuples.length; i++) {
      if ((i & 127) === 127) await maybeYield();
      const tup = tuples[i];
      const fHash = tup[0];

      // 1. Raw 不去重
      addTupleToBucket(rawB, tup, fileIdx);

      // 2. Longest 仅分支去重（保留最长主线）
      if (isKeptInLongest) {
        addTupleToBucket(longestB, tup, fileIdx);
        if (!seenLongestHashes.has(fHash)) {
          seenLongestHashes.add(fHash);
          addTupleToBucket(longestDedupB, tup, fileIdx);
          fileUniqueInLongest++;
        }
      }

      // 3. MergeDedup 跨全分支合并楼层去重（保留所有分支独有剧情，公共前置只计 1 次）
      if (!seenGlobalHashes.has(fHash)) {
        seenGlobalHashes.add(fHash);
        addTupleToBucket(mergeDedupB, tup, fileIdx);
        fileUniqueInMerge++;
      }
    }

    if (tuples.length > 0) {
      mergeDedupB.bytes += Math.round(fileBytes * (fileUniqueInMerge / tuples.length));
      if (isKeptInLongest) {
        longestDedupB.bytes += Math.round(fileBytes * (fileUniqueInLongest / tuples.length));
      }
    } else {
      mergeDedupB.bytes += fileBytes;
      if (isKeptInLongest) longestDedupB.bytes += fileBytes;
    }
  }

  return {
    filesSig,
    et: earliestMs,
    fileNames,
    raw: rawB,
    longest: longestB,
    mergeDedup: mergeDedupB,
    longestDedup: longestDedupB,
  };
}

/**
 * 增量深度扫描指定角色
 */
export async function scanCharacterIncremental(avatar, charName, liveChatsInput = null, options = {}) {
  const {
    charIndex = -1,
    signal = null,
    onFileProgress = null,
    forceRescan = false,
    autoFlushStorage = true,
  } = options;

  if (!avatar) return null;
  const maybeYield = createTimeSlicer(12);

  const rawList = Array.isArray(liveChatsInput)
    ? liveChatsInput
    : await fetchCharacterChatsList(avatar, charIndex, signal);

  const allChatsWithArchived = applyChatArchiveSnapshot(avatar, charName, rawList, false);
  const liveChats = allChatsWithArchived.filter(c => !c.cas_archived);
  const archivedChats = allChatsWithArchived.filter(c => c.cas_archived);

  const charCache = getCharSyncCache(avatar, charName);
  const charObj = findCharObjByAvatar(avatar);
  const curStamp = charObj ? getCharActivityStamp(charObj) : '';
  const filesSig = computeCharacterFilesSetSig(liveChats);

  // 空对话角色：直接标记 empty + checkedStamp，避免重复扫描
  if (liveChats.length === 0) {
    charCache.empty = true;
    charCache.summary = null;
    charCache.lbSnap = { filesSig: 'empty', raw: null, dedup: null };
    if (curStamp) charCache.checkedStamp = curStamp;
    markStorageDirty(autoFlushStorage);
    return composeFinalCharacterResult(avatar, charName, null, liveChats, archivedChats, charCache, autoFlushStorage);
  }

  charCache.empty = false;
  let summary = charCache.summary;

  // 缓存完全命中：零请求秒返
  if (!forceRescan && summary && summary.filesSig === filesSig) {
    if (curStamp && charCache.checkedStamp !== curStamp) {
      charCache.checkedStamp = curStamp;
      markStorageDirty(autoFlushStorage);
    }
    if (!charCache.lbSnap || charCache.lbSnap.filesSig !== filesSig) {
      charCache.lbSnap = buildLbSnapFromLiveChats(liveChats, charCache);
      markStorageDirty(autoFlushStorage);
    }
    return composeFinalCharacterResult(avatar, charName, summary, liveChats, archivedChats, charCache, autoFlushStorage);
  }

  // 增量检查每个在世文件
  const localRecords = (!forceRescan ? (await getLocalFileRecords(avatar)) : null) || {};
  const nextLocalRecords = {};
  const nextFilesMeta = {};
  const tuplesByFileId = {};
  let localDirty = false;
  let failedFiles = 0;

  for (let i = 0; i < liveChats.length; i++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const chat = liveChats[i];
    const fileId = stripExt(chat.file_name);
    const sig = computeFileSig(chat);

    const cachedMeta = !forceRescan ? charCache.files?.[fileId] : null;
    const cachedLocal = !forceRescan ? localRecords[fileId] : null;

    if (cachedMeta && cachedMeta.sig === sig && cachedLocal && cachedLocal.sig === sig && Array.isArray(cachedLocal.tuples)) {
      nextFilesMeta[fileId] = cachedMeta;
      tuplesByFileId[fileId] = cachedLocal.tuples;
      nextLocalRecords[fileId] = cachedLocal;
    } else {
      try {
        const parsed = await parseSingleChatFile(avatar, charName, chat, maybeYield, signal);
        nextFilesMeta[fileId] = parsed.fileMeta;
        tuplesByFileId[fileId] = parsed.floorTuples;
        nextLocalRecords[fileId] = { sig, tuples: parsed.floorTuples };
        localDirty = true;
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        failedFiles++;
        if (cachedMeta && cachedLocal?.tuples) {
          nextFilesMeta[fileId] = cachedMeta;
          tuplesByFileId[fileId] = cachedLocal.tuples;
          nextLocalRecords[fileId] = cachedLocal;
        }
      }
    }

    if (typeof onFileProgress === 'function') {
      onFileProgress(i + 1, liveChats.length, fileId);
    }
    await maybeYield();
  }

  if (localDirty || Object.keys(localRecords).length !== Object.keys(nextLocalRecords).length) {
    await setLocalFileRecords(avatar, nextLocalRecords);
  }

  const effectiveSig = failedFiles === 0 ? filesSig : `partial:${Date.now()}`;
  summary = await buildCharacterMultiModeSummary(liveChats, nextFilesMeta, tuplesByFileId, effectiveSig, maybeYield);

  charCache.files = nextFilesMeta;
  charCache.summary = summary;
  charCache.empty = false;
  if (curStamp && failedFiles === 0) {
    charCache.checkedStamp = curStamp;
  }
  if (summary.et && (!charCache.et || summary.et < charCache.et)) {
    charCache.et = summary.et;
  }
  if (summary.raw.bytes > 0 && summary.raw.w > 0) {
    charCache.wordRatio = summary.raw.w / (summary.raw.bytes / 1024);
  }
  charCache.lbSnap = buildLbSnapFromLiveChats(liveChats, charCache);
  markStorageDirty(autoFlushStorage);

  const result = composeFinalCharacterResult(avatar, charName, summary, liveChats, archivedChats, charCache, autoFlushStorage);
  result.deepScanPartial = failedFiles > 0;
  result.deepScanFailed = failedFiles;
  result.deepScanTotal = liveChats.length;
  return result;
}

/**
 * 结合当前去重设置与已删除聊天账本，组装单个角色的最终统计输出
 */
function composeFinalCharacterResult(avatar, charName, summary, liveChats, archivedChats, charCache, autoFlush) {
  const settings = getSettings();
  const modeBucket = pickModeFromSummary(summary, settings) || { c: 0, u: 0, a: 0, w: 0, bytes: 0, days: {} };

  let archivedMsgs = 0;
  let archivedBytes = 0;
  if (settings.showDeletedChats && archivedChats.length > 0) {
    const keptArchived = (settings.dedupBranches || settings.dedupFloors)
      ? filterDuplicateBranchChats(archivedChats, charCache?.files)
      : archivedChats;
    for (const ac of keptArchived) {
      archivedMsgs += parseInt(ac.chat_items, 10) || 0;
      archivedBytes += parseFileSizeToBytes(ac.file_size);
    }
  }

  const ratio = charCache?.wordRatio || 32.5;
  const archivedWords = Math.round((archivedBytes / 1024) * ratio);

  const totalMessages = modeBucket.c + archivedMsgs;
  const totalWords = modeBucket.w + archivedWords;
  const totalSizeBytes = modeBucket.bytes + archivedBytes;

  const hasRealInteraction = totalMessages > 1 || modeBucket.u > 0 || totalSizeBytes > 5 * 1024;
  if (!hasRealInteraction) {
    return {
      avatar,
      name: charName,
      messageCount: 0,
      userMessageCount: 0,
      wordCount: 0,
      firstTime: null,
      days: 0,
      totalSizeBytes: 0,
      formattedSize: '0 B',
      chatFilesCount: liveChats.length + archivedChats.length,
      advanced: null,
      exactDedupApplied: Boolean(summary),
      compactDays: {},
      fileNames: summary?.fileNames || [],
    };
  }

  let earliestDate = summary?.et ? new Date(summary.et) : (charCache?.et ? new Date(charCache.et) : null);
  earliestDate = mergeArchiveFirstMet(avatar, earliestDate, autoFlush);

  const daysCount = earliestDate ? calcCompanionshipDays(earliestDate) : 0;
  const dayCountMap = compactDaysToCountMap(modeBucket.days);
  const advanced = calculateAdvancedStatsFromDayMap(dayCountMap);

  return {
    avatar,
    name: charName,
    messageCount: totalMessages,
    userMessageCount: modeBucket.u,
    wordCount: totalWords,
    firstTime: earliestDate,
    days: daysCount,
    totalSizeBytes,
    formattedSize: formatBytes(totalSizeBytes),
    chatFilesCount: liveChats.length + archivedChats.length,
    advanced,
    exactDedupApplied: Boolean(summary),
    compactDays: modeBucket.days || {},
    fileNames: summary?.fileNames || [],
  };
}

/**
 * 主面板极速刷新（切换角色时自动调用，绝不阻塞 UI）
 */
export async function scanCurrentCharacterFast(options = {}) {
  const charInfo = getCurrentCharacterInfo();
  if (!charInfo || !charInfo.avatar) return null;

  const ctrl = startScopedAbortController('panel');
  const signal = options.signal || ctrl.signal;
  const settings = getSettings();

  const rawChats = await fetchCharacterChatsList(charInfo.avatar, charInfo.index, signal);
  const allChats = applyChatArchiveSnapshot(charInfo.avatar, charInfo.name, rawChats, true);
  const liveChats = allChats.filter(c => !c.cas_archived);
  const archivedChats = allChats.filter(c => c.cas_archived);

  const charCache = getCharSyncCache(charInfo.avatar, charInfo.name);
  const charObj = findCharObjByAvatar(charInfo.avatar);
  const curStamp = charObj ? getCharActivityStamp(charObj) : '';

  if (liveChats.length === 0) {
    charCache.empty = true;
    charCache.summary = null;
    charCache.lbSnap = { filesSig: 'empty', raw: null, dedup: null };
    if (curStamp) charCache.checkedStamp = curStamp;
    markStorageDirty(true);
  } else {
    charCache.empty = false;
    charCache.lbSnap = buildLbSnapFromLiveChats(liveChats, charCache);
    if (curStamp) charCache.checkedStamp = curStamp;
    markStorageDirty(true);
  }

  if (allChats.length === 0) {
    return {
      avatar: charInfo.avatar,
      name: charInfo.name,
      messageCount: 0,
      wordCount: 0,
      firstTime: null,
      days: 0,
      totalSizeBytes: 0,
      formattedSize: '0 B',
      chatFilesCount: 0,
      advanced: null,
      exactDedupApplied: false,
    };
  }

  const filesSig = computeCharacterFilesSetSig(liveChats);

  // 1. 缓存完全命中：零成本直接返回精准去重结果
  if (charCache.summary && charCache.summary.filesSig === filesSig) {
    return composeFinalCharacterResult(
      charInfo.avatar,
      charInfo.name,
      charCache.summary,
      liveChats,
      archivedChats,
      charCache,
      true
    );
  }

  // 2. 若未命中缓存的文件数量很少，自动无缝增量更新
  const changedFiles = liveChats.filter(c => {
    const id = stripExt(c.file_name);
    return charCache.files?.[id]?.sig !== computeFileSig(c);
  });
  const changedBytes = changedFiles.reduce((acc, c) => acc + parseFileSizeToBytes(c.file_size), 0);

  if ((settings.dedupFloors || settings.dedupBranches) && changedFiles.length <= 4 && changedBytes <= 4 * 1024 * 1024) {
    try {
      return await scanCharacterIncremental(charInfo.avatar, charInfo.name, rawChats, {
        charIndex: charInfo.index,
        signal,
        autoFlushStorage: true,
      });
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
    }
  }

  // 3. 大体量首次未扫描状态：使用纯元数据快速统计
  const effectiveChats = (settings.dedupBranches || settings.dedupFloors)
    ? filterDuplicateBranchChats(allChats, charCache.files)
    : allChats;

  let totalMsgs = 0;
  let totalBytes = 0;
  let earliestTime = charCache.et ? new Date(charCache.et) : null;
  let hasInteraction = false;

  for (const chat of effectiveChats) {
    const n = parseInt(chat.chat_items, 10) || 0;
    const b = parseFileSizeToBytes(chat.file_size);
    totalMsgs += n;
    totalBytes += b;
    if (n > 1 || (n === 0 && b > 5 * 1024)) hasInteraction = true;

    const fnTime = parseTimeFromFilename(chat.file_name);
    if (fnTime?.dateObject && (!earliestTime || fnTime.dateObject < earliestTime)) {
      earliestTime = fnTime.dateObject;
    }
  }

  if (!hasInteraction) {
    return {
      avatar: charInfo.avatar,
      name: charInfo.name,
      messageCount: 0,
      wordCount: 0,
      firstTime: null,
      days: 0,
      totalSizeBytes: 0,
      formattedSize: '0 B',
      chatFilesCount: effectiveChats.length,
      advanced: null,
      exactDedupApplied: false,
    };
  }

  if (!earliestTime && liveChats.length > 0) {
    const smallest = liveChats
      .slice()
      .sort((a, b) => parseFileSizeToBytes(a.file_size) - parseFileSizeToBytes(b.file_size))[0];
    if (smallest && parseFileSizeToBytes(smallest.file_size) <= 8 * 1024 * 1024) {
      try {
        const msgs = await fetchChatMessages(charInfo.avatar, charInfo.name, smallest.file_name, signal);
        for (const m of msgs) {
          const dt = m?.send_date ? parseTavernDate(m.send_date) : null;
          if (dt && (!earliestTime || dt < earliestTime)) earliestTime = dt;
        }
        if (earliestTime) {
          charCache.et = earliestTime.getTime();
          charCache.lbSnap = buildLbSnapFromLiveChats(liveChats, charCache);
          markStorageDirty(true);
        }
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
      }
    }
  }

  earliestTime = mergeArchiveFirstMet(charInfo.avatar, earliestTime, true);
  const ratio = charCache.wordRatio || 32.5;
  const estWords = Math.round((totalBytes / 1024) * ratio);
  const days = earliestTime ? calcCompanionshipDays(earliestTime) : 0;

  return {
    avatar: charInfo.avatar,
    name: charInfo.name,
    messageCount: totalMsgs,
    wordCount: estWords,
    firstTime: earliestTime,
    days,
    totalSizeBytes: totalBytes,
    formattedSize: formatBytes(totalBytes),
    chatFilesCount: effectiveChats.length,
    advanced: null,
    exactDedupApplied: false,
    needsDeepDedupHint: settings.dedupFloors,
  };
}

// ============================================================================
// 全局陪伴排行榜：0ms 缓存秒开 + 增量变更检测 + 实时去重切换
// ============================================================================

/**
 * 从单个角色的缓存快照合成排行榜条目（支持 0ms 动态切换去重/不去重与已删除存档开关）
 */
function buildSingleCharLeaderboardEntry(char, charCache, settings) {
  if (!char?.avatar || !charCache) return null;

  const useDedup = Boolean(settings.dedupBranches || settings.dedupFloors);
  const archivedChats = settings.showDeletedChats ? getArchivedChatsForAvatar(char.avatar) : [];

  // 1. 优先使用精确多口径 summary（含分支去重 + 精确楼层去重）
  if (charCache.summary) {
    const res = composeFinalCharacterResult(
      char.avatar,
      char.name || charCache.name || '未知角色',
      charCache.summary,
      [],
      archivedChats,
      charCache,
      false
    );
    if (res.messageCount > 1) {
      return {
        name: char.name || charCache.name || '未知角色',
        avatarKey: char.avatar,
        avatar: getCharacterAvatarUrlByFile(char.avatar),
        messages: res.messageCount,
        days: res.days,
        sizeRaw: res.totalSizeBytes,
        formattedSize: res.formattedSize,
        firstTimeRaw: res.firstTime,
        exactDedup: true,
      };
    }
    return null;
  }

  // 2. 次选轻量双口径元数据快照 lbSnap（支持分支去重）
  const lbSnap = charCache.lbSnap;
  const modeSnap = lbSnap
    ? (useDedup ? (lbSnap.dedup || lbSnap.raw) : lbSnap.raw)
    : null;

  let msgs = modeSnap?.m || 0;
  let bytes = modeSnap?.b || 0;
  let active = Boolean(modeSnap?.active);

  if (archivedChats.length > 0) {
    const keptArch = useDedup
      ? filterDuplicateBranchChats(archivedChats, charCache.files)
      : archivedChats;
    for (const ac of keptArch) {
      const n = parseInt(ac.chat_items, 10) || 0;
      const b = parseFileSizeToBytes(ac.file_size);
      msgs += n;
      bytes += b;
      if (n > 1) active = true;
    }
  }

  if (!active && msgs <= 1) return null;

  let earliest = modeSnap?.et
    ? new Date(modeSnap.et)
    : (charCache.et ? new Date(charCache.et) : null);
  earliest = mergeArchiveFirstMet(char.avatar, earliest, false);

  return {
    name: char.name || charCache.name || '未知角色',
    avatarKey: char.avatar,
    avatar: getCharacterAvatarUrlByFile(char.avatar),
    messages: msgs,
    days: earliest ? calcCompanionshipDays(earliest) : 0,
    sizeRaw: bytes,
    formattedSize: formatBytes(bytes),
    firstTimeRaw: earliest,
    exactDedup: false,
  };
}

/**
 * 追加角色卡已被删除但账本仍有记录的角色（当开启统计已删除聊天时）
 */
function appendDeletedCharactersToLeaderboard(statsList, liveAvatarSet, settings) {
  if (!settings.showDeletedChats) return;
  const useDedup = Boolean(settings.dedupBranches || settings.dedupFloors);

  for (const [avatar, rec] of Object.entries(getArchive().chars || {})) {
    if (liveAvatarSet.has(avatar) || !rec?.chats) continue;
    const fakeChats = [];
    for (const [id, e] of Object.entries(rec.chats)) {
      if ((parseInt(e.n, 10) || 0) <= 1) continue;
      fakeChats.push({
        file_name: `${id}.jsonl`,
        chat_items: e.n,
        file_size: e.fs,
        last_mes: e.lm,
        chat_metadata: { main_chat: e.mc || undefined, integrity: e.itg || undefined },
        cas_archived: true,
      });
    }
    const kept = useDedup ? filterDuplicateBranchChats(fakeChats) : fakeChats;
    let totalMessages = 0;
    let totalBytes = 0;
    let earliest = null;
    for (const c of kept) {
      totalMessages += parseInt(c.chat_items, 10) || 0;
      totalBytes += parseFileSizeToBytes(c.file_size);
      const t = parseTimeFromFilename(c.file_name);
      if (t?.dateObject && (!earliest || t.dateObject < earliest)) earliest = t.dateObject;
    }
    if (rec.fm && (!earliest || rec.fm < earliest.getTime())) {
      earliest = new Date(rec.fm);
    }
    if (totalMessages <= 1) continue;
    statsList.push({
      name: rec.name || avatar.replace(/\.png$/i, ''),
      avatarKey: avatar,
      avatar: null,
      deleted: true,
      messages: totalMessages,
      days: earliest ? calcCompanionshipDays(earliest) : 0,
      sizeRaw: totalBytes,
      formattedSize: formatBytes(totalBytes),
      firstTimeRaw: earliest,
      exactDedup: false,
    });
  }
}

/**
 * 查询当前全局排行榜的缓存完备度
 */
export function getLeaderboardCacheStatus() {
  const chars = getAllCharacters().filter(c => c && c.avatar);
  const cacheChars = getSyncCache().chars || {};
  const curAvatar = getCurrentCharacterInfo()?.avatar || '';
  let cachedChars = 0;
  let staleOrPending = 0;

  for (const char of chars) {
    const cEntry = cacheChars[char.avatar];
    const hasSnap = Boolean(cEntry && (cEntry.empty || cEntry.summary || cEntry.lbSnap));
    if (hasSnap) {
      cachedChars++;
      const curStamp = getCharActivityStamp(char);
      if (char.avatar === curAvatar || cEntry.checkedStamp !== curStamp) {
        staleOrPending++;
      }
    } else {
      staleOrPending++;
    }
  }

  return {
    totalChars: chars.length,
    cachedChars,
    pendingChars: Math.max(0, chars.length - cachedChars),
    staleOrPending,
    isFullyCached: chars.length > 0 && cachedChars >= chars.length,
    hasAnyCache: cachedChars > 0,
  };
}

/**
 * 0 网络请求、0ms 立即从内存/同步缓存构建完整排行榜（供弹窗秒开 & 去重开关实时重排）
 */
export function getCachedLeaderboardInstant() {
  const settings = getSettings();
  const chars = getAllCharacters();
  const cacheChars = getSyncCache().chars || {};
  const statsList = [];
  const liveAvatarSet = new Set();

  for (const char of chars) {
    if (!char?.avatar) continue;
    liveAvatarSet.add(char.avatar);
    const cEntry = cacheChars[char.avatar];
    if (!cEntry) continue;
    const item = buildSingleCharLeaderboardEntry(char, cEntry, settings);
    if (item) statsList.push(item);
  }

  appendDeletedCharactersToLeaderboard(statsList, liveAvatarSet, settings);
  return statsList;
}

/**
 * 全局陪伴排行榜增量/全量扫描：
 * - forceRefresh = false（默认）：已缓存且 checkedStamp 未变动的角色 0 请求直接跳过，仅请求新增或刚聊过的角色！
 * - forceRefresh = true（手动点刷新按钮）：并发重新校验所有角色元数据并更新缓存
 */
export async function scanGlobalLeaderboard(optionsOrOnProgress = null) {
  const opts = typeof optionsOrOnProgress === 'function'
    ? { forceRefresh: false, onProgress: optionsOrOnProgress }
    : (optionsOrOnProgress || {});
  const { forceRefresh = false, onProgress = null } = opts;

  const ctrl = startScopedAbortController('leaderboard');
  const signal = ctrl.signal;
  const settings = getSettings();
  const chars = getAllCharacters();
  const curAvatar = getCurrentCharacterInfo()?.avatar || '';
  const maybeYield = createTimeSlicer(12);

  if (!chars.length) return [];

  const totalChars = chars.length;
  let completed = 0;
  let networkFetched = 0;

  // 轻量元数据接口提升至安全高并发（移动端 4，桌面/Tauri 6），首次 570 角色提速 3 倍以上
  const CONCURRENCY = isMobileDevice() ? 4 : 6;
  let nextIdx = 0;

  async function worker() {
    while (nextIdx < chars.length) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const idx = nextIdx++;
      const char = chars[idx];

      if (char && char.avatar) {
        const charCache = getCharSyncCache(char.avatar, char.name);
        const curStamp = getCharActivityStamp(char);
        const hasCachedData = Boolean(charCache.empty || charCache.summary || charCache.lbSnap);
        const canSkipNetwork =
          !forceRefresh &&
          hasCachedData &&
          char.avatar !== curAvatar &&
          Boolean(charCache.checkedStamp) &&
          charCache.checkedStamp === curStamp;

        if (!canSkipNetwork) {
          try {
            networkFetched++;
            const rawChats = await fetchCharacterChatsList(char.avatar, idx, signal);
            const allChats = applyChatArchiveSnapshot(char.avatar, char.name, rawChats, false);
            const liveChats = allChats.filter(c => !c.cas_archived);

            if (liveChats.length === 0) {
              charCache.empty = true;
              charCache.summary = null;
              charCache.lbSnap = { filesSig: 'empty', raw: null, dedup: null };
            } else {
              charCache.empty = false;
              charCache.lbSnap = buildLbSnapFromLiveChats(liveChats, charCache);
              if (charCache.lbSnap.raw?.et && (!charCache.et || charCache.lbSnap.raw.et < charCache.et)) {
                charCache.et = charCache.lbSnap.raw.et;
              }
            }
            charCache.checkedStamp = curStamp;
            markStorageDirty(false);
          } catch (err) {
            if (err?.name === 'AbortError') throw err;
          }
        }
      }

      completed++;
      if (typeof onProgress === 'function') {
        onProgress(completed, totalChars, networkFetched);
      }
      await maybeYield();
    }
  }

  try {
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, chars.length) }, () => worker())
    );

    if (networkFetched > 0) {
      flushStorageSave();
    }
    return getCachedLeaderboardInstant();
  } catch (err) {
    if (networkFetched > 0) {
      flushStorageSave();
    }
    throw err;
  } finally {
    if (activeControllers.leaderboard === ctrl) {
      activeControllers.leaderboard = null;
    }
  }
}

// ============================================================================
// 陪伴日历：全角色索引概览 + 并发筛查 + 实时流式增量上屏
// ============================================================================

/**
 * 从当前同步缓存中立即构建陪伴日历视图所需的数据字典（0 网络请求，毫秒级秒开）
 * 同时始终返回全库所有有聊天记录的角色选项列表 charOptions（不受 filterAvatar 影响，切换角色永不丢失其他角色）
 */
export function buildCalendarDaysFromCache(filterAvatar = '') {
  const settings = getSettings();
  const cacheChars = getSyncCache().chars || {};
  const allLiveChars = getAllCharacters().filter(c => c && c.avatar);
  const curAvatar = getCurrentCharacterInfo()?.avatar || '';

  const existingCharMap = new Map();
  for (const c of allLiveChars) {
    existingCharMap.set(c.avatar, c.name || c.avatar.replace(/\.png$/i, ''));
  }

  // 统计全库索引完备度（包含已确认为 0 存档的 empty 角色，使 570/570 进度准确闭合）
  let indexedChars = 0;
  let staleChars = 0;
  for (const c of allLiveChars) {
    const cEntry = cacheChars[c.avatar];
    if (cEntry && (cEntry.summary || cEntry.empty)) {
      indexedChars++;
      if (c.avatar === curAvatar || cEntry.checkedStamp !== getCharActivityStamp(c)) {
        staleChars++;
      }
    }
  }
  const totalChars = allLiveChars.length;
  const pendingChars = Math.max(0, totalChars - indexedChars);

  const days = {};
  const charOptionMap = new Map();
  let activeChars = 0;
  let invalidDates = 0;

  for (const [avatar, cEntry] of Object.entries(cacheChars)) {
    if (!existingCharMap.has(avatar) && !settings.showDeletedChats) continue;
    const summary = cEntry?.summary;
    if (!summary) continue;

    const modeBucket = pickModeFromSummary(summary, settings);
    if (!modeBucket || !modeBucket.days) continue;

    const charName = existingCharMap.get(avatar) || cEntry.name || avatar.replace(/\.png$/i, '');
    const fileNames = summary.fileNames || [];

    let charTotalFloors = 0;
    let charActiveDays = 0;

    for (const [dayKey, arr] of Object.entries(modeBucket.days)) {
      if (!Array.isArray(arr)) continue;
      const u = arr[0] || 0;
      const a = arr[1] || 0;
      const sum = u + a;
      if (sum <= 0) continue;

      charTotalFloors += sum;
      charActiveDays++;

      if (!filterAvatar || avatar === filterAvatar) {
        const dayBucket = (days[dayKey] ||= {});
        const files = (arr[4] || []).map(idx => fileNames[idx]).filter(Boolean);
        dayBucket[avatar] = {
          name: charName,
          avatar,
          user: u,
          char: a,
          first: arr[2] >= 0 && arr[2] <= 2400 ? arr[2] : -1,
          last: arr[3] >= 0 && arr[3] <= 2400 ? arr[3] : -1,
          files,
        };
      }
    }

    if (!filterAvatar || avatar === filterAvatar) {
      invalidDates += (modeBucket.inv || 0);
    }

    if (charTotalFloors > 0) {
      activeChars++;
      charOptionMap.set(avatar, {
        avatar,
        name: charName,
        floors: charTotalFloors,
        daysCount: charActiveDays,
      });
    }
  }

  const charOptions = [...charOptionMap.values()].sort(
    (a, b) => b.floors - a.floors || b.daysCount - a.daysCount || a.name.localeCompare(b.name, 'zh-CN')
  );

  return {
    days,
    scannedChars: indexedChars,
    indexedChars,
    activeChars,
    totalChars,
    pendingChars,
    staleChars,
    invalidDates,
    charOptions,
  };
}

/**
 * 陪伴日历全角色（或单角色）增量扫描与断点续扫引擎：
 * - 阶段 1 (0~18%)：6 路并发快速筛查角色活跃戳与存档列表，空角色直接标记 empty 永久跳过，已命中角色 0 请求跳过
 * - 阶段 2 (18~100%)：仅对真正存在未索引聊天文件的角色执行增量解析，每完成 2~3 位角色实时触发 onBatchUpdated 流式刷新日历画面！
 */
export async function scanAllForCalendar(options = {}) {
  const {
    filterAvatar = '',
    forceRescan = false,
    onProgress = null,
    onBatchUpdated = null,
  } = options;

  const ctrl = startScopedAbortController('calendar');
  const signal = ctrl.signal;
  const maybeYield = createTimeSlicer(12);
  const curAvatar = getCurrentCharacterInfo()?.avatar || '';

  const fullList = getAllCharacters();
  const targetEntries = [];
  for (let i = 0; i < fullList.length; i++) {
    const c = fullList[i];
    if (c && c.avatar && (!filterAvatar || c.avatar === filterAvatar)) {
      targetEntries.push({ char: c, charIdx: i });
    }
  }

  if (targetEntries.length === 0) {
    return { skippedFiles: 0, readFiles: 0, errors: 0, aborted: false };
  }

  const jobs = [];
  let skippedFiles = 0;
  let errors = 0;
  let phase1Done = 0;
  let phase1Dirty = false;
  const CONCURRENCY = isMobileDevice() ? 4 : 6;
  let nextIdx = 0;

  try {
    // 阶段 1：并发快速筛查活跃戳与存档列表
    async function phase1Worker() {
      while (nextIdx < targetEntries.length) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const { char, charIdx } = targetEntries[nextIdx++];
        const charCache = getCharSyncCache(char.avatar, char.name);
        const curStamp = getCharActivityStamp(char);

        const canFastSkip =
          !forceRescan &&
          char.avatar !== curAvatar &&
          Boolean(charCache.checkedStamp) &&
          charCache.checkedStamp === curStamp &&
          Boolean(charCache.summary || charCache.empty);

        if (!canFastSkip) {
          try {
            const list = await fetchCharacterChatsList(char.avatar, charIdx, signal);
            applyChatArchiveSnapshot(char.avatar, char.name, list, false);

            if (list.length === 0) {
              charCache.empty = true;
              charCache.summary = null;
              charCache.lbSnap = { filesSig: 'empty', raw: null, dedup: null };
              charCache.checkedStamp = curStamp;
              markStorageDirty(false);
              phase1Dirty = true;
            } else {
              charCache.empty = false;
              charCache.lbSnap = buildLbSnapFromLiveChats(list, charCache);
              const filesSig = charCache.lbSnap.filesSig;

              if (!forceRescan && charCache.summary && charCache.summary.filesSig === filesSig) {
                charCache.checkedStamp = curStamp;
                markStorageDirty(false);
                phase1Dirty = true;
                skippedFiles += list.length;
              } else {
                jobs.push({ char, charIdx, list, curStamp });
              }
            }
          } catch (err) {
            if (err?.name === 'AbortError') throw err;
            errors++;
          }
        }

        phase1Done++;
        if (typeof onProgress === 'function' && (phase1Done === targetEntries.length || (phase1Done & 3) === 0)) {
          const pct = Math.round((phase1Done / targetEntries.length) * 18);
          onProgress(pct, `正在筛查角色存档 · ${phase1Done} / ${targetEntries.length} 位角色`);
        }
        await maybeYield();
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, targetEntries.length) }, () => phase1Worker())
    );

    // 按角色索引保持稳定顺序
    jobs.sort((a, b) => a.charIdx - b.charIdx);

    if (phase1Dirty) {
      flushStorageSave();
      if (typeof onBatchUpdated === 'function') {
        onBatchUpdated();
      }
    }

    // 所有角色全部命中缓存或为空，0 文件需要重读
    if (jobs.length === 0) {
      flushStorageSave();
      if (typeof onProgress === 'function') {
        onProgress(100, `全库 ${targetEntries.length} 位角色已同步最新记录`);
      }
      return { skippedFiles, readFiles: 0, errors, aborted: false };
    }

    // 阶段 2：仅对真正存在未索引存档的角色逐一增量解析，并实时流式刷新日历画面
    const totalJobFiles = jobs.reduce((sum, j) => sum + j.list.length, 0);
    let processedJobFiles = 0;
    let checkpointCounter = 0;

    for (let jIdx = 0; jIdx < jobs.length; jIdx++) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const { char, charIdx, list, curStamp } = jobs[jIdx];

      try {
        const res = await scanCharacterIncremental(char.avatar, char.name, list, {
          charIndex: charIdx,
          signal,
          forceRescan,
          autoFlushStorage: false,
          onFileProgress: (curInChar, totalInChar) => {
            const globalDone = processedJobFiles + curInChar;
            const pct = Math.min(99, Math.round(18 + (globalDone / Math.max(1, totalJobFiles)) * 82));
            if (typeof onProgress === 'function') {
              onProgress(
                pct,
                `正在整理 ${char.name} (${jIdx + 1}/${jobs.length} 位有记录角色 · 存档 ${globalDone}/${totalJobFiles})`
              );
            }
          },
        });
        const charCache = getCharSyncCache(char.avatar, char.name);
        if (!res?.deepScanPartial && curStamp) {
          charCache.checkedStamp = curStamp;
          markStorageDirty(false);
        }
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        errors++;
      }

      processedJobFiles += list.length;
      checkpointCounter++;

      // 第 1 位有记录角色扫完立即上屏，随后每 3 位角色实时流式上屏并落盘检查点
      if (jIdx === 0 || checkpointCounter >= 3) {
        checkpointCounter = 0;
        flushStorageSave();
        if (typeof onBatchUpdated === 'function') {
          onBatchUpdated();
        }
        await yieldToMain();
      } else {
        await maybeYield();
      }
    }

    flushStorageSave();
    if (typeof onBatchUpdated === 'function') {
      onBatchUpdated();
    }
    if (typeof onProgress === 'function') {
      onProgress(100, '全部角色足迹整理完成');
    }
    return { skippedFiles, readFiles: processedJobFiles, errors, aborted: false };
  } catch (err) {
    flushStorageSave();
    if (typeof onBatchUpdated === 'function') {
      onBatchUpdated();
    }
    if (err?.name === 'AbortError') {
      return { skippedFiles, readFiles: 0, errors, aborted: true };
    }
    throw err;
  } finally {
    if (activeControllers.calendar === ctrl) {
      activeControllers.calendar = null;
    }
  }
}
