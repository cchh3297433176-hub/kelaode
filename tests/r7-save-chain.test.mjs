import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createSessionHarness, entry } from './session-harness.mjs';
import { ENTRY_TAG, ENTRY_TAGS_KEY, entryFingerprint, freshTag, parseUid, planEntryDiff, readEntryTags } from '../worldbook-identity.js';

// R7：
// 1) 首笔失败后继续编辑，首笔不能丢；失败状态不能被后续成功误清。
// 2) 快照/随机组/正则共用 updateBook 的权威读取（API 层覆盖在 r6-write-chain）。
// 3) uid 被复用后，删除/复制/开关都不能落到别人的条目上；正常编辑不被过度拦截。
// 4) 排序/批量按真实落盘结果返回全成、部分、冲突、失败、未写入。

async function readA(h) {
    h.seed('A', [entry(0, 'A-0'), entry(1, 'A-1')]);
    await h.loadNow('A');
}

test('首笔保存失败后继续编辑，重试一次把两笔都写进去', async () => {
    const h = createSessionHarness();
    await readA(h);

    h.Actions.updateEntry(0, e => { e.content = 'first'; });
    h.failPost = () => 'fail';
    await assert.rejects(() => h.Actions.flushPendingSave(), /HTTP 500/);
    assert.equal(h.Actions.hasPendingSave(), true, '失败后编辑仍留着');
    assert.equal(h.Actions.pendingSaveState()[0].state, 'failed');

    // 失败期间继续编辑第二条
    h.Actions.updateEntry(1, e => { e.content = 'second'; });
    h.failPost = null;
    await h.Actions.flushPendingSave();

    assert.equal(h.byUid('A', 0).content, 'first', '首笔必须补上');
    assert.equal(h.byUid('A', 1).content, 'second');
    assert.equal(h.Actions.hasPendingSave(), false, '确认落盘后才清记录');
});

test('失败后基线不被后续编辑替换：第一次基线仍用于重试', async () => {
    const h = createSessionHarness();
    await readA(h);
    h.Actions.updateEntry(0, e => { e.content = 'first'; });
    h.failPost = () => 'fail';
    await assert.rejects(() => h.Actions.flushPendingSave());

    h.Actions.updateEntry(0, e => { e.content = 'first-again'; });   // 同一字段再改
    h.failPost = null;
    await h.Actions.flushPendingSave();

    assert.equal(h.byUid('A', 0).content, 'first-again');
    assert.equal(h.Actions.hasPendingSave(), false);
    assert.deepEqual(h.Actions.conflictsState(), [], '失败重试不污染起点，也不产生假冲突');
});

test('保存失败时 hasPendingSave 为真，成功后才为假', async () => {
    const h = createSessionHarness();
    await readA(h);
    h.Actions.updateEntry(0, e => { e.content = 'x'; });
    h.failPost = () => 'fail';
    await assert.rejects(() => h.Actions.flushPendingSave());
    assert.equal(h.Actions.hasPendingSave(), true);
    h.failPost = null;
    await h.Actions.flushBookSession('A', { waitForInflight: true });
    assert.equal(h.Actions.hasPendingSave(), false);
});

test('排序部分冲突：返回 partial 并按落盘结果重载', async () => {
    const h = createSessionHarness();
    await readA(h);
    // 面板/证据还是旧的，UID1 在盘上被外页改过：只写 UID0，UID1 冲突不写。
    h.setDiskEntry('A', 1, { content: 'external-change' });
    const outcome = await h.Actions.batchSetExcludeRecursion([0, 1], true);
    assert.equal(outcome.status, 'partial');
    assert.equal(h.warnings.some(text => /已保存|已有外部修改/.test(text)), true, '要提示部分写入');
    assert.equal(h.Actions.hasPendingSave(), false);
    assert.equal(h.byUid('A', 0).excludeRecursion, true);
    assert.equal(h.byUid('A', 1).excludeRecursion, undefined);
    assert.equal(h.byUid('A', 1).content, 'external-change');
});

