// 防卡死流式/增量统计扫描引擎 (Schema v4 — 全界面唯一真实互动去重口径 + 秒开防重扫持久化)
// 一次增量扫描同时驱动：主面板统计、分享卡片、查看更多（详细统计+羁绊指数）、全局陪伴排行、陪伴日历
// 核心保障：
// 1. 单档零误删 + 真实互动回合去重：同楼重 Roll（含跨分支重 Roll）与分支复制公共楼层只计 1 次，不同支线新聊剧情完整保留
// 2. 全界面口径 100% 统一：主面板、查看更多、排行榜、日历全部共用同一份 v4 summary（raw / dedup 双桶 0ms 切换）
// 3. 53MB+ 超大档单通道排队解析 + 跨分支保底去重：大档串行防爆内存；若遇极端超大保底档，自动按分支家族去重，绝不累加出 15000+ 假数据
// 4. 彻底根治反复重扫：修复空白档 {} 与系统楼层误触发 partial 死循环，配合 IndexedDB 秒级镜像，建库一次永久秒开

import {
  CACHE_SCHEMA_VER,
  MIN_VALID_TIMESTAMP,
} from './constants.js';
import {
  getAllCharacters,
  getCurrentCharacterInfo,
  getCharacterAvatarUrlByFile,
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
  toDayKey,
  toHHMM,
  calcCompanionshipDays,
} from './date-utils.js';
import {
  hash53,
  parseChatItemsCount,
  cleanAndCountMessage,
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

export function isValidV3Summary(summary) {
  return Boolean(
    summary &&
    summary.ver === CACHE_SCHEMA_VER &&
    summary.raw &&
    summary.dedup &&
    typeof summary.filesSig === 'string' &&
    !summary.filesSig.startsWith('partial:')
  );
}

function isUsableSummary(summary) {
  return Boolean(summary && summary.ver === CACHE_SCHEMA_VER && summary.raw && summary.dedup);
}

function isValidEmptyEntry(cEntry) {
  return Boolean(cEntry && cEntry.empty === true && cEntry.ver === CACHE_SCHEMA_VER);
}

function isValidV3LbSnap(lbSnap) {
  return Boolean(lbSnap && lbSnap.ver === CACHE_SCHEMA_VER);
}

/**
 * 提取酒馆角色对象上的轻量活跃戳（无聊天变动时恒定不变，用于跳过 500+ 未变动角色的网络请求）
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
 * 构造单文件变更指纹：安全楼数 + 字节大小 + 最后消息摘要
 */
export function computeFileSig(chat) {
  const items = parseChatItemsCount(chat?.chat_items);
  const bytes = Math.round(parseFileSizeToBytes(chat?.file_size));
  const lm = String(chat?.last_mes || '').slice(0, 24);
  return `${items}|${bytes}|${lm}`;
}

/**
 * 构造角色名下所有在世存档集合的整体指纹
 */
export function computeCharacterFilesSetSig(liveChats) {
  if (!Array.isArray(liveChats) || liveChats.length === 0) return 'empty';
  const parts = liveChats
    .map(c => `${stripExt(c.file_name)}:${computeFileSig(c)}`)
    .sort();
  return `${parts.length}:${hash53(parts.join('||'))}`;
}

/**
 * 计算角色在世单档的最高元数据楼层数（用于去重结果的硬性下界校验：总互动绝不可能低于单个主存档自身楼层）
 */
function getMaxSingleLiveChatItems(liveChats) {
  if (!Array.isArray(liveChats) || liveChats.length === 0) return 0;
  let maxItems = 0;
  for (const c of liveChats) {
    const n = parseChatItemsCount(c?.chat_items);
    if (n > maxItems) maxItems = n;
  }
  return maxItems;
}

/**
 * 根据在世聊天元数据列表生成轻量快照 lbSnap（供单存档角色 0 请求秒算，以及多存档角色未深度扫描前兜底）
 */
function buildLbSnapFromLiveChats(liveChats, charCache) {
  const filesSig = computeCharacterFilesSetSig(liveChats);
  if (!Array.isArray(liveChats) || liveChats.length === 0) {
    return { ver: CACHE_SCHEMA_VER, filesSig: 'empty', fileCount: 0, maxSingle: 0, raw: null, dedup: null };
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
    fileCount: liveChats.length,
    maxSingle,
    raw: summarizeList(liveChats, maxSingle),
    dedup: summarizeList(dedupChats, maxSingle),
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

/**
 * 根据全局唯一去重开关，从角色的预聚合 summary 中选取对应桶（dedup / raw）
 */
export function pickModeFromSummary(summary, settings = getSettings()) {
  if (!isUsableSummary(summary)) return null;
  return isDedupEnabled(settings) ? (summary.dedup || summary.raw) : summary.raw;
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
 * 构造极端超大存档或读取异常时的「无损元数据保底记录」
 * - 完整保留该档真实楼层数与容量，且标记 HHMM_METADATA_FALLBACK (-2)，不误计入「忽略无时间戳消息」
 * - 在 buildCharacterSummary 中，保底记录会自动参与分支家族去重，绝不会将 10 多份分支保底档重复累加！
 */
function buildMetadataFallbackFileRecord(chatObj, charCache) {
  const fileId = stripExt(chatObj.file_name);
  const sig = computeFileSig(chatObj);
  const fileBytes = parseFileSizeToBytes(chatObj.file_size);
  const metaItems = parseChatItemsCount(chatObj.chat_items);
  const estCount = metaItems > 0
    ? metaItems
    : (fileBytes > 512 ? Math.max(1, Math.round(fileBytes / 2048)) : 0);

  const ratio = charCache?.wordRatio || 32.5;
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
  const baseSeed = hash53(`FALLBACK|${fileId}|${sig}`);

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
 * 解析单个聊天文件：
 * - 支持全格式时间戳解析（含多字段兜底 send_date / gen_finished / gen_started / timestamp）
 * - 大于 10MB 的存档自动走单通道内存保护锁串行读取
 * - 生成 v4 真实互动双键 6 元组: [primaryTurnKey, secondaryCopyKey, words, isUserBit, dayKey, hhmm]
 */
async function parseSingleChatFile(avatar, charName, chatObj, charCache, maybeYield, signal) {
  const fileId = stripExt(chatObj.file_name);
  const sig = computeFileSig(chatObj);
  const expectedItems = parseChatItemsCount(chatObj.chat_items);
  const fileBytes = parseFileSizeToBytes(chatObj.file_size);

  // 0 字节或明确 0 楼的空白档直接秒返空记录，无需浪费网络或误抛异常
  if (expectedItems === 0 && fileBytes > 0 && fileBytes < 180 && !chatObj.last_mes) {
    const fnTime = parseTimeFromFilename(chatObj.file_name)?.dateObject?.getTime() || null;
    return {
      fileMeta: {
        ver: CACHE_SCHEMA_VER,
        sig,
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

  for (let i = 0; i < messages.length; i++) {
    if ((i & 63) === 63) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      await maybeYield();
    }
    const m = messages[i];
    if (!m || typeof m !== 'object') continue;
    seenValidJsonlRows++;

    // 捕获 .jsonl 第 0 行文件头中的 chat_metadata (main_chat / create_date)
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

    if (m.is_system === true) continue;

    const rawText = typeof m.mes === 'string' ? m.mes : String(m.mes ?? '');
    const isUser = Boolean(m.is_user);
    const rawHash = computeRawContentHash(isUser, rawText);

    let swipe0Hash = rawHash;
    if (!isUser && Array.isArray(m.swipes) && typeof m.swipes[0] === 'string' && m.swipes[0].length > 0) {
      swipe0Hash = m.swipes[0] === rawText ? rawHash : computeRawContentHash(false, m.swipes[0]);
    }

    const { words, cleaned } = cleanAndCountMessage(rawText);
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
      isShort: cleaned.trim().length <= 8,
      words,
      tsMs,
      minuteBucket,
      dayKey,
      hhmm,
      isSyntheticTs: isExactMidnightDateOnly,
      suppressCalendarDay: false,
    });
  }

  // 仅当后端在明确有 >=20 楼的大档上返回了 0 行有效对象（如后端流读取彻底失败）时才触发元数据保底；
  // 绝不因聊天内含大量 is_system 系统隐藏楼层而误判截断！
  if (expectedItems >= 20 && seenValidJsonlRows === 0) {
    throw new Error(`Empty payload for non-empty chat (${expectedItems} expected)`);
  }

  // 检测外部工具一次性灌入上千楼的单日批量导入日期（如单日 >1200 楼，或 >=800 楼且 92%+ 挤在 <=15 个分钟桶内）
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
      w: totalWords,
      c: rawFloors.length,
      u: userCount,
      a: charCount,
      et: earliestMs,
      lt: latestMs,
      mainChat: headerMainChat,
      headHash: computeBranchLineageHash(lineageSample),
      inv: trueMissingDates,
    },
    floorTuples,
  };
}

/**
 * 基于角色所有在世存档的 v4 floorTuples 构建唯一双口径汇总快照（raw: 不去重 / dedup: 真实互动去重）
 * - 已全文解析存档：按双键 [turnBindKey, exactCopyKey] 精确回合去重
 * - 超大保底存档（meta.fallback === 1）：在 dedup 桶中自动按分支家族过滤，仅当保底档属于最长主代表且超出已解析总楼层时补足差额，彻底杜绝 10+ 份保底分支累加为 15000+ 条！
 */
async function buildCharacterSummary(liveChats, filesMetaMap, tuplesByFileId, filesSig, maybeYield) {
  const sortedChats = liveChats.slice().sort((a, b) => {
    const idA = stripExt(a.file_name);
    const idB = stripExt(b.file_name);
    // 优先处理有真实正文解析的存档，再处理保底存档；同级按楼层降序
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
    const [, , words, isUserBit, dayKey, hhmm] = tuple;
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
    } else if (hhmm === HHMM_MISSING_DATE) {
      // 仅统计真正缺失时间戳的消息，不把保底元组(-2)和批量灌水隔离元组(-3)误报为无时间戳
      bucket.inv++;
    }
  }

  const rawB = createBucket();
  const dedupB = createBucket();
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
        if ((i & 127) === 127) await maybeYield();
        const tup = tuples[i];
        const k1 = tup[0];
        const k2 = tup[1];

        addTupleToBucket(rawB, tup, fileIdx);

        if (!seenKeys.has(k1) && !seenKeys.has(k2)) {
          seenKeys.add(k1);
          seenKeys.add(k2);
          addTupleToBucket(dedupB, tup, fileIdx);
          fileUniqueInDedup++;
        }
      }

      if (tuples.length > 0) {
        dedupB.bytes += Math.round(fileBytes * (fileUniqueInDedup / tuples.length));
      } else {
        dedupB.bytes += fileBytes;
      }
    } else {
      // 超大保底文件：rawB 正常全量计入；dedupB 仅在它是分支家族主代表时，补齐尚未被已解析主线覆盖的超出楼层
      for (let i = 0; i < tuples.length; i++) {
        if ((i & 255) === 255) await maybeYield();
        addTupleToBucket(rawB, tuples[i], fileIdx);
      }

      const isKeptRepresentative = !keptBranchRepSet || keptBranchRepSet.has(fileId);
      if (isKeptRepresentative && tuples.length > 0) {
        const startFloor = dedupB.c > 0 && isExplicitBranchFileName(fileId)
          ? Math.min(tuples.length, dedupB.c)
          : (dedupB.c >= tuples.length ? tuples.length : 0);
        let addedFb = 0;
        for (let i = startFloor; i < tuples.length; i++) {
          if ((i & 255) === 255) await maybeYield();
          addTupleToBucket(dedupB, tuples[i], fileIdx);
          addedFb++;
        }
        dedupB.bytes += Math.round(fileBytes * (addedFb / tuples.length));
      }
    }
  }

  // 数学硬性保底：去重后总楼层绝不可能低于单个最长存档自身的有效楼层数
  if (dedupB.c < maxSingleFileFloors) {
    dedupB.c = maxSingleFileFloors;
  }

  return {
    ver: CACHE_SCHEMA_VER,
    filesSig,
    et: earliestMs,
    fileNames,
    raw: rawB,
    dedup: dedupB,
  };
}

