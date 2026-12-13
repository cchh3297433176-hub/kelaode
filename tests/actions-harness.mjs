import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { EntryWrites } from '../worldbook-write-guard.js';

// 直接跑真实的 actions.js（去掉 import/export 后放进沙箱），
// 只把 ST/API/UI 换成可控桩，验的是实际调用链而不是统计模块。
const source = await readFile(new URL('../actions.js', import.meta.url), 'utf8');
const stripped = source.replace(/^import[^\n]*\n/gm, '').replace(/^export /gm, '');

export const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

export function entry(uid, content, extra = {}) {
    return { uid, content, constant: false, disable: false, comment: content, ...extra };
}

/**
 * actions.js 的沙箱 harness：加载、保存、增删都记在数组里，供用例断言。
 */
export function createActionsHarness({ saveDelayMs = 0 } = {}) {
    EntryWrites.reset();
    const panel = { isConnected: true };
    const context = { characterId: 0, groupId: null, chatId: 'chat-1' };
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
    const saves = [];
    const creates = [];
    const deletes = [];
    const loads = [];
    const tokenBegins = [];
    const warnings = [];
    // 统计代次桩：current 非空表示这一代还活着；模拟模型切换时置空
    const tokenState = { current: { id: 1 } };

    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        structuredClone: value => structuredClone(value),
        confirm: () => true,
        prompt: () => 'X',
        getContext: () => context,
        event_types: {},
        eventSource: { on() {} },
        getCharaFilename: () => 'avatar.png',
        CONFIG: { id: 'panel', btnId: 'btn' },
        STATE: state,
        THEME_KEY: 'k',
        API: {
            loadBook: name => new Promise((resolve, reject) => { loads.push({ name, resolve, reject }); }),
            saveBookEntries: (name, entries) => {
                saves.push({ name, entries: JSON.parse(JSON.stringify(entries)), source: entries });
                return saveDelayMs ? new Promise(r => setTimeout(r, saveDelayMs)) : Promise.resolve();
            },
            createEntry: async (name, newEntries) => {
                creates.push({ name, entries: JSON.parse(JSON.stringify(newEntries)) });
            },
            deleteEntries: async (name, uids) => { deletes.push({ name, uids }); },
            getAllBookNames: async () => ['A', 'B'],
            getCharBindings: async () => ({ primary: null, additional: [] }),
            getGlobalBindings: async () => [],
            getChatBinding: async () => null,
            getMetadata: () => ({}),
            saveMetadata: async () => {},
        },
        setCharBindings: async () => {},
        charSetAuxWorlds: () => {},
        UI: {
            updateHeaderInfo() {},
            renderList() {},
            renderRegexEditor: async () => {},
            renderBookSelector() {},
            renderManageView() {},
            updateManageGlider() {},
            handleTokenSettingsChanged() {},
            renderGlobalStats() {},
            renderTokenSummary() {},
            updateCardStatus() {},
        },
        logger: { info() {}, warn() {}, error() {} },
        EntryWrites,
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
        saveBookChecked: async () => {},
        updateBook: async () => {},
        applyKelaodeTheme() {},
        resolveKelaodeTheme: () => ({}),
        document: {
            getElementById: id => (id === 'panel' ? panel : null),
            querySelector: () => null,
            querySelectorAll: () => [],
        },
        toastr: {
            error() {},
            success() {},
            info() {},
            warning(message) { warnings.push(message); },
        },
    };
    vm.createContext(sandbox);
    // const 不会挂到全局对象上，显式暴露给测试
    vm.runInContext(`${stripped}\n;globalThis.__Actions = Actions;`, sandbox);
    return {
        Actions: sandbox.__Actions,
        ui: sandbox.UI,
        state,
        context,
        panel,
        saves,
        creates,
        deletes,
        loads,
        tokenBegins,
        tokenState,
        warnings,
        guard: EntryWrites,
    };
}

/**
 * 把一次加载跑到读回完成：resolve 后等微任务，返回状态。
 */
export async function loadNow(harness, name, entries) {
    const pending = harness.Actions.loadBook(name);
    await tick();
    const call = harness.loads[harness.loads.length - 1];
    if (!call || call.name !== name) throw new Error(`没有登记 ${name} 的加载`);
    call.resolve(entries);
    await pending;
    return call;
}
