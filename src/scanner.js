// 防卡死流式/增量统计扫描引擎
// 一次增量扫描同时服务于：主面板统计、查看更多（详细统计+羁绊指数）、全局排行、陪伴日历
// 核心保障：
// 1. 文件级指纹 (sig) 增量命中：历史未变动的聊天存档 0 网络请求直接复用
// 2. 时间切片 (Time-Slicing) 让步：每 12ms 主动释放主线程，TauriTavern 绝不假死
// 3. 严格串行重文件读取 + 即时释放消息数组辅助 GC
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
    // 跳过纯系统提示消息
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

  // 若消息内全部缺失有效时间戳，尝试用存档文件名时间戳兜底初遇时间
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
  // 按文件名时间从早到晚排序，确保跨分支去重时公共前置楼层优先归属最早的原始主线存档
  const sortedChats = liveChats.slice().sort((a, b) => {
    const ta = parseTimeFromFilename(a.file_name)?.dateObject?.getTime() ?? filesMetaMap[stripExt(a.file_name)]?.et ?? Number.MAX_SAFE_INTEGER;
    const tb = parseTimeFromFilename(b.file_name)?.dateObject?.getTime() ?? filesMetaMap[stripExt(b.file_name)]?.et ?? Number.MAX_SAFE_INTEGER;
    return ta - tb || String(a.file_name).localeCompare(String(b.file_name));
  });

  const fileNames = sortedChats.map(c => stripExt(c.file_name));
  const fileIndexMap = new Map(fileNames.map((fn, idx) => [fn, idx]));

  // 识别仅保留最长主线分支时的代表文件集合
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
      days: {}, // dayKey -> [u, a, firstHHMM, lastHHMM, [fileIdx...]]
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

    // 回忆大小按该文件有效唯一楼层占比平滑折算（避免 10 个分支把体积放大 10 倍）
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
 * 增量深度扫描指定角色：
 * - 若所有文件指纹均未变化，0 网络请求直接返回同步层缓存
 * - 若仅有部分文件新增/变更，仅下载变更的文件，其余复用本地楼层指纹库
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

  // 1. 获取在世聊天列表
  const rawList = Array.isArray(liveChatsInput)
    ? liveChatsInput
    : await fetchCharacterChatsList(avatar, charIndex, signal);

  // 更新已删除存档账本（批量模式不立刻写盘）
  const allChatsWithArchived = applyChatArchiveSnapshot(avatar, charName, rawList, false);
  const liveChats = allChatsWithArchived.filter(c => !c.cas_archived);
  const archivedChats = allChatsWithArchived.filter(c => c.cas_archived);

  const charCache = getCharSyncCache(avatar, charName);
  const filesSig = computeCharacterFilesSetSig(liveChats);

  let summary = charCache.summary;

  // 2. 跨端同步/本地缓存完全命中：零请求秒返！
  if (!forceRescan && summary && summary.filesSig === filesSig) {
    return composeFinalCharacterResult(avatar, charName, summary, liveChats, archivedChats, charCache, autoFlushStorage);
  }

  // 3. 增量检查每个在世文件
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
      // 命中单文件增量缓存：跳过网络下载与正则解析！
      nextFilesMeta[fileId] = cachedMeta;
      tuplesByFileId[fileId] = cachedLocal.tuples;
      nextLocalRecords[fileId] = cachedLocal;
    } else {
      // 仅对新增或变动过的存档执行拉取与时间切片解析
      try {
        const parsed = await parseSingleChatFile(avatar, charName, chat, maybeYield, signal);
        nextFilesMeta[fileId] = parsed.fileMeta;
        tuplesByFileId[fileId] = parsed.floorTuples;
        nextLocalRecords[fileId] = { sig, tuples: parsed.floorTuples };
        localDirty = true;
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        failedFiles++;
        // 若拉取失败但旧缓存存在，降级保留旧缓存避免数据突然归零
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

  // 4. 构建多口径去重汇总快照
  const effectiveSig = failedFiles === 0 ? filesSig : `partial:${Date.now()}`;
  summary = await buildCharacterMultiModeSummary(liveChats, nextFilesMeta, tuplesByFileId, effectiveSig, maybeYield);

  charCache.files = nextFilesMeta;
  charCache.summary = summary;
  if (summary.et && (!charCache.et || summary.et < charCache.et)) {
    charCache.et = summary.et;
  }
  if (summary.raw.bytes > 0 && summary.raw.w > 0) {
    charCache.wordRatio = summary.raw.w / (summary.raw.bytes / 1024);
  }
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

  // 处理已删除存档的补充计入（若用户开启了 showDeletedChats）
  let archivedMsgs = 0;
  let archivedBytes = 0;
  if (settings.showDeletedChats && archivedChats.length > 0) {
    const keptArchived = settings.dedupBranches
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

  // 判断是否存在实质互动（排除仅有 1 条角色开场白且无用户发言的情况）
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
      exactDedupApplied: true,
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
    exactDedupApplied: true,
    compactDays: modeBucket.days || {},
    fileNames: summary?.fileNames || [],
  };
}

/**
 * 主面板极速刷新（切换角色时自动调用，绝不阻塞 UI）：
 * - 若同步缓存已命中该角色当前文件指纹，直接返回精确楼层去重后的完整结果！
 * - 若存在未扫描的新消息：先基于元数据 + 分支去重 + 校准字数密度秒出结果；
 *   若用户开启了「去除重复楼层」且当前角色总存档体积温和，后台低优先级静默补齐增量扫描；
 *   哪怕角色所有存档都被改名且从未扫过，最多只探测体积最小的 1 个存档取初遇日期，彻底杜绝切卡卡死！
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

  const charCache = getCharSyncCache(charInfo.avatar, charInfo.name);
  const filesSig = computeCharacterFilesSetSig(liveChats);

  // 1. 缓存完全命中：零成本直接返回精准去重结果！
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

  // 2. 若开启了楼层去重，且未命中缓存的文件数量很少（例如日常刚聊了几句，只有 1~3 个活跃小文件变更），自动无缝增量更新！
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
      // 降级到下方快速元数据估算
    }
  }

  // 3. 大体量首次未扫描状态：使用纯元数据快速统计（绝不一次性拉取几十个大文件防止卡死）
  const effectiveChats = settings.dedupBranches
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

  // 若所有文件均被改名导致无初遇时间，仅轻量探测体积最小的 1 个在世存档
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

/**
 * 全局陪伴排行榜扫描（零全文下载、有界低并发、主线程时间切片、关闭弹窗立即中断）
 * 彻底修复原版在全局排行中拉取几百个 .jsonl 全文导致 TauriTavern 必卡死的缺陷！
 */
export async function scanGlobalLeaderboard(onProgress = null) {
  const ctrl = startScopedAbortController('leaderboard');
  const signal = ctrl.signal;
  const settings = getSettings();
  const chars = getAllCharacters();
  const maybeYield = createTimeSlicer(12);

  if (!chars.length) return [];

  const statsList = [];
  const totalChars = chars.length;
  let completed = 0;

  // Tauri 或移动端严格限制元数据并发度为 2，普通桌面浏览器为 3
  const CONCURRENCY = (isTauriEnv() || isMobileDevice()) ? 2 : 3;
  let nextIdx = 0;

  async function worker() {
    while (nextIdx < chars.length) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const idx = nextIdx++;
      const char = chars[idx];

      if (char && char.avatar) {
        try {
          const rawChats = await fetchCharacterChatsList(char.avatar, idx, signal);
          const allChats = applyChatArchiveSnapshot(char.avatar, char.name, rawChats, false);
          const liveChats = allChats.filter(c => !c.cas_archived);
          const archivedChats = allChats.filter(c => c.cas_archived);

          if (allChats.length > 0) {
            const charCache = getCharSyncCache(char.avatar, char.name);
            const filesSig = computeCharacterFilesSetSig(liveChats);

            if (charCache.summary && charCache.summary.filesSig === filesSig) {
              // 已有同步或本地增量快照：直接使用精确去重结果！
              const res = composeFinalCharacterResult(
                char.avatar,
                char.name,
                charCache.summary,
                liveChats,
                archivedChats,
                charCache,
                false
              );
              if (res.messageCount > 1) {
                statsList.push({
                  name: char.name || '未知角色',
                  avatarKey: char.avatar,
                  avatar: getCharacterAvatarUrlByFile(char.avatar),
                  messages: res.messageCount,
                  days: res.days,
                  sizeRaw: res.totalSizeBytes,
                  formattedSize: res.formattedSize,
                  firstTimeRaw: res.firstTime,
                  exactDedup: true,
                });
              }
            } else {
              // 未深度扫描过的角色：仅用轻量元数据 + 分支去重计算（0 全文下载，绝不卡死！）
              const kept = settings.dedupBranches
                ? filterDuplicateBranchChats(allChats, charCache.files)
                : allChats;

              let msgs = 0;
              let bytes = 0;
              let earliest = charCache.et ? new Date(charCache.et) : null;
              let hasInter = false;

              for (const c of kept) {
                const n = parseInt(c.chat_items, 10) || 0;
                const b = parseFileSizeToBytes(c.file_size);
                msgs += n;
                bytes += b;
                if (n > 1 || (n === 0 && b > 5 * 1024)) hasInter = true;
                const t = parseTimeFromFilename(c.file_name);
                if (t?.dateObject && (!earliest || t.dateObject < earliest)) {
                  earliest = t.dateObject;
                }
              }

              // 若文件名全部被改过名，尝试用 last_mes 近似兜底，不在全局排行期间拉取全文
              if (!earliest) {
                for (const c of kept) {
                  const lmDate = c.last_mes ? parseTavernDate(c.last_mes) : null;
                  if (lmDate && (!earliest || lmDate < earliest)) earliest = lmDate;
                }
              }

              earliest = mergeArchiveFirstMet(char.avatar, earliest, false);

              if (hasInter) {
                statsList.push({
                  name: char.name || '未知角色',
                  avatarKey: char.avatar,
                  avatar: getCharacterAvatarUrlByFile(char.avatar),
                  messages: msgs,
                  days: earliest ? calcCompanionshipDays(earliest) : 0,
                  sizeRaw: bytes,
                  formattedSize: formatBytes(bytes),
                  firstTimeRaw: earliest,
                  exactDedup: false,
                });
              }
            }
          }
        } catch (err) {
          if (err?.name === 'AbortError') throw err;
        }
      }

      completed++;
      if (typeof onProgress === 'function') {
        onProgress(completed, totalChars);
      }
      await maybeYield();
    }
  }

  try {
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, chars.length) }, () => worker())
    );

    // 合成角色卡已被删除但账本仍有记录的角色（当开启统计已删除聊天时）
    if (settings.showDeletedChats) {
      const liveAvatarSet = new Set(chars.map(c => c?.avatar).filter(Boolean));
      for (const [avatar, rec] of Object.entries(getArchive().chars)) {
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
        const kept = settings.dedupBranches ? filterDuplicateBranchChats(fakeChats) : fakeChats;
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
        });
      }
    }

    // 整个排行榜扫描完毕后只统一落盘 1 次！
    flushStorageSave();
    return statsList;
  } finally {
    if (activeControllers.leaderboard === ctrl) {
      activeControllers.leaderboard = null;
    }
  }
}

