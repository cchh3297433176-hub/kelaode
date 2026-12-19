// R9-B2.2 补充回归：保稿重试、晚到回包、刷新期间换页、异常行变化、管理页入口与偏好保留。
// 原 27 项复审测试保持原样在 r9b21-review.test.mjs；本文件只补正常路径和边界对照。
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createSessionHarness, entry, tick } from './session-harness.mjs';
import { ENTRY_TAG, entryFingerprint, freshTag, parseUid, planEntryDiff } from '../worldbook-identity.js';

const tagged = (uid, content, tag, extra = {}) => entry(uid, content, { kelaodeEntryId: tag, ...extra });
const harness = () => {
    const h = createSessionHarness();
    h.state.bindings = {};
    return h;
};
const waitFor = async (fn, timeout = 2000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        if (fn()) return true;
        await tick(10);
    }
    return false;
};
const fileOf = (content = 'imported', extra = {}) => ({
    name: 'x.json',
    async text() {
        return JSON.stringify({
            entries: { 1: { uid: 1, content, kelaodeEntryId: 'TOLD', comment: content, key: [], order: 0, position: 1 } },
            ...extra,
        });
    },
});
const spyDelete = h => {
    const original = h.API.deleteWorldbook;
    const calls = [];
    h.API.deleteWorldbook = async name => {
        calls.push(name);
        return original(name);
    };
    return calls;
};
const spyRename = h => {
    const original = h.API.renameWorldbook;
    const calls = [];
    h.API.renameWorldbook = async (from, to) => {
        calls.push([from, to]);
        return original(from, to);
    };
    return calls;
};

// 与复审测试相同的 api.js 沙箱：使用真实改名过程，只替换宿主读写和布局模块。
function loadApi(disk, hooks = {}) {
    const source = readFileSync('api.js', 'utf8')
        .replace(/^import .+;\r?\n/gm, '')
        .replace(/^export /gm, '')
        .replace("const { saveBookChecked } = await import('./worldbook-regex.js');",
            'const saveBookChecked = async (n, d) => writeBookChecked(n, d);')
        .replace(/const \[\{ relinkLayoutBook \}, \{ persistLayoutRelink \}\] = await Promise\.all\(\[\s*import\('\.\/layout-store\.js'\), import\('\.\/layout-runtime\.js'\),\s*\]\);/,
            "const relinkLayoutBook = s => s; const persistLayoutRelink = async () => {};");
    const sample = {
        console, structuredClone: v => structuredClone(v),
        ENTRY_TAG, entryFingerprint, freshTag, parseUid, planEntryDiff,
        getContext: () => ({
            getRequestHeaders: () => ({}), loadWorldInfo: async () => null,
            characters: [], characterId: 0, chatId: 'chat-1', chatMetadata: {},
            saveSettingsDebounced() {}, saveMetadataDebounced() {}, updateWorldInfoList: async () => {},
        }),
        getCharaFilename: () => 'a.png', world_info: { charLore: [] }, world_names: Object.keys(disk), selected_world_info: [],
        CONFIG: {}, STATE: {}, logger: { info() {}, warn() {}, error() {}, debug() {} },
        readBookFromDisk: async name => (name in disk ? JSON.parse(JSON.stringify(disk[name])) : null),
        writeBookChecked: async (name, data) => {
            if (hooks.write) return hooks.write(name, data, disk);
            disk[name] = JSON.parse(JSON.stringify(data));
            return true;
        },
        stableStringify: value => JSON.stringify(value), forgetBook: () => {},
        event_types: {}, eventSource: { on() {} }, AbortSignal, performance,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
        document: { getElementById: () => null, createElement: () => ({ style: {}, classList: { toggle() {} }, remove() {} }), body: { appendChild() {} } },
        toastr: { error() {}, warning() {}, success() {} },
    };
    vm.createContext(sample);
    vm.runInContext(`${source}\n;globalThis.__api = API;`, sample);
    sample.saveBookChecked = sample.writeBookChecked;
    return sample;
}

