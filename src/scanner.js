// 防卡死流式/增量统计扫描引擎 (Schema v4 — 跨端免重扫同步继承 + 并发极速建库 + 单文件级断点秒存)
// 一次增量扫描同时驱动：主面板统计、分享卡片、查看更多（详细统计+羁绊指数）、全局陪伴排行、陪伴日历
// 核心保障：
// 1. 单档零误删 + 真实互动回合去重：同楼重 Roll（含跨分支重 Roll）与分支复制公共楼层只计 1 次，不同支线新聊剧情完整保留
// 2. 电脑 <-> 手机跨端免重扫直接继承：内置跨操作系统无关指纹 (crossSig，免疫 Windows/手机换行符字节差与文件修改时间变化) + 跨端单文件尾部增量追加
// 3. 并发提速 + 单文件级断点续扫：中小档并发读取、10MB+ 超大档单通道防爆内存，每读完大档立即落盘，关弹窗不断后台、刷新绝不重来

import {
  CACHE_SCHEMA_VER,
  MIN_VALID_TIMESTAMP,
  PLUGIN_VERSION,
} from './constants.js';
import {
  getAllCharacters,
  getCurrentCharacterInfo,
  getCharacterAvatarUrlByFile,
  getSTContext,
  fetchCharacterChatsList,
  fetchChatMessages,
  createTimeSlicer,
  yieldToMain,
  isMobileDevice,
  getLocalFileRecords,
  setLocalFileRecords,
} from './tauri-bridge.js';
import {
  parseTavernDate,
  parseTimeFromFilename,
  parseFileSizeToBytes,
  formatBytes,
  formatDateTimeCN,
  toDayKey,
  toHHMM,
  calcCompanionshipDays,
} from './date-utils.js';
import {
  hash53,
  parseChatItemsCount,
  analyzeMessageForScan,
  stripStoryTextForQuote,
  computeRawContentHash,
  buildFileTurnDedupKeys,
  computeBranchLineageHash,
  isExplicitBranchFileName,
  filterDuplicateBranchChats,
} from './dedup.js';
import {
  getSettings,
  isDedupEnabled,
  getArchive,
  getSyncCache,
  getCharSyncCache,
  applyChatArchiveSnapshot,
  mergeArchiveFirstMet,
  markStorageDirty,
  flushStorageSave,
  ensureLocalCacheMirrorHydrated,
} from './storage.js';
import { calculateAdvancedStatsFromDayMap } from './bond-index.js';

// 单文件全文 JSON 解析安全内存上限（配合大文件单通道串行锁，桌面端 220MB / 移动端 65MB 均可直接解析 53MB 大档）
const MAX_FULL_PARSE_BYTES_DESKTOP = 220 * 1024 * 1024;
const MAX_FULL_PARSE_BYTES_MOBILE = 65 * 1024 * 1024;
const HEAVY_FILE_THRESHOLD_BYTES = 10 * 1024 * 1024;
const CHECKPOINT_FILE_BYTES = 3 * 1024 * 1024;

// 去重分钟锚点阈值：同一非零点分钟内超过 80 楼，说明该分钟戳为批量生成，去重改用纯正文+#occ
const SYNTHETIC_DEDUP_PER_MINUTE_LIMIT = 80;
// 日历/峰值过滤阈值：仅在单文件同一非零点分钟灌入 >240 楼，或单文件单日灌入 >1200 楼时隔离假单日峰值
const SYNTHETIC_CALENDAR_PER_MINUTE_LIMIT = 240;
const SYNTHETIC_SINGLE_DAY_DUMP_LIMIT = 1200;

// 6 元组 hhmm 字段特殊标记位（避免把保底记录或批量导入记录误算进「忽略无时间戳消息」）
const HHMM_MISSING_DATE = -1;
const HHMM_METADATA_FALLBACK = -2;
const HHMM_BULK_IMPORT_SUPPRESSED = -3;

// 大存档 (>10MB) 单通道串行解析队列，防止多处并发拉取 50MB+ JSON 冲垮 WebView 内存
let heavyParseActive = 0;
const heavyParseWaiters = [];

async function acquireHeavyParseSlot() {
  while (heavyParseActive >= 1) {
    await new Promise(resolve => heavyParseWaiters.push(resolve));
  }
  heavyParseActive++;
  let released = false;
  return function releaseHeavyParseSlot() {
    if (released) return;
    released = true;
    heavyParseActive--;
    const next = heavyParseWaiters.shift();
    if (next) next();
  };
}

// 若用户正在与 AI 流式对话，后台扫描自动轻轻减速让步，绝不抢占打字机帧率
async function yieldPolitelyIfGenerating(maybeYield) {
  if (getSTContext()?.isGenerating) {
    await new Promise(resolve => setTimeout(resolve, 120));
  } else {
    await maybeYield();
  }
}

const activeControllers = {
  panel: null,
  deep: null,
  leaderboard: null,
  calendar: null,
};

// 后台活跃扫描订阅器（支持关掉弹窗后后台继续静默收尾，再次打开弹窗无缝接管实时进度！）
const backgroundListeners = {
  leaderboard: { onProgress: null, onBatchUpdated: null, lastDone: 0, lastTotal: 0, lastDetail: '', promise: null },
  calendar: { onProgress: null, onBatchUpdated: null, lastPct: 0, lastText: '', promise: null },
};

export function attachScanListeners(scope, handlers = {}) {
  const slot = backgroundListeners[scope];
  if (!slot) return null;
  slot.onProgress = handlers.onProgress || null;
  slot.onBatchUpdated = handlers.onBatchUpdated || null;
  if (isScanActive(scope) && slot.promise) {
    if (scope === 'leaderboard' && slot.onProgress && slot.lastTotal > 0) {
      slot.onProgress(slot.lastDone, slot.lastTotal, 0, slot.lastDetail);
    } else if (scope === 'calendar' && slot.onProgress && slot.lastText) {
      slot.onProgress(slot.lastPct, slot.lastText, true);
    }
    return slot.promise;
  }
  return null;
}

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
  if (backgroundListeners[scope]) {
    backgroundListeners[scope].promise = null;
  }
}

export function isScanActive(scope) {
  return Boolean(activeControllers[scope] && !activeControllers[scope].signal.aborted);
}

function stripExt(fileName) {
  return String(fileName || '').replace(/\.jsonl?$/i, '');
}

function hasFiniteSummaryWords(summary) {
  return Boolean(
    summary?.raw &&
    summary?.dedup &&
    typeof summary.raw.w === 'number' &&
    Number.isFinite(summary.raw.w) &&
    typeof summary.dedup.w === 'number' &&
    Number.isFinite(summary.dedup.w)
  );
}

export function isValidV3Summary(summary) {
  return Boolean(
    summary &&
    summary.ver === CACHE_SCHEMA_VER &&
    hasFiniteSummaryWords(summary) &&
    typeof summary.filesSig === 'string' &&
    !summary.filesSig.startsWith('partial:')
  );
}

function isUsableSummary(summary) {
  return Boolean(summary && summary.ver === CACHE_SCHEMA_VER && hasFiniteSummaryWords(summary));
}

function isValidEmptyEntry(cEntry) {
  return Boolean(cEntry && cEntry.empty === true && cEntry.ver === CACHE_SCHEMA_VER);
}

function isValidV3LbSnap(lbSnap) {
  return Boolean(lbSnap && lbSnap.ver === CACHE_SCHEMA_VER);
}

/**
 * 提取酒馆角色对象上的本机活跃戳
 */
export function getCharActivityStamp(char) {
  if (!char || typeof char !== 'object') return '';
  return `${char.date_last_chat || 0}|${char.chat || ''}|${char.chat_size || 0}`;
}

/**
 * 提取跨设备一致的轻量角色聊天标识（不依赖设备本地文件 mtime 与 CRLF 字节数，供电脑<->手机 TT-Sync 秒级免查）
 */