/**
 * 增量深度扫描指定角色（全界面统一核心入口）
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

  if (liveChats.length === 0) {
    charCache.ver = CACHE_SCHEMA_VER;
    charCache.empty = true;
    charCache.summary = null;
    charCache.lbSnap = { ver: CACHE_SCHEMA_VER, filesSig: 'empty', fileCount: 0, maxSingle: 0, raw: null, dedup: null };
    if (curStamp) charCache.checkedStamp = curStamp;
    markStorageDirty(autoFlushStorage);
    return composeFinalCharacterResult(avatar, charName, null, liveChats, archivedChats, charCache, autoFlushStorage);
  }

  charCache.ver = CACHE_SCHEMA_VER;
  charCache.empty = false;
  let summary = charCache.summary;

  // v4 缓存完全命中：0 请求秒返
  if (!forceRescan && isValidV3Summary(summary) && summary.filesSig === filesSig) {
    if (curStamp && charCache.checkedStamp !== curStamp) {
      charCache.checkedStamp = curStamp;
      markStorageDirty(autoFlushStorage);
    }
    if (!isValidV3LbSnap(charCache.lbSnap) || charCache.lbSnap.filesSig !== filesSig) {
      charCache.lbSnap = buildLbSnapFromLiveChats(liveChats, charCache);
      markStorageDirty(autoFlushStorage);
    }
    return composeFinalCharacterResult(avatar, charName, summary, liveChats, archivedChats, charCache, autoFlushStorage);
  }

  // 逐文件增量检查与解析
  const localRecords = (!forceRescan ? (await getLocalFileRecords(avatar)) : null) || {};
  const nextLocalRecords = {};
  const nextFilesMeta = {};
  const tuplesByFileId = {};
  let localDirty = false;
  let fallbackFilesCount = 0;

  for (let i = 0; i < liveChats.length; i++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const chat = liveChats[i];
    const fileId = stripExt(chat.file_name);
    const sig = computeFileSig(chat);

    const cachedMeta = !forceRescan ? charCache.files?.[fileId] : null;
    const cachedLocal = !forceRescan ? localRecords[fileId] : null;

    const hitFileCache = Boolean(
      cachedMeta &&
      cachedMeta.ver === CACHE_SCHEMA_VER &&
      cachedMeta.sig === sig &&
      cachedLocal &&
      cachedLocal.ver === CACHE_SCHEMA_VER &&
      cachedLocal.sig === sig &&
      Array.isArray(cachedLocal.tuples)
    );

    if (hitFileCache) {
      nextFilesMeta[fileId] = cachedMeta;
      tuplesByFileId[fileId] = cachedLocal.tuples;
      nextLocalRecords[fileId] = cachedLocal;
      if (cachedMeta.fallback) fallbackFilesCount++;
    } else {
      try {
        const parsed = await parseSingleChatFile(avatar, charName, chat, charCache, maybeYield, signal);
        nextFilesMeta[fileId] = parsed.fileMeta;
        tuplesByFileId[fileId] = parsed.floorTuples;
        nextLocalRecords[fileId] = {
          ver: CACHE_SCHEMA_VER,
          sig,
          tuples: parsed.floorTuples,
        };
        localDirty = true;
        if (parsed.fileMeta.fallback) fallbackFilesCount++;
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        fallbackFilesCount++;
        if (cachedMeta?.ver === CACHE_SCHEMA_VER && Array.isArray(cachedLocal?.tuples)) {
          nextFilesMeta[fileId] = cachedMeta;
          tuplesByFileId[fileId] = cachedLocal.tuples;
          nextLocalRecords[fileId] = cachedLocal;
        } else {
          // 持久化保底记录（绑定当前 sig），只要该损坏/超大文件未发生改动就不再每次打开弹窗都死循环重扫！
          const fb = buildMetadataFallbackFileRecord(chat, charCache);
          nextFilesMeta[fileId] = fb.fileMeta;
          tuplesByFileId[fileId] = fb.floorTuples;
          nextLocalRecords[fileId] = {
            ver: CACHE_SCHEMA_VER,
            sig,
            tuples: fb.floorTuples,
          };
          localDirty = true;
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

  summary = await buildCharacterSummary(liveChats, nextFilesMeta, tuplesByFileId, filesSig, maybeYield);

  charCache.ver = CACHE_SCHEMA_VER;
  charCache.files = nextFilesMeta;
  charCache.summary = summary;
  charCache.empty = false;
  if (curStamp) {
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
  result.deepScanPartial = false;
  result.deepScanFailed = fallbackFilesCount;
  result.deepScanTotal = liveChats.length;
  return result;
}

/**
 * 统计已删除存档（仅在用户主动开启「统计已删除的聊天」时生效；开启去重时自动排除主线仍在世的旧检查点副本）
 */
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