for (const op of ['delete', 'rename']) for (const change of ['book', 'chat']) {
    test(`B2.2 ${op}：最终复核期间${change === 'book' ? '切书' : '换聊天'} → 零写、保稿、释放预留，恢复后可重试`, async () => {
        const h = harness();
        h.seed('A', [tagged(1, 'old', 'T1')]);
        h.seed('B', [tagged(1, 'b', 'TB')]);
        await h.loadNow('A');
        h.type(1, 'content', 'DRAFT');
        const calls = op === 'delete' ? spyDelete(h) : spyRename(h);
        const gate = h.deferred();
        let reads = 0, entered = false;
        h.beforeGet = async name => {
            if (name !== 'A') return;
            if (++reads === 4) { entered = true; await gate.promise; }
        };
        const running = op === 'delete' ? h.Actions.actionDelete() : h.Actions.actionRename();
        assert.ok(await waitFor(() => entered), '已挂起最终复核读');
        if (change === 'book') await h.loadNow('B'); else h.context.chatId = 'chat-2';
        gate.resolve();
        await running;
        assert.equal(calls.length, 0, '过期操作不得发送');
        assert.equal(h.byUid('A', 1).content, 'DRAFT', '自己的草稿已落盘并保留在 A');
        assert.equal(h.EntryWrites.isReserved('A'), false, '取消释放预留');
        assert.equal(h.state.currentBookName, change === 'book' ? 'B' : 'A');
        // 恢复上下文后重新发起：正常路径成功，只发一次
        h.beforeGet = null;
        if (change === 'book') await h.loadNow('A'); else h.context.chatId = 'chat-1';
        await (op === 'delete' ? h.Actions.actionDelete() : h.Actions.actionRename());
        assert.equal(calls.length, 1);
        assert.equal(h.disk.has('A'), false);
        if (op === 'rename') {
            assert.equal(h.byUid('X', 1).content, 'DRAFT');
            assert.equal(h.state.currentBookName, 'X');
        }
        assert.equal(h.EntryWrites.isReserved('A'), false);
    });
}

test('B2.2 改名：API 写入期间切到 B → 结算新旧实例但不抢回页面，B 写权不受影响', async () => {
    const h = harness();
    h.seed('A', [tagged(1, 'a', 'TA')]);
    h.seed('B', [tagged(1, 'b', 'TB')]);
    await h.loadNow('A');
    const gate = h.deferred();
    let entered = false;
    h.API.renameWorldbook = async (from, to) => {
        entered = true;
        await gate.promise;
        const data = structuredClone(h.disk.get(from));
        h.disk.set(to, data);
        h.disk.delete(from);
        return { ok: true, oldExists: false, newExists: true };
    };
    const running = h.Actions.actionRename();
    assert.ok(await waitFor(() => entered));
    await h.loadNow('B');
    const snap = h.state.loadIntentId;
    const tokenB = h.EntryWrites.capture();
    gate.resolve();
    await running;
    assert.equal(h.state.currentBookName, 'B', '不得把页面抢回新书 X');
    assert.equal(h.state.loadIntentId, snap, '不得发起新的加载覆盖 B');
    assert.equal(h.disk.has('A'), false);
    assert.equal(h.disk.has('X'), true);
    assert.equal(h.Actions.isBookAlive('A'), false);
    assert.equal(h.EntryWrites.stillOwned(tokenB), true, 'B 的写权保持');
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.equal(h.EntryWrites.isReserved('X'), false);
});

for (const target of ['A', 'X']) {
    test(`B2.2 导入 ${target === 'A' ? '覆盖' : '新建'}：列表刷新期间切到 B → 原目标已结算但不回载，B 写权不受影响`, async () => {
        const h = harness();
        h.seed('A', [tagged(1, 'old', 'TOLD')]);
        h.seed('B', [tagged(1, 'b', 'TB')]);
        h.allowPostCreate = true;
        await h.loadNow('A');
        h.Actions.confirmBookUpdate = async () => ({ confirmed: true, updateRegex: false });
        const gate = h.deferred();
        let entered = false, allCalls = 0;
        h.API.getAllBookNames = async () => {
            allCalls += 1;
            if (allCalls === 1) { entered = true; await gate.promise; }
            return [...h.disk.keys()];
        };
        const importing = h.Actions.actionHandleImport(fileOf('imported'), target === 'A' ? 'A' : undefined);
        assert.ok(await waitFor(() => entered), '写入已确认并进入列表刷新');
        assert.equal(h.byUid(target, 1).content, 'imported');
        assert.equal(h.posts.filter(item => item.name === target).length, 1);
        await h.loadNow('B');
        const snap = h.state.loadIntentId;
        const tokenB = h.EntryWrites.capture();
        gate.resolve();
        await importing;
        assert.equal(h.state.currentBookName, 'B', '刷新后不得回载原导入目标');
        assert.equal(h.state.loadIntentId, snap);
        assert.equal(h.byUid(target, 1).content, 'imported');
        assert.equal(h.EntryWrites.stillOwned(tokenB), true, 'B 的写权保持');
        assert.equal(h.EntryWrites.isReserved(target), false);
        assert.equal(h.notifications.filter(item => item.name === target).length, 1, '一次写入只通知一次');
    });
}

