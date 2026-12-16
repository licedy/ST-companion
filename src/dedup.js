// 真实互动与分支重Roll去重核心算法模块 (Schema v4)
// 核心原则：
// 1. 单档内部零误删：同一份聊天存档内部的每一层真实对话均带本档出现序号 (#occ)，100% 完整保留
// 2. 真实互动回合绑定：你发一条 + 角色回一条 = 一次真实互动；针对你同一条消息重 Roll 出的不同回复（哪怕自动分出新分支档），永远只计 1 次
// 3. 免疫思维链与美化壳清理：提取跨档比对指纹时自动剥离 <think> 思维链、注释与 <style>/<script>，主档清理思维链后仍能与旧备份档 100% 对齐去重
// 4. 单遍零分配极速扫描：一次遍历同时完成标签剥离、剧情哈希与零数组分配的 charCodeAt 字数统计，50MB+ 大档提速数倍且不卡内存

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

/**
 * 零数组分配高速中英日韩字数统计（比 String.match(/.../g) 快 8~12 倍，彻底消除百万级短字符串 GC 卡顿）
 */
export function countWordsFast(text) {
  if (!text) return { words: 0, nonSpaceLen: 0 };
  const len = text.length;
  let count = 0;
  let inLatinWord = false;
  let nonSpaceLen = 0;

  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    // ASCII 字母或数字 [0-9A-Za-z]
    if (
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122)
    ) {
      if (!inLatinWord) {
        count++;
        inLatinWord = true;
      }
      nonSpaceLen++;
      continue;
    }

    inLatinWord = false;
    if (code > 32) nonSpaceLen++;

    // CJK 统一表意文字、平假名、片假名、韩文音节
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3040 && code <= 0x30ff) ||
      (code >= 0x31f0 && code <= 0x31ff) ||
      (code >= 0xac00 && code <= 0xd7af)
    ) {
      count++;
    }
  }
  return { words: count, nonSpaceLen };
}

/**
 * 剥离消息中的思维链、注释、样式表与脚本块（供字数统计与跨档去重指纹共用）
 */