/**
 * 组装单个角色的最终统计输出（主面板、卡片、详细统计、排行榜统一出口）
 */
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

  const ratio = charCache?.wordRatio || 32.5;
  const archivedWords = Math.round((archivedBytes / 1024) * ratio);

  const maxSingle = (Array.isArray(liveChats) && liveChats.length > 0)
    ? getMaxSingleLiveChatItems(liveChats)
    : (charCache?.lbSnap?.maxSingle || 0);
  const liveCount = (summary && maxSingle > 0 && modeBucket.c < maxSingle && modeBucket.c === 0)
    ? maxSingle
    : modeBucket.c;

  const totalMessages = liveCount + archivedMsgs;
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

/**
 * 主面板刷新：直接走统一的 v4 增量去重扫描（缓存命中 0ms 秒返；未命中时间分片无感计算）
 */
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

  if (liveChats.length === 0) {
    charCache.ver = CACHE_SCHEMA_VER;
    charCache.empty = true;
    charCache.summary = null;
    charCache.lbSnap = { ver: CACHE_SCHEMA_VER, filesSig: 'empty', fileCount: 0, maxSingle: 0, raw: null, dedup: null };
    if (curStamp) charCache.checkedStamp = curStamp;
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

  if (isValidV3Summary(charCache.summary) && charCache.summary.filesSig === filesSig) {
    charCache.ver = CACHE_SCHEMA_VER;
    charCache.empty = false;
    if (!isValidV3LbSnap(charCache.lbSnap) || charCache.lbSnap.filesSig !== filesSig) {
      charCache.lbSnap = buildLbSnapFromLiveChats(liveChats, charCache);
    }
    if (curStamp) charCache.checkedStamp = curStamp;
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

// ============================================================================
// 全局陪伴排行榜：0ms 缓存秒开 + 多分支角色实时流式去重对齐 + 一键去重切换
// ============================================================================

function buildSingleCharLeaderboardEntry(char, charCache, settings) {
  if (!char?.avatar || !charCache) return null;

  const useDedup = isDedupEnabled(settings);
  const archivedChats = settings.showDeletedChats ? getArchivedChatsForAvatar(char.avatar) : [];

  // 1. 优先使用 v4 真实互动去重 summary（与主面板、查看更多、陪伴日历 100% 同源）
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
        days: res.days,
        sizeRaw: res.totalSizeBytes,
        formattedSize: res.formattedSize,
        firstTimeRaw: res.firstTime,
        exactDedup: true,
      };
    }
    return null;
  }

  // 2. 单存档或尚未建立 v4 summary 的角色：仅采纳当前版本 lbSnap（杜绝混用旧版未校准数字）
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

  return {
    name: char.name || charCache.name || '未知角色',
    avatarKey: char.avatar,
    avatar: getCharacterAvatarUrlByFile(char.avatar),
    messages: msgs,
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
 * 查询当前全局排行榜的 v4 缓存完备度
 */
export function getLeaderboardCacheStatus() {
  const chars = getAllCharacters().filter(c => c && c.avatar);
  const cacheChars = getSyncCache().chars || {};
  const curAvatar = getCurrentCharacterInfo()?.avatar || '';
  let cachedChars = 0;
  let staleOrPending = 0;

  for (const char of chars) {
    const cEntry = cacheChars[char.avatar];
    const hasV4Empty = isValidEmptyEntry(cEntry);
    const hasV4Summary = isValidV3Summary(cEntry?.summary);
    const hasV4SingleSnap = Boolean(isValidV3LbSnap(cEntry?.lbSnap) && (cEntry.lbSnap.fileCount || 0) <= 1);
    const hasReadyV4 = hasV4Empty || hasV4Summary || hasV4SingleSnap;

    if (hasReadyV4) {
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
    isFullyCached: chars.length > 0 && cachedChars >= chars.length && staleOrPending === 0,
    hasAnyCache: cachedChars > 0,
  };
}

/**
 * 0 网络请求、0ms 立即从缓存构建完整排行榜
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
 * 全局陪伴排行榜增量/全量扫描（支持 Stage 2 实时流式回调更新列表数字）
 */
export async function scanGlobalLeaderboard(optionsOrOnProgress = null) {
  await ensureLocalCacheMirrorHydrated();
  const opts = typeof optionsOrOnProgress === 'function'
    ? { forceRefresh: false, onProgress: optionsOrOnProgress }
    : (optionsOrOnProgress || {});
  const { forceRefresh = false, onProgress = null, onBatchUpdated = null } = opts;

  const ctrl = startScopedAbortController('leaderboard');
  const signal = ctrl.signal;
  const chars = getAllCharacters();
  const curAvatar = getCurrentCharacterInfo()?.avatar || '';
  const maybeYield = createTimeSlicer(12);

  if (!chars.length) return [];

  const totalChars = chars.length;
  let phase1Done = 0;
  let dirtyCount = 0;
  const multiFileJobs = [];

  const CONCURRENCY = isMobileDevice() ? 4 : 6;
  let nextIdx = 0;

  async function phase1Worker() {
    while (nextIdx < chars.length) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const idx = nextIdx++;
      const char = chars[idx];

      if (char && char.avatar) {
        const charCache = getCharSyncCache(char.avatar, char.name);
        const curStamp = getCharActivityStamp(char);

        const hasCompleteV4 =
          isValidEmptyEntry(charCache) ||
          isValidV3Summary(charCache.summary) ||
          Boolean(isValidV3LbSnap(charCache.lbSnap) && (charCache.lbSnap.fileCount || 0) <= 1);

        const canSkipNetwork =
          !forceRefresh &&
          hasCompleteV4 &&
          char.avatar !== curAvatar &&
          Boolean(charCache.checkedStamp) &&
          charCache.checkedStamp === curStamp;

        if (!canSkipNetwork) {
          try {
            const rawChats = await fetchCharacterChatsList(char.avatar, idx, signal);
            const allChats = applyChatArchiveSnapshot(char.avatar, char.name, rawChats, false);
            const liveChats = allChats.filter(c => !c.cas_archived);

            if (liveChats.length === 0) {
              charCache.ver = CACHE_SCHEMA_VER;
              charCache.empty = true;
              charCache.summary = null;
              charCache.lbSnap = { ver: CACHE_SCHEMA_VER, filesSig: 'empty', fileCount: 0, maxSingle: 0, raw: null, dedup: null };
              charCache.checkedStamp = curStamp;
              dirtyCount++;
              markStorageDirty(false);
            } else {
              charCache.ver = CACHE_SCHEMA_VER;
              charCache.empty = false;
              charCache.lbSnap = buildLbSnapFromLiveChats(liveChats, charCache);
              if (charCache.lbSnap.raw?.et && (!charCache.et || charCache.lbSnap.raw.et < charCache.et)) {
                charCache.et = charCache.lbSnap.raw.et;
              }
              const filesSig = charCache.lbSnap.filesSig;

              if (liveChats.length >= 2 && (!isValidV3Summary(charCache.summary) || charCache.summary.filesSig !== filesSig)) {
                multiFileJobs.push({ char, idx, rawChats, curStamp });
              } else {
                charCache.checkedStamp = curStamp;
              }
              dirtyCount++;
              markStorageDirty(false);
            }
          } catch (err) {
            if (err?.name === 'AbortError') throw err;
          }
        }
      }

      phase1Done++;
      if (typeof onProgress === 'function') {
        const scaledDone = multiFileJobs.length > 0 ? Math.round(phase1Done * 0.6) : phase1Done;
        onProgress(scaledDone, totalChars, dirtyCount);
      }
      await maybeYield();
    }
  }

  try {
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, chars.length) }, () => phase1Worker())
    );

    if (dirtyCount > 0) {
      flushStorageSave();
      if (typeof onBatchUpdated === 'function') {
        onBatchUpdated(getCachedLeaderboardInstant());
      }
    }

    if (multiFileJobs.length > 0) {
      // 按总楼层数从大到小优先校准排在榜首的大存档多分支角色（如蔚轶），让榜单前排数字最先瞬间归位！
      multiFileJobs.sort((a, b) => {
        const sumA = (a.rawChats || []).reduce((s, c) => s + parseChatItemsCount(c?.chat_items), 0);
        const sumB = (b.rawChats || []).reduce((s, c) => s + parseChatItemsCount(c?.chat_items), 0);
        return sumB - sumA || a.idx - b.idx;
      });

      const baseProgress = Math.round(totalChars * 0.6);
      const remainSpan = Math.max(1, totalChars - baseProgress);

      for (let j = 0; j < multiFileJobs.length; j++) {
        if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
        const job = multiFileJobs[j];
        try {
          await scanCharacterIncremental(job.char.avatar, job.char.name, job.rawChats, {
            charIndex: job.idx,
            signal,
            forceRescan: false,
            autoFlushStorage: false,
          });
          const charCache = getCharSyncCache(job.char.avatar, job.char.name);
          if (job.curStamp) {
            charCache.checkedStamp = job.curStamp;
          }
          dirtyCount++;
          markStorageDirty(false);
        } catch (err) {
          if (err?.name === 'AbortError') throw err;
        }

        if (j === 0 || (j & 3) === 3 || j === multiFileJobs.length - 1) {
          flushStorageSave();
          if (typeof onBatchUpdated === 'function') {
            onBatchUpdated(getCachedLeaderboardInstant());
          }
        }
        if (typeof onProgress === 'function') {
          const curVirtual = Math.min(totalChars, baseProgress + Math.round(((j + 1) / multiFileJobs.length) * remainSpan));
          onProgress(curVirtual, totalChars, dirtyCount);
        }
        await maybeYield();
      }
    }

    if (dirtyCount > 0) {
      flushStorageSave();
    }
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
  }
}