test('B2.2 新建：最终 GET 期间切书 → 零创建、无残留占用；恢复后重试只创建一次', async () => {
    const h = harness();
    h.seed('A', [tagged(1, 'a', 'TA')]);
    h.seed('B', [tagged(1, 'b', 'TB')]);
    await h.loadNow('A');
    const originalCreate = h.API.createWorldbook;
    let createCalls = 0;
    h.API.createWorldbook = async name => { createCalls += 1; return originalCreate(name); };
    const gate = h.deferred();
    let entered = false;
    h.beforeGet = async name => {
        if (name === 'X' && !entered) { entered = true; await gate.promise; }
    };
    const creating = h.Actions.actionCreateNew();
    assert.ok(await waitFor(() => entered));
    await h.loadNow('B');
    gate.resolve();
    await creating;
    assert.equal(createCalls, 0, '切书后不得创建');
    assert.equal(h.disk.has('X'), false);
    assert.equal(h.state.currentBookName, 'B');
    h.beforeGet = null;
    await h.Actions.actionCreateNew();
    assert.equal(createCalls, 1, '重试只创建一次，bookOperation 占用已释放');
    assert.equal(h.disk.has('X'), true);
    assert.equal(h.state.currentBookName, 'X');
});

for (const change of ['chat', 'book']) {
    test(`B2.2 改名 API：写前复核目标时${change === 'chat' ? '换聊天' : '切书'} → 零写零删、旧书保留、释放预留`, async () => {
        const h = harness();
        h.seed('A', [tagged(1, 'old', 'T1')]);
        h.seed('B', [tagged(1, 'b', 'TB')]);
        await h.loadNow('A');
        const sample = loadApi(Object.fromEntries(h.disk));
        sample.__api.deleteWorldbook = h.API.deleteWorldbook;
        const writes = [];
        sample.readBookFromDisk = async name => {
            if (name === 'X') { entered = true; await gate.promise; }
            return h.disk.has(name) ? structuredClone(h.disk.get(name)) : null;
        };
        sample.writeBookChecked = async (name, data) => {
            writes.push(name);
            h.disk.set(name, structuredClone(data));
            return true;
        };
        const gate = h.deferred();
        let entered = false;
        h.API.renameWorldbook = (...args) => sample.__api.renameWorldbook(...args);
        const running = h.Actions.actionRename();
        assert.ok(await waitFor(() => entered), '已挂起 API 写前目标复核');
        if (change === 'book') await h.loadNow('B'); else h.context.chatId = 'chat-2';
        gate.resolve();
        await running;
        assert.deepEqual(h.errors, []);
        assert.equal(writes.length, 0, '页面已过期，零写入');
        assert.equal(h.disk.has('A'), true);
        assert.equal(h.disk.has('X'), false);
        assert.equal(h.byUid('A', 1).content, 'old');
        assert.equal(h.EntryWrites.isReserved('A'), false);
    });
}

test('B2.2 版本对照：被索引排除的异常行内容变化也算外部改动 → 删除取消', async () => {
    const h = harness();
    h.seed('A', [tagged(1, 'old', 'T1')]);
    h.disk.get('A').entries['2'] = tagged(3, 'anomaly-a', 'T3'); // 键 2 与 uid 3 错位，被索引排除
    await h.loadNow('A');
    const calls = spyDelete(h);
    let reads = 0;
    h.beforeGet = async name => {
        if (name !== 'A') return;
        reads += 1;
        if (reads === 1) h.disk.get('A').entries['2'].content = 'anomaly-b';
    };
    const result = await h.Actions.deleteBookWithBarrier('A');
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'changed');
    assert.equal(calls.length, 0);
    assert.equal(h.disk.has('A'), true);
    assert.equal(h.disk.get('A').entries['2'].content, 'anomaly-b');
    assert.equal(h.EntryWrites.isReserved('A'), false);
});

test('B2.2 偏好：refreshAllContext 清理孤儿书元数据时保留 __GLOBAL_CONFIG__', async () => {
    const h = harness();
    h.seed('A', [tagged(1, 'a', 'TA')]);
    await h.loadNow('A');
    let metadata = { A: { tags: ['ok'] } };
    h.API.getMetadata = () => metadata;
    h.API.saveMetadata = async next => { metadata = structuredClone(next); };
    await h.Actions.saveGlobalConfig({ deleteWbWithChar: false });
    assert.equal(h.Actions.getGlobalConfig().deleteWbWithChar, false);
    h.disk.delete('A');
    await h.Actions.refreshAllContext();
    assert.equal(h.Actions.getGlobalConfig().deleteWbWithChar, false);
    assert.equal(metadata.__GLOBAL_CONFIG__.deleteWbWithChar, false);
    assert.equal(Object.hasOwn(metadata, 'A'), false, '孤儿书元数据仍被正常清理');
});