test('排序全部成功：返回 ok，不报冲突', async () => {
    const h = createSessionHarness();
    await readA(h);
    const outcome = await h.Actions.batchSetExcludeRecursion([0, 1], true);
    assert.equal(outcome.status, 'ok');
    assert.equal(h.warnings.length, 0);
    assert.equal(h.byUid('A', 0).excludeRecursion, true);
    assert.equal(h.byUid('A', 1).excludeRecursion, true);
});

test('批量冲突：返回 conflict，且不抛错、按磁盘重载', async () => {
    const h = createSessionHarness();
    await readA(h);
    h.setDiskEntry('A', 0, { content: 'external-0' });
    h.setDiskEntry('A', 1, { content: 'external-1' });
    const outcome = await h.Actions.batchSetExcludeRecursion([0, 1], true);
    assert.equal(outcome.status, 'conflict');
    assert.equal(h.warnings.some(text => /外部修改|删除|未写入/.test(text)), true);
    assert.equal(h.byUid('A', 0).excludeRecursion, undefined);
    assert.equal(h.byUid('A', 1).excludeRecursion, undefined);
});

test('API：双无标且整条变化时不再按字段放行，普通字段也一起拒', async () => {
    const source = readFileSync('api.js', 'utf8').replace(/^import .+;\n/gm, '').replace(/^export /gm, '');
    const disk = {
        A: { entries: { 1: { uid: 1, key: ['new'], comment: '别人的新条目', content: '新正文', order: 0, disable: false } } },
    };
    const sample = {
        console, structuredClone: v => structuredClone(v),
        ENTRY_TAG, ENTRY_TAGS_KEY, entryFingerprint, freshTag, parseUid, planEntryDiff, readEntryTags,
        getContext: () => ({ getRequestHeaders: () => ({}), loadWorldInfo: async () => null, characters: [], characterId: 0 }),
        getCharaFilename: () => 'a.png', world_info: { charLore: [] }, world_names: Object.keys(disk), selected_world_info: [],
        CONFIG: {}, STATE: {}, logger: { info() {}, warn() {}, error() {}, debug() {} },
        readBookFromDisk: async name => (name in disk ? JSON.parse(JSON.stringify(disk[name])) : null),
        writeBookChecked: async (name, data) => { disk[name] = JSON.parse(JSON.stringify(data)); return true; },
        stableStringify: value => JSON.stringify(value), forgetBook: () => {},
        event_types: {}, eventSource: { on() {} }, AbortSignal, performance,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
        document: { getElementById: () => null, createElement: () => ({ style: {}, classList: { toggle() {} } }), body: { appendChild() {} } },
        toastr: { error() {}, warning() {}, success() {} },
    };
    vm.createContext(sample);
    vm.runInContext(`${source}\n;globalThis.__api = API;`, sample);
    const api = sample.__api;
    const before = [{ uid: 1, key: ['old'], comment: '旧条目', content: '旧正文', order: 0, disable: false }];
    const after = [{ uid: 1, key: ['old'], comment: '旧条目', content: '旧正文', order: 7, disable: true }];
    const result = await api.saveEntryDiff('A', before, after);

    assert.equal(result.changed, 0, 'B1 起双无标整条变化不按字段放行');
    assert.equal(JSON.stringify(result.conflicts), JSON.stringify([{
        uid: 1, fields: ['order', 'disable'], staleIdentity: true, reason: 'needs-relocate',
    }]));
    assert.equal(disk.A.entries['1'].disable, false, '不能把别人的条目关掉');
    assert.equal(disk.A.entries['1'].order, 0, 'order 也不能落到新条目上');
    assert.equal(disk.A.entries['1'].comment, '别人的新条目');
});