/**
 * 从当前同步缓存中立即构建陪伴日历视图所需的数据字典（0 网络请求，毫秒级秒开！）
 * filterAvatar 若传入特定角色 avatar，则仅聚合该角色的相伴日历
 */
export function buildCalendarDaysFromCache(filterAvatar = '') {
  const settings = getSettings();
  const cacheChars = getSyncCache().chars || {};
  const existingCharMap = new Map();
  for (const c of getAllCharacters()) {
    if (c?.avatar) existingCharMap.set(c.avatar, c.name || c.avatar.replace(/\.png$/i, ''));
  }

  const days = {};
  let scannedChars = 0;
  let invalidDates = 0;

  for (const [avatar, cEntry] of Object.entries(cacheChars)) {
    if (filterAvatar && avatar !== filterAvatar) continue;
    if (!existingCharMap.has(avatar) && !settings.showDeletedChats) continue;
    const summary = cEntry?.summary;
    if (!summary) continue;

    scannedChars++;
    const modeBucket = pickModeFromSummary(summary, settings);
    if (!modeBucket || !modeBucket.days) continue;

    invalidDates += (modeBucket.inv || 0);
    const charName = existingCharMap.get(avatar) || cEntry.name || avatar.replace(/\.png$/i, '');
    const fileNames = summary.fileNames || [];

    for (const [dayKey, arr] of Object.entries(modeBucket.days)) {
      if (!Array.isArray(arr)) continue;
      const u = arr[0] || 0;
      const a = arr[1] || 0;
      if (u + a <= 0) continue;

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

  return { days, scannedChars, invalidDates };
}

/**
 * 陪伴日历全角色（或单角色）增量扫描与断点续扫引擎：
 * - 第一阶段 (0~15%)：检查角色存档列表，精准筛选出尚未缓存或有新消息的角色
 * - 第二阶段 (15~100%)：严格串行逐角色增量扫描，每扫完 5 个角色自动做一次断点存盘，
 *   用户随时点击「停止」也会完整保留已扫完的进度，下次点击刷新直接从断点继续！
 */
export async function scanAllForCalendar(options = {}) {
  const {
    filterAvatar = '',
    forceRescan = false,
    onProgress = null,
  } = options;

  const ctrl = startScopedAbortController('calendar');
  const signal = ctrl.signal;
  const maybeYield = createTimeSlicer(12);

  const allChars = getAllCharacters().filter(c => c && c.avatar && (!filterAvatar || c.avatar === filterAvatar));
  if (allChars.length === 0) {
    return { skippedFiles: 0, readFiles: 0, errors: 0, aborted: false };
  }

  const jobs = [];
  let skippedFiles = 0;
  let errors = 0;

  try {
    // 阶段 1：轻量拉取元数据并对比指纹，找出真正需要读取的增量任务
    for (let i = 0; i < allChars.length; i++) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const char = allChars[i];
      const charIdx = getAllCharacters().indexOf(char);
      try {
        const list = await fetchCharacterChatsList(char.avatar, charIdx, signal);
        const charCache = getCharSyncCache(char.avatar, char.name);
        const filesSig = computeCharacterFilesSetSig(list);

        if (!forceRescan && charCache.summary && charCache.summary.filesSig === filesSig) {
          skippedFiles += list.length;
        } else if (list.length > 0) {
          jobs.push({ char, charIdx, list });
        }
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        errors++;
      }

      if (typeof onProgress === 'function') {
        const pct = Math.round(((i + 1) / allChars.length) * 15);
        onProgress(pct, `正在比对增量指纹 · ${i + 1} / ${allChars.length} 位角色`);
      }
      await maybeYield();
    }

    // 所有存档全部命中同步缓存，0 文件需要重读！
    if (jobs.length === 0) {
      flushStorageSave();
      if (typeof onProgress === 'function') {
        onProgress(100, `全部命中增量缓存（跳过 ${skippedFiles} 个未变动存档）`);
      }
      return { skippedFiles, readFiles: 0, errors, aborted: false };
    }

    // 阶段 2：仅对有变动的角色执行严格串行增量扫描 + 断点存盘
    const totalJobFiles = jobs.reduce((sum, j) => sum + j.list.length, 0);
    let processedJobFiles = 0;
    let checkpointCounter = 0;

    for (let jIdx = 0; jIdx < jobs.length; jIdx++) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const { char, charIdx, list } = jobs[jIdx];

      try {
        await scanCharacterIncremental(char.avatar, char.name, list, {
          charIndex: charIdx,
          signal,
          forceRescan,
          autoFlushStorage: false,
          onFileProgress: (curInChar, totalInChar) => {
            const globalDone = processedJobFiles + curInChar;
            const pct = Math.min(99, Math.round(15 + (globalDone / Math.max(1, totalJobFiles)) * 85));
            if (typeof onProgress === 'function') {
              onProgress(
                pct,
                `正在整理 ${char.name} (${curInChar}/${totalInChar}) · 总进度 ${globalDone}/${totalJobFiles} 个待更新存档`
              );
            }
          },
        });
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        errors++;
      }

      processedJobFiles += list.length;
      checkpointCounter++;

      // 每完成 5 位角色的增量更新做一次断点持久化，即便中途退出也不丢进度
      if (checkpointCounter >= 5) {
        checkpointCounter = 0;
        flushStorageSave();
        await yieldToMain();
      } else {
        await maybeYield();
      }
    }

    flushStorageSave();
    if (typeof onProgress === 'function') {
      onProgress(100, '整理完成');
    }
    return { skippedFiles, readFiles: processedJobFiles, errors, aborted: false };
  } catch (err) {
    // 用户主动停止或关闭窗口：把已经扫完的角色断点保存下来！
    flushStorageSave();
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
