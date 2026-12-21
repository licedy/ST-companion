// 陪伴助手全局常量、默认配置与文案库

export const EXTENSION_KEY = 'companion_assistant';
export const LEGACY_EXTENSION_KEY = 'chat-companion-stats';
export const PLUGIN_DISPLAY_NAME = '陪伴助手';
export const PLUGIN_VERSION = '2.3.1';

export const BACKUP_TYPE = 'companion-assistant-backup';
export const LEGACY_BACKUP_TYPE = 'chat-companion-stats-backup';

// 2015-01-01，早于酒馆诞生的时间戳视为异常脏数据
export const MIN_VALID_TIMESTAMP = 1420070400000;

// 统计与去重缓存结构版本号（v5：完整纳入酒馆 is_system:true 隐藏历史对话楼层，自动重算旧缓存）
export const CACHE_SCHEMA_VER = 5;

export const DEFAULT_SETTINGS = {
  // 全局唯一去重开关（开启后：跨分支复制楼层与同楼多次重Roll均只计 1 次真实互动，不同支线新聊剧情完整保留）
  dedupEnabled: true,
  dedupBranches: true,
  dedupFloors: true,

  // 存档与入口配置
  showDeletedChats: false,      // 统计已删除的聊天记录
  showQuickCalendarBtn: true,   // 在输入框旁扩展快捷菜单显示「陪伴日历」
  dailyGreetingEnabled: true,   // 每天首次打开酒馆时弹出轻量问候浮卡

  // 卡片样式与配色偏好（存入 extension_settings 实现电脑/手机跨端同步）
  shareStyle: 'modern-light',
  styleColors: {
    pocketSticker: 'blue',
    y2k: 'purple',
    spaceTime: '#ffffff',
    indexTag: '#000000',
  },
  shareChecks: {
    start: true,
    messages: true,
    words: true,
    days: true,
    size: true,
    userAvatar: true,
  },
};

export const FONT_URLS = [
  'https://fontsapi.zeoseven.com/19/main/result.css',
  'https://fontsapi.zeoseven.com/157/main/result.css',
  'https://fontsapi.zeoseven.com/101/main/result.css',
  'https://fontsapi.zeoseven.com/494/main/result.css',
  'https://fontsapi.zeoseven.com/383/main/result.css',
  'https://fontsapi.zeoseven.com/281/main/result.css',
  'https://fontsapi.zeoseven.com/18/main/result.css',
  'https://fontsapi.zeoseven.com/379/main/result.css',
  'https://fonts.googleapis.com/css2?family=Long+Cang&display=swap',
  'https://fonts.googleapis.com/css2?family=Gajraj+One&display=swap',
];

export const PRELOAD_FONT_FAMILIES = [
  'Cubic 11',
  'PING FANG GONG ZI TI',
  'MaoKenTangYuan (beta)',
  'Xiaolai',
  'Unbounded Sans',
  'Gajraj One',
  'TW-Sung',
];

export const PRELOADER_SAMPLE_TEXT = '0123456789. 初遇时间聊天对话相伴天数聊天字数回忆大小条天字MB陪伴助手';

export const BOND_TEXT_LIBRARY = {
  cooling: [
    '最近好像安静了一点',
    '节奏慢了下来',
    '没有前阵子那么频繁了',
    '像是暂时停在了某一页',
    '好像暂时走散在不同的段落里',
    '这段时间有点安静',
    '这段时间少了一些回应',
  ],
  shortBurst: [
    '一开始就聊得很密',
    '刚开始就聊得停不下来',
    '刚靠近就有点停不住',
    '像是忽然打开了话匣子',
    '短时间里留下了很多记录',
    '刚遇见不久，却已经聊了不少',
    '热度来得很快',
  ],
  veryHighPeak: [
    '那天几乎停不下来',
    '有一天聊得特别尽兴',
    '那一阵子像是完全沉进去',
    '某一天留下了很重的一笔',
    '曾经有过一段特别靠近的时候',
    '那一页写得格外长',
    '有过一次很密集的靠近',
  ],
  strongStreak: [
    '最近几乎每天都有延续',
    '一直在往下延续，没有停',
    '像是每天都会翻到同一页',
    '几乎每天都没有断开',
    '已经连续好几天接上了',
    '慢慢变成了一种习惯',
    '这段时间一直没有断掉',
    '慢慢变成了习惯的一部分',
    '频率稳定得有点让人在意',
  ],
  longGentle: [
    '一直慢慢留在这里',
    '时间在一点点累积',
    '时间在悄悄往前走',
    '不算热烈，但一直有痕迹',
    '像一条很长但安静的线',
    '像是放在角落里的旧书签',
    '节奏很轻，却没有完全散开',
    '像是被放在心里的某个位置',
  ],
  deepBond: [
    '已经留下很多痕迹了',
    '不再只是随便的一段记录',
    '已经留下很深的痕迹了',
    '不只是随便聊聊的程度',
    '像是被认真写下的一部分',
    '这段记录变得有点重了',
    '这段关系已经有重量了',
    '像是慢慢绑定在一起了',
    '已经积累出很明显的分量',
    '这段联系，好像不会轻易消失了',
    '像是写了很久的一段故事',
  ],
  activeToday: [
    '今天也继续聊下去了',
    '今天的记录又多了一点',
    '这一页还在继续',
    '今天又接上了新的片段',
    '故事还在往前走',
  ],
  default: [
    '一点点记录正在累积',
    '今天又接上了',
    '还在往下走',
    '关系还在慢慢成形',
    '已经留下了一些痕迹',
    '像是刚开始写下的一页',
    '还在慢慢变得清晰',
    '还有很多可以继续的地方',
  ],
};
