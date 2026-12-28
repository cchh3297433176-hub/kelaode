import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { EntryWrites } from '../worldbook-write-guard.js';
import { PANEL_FIELDS, SessionStore, entriesFromBookData, normField } from '../worldbook-session.js';
import { applySessionWrites, buildSessionPatch, verifySessionPatch } from '../worldbook-session-writer.js';
import {
    ENTRY_TAG,
    ENTRY_TAGS_KEY,
    captureEntry,
    captureTarget,
    entryFingerprint,
    entrySnapshot,
    freshTag,
    indexBook,
    isSuspectedReplacement,
    judgeTarget,
    parseUid,
    sameFieldValue,
    stableStringify,
    useTags,
} from '../worldbook-identity.js';
import {
    captureRowEvidence,
    checkStructurePostcondition,
    createBookUpdatePostcondition,
    groupKeyOf,
    nextUidOf,
    planCopyEntry,
    planCreateEntry,
    planDeleteEntries,
    planFieldChanges,
    planSortGroups,
    rekeyEntries,
} from '../worldbook-structure.js';

// 会话引擎（默认路径）的集成 harness：
// 直接跑真实的 actions.js + worldbook-session.js + worldbook-session-writer.js，
// 只把宿主换成可控的内存「服务器」：真实 GET/POST 语义、可挂起、可注入失败、可模拟响应丢失。
// 不 stub buildSessionPatch 之类的被测逻辑；legacy 引擎移除后，原旧路径用例也已迁到这里。

const source = await readFile(new URL('../actions.js', import.meta.url), 'utf8');
const stripped = source.replace(/^import[\s\S]*?from\s+['"][^'"]+['"];?\r?\n/gm, '').replace(/^export /gm, '');

export const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
const clone = value => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));

export function entry(uid, content, extra = {}) {
    return { uid, content, constant: false, disable: false, comment: content, key: [], order: 0, position: 1, ...extra };
}

function deferred() {
    let resolve;
    const promise = new Promise(r => { resolve = r; });
    return { promise, resolve };
}

// 与 worldbook-io.js 相同的宿主文件名规则（sanitize-filename + 255 字节截断），供 actions.js 的入口校验使用。
const HOST_FILE_MAX_BYTES = 255;
const HOST_ILLEGAL_RE = /[\/\?<>\\:\*\|"]/g;
const HOST_CONTROL_RE = /[\x00-\x1f\x80-\x9f]/g;
function hostUtf8ByteLength(segment) {
    let bytes = 0;
    for (let i = 0; i < segment.length; i += 1) {
        const code = segment.charCodeAt(i);
        if (code <= 0x7f) bytes += 1;
        else if (code <= 0x7ff) bytes += 2;
        else if (code >= 0xd800 && code <= 0xdbff && i + 1 < segment.length) {
            const next = segment.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; i += 1; } else { bytes += 3; }
        } else bytes += 3;
    }
    return bytes;
}
function hostTruncateUtf8Bytes(text, maxBytes) {
    let used = 0;
    for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        let segment = text[i];
        if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
            const next = text.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) { i += 1; segment += text[i]; }
        }
        const size = hostUtf8ByteLength(segment);
        if (used + size > maxBytes) return text.slice(0, i + 1 - segment.length);
        used += size;
        if (used === maxBytes) return text.slice(0, i + 1);
    }
    return text;
}
function hostBookFileName(name) {
    return hostTruncateUtf8Bytes(`${name}.json`
        .replace(HOST_ILLEGAL_RE, '')
        .replace(HOST_CONTROL_RE, '')
        .replace(/^\.+$/, '')
        .replace(/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i, '')
        .replace(/[\. ]+$/, ''), HOST_FILE_MAX_BYTES);
}
function hostBaseParts(base) {
    let startDot = -1;
    let end = -1;
    let preDotState = 0;
    for (let i = base.length - 1; i >= 0; i -= 1) {
        const code = base.charCodeAt(i);
        if (end === -1) end = i + 1;
        if (code === 0x2e) {
            if (startDot === -1) startDot = i;
            else if (preDotState !== 1) preDotState = 1;
        } else if (startDot !== -1) preDotState = -1;
    }
    let ext = '';
    if (startDot !== -1 && end !== -1 && preDotState !== 0
        && !(preDotState === 1 && startDot === end - 1 && startDot === 1)) {
        ext = base.slice(startDot, end);
    }
    return { stem: base.slice(0, base.length - ext.length), ext };
}
function hostBookStem(name) {
    return hostBaseParts(hostBookFileName(name)).stem;
}
function isHostBookNameFaithful(name) {
    if (typeof name !== 'string' || !name) return false;
    const { stem, ext } = hostBaseParts(hostBookFileName(name));
    return ext === '.json' && stem === name;
}