function getCrossDeviceChatHint(char) {
  if (!char || typeof char !== 'object') return '';
  return stripExt(char.chat || '');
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
 * 本机精确文件指纹：楼层数 + 字节数 + 最后消息摘要
 */
export function computeFileSig(chat) {
  const items = parseChatItemsCount(chat?.chat_items);
  const bytes = Math.round(parseFileSizeToBytes(chat?.file_size));
  const lm = String(chat?.last_mes || '').slice(0, 24);
  return `${items}|${bytes}|${lm}`;
}

/**
 * 跨平台/跨操作系统不变的文件指纹（免疫 Windows \r\n 与 Android/iOS \n 字节差异及不同后端 file_size 舍入差异）
 */
export function computeCrossPlatformFileSig(chat) {
  const items = parseChatItemsCount(chat?.chat_items);
  const hasContent = items > 0 ? 1 : (parseFileSizeToBytes(chat?.file_size) > 512 ? 1 : 0);
  const lmDt = chat?.last_mes ? parseTavernDate(chat.last_mes) : null;
  const lmMin = (lmDt && lmDt.getTime() > MIN_VALID_TIMESTAMP) ? Math.floor(lmDt.getTime() / 60000) : 0;
  return `${items}|${hasContent}|${lmMin}`;
}

export function computeCharacterFilesSetSig(liveChats) {
  if (!Array.isArray(liveChats) || liveChats.length === 0) return 'empty';
  const parts = liveChats
    .map(c => `${stripExt(c.file_name)}:${computeFileSig(c)}`)
    .sort();
  return `${parts.length}:${hash53(parts.join('||'))}`;
}

/**
 * 跨设备不变的角色存档集合总指纹：只要电脑与手机上的存档列表和楼层数一致，100% 命中，0 重扫！
 */
export function computeCrossPlatformFilesSetSig(liveChats) {
  if (!Array.isArray(liveChats) || liveChats.length === 0) return 'empty';
  const parts = liveChats
    .map(c => `${stripExt(c.file_name)}:${computeCrossPlatformFileSig(c)}`)
    .sort();
  return `x${parts.length}:${hash53(parts.join('||'))}`;
}

function isSummaryMatchingSigs(summary, filesSig, crossSig) {
  if (!isValidV3Summary(summary)) return false;
  if (summary.filesSig === filesSig) return true;
  if (crossSig && summary.crossSig && summary.crossSig === crossSig) return true;
  return false;
}

function getMaxSingleLiveChatItems(liveChats) {
  if (!Array.isArray(liveChats) || liveChats.length === 0) return 0;
  let maxItems = 0;
  for (const c of liveChats) {
    const n = parseChatItemsCount(c?.chat_items);
    if (n > maxItems) maxItems = n;
  }
  return maxItems;
}

function buildLbSnapFromLiveChats(liveChats, charCache) {
  const filesSig = computeCharacterFilesSetSig(liveChats);
  const crossSig = computeCrossPlatformFilesSetSig(liveChats);
  if (!Array.isArray(liveChats) || liveChats.length === 0) {
    return { ver: CACHE_SCHEMA_VER, filesSig: 'empty', crossSig: 'empty', fileCount: 0, maxSingle: 0, raw: null, dedup: null };
  }

  const maxSingle = getMaxSingleLiveChatItems(liveChats);

  function summarizeList(list, enforceMinFloor = 0) {
    let m = 0;
    let b = 0;
    let earliest = charCache?.et ? new Date(charCache.et) : null;
    let active = false;

    for (const c of list) {
      const n = parseChatItemsCount(c.chat_items);
      const bytes = Math.round(parseFileSizeToBytes(c.file_size));
      m += n;
      b += bytes;
      if (n > 1 || (n === 0 && bytes > 5 * 1024)) active = true;
      const t = parseTimeFromFilename(c.file_name);
      if (t?.dateObject && (!earliest || t.dateObject < earliest)) {
        earliest = t.dateObject;
      }
    }

    if (enforceMinFloor > m) {
      m = enforceMinFloor;
      if (m > 1) active = true;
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

  const dedupChats = liveChats.length <= 1
    ? liveChats
    : filterDuplicateBranchChats(liveChats, charCache?.files);

  return {
    ver: CACHE_SCHEMA_VER,
    filesSig,
    crossSig,
    fileCount: liveChats.length,
    maxSingle,
    raw: summarizeList(liveChats, maxSingle),
    dedup: summarizeList(dedupChats, maxSingle),
  };
}

function getArchivedChatsForAvatar(avatar) {
  const rec = getArchive().chars?.[avatar];
  if (!rec?.chats) return [];
  const out = [];
  for (const [id, e] of Object.entries(rec.chats)) {
    if (!e?.gone) continue;
    if (parseChatItemsCount(e.n) <= 1) continue;
    out.push({
      file_name: `${id}.jsonl`,
      chat_items: parseChatItemsCount(e.n),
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

export function pickModeFromSummary(summary, settings = getSettings()) {
  if (!isUsableSummary(summary)) return null;
  return isDedupEnabled(settings) ? (summary.dedup || summary.raw) : summary.raw;
}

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

function buildMetadataFallbackFileRecord(chatObj, charCache) {
  const fileId = stripExt(chatObj.file_name);
  const sig = computeFileSig(chatObj);
  const crossSig = computeCrossPlatformFileSig(chatObj);
  const fileBytes = parseFileSizeToBytes(chatObj.file_size);
  const metaItems = parseChatItemsCount(chatObj.chat_items);
  const estCount = metaItems > 0
    ? metaItems
    : (fileBytes > 512 ? Math.max(1, Math.round(fileBytes / 2048)) : 0);

  const ratio = (Number.isFinite(charCache?.wordRatio) && charCache.wordRatio > 0) ? charCache.wordRatio : 32.5;
  const totalWords = estCount > 0 ? Math.round((fileBytes / 1024) * ratio) : 0;
  const avgWords = estCount > 0 ? Math.floor(totalWords / estCount) : 0;
  const remainderWords = estCount > 0 ? (totalWords - avgWords * estCount) : 0;

  const fnTime = parseTimeFromFilename(chatObj.file_name)?.dateObject || null;
  const lmTime = chatObj.last_mes ? parseTavernDate(chatObj.last_mes) : null;
  const earliestMs = fnTime
    ? fnTime.getTime()
    : (charCache?.et || (lmTime ? lmTime.getTime() : null));
  const latestMs = lmTime ? lmTime.getTime() : earliestMs;

  const userCount = Math.floor(estCount / 2);
  const charCount = estCount - userCount;
  const baseSeed = hash53(`FALLBACK|${fileId}|${crossSig}`);

  const floorTuples = new Array(estCount);
  for (let i = 0; i < estCount; i++) {
    const isUserBit = (i % 2 === 1 && i <= userCount * 2) ? 1 : 0;
    const k = hash53(`FB|${baseSeed}|${i}`);
    const w = i === 0 ? (avgWords + remainderWords) : avgWords;
    floorTuples[i] = [k, k, w, isUserBit, '', HHMM_METADATA_FALLBACK];
  }

  return {
    fileMeta: {
      ver: CACHE_SCHEMA_VER,
      sig,
      crossSig,
      bytes: Math.round(fileBytes),
      w: totalWords,
      c: estCount,
      u: userCount,
      a: charCount,
      et: earliestMs,
      lt: latestMs,
      mainChat: chatObj?.chat_metadata?.main_chat ? stripExt(chatObj.chat_metadata.main_chat) : null,
      headHash: '',
      inv: 0,
      fallback: 1,
    },
    floorTuples,
  };
}

/**
 * 极速单遍解析单个聊天文件
 */
async function parseSingleChatFile(avatar, charName, chatObj, charCache, maybeYield, signal) {
  const fileId = stripExt(chatObj.file_name);
  const sig = computeFileSig(chatObj);
  const crossSig = computeCrossPlatformFileSig(chatObj);
  const expectedItems = parseChatItemsCount(chatObj.chat_items);
  const fileBytes = parseFileSizeToBytes(chatObj.file_size);

  if (expectedItems === 0 && fileBytes >= 0 && fileBytes < 180 && !chatObj.last_mes) {
    const fnTime = parseTimeFromFilename(chatObj.file_name)?.dateObject?.getTime() || null;
    return {
      fileMeta: {
        ver: CACHE_SCHEMA_VER,
        sig,
        crossSig,
        bytes: Math.round(fileBytes),
        w: 0,
        c: 0,
        u: 0,
        a: 0,
        et: fnTime,
        lt: fnTime,
        mainChat: chatObj?.chat_metadata?.main_chat ? stripExt(chatObj.chat_metadata.main_chat) : null,
        headHash: '',
        inv: 0,
      },
      floorTuples: [],
    };
  }

  const safeLimit = isMobileDevice() ? MAX_FULL_PARSE_BYTES_MOBILE : MAX_FULL_PARSE_BYTES_DESKTOP;
  if (fileBytes > safeLimit) {
    return buildMetadataFallbackFileRecord(chatObj, charCache);
  }

  const dynamicTimeoutMs = Math.max(
    45000,
    Math.min(150000, 30000 + Math.round((fileBytes / (1024 * 1024)) * 1600))
  );

  let releaseHeavy = null;
  let messages;
  try {
    if (fileBytes >= HEAVY_FILE_THRESHOLD_BYTES) {
      releaseHeavy = await acquireHeavyParseSlot();
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    }
    messages = await fetchChatMessages(avatar, charName, fileId, signal, dynamicTimeoutMs);
  } finally {
    if (releaseHeavy) releaseHeavy();
  }

  let headerMainChat = chatObj?.chat_metadata?.main_chat ? stripExt(chatObj.chat_metadata.main_chat) : null;
  let headerCreateMs = null;
  let seenValidJsonlRows = 0;

  const rawFloors = [];
  const nonMidnightMinuteFreq = new Map();
  const dayFreq = new Map();
  let timedFloorsCount = 0;
  let hiddenFloorsCount = 0;

  for (let i = 0; i < messages.length; i++) {
    // 降低让步频率至每 256 楼检查一次时间预算（减少 75% setTimeout 调度空耗，同时保持 14ms 丝滑帧率）
    if ((i & 255) === 255) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      await maybeYield();
    }
    const m = messages[i];
    if (!m || typeof m !== 'object') continue;
    seenValidJsonlRows++;

    if (m.mes === undefined && m.is_user === undefined) {
      if (m.chat_metadata?.main_chat && !headerMainChat) {
        headerMainChat = stripExt(m.chat_metadata.main_chat);
      }
      if (m.create_date && !headerCreateMs) {
        const cd = parseTavernDate(m.create_date);
        if (cd && cd.getTime() > MIN_VALID_TIMESTAMP) headerCreateMs = cd.getTime();
      }
      continue;
    }

    // 仅排除无正文的内部空工具调用行；酒馆中通过 /hide、小眼睛或总结插件隐藏的历史真实对话均标记为 is_system: true，必须完整纳入统计！
    if (m.is_system === true && !m.mes && Array.isArray(m.extra?.tool_invocations)) continue;
    if (m.is_system === true) hiddenFloorsCount++;

    const rawText = typeof m.mes === 'string' ? m.mes : String(m.mes ?? '');
    const isUser = Boolean(m.is_user);

    // 单遍零分配分析：一次完成思维链剥离 + 剧情指纹 + 字数统计！
    const { rawHash, words, isShort } = analyzeMessageForScan(isUser, rawText);

    const rawDateVal =
      m.send_date ??
      m.gen_finished ??
      m.gen_started ??
      m.extra?.gen_finished ??
      m.timestamp ??
      m.create_date ??
      null;
    const dt = rawDateVal ? parseTavernDate(rawDateVal) : null;
    const tsMs = (dt && dt.getTime() > MIN_VALID_TIMESTAMP) ? dt.getTime() : 0;

    // 仅在开场前 4 楼（用于分支家族血缘识别与开场白锚定）或无时间戳消息时才计算 swipes[0]，省去 99% 多余大文本计算
    let swipe0Hash = rawHash;
    if (
      !isUser &&
      (rawFloors.length < 4 || tsMs === 0) &&
      Array.isArray(m.swipes) &&
      typeof m.swipes[0] === 'string' &&
      m.swipes[0].length > 0 &&
      m.swipes[0] !== rawText
    ) {
      swipe0Hash = computeRawContentHash(false, m.swipes[0]);
    }

    const isExactMidnightDateOnly =
      tsMs > 0 &&
      dt.getHours() === 0 &&
      dt.getMinutes() === 0 &&
      dt.getSeconds() === 0 &&
      dt.getMilliseconds() === 0;

    const minuteBucket = (tsMs > 0 && !isExactMidnightDateOnly) ? Math.floor(tsMs / 60000) : 0;
    const dayKey = tsMs > 0 ? toDayKey(dt) : '';
    const hhmm = tsMs > 0 ? (isExactMidnightDateOnly ? -1 : toHHMM(dt)) : HHMM_MISSING_DATE;

    if (tsMs > 0) {
      timedFloorsCount++;
      if (minuteBucket > 0) {
        nonMidnightMinuteFreq.set(minuteBucket, (nonMidnightMinuteFreq.get(minuteBucket) || 0) + 1);
      }
      if (dayKey) {
        dayFreq.set(dayKey, (dayFreq.get(dayKey) || 0) + 1);
      }
    }

    rawFloors.push({
      isUser,
      rawHash,
      swipe0Hash,
      isShort,
      words,
      tsMs,
      minuteBucket,
      dayKey,
      hhmm,
      isSyntheticTs: isExactMidnightDateOnly,
      suppressCalendarDay: false,
    });
  }

  if (expectedItems >= 5 && rawFloors.length === 0) {
    throw new Error(`Empty messages payload for non-empty chat (${expectedItems} expected, ${seenValidJsonlRows} rows seen)`);
  }

  const bulkDumpDays = new Set();
  for (const [dKey, dCount] of dayFreq.entries()) {
    if (dCount > SYNTHETIC_SINGLE_DAY_DUMP_LIMIT) {
      bulkDumpDays.add(dKey);
    } else if (
      dCount >= 800 &&
      timedFloorsCount > 0 &&
      (dCount / timedFloorsCount) >= 0.92 &&
      nonMidnightMinuteFreq.size > 0 &&
      nonMidnightMinuteFreq.size <= 15
    ) {
      bulkDumpDays.add(dKey);
    }
  }

  let totalWords = 0;
  let userCount = 0;
  let charCount = 0;
  let earliestMs = null;
  let latestMs = null;
  let trueMissingDates = 0;

  for (let i = 0; i < rawFloors.length; i++) {
    const f = rawFloors[i];
    const minCount = f.minuteBucket > 0 ? (nonMidnightMinuteFreq.get(f.minuteBucket) || 0) : 0;

    if (minCount > SYNTHETIC_DEDUP_PER_MINUTE_LIMIT) {
      f.isSyntheticTs = true;
    }
    if (minCount > SYNTHETIC_CALENDAR_PER_MINUTE_LIMIT || (f.dayKey && bulkDumpDays.has(f.dayKey))) {
      f.suppressCalendarDay = true;
    }

    if (f.tsMs > 0) {
      if (earliestMs === null || f.tsMs < earliestMs) earliestMs = f.tsMs;
      if (latestMs === null || f.tsMs > latestMs) latestMs = f.tsMs;
    } else {
      trueMissingDates++;
    }

    totalWords += f.words;
    if (f.isUser) userCount++;
    else charCount++;
  }

  if (earliestMs === null) {
    const fnTime = parseTimeFromFilename(chatObj.file_name);
    if (fnTime?.dateObject) earliestMs = fnTime.dateObject.getTime();
    else if (headerCreateMs) earliestMs = headerCreateMs;
  }

  await maybeYield();
  const dedupKeyPairs = buildFileTurnDedupKeys(rawFloors);

  const floorTuples = new Array(rawFloors.length);
  const lineageSample = [];

  for (let i = 0; i < rawFloors.length; i++) {
    const f = rawFloors[i];
    const [k1, k2] = dedupKeyPairs[i];
    if (lineageSample.length < 4) lineageSample.push(f.swipe0Hash || f.rawHash);

    let effectiveDayKey = f.dayKey;
    let effectiveHHMM = f.hhmm;

    if (!f.dayKey) {
      effectiveDayKey = '';
      effectiveHHMM = HHMM_MISSING_DATE;
    } else if (f.suppressCalendarDay) {
      effectiveDayKey = '';
      effectiveHHMM = HHMM_BULK_IMPORT_SUPPRESSED;
    }

    floorTuples[i] = [k1, k2, f.words, f.isUser ? 1 : 0, effectiveDayKey, effectiveHHMM];
  }

  return {
    fileMeta: {
      ver: CACHE_SCHEMA_VER,
      sig,
      crossSig,
      bytes: Math.round(fileBytes),
      w: totalWords,
      c: rawFloors.length,
      u: userCount,
      a: charCount,
      et: earliestMs,
      lt: latestMs,
      mainChat: headerMainChat,
      headHash: computeBranchLineageHash(lineageSample),
      inv: trueMissingDates,
      hid: hiddenFloorsCount,
    },
    floorTuples,
  };
}

function addTupleToSummaryBucket(bucket, tuple, fileIdx) {
  const [, , words, isUserBit, dayKey, hhmm] = tuple;
  bucket.c++;
  if (isUserBit) bucket.u++;
  else bucket.a++;
  bucket.w += Number.isFinite(words) ? words : 0;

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
  } else if (hhmm === HHMM_MISSING_DATE) {
    bucket.inv++;
  }
}

function cloneSummaryBucket(src) {
  const nextDays = {};
  for (const [k, arr] of Object.entries(src?.days || {})) {
    if (Array.isArray(arr)) {
      nextDays[k] = [arr[0] || 0, arr[1] || 0, arr[2] ?? 9999, arr[3] ?? -1, Array.isArray(arr[4]) ? arr[4].slice() : []];
    }
  }
  return {
    c: src?.c || 0,
    u: src?.u || 0,
    a: src?.a || 0,
    w: src?.w || 0,
    bytes: src?.bytes || 0,
    inv: src?.inv || 0,
    days: nextDays,
  };
}

async function buildCharacterSummary(liveChats, filesMetaMap, tuplesByFileId, filesSig, crossSig, maybeYield) {
  const sortedChats = liveChats.slice().sort((a, b) => {
    const idA = stripExt(a.file_name);
    const idB = stripExt(b.file_name);
    const fbA = filesMetaMap[idA]?.fallback ? 1 : 0;
    const fbB = filesMetaMap[idB]?.fallback ? 1 : 0;
    if (fbA !== fbB) return fbA - fbB;

    const lenA = (tuplesByFileId[idA]?.length) || parseChatItemsCount(a.chat_items);
    const lenB = (tuplesByFileId[idB]?.length) || parseChatItemsCount(b.chat_items);
    if (lenB !== lenA) return lenB - lenA;

    const branchA = isExplicitBranchFileName(idA) ? 1 : 0;
    const branchB = isExplicitBranchFileName(idB) ? 1 : 0;
    if (branchA !== branchB) return branchA - branchB;

    const ta = parseTimeFromFilename(a.file_name)?.dateObject?.getTime() ?? filesMetaMap[idA]?.et ?? Number.MAX_SAFE_INTEGER;
    const tb = parseTimeFromFilename(b.file_name)?.dateObject?.getTime() ?? filesMetaMap[idB]?.et ?? Number.MAX_SAFE_INTEGER;
    return ta - tb || String(a.file_name).localeCompare(String(b.file_name));
  });

  const fileNames = sortedChats.map(c => stripExt(c.file_name));
  const fileIndexMap = new Map(fileNames.map((fn, idx) => [fn, idx]));

  const hasAnyFallback = sortedChats.some(c => Boolean(filesMetaMap[stripExt(c.file_name)]?.fallback));
  const keptBranchRepSet = hasAnyFallback
    ? new Set(filterDuplicateBranchChats(sortedChats, filesMetaMap).map(c => stripExt(c.file_name)))
    : null;

  const rawB = { c: 0, u: 0, a: 0, w: 0, bytes: 0, inv: 0, days: {} };
  const dedupB = { c: 0, u: 0, a: 0, w: 0, bytes: 0, inv: 0, days: {} };
  const seenKeys = new Set();

  let earliestMs = null;
  let maxSingleFileFloors = 0;

  for (const chat of sortedChats) {
    const fileId = stripExt(chat.file_name);
    const fileIdx = fileIndexMap.get(fileId);
    const meta = filesMetaMap[fileId];
    const tuples = tuplesByFileId[fileId] || [];
    const fileBytes = parseFileSizeToBytes(chat.file_size);
    const isFallbackFile = Boolean(meta?.fallback);

    if (tuples.length > maxSingleFileFloors) {
      maxSingleFileFloors = tuples.length;
    }

    if (meta?.et && (!earliestMs || meta.et < earliestMs)) {
      earliestMs = meta.et;
    }

    rawB.bytes += fileBytes;

    if (!isFallbackFile) {
      let fileUniqueInDedup = 0;
      for (let i = 0; i < tuples.length; i++) {
        if ((i & 255) === 255) await maybeYield();
        const tup = tuples[i];
        const k1 = tup[0];
        const k2 = tup[1];

        addTupleToSummaryBucket(rawB, tup, fileIdx);

        if (!seenKeys.has(k1) && !seenKeys.has(k2)) {
          seenKeys.add(k1);
          seenKeys.add(k2);
          addTupleToSummaryBucket(dedupB, tup, fileIdx);
          fileUniqueInDedup++;
        }
      }

      if (tuples.length > 0) {
        dedupB.bytes += Math.round(fileBytes * (fileUniqueInDedup / tuples.length));
      } else {
        dedupB.bytes += fileBytes;
      }
    } else {
      for (let i = 0; i < tuples.length; i++) {
        if ((i & 255) === 255) await maybeYield();
        addTupleToSummaryBucket(rawB, tuples[i], fileIdx);
      }

      const isKeptRepresentative = !keptBranchRepSet || keptBranchRepSet.has(fileId);
      if (isKeptRepresentative && tuples.length > 0) {
        const startFloor = dedupB.c > 0 && isExplicitBranchFileName(fileId)
          ? Math.min(tuples.length, dedupB.c)
          : (dedupB.c >= tuples.length ? tuples.length : 0);
        let addedFb = 0;
        for (let i = startFloor; i < tuples.length; i++) {
          if ((i & 255) === 255) await maybeYield();
          addTupleToSummaryBucket(dedupB, tuples[i], fileIdx);
          addedFb++;
        }
        dedupB.bytes += Math.round(fileBytes * (addedFb / tuples.length));
      }
    }
  }

  if (dedupB.c < maxSingleFileFloors) {
    dedupB.c = maxSingleFileFloors;
  }

  return {
    ver: CACHE_SCHEMA_VER,
    filesSig,
    crossSig,
    et: earliestMs,
    fileNames,
    raw: rawB,
    dedup: dedupB,
  };
}

/**
 * 判断单个存档是否命中跨设备文件元数据缓存（用于 TT-Sync 电脑同步到手机后免重下未改动的旧分支大档）
 */
function isCrossDeviceFileMetaUnchanged(chat, cachedMeta) {
  if (!cachedMeta || cachedMeta.ver !== CACHE_SCHEMA_VER) return false;
  if (typeof cachedMeta.w !== 'number' || !Number.isFinite(cachedMeta.w)) return false;
  const curCross = computeCrossPlatformFileSig(chat);
  if (cachedMeta.crossSig && cachedMeta.crossSig === curCross) return true;
  const curItems = parseChatItemsCount(chat?.chat_items);
  return curItems > 0 && curItems === cachedMeta.c;
}

/**
 * 增量深度扫描指定角色（全界面统一核心入口）
 * - 支持跨设备免重扫（summary.crossSig 命中直接 0 下载继承）
 * - 支持跨设备尾部增量追加（电脑同步到手机后继续在手机新聊几句时，只下载当前变动的 1 个文件追加新楼层，绝不重下其余 11 个 50MB 旧分支）
 * - 支持多文件并发读取 + 单文件级 IndexedDB 实时断点保存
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
  await ensureLocalCacheMirrorHydrated();
  const maybeYield = createTimeSlicer(14);

  const rawList = Array.isArray(liveChatsInput)
    ? liveChatsInput
    : await fetchCharacterChatsList(avatar, charIndex, signal);

  const allChatsWithArchived = applyChatArchiveSnapshot(avatar, charName, rawList, false);
  const liveChats = allChatsWithArchived.filter(c => !c.cas_archived);
  const archivedChats = allChatsWithArchived.filter(c => c.cas_archived);

  const charCache = getCharSyncCache(avatar, charName);
  const charObj = findCharObjByAvatar(avatar);
  const curStamp = charObj ? getCharActivityStamp(charObj) : '';
  const curChatHint = charObj ? getCrossDeviceChatHint(charObj) : '';
  const filesSig = computeCharacterFilesSetSig(liveChats);
  const crossSig = computeCrossPlatformFilesSetSig(liveChats);

  if (liveChats.length === 0) {
    charCache.ver = CACHE_SCHEMA_VER;
    charCache.empty = true;
    charCache.summary = null;
    charCache.lbSnap = { ver: CACHE_SCHEMA_VER, filesSig: 'empty', crossSig: 'empty', fileCount: 0, maxSingle: 0, raw: null, dedup: null };
    if (curStamp) charCache.checkedStamp = curStamp;
    charCache.syncChat = curChatHint;
    charCache.updatedAt = Date.now();
    markStorageDirty(autoFlushStorage);
    return composeFinalCharacterResult(avatar, charName, null, liveChats, archivedChats, charCache, autoFlushStorage);
  }

  charCache.ver = CACHE_SCHEMA_VER;
  charCache.empty = false;
  let summary = charCache.summary;

  // 1. 本机指纹或跨设备指纹 (crossSig) 命中：0 下载秒返！（电脑 <-> 手机 TT-Sync 完美无损直接继承！）
  if (!forceRescan && isSummaryMatchingSigs(summary, filesSig, crossSig)) {
    let metaPatched = false;
    if (summary.filesSig !== filesSig || summary.crossSig !== crossSig) {
      summary.filesSig = filesSig;
      summary.crossSig = crossSig;
      metaPatched = true;
    }
    if (curStamp && charCache.checkedStamp !== curStamp) {
      charCache.checkedStamp = curStamp;
      charCache.syncChat = curChatHint;
      metaPatched = true;
    }
    if (!isValidV3LbSnap(charCache.lbSnap) || charCache.lbSnap.crossSig !== crossSig) {
      charCache.lbSnap = buildLbSnapFromLiveChats(liveChats, charCache);
      metaPatched = true;
    }
    if (metaPatched) markStorageDirty(autoFlushStorage);
    return composeFinalCharacterResult(avatar, charName, summary, liveChats, archivedChats, charCache, autoFlushStorage);
  }

  const localRecords = (!forceRescan ? (await getLocalFileRecords(avatar)) : null) || {};
  const prevFilesMeta = (!forceRescan && charCache.files && typeof charCache.files === 'object') ? charCache.files : {};

  // 2. 跨设备单档续聊尾部增量追加模式：
  // 当手机端通过 TT-Sync 继承了电脑端已算好的 summary，但手机本地 IndexedDB 没有其余未变动旧分支的 tuples 时，
  // 若旧分支均未删减且仅当前活跃存档增长了新楼层，只拉取变动的存档并把新增尾部楼层追加进 summary，免去重下几百 MB 旧分支！
  if (!forceRescan && isValidV3Summary(summary) && liveChats.length >= 2) {
    const liveById = new Map(liveChats.map(c => [stripExt(c.file_name), c]));
    const prevIds = Object.keys(prevFilesMeta);
    const noDeletedPrevFile = prevIds.length > 0 && prevIds.every(id => liveById.has(id));
    let missingLocalForUnchanged = 0;
    let canDeltaAppend = noDeletedPrevFile;
    const deltaTargets = [];

    if (canDeltaAppend) {
      for (const chat of liveChats) {
        const fId = stripExt(chat.file_name);
        const oldM = prevFilesMeta[fId];
        const hasLocal = Boolean(localRecords[fId]?.ver === CACHE_SCHEMA_VER && Array.isArray(localRecords[fId]?.tuples));

        if (oldM && isCrossDeviceFileMetaUnchanged(chat, oldM)) {
          if (!hasLocal) missingLocalForUnchanged++;
        } else {
          const curItems = parseChatItemsCount(chat.chat_items);
          if (oldM && curItems > 0 && curItems < oldM.c) {
            canDeltaAppend = false; // 发生了删楼回退，需全量重算
            break;
          }
          if (isExplicitBranchFileName(fId) && !oldM) {
            canDeltaAppend = false; // 新开了分支档，走完整跨档比对
            break;
          }
          deltaTargets.push({ chat, fId, oldM });
        }
      }
    }

    if (canDeltaAppend && missingLocalForUnchanged > 0 && deltaTargets.length > 0 && deltaTargets.length <= 2) {
      try {
        const nextRaw = cloneSummaryBucket(summary.raw);
        const nextDedup = cloneSummaryBucket(summary.dedup);
        const nextFileNames = Array.isArray(summary.fileNames) ? summary.fileNames.slice() : [];
        const nextMetaMap = { ...prevFilesMeta };
        const nextLocal = { ...localRecords };
        const deltaSeen = new Set();
        let earliestMs = summary.et || null;

        for (let idx = 0; idx < deltaTargets.length; idx++) {
          if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          const { chat, fId, oldM } = deltaTargets[idx];
          const parsed = await parseSingleChatFile(avatar, charName, chat, charCache, maybeYield, signal);
          const oldCount = oldM?.c || 0;
          if (parsed.floorTuples.length < oldCount) {
            throw new Error('Floor count shrunk after parse');
          }

          let fileIdx = nextFileNames.indexOf(fId);
          if (fileIdx < 0) {
            fileIdx = nextFileNames.length;
            nextFileNames.push(fId);
          }

          for (let t = oldCount; t < parsed.floorTuples.length; t++) {
            const tup = parsed.floorTuples[t];
            addTupleToSummaryBucket(nextRaw, tup, fileIdx);
            if (!deltaSeen.has(tup[0]) && !deltaSeen.has(tup[1])) {
              deltaSeen.add(tup[0]);
              deltaSeen.add(tup[1]);
              addTupleToSummaryBucket(nextDedup, tup, fileIdx);
            }
          }

          const newBytes = Math.round(parseFileSizeToBytes(chat.file_size));
          const oldBytes = Math.round(oldM?.bytes || 0);
          const byteDiff = Math.max(0, newBytes - oldBytes);
          nextRaw.bytes += byteDiff;
          nextDedup.bytes += byteDiff;

          if (parsed.fileMeta.et && (!earliestMs || parsed.fileMeta.et < earliestMs)) {
            earliestMs = parsed.fileMeta.et;
          }

          nextMetaMap[fId] = parsed.fileMeta;
          nextLocal[fId] = { ver: CACHE_SCHEMA_VER, sig: parsed.fileMeta.sig, crossSig: parsed.fileMeta.crossSig, tuples: parsed.floorTuples };
          if (typeof onFileProgress === 'function') {
            onFileProgress(liveChats.length - deltaTargets.length + idx + 1, liveChats.length, fId);
          }
        }

        await setLocalFileRecords(avatar, nextLocal);
        const deltaSummary = {
          ver: CACHE_SCHEMA_VER,
          filesSig,
          crossSig,
          et: earliestMs,
          fileNames: nextFileNames,
          raw: nextRaw,
          dedup: nextDedup,
        };
        charCache.files = nextMetaMap;
        charCache.summary = deltaSummary;
        if (curStamp) charCache.checkedStamp = curStamp;
        charCache.syncChat = curChatHint;
        charCache.updatedAt = Date.now();
        charCache.lbSnap = buildLbSnapFromLiveChats(liveChats, charCache);
        markStorageDirty(autoFlushStorage);
        return composeFinalCharacterResult(avatar, charName, deltaSummary, liveChats, archivedChats, charCache, autoFlushStorage);
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        // 回退至下方的标准并发扫描
      }
    }
  }

  // 3. 标准逐文件增量检查 + 多通道并发极速读取 + 单文件级 IndexedDB 实时断点保存
  const nextLocalRecords = { ...localRecords };
  const nextFilesMeta = {};
  const tuplesByFileId = {};
  const pendingFetchItems = [];
  let localDirty = false;
  let fallbackFilesCount = 0;
  let completedFiles = 0;

  for (let i = 0; i < liveChats.length; i++) {
    const chat = liveChats[i];
    const fileId = stripExt(chat.file_name);
    const sig = computeFileSig(chat);
    const fCrossSig = computeCrossPlatformFileSig(chat);

    const cachedMeta = !forceRescan ? prevFilesMeta[fileId] : null;
    const cachedLocal = !forceRescan ? localRecords[fileId] : null;

    const hitFileCache = Boolean(
      cachedMeta &&
      cachedMeta.ver === CACHE_SCHEMA_VER &&
      typeof cachedMeta.w === 'number' &&
      Number.isFinite(cachedMeta.w) &&
      (cachedMeta.sig === sig || (cachedMeta.crossSig && cachedMeta.crossSig === fCrossSig)) &&
      cachedLocal &&
      cachedLocal.ver === CACHE_SCHEMA_VER &&
      (cachedLocal.sig === sig || (cachedLocal.crossSig && cachedLocal.crossSig === fCrossSig)) &&
      Array.isArray(cachedLocal.tuples) &&
      cachedLocal.tuples.every(t => Array.isArray(t) && typeof t[2] === 'number' && Number.isFinite(t[2]))
    );

    if (hitFileCache) {
      nextFilesMeta[fileId] = cachedMeta;
      tuplesByFileId[fileId] = cachedLocal.tuples;
      nextLocalRecords[fileId] = cachedLocal;
      if (cachedMeta.fallback) fallbackFilesCount++;
      completedFiles++;
    } else {
      pendingFetchItems.push({ chat, fileId, sig, fCrossSig, cachedMeta, cachedLocal });
    }
  }

  if (completedFiles > 0 && pendingFetchItems.length > 0 && typeof onFileProgress === 'function') {
    onFileProgress(completedFiles, liveChats.length, '');
  }

  if (pendingFetchItems.length > 0) {
    // 小存档优先快速并发扫完，大存档自动经由 acquireHeavyParseSlot 单通道排队
    pendingFetchItems.sort((a, b) => parseFileSizeToBytes(a.chat.file_size) - parseFileSizeToBytes(b.chat.file_size));

    const FILE_CONCURRENCY = isMobileDevice() ? 2 : 3;
    let nextFetchIdx = 0;
    let unsavedFetchedCount = 0;
    let unsavedFetchedBytes = 0;
    let checkpointChain = Promise.resolve();

    const flushMidCharCheckpoint = async (forceNow = false) => {
      if (!forceNow && unsavedFetchedCount < 3 && unsavedFetchedBytes < CHECKPOINT_FILE_BYTES) return;
      unsavedFetchedCount = 0;
      unsavedFetchedBytes = 0;
      charCache.files = { ...prevFilesMeta, ...nextFilesMeta };
      markStorageDirty(false);
      checkpointChain = checkpointChain.then(() => setLocalFileRecords(avatar, { ...nextLocalRecords })).catch(() => {});
      await checkpointChain;
    };

    async function fileFetchWorker() {
      while (nextFetchIdx < pendingFetchItems.length) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const item = pendingFetchItems[nextFetchIdx++];
        const { chat, fileId, sig, fCrossSig, cachedMeta, cachedLocal } = item;
        const fBytes = parseFileSizeToBytes(chat.file_size);

        try {
          const parsed = await parseSingleChatFile(avatar, charName, chat, charCache, maybeYield, signal);
          nextFilesMeta[fileId] = parsed.fileMeta;
          tuplesByFileId[fileId] = parsed.floorTuples;
          nextLocalRecords[fileId] = {
            ver: CACHE_SCHEMA_VER,
            sig,
            crossSig: fCrossSig,
            tuples: parsed.floorTuples,
          };
          localDirty = true;
          unsavedFetchedCount++;
          unsavedFetchedBytes += fBytes;
          if (parsed.fileMeta.fallback) fallbackFilesCount++;
        } catch (err) {
          if (err?.name === 'AbortError') throw err;
          fallbackFilesCount++;
          if (cachedMeta?.ver === CACHE_SCHEMA_VER && Array.isArray(cachedLocal?.tuples)) {
            nextFilesMeta[fileId] = cachedMeta;
            tuplesByFileId[fileId] = cachedLocal.tuples;
            nextLocalRecords[fileId] = cachedLocal;
          } else {
            const fb = buildMetadataFallbackFileRecord(chat, charCache);
            nextFilesMeta[fileId] = fb.fileMeta;
            tuplesByFileId[fileId] = fb.floorTuples;
            nextLocalRecords[fileId] = {
              ver: CACHE_SCHEMA_VER,
              sig,
              crossSig: fCrossSig,
              tuples: fb.floorTuples,
            };
            localDirty = true;
            unsavedFetchedCount++;
          }
        }

        completedFiles++;
        if (typeof onFileProgress === 'function') {
          onFileProgress(completedFiles, liveChats.length, fileId);
        }

        // 单文件级断点秒存：每读完一个 >=3MB 大档或每凑满 3 个普通档，立即写入 IndexedDB！哪怕中途刷新/强退也绝不白读！
        if (unsavedFetchedBytes >= CHECKPOINT_FILE_BYTES || unsavedFetchedCount >= 3) {
          await flushMidCharCheckpoint(true);
        }
        await yieldPolitelyIfGenerating(maybeYield);
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(FILE_CONCURRENCY, pendingFetchItems.length) }, () => fileFetchWorker())
    );
    await checkpointChain;
  }

  // 清理该角色下已被物理删除文件的旧本地元组缓存并落盘
  const liveIdSet = new Set(liveChats.map(c => stripExt(c.file_name)));
  let prunedAny = false;
  for (const k of Object.keys(nextLocalRecords)) {
    if (!liveIdSet.has(k)) {
      delete nextLocalRecords[k];
      prunedAny = true;
    }
  }
  if (localDirty || prunedAny) {
    await setLocalFileRecords(avatar, nextLocalRecords);
  }

  summary = await buildCharacterSummary(liveChats, nextFilesMeta, tuplesByFileId, filesSig, crossSig, maybeYield);

  charCache.ver = CACHE_SCHEMA_VER;
  charCache.files = nextFilesMeta;
  charCache.summary = summary;
  charCache.empty = false;
  if (curStamp) {
    charCache.checkedStamp = curStamp;
  }
  charCache.syncChat = curChatHint;
  charCache.updatedAt = Date.now();
  if (summary.et && (!charCache.et || summary.et < charCache.et)) {
    charCache.et = summary.et;
  }
  if (summary.raw.bytes > 0 && summary.raw.w > 0) {
    charCache.wordRatio = summary.raw.w / (summary.raw.bytes / 1024);
  }
  charCache.lbSnap = buildLbSnapFromLiveChats(liveChats, charCache);
  markStorageDirty(autoFlushStorage);

  const result = composeFinalCharacterResult(avatar, charName, summary, liveChats, archivedChats, charCache, autoFlushStorage);
  result.deepScanPartial = false;
  result.deepScanFailed = fallbackFilesCount;
  result.deepScanTotal = liveChats.length;
  return result;
}

function calcArchivedContribution(archivedChats, liveChats, charCache, dedupOn) {
  if (!Array.isArray(archivedChats) || archivedChats.length === 0) {
    return { msgs: 0, bytes: 0 };
  }
  if (!dedupOn) {
    let msgs = 0;
    let bytes = 0;
    for (const ac of archivedChats) {
      msgs += parseChatItemsCount(ac.chat_items);
      bytes += parseFileSizeToBytes(ac.file_size);
    }
    return { msgs, bytes };
  }

  const combined = [...(liveChats || []), ...archivedChats];
  const kept = filterDuplicateBranchChats(combined, charCache?.files);
  let msgs = 0;
  let bytes = 0;
  for (const item of kept) {
    if (!item.cas_archived) continue;
    msgs += parseChatItemsCount(item.chat_items);
    bytes += parseFileSizeToBytes(item.file_size);
  }
  return { msgs, bytes };
}

function composeFinalCharacterResult(avatar, charName, summary, liveChats, archivedChats, charCache, autoFlush) {
  const settings = getSettings();
  const dedupOn = isDedupEnabled(settings);
  const modeBucket = pickModeFromSummary(summary, settings) || { c: 0, u: 0, a: 0, w: 0, bytes: 0, days: {} };

  let archivedMsgs = 0;
  let archivedBytes = 0;
  if (settings.showDeletedChats && archivedChats.length > 0) {
    const arch = calcArchivedContribution(archivedChats, liveChats, charCache, dedupOn);
    archivedMsgs = arch.msgs;
    archivedBytes = arch.bytes;
  }

  const ratio = (Number.isFinite(charCache?.wordRatio) && charCache.wordRatio > 0) ? charCache.wordRatio : 32.5;
  const archivedWords = Math.round((archivedBytes / 1024) * ratio);

  const maxSingle = (Array.isArray(liveChats) && liveChats.length > 0)
    ? getMaxSingleLiveChatItems(liveChats)
    : (charCache?.lbSnap?.maxSingle || 0);
  const liveCount = (summary && maxSingle > 0 && modeBucket.c < maxSingle && modeBucket.c === 0)
    ? maxSingle
    : modeBucket.c;

  const totalMessages = liveCount + archivedMsgs;
  const safeModeWords = (typeof modeBucket.w === 'number' && Number.isFinite(modeBucket.w)) ? modeBucket.w : 0;
  const totalWords = safeModeWords + archivedWords;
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
      exactDedupApplied: isUsableSummary(summary),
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
    exactDedupApplied: isUsableSummary(summary),
    compactDays: modeBucket.days || {},
    fileNames: summary?.fileNames || [],
  };
}

export async function scanCurrentCharacterFast(options = {}) {
  await ensureLocalCacheMirrorHydrated();
  const charInfo = getCurrentCharacterInfo();
  if (!charInfo || !charInfo.avatar) return null;

  const ctrl = startScopedAbortController('panel');
  const signal = options.signal || ctrl.signal;

  const rawChats = await fetchCharacterChatsList(charInfo.avatar, charInfo.index, signal);
  const allChats = applyChatArchiveSnapshot(charInfo.avatar, charInfo.name, rawChats, true);
  const liveChats = allChats.filter(c => !c.cas_archived);
  const archivedChats = allChats.filter(c => c.cas_archived);

  const charCache = getCharSyncCache(charInfo.avatar, charInfo.name);
  const charObj = findCharObjByAvatar(charInfo.avatar);
  const curStamp = charObj ? getCharActivityStamp(charObj) : '';
  const curChatHint = charObj ? getCrossDeviceChatHint(charObj) : '';

  if (liveChats.length === 0) {
    charCache.ver = CACHE_SCHEMA_VER;
    charCache.empty = true;
    charCache.summary = null;
    charCache.lbSnap = { ver: CACHE_SCHEMA_VER, filesSig: 'empty', crossSig: 'empty', fileCount: 0, maxSingle: 0, raw: null, dedup: null };
    if (curStamp) charCache.checkedStamp = curStamp;
    charCache.syncChat = curChatHint;
    charCache.updatedAt = Date.now();
    markStorageDirty(true);
    if (archivedChats.length === 0) {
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
        exactDedupApplied: true,
      };
    }
    return composeFinalCharacterResult(charInfo.avatar, charInfo.name, null, [], archivedChats, charCache, true);
  }

  const filesSig = computeCharacterFilesSetSig(liveChats);
  const crossSig = computeCrossPlatformFilesSetSig(liveChats);

  if (isSummaryMatchingSigs(charCache.summary, filesSig, crossSig)) {
    charCache.ver = CACHE_SCHEMA_VER;
    charCache.empty = false;
    charCache.summary.filesSig = filesSig;
    charCache.summary.crossSig = crossSig;
    if (!isValidV3LbSnap(charCache.lbSnap) || charCache.lbSnap.crossSig !== crossSig) {
      charCache.lbSnap = buildLbSnapFromLiveChats(liveChats, charCache);
    }
    if (curStamp) charCache.checkedStamp = curStamp;
    charCache.syncChat = curChatHint;
    markStorageDirty(true);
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

  return await scanCharacterIncremental(charInfo.avatar, charInfo.name, rawChats, {
    charIndex: charInfo.index,
    signal,
    autoFlushStorage: true,
  });
}

/**
 * 生成当前角色的不含任何聊天正文（0 隐私泄露）逐档数字诊断摘要，方便一键复制核对统计口径
 */
export async function buildCurrentCharacterDiagnostics() {
  await ensureLocalCacheMirrorHydrated();
  const charInfo = getCurrentCharacterInfo();
  if (!charInfo || !charInfo.avatar) {
    throw new Error('请先在酒馆打开一位角色的聊天界面，再点击复制诊断摘要');
  }

  await scanCurrentCharacterFast();

  const settings = getSettings();
  const dedupOn = isDedupEnabled(settings);
  const rawChats = await fetchCharacterChatsList(charInfo.avatar, charInfo.index);
  const allChats = applyChatArchiveSnapshot(charInfo.avatar, charInfo.name, rawChats, false);
  const liveChats = allChats.filter(c => !c.cas_archived);
  const archivedChats = allChats.filter(c => c.cas_archived);
  const charCache = getCharSyncCache(charInfo.avatar, charInfo.name);
  const filesMetaMap = charCache?.files || {};
  const localRecords = (await getLocalFileRecords(charInfo.avatar)) || {};
  const summary = charCache?.summary || null;

  const sortedChats = liveChats.slice().sort((a, b) => {
    const idA = stripExt(a.file_name);
    const idB = stripExt(b.file_name);
    const fbA = filesMetaMap[idA]?.fallback ? 1 : 0;
    const fbB = filesMetaMap[idB]?.fallback ? 1 : 0;
    if (fbA !== fbB) return fbA - fbB;

    const lenA = (localRecords[idA]?.tuples?.length) || filesMetaMap[idA]?.c || parseChatItemsCount(a.chat_items);
    const lenB = (localRecords[idB]?.tuples?.length) || filesMetaMap[idB]?.c || parseChatItemsCount(b.chat_items);
    if (lenB !== lenA) return lenB - lenA;

    const branchA = isExplicitBranchFileName(idA) ? 1 : 0;
    const branchB = isExplicitBranchFileName(idB) ? 1 : 0;
    if (branchA !== branchB) return branchA - branchB;

    const ta = parseTimeFromFilename(a.file_name)?.dateObject?.getTime() ?? filesMetaMap[idA]?.et ?? Number.MAX_SAFE_INTEGER;
    const tb = parseTimeFromFilename(b.file_name)?.dateObject?.getTime() ?? filesMetaMap[idB]?.et ?? Number.MAX_SAFE_INTEGER;
    return ta - tb || String(a.file_name).localeCompare(String(b.file_name));
  });

  const seenKeys = new Set();
  const lines = [];
  lines.push(`【陪伴助手 v${PLUGIN_VERSION} · 当前角色统计诊断（不含任何聊天正文）】`);
  lines.push(`角色：${charInfo.name} | 缓存Schema：v${summary?.ver ?? charCache?.ver ?? '?'} (当前v${CACHE_SCHEMA_VER}) | 去重开关：${dedupOn ? '开启' : '关闭'} | 统计已删存档：${settings.showDeletedChats ? '开启' : '关闭'}`);
  lines.push(`在世存档数：${liveChats.length} 个 | 已删冻结存档数：${archivedChats.length} 个`);

  if (summary?.raw && summary?.dedup) {
    lines.push(`▶ 不去重总计 (raw)：${summary.raw.c} 条 (你 ${summary.raw.u} / 角色 ${summary.raw.a}) | 字数 ${summary.raw.w} | 体积 ${formatBytes(summary.raw.bytes)} | 无时间戳 ${summary.raw.inv || 0} 条`);
    lines.push(`▶ 去重后总计 (dedup)：${summary.dedup.c} 条 (你 ${summary.dedup.u} / 角色 ${summary.dedup.a}) | 字数 ${summary.dedup.w} | 体积 ${formatBytes(summary.dedup.bytes)} | 无时间戳 ${summary.dedup.inv || 0} 条`);
  } else {
    lines.push('▶ 当前尚未生成有效 summary 缓存');
  }

  lines.push('--- 逐档明细（按主档优先去重顺序，零正文）---');
  for (let idx = 0; idx < sortedChats.length; idx++) {
    const c = sortedChats[idx];
    const fId = stripExt(c.file_name);
    const meta = filesMetaMap[fId];
    const loc = localRecords[fId];
    const stItems = parseChatItemsCount(c.chat_items);
    const modeTag = meta?.fallback ? '保底估算' : (meta ? '全文解析' : '未缓存');

    let uniqueTag = '跨端同步继承';
    if (Array.isArray(loc?.tuples) && !meta?.fallback) {
      let added = 0;
      for (const tup of loc.tuples) {
        if (!seenKeys.has(tup[0]) && !seenKeys.has(tup[1])) {
          seenKeys.add(tup[0]);
          seenKeys.add(tup[1]);
          added++;
        }
      }
      uniqueTag = `+${added}`;
    } else if (meta?.fallback) {
      uniqueTag = '保底代表合并';
    }

    const parsedFloors = meta?.c ?? loc?.tuples?.length ?? '--';
    const hiddenFloors = meta?.hid ?? 0;
    const uCnt = meta?.u ?? '--';
    const aCnt = meta?.a ?? '--';
    const parentHint = meta?.mainChat ? ` | 父档:${meta.mainChat}` : (isExplicitBranchFileName(fId) ? ' | 分支命名' : '');

    lines.push(
      `#${idx + 1} [${modeTag}] ${fId} | ST楼数:${stItems} | 实扫:${parsedFloors} (隐藏:${hiddenFloors}, 你${uCnt}/角${aCnt}) | 去重本档新增:${uniqueTag} | ${c.file_size || '0 B'}${parentHint}`
    );
  }

  if (archivedChats.length > 0) {
    const archRaw = calcArchivedContribution(archivedChats, liveChats, charCache, false);
    const archDedup = calcArchivedContribution(archivedChats, liveChats, charCache, true);
    lines.push(`--- 已删冻结存档贡献：不去重 +${archRaw.msgs} 条 / 去重后 +${archDedup.msgs} 条 ---`);
  }

  return lines.join('\n');
}

// ============================================================================
// 全局陪伴排行榜：跨端 0ms 秒开 + 并发建库 + 真实不倒退进度 + 关窗后台静默收尾
// ============================================================================

function buildSingleCharLeaderboardEntry(char, charCache, settings) {
  if (!char?.avatar || !charCache) return null;

  const useDedup = isDedupEnabled(settings);
  const archivedChats = settings.showDeletedChats ? getArchivedChatsForAvatar(char.avatar) : [];

  if (isUsableSummary(charCache.summary)) {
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
        words: Number.isFinite(res.wordCount) ? Math.max(0, Math.round(res.wordCount)) : 0,
        days: res.days,
        sizeRaw: res.totalSizeBytes,
        formattedSize: res.formattedSize,
        firstTimeRaw: res.firstTime,
        exactDedup: true,
      };
    }
    return null;
  }

  const lbSnap = isValidV3LbSnap(charCache.lbSnap) ? charCache.lbSnap : null;
  const modeSnap = lbSnap
    ? (useDedup ? (lbSnap.dedup || lbSnap.raw) : lbSnap.raw)
    : null;

  let msgs = modeSnap?.m || 0;
  let bytes = modeSnap?.b || 0;
  let active = Boolean(modeSnap?.active);

  if (archivedChats.length > 0) {
    const arch = calcArchivedContribution(archivedChats, [], charCache, useDedup);
    msgs += arch.msgs;
    bytes += arch.bytes;
    if (arch.msgs > 1) active = true;
  }

  if (!active && msgs <= 1) return null;

  let earliest = modeSnap?.et
    ? new Date(modeSnap.et)
    : (charCache.et ? new Date(charCache.et) : null);
  earliest = mergeArchiveFirstMet(char.avatar, earliest, false);

  const ratio = (Number.isFinite(charCache?.wordRatio) && charCache.wordRatio > 0) ? charCache.wordRatio : 32.5;
  const estWords = Math.max(0, Math.round((bytes / 1024) * ratio));

  return {
    name: char.name || charCache.name || '未知角色',
    avatarKey: char.avatar,
    avatar: getCharacterAvatarUrlByFile(char.avatar),
    messages: msgs,
    words: estWords,
    days: earliest ? calcCompanionshipDays(earliest) : 0,
    sizeRaw: bytes,
    formattedSize: formatBytes(bytes),
    firstTimeRaw: earliest,
    exactDedup: Boolean(lbSnap && lbSnap.fileCount <= 1),
  };
}

function appendDeletedCharactersToLeaderboard(statsList, liveAvatarSet, settings) {
  if (!settings.showDeletedChats) return;
  const useDedup = isDedupEnabled(settings);

  for (const [avatar, rec] of Object.entries(getArchive().chars || {})) {
    if (liveAvatarSet.has(avatar) || !rec?.chats) continue;
    const fakeChats = [];
    for (const [id, e] of Object.entries(rec.chats)) {
      const n = parseChatItemsCount(e.n);
      if (n <= 1) continue;
      fakeChats.push({
        file_name: `${id}.jsonl`,
        chat_items: n,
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
      totalMessages += parseChatItemsCount(c.chat_items);
      totalBytes += parseFileSizeToBytes(c.file_size);
      const t = parseTimeFromFilename(c.file_name);
      if (t?.dateObject && (!earliest || t.dateObject < earliest)) earliest = t.dateObject;
    }
    if (rec.fm && (!earliest || rec.fm < earliest.getTime())) {
      earliest = new Date(rec.fm);
    }
    if (totalMessages <= 1) continue;
    const cCache = getSyncCache().chars?.[avatar];
    const ratio = (Number.isFinite(cCache?.wordRatio) && cCache.wordRatio > 0) ? cCache.wordRatio : 32.5;
    const estWords = Math.max(0, Math.round((totalBytes / 1024) * ratio));
    statsList.push({
      name: rec.name || avatar.replace(/\.png$/i, ''),
      avatarKey: avatar,
      avatar: null,
      deleted: true,
      messages: totalMessages,
      words: estWords,
      days: earliest ? calcCompanionshipDays(earliest) : 0,
      sizeRaw: totalBytes,
      formattedSize: formatBytes(totalBytes),
      firstTimeRaw: earliest,
      exactDedup: false,
    });
  }
}

function isCharReadyForLeaderboard(char, cEntry) {
  if (!cEntry) return false;
  return (
    isValidEmptyEntry(cEntry) ||
    isValidV3Summary(cEntry.summary) ||
    Boolean(isValidV3LbSnap(cEntry.lbSnap) && (cEntry.lbSnap.fileCount || 0) <= 1 && !cEntry.lbSnap.raw?.active)
  );
}

/**
 * 判断某角色是否需要发起网络检查（兼容跨端同步：若已有 v4 summary/empty 且当前主聊天名 syncChat 未变，直接免请求复用！）
 */
function canSkipCharNetworkCheck(char, cEntry, curAvatar, requireFullSummary = false) {
  if (!char || !cEntry || char.avatar === curAvatar) return false;
  const hasTargetCache = requireFullSummary
    ? (isValidV3Summary(cEntry.summary) || isValidEmptyEntry(cEntry))
    : isCharReadyForLeaderboard(char, cEntry);
  if (!hasTargetCache) return false;

  const curStamp = getCharActivityStamp(char);
  if (cEntry.checkedStamp && cEntry.checkedStamp === curStamp) return true;

  // 电脑 <-> 手机 TT-Sync 跨端免扫保护：虽然手机本地 mtime (checkedStamp) 不同，但只要已同步来 v4 统计结果且当前绑定存档名一致，直接继承不重扫！
  const curHint = getCrossDeviceChatHint(char);
  if (cEntry.syncChat !== undefined && cEntry.syncChat === curHint) {
    return true;
  }
  if (!curHint && isValidEmptyEntry(cEntry)) {
    return true;
  }
  return false;
}

export function getLeaderboardCacheStatus() {
  const chars = getAllCharacters().filter(c => c && c.avatar);
  const cacheChars = getSyncCache().chars || {};
  const curAvatar = getCurrentCharacterInfo()?.avatar || '';
  let cachedChars = 0;
  let staleOrPending = 0;

  for (const char of chars) {
    const cEntry = cacheChars[char.avatar];
    if (isCharReadyForLeaderboard(char, cEntry)) {
      cachedChars++;
      if (!canSkipCharNetworkCheck(char, cEntry, curAvatar, false)) {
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
    isFullyCached: chars.length > 0 && cachedChars >= chars.length && staleOrPending === 0,
    hasAnyCache: cachedChars > 0,
  };
}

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

export async function scanGlobalLeaderboard(optionsOrOnProgress = null) {
  await ensureLocalCacheMirrorHydrated();
  const opts = typeof optionsOrOnProgress === 'function'
    ? { forceRefresh: false, onProgress: optionsOrOnProgress }
    : (optionsOrOnProgress || {});
  const { forceRefresh = false, onProgress = null, onBatchUpdated = null } = opts;

  const listenerSlot = backgroundListeners.leaderboard;
  listenerSlot.onProgress = onProgress;
  listenerSlot.onBatchUpdated = onBatchUpdated;

  // 若后台已在静默扫描且本次非手动强制全刷，直接复用正在运行的任务并接管实时进度！
  if (!forceRefresh && isScanActive('leaderboard') && listenerSlot.promise) {
    if (listenerSlot.onProgress && listenerSlot.lastTotal > 0) {
      listenerSlot.onProgress(listenerSlot.lastDone, listenerSlot.lastTotal, 0, listenerSlot.lastDetail);
    }
    return listenerSlot.promise;
  }

  const ctrl = startScopedAbortController('leaderboard');
  const signal = ctrl.signal;

  const runPromise = (async () => {
    const chars = getAllCharacters().filter(c => c && c.avatar);
    const curAvatar = getCurrentCharacterInfo()?.avatar || '';
    const maybeYield = createTimeSlicer(14);

    if (!chars.length) return [];

    const totalChars = chars.length;
    let readyCharsCount = 0;
    const cacheChars = getSyncCache().chars || {};
    for (const c of chars) {
      if (!forceRefresh && isCharReadyForLeaderboard(c, cacheChars[c.avatar])) {
        readyCharsCount++;
      }
    }

    const emitLbProgress = (done, detail = '') => {
      const clamped = Math.min(totalChars, Math.max(listenerSlot.lastDone, done));
      listenerSlot.lastDone = clamped;
      listenerSlot.lastTotal = totalChars;
      listenerSlot.lastDetail = detail;
      if (typeof listenerSlot.onProgress === 'function') {
        listenerSlot.onProgress(clamped, totalChars, dirtyCount, detail);
      }
    };

    listenerSlot.lastDone = readyCharsCount;
    let dirtyCount = 0;
    const multiFileJobs = [];

    const CONCURRENCY = isMobileDevice() ? 4 : 6;
    let nextIdx = 0;

    async function phase1Worker() {
      while (nextIdx < chars.length) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const idx = nextIdx++;
        const char = chars[idx];
        const charCache = getCharSyncCache(char.avatar, char.name);
        const wasAlreadyCounted = !forceRefresh && isCharReadyForLeaderboard(char, charCache);
        const curStamp = getCharActivityStamp(char);
        const curHint = getCrossDeviceChatHint(char);

        if (!forceRefresh && canSkipCharNetworkCheck(char, charCache, curAvatar, false)) {
          if (charCache.checkedStamp !== curStamp && curStamp) {
            charCache.checkedStamp = curStamp;
            dirtyCount++;
            markStorageDirty(false);
          }
          continue;
        }

        try {
          const rawChats = await fetchCharacterChatsList(char.avatar, idx, signal);
          const allChats = applyChatArchiveSnapshot(char.avatar, char.name, rawChats, false);
          const liveChats = allChats.filter(c => !c.cas_archived);

          if (liveChats.length === 0) {
            charCache.ver = CACHE_SCHEMA_VER;
            charCache.empty = true;
            charCache.summary = null;
            charCache.lbSnap = { ver: CACHE_SCHEMA_VER, filesSig: 'empty', crossSig: 'empty', fileCount: 0, maxSingle: 0, raw: null, dedup: null };
            charCache.checkedStamp = curStamp;
            charCache.syncChat = curHint;
            charCache.updatedAt = Date.now();
            if (!wasAlreadyCounted) readyCharsCount++;
            dirtyCount++;
            markStorageDirty(false);
            emitLbProgress(readyCharsCount);
          } else {
            charCache.ver = CACHE_SCHEMA_VER;
            charCache.empty = false;
            charCache.lbSnap = buildLbSnapFromLiveChats(liveChats, charCache);
            if (charCache.lbSnap.raw?.et && (!charCache.et || charCache.lbSnap.raw.et < charCache.et)) {
              charCache.et = charCache.lbSnap.raw.et;
            }
            const filesSig = charCache.lbSnap.filesSig;
            const crossSig = charCache.lbSnap.crossSig;

            const needsExactSummary = liveChats.length >= 2 || Boolean(charCache.lbSnap.raw?.active);
            if (needsExactSummary && (forceRefresh || !isSummaryMatchingSigs(charCache.summary, filesSig, crossSig))) {
              const totalBytes = liveChats.reduce((s, c) => s + parseFileSizeToBytes(c?.file_size), 0);
              multiFileJobs.push({ char, idx, rawChats, curStamp, curHint, totalBytes, wasAlreadyCounted });
            } else {
              if (charCache.summary) {
                charCache.summary.filesSig = filesSig;
                charCache.summary.crossSig = crossSig;
              }
              charCache.checkedStamp = curStamp;
              charCache.syncChat = curHint;
              charCache.updatedAt = Date.now();
              if (!wasAlreadyCounted) readyCharsCount++;
              emitLbProgress(readyCharsCount);
            }
            dirtyCount++;
            markStorageDirty(false);
          }
        } catch (err) {
          if (err?.name === 'AbortError') throw err;
        }
        await yieldPolitelyIfGenerating(maybeYield);
      }
    }

    try {
      emitLbProgress(readyCharsCount);
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, chars.length) }, () => phase1Worker())
      );

      if (dirtyCount > 0) {
        flushStorageSave();
        if (typeof listenerSlot.onBatchUpdated === 'function') {
          listenerSlot.onBatchUpdated(getCachedLeaderboardInstant());
        }
      }

      if (multiFileJobs.length > 0) {
        // 中小体积多分支角色优先极速扫完（几秒内推进大段进度），几十 MB 巨无霸大档放最后并实时展示「角色名 存档 m/n」！
        multiFileJobs.sort((a, b) => a.totalBytes - b.totalBytes || a.idx - b.idx);

        const JOB_CONCURRENCY = isMobileDevice() ? 2 : 3;
        let nextJobIdx = 0;
        let finishedJobs = 0;

        async function phase2JobWorker() {
          while (nextJobIdx < multiFileJobs.length) {
            if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
            const job = multiFileJobs[nextJobIdx++];
            const fileTotal = job.rawChats.length;

            emitLbProgress(readyCharsCount, `${job.char.name} 0/${fileTotal}`);

            try {
              await scanCharacterIncremental(job.char.avatar, job.char.name, job.rawChats, {
                charIndex: job.idx,
                signal,
                forceRescan: forceRefresh,
                autoFlushStorage: false,
                onFileProgress: (curF, totF) => {
                  emitLbProgress(readyCharsCount, `${job.char.name} ${curF}/${totF}`);
                },
              });
              const charCache = getCharSyncCache(job.char.avatar, job.char.name);
              if (job.curStamp) charCache.checkedStamp = job.curStamp;
              charCache.syncChat = job.curHint;
              if (!job.wasAlreadyCounted) readyCharsCount++;
              dirtyCount++;
              markStorageDirty(false);
            } catch (err) {
              if (err?.name === 'AbortError') throw err;
            }

            finishedJobs++;
            emitLbProgress(readyCharsCount, finishedJobs < multiFileJobs.length ? `${job.char.name} 完成` : '');

            if (finishedJobs === 1 || (finishedJobs & 1) === 0 || finishedJobs === multiFileJobs.length) {
              flushStorageSave();
              if (typeof listenerSlot.onBatchUpdated === 'function') {
                listenerSlot.onBatchUpdated(getCachedLeaderboardInstant());
              }
            }
            await yieldPolitelyIfGenerating(maybeYield);
          }
        }

        await Promise.all(
          Array.from({ length: Math.min(JOB_CONCURRENCY, multiFileJobs.length) }, () => phase2JobWorker())
        );
      }

      if (dirtyCount > 0) {
        flushStorageSave();
      }
      listenerSlot.lastDone = totalChars;
      listenerSlot.lastDetail = '';
      return getCachedLeaderboardInstant();
    } catch (err) {
      if (dirtyCount > 0) {
        flushStorageSave();
      }
      throw err;
    } finally {
      if (activeControllers.leaderboard === ctrl) {
        activeControllers.leaderboard = null;
      }
      if (listenerSlot.promise === runPromise) {
        listenerSlot.promise = null;
      }
    }
  })();

  listenerSlot.promise = runPromise;
  return runPromise;
}

// ============================================================================
// 陪伴日历：跨端 0ms 秒开 + 并发建库 + 关窗后台静默续扫
// ============================================================================

export function buildCalendarDaysFromCache(filterAvatar = '') {
  const settings = getSettings();
  const cacheChars = getSyncCache().chars || {};
  const allLiveChars = getAllCharacters().filter(c => c && c.avatar);
  const curAvatar = getCurrentCharacterInfo()?.avatar || '';

  const existingCharMap = new Map();
  for (const c of allLiveChars) {
    existingCharMap.set(c.avatar, c.name || c.avatar.replace(/\.png$/i, ''));
  }

  let indexedChars = 0;
  let staleChars = 0;
  for (const c of allLiveChars) {
    const cEntry = cacheChars[c.avatar];
    if (cEntry && (isValidV3Summary(cEntry.summary) || isValidEmptyEntry(cEntry))) {
      indexedChars++;
      if (c.avatar !== curAvatar && !canSkipCharNetworkCheck(c, cEntry, curAvatar, true)) {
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
    if (!isUsableSummary(summary)) continue;

    const modeBucket = pickModeFromSummary(summary, settings);
    if (!modeBucket || !modeBucket.days) continue;

    const charName = existingCharMap.get(avatar) || cEntry.name || avatar.replace(/\.png$/i, '');
    const fileNames = summary.fileNames || [];

    let charCalendarFloors = 0;
    let charActiveDays = 0;

    for (const [dayKey, arr] of Object.entries(modeBucket.days)) {
      if (!Array.isArray(arr)) continue;
      const u = arr[0] || 0;
      const a = arr[1] || 0;
      const sum = u + a;
      if (sum <= 0) continue;

      charCalendarFloors += sum;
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

    const displayTotalFloors = Math.max(modeBucket.c || 0, charCalendarFloors);
    if (displayTotalFloors > 1 || charActiveDays > 0) {
      activeChars++;
      charOptionMap.set(avatar, {
        avatar,
        name: charName,
        floors: displayTotalFloors,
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

export async function scanAllForCalendar(options = {}) {
  await ensureLocalCacheMirrorHydrated();
  const {
    filterAvatar = '',
    forceRescan = false,
    onlyDirtyOrCur = false,
    onProgress = null,
    onBatchUpdated = null,
  } = options;

  const listenerSlot = backgroundListeners.calendar;
  listenerSlot.onProgress = onProgress;
  listenerSlot.onBatchUpdated = onBatchUpdated;

  if (!forceRescan && isScanActive('calendar') && listenerSlot.promise) {
    if (listenerSlot.onProgress && listenerSlot.lastText) {
      listenerSlot.onProgress(listenerSlot.lastPct, listenerSlot.lastText, true);
    }
    return listenerSlot.promise;
  }

  const ctrl = startScopedAbortController('calendar');
  const signal = ctrl.signal;

  const runPromise = (async () => {
    const maybeYield = createTimeSlicer(14);
    const curAvatar = getCurrentCharacterInfo()?.avatar || '';
    const cacheChars = getSyncCache().chars || {};

    const emitCalProgress = (pct, text, hasHeavy = false) => {
      listenerSlot.lastPct = pct;
      listenerSlot.lastText = text;
      if (typeof listenerSlot.onProgress === 'function') {
        listenerSlot.onProgress(pct, text, hasHeavy);
      }
    };

    const fullList = getAllCharacters();
    const targetEntries = [];
    for (let i = 0; i < fullList.length; i++) {
      const c = fullList[i];
      if (!c || !c.avatar) continue;
      if (filterAvatar && c.avatar !== filterAvatar) continue;

      if (onlyDirtyOrCur && !forceRescan) {
        const cEntry = cacheChars[c.avatar];
        if (canSkipCharNetworkCheck(c, cEntry, curAvatar, true)) {
          continue;
        }
      }

      targetEntries.push({ char: c, charIdx: i });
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
      async function phase1Worker() {
        while (nextIdx < targetEntries.length) {
          if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
          const { char, charIdx } = targetEntries[nextIdx++];
          const charCache = getCharSyncCache(char.avatar, char.name);
          const curStamp = getCharActivityStamp(char);
          const curHint = getCrossDeviceChatHint(char);

          if (!forceRescan && canSkipCharNetworkCheck(char, charCache, curAvatar, true)) {
            if (curStamp && charCache.checkedStamp !== curStamp) {
              charCache.checkedStamp = curStamp;
              markStorageDirty(false);
              phase1Dirty = true;
            }
          } else {
            try {
              const list = await fetchCharacterChatsList(char.avatar, charIdx, signal);
              applyChatArchiveSnapshot(char.avatar, char.name, list, false);

              if (list.length === 0) {
                charCache.ver = CACHE_SCHEMA_VER;
                charCache.empty = true;
                charCache.summary = null;
                charCache.lbSnap = { ver: CACHE_SCHEMA_VER, filesSig: 'empty', crossSig: 'empty', fileCount: 0, maxSingle: 0, raw: null, dedup: null };
                charCache.checkedStamp = curStamp;
                charCache.syncChat = curHint;
                charCache.updatedAt = Date.now();
                markStorageDirty(false);
                phase1Dirty = true;
              } else {
                charCache.ver = CACHE_SCHEMA_VER;
                charCache.empty = false;
                charCache.lbSnap = buildLbSnapFromLiveChats(list, charCache);
                const filesSig = charCache.lbSnap.filesSig;
                const crossSig = charCache.lbSnap.crossSig;

                if (!forceRescan && isSummaryMatchingSigs(charCache.summary, filesSig, crossSig)) {
                  charCache.summary.filesSig = filesSig;
                  charCache.summary.crossSig = crossSig;
                  charCache.checkedStamp = curStamp;
                  charCache.syncChat = curHint;
                  markStorageDirty(false);
                  phase1Dirty = true;
                  skippedFiles += list.length;
                } else {
                  const totalBytes = list.reduce((s, c) => s + parseFileSizeToBytes(c?.file_size), 0);
                  jobs.push({ char, charIdx, list, curStamp, curHint, totalBytes });
                }
              }
            } catch (err) {
              if (err?.name === 'AbortError') throw err;
              errors++;
            }
          }

          phase1Done++;
          if (phase1Done === targetEntries.length || (phase1Done & 3) === 0) {
            const pct = Math.round((phase1Done / targetEntries.length) * 15);
            emitCalProgress(pct, `正在筛查角色存档 · ${phase1Done} / ${targetEntries.length} 位角色`, false);
          }
          await yieldPolitelyIfGenerating(maybeYield);
        }
      }

      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, targetEntries.length) }, () => phase1Worker())
      );

      if (phase1Dirty) {
        flushStorageSave();
        if (typeof listenerSlot.onBatchUpdated === 'function') {
          listenerSlot.onBatchUpdated();
        }
      }

      if (jobs.length === 0) {
        flushStorageSave();
        emitCalProgress(100, '全库角色已是最新记录', false);
        return { skippedFiles, readFiles: 0, errors, aborted: false };
      }

      // 中小体积角色优先并发极速归档，几十 MB 大档自动走单通道内存保护锁
      jobs.sort((a, b) => a.totalBytes - b.totalBytes || a.charIdx - b.charIdx);

      const totalJobFiles = jobs.reduce((sum, j) => sum + j.list.length, 0);
      const isHeavyBatch = jobs.length > 2 || totalJobFiles > 6;
      const JOB_CONCURRENCY = isMobileDevice() ? 2 : 3;
      let nextJobIdx = 0;
      let finishedChars = 0;
      let completedJobFiles = 0;

      async function calJobWorker() {
        while (nextJobIdx < jobs.length) {
          if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
          const job = jobs[nextJobIdx++];
          let prevReportedInChar = 0;

          try {
            await scanCharacterIncremental(job.char.avatar, job.char.name, job.list, {
              charIndex: job.charIdx,
              signal,
              forceRescan,
              autoFlushStorage: false,
              onFileProgress: (curInChar, totInChar) => {
                const delta = Math.max(0, curInChar - prevReportedInChar);
                prevReportedInChar = curInChar;
                completedJobFiles += delta;
                const pct = Math.min(99, Math.round(15 + (completedJobFiles / Math.max(1, totalJobFiles)) * 85));
                emitCalProgress(
                  pct,
                  `正在整理 ${job.char.name} (${curInChar}/${totInChar}) · 待建库角色 ${Math.min(jobs.length, finishedChars + 1)}/${jobs.length}`,
                  isHeavyBatch
                );
              },
            });
            const remaining = Math.max(0, job.list.length - prevReportedInChar);
            completedJobFiles += remaining;

            const charCache = getCharSyncCache(job.char.avatar, job.char.name);
            if (job.curStamp) charCache.checkedStamp = job.curStamp;
            charCache.syncChat = job.curHint;
            markStorageDirty(false);
          } catch (err) {
            if (err?.name === 'AbortError') throw err;
            errors++;
          }

          finishedChars++;
          if (finishedChars === 1 || (finishedChars & 1) === 0 || finishedChars === jobs.length) {
            flushStorageSave();
            if (typeof listenerSlot.onBatchUpdated === 'function') {
              listenerSlot.onBatchUpdated();
            }
            await yieldToMain();
          } else {
            await yieldPolitelyIfGenerating(maybeYield);
          }
        }
      }

      await Promise.all(
        Array.from({ length: Math.min(JOB_CONCURRENCY, jobs.length) }, () => calJobWorker())
      );

      flushStorageSave();
      if (typeof listenerSlot.onBatchUpdated === 'function') {
        listenerSlot.onBatchUpdated();
      }
      emitCalProgress(100, '全部角色足迹整理完成', false);
      return { skippedFiles, readFiles: completedJobFiles, errors, aborted: false };
    } catch (err) {
      flushStorageSave();
      if (typeof listenerSlot.onBatchUpdated === 'function') {
        listenerSlot.onBatchUpdated();
      }
      if (err?.name === 'AbortError') {
        return { skippedFiles, readFiles: 0, errors, aborted: true };
      }
      throw err;
    } finally {
      if (activeControllers.calendar === ctrl) {
        activeControllers.calendar = null;
      }
      if (listenerSlot.promise === runPromise) {
        listenerSlot.promise = null;
      }
    }
  })();

  listenerSlot.promise = runPromise;
  return runPromise;
}

// ============================================================================
// 单人「相伴足迹」快照、按需秒级单角色建库、「时光拾音」台词轻采样与「今日相逢」候选池
// ============================================================================

/**
 * 从同步缓存读取单角色完整相伴档案（0 网络请求，0ms 直出）
 */
export function getCharacterProfileFromCache(avatar) {
  if (!avatar) return null;
  const settings = getSettings();
  const charObj = findCharObjByAvatar(avatar);
  const cacheChars = getSyncCache().chars || {};
  const charCache = cacheChars[avatar] || null;
  const archRec = getArchive().chars?.[avatar] || null;
  const charName = charObj?.name || charCache?.name || archRec?.name || avatar.replace(/\.png$/i, '');
  const isDeletedChar = !charObj;
  const archivedChats = settings.showDeletedChats ? getArchivedChatsForAvatar(avatar) : [];
  const summary = isUsableSummary(charCache?.summary) ? charCache.summary : null;

  if (summary) {
    const base = composeFinalCharacterResult(avatar, charName, summary, [], archivedChats, charCache, false);
    const modeBucket = pickModeFromSummary(summary, settings) || { c: 0, u: 0, a: 0, w: 0, bytes: 0, days: {} };
    const fileNames = Array.isArray(summary.fileNames) ? summary.fileNames : [];
    const activeDaysList = [];

    for (const [dayKey, arr] of Object.entries(modeBucket.days || {})) {
      if (!Array.isArray(arr)) continue;
      const u = arr[0] || 0;
      const a = arr[1] || 0;
      const total = u + a;
      if (total <= 0) continue;
      const files = (arr[4] || []).map(idx => fileNames[idx]).filter(Boolean);
      activeDaysList.push({
        dayKey,
        user: u,
        char: a,
        total,
        first: arr[2] >= 0 && arr[2] <= 2400 ? arr[2] : -1,
        last: arr[3] >= 0 && arr[3] <= 2400 ? arr[3] : -1,
        files,
      });
    }
    activeDaysList.sort((x, y) => x.dayKey.localeCompare(y.dayKey));

    return {
      ...base,
      avatarUrl: isDeletedChar ? '' : getCharacterAvatarUrlByFile(avatar),
      charMessageCount: Math.max(0, (base.messageCount || 0) - (base.userMessageCount || 0)),
      activeDaysList,
      activeDaysCount: activeDaysList.length,
      hasValidSummary: true,
      needsSingleScan: false,
      isDeletedChar,
    };
  }

  // 若仅有排行榜轻量快照 lbSnap 或已删角色账本（尚未建立按日 summary）
  const lbEntry = charObj
    ? buildSingleCharLeaderboardEntry(charObj, charCache, settings)
    : null;

  let fallbackMsgs = lbEntry?.messages || 0;
  let fallbackDays = lbEntry?.days || 0;
  let fallbackBytes = lbEntry?.sizeRaw || 0;
  let fallbackFirst = lbEntry?.firstTimeRaw || (charCache?.et ? new Date(charCache.et) : null);

  if (isDeletedChar && archivedChats.length > 0) {
    const arch = calcArchivedContribution(archivedChats, [], charCache, isDedupEnabled(settings));
    fallbackMsgs = arch.msgs;
    fallbackBytes = arch.bytes;
    if (archRec?.fm) fallbackFirst = new Date(archRec.fm);
    fallbackDays = fallbackFirst ? calcCompanionshipDays(fallbackFirst) : 0;
  }

  return {
    avatar,
    name: charName,
    avatarUrl: isDeletedChar ? '' : getCharacterAvatarUrlByFile(avatar),
    messageCount: fallbackMsgs,
    userMessageCount: Math.floor(fallbackMsgs / 2),
    charMessageCount: Math.ceil(fallbackMsgs / 2),
    wordCount: 0,
    firstTime: fallbackFirst,
    days: fallbackDays,
    totalSizeBytes: fallbackBytes,
    formattedSize: formatBytes(fallbackBytes),
    chatFilesCount: charCache?.lbSnap?.fileCount || archivedChats.length || 0,
    advanced: null,
    activeDaysList: [],
    activeDaysCount: 0,
    hasValidSummary: false,
    needsSingleScan: !isDeletedChar && !isValidEmptyEntry(charCache),
    isDeletedChar,
  };
}

/**
 * 按需为单个角色即时补建完整按日足迹（单存档角色通常 <0.15s 完成，不扫全库）
 */
export async function ensureSingleCharacterIndexed(avatar, onFileProgress = null) {
  if (!avatar) return null;
  await ensureLocalCacheMirrorHydrated();
  const all = getAllCharacters();
  const charIndex = all.findIndex(c => c && c.avatar === avatar);
  if (charIndex < 0) {
    return getCharacterProfileFromCache(avatar);
  }
  const charObj = all[charIndex];
  await scanCharacterIncremental(avatar, charObj.name || avatar.replace(/\.png$/i, ''), null, {
    charIndex,
    onFileProgress,
    autoFlushStorage: true,
  });
  return getCharacterProfileFromCache(avatar);
}

// 纯内存临时台词池（最多保留最近查看的 4 位角色，零持久化体积，绝不写入 TT-Sync 或 IndexedDB）
const volatileQuotePoolCache = new Map();

/**
 * 按需轻取单个角色的往日真实对白片段（供「时光拾音 · 换一句回忆」使用，0 AI 调用、0 存储负担）
 */
export async function sampleCharacterMemorableQuotes(avatar, preferredFileIds = []) {
  if (!avatar) return [];
  if (volatileQuotePoolCache.has(avatar)) {
    const cached = volatileQuotePoolCache.get(avatar);
    if (Array.isArray(cached) && cached.length > 0) return cached;
  }

  const all = getAllCharacters();
  const charIndex = all.findIndex(c => c && c.avatar === avatar);
  if (charIndex < 0) return [];
  const charObj = all[charIndex];
  const charName = charObj.name || avatar.replace(/\.png$/i, '');

  let rawChats = [];
  try {
    rawChats = await fetchCharacterChatsList(avatar, charIndex);
  } catch {
    return [];
  }
  if (!Array.isArray(rawChats) || rawChats.length === 0) return [];

  const MAX_QUOTE_SAMPLE_BYTES = 18 * 1024 * 1024;
  const withMeta = rawChats
    .map(c => ({
      chat: c,
      fileId: stripExt(c.file_name),
      bytes: parseFileSizeToBytes(c.file_size),
      items: parseChatItemsCount(c.chat_items),
    }))
    .filter(x => x.fileId && (x.items > 1 || x.bytes > 1024));

  if (withMeta.length === 0) return [];

  const prefSet = new Set((preferredFileIds || []).map(f => stripExt(f)).filter(Boolean));
  const picked = [];
  for (const item of withMeta) {
    if (prefSet.has(item.fileId) && item.bytes <= MAX_QUOTE_SAMPLE_BYTES) {
      picked.push(item);
      if (picked.length >= 2) break;
    }
  }
  if (picked.length === 0) {
    const reasonable = withMeta
      .filter(x => x.bytes <= MAX_QUOTE_SAMPLE_BYTES)
      .sort((a, b) => b.items - a.items || b.bytes - a.bytes);
    if (reasonable.length > 0) {
      picked.push(reasonable[0]);
      if (reasonable.length > 1) picked.push(reasonable[reasonable.length - 1]);
    } else {
      const smallest = withMeta.slice().sort((a, b) => a.bytes - b.bytes)[0];
      if (smallest) picked.push(smallest);
    }
  }

  const candidates = [];
  const seenQuoteSet = new Set();
  const maybeYield = createTimeSlicer(12);

  for (const target of picked) {
    let lines = [];
    try {
      lines = await fetchChatMessages(avatar, charName, target.fileId, null, 20000);
    } catch {
      continue;
    }
    if (!Array.isArray(lines) || lines.length === 0) continue;

    // 若楼层极多，均匀抽样最多 360 层（兼顾开头初遇、中段与近期深夜）
    const totalLen = lines.length;
    const step = totalLen > 380 ? Math.max(1, Math.floor(totalLen / 340)) : 1;

    for (let i = 0; i < totalLen; i += step) {
      if ((i & 127) === 127) await maybeYield();
      const m = lines[i];
      if (!m || typeof m !== 'object' || m.chat_metadata !== undefined) continue;
      // 跳过第 0 层固定角色卡开场白（保留真正发生互动后的台词；若整档只有寥寥几层则放宽）
      if (i <= 1 && !m.is_user && totalLen > 6) continue;

      const rawText = typeof m.mes === 'string' ? m.mes : '';
      if (!rawText || rawText.length < 10) continue;

      const cleaned = stripStoryTextForQuote(rawText);
      if (!cleaned || cleaned.length < 10) continue;

      const isUser = Boolean(m.is_user);
      const dt = parseTavernDate(m.send_date || m.create_date || '');
      const validDt = dt && dt.getTime() >= MIN_VALID_TIMESTAMP ? dt : null;
      const dayKey = validDt ? toDayKey(validDt) : '';
      const hhmm = validDt ? toHHMM(validDt) : -1;
      const dateStr = validDt ? formatDateTimeCN(validDt) : '';
      const isLateNight = hhmm >= 0 && (hhmm < 530 || hhmm >= 2330);

      // 优先提取中文双引号 “...” 或 「...」 内的真实对白
      const extractedSnippets = [];
      const quoteRegex = /[“「]([^”」\n]{11,74})[”」]/g;
      let qMatch;
      while ((qMatch = quoteRegex.exec(cleaned)) !== null) {
        const q = qMatch[1].replace(/\s+/g, ' ').trim();
        if (q.length >= 11 && q.length <= 74) {
          extractedSnippets.push({ text: q, isQuoted: true });
          if (extractedSnippets.length >= 2) break;
        }
      }

      // 若是用户主动发送的真心话且未加引号，也允许提取单句完整自然话语
      if (extractedSnippets.length === 0 && isUser) {
        const singleLine = cleaned
          .split(/\n+/)
          .map(s => s.replace(/^\*+|\*+$/g, '').trim())
          .find(s => s.length >= 12 && s.length <= 68 && !/^[\[(（【<]/.test(s) && !/[={};<>]{2,}/.test(s));
        if (singleLine) {
          extractedSnippets.push({ text: singleLine, isQuoted: false });
        }
      }

      for (const snip of extractedSnippets) {
        if (/[{}<>[\]|]{2,}|https?:\/\/|StatusPlace|tableEdit|OOC/i.test(snip.text)) continue;
        const normKey = snip.text.slice(0, 28);
        if (seenQuoteSet.has(normKey)) continue;
        seenQuoteSet.add(normKey);

        let score = snip.isQuoted ? 20 : 12;
        if (isLateNight) score += 14;
        if (isUser) score += 6;
        if (/[？?！!……~]/.test(snip.text)) score += 7;
        if (snip.text.length >= 16 && snip.text.length <= 52) score += 8;

        candidates.push({
          text: snip.text,
          isUser,
          speaker: isUser ? '你' : charName,
          dayKey,
          hhmm,
          isLateNight,
          dateStr,
          fileId: target.fileId,
          score,
        });
      }
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const topPool = candidates.slice(0, 36);

  if (topPool.length > 0) {
    if (volatileQuotePoolCache.size >= 4) {
      const oldestKey = volatileQuotePoolCache.keys().next().value;
      volatileQuotePoolCache.delete(oldestKey);
    }
    volatileQuotePoolCache.set(avatar, topPool);
  }
  return topPool;
}

/**
 * 构建「今日相逢」全部在世角色候选池（0 网络请求，直接结合酒馆角色元数据与已有同步缓存）
 */
export function getAllCharactersSerendipityPool() {
  const settings = getSettings();
  const useDedup = isDedupEnabled(settings);
  const allChars = getAllCharacters().filter(c => c && c.avatar);
  const cacheChars = getSyncCache().chars || {};
  const nowMs = Date.now();
  const todayKey = toDayKey(new Date());

  return allChars.map(char => {
    const avatar = char.avatar;
    const name = char.name || avatar.replace(/\.png$/i, '');
    const cEntry = cacheChars[avatar] || null;
    const summary = isUsableSummary(cEntry?.summary) ? cEntry.summary : null;
    const modeBucket = summary ? pickModeFromSummary(summary, settings) : null;

    let messages = 0;
    let activeDaysCount = 0;
    let lastDayKey = '';
    let firstMeetMs = summary?.et || cEntry?.et || null;
    let latestFileId = stripExt(char.chat || '');

    if (modeBucket) {
      messages = modeBucket.c || 0;
      const dKeys = Object.keys(modeBucket.days || {}).filter(k => {
        const arr = modeBucket.days[k];
        return Array.isArray(arr) && ((arr[0] || 0) + (arr[1] || 0)) > 0;
      }).sort();
      activeDaysCount = dKeys.length;
      if (dKeys.length > 0) {
        lastDayKey = dKeys[dKeys.length - 1];
      }
      if (!latestFileId && Array.isArray(summary.fileNames) && summary.fileNames.length > 0) {
        latestFileId = summary.fileNames[0];
      }
    } else if (isValidV3LbSnap(cEntry?.lbSnap)) {
      const snap = useDedup ? (cEntry.lbSnap.dedup || cEntry.lbSnap.raw) : cEntry.lbSnap.raw;
      messages = snap?.m || 0;
      if (!firstMeetMs && snap?.et) firstMeetMs = snap.et;
    } else {
      // 尚未扫描过该角色时，用酒馆原生字段判断是否从未聊过
      const chatSize = Number(char.chat_size) || 0;
      const dateLastChat = Number(char.date_last_chat) || 0;
      if (dateLastChat > MIN_VALID_TIMESTAMP && chatSize > 800) {
        messages = Math.max(2, Math.round(chatSize / 1800));
      }
    }

    // 计算距离上次聊天过去了多少天
    let lastChatMs = Number(char.date_last_chat) || 0;
    if (lastDayKey) {
      const parsedLast = new Date(`${lastDayKey}T12:00:00`).getTime();
      if (!Number.isNaN(parsedLast) && parsedLast > lastChatMs) {
        lastChatMs = parsedLast;
      }
    }
    let daysSinceLastChat = null;
    if (lastDayKey === todayKey) {
      daysSinceLastChat = 0;
    } else if (lastChatMs > MIN_VALID_TIMESTAMP) {
      daysSinceLastChat = Math.max(0, Math.floor((nowMs - lastChatMs) / 86400000));
    }

    const companionshipDays = firstMeetMs ? calcCompanionshipDays(new Date(firstMeetMs)) : 0;
    let neverChatted = false;
    if (isValidEmptyEntry(cEntry)) {
      neverChatted = true;
    } else if (modeBucket) {
      neverChatted = (modeBucket.c || 0) <= 1 && (modeBucket.u || 0) === 0;
    } else if (isValidV3LbSnap(cEntry?.lbSnap)) {
      const snap = useDedup ? (cEntry.lbSnap.dedup || cEntry.lbSnap.raw) : cEntry.lbSnap.raw;
      neverChatted = !Boolean(snap?.active) && (snap?.m || 0) <= 1;
    } else {
      neverChatted = messages <= 1 && (!Number(char.date_last_chat) || Number(char.chat_size || 0) <= 900);
    }

    return {
      avatar,
      name,
      avatarUrl: getCharacterAvatarUrlByFile(avatar),
      messages: neverChatted ? 0 : messages,
      activeDaysCount,
      companionshipDays,
      daysSinceLastChat,
      firstMeetMs: firstMeetMs || null,
      lastDayKey,
      latestFileId,
      neverChatted,
    };
  });
}
