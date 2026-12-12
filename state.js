// state.js

export const CONFIG = {
    id: 'enhanced-wb-panel-v6',
    btnId: 'wb-menu-btn-v6',
    settingsKey: 'WorldbookEditor_Metadata',
    showLogButton: false, // 开发者日志按钮开关，默认关闭
    colors: {
        accent: '#7c5cbd',
    }
};

export const THEME_KEY = 'wb_ctx_theme';

export const STATE = {
    currentView: 'editor', // 'editor' | 'binding' | 'manage'
    currentBookName: null,
    editorMode: 'entries',

    isInitialized: false,
    isManageDirty: true,

    entries: [],
    // entries 实际来自哪本书；与 currentBookName 不一致时禁止统计，避免把上一本的计数算进来
    entriesBookName: null,
    // 加载意图：每次 loadBook 在第一个 await 前登记，晚到的回包和过期列表据此拒绝
    loadIntent: null,
    loadIntentId: 0,
    entriesIntentId: null,
    allBookNames: [],
    metadata: {},

    manageFilters: {
        global: true,
        primary: true,
        aux: true,
        chat: true
    },
    manageTab: 'worldbook',
    manageExpandedGroups: new Set(),

    // 编辑器视图：是否只显示当前已启用的条目
    showOnlyEnabled: false,

    // 编辑锁：开启时暂停"世界书已更新"触发的自动重排/刷新，避免编辑中列表跳动
    editLock: false,
    pendingReload: false,

    boundBooksSet: {},

    bindings: {
        char: { primary: null, additional: [] },
        global: [],
        chat: null
    },

    debouncer: null,

    boundBooksCacheVersion: 0,
    boundBooksCache: null
};

export const WI_POSITION_MAP = {
    0: 'before_character_definition',
    1: 'after_character_definition',
    2: 'before_author_note',
    3: 'after_author_note',
    4: 'at_depth',
    5: 'before_example_messages',
    6: 'after_example_messages'
};

export const WI_POSITION_MAP_REV = Object.fromEntries(
    Object.entries(WI_POSITION_MAP).map(([k, v]) => [v, parseInt(k)])
);