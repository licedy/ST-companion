// 融合陪伴助手与酒馆日历的全格式日期、时间戳及容量格式化工具

const MONTH_MAP = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

/**
 * 解析 SillyTavern / TauriTavern 各类历史消息 send_date 格式：
 * 1. 英文格式: "January 15, 2026 3:45pm" / "Jan 15, 2026 03:45 pm"
 * 2. 纯数字毫秒时间戳: 1736927100000 / "1736927100000"
 * 3. 旧版 ST UTC 人性化时间戳: "2025-05-01 @ 14h 30m 20s 123ms"
 * 4. 标准/中文冒号日期: "2025-05-01 14:30:20" / "2025-05-01@14h30m20s"
 * 5. 标准 ISO 字符串与 Date 实例
 */
export function parseTavernDate(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) {
    return Number.isFinite(v.getTime()) ? v : null;
  }

  if (typeof v === 'number' || (typeof v === 'string' && /^\d+$/.test(v.trim()))) {
    const num = Number(v);
    // 兼容秒级时间戳（10位）与毫秒级（13位）
    const ms = num > 0 && num < 10000000000 ? num * 1000 : num;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d : null;
  }

  if (typeof v !== 'string') return null;
  const raw = v.trim();
  if (!raw) return null;

  // 1. 英文月份格式 "Month Day, Year HH:MM am/pm"
  const eng = raw.match(/^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (eng) {
    const monthIdx = MONTH_MAP[eng[1].toLowerCase()];
    if (monthIdx !== undefined) {
      const day = Number(eng[2]);
      const year = Number(eng[3]);
      let hour = Number(eng[4]);
      const minute = Number(eng[5]);
      const second = Number(eng[6] || 0);
      const ampm = eng[7] ? eng[7].toLowerCase() : '';
      if (ampm === 'pm' && hour < 12) hour += 12;
      else if (ampm === 'am' && hour === 12) hour = 0;
      const d = new Date(year, monthIdx, day, hour, minute, second);
      return Number.isFinite(d.getTime()) ? d : null;
    }
  }

  // 2. 旧版 ST 带空格 @ 的 UTC 时间戳: "2025-05-01 @ 14h 30m 20s 123ms"
  const legacyUtc = raw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})\s+@\s+(\d{1,2})h\s*(\d{1,2})m\s*(\d{1,2})s(?:\s*(\d{1,3})ms)?$/i);
  if (legacyUtc) {
    const [, y, mo, day, h, mi, sec, ms] = legacyUtc;
    const d = new Date(Date.UTC(+y, +mo - 1, +day, +h, +mi, +sec, +(ms || 0)));
    if (+mo >= 1 && +mo <= 12 && +day >= 1 && d.getUTCDate() === +day && +h < 24 && +mi < 60 && +sec < 60) {
      return d;
    }
    return null;
  }

  // 3. 文件名风格或紧凑格式: "2025-05-01@14h30m20s" 或 "2025-05-01 14:30:20"
  const normalized = raw
    .replace(/(\d{1,2})h(\d{1,2})m(\d{1,2})s/i, '$1:$2:$3')
    .replace(/(\d)(am|pm)$/i, '$1 $2');

  const localMatch = normalized.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[T @]+(\d{1,2})[：:](\d{1,2})(?:[：:](\d{1,2}))?(?:[：:.](\d+))?$/);
  if (localMatch) {
    const [, y, mo, day, h, mi, sec, ms] = localMatch;
    const d = new Date(+y, +mo - 1, +day, +h, +mi, +(sec || 0), +(ms || 0));
    return Number.isFinite(d.getTime()) ? d : null;
  }

  // 4. 兜底原生解析
  const fallback = new Date(normalized);
  return Number.isFinite(fallback.getTime()) ? fallback : null;
}

/**
 * 从酒馆聊天存档文件名中提取创建时间
 * 例如: "Alice - 2025-05-01@14h30m20s.jsonl"
 */
export function parseTimeFromFilename(filename) {
  if (!filename) return null;
  const match = String(filename).match(/(\d{4}-\d{2}-\d{2})@(\d{2})h(\d{2})m(\d{2})s/);
  if (!match) return null;
  const [, dateStr, hours, minutes, seconds] = match;
  const totalSeconds = parseInt(hours, 10) * 3600 + parseInt(minutes, 10) * 60 + parseInt(seconds, 10);
  const dateObject = new Date(`${dateStr}T${hours}:${minutes}:${seconds}`);
  return {
    date: dateStr,
    time: `${hours}:${minutes}:${seconds}`,
    fullDateTime: `${dateStr} ${hours}:${minutes}:${seconds}`,
    totalSeconds,
    dateObject: Number.isFinite(dateObject.getTime()) ? dateObject : null,
  };
}

/**
 * 本地时区日期键 "YYYY-MM-DD"
 */