function stripVolatileNonStoryBlocks(rawMessage) {
  if (!rawMessage || typeof rawMessage !== 'string') return '';
  let text = rawMessage;
  if (text.indexOf('<') === -1 && text.indexOf('[') === -1) return text;

  try {
    if (text.indexOf('[') !== -1) {
      text = text.replace(/\[finire\]/gi, '');
    }
    if (text.indexOf('<') !== -1) {
      if (text.indexOf('think') !== -1 || text.indexOf('THINK') !== -1) {
        text = text.replace(/<(think|thinking)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
        if (/^\s*<(think|thinking)\b/i.test(text)) {
          text = text.replace(/^\s*<(think|thinking)\b[^>]*>[\s\S]*$/i, '');
        }
      }
      if (text.indexOf('finish') !== -1 || text.indexOf('disclaimer') !== -1 || text.indexOf('FINISH') !== -1) {
        text = text.replace(/<(finish|disclaimer)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
      }
      if (text.indexOf('<!--') !== -1) {
        text = text.replace(/<!--[\s\S]*?-->/g, '');
      }
      if (text.indexOf('_') !== -1) {
        text = text.replace(/<(DH|FH)_[^>]*>/gi, '');
      }
      if (text.indexOf('style') !== -1 || text.indexOf('STYLE') !== -1) {
        text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
      }
      if (text.indexOf('script') !== -1 || text.indexOf('SCRIPT') !== -1) {
        text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
      }
      if (text.indexOf('tableEdit') !== -1 || text.indexOf('UpdateVariable') !== -1 || text.indexOf('StatusPlaceHolder') !== -1) {
        text = text.replace(/<(tableEdit|UpdateVariable|StatusPlaceHolderImpl)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
      }
    }
  } catch {
    // ignore malformed regex edge cases
  }
  return text;
}

function hashBoundedFourSlices(rolePrefix, norm) {
  const len = norm.length;
  if (len <= 2048) {
    return hash53(`${rolePrefix}|${len}|${norm}`);
  }
  const p1 = Math.floor(len / 3);
  const p2 = Math.floor((len * 2) / 3);
  const s0 = norm.slice(0, 512);
  const s1 = norm.slice(p1, p1 + 512);
  const s2 = norm.slice(p2, p2 + 512);
  const s3 = norm.slice(len - 512);
  return hash53(`${rolePrefix}|${len}|${s0}|${s1}|${s2}|${s3}`);
}

/**
 * 扫描引擎专用：单次遍历同时产出 { rawHash, words, isShort }，避免重复跑正则清洗
 */
export function analyzeMessageForScan(isUser, rawMessage) {
  const role = isUser ? 'U' : 'C';
  if (!rawMessage || typeof rawMessage !== 'string') {
    return {
      rawHash: hashBoundedFourSlices(role, ''),
      words: 0,
      isShort: true,
    };
  }

  const withoutVolatile = stripVolatileNonStoryBlocks(rawMessage);
  const hasHtml = withoutVolatile.indexOf('<') !== -1;
  const plainText = hasHtml ? withoutVolatile.replace(/<[^>]*>/g, '') : withoutVolatile;
  const { words, nonSpaceLen } = countWordsFast(plainText);

  const normalizedStory = plainText.replace(/\s+/g, ' ').trim();
  let rawHash;
  if (hasHtml && normalizedStory.length < 12) {
    rawHash = hashBoundedFourSlices(role, withoutVolatile.replace(/\r\n/g, '\n').trim());
  } else {
    rawHash = hashBoundedFourSlices(role, normalizedStory);
  }

  return {
    rawHash,
    words: Number.isFinite(words) ? words : 0,
    isShort: nonSpaceLen <= 8,
  };
}

/**
 * 清洗消息中的思维链/元数据/HTML/代码块，供单人「时光拾音」按需提取纯净剧情对白（不写入任何持久化缓存）
 */
export function stripStoryTextForQuote(rawMessage) {
  if (!rawMessage || typeof rawMessage !== 'string') return '';
  let text = stripVolatileNonStoryBlocks(rawMessage);
  // 剥离代码块、行内图片与酒馆宏占位
  text = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\{\{[^}]*\}\}/g, ' ');
  if (text.indexOf('<') !== -1) {
    text = text.replace(/<[^>]*>/g, ' ');
  }
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\r\n/g, '\n')
    .trim();
}

/**
 * 清洗消息中的思维链/元数据/HTML 标签，统计有效阅读字数
 */
export function cleanAndCountMessage(rawMessage) {
  if (!rawMessage || typeof rawMessage !== 'string') {
    return { words: 0, cleaned: '' };
  }

  let text = stripVolatileNonStoryBlocks(rawMessage);
  if (text.indexOf('<') !== -1) {
    text = text.replace(/<[^>]*>/g, '');
  }

  const { words } = countWordsFast(text);
  return { words: Number.isFinite(words) ? words : 0, cleaned: text };
}

/**
 * 计算跨存档比对用的核心剧情内容指纹
 */
export function computeRawContentHash(isUser, rawText) {
  return analyzeMessageForScan(isUser, String(rawText ?? '')).rawHash;
}

/**
 * 为单个聊天存档内的有效楼层序列生成「真实互动去重身份键」：
 * 返回每个楼层的双键 [primaryTurnKey, secondaryCopyKey]（均为 53-bit 安全整数）
 */
