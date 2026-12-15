// 真实互动与分支重Roll去重核心算法模块 (Schema v3)
// 核心原则：
// 1. 单档内部零误删：同一份聊天存档内部的每一层真实对话均带本档序号，100% 完整保留（绝不因短句或前端 HTML 模板误删）
// 2. 真实互动回合绑定：你发一条 + 角色回一条 = 一次真实互动；针对你同一条消息重 Roll 出的不同回复（哪怕自动分出新分支档），永远只计 1 次
// 3. 跨分支精准并集：不管分支在开头、结尾还是中间有相同楼层（如前 100 楼与后 100 楼相同、中间 100 楼不同 -> 精确计 400 条），重复楼层只计 1 次，不同支线新聊剧情全部保留

import { parseTimeFromFilename } from './date-utils.js';

/**
 * 安全解析酒馆返回的 chat_items 楼层数（兼容数字、空白及带千分位逗号的字符串如 "1,337"）
 */
export function parseChatItemsCount(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) && val > 0 ? Math.floor(val) : 0;
  }
  if (typeof val === 'string') {
    const cleaned = val.replace(/,/g, '').trim();
    if (!cleaned) return 0;
    const n = parseInt(cleaned, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  return 0;
}

/**
 * 高速 53-bit 字符串哈希，返回安全整数 Number（仅占 8 Bytes，不在内存驻留正文）
 */
export function hash53(str, seed = 0) {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0, ch; i < str.length; i++) {
    ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

const CJK_REGEX = /[\u4e00-\u9fff\u3040-\u30ff\u31f0-\u31ff\uac00-\ud7af]/g;
const LATIN_REGEX = /[a-zA-Z0-9]+/g;

/**
 * 清洗消息中的思维链/元数据/HTML 标签，仅用于统计有效阅读字数（绝不用于楼层去重判等！）
 */
export function cleanAndCountMessage(rawMessage) {
  if (!rawMessage || typeof rawMessage !== 'string') {
    return { words: 0, cleaned: '' };
  }

  let text = rawMessage;

  if (text.indexOf('<') !== -1 || text.indexOf('[') !== -1) {
    try {
      if (text.indexOf('[') !== -1) {
        text = text.replace(/\[finire\]/gi, '');
      }
      if (text.indexOf('<') !== -1) {
        // 优先剥离正常闭合的思维链标签；仅在整条消息以未闭合思维链开头（流式中断）时剥离尾部，防止误吞正文
        text = text.replace(/<(think|thinking)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
        if (/^\s*<(think|thinking)\b/i.test(text)) {
          text = text.replace(/^\s*<(think|thinking)\b[^>]*>[\s\S]*$/i, '');
        }
        text = text.replace(/<(finish|disclaimer)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
        if (text.indexOf('<!--') !== -1) {
          text = text.replace(/<!--[\s\S]*?-->/g, '');
        }
        text = text.replace(/<(DH|FH)_[^>]*>/gi, '');
        text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
        text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
        text = text.replace(/<[^>]*>/g, '');
      }
    } catch {
      text = rawMessage.replace(/<[^>]*>/g, '');
    }
  }

  const cjkMatches = text.match(CJK_REGEX);
  const latinMatches = text.match(LATIN_REGEX);
  const words = (cjkMatches ? cjkMatches.length : 0) + (latinMatches ? latinMatches.length : 0);

  return { words, cleaned: text };
}

/**
 * 计算原始未剥离标签消息的高速内容指纹（O(1) 有界四段采样）
 * - <= 2048 字符直接全量哈希；
 * - > 2048 字符（如 40KB 前端美化卡）取首段、1/3 处、2/3 处、末段各 512 字符 + 精确总长度，
 *   既免疫前端卡公共 CSS 头部撞车，又在 53MB 超大档上保持极速零卡顿
 */
export function computeRawContentHash(isUser, rawText) {
  const norm = String(rawText ?? '').replace(/\r\n/g, '\n').trim();
  const role = isUser ? 'U' : 'C';
  const len = norm.length;

  if (len <= 2048) {
    return hash53(`${role}|${len}|${norm}`);
  }

  const p1 = Math.floor(len / 3);
  const p2 = Math.floor((len * 2) / 3);
  const s0 = norm.slice(0, 512);
  const s1 = norm.slice(p1, p1 + 512);
  const s2 = norm.slice(p2, p2 + 512);
  const s3 = norm.slice(len - 512);
  return hash53(`${role}|${len}|${s0}|${s1}|${s2}|${s3}`);
}

/**
 * 为单个聊天存档内的有效楼层序列生成「真实互动去重身份键」：
 * 返回每个楼层的双键 [primaryTurnKey, secondaryCopyKey]（均为 53-bit 安全整数）
 *
 * 数学保证：
 * 1. 【单档零误删】：所有键均带本档内同键出现次序 (#occ)，同一份存档内部 100% 楼层互不冲突；
 * 2. 【重 Roll 归一】：角色回复楼层的 primaryTurnKey 绑定到紧邻上一条用户消息的 userTurnUid + 回复槽位序号，
 *    不管该楼层被重 Roll 多少次、哪怕因重 Roll 自动分出了新分支且回复文本与时间全变，只要它回应的是你同一条消息，就只计 1 次；
 * 3. 【跨分支任意位置并集】：角色回复同时携带 secondaryCopyKey（基于原始正文/首 Swipe + 发送分钟），
 *    即使两个分支中间有 100 楼不同、最后 100 楼又合并为相同内容，最后 100 楼在分界处的首个楼层也能立即对齐去重！
 */
export function buildFileTurnDedupKeys(rawFloors) {
  // rawFloors 每项: { isUser, rawHash, swipe0Hash, minuteBucket, isSyntheticTs }
  const keyOccMap = new Map();
  function nextOcc(baseKey) {
    const c = (keyOccMap.get(baseKey) || 0) + 1;
    keyOccMap.set(baseKey, c);
    return c;
  }

  let lastUserTurnUid = 0;
  let aiReplySlotAfterUser = 0;
  let preUserGreetingSlot = 0;
  let prevRawHash = 0;

  const out = new Array(rawFloors.length);

  for (let i = 0; i < rawFloors.length; i++) {
    const f = rawFloors[i];
    // 若该时间戳属于批量导入的合成同分钟时间戳，不依赖分钟桶区分不同楼层
    const effectiveMin = (!f.isSyntheticTs && f.minuteBucket > 0) ? f.minuteBucket : 0;
    const needPrevCtx = effectiveMin === 0 && Boolean(f.isShort);

    if (f.isUser) {
      // 用户消息身份锚点：原始正文哈希 + 真实发送分钟（仅在无有效时间戳且为“嗯/好/继续”等<=8字极短句时附加前一楼指纹）
      const anchor = effectiveMin > 0
        ? `U|${f.rawHash}|M:${effectiveMin}`
        : (needPrevCtx ? `U|${f.rawHash}|P:${prevRawHash}` : `U|${f.rawHash}`);
      const occ = nextOcc(anchor);
      const userTurnUid = hash53(`${anchor}#${occ}`);

      lastUserTurnUid = userTurnUid;
      aiReplySlotAfterUser = 0;
      prevRawHash = f.rawHash;

      out[i] = [userTurnUid, userTurnUid];
    } else {
      // 角色消息：优先取 swipes[0]（同楼多次重 Roll 的原始根指纹）作为开场与副本识别基石
      const baseContentHash = f.swipe0Hash || f.rawHash;
      const copyAnchor = effectiveMin > 0
        ? `C|${f.rawHash}|M:${effectiveMin}`
        : (needPrevCtx ? `C|${f.rawHash}|P:${prevRawHash}` : `C|${f.rawHash}`);
      const copyOcc = nextOcc(copyAnchor);
      const exactCopyKey = hash53(`${copyAnchor}#${copyOcc}`);

      let turnBindKey;
      if (lastUserTurnUid !== 0) {
        // 紧随用户消息之后的角色回复：直接绑定到该条用户消息 ID + 回复槽位（第 1 条回复、连发第 2 条回复...）
        // 只要你只发了那一条消息，无论重 Roll 多少个分支，它们都是 lastUserTurnUid 的第 1 条回复，永远只算 1 次！
        aiReplySlotAfterUser++;
        turnBindKey = hash53(`R|${lastUserTurnUid}|S:${aiReplySlotAfterUser}`);
      } else {
        // 第 0 楼角色开场白（尚未有用户发言）：按首 Swipe 原文 + 开场分钟锚定，同源分支的开场白只算 1 次
        preUserGreetingSlot++;
        const greetAnchor = effectiveMin > 0
          ? `G|${baseContentHash}|M:${effectiveMin}|S:${preUserGreetingSlot}`
          : `G|${baseContentHash}|S:${preUserGreetingSlot}`;
        turnBindKey = hash53(greetAnchor);
      }

      prevRawHash = f.rawHash;
      out[i] = [turnBindKey, exactCopyKey];
    }
  }

  return out;
}

/**
 * 计算聊天存档的前序互动血缘指纹（供已删除存档账本在无正文时辅助识别同源分支）
 */
export function computeBranchLineageHash(floorHashes) {
  if (!Array.isArray(floorHashes) || floorHashes.length < 2) return '';
  const sample = floorHashes.slice(1, 4);
  if (sample.length === 0) return '';
  return String(hash53(sample.join(':')));
}

/**
 * 判断存档名是否为 SillyTavern 自动生成的标准 Branch / Checkpoint 分支文件名
 */
export function isExplicitBranchFileName(fileId) {
  const id = String(fileId || '').replace(/\.jsonl?$/i, '').trim();
  if (!id) return false;
  return (
    /\s-\s(?:Branch|Checkpoint)\s*#\d+/i.test(id) ||
    /^(?:Branch|Checkpoint)\s*#\d+\s*-/i.test(id)
  );
}

/**
 * 推断单个聊天的父聊天 ID（兼容列表元数据、.jsonl 首行提取的 mainChat 及文件名模式）
 */
export function inferParentChatId(chat, idsInList, filesCacheMap = null) {
  const id = String(chat?.file_name || '').replace(/\.jsonl?$/i, '').trim();

  const metaMc = chat?.chat_metadata?.main_chat || (id && filesCacheMap?.[id]?.mainChat);
  if (metaMc) {
    const mc = String(metaMc).replace(/\.jsonl?$/i, '').trim();
    if (mc && mc !== id) return mc;
  }

  if (!id || !idsInList) return null;

  let m = id.match(/^(.+?)\s*-\s*(?:Checkpoint|Branch)\s*#\d+.*$/i);
  if (m && idsInList.has(m[1])) return m[1];

  m = id.match(/^(?:Checkpoint|Branch)\s*#\d+\s*-\s*(.+)$/i);
  if (m && idsInList.has(m[1])) return m[1];

  m = id.match(/^(.+?)(?:\s*\(\d+\)|\s*（\d+）|\s*-\s*副本|\s*[_-]\s*copy(?:\s*\d*)?)$/i);
  if (m && idsInList.has(m[1])) return m[1];

  return null;
}

/**
 * 纯元数据级分支去重（仅用于已从磁盘物理删除、无法再读取正文的「已删除存档账本」去重兜底）
 */
export function filterDuplicateBranchChats(chats, filesCacheMap = null) {
  if (!Array.isArray(chats) || chats.length <= 1) return chats || [];

  const byId = new Map();
  for (const c of chats) {
    const id = String(c?.file_name || '').replace(/\.jsonl?$/i, '').trim();
    if (id) byId.set(id, c);
  }
  const allIds = new Set(byId.keys());

  const nonBranchRoots = [];
  for (const [id] of byId.entries()) {
    if (!isExplicitBranchFileName(id)) {
      const ts = parseTimeFromFilename(id)?.dateObject?.getTime() ?? null;
      nonBranchRoots.push({ id, ts });
    }
  }
  nonBranchRoots.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));

  function rootOf(id) {
    let cur = id;
    const seen = new Set();
    while (!seen.has(cur)) {
      seen.add(cur);
      const chatObj = byId.get(cur);
      if (!chatObj) return cur;
      const pid = inferParentChatId(chatObj, allIds, filesCacheMap);
      if (!pid) break;
      if (!byId.has(pid)) return pid;
      cur = pid;
    }

    const hasHeadHash = Boolean(filesCacheMap && filesCacheMap[cur]?.headHash);
    if (cur === id && !hasHeadHash && isExplicitBranchFileName(cur)) {
      if (nonBranchRoots.length === 1) return nonBranchRoots[0].id;
      if (nonBranchRoots.length > 1) {
        const branchTs = parseTimeFromFilename(cur)?.dateObject?.getTime() ?? null;
        if (branchTs !== null) {
          let candidate = null;
          for (const r of nonBranchRoots) {
            if (r.ts !== null && r.ts <= branchTs + 60000) candidate = r.id;
          }
          if (candidate) return candidate;
        }
        return nonBranchRoots[0].id;
      }
      return '__orphan_branch_root__';
    }
    return cur;
  }

  const headHashOwner = new Map();
  const familyOfId = new Map();

  for (const id of byId.keys()) {
    const treeRoot = rootOf(id);
    let familyKey = `root:${treeRoot}`;
    if (filesCacheMap && typeof filesCacheMap === 'object') {
      const rootHead = filesCacheMap[treeRoot]?.headHash || filesCacheMap[id]?.headHash;
      if (rootHead) {
        if (headHashOwner.has(rootHead)) familyKey = headHashOwner.get(rootHead);
        else headHashOwner.set(rootHead, familyKey);
      }
    }
    familyOfId.set(id, familyKey);
  }

  const bestByFamily = new Map();
  for (const [id, c] of byId.entries()) {
    const fam = familyOfId.get(id);
    const items = parseChatItemsCount(c.chat_items);
    const isTreeRoot = !isExplicitBranchFileName(id) && rootOf(id) === id;
    const prev = bestByFamily.get(fam);
    if (!prev || items > prev.items || (items === prev.items && isTreeRoot && !prev.isTreeRoot)) {
      bestByFamily.set(fam, { id, items, isTreeRoot });
    }
  }

  const keepIds = new Set();
  for (const v of bestByFamily.values()) keepIds.add(v.id);
  return chats.filter(c => keepIds.has(String(c?.file_name || '').replace(/\.jsonl?$/i, '').trim()));
}