export function toDayKey(date) {
  const d = date instanceof Date ? date : parseTavernDate(date);
  if (!d) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 将 Date 转为紧凑整数 HHMM（如 09:35 -> 935）
 */
export function toHHMM(date) {
  return date.getHours() * 100 + date.getMinutes();
}

/**
 * 将紧凑整数 HHMM 或毫秒时间戳格式化为 "HH:mm"
 */
export function formatHHMM(val) {
  if (typeof val === 'number' && val <= 2400 && val >= 0) {
    const h = Math.floor(val / 100);
    const m = val % 100;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }
  const d = new Date(val);
  if (!Number.isFinite(d.getTime())) return '--:--';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/**
 * 面板展示用中文日期格式: "2026年5月1日 14点30分"
 */
export function formatDateTimeCN(dateInput) {
  if (!dateInput) return '未知时间';
  const d = dateInput instanceof Date ? dateInput : parseTavernDate(dateInput);
  if (!d || !Number.isFinite(d.getTime())) return '未知时间';
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 ${d.getHours()}点${d.getMinutes()}分`;
}

/**
 * 计算陪伴天数（按自然日 UTC 对齐，包含初遇当天 = +1）
 */
export function calcCompanionshipDays(firstTimeInput, now = new Date()) {
  if (!firstTimeInput) return 0;
  const firstDate = firstTimeInput instanceof Date ? firstTimeInput : parseTavernDate(firstTimeInput);
  if (!firstDate || !Number.isFinite(firstDate.getTime())) return 0;
  const utcNow = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate());
  const utcFirst = Date.UTC(firstDate.getFullYear(), firstDate.getMonth(), firstDate.getDate());
  const diffMs = Math.max(0, utcNow - utcFirst);
  return Math.floor(diffMs / (1000 * 60 * 60 * 24)) + 1;
}

/**
 * 解析酒馆返回的 file_size 字符串（如 "12.5 KB", "1.4 MB"）为字节数
 */
export function parseFileSizeToBytes(fileSize) {
  if (typeof fileSize === 'number') return Number.isFinite(fileSize) ? fileSize : 0;
  const s = String(fileSize || '').trim();
  if (!s) return 0;
  const gb = s.match(/([\d.]+)\s*GB/i);
  if (gb) return parseFloat(gb[1]) * 1024 * 1024 * 1024;
  const mb = s.match(/([\d.]+)\s*MB/i);
  if (mb) return parseFloat(mb[1]) * 1024 * 1024;
  const kb = s.match(/([\d.]+)\s*KB/i);
  if (kb) return parseFloat(kb[1]) * 1024;
  const b = s.match(/([\d.]+)\s*B/i);
  if (b) return parseFloat(b[1]);
  const n = parseFloat(s);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 字节数格式化为 B / KB / MB
 */
export function formatBytes(bytes) {
  if (bytes === undefined || bytes === null || !Number.isFinite(bytes) || bytes < 0) return '--';
  if (bytes === 0) return '0 B';
  const kb = bytes / 1024;
  const mb = kb / 1024;
  if (mb >= 1) return `${mb.toFixed(2)} MB`;
  if (kb >= 1) return `${kb.toFixed(2)} KB`;
  return `${Math.round(bytes)} B`;
}

/**
 * 青纹信笺古风卡片专用：阿拉伯数字转中文数字
 */
export function toChineseNumber(num) {
  num = Math.max(0, Math.floor(Number(num) || 0));
  if (num === 0) return '零';
  const numChars = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
  if (num < 10) return numChars[num];
  if (num < 100) {
    const tens = Math.floor(num / 10);
    const ones = num % 10;
    let res = tens === 1 ? '十' : `${numChars[tens]}十`;
    if (ones > 0) res += numChars[ones];
    return res;
  }
  if (num >= 10000) {
    const wan = Math.floor(num / 10000);
    const qian = Math.floor((num % 10000) / 1000);
    let res = `${toChineseNumber(wan)}万`;
    if (qian > 0) res += `${numChars[qian]}千`;
    return res;
  }
  if (num >= 1000) {
    const qian = Math.floor(num / 1000);
    const bai = Math.floor((num % 1000) / 100);
    let res = `${numChars[qian]}千`;
    if (bai > 0) res += `${numChars[bai]}百`;
    return res;
  }
  const bai = Math.floor(num / 100);
  const shi = Math.floor((num % 100) / 10);
  let res = `${numChars[bai]}百`;
  if (shi > 0) res += `${numChars[shi]}十`;
  return res;
}

/**
 * 青纹信笺古风卡片专用：回忆大小中文转换
 */
export function formatAncientSize(sizeStr) {
  if (!sizeStr || sizeStr === '--') return '未知';
  const match = String(sizeStr).match(/^([\d.]+)\s*(\w+)$/i);
  if (!match) return sizeStr;
  const val = parseFloat(match[1]);
  const unit = match[2].toUpperCase();
  if (unit === 'MB') {
    if (val < 1) return '不到一兆';
    return `${toChineseNumber(Math.floor(val))}兆余`;
  }
  if (unit === 'GB') {
    return `${toChineseNumber(Math.floor(val * 1024))}兆余`;
  }
  if (unit === 'KB') {
    if (val >= 1000) return `${toChineseNumber(Math.floor(val / 1000))}兆余`;
    return `${toChineseNumber(Math.floor(val))}千字节余`;
  }
  return `${toChineseNumber(Math.floor(val))}字节`;
}

/**
 * HTML 安全转义（防角色名/存档名 XSS）
 */
export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, ch => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[ch]));
}