test('API：同标不同字段照常合并（B1 的正对照）', async () => {
    const source = readFileSync('api.js', 'utf8').replace(/^import .+;\n/gm, '').replace(/^export /gm, '');
    const disk = {
        A: { entries: { 1: { uid: 1, key: ['old'], comment: '外部新条目', content: '外部正文', order: 0, disable: false, kelaodeEntryId: 'T' } } },
    };
    const sample = {
        console, structuredClone: v => structuredClone(v),
        ENTRY_TAG, ENTRY_TAGS_KEY, entryFingerprint, freshTag, parseUid, planEntryDiff, readEntryTags,
        getContext: () => ({ getRequestHeaders: () => ({}), loadWorldInfo: async () => null, characters: [], characterId: 0 }),
        getCharaFilename: () => 'a.png', world_info: { charLore: [] }, world_names: Object.keys(disk), selected_world_info: [],
        CONFIG: {}, STATE: {}, logger: { info() {}, warn() {}, error() {}, debug() {} },
        readBookFromDisk: async name => (name in disk ? JSON.parse(JSON.stringify(disk[name])) : null),
        writeBookChecked: async (name, data) => { disk[name] = JSON.parse(JSON.stringify(data)); return true; },
        stableStringify: value => JSON.stringify(value), forgetBook: () => {},
        event_types: {}, eventSource: { on() {} }, AbortSignal, performance,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
        document: { getElementById: () => null, createElement: () => ({ style: {}, classList: { toggle() {} } }), body: { appendChild() {} } },
        toastr: { error() {}, warning() {}, success() {} },
    };
    vm.createContext(sample);
    vm.runInContext(`${source}\n;globalThis.__api = API;`, sample);
    const before = [{ uid: 1, key: ['old'], comment: '旧条目', content: '旧正文', order: 0, disable: false, kelaodeEntryId: 'T' }];
    const after = [{ ...before[0], order: 7, disable: true }];
    const result = await sample.__api.saveEntryDiff('A', before, after);
    assert.equal(result.changed, 1);
    assert.deepEqual(disk.A.entries['1'].order, 7);
    assert.equal(disk.A.entries['1'].disable, true);
    assert.equal(disk.A.entries['1'].comment, '外部新条目', '同标时保留对方正文');
});

test('API：按 uid 删除要先核对身份，对不上就拒绝', async () => {
    const source = readFileSync('api.js', 'utf8').replace(/^import .+;\n/gm, '').replace(/^export /gm, '');
    const disk = { A: { entries: { 2: { uid: 2, key: ['k'], comment: '新建条目', content: '' } } } };
    const sample = {
        console, structuredClone: v => structuredClone(v),
        ENTRY_TAG, ENTRY_TAGS_KEY, entryFingerprint, freshTag, parseUid, planEntryDiff, readEntryTags,
        getContext: () => ({ getRequestHeaders: () => ({}), loadWorldInfo: async () => null, characters: [], characterId: 0 }),
        getCharaFilename: () => 'a.png', world_info: { charLore: [] }, world_names: Object.keys(disk), selected_world_info: [],
        CONFIG: {}, STATE: {}, logger: { info() {}, warn() {}, error() {}, debug() {} },
        readBookFromDisk: async name => (name in disk ? JSON.parse(JSON.stringify(disk[name])) : null),
        writeBookChecked: async (name, data) => { disk[name] = JSON.parse(JSON.stringify(data)); return true; },
        stableStringify: value => JSON.stringify(value), forgetBook: () => {},
        event_types: {}, eventSource: { on() {} }, AbortSignal, performance,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
        document: { getElementById: () => null, createElement: () => ({ style: {}, classList: { toggle() {} } }), body: { appendChild() {} } },
        toastr: { error() {}, warning() {}, success() {} },
    };
    vm.createContext(sample);
    vm.runInContext(`${source}\n;globalThis.__api = API; globalThis.__id = entryFingerprint;`, sample);
    const api = sample.__api;
    const staleIdentity = sample.__id({ uid: 2, key: ['k'], comment: 'A-row-2', content: '旧正文' });

    const result = await api.deleteEntries('A', [{ uid: 2, identity: staleIdentity }]);
    assert.equal(result.removed, 0);
    assert.deepEqual([...result.stale], [2]);
    assert.ok(disk.A.entries['2'], '新条目不能被过期列表删掉');

    const copy = await api.copyEntry('A', 2, staleIdentity);
    assert.equal(copy.ok, false);
    assert.equal(copy.reason, 'stale');
    assert.equal(Object.keys(disk.A.entries).length, 1, '拒绝时不能新增副本');
});
