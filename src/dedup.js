// 分支与楼层去重算法核心模块
// 1. 高速 53 位安全整数哈希 (cyrb53)，不在内存驻留聊天正文，彻底避免大档 OOM
// 2. 正文标签清洗 + CJK/英文词数统计合并单趟扫描（带纯文本短路提速）
// 3. 分支血缘识别（兼容 chat_metadata.main_chat、已删根存档兄弟分支、ST 时间戳分支命名规则及前序消息血缘指纹）
// 4. 楼层去重指纹（支持跨分支公共前置楼层去重 + 同对话重复楼层去重，内置极短句时间戳防误伤保护）

import { parseTimeFromFilename } from './date-utils.js';

/**
 * 高速 53-bit 字符串哈希，返回安全整数 Number（仅占 8 Bytes）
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
 * 清洗消息中的思维链/元数据/HTML 标签，并统计有效字数
 * 内置无标签快速短路：纯文本消息跳过 6 个重型正则，大幅降低主线程 CPU 负载
 */
export function cleanAndCountMessage(rawMessage) {
  if (!rawMessage || typeof rawMessage !== 'string') {
    return { words: 0, cleaned: '' };
  }

  let text = rawMessage;

  // 仅当包含 '<' 或 '[' 时才运行标签剥离正则
  if (text.indexOf('<') !== -1 || text.indexOf('[') !== -1) {
    try {
      if (text.indexOf('[') !== -1) {
        text = text.replace(/\[finire\]/gi, '');
      }
      if (text.indexOf('<') !== -1) {
        text = text.replace(/<(think|thinking)>[\s\S]*?(<\/\1>|$)/gi, '');
        text = text.replace(/<(finish|disclaimer)>[\s\S]*?(<\/\1>|$)/gi, '');
        if (text.indexOf('<!--') !== -1) {
          text = text.replace(/<!--[\s\S]*?-->/g, '');
        }
        text = text.replace(/<(DH|FH)_[^>]*>/gi, '');
        text = text.replace(/<p style[^>]*>/gi, '');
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
 * 计算单条楼层消息的 53-bit 去重指纹
 * - 跨分支公共前置楼层 & 同对话重复刷楼均可精准识别
 * - 极短句防误伤保护：当去空白后有效正文 <= 6 个字符（如“嗯”“好”“继续”）且非第 0 楼开场白时，
 *   将分钟级时间戳纳入指纹，保证不同时间正常发送的日常短句不被误删，而同时间复制/刷出的副本仍被去重。
 */
export function computeMessageFloorHash(isUser, cleanedText, timestampMs = 0, floorIdx = 0) {
  const norm = String(cleanedText || '').replace(/\s+/g, ' ').trim();
  const rolePrefix = isUser ? 'U' : 'C';

  if (floorIdx > 0 && norm.length <= 6) {
    const minuteBucket = timestampMs > 0 ? Math.floor(timestampMs / 60000) : `idx:${floorIdx}`;
    return hash53(`${rolePrefix}|S|${minuteBucket}|${norm}`);
  }
  return hash53(`${rolePrefix}|L|${norm}`);
}

/**
 * 计算聊天存档的前序互动血缘指纹（跳过固定第 0 楼开场白，取前 1~3 条实际互动消息）
 * 用于在 TauriTavern 后端未返回 chat_metadata.main_chat 且用户重命名了分支文件时，依然能识别同源分支
 */
export function computeBranchLineageHash(floorHashes) {
  if (!Array.isArray(floorHashes) || floorHashes.length < 2) return '';
  // 取第 1~3 楼（跳过第 0 楼角色固定开场白，因为同一角色所有新开聊天的第 0 楼开场白本身就相同）
  const sample = floorHashes.slice(1, 4);
  if (sample.length === 0) return '';
  return String(hash53(sample.join(':')));
}

/**
 * 判断存档名是否为 SillyTavern 自动生成的标准 Branch / Checkpoint 分支文件名
 * 例如：
 * - "角色名 - 2026-12-13@23h45m21s881ms - Branch #1"
 * - "Branch #2 - 2026-12-13@23h45m21s881ms"
 * - "父存档名 - Checkpoint #3"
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
 * 推断单个聊天的父聊天 ID（基于 metadata.main_chat 或文件名命名模式）
 */
export function inferParentChatId(chat, idsInList) {
  const meta = chat?.chat_metadata;
  if (meta && typeof meta === 'object' && meta.main_chat) {
    const mc = String(meta.main_chat).replace(/\.jsonl?$/i, '').trim();
    if (mc) return mc;
  }

  const id = String(chat?.file_name || '').replace(/\.jsonl?$/i, '').trim();
  if (!id || !idsInList) return null;

  // 1. 标准 ST 检查点/分支后缀: "父名 - Checkpoint #n" / "父名 - Branch #n"
  let m = id.match(/^(.+?)\s*-\s*(?:Checkpoint|Branch)\s*#\d+.*$/i);
  if (m && idsInList.has(m[1])) return m[1];

  // 2. 旧版前缀: "Checkpoint #n - 父名" / "Branch #n - 父名"
  m = id.match(/^(?:Checkpoint|Branch)\s*#\d+\s*-\s*(.+)$/i);
  if (m && idsInList.has(m[1])) return m[1];

  // 3. 常见副本后缀: "父名 (1)" / "父名 - 副本" / "父名_copy"
  m = id.match(/^(.+?)(?:\s*\(\d+\)|\s*（\d+）|\s*-\s*副本|\s*[_-]\s*copy(?:\s*\d*)?)$/i);
  if (m && idsInList.has(m[1])) return m[1];

  return null;
}

/**
 * 对角色聊天列表执行「重复分支去重」：
 * - 第一层：沿父链（metadata.main_chat / 文件名推断）追根归并同一家族（即便原根档已删，同源兄弟分支仍归并）
 * - 第二层：若后端列表未返回 main_chat 且文件名为 ST 新时间戳格式（"角色 - 新时间 - Branch #1"），
 *   自动关联到创建不晚于该分支时间的最近非分支主线档
 * - 第三层：若提供了文件缓存快照 (filesCacheMap)，利用前序互动血缘指纹 (headHash) 将改过名的同源分支一并归并
 * - 家族代表选举：每个家族仅保留楼层数 (chat_items) 最高的一份（同楼数优先根聊天，结果稳定）
 */
export function filterDuplicateBranchChats(chats, filesCacheMap = null) {
  if (!Array.isArray(chats) || chats.length <= 1) return chats || [];

  const byId = new Map();
  for (const c of chats) {
    const id = String(c?.file_name || '').replace(/\.jsonl?$/i, '').trim();
    if (id) byId.set(id, c);
  }
  const allIds = new Set(byId.keys());

  // 预提取所有非分支主线存档的时间戳，供无 main_chat 的时间戳型 "Branch #N" 找回最近父主线
  const nonBranchRoots = [];
  for (const [id] of byId.entries()) {
    if (!isExplicitBranchFileName(id)) {
      const ts = parseTimeFromFilename(id)?.dateObject?.getTime() ?? null;
      nonBranchRoots.push({ id, ts });
    }
  }
  nonBranchRoots.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));

  // 1. 父链追根
  function rootOf(id) {
    let cur = id;
    const seen = new Set();
    while (!seen.has(cur)) {
      seen.add(cur);
      const chatObj = byId.get(cur);
      if (!chatObj) return cur;
      const pid = inferParentChatId(chatObj, allIds);
      if (!pid) break;
      // 即便父根存档已被删除不在 byId 中，依然返回 pid 使同父兄弟分支归为同一家族
      if (!byId.has(pid)) return pid;
      cur = pid;
    }

    // 若未携带 main_chat、也无 headHash 缓存，但文件名明确是 ST 自动生成的 Branch # / Checkpoint #
    const hasHeadHash = Boolean(filesCacheMap && filesCacheMap[cur]?.headHash);
    if (cur === id && !hasHeadHash && isExplicitBranchFileName(cur)) {
      if (nonBranchRoots.length === 1) {
        return nonBranchRoots[0].id;
      }
      if (nonBranchRoots.length > 1) {
        const branchTs = parseTimeFromFilename(cur)?.dateObject?.getTime() ?? null;
        if (branchTs !== null) {
          let candidate = null;
          for (const r of nonBranchRoots) {
            if (r.ts !== null && r.ts <= branchTs + 60000) {
              candidate = r.id;
            }
          }
          if (candidate) return candidate;
        }
        return nonBranchRoots[0].id;
      }
      // 若原主线已被删光只剩多个孤儿 Branch #，归并到共享孤儿分支家族
      return '__orphan_branch_root__';
    }

    return cur;
  }

  // 2. 结合 headHash 血缘指纹合并同源改名分支（并查集思想映射到统一 familyKey）
  const headHashOwner = new Map();
  const familyOfId = new Map();

  for (const id of byId.keys()) {
    const treeRoot = rootOf(id);
    let familyKey = `root:${treeRoot}`;

    if (filesCacheMap && typeof filesCacheMap === 'object') {
      const rootHead = filesCacheMap[treeRoot]?.headHash || filesCacheMap[id]?.headHash;
      if (rootHead) {
        if (headHashOwner.has(rootHead)) {
          familyKey = headHashOwner.get(rootHead);
        } else {
          headHashOwner.set(rootHead, familyKey);
        }
      }
    }
    familyOfId.set(id, familyKey);
  }

  // 3. 每个家族选出楼层最高的一份代表
  const bestByFamily = new Map();
  for (const [id, c] of byId.entries()) {
    const fam = familyOfId.get(id);
    const items = parseInt(c.chat_items, 10) || 0;
    const isTreeRoot = !isExplicitBranchFileName(id) && rootOf(id) === id;
    const prev = bestByFamily.get(fam);
    if (
      !prev ||
      items > prev.items ||
      (items === prev.items && isTreeRoot && !prev.isTreeRoot)
    ) {
      bestByFamily.set(fam, { id, items, isTreeRoot });
    }
  }

  const keepIds = new Set();
  for (const v of bestByFamily.values()) keepIds.add(v.id);

  return chats.filter(c => keepIds.has(String(c?.file_name || '').replace(/\.jsonl?$/i, '').trim()));
}