test('B2.2 管理页删除非当前书、角色删除共用入口：不被编辑页当前书限制', async () => {
    const h = harness();
    h.seed('A', [tagged(1, 'a', 'TA')]);
    h.seed('B', [tagged(1, 'b', 'TB')]);
    h.seed('C', [tagged(1, 'c', 'TC')]);
    await h.loadNow('A');
    const tokenA = h.EntryWrites.capture();
    await h.Actions.deleteBookDirectly('B');
    assert.equal(h.disk.has('B'), false);
    assert.equal(h.state.currentBookName, 'A');
    assert.equal(h.EntryWrites.stillOwned(tokenA), true, '删非当前书不影响 A 的写权');
    const result = await h.Actions.deleteBookWithBarrier('C'); // 与角色删除回调共用入口
    assert.equal(result.ok, true);
    assert.equal(h.disk.has('C'), false);
    assert.equal(h.state.currentBookName, 'A');
    assert.equal(h.EntryWrites.stillOwned(tokenA), true);
});

for (const op of ['delete', 'rename']) {
    test(`B2.2 ${op}：最终 GET 挂起期间切走再切回 → 旧回包仍取消、不碰新加载的书`, async () => {
        const h = harness();
        h.seed('A', [tagged(1, 'old', 'T1')]);
        h.seed('B', [tagged(1, 'b', 'TB')]);
        await h.loadNow('A');
        const calls = op === 'delete' ? spyDelete(h) : spyRename(h);
        const gate = h.deferred();
        let reads = 0, entered = false;
        h.beforeGet = async name => {
            if (name !== 'A') return;
            if (++reads === 2) { entered = true; await gate.promise; }
        };
        const running = op === 'delete' ? h.Actions.actionDelete() : h.Actions.actionRename();
        assert.ok(await waitFor(() => entered));
        await h.loadNow('B');
        await h.loadNow('A');
        const snap = h.state.loadIntentId;
        gate.resolve();
        await running;
        assert.equal(calls.length, 0);
        assert.equal(h.disk.has('A'), true);
        assert.equal(h.EntryWrites.isReserved('A'), false);
        assert.equal(h.state.currentBookName, 'A');
        assert.equal(h.state.loadIntentId, snap, '迟到的旧操作不得重新加载');
    });
}

test('B2.2 改名 API：新副本在删旧前消失 → 不删旧书并如实报告', async () => {
    const disk = { A: { entries: { 1: { uid: 1, content: 'a', kelaodeEntryId: 'T1' } } } };
    const sample = loadApi(disk);
    let xReads = 0;
    sample.readBookFromDisk = async name => {
        if (name === 'X') {
            xReads += 1;
            // 写前缺失(1) → 写后核对(2) → 删旧前复核(3)；此时外部删掉了新副本
            if (xReads === 3) { delete disk.X; return null; }
        }
        return name in disk ? JSON.parse(JSON.stringify(disk[name])) : null;
    };
    sample.writeBookChecked = async (name, data) => {
        disk[name] = JSON.parse(JSON.stringify(data));
        return true;
    };
    sample.__api.deleteWorldbook = async name => { delete disk[name]; };
    const result = await sample.__api.renameWorldbook('A', 'X', { baseline: JSON.parse(JSON.stringify(disk.A)) });
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'delete-old');
    assert.equal(result.oldExists, true);
    assert.equal(result.newExists, false);
    assert.ok(disk.A, '旧书保留');
});

test('B2.2 导入：最终 GET 期间换聊天 → 不覆盖、未发草稿保留、释放预留；恢复后重试成功', async () => {
    const h = harness();
    h.seed('A', [tagged(1, 'old', 'T1')]);
    await h.loadNow('A');
    h.type(1, 'content', 'DRAFT');
    let confirmCalls = 0;
    h.Actions.confirmBookUpdate = async () => {
        confirmCalls += 1;
        return { confirmed: true, updateRegex: false };
    };
    const gate = h.deferred();
    let reads = 0, entered = false;
    h.beforeGet = async name => {
        if (name === 'A' && ++reads === 2) { entered = true; await gate.promise; }
    };
    const importing = h.Actions.actionHandleImport(fileOf('imported'), 'A');
    assert.ok(await waitFor(() => entered));
    h.context.chatId = 'chat-2';
    gate.resolve();
    await importing;
    assert.equal(h.posts.length, 0);
    assert.equal(h.byUid('A', 1).content, 'old');
    assert.equal(h.Actions.sessionFor('A').intentCount(), 1, '未发草稿保持');
    assert.equal(h.controlValue(1, 'content'), 'DRAFT');
    assert.equal(h.EntryWrites.isReserved('A'), false);
    h.beforeGet = null;
    h.context.chatId = 'chat-1';
    await h.Actions.actionHandleImport(fileOf('imported-2'), 'A');
    assert.equal(confirmCalls, 2);
    assert.equal(h.posts.filter(item => item.name === 'A').length, 1);
    assert.equal(h.byUid('A', 1).content, 'imported-2');
    assert.ok(h.Actions.conflictsState().some(item => item.local === 'DRAFT'), '覆盖后旧草稿仍在冲突箱');
    assert.equal(h.EntryWrites.isReserved('A'), false);
});
