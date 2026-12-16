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

function buildSafeLocalDate(year, monthIdx, day, hour = 0, minute = 0, second = 0, ms = 0) {
  if (
    !Number.isFinite(year) || year < 1970 || year > 9999 ||
    !Number.isFinite(monthIdx) || monthIdx < 0 || monthIdx > 11 ||
    !Number.isFinite(day) || day < 1 || day > 31 ||
    !Number.isFinite(hour) || hour < 0 || hour > 23 ||
    !Number.isFinite(minute) || minute < 0 || minute > 59 ||
    !Number.isFinite(second) || second < 0 || second > 59
  ) {
    return null;
  }
  const safeMs = Number.isFinite(ms) ? Math.max(0, Math.min(999, Math.floor(ms))) : 0;
  const d = new Date(year, monthIdx, day, hour, minute, second, safeMs);
  if (!Number.isFinite(d.getTime()) || d.getFullYear() !== year || d.getMonth() !== monthIdx || d.getDate() !== day) {
    return null;
  }
  return d;
}

function apply12HourMeridiem(hour, rawMeridiem) {
  if (!rawMeridiem) return hour;
  const m = String(rawMeridiem).toLowerCase().replace(/\./g, '').trim();
  if (m === 'pm' || m === '下午' || m === '傍晚' || m === '晚上' || m === '深夜') {
    return hour < 12 ? hour + 12 : hour;
  }
  if (m === '中午') {
    return (hour >= 1 && hour <= 10) ? hour + 12 : hour;
  }
  if (m === 'am' || m === '凌晨' || m === '早上' || m === '清晨' || m === '上午') {
    return hour === 12 ? 0 : hour;
  }
  return hour;
}

/**
 * 解析 SillyTavern / TauriTavern 各类历史与现代消息 send_date 格式：
 * 1. 纯数字时间戳（兼容 10 位秒、13 位毫秒、16 位微秒及浮点数字串）
 * 2. 全系列 @ 人性化时间戳（兼容 @ 前后有无空格、单双数月日时分秒、带或不带 ms）:
 *    "2024-7-12 @14h 30m 20s 123ms" / "2026-12-13@23h45m21s881ms" / "2025-05-01 @ 14h 30m 20s"
 * 3. 英文格式（兼容星期前缀、1st/2nd/3rd/4th 序数词、年份逗号、a.m./p.m.、Day Month Year）:
 *    "January 15, 2026 3:45pm" / "April 30th, 2024 8:35 PM" / "27 Aug 2026, 03:50 am"
 * 4. 中文日期时间格式:
 *    "2025年5月1日 14:30" / "2025年5月1日 下午2:35:10" / "2025年5月1日 晚上8点30分"
 * 5. 标准 ISO 8601（保留原时区偏移）与本地冒号/斜杠日期时间及美式 M/D/YYYY 格式
 */