export function createSessionHarness({ ttl = 30 * 60 * 1000, max = 8 } = {}) {
    EntryWrites.reset();
    const panel = { isConnected: true };
    const context = {
        characterId: 0,
        groupId: null,
        chatId: 'chat-1',
        chatMetadata: {},
        extensionSettings: {},
        loadWorldInfo: async name => (h.disk.has(name) ? clone(h.disk.get(name)) : null),
        updateWorldInfoList: async () => {},
    };
    const state = {
        currentBookName: null,
        entries: [],
        entriesBookName: null,
        entriesIntentId: null,
        loadIntent: null,
        loadIntentId: 0,
        debouncer: null,
        editLock: false,
        pendingReload: false,
        allBookNames: ['A', 'B'],
        metadata: {},
        currentView: 'editor',
        isManageDirty: false,
    };

    // 页面的「服务器」：磁盘文件 + 宿主缓存 + 请求记录
    const disk = new Map();
    const cache = new Map();
    const gets = [];
    const posts = [];
    const cacheWrites = [];
    const notifications = [];
    const warnings = [];
    const errors = [];
    const toasts = [];
    const lockViolations = [];
    const eventListeners = new Map();
    const tokenState = { current: { id: 1 } };
    const tokenBegins = [];

    const h = {
        autoLoad: true,
        allowPostCreate: false, // 默认保持旧语义；新建导入测试可打开，模拟宿主 edit 自动建文件
        disk,
        cache,
        gets,
        posts,
        cacheWrites,
        notifications,
        warnings,
        errors,
        toasts,
        lockViolations,
        tokenState,
        tokenBegins,
        beforeGet: null,        // async (name, snapshot) => void
        beforePost: null,       // async (name, data) => undefined | 'fail' | 'unknown-applied' | 'unknown-not-applied'
        afterPost: null,        // async (name, data) => void，落盘后、核对前注入外部改动
        failGet: null,          // (name, index) => boolean
        getStatus: null,        // (name) => 'missing' | 'error' | null
        failPost: null,         // (name, data, index) => 'fail' | 'unknown-applied' | ...
        // 行内控件的独立模型：只在 renderList 或 UI.applyEntryFields 里变，
        // 所以「只改 STATE 不改控件」的实现能被测出来。
        controls: new Map(),    // uid -> { field: 展示值 }
        focus: null,            // {uid, field}：模拟控件获得焦点
        fieldSyncs: [],         // 每次真的写进控件的字段
    };

    let lockDepth = 0;
    let queue = Promise.resolve();
    const withWorldbookWriteLock = operation => {
        const work = queue.catch(() => {}).then(async () => {
            lockDepth += 1;
            try { return await operation(); } finally { lockDepth -= 1; }
        });
        queue = work;
        return work;
    };

    const selfWrites = new Set();
    const eventSource = {
        on(name, fn) {
            const list = eventListeners.get(name) || [];
            list.push(fn);
            eventListeners.set(name, list);
        },
        async emit(name, ...args) {
            for (const fn of eventListeners.get(name) || []) {
                try { await fn(...args); } catch { /* ignore */ }
            }
        },
    };

    async function readBookFromDiskResult(name, { syncCache = true } = {}) {
        const snapshot = disk.has(name) ? clone(disk.get(name)) : null;
        const record = { name, at: Date.now(), snapshot };
        gets.push(record);
        if (h.beforeGet) await h.beforeGet(name, snapshot, record);
        const fail = h.failGet ? h.failGet(name, gets.length) : false;
        if (fail) return { status: 'error', data: null, error: '读取世界书失败（HTTP 500）' };
        const forced = h.getStatus ? h.getStatus(name, gets.length) : null;
        if (forced === 'error') return { status: 'error', data: null, error: '读取世界书失败（HTTP 500）' };
        if (forced === 'missing') return { status: 'missing', data: null, error: null };
        if (!snapshot) return { status: 'missing', data: null, error: null };
        if (syncCache) {
            cache.set(name, clone(snapshot));
            cacheWrites.push({ name, at: Date.now(), source: 'read' });
        }
        return { status: 'ok', data: clone(snapshot), error: null };
    }

    async function readBookFromDisk(name, options = {}) {
        const result = await readBookFromDiskResult(name, options);
        if (result.status === 'ok') return result.data;
        if (result.status === 'missing') return null;
        throw new Error(result.error || '读取世界书失败');
    }

    function acceptBookSnapshot(name, data) {
        if (!name || !data) return;
        cache.set(name, clone(data));
        cacheWrites.push({ name, at: Date.now(), source: 'accept' });
    }

    async function postBook(name, data) {
        const record = { name, at: Date.now(), data: clone(data) };
        posts.push(record);
        let decision;
        if (h.beforePost) decision = await h.beforePost(name, record.data, posts.length);
        if (!decision && h.failPost) decision = h.failPost(name, record.data, posts.length);
        if (decision === 'fail' || decision === 'not-sent') {
            return decision === 'not-sent'
                ? { status: 'not-sent', error: 'invalid-payload' }
                : { status: 'failed', httpStatus: 500 };
        }
        if (!disk.has(name) && !h.allowPostCreate) return { status: 'failed', httpStatus: 404 };
        if (decision === 'unknown-applied') {
            disk.set(name, clone(data));
            if (h.afterPost) await h.afterPost(name, record.data, posts.length);
            return { status: 'unknown', error: 'network dropped after send' };
        }
        if (decision === 'unknown-not-applied') {
            return { status: 'unknown', error: 'network dropped before send' };
        }
        disk.set(name, clone(data));
        if (h.afterPost) await h.afterPost(name, record.data, posts.length);
        return { status: 'sent', httpStatus: 200 };
    }

    async function notifyBookUpdated(name, data) {
        if (lockDepth > 0) lockViolations.push({ name, at: Date.now() });
        notifications.push({ name, at: Date.now(), data: clone(data) });
        selfWrites.add(name);
        try {
            await eventSource.emit('worldinfo-updated', name, data);
        } finally {
            selfWrites.delete(name);
        }
    }

    const sandbox = {
        console,
        localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
        SessionStore,
        entriesFromBookData,
        normField,
        PANEL_FIELDS,
        buildSessionPatch: (data, batch) => buildSessionPatch(data, batch),
        applySessionWrites,
        verifySessionPatch,
        postBook,
        readBookFromDisk,
        readBookFromDiskResult,
        hostBookFileName,
        hostBookStem,
        isHostBookNameFaithful,
        acceptBookSnapshot,
        forgetBook: name => { cache.delete(name); },
        stableStringify,
        ENTRY_TAG,
        ENTRY_TAGS_KEY,
        isSelfWrite: name => selfWrites.has(name),
        notifyBookUpdated,
        setTimeout,
        clearTimeout,
        structuredClone: value => structuredClone(value),
        confirm: () => true,
        prompt: () => 'X',
        getContext: () => context,
        event_types: { WORLDINFO_UPDATED: 'worldinfo-updated' },
        eventSource,
        getCharaFilename: () => 'avatar.png',
        CONFIG: { id: 'panel', btnId: 'btn' },
        STATE: state,
        THEME_KEY: 'k',
        withWorldbookWriteLock,
        API: {
            loadBook: async name => (disk.has(name) ? clone(disk.get(name)) : []),
            saveEntryDiff: async () => ({ ok: true, changed: 0, conflicts: [] }),
            createEntry: async () => true,
            deleteEntries: async () => ({ ok: true, removed: 0, stale: [] }),
            copyEntry: async () => ({ ok: true }),
            getAllBookNames: async () => [...disk.keys()],
            getAllBoundBookNames: async () => ({}),
            getCharBindings: async () => ({ primary: null, additional: [] }),
            getGlobalBindings: async () => [],
            getChatBinding: async () => null,
            getMetadata: () => ({}),
            saveMetadata: async () => {},
            deleteWorldbook: async name => {
                if (!disk.has(name)) return false;
                disk.delete(name);
                return true;
            },
            renameWorldbook: async (from, to) => {
                if (!disk.has(from)) return false;
                disk.set(to, disk.get(from));
                disk.delete(from);
                return true;
            },
            createWorldbook: async name => { disk.set(name, {}); return true; },
        },
        setCharBindings: async () => {},
        charSetAuxWorlds: () => {},
        UI: {
            lastEntries: null,
            renders: 0,
            updateHeaderInfo() {},
            renderList() {
                h.ui.lastEntries = clone(state.entries);
                h.ui.renders += 1;
                // 整表重绘 = 控件与面板对齐：这是「用户此刻看到的值」的唯一刷新点
                h.controls = new Map((state.entries || []).map(item => [Number(item.uid), clone(item)]));
            },
            applyEntryFields(uid, patch = {}) {
                const key = Number(uid);
                const shown = h.controls.get(key);
                if (!shown) return null;
                const applied = {};
                for (const [field, value] of Object.entries(patch)) {
                    if (h.focus && Number(h.focus.uid) === key && h.focus.field === field) continue;
                    shown[field] = clone(value);
                    applied[field] = clone(value);
                    h.fieldSyncs.push({ uid: key, field });
                }
                return applied;
            },
            renderRegexEditor: async () => {},
            renderBookSelector() {},
            renderManageView() {},
            updateManageGlider() {},
            handleTokenSettingsChanged() {},
            renderGlobalStats() {},
            renderTokenSummary() {},
            updateCardStatus() {},
            initTooltips() {},
        },
        logger: {
            info() {},
            warn(...args) { warnings.push(args); },
            error(...args) { errors.push(args); },
        },
        EntryWrites,
        entryFingerprint,
        entrySnapshot,
        indexBook,
        isSuspectedReplacement,
        captureEntry,
        captureTarget,
        stableStringify,
        judgeTarget,
        parseUid,
        freshTag,
        useTags,
        sameFieldValue,
        captureRowEvidence,
        planCreateEntry,
        planDeleteEntries,
        planCopyEntry,
        planFieldChanges,
        TokenStats: {
            beginLoad: (identity, options) => {
                tokenState.current = { identity, options };
                tokenBegins.push({ identity, options });
                return tokenState.current;
            },
            activeLoad: () => tokenState.current,
            cancelLoad() { tokenState.current = null; },
            ensure() {},
            entryLabel: () => '待计算',
            subscribe: () => () => {},
        },
        BUNDLE_KEY: 'bundle',
        importWorldbook: input => input,
        readBundle: () => ({}),
        writeBundle: book => book,
        confirmBookUpdate: async () => ({ confirmed: false, updateRegex: false }),
        pickUpdateBook: () => {},
        requestRegexSync: () => {},
        installSharedWriteHooks: () => {},
        saveBookChecked: async () => {},
        updateBook: async () => {},
        rekeyEntries,
        planSortGroups,
        groupKeyOf,
        nextUidOf,
        checkStructurePostcondition,
        createBookUpdatePostcondition,
        planFieldChanges: planFieldChanges,
        applyKelaodeTheme() {},
        resolveKelaodeTheme: () => ({}),
        document: {
            getElementById: id => (id === 'panel' ? panel : null),
            querySelector: () => null,
            querySelectorAll: () => [],
        },
        toastr: {
            error(message) { errors.push(message); toasts.push({ level: 'error', message }); },
            success(message) { toasts.push({ level: 'success', message }); },
            info(message) { toasts.push({ level: 'info', message }); },
            warning(message) { warnings.push(message); toasts.push({ level: 'warning', message }); },
        },
    };
    vm.createContext(sandbox);
    vm.runInContext(`${stripped}\n;globalThis.__Actions = Actions;`, sandbox);

    Object.assign(h, {
        Actions: sandbox.__Actions,
        API: sandbox.API,
        EntryWrites: sandbox.EntryWrites,
        ui: sandbox.UI,
        state,
        context,
        panel,
        /** 造一本磁盘上的书（entries 数组）。 */
        seed(name, entries, extra = {}) {
            disk.set(name, { ...clone(extra), entries: Object.fromEntries((entries || []).map(item => [String(item.uid), clone(item)])) });
            if (!state.allBookNames.includes(name)) state.allBookNames.push(name);
            return disk.get(name);
        },
        diskEntries(name) {
            const data = disk.get(name);
            if (!data) return null;
            return Object.entries(data.entries || {}).map(([, item]) => clone(item));
        },
        byUid(name, uid) {
            const list = h.diskEntries(name) || [];
            return list.find(item => Number(item.uid) === Number(uid)) || null;
        },
        setDiskEntry(name, uid, patch) {
            const data = clone(disk.get(name));
            data.entries[String(uid)] = { ...(data.entries[String(uid)] || { uid }), ...patch };
            disk.set(name, data);
        },
        /** 模拟另一个页面的原生写入：整本替换。 */
        nativeWrite(name, data) {
            disk.set(name, clone(data));
        },
        async loadNow(name) {
            await h.Actions.loadBook(name);
            await tick();
            return h.ui.lastEntries;
        },
        deferred,
        get lockDepth() { return lockDepth; },
        getListeners(name) { return eventListeners.get(name) || []; },
        /** 用户在某个行内控件上打字：控件先变，再按控件的新值调用 updateEntry。 */
        type(uid, field, value) {
            const key = Number(uid);
            const shown = h.controls.get(key);
            if (shown) shown[field] = clone(value);
            h.focus = { uid: key, field };
            return h.Actions.updateEntry(key, entry => { entry[field] = value; });
        },
        focusField(uid, field) { h.focus = { uid: Number(uid), field }; },
        blur() { h.focus = null; },
        controlValue(uid, field) {
            const shown = h.controls.get(Number(uid));
            return shown ? clone(shown[field]) : undefined;
        },
        depthNow: () => lockDepth,
        onNotify(fn) { eventSource.on('worldinfo-updated', fn); },
    });
    return h;
}
