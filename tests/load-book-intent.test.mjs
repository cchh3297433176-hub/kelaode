import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

// 直接跑真实的 actions.js（去掉 import/export 后放进沙箱），
// 只把 ST/API/UI 换成可控桩，验的是实际调用链而不是统计模块。
const source = await readFile(new URL('../actions.js', import.meta.url), 'utf8');
const stripped = source.replace(/^import[^\n]*\n/gm, '').replace(/^export /gm, '');
const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

function createHarness({ saveDelayMs = 0 } = {}) {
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
    const loads = [];
    const tokenBegins = [];

    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        getContext: () => context,
        event_types: {},
        eventSource: { on() {} },
        getCharaFilename: () => 'avatar.png',
        CONFIG: { id: 'panel', btnId: 'btn' },
        STATE: state,
        THEME_KEY: 'k',
        API: {
            loadBook: name => new Promise(resolve => { loads.push({ name, resolve }); }),
            saveBookEntries: (name, entries) => {
                saves.push({ name, entries: JSON.parse(JSON.stringify(entries)) });
                return saveDelayMs ? new Promise(r => setTimeout(r, saveDelayMs)) : Promise.resolve();
            },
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
        TokenStats: {
            beginLoad: (identity, options) => { tokenBegins.push({ identity, options }); return {}; },
            cancelLoad() {},
            ensure() {},
            entryLabel: () => '待计算',
            subscribe: () => () => {},
        },
        BUNDLE_KEY: 'bundle',
        importWorldbook: async () => {},
        readBundle: async () => ({}),
        writeBundle: async () => {},
        confirmBookUpdate: () => {},
        pickUpdateBook: () => {},
        requestRegexSync: () => {},
        saveBookChecked: async () => {},
        updateBook: async () => {},
        applyKelaodeTheme() {},
        resolveKelaodeTheme: () => ({}),
        document: {
            getElementById: id => (id === 'panel' ? panel : null),
            querySelector: () => null,
        },
        toastr: { error() {}, success() {}, warning() {} },
    };
    vm.createContext(sandbox);
    // const 不会挂到全局对象上，显式暴露给测试
    vm.runInContext(`${stripped}\n;globalThis.__Actions = Actions;`, sandbox);
    return { Actions: sandbox.__Actions, ui: sandbox.UI, state, context, panel, saves, loads, tokenBegins };
}

function entry(uid, content) {
    return { uid, content, constant: false, disable: false, comment: content };
}

test('ABA：晚到的旧 A 不会覆盖新 A', async () => {
    const h = createHarness();
    const first = h.Actions.loadBook('A');
    await tick();
    const second = h.Actions.loadBook('B');
    await tick();
    const third = h.Actions.loadBook('A');
    await tick();

    assert.equal(h.loads.length, 3);
    // 依次释放：第三次 A、B、第一次 A
    h.loads[2].resolve([entry(0, 'A-new')]);
    await third;
    h.loads[1].resolve([entry(0, 'B-old')]);
    await second;
    h.loads[0].resolve([entry(0, 'A-old')]);
    await first;

    assert.equal(h.state.currentBookName, 'A');
    assert.equal(h.state.entriesBookName, 'A');
    assert.equal(h.state.entries[0].content, 'A-new', '旧 A 的回包不能覆盖新 A');
    assert.equal(h.state.entriesIntentId, h.state.loadIntentId);
});

test('前一次 flush 慢时，后一次加载先显示且不被旧回包抢走', async () => {
    const h = createHarness({ saveDelayMs: 60 });
    h.state.debouncer = 991;
    h.state.currentBookName = 'A';
    h.state.entriesBookName = 'A';
    h.state.entries = [entry(0, 'pending-save')];

    const slow = h.Actions.loadBook('A');
    await tick(5);
    const fast = h.Actions.loadBook('B');
    await tick(5);
    // 慢加载还卡在 flush，B 已经进到读书，loads[0] 就是 B
    assert.equal(h.loads.length, 1);
    assert.equal(h.loads[0].name, 'B');
    h.loads[0].resolve([entry(0, 'B-data')]);
    await fast;
    assert.equal(h.state.currentBookName, 'B');
    assert.equal(h.state.entries[0].content, 'B-data');

    const saveCount = h.saves.length;
    await slow;
    assert.equal(h.state.currentBookName, 'B', '旧加载不能在 flush 醒来后抢回列表');
    assert.equal(h.state.entries[0].content, 'B-data');
    assert.ok(saveCount >= 1, '已经合法发出的保存不能被丢弃');
    assert.equal(h.saves[0].name, 'A', '慢保存仍写回条目所属的书');
});

test('加载中关掉面板，迟到的回包不写状态', async () => {
    const h = createHarness();
    const pending = h.Actions.loadBook('A');
    await tick();
    h.panel.isConnected = false;
    h.loads[0].resolve([entry(0, 'late')]);
    await pending;
    assert.equal(h.state.entries.length, 0);
    assert.equal(h.state.entriesIntentId, null);
});

test('加载中换了角色，迟到的回包不写状态', async () => {
    const h = createHarness();
    const pending = h.Actions.loadBook('A');
    await tick();
    h.context.characterId = 7;
    h.loads[0].resolve([entry(0, 'late')]);
    await pending;
    assert.equal(h.state.entries.length, 0);
});

test('过期列表不能被编辑或保存', async () => {
    const h = createHarness();
    h.state.loadIntentId = 5;
    h.state.loadIntent = { id: 5, charId: 0, groupId: null, chatId: 'chat-1', panel: h.panel };
    h.state.entries = [entry(0, 'stale')];
    h.state.entriesBookName = 'A';
    h.state.entriesIntentId = 4; // 属于更早的意图

    h.Actions.updateEntry(0, e => { e.content = 'edited'; });
    assert.equal(h.state.entries[0].content, 'stale', '过期列表的编辑必须被拒绝');
    assert.equal(h.state.debouncer, null, '拒绝时不能排保存');

    // 属于当前意图时正常写入
    h.state.entriesIntentId = 5;
    h.Actions.updateEntry(0, e => { e.content = 'edited'; });
    assert.equal(h.state.entries[0].content, 'edited');
    assert.ok(h.state.debouncer, '合法编辑应排入保存');
});

test('回包后异步渲染期间被新意图覆盖也不写选择器', async () => {
    const h = createHarness();
    let releaseRender = null;
    let renderCalls = 0;
    // 第一次渲染挂住，之后正常返回
    h.ui.renderRegexEditor = () => {
        renderCalls += 1;
        if (renderCalls === 1) return new Promise(resolve => { releaseRender = resolve; });
        return Promise.resolve();
    };
    const pending = h.Actions.loadBook('A');
    await tick();
    h.loads[0].resolve([entry(0, 'A1')]);
    await tick(5);
    assert.ok(releaseRender, 'A 应该已经进到异步渲染');
    // 渲染还挂着时又开了一次加载
    const second = h.Actions.loadBook('B');
    await tick();
    releaseRender();
    await pending;
    assert.equal(h.state.currentBookName, 'B', '异步渲染结束后不能再把过期意图当成当前');
    h.loads[1].resolve([entry(0, 'B1')]);
    await second;
    assert.equal(h.state.entries[0].content, 'B1');
});