export function parseTavernDate(v) {
  if (v == null || v === '') return null;
  if (v instanceof Date) {
    return Number.isFinite(v.getTime()) ? v : null;
  }

  if (typeof v === 'number') {
    if (!Number.isFinite(v) || v <= 0) return null;
    let ms = v;
    if (ms < 1e11) ms *= 1000;
    else if (ms > 1e15) ms = Math.floor(ms / 1000);
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d : null;
  }

  if (typeof v !== 'string') return null;
  const raw = v.replace(/[\u200B-\u200F\uFEFF]/g, '').trim();
  if (!raw) return null;

  // 1. 纯数字时间戳字符串（含小数秒如 "1736927100.123"）
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const num = Number(raw);
    if (!Number.isFinite(num) || num <= 0) return null;
    let ms = num;
    if (ms < 1e11) ms = Math.round(ms * 1000);
    else if (ms > 1e15) ms = Math.floor(ms / 1000);
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d : null;
  }

  // 2. SillyTavern / TauriTavern 全系列 @ 时间戳（按本地时间还原真实聊天日期，兼容 @ 两侧任意空格及尾部 ms）
  const atMatch = raw.match(
    /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})\s*@\s*(\d{1,2})\s*h\s*(\d{1,2})\s*m(?:\s*(\d{1,2})\s*s?)?(?:\s*(\d{1,4})\s*ms)?$/i
  );
  if (atMatch) {
    const [, y, mo, day, h, mi, sec, ms] = atMatch;
    return buildSafeLocalDate(+y, +mo - 1, +day, +h, +mi, +(sec || 0), +(ms || 0));
  }

  // 3. 标准带时区 ISO 8601 字符串（含 Z 或 ±HH:MM 偏移，交由原生 Date 精确换算到本地时区）
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const isoDate = new Date(raw);
    return Number.isFinite(isoDate.getTime()) ? isoDate : null;
  }

  // 4. 英文月份格式（剥离星期前缀与 1st/2nd/3rd/4th 序数后缀）
  if (/[A-Za-z]{3}/.test(raw)) {
    const cleanedEng = raw
      .replace(/^(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)[.,]?\s+/i, '')
      .replace(/\b(\d{1,2})(?:st|nd|rd|th)\b/gi, '$1')
      .replace(/\b([ap])\.m\.?/gi, '$1m')
      .trim();

    // 4a. "Month Day, Year [at] HH:MM[:SS][.ms] [am/pm]"
    const engMDY = cleanedEng.match(
      /^([A-Za-z]+)\.?\s+(\d{1,2})(?:,\s*|\s+)(\d{4})(?:,?\s+(?:at\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,4}))?\s*(am|pm)?)?$/i
    );
    if (engMDY) {
      const monthIdx = MONTH_MAP[engMDY[1].toLowerCase()];
      if (monthIdx !== undefined) {
        const day = +engMDY[2];
        const year = +engMDY[3];
        const hour = engMDY[4] !== undefined ? apply12HourMeridiem(+engMDY[4], engMDY[8]) : 0;
        const minute = +(engMDY[5] || 0);
        const second = +(engMDY[6] || 0);
        const ms = +(engMDY[7] || 0);
        return buildSafeLocalDate(year, monthIdx, day, hour, minute, second, ms);
      }
    }

    // 4b. "Day Month Year [at] HH:MM[:SS][.ms] [am/pm]"
    const engDMY = cleanedEng.match(
      /^(\d{1,2})\s+([A-Za-z]+)\.?(?:,\s*|\s+)(\d{4})(?:,?\s+(?:at\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.(\d{1,4}))?\s*(am|pm)?)?$/i
    );
    if (engDMY) {
      const monthIdx = MONTH_MAP[engDMY[2].toLowerCase()];
      if (monthIdx !== undefined) {
        const day = +engDMY[1];
        const year = +engDMY[3];
        const hour = engDMY[4] !== undefined ? apply12HourMeridiem(+engDMY[4], engDMY[8]) : 0;
        const minute = +(engDMY[5] || 0);
        const second = +(engDMY[6] || 0);
        const ms = +(engDMY[7] || 0);
        return buildSafeLocalDate(year, monthIdx, day, hour, minute, second, ms);
      }
    }
  }

  // 5. 中文 / CJK 日期时间格式（如 "2025年5月1日 下午2:35:10" / "2025-5-1 晚上8点30分" / "2025年5月1日"）
  if (/[年月日点时分秒]|凌晨|早上|清晨|上午|中午|下午|傍晚|晚上|深夜/.test(raw)) {
    const cnMatch = raw.match(
      /^(\d{4})\s*(?:年|[-/.])\s*(\d{1,2})\s*(?:月|[-/.])\s*(\d{1,2})\s*日?(?:\s*(?:\([^)]*\)|（[^）]*）|周[一二三四五六日天]|星期[一二三四五六日天]))?(?:\s*(凌晨|早上|清晨|上午|中午|下午|傍晚|晚上|深夜))?\s*(?:(\d{1,2})\s*(?:[:：点时])\s*(\d{1,2})\s*分?(?:\s*[:：]\s*(\d{1,2})|\s*(\d{1,2})\s*秒)?(?:\s*(凌晨|早上|清晨|上午|中午|下午|傍晚|晚上|深夜|am|pm))?)?$/i
    );
    if (cnMatch) {
      const year = +cnMatch[1];
      const monthIdx = +cnMatch[2] - 1;
      const day = +cnMatch[3];
      const period = cnMatch[4] || cnMatch[9] || '';
      const rawHour = cnMatch[5] !== undefined ? +cnMatch[5] : 0;
      const hour = apply12HourMeridiem(rawHour, period);
      const minute = +(cnMatch[6] || 0);
      const second = +(cnMatch[7] || cnMatch[8] || 0);
      return buildSafeLocalDate(year, monthIdx, day, hour, minute, second, 0);
    }
  }

  // 6. 标准本地 YYYY[-/.]M[-/.]D [T @] HH:mm(:ss)(.ms) [am/pm] 或纯日期 YYYY-M-D
  const normalized = raw
    .replace(/(\d{1,2})\s*h\s*(\d{1,2})\s*m(?:\s*(\d{1,2})\s*s)?(?:\s*(\d{1,4})\s*ms)?/i, (_, hh, mm, ss, mss) => {
      const base = `${hh}:${mm}:${ss || '00'}`;
      return mss ? `${base}.${mss}` : base;
    })
    .replace(/\b([ap])\.m\.?/gi, '$1m')
    .replace(/(\d)(am|pm)$/i, '$1 $2');

  const localYMD = normalized.match(
    /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T @,]+(\d{1,2})[：:](\d{1,2})(?:[：:](\d{1,2}))?(?:[：:.](\d{1,4}))?\s*(am|pm)?)?$/i
  );
  if (localYMD) {
    const [, y, mo, day, h, mi, sec, ms, ampm] = localYMD;
    const hour = h !== undefined ? apply12HourMeridiem(+h, ampm) : 0;
    return buildSafeLocalDate(+y, +mo - 1, +day, hour, +(mi || 0), +(sec || 0), +(ms || 0));
  }

  // 7. 美式斜杠日期 "M/D/YYYY, h:mm:ss AM/PM"
  const usMDY = normalized.match(
    /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:,?\s+(\d{1,2})[：:](\d{2})(?:[：:](\d{2}))?\s*(am|pm)?)?$/i
  );
  if (usMDY && +usMDY[1] >= 1 && +usMDY[1] <= 12) {
    const [, mo, day, y, h, mi, sec, ampm] = usMDY;
    const hour = h !== undefined ? apply12HourMeridiem(+h, ampm) : 0;
    return buildSafeLocalDate(+y, +mo - 1, +day, hour, +(mi || 0), +(sec || 0), 0);
  }

  // 8. 原生兜底解析
  const fallback = new Date(normalized);
  return Number.isFinite(fallback.getTime()) ? fallback : null;
}