// ============================================================================
// 陪伴日历：全角色索引概览 + 秒开防重扫 + 仅增量核对变动角色
// ============================================================================

export function buildCalendarDaysFromCache(filterAvatar = '') {
  const settings = getSettings();
  const cacheChars = getSyncCache().chars || {};
  const allLiveChars = getAllCharacters().filter(c => c && c.avatar);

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
      if (!cEntry.checkedStamp || cEntry.checkedStamp !== getCharActivityStamp(c)) {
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

  const ctrl = startScopedAbortController('calendar');
  const signal = ctrl.signal;
  const maybeYield = createTimeSlicer(12);
  const curAvatar = getCurrentCharacterInfo()?.avatar || '';
  const cacheChars = getSyncCache().chars || {};

  const fullList = getAllCharacters();
  const targetEntries = [];
  for (let i = 0; i < fullList.length; i++) {
    const c = fullList[i];
    if (!c || !c.avatar) continue;
    if (filterAvatar && c.avatar !== filterAvatar) continue;

    if (onlyDirtyOrCur && !forceRescan) {
      const cEntry = cacheChars[c.avatar];
      const isIndexed = Boolean(cEntry && (isValidV3Summary(cEntry.summary) || isValidEmptyEntry(cEntry)));
      const stampUnchanged = Boolean(cEntry?.checkedStamp && cEntry.checkedStamp === getCharActivityStamp(c));
      // 已完成全库建库后的日常打开：仅静默检查当前正在聊的角色 + 活跃戳实际发生变动的角色，绝不扫描其余 500+ 未变动角色！
      if (isIndexed && stampUnchanged && c.avatar !== curAvatar) {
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

        const canFastSkip =
          !forceRescan &&
          char.avatar !== curAvatar &&
          Boolean(charCache.checkedStamp) &&
          charCache.checkedStamp === curStamp &&
          Boolean(isValidV3Summary(charCache.summary) || isValidEmptyEntry(charCache));

        if (!canFastSkip) {
          try {
            const list = await fetchCharacterChatsList(char.avatar, charIdx, signal);
            applyChatArchiveSnapshot(char.avatar, char.name, list, false);

            if (list.length === 0) {
              charCache.ver = CACHE_SCHEMA_VER;
              charCache.empty = true;
              charCache.summary = null;
              charCache.lbSnap = { ver: CACHE_SCHEMA_VER, filesSig: 'empty', fileCount: 0, maxSingle: 0, raw: null, dedup: null };
              charCache.checkedStamp = curStamp;
              markStorageDirty(false);
              phase1Dirty = true;
            } else {
              charCache.ver = CACHE_SCHEMA_VER;
              charCache.empty = false;
              charCache.lbSnap = buildLbSnapFromLiveChats(list, charCache);
              const filesSig = charCache.lbSnap.filesSig;

              if (!forceRescan && isValidV3Summary(charCache.summary) && charCache.summary.filesSig === filesSig) {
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
          onProgress(pct, `正在筛查角色存档 · ${phase1Done} / ${targetEntries.length} 位角色`, false);
        }
        await maybeYield();
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, targetEntries.length) }, () => phase1Worker())
    );

    jobs.sort((a, b) => a.charIdx - b.charIdx);

    if (phase1Dirty) {
      flushStorageSave();
      if (typeof onBatchUpdated === 'function') {
        onBatchUpdated();
      }
    }

    if (jobs.length === 0) {
      flushStorageSave();
      if (typeof onProgress === 'function') {
        onProgress(100, `全库角色已是最新记录`, false);
      }
      return { skippedFiles, readFiles: 0, errors, aborted: false };
    }

    const totalJobFiles = jobs.reduce((sum, j) => sum + j.list.length, 0);
    let processedJobFiles = 0;
    let checkpointCounter = 0;

    for (let jIdx = 0; jIdx < jobs.length; jIdx++) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const { char, charIdx, list, curStamp } = jobs[jIdx];

      try {
        await scanCharacterIncremental(char.avatar, char.name, list, {
          charIndex: charIdx,
          signal,
          forceRescan,
          autoFlushStorage: false,
          onFileProgress: (curInChar) => {
            const globalDone = processedJobFiles + curInChar;
            const pct = Math.min(99, Math.round(18 + (globalDone / Math.max(1, totalJobFiles)) * 82));
            if (typeof onProgress === 'function') {
              onProgress(
                pct,
                `正在整理 ${char.name} (${jIdx + 1}/${jobs.length} 位待更新角色 · 存档 ${globalDone}/${totalJobFiles})`,
                jobs.length > 2 || totalJobFiles > 6
              );
            }
          },
        });
        const charCache = getCharSyncCache(char.avatar, char.name);
        if (curStamp) {
          charCache.checkedStamp = curStamp;
          markStorageDirty(false);
        }
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        errors++;
      }

      processedJobFiles += list.length;
      checkpointCounter++;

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
      onProgress(100, '全部角色足迹整理完成', false);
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