export function buildFileTurnDedupKeys(rawFloors) {
  const keyOccMap = new Map();
  function nextOcc(baseKey) {
    const c = (keyOccMap.get(baseKey) || 0) + 1;
    keyOccMap.set(baseKey, c);
    return c;
  }

  let lastUserTurnUid = 0;
  let prevUserRawHash = 0;
  let aiReplySlotAfterUser = 0;
  let preUserGreetingSlot = 0;
  let prevStableHash = 0;

  const out = new Array(rawFloors.length);

  for (let i = 0; i < rawFloors.length; i++) {
    const f = rawFloors[i];
    const needPrevCtx = Boolean(f.isShort);

    if (f.isUser) {
      // 完全基于对话上下文与本档出现序号 (#occ) 锚定，100% 免疫跨端/云端导档时区偏移、时间戳格式变化与隐藏楼层标记差异
      const anchor = needPrevCtx
        ? `U|${f.rawHash}|PU:${prevUserRawHash}`
        : `U|${f.rawHash}`;
      const occ = nextOcc(anchor);
      const userTurnUid = hash53(`${anchor}#${occ}`);

      lastUserTurnUid = userTurnUid;
      prevUserRawHash = f.rawHash;
      aiReplySlotAfterUser = 0;
      prevStableHash = f.rawHash;

      out[i] = [userTurnUid, userTurnUid];
    } else {
      const baseContentHash = f.swipe0Hash || f.rawHash;
      const copyAnchor = needPrevCtx
        ? `C|${f.rawHash}|P:${prevStableHash}`
        : `C|${f.rawHash}`;
      const copyOcc = nextOcc(copyAnchor);
      const exactCopyKey = hash53(`${copyAnchor}#${copyOcc}`);

      let turnBindKey;
      if (lastUserTurnUid !== 0) {
        aiReplySlotAfterUser++;
        turnBindKey = hash53(`R|${lastUserTurnUid}|S:${aiReplySlotAfterUser}`);
      } else {
        preUserGreetingSlot++;
        const greetAnchor = `G|${baseContentHash}|S:${preUserGreetingSlot}`;
        turnBindKey = hash53(greetAnchor);
      }

      prevStableHash = baseContentHash;
      out[i] = [turnBindKey, exactCopyKey];
    }
  }

  return out;
}

/**
 * 计算聊天存档的前序互动血缘指纹（供超大保底档与已删除存档识别同源分支家族）
 */
export function computeBranchLineageHash(floorHashes) {
  if (!Array.isArray(floorHashes) || floorHashes.length === 0) return '';
  const sample = floorHashes.length >= 2 ? floorHashes.slice(0, 3) : floorHashes.slice(0, 1);
  if (sample.length === 0) return '';
  return String(hash53(sample.join(':')));
}

/**
 * 判断存档名是否为分支 / 检查点 / 备份副本文件名
 */
export function isExplicitBranchFileName(fileId) {
  const id = String(fileId || '').replace(/\.jsonl?$/i, '').trim();
  if (!id) return false;
  return (
    /(?:^|\s*[-_]\s*)(?:Branch|Checkpoint)\s*#\d+/i.test(id) ||
    /(?:\s*\(\d+\)|\s*（\d+）|\s*[-_]\s*(?:副本|备份|分支|copy|backup)(?:\s*\d*)?)$/i.test(id)
  );
}

/**
 * 推断单个聊天的父聊天 ID（兼容列表元数据、.jsonl 首行提取的 mainChat 及各类分支/副本命名）
 */
export function inferParentChatId(chat, idsInList, filesCacheMap = null) {
  const id = String(chat?.file_name || '').replace(/\.jsonl?$/i, '').trim();

  const metaMc = chat?.chat_metadata?.main_chat || (id && filesCacheMap?.[id]?.mainChat);
  if (metaMc) {
    const mc = String(metaMc).replace(/\.jsonl?$/i, '').trim();
    if (mc && mc !== id) return mc;
  }

  if (!id || !idsInList) return null;

  let m = id.match(/^(.+?)\s*[-_]\s*(?:Checkpoint|Branch)\s*#\d+.*$/i);
  if (m && idsInList.has(m[1])) return m[1];

  m = id.match(/^(?:Checkpoint|Branch)\s*#\d+\s*[-_]\s*(.+)$/i);
  if (m && idsInList.has(m[1])) return m[1];

  m = id.match(/^(.+?)(?:\s*\(\d+\)|\s*（\d+）|\s*[-_]\s*(?:副本|备份|分支|copy|backup)(?:\s*\d*)?)$/i);
  if (m && idsInList.has(m[1])) return m[1];

  return null;
}

/**
 * 元数据级分支家族去重（用于「超大保底存档跨分支去重」及「已从磁盘删除的存档账本去重」）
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