/**
 * 从酒馆聊天存档文件名中提取创建时间（兼容新旧单双数位、空格 @、以及英文日期命名存档）
 * 例如:
 * - "Alice - 2025-05-01@14h30m20s.jsonl"
 * - "2026-8-27 @03h 50m 12s 450ms.jsonl"
 * - "Aug 27, 2026 3:50 AM.jsonl"
 */
export function parseTimeFromFilename(filename) {
  if (!filename) return null;
  const cleanName = String(filename).replace(/\.jsonl?$/i, '').trim();

  const match = cleanName.match(
    /(\d{4})-(\d{1,2})-(\d{1,2})\s*@\s*(\d{1,2})\s*h\s*(\d{1,2})\s*m(?:\s*(\d{1,2})\s*s)?(?:\s*(\d{1,4})\s*ms)?/i
  );
  if (match) {
    const [, y, mo, day, h, mi, sec, ms] = match;
    const pad = n => String(n).padStart(2, '0');
    const dateStr = `${y}-${pad(mo)}-${pad(day)}`;
    const hh = pad(h);
    const mm = pad(mi);
    const ss = pad(sec || 0);
    const totalSeconds = parseInt(hh, 10) * 3600 + parseInt(mm, 10) * 60 + parseInt(ss, 10);
    const dateObject = buildSafeLocalDate(+y, +mo - 1, +day, +h, +mi, +(sec || 0), +(ms || 0));
    return {
      date: dateStr,
      time: `${hh}:${mm}:${ss}`,
      fullDateTime: `${dateStr} ${hh}:${mm}:${ss}`,
      totalSeconds,
      dateObject,
    };
  }

  // 兼容英文月份风格存档名（如 "Aug 27, 2026 3:50 AM" 或 "Branch #1 - Aug 27, 2026 3:50 AM"）
  const engSub = cleanName.match(
    /([A-Za-z]{3,9}\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}(?:,?\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:am|pm))?)/i
  );
  if (engSub) {
    const dt = parseTavernDate(engSub[1]);
    if (dt) {
      const dateStr = toDayKey(dt);
      const hh = String(dt.getHours()).padStart(2, '0');
      const mm = String(dt.getMinutes()).padStart(2, '0');
      const ss = String(dt.getSeconds()).padStart(2, '0');
      return {
        date: dateStr,
        time: `${hh}:${mm}:${ss}`,
        fullDateTime: `${dateStr} ${hh}:${mm}:${ss}`,
        totalSeconds: dt.getHours() * 3600 + dt.getMinutes() * 60 + dt.getSeconds(),
        dateObject: dt,
      };
    }
  }

  return null;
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
  if (val === null || val === undefined || val === '') return '';
  if (typeof val === 'number') {
    if (!Number.isFinite(val) || val < 0) return '';
    if (val <= 2359) {
      const h = Math.floor(val / 100);
      const m = val % 100;
      if (h > 23 || m > 59) return '';
      return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
    }
    if (val < 1e9) return '';
  }
  const d = val instanceof Date ? val : new Date(val);
  if (!Number.isFinite(d.getTime())) return '';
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
