import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createSessionHarness, entry, tick } from './session-harness.mjs';
import { ENTRY_TAG, ENTRY_TAGS_KEY, entryFingerprint, freshTag, parseUid, planEntryDiff, readEntryTags } from '../worldbook-identity.js';

// R8：
// 1) 首笔保存成功之后必须推进基线，在途期间的新编辑要按「已确认的内容」重放：
//    A→B→C 不能把自己的 B 当成外部冲突，A→B→A 不能因为「和最初一样」就跳过。
// 2) UID 被复用后，正文/关键词/order/depth/position 同样不能写到新条目上；
//    同一条被外部改了内容、两边改的是不同字段时仍要照常合并。
// 3) 排序弹窗与批量的首笔失败后，在原处再点一次必须真的重新发请求，而不是返回「没有变化」。

async function readA(h) {
    h.seed('A', [entry(0, 'A-0'), entry(1, 'A-1')]);
    await h.loadNow('A');
}

test('在第一笔在途时继续编辑，写完后按确认内容重放（A→B→C）', async () => {
    const h = createSessionHarness();
    await readA(h);

    const gate = h.deferred();
    let held = false;
    h.beforePost = async name => {
        if (name === 'A' && !held) { held = true; await gate.promise; }
    };
    h.Actions.updateEntry(0, e => { e.content = 'B'; });
    const inflight = h.Actions.flushPendingSave();
    await tick(10);
    h.Actions.updateEntry(0, e => { e.content = 'C'; });
    gate.resolve();
    await inflight;
    await h.Actions.flushPendingSave();

    assert.equal(h.byUid('A', 0).content, 'C', '最后输入的 C 必须落盘');
    assert.equal(h.Actions.hasPendingSave(), false, '两轮都结算后不该留待写');
    assert.equal(h.posts.length, 2, '真实发出两次写入');
    assert.equal(h.posts[0].data.entries['0'].content, 'B');
    assert.equal(h.posts[1].data.entries['0'].content, 'C');
});

test('改回原值也要真的写一次（A→B→A）', async () => {
    const h = createSessionHarness();
    await readA(h);

    const gate = h.deferred();
    let held = false;
    h.beforePost = async name => {
        if (name === 'A' && !held) { held = true; await gate.promise; }
    };
    h.Actions.updateEntry(0, e => { e.content = 'B'; });
    const inflight = h.Actions.flushPendingSave();
    await tick(10);
    h.Actions.updateEntry(0, e => { e.content = 'A-0'; });
    gate.resolve();
    await inflight;
    await h.Actions.flushPendingSave();

    assert.equal(h.byUid('A', 0).content, 'A-0', '磁盘不能停在 B');
    assert.equal(h.posts.length, 2, '第二笔必须真的发出');
    assert.equal(h.posts[0].data.entries['0'].content, 'B');
    assert.equal(h.posts[1].data.entries['0'].content, 'A-0');
});

test('写入成功后只推进实际写入的字段，被拒的字段留在旧基线', async () => {
    const h = createSessionHarness();
    h.seed('A', [entry(0, 'old', { kelaodeEntryId: 'T', order: 0 })]);
    await h.loadNow('A');
    h.Actions.updateEntry(0, e => { e.content = 'mine'; e.order = 7; });
    // 计划前外页把 order 改成第三值：content 正常写，order 留磁盘并进冲突草稿。
    h.setDiskEntry('A', 0, { order: 9 });
    await h.Actions.flushPendingSave();
    assert.equal(h.byUid('A', 0).content, 'mine');
    assert.equal(h.byUid('A', 0).order, 9, '被拒字段保留磁盘版本');
    assert.ok(h.Actions.conflictsState().some(item => Number(item.uid) === 0 && item.field === 'order'));
    // 下一笔只改已确认的 content：从刚确认值继续推进，且不把被拒的 order 写回去。
    h.Actions.updateEntry(0, e => { e.content = 'next'; });
    await h.Actions.flushPendingSave();
    assert.equal(h.byUid('A', 0).content, 'next');
    assert.equal(h.byUid('A', 0).order, 9);
    assert.equal(h.posts.length, 2);
});

test('保存失败时基线不动：失败期间的编辑仍以首次基线重算', async () => {
    const h = createSessionHarness();
    await readA(h);

    h.Actions.updateEntry(0, e => { e.content = 'first'; });
    h.failPost = () => 'fail';
    await assert.rejects(() => h.Actions.flushPendingSave());
    assert.equal(h.Actions.pendingSaveState()[0].state, 'failed');
    h.Actions.updateEntry(0, e => { e.content = 'second'; });
    h.failPost = null;
    await h.Actions.flushPendingSave();

    assert.equal(h.byUid('A', 0).content, 'second');
    assert.equal(h.Actions.hasPendingSave(), false);
});

test('排序保存失败后在原弹窗重试，必须重新发请求', async () => {
    const h = createSessionHarness();
    await readA(h);

    let failOnce = true;
    h.failPost = () => {
        if (!failOnce) return undefined;
        failOnce = false;
        return 'fail';
    };
    const first = await h.Actions.saveEntryOrder(null, new Map([[0, 5], [1, 6]]));
    assert.equal(first.status, 'failed');
    const postsAfterFirst = h.posts.length;

    const second = await h.Actions.saveEntryOrder(null, new Map([[0, 5], [1, 6]]));
    assert.equal(second.status, 'ok', '重试要真正写入，而不是 none');
    assert.equal(h.posts.length, postsAfterFirst + 1, '第二次必须是一次新的写请求');
    assert.equal(h.byUid('A', 0).order, 5);
    assert.equal(h.byUid('A', 1).order, 6);
});

test('批量首笔失败后共享列表没被污染，原处重试能写入', async () => {
    const h = createSessionHarness();
    await readA(h);

    let failOnce = true;
    h.failPost = () => {
        if (!failOnce) return undefined;
        failOnce = false;
        return 'fail';
    };
    const first = await h.Actions.batchSetExcludeRecursion([0, 1], true);
    assert.equal(first.status, 'failed');
    // 失败不该改内存：卡片此时不能显示成「已启用」
    assert.equal(h.state.entries.every(item => item.excludeRecursion !== true), true, '失败后共享列表要保持原样');

    const second = await h.Actions.batchSetExcludeRecursion([0, 1], true);
    assert.equal(second.status, 'ok');
    assert.equal(h.byUid('A', 0).excludeRecursion, true);
    assert.equal(h.byUid('A', 1).excludeRecursion, true);
});

// ---------- API 层：书级代次与三方合并 ----------

function loadApi(disk) {
    const source = readFileSync('api.js', 'utf8').replace(/^import .+;\n/gm, '').replace(/^export /gm, '');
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
    vm.runInContext(`${source}\n;globalThis.__api = API; globalThis.__fp = entryFingerprint;`, sample);
    return sample;
}

const baseEntry = () => ({ uid: 2, key: ['k2'], comment: '旧条目', content: '旧正文', order: 2, depth: 4, position: 4, disable: false });

test('API：新条目复用同一 uid 后，五个字段都不能被旧列表写进去', async () => {
    for (const field of ['content', 'key', 'order', 'depth', 'position']) {
        // 磁盘上的 uid 2 是「本插件新建后又配成新名称」的条目，代次与旧条目不同
        const disk = {
            A: {
                entries: {
                    1: { uid: 1, key: ['k1'], comment: '留着的条目', content: '正文 1' },
                    2: { ...baseEntry(), comment: 'NEW DISTINCT ENTRY' },
                },
                kelaodeEntryIds: { 1: 'T-keep', 2: 'T-new' },
            },
        };
        const sample = loadApi(disk);
        const before = [baseEntry()];                       // 旧列表里这条没有代次
        const after = [{ ...baseEntry(), [field]: field === 'content' ? 'OLD TAB EDIT' : (field === 'key' ? ['OLD'] : 42) }];
        const result = await sample.__api.saveEntryDiff('A', before, after);

        assert.equal(result.changed, 0, `${field}: 不该写入`);
        assert.equal(disk.A.entries['2'][field] == null || JSON.stringify(disk.A.entries['2'][field]) === JSON.stringify(baseEntry()[field]), true,
            `${field}: 磁盘要保持第二页灌入的值`);
        assert.equal(result.conflicts.some(item => item.uid === 2 && item.staleIdentity), true, `${field}: 要报身份冲突`);
    }
});

test('API：同标被外部改了正文、旧页改 order，两个改动都要留下', async () => {
    const disk = { A: { entries: { 2: { ...baseEntry(), content: '外部新正文', kelaodeEntryId: 'T' } } } };
    const sample = loadApi(disk);
    const before = [{ ...baseEntry(), kelaodeEntryId: 'T' }];
    const after = [{ ...before[0], order: 42 }];            // 只改 order
    const result = await sample.__api.saveEntryDiff('A', before, after);

    assert.equal(result.changed, 1, '非重叠字段照常合并');
    assert.equal(disk.A.entries['2'].order, 42, '旧页的 order 要落盘');
    assert.equal(disk.A.entries['2'].content, '外部新正文', '外部改的正文要保住');
    assert.equal(disk.A.entries['2'].kelaodeEntryId, 'T', '同标不重打标记');
});

test('API：双无标时外部改了正文、旧页改 order → 整 UID 拒绝（B1 反例）', async () => {
    const disk = { A: { entries: { 2: { ...baseEntry(), content: '外部新正文' } } } };
    const sample = loadApi(disk);
    const before = [baseEntry()];
    const after = [{ ...baseEntry(), order: 42 }];
    const result = await sample.__api.saveEntryDiff('A', before, after);

    assert.equal(result.changed, 0);
    assert.equal(disk.A.entries['2'].order, 2, 'order 不能写');
    assert.equal(disk.A.entries['2'].content, '外部新正文');
    assert.equal(result.conflicts[0].reason, 'needs-relocate');
});

test('API：新建 / 复制在条目自身写新标，旧顶层表不重建；删除只删目标', async () => {
    const disk = { A: { entries: { 1: { uid: 1, key: ['k'], comment: '源条目', content: 'x' } } } };
    const sample = loadApi(disk);
    const api = sample.__api;

    const added = await api.createEntry('A', [{ comment: '新建条目', content: '' }]);
    assert.equal(Array.isArray(added), true);
    assert.equal(typeof disk.A.entries['2'].kelaodeEntryId, 'string', '新建条目自身带新标');
    assert.equal(added[0].kelaodeEntryId, disk.A.entries['2'].kelaodeEntryId, '返回值与落盘一致');
    assert.equal(disk.A.kelaodeEntryIds, undefined, '不重建顶层旧表');
    const createdTag = disk.A.entries['2'].kelaodeEntryId;

    const copy = await api.copyEntry('A', 1, sample.__fp({ uid: 1, key: ['k'], comment: '源条目', content: 'x' }));
    assert.equal(copy.ok, true);
    assert.equal(typeof disk.A.entries['3'].kelaodeEntryId, 'string', '副本自身带新标');
    assert.notEqual(disk.A.entries['3'].kelaodeEntryId, createdTag, '副本是另一条');
    assert.equal(disk.A.kelaodeEntryIds, undefined, '仍不建顶层表');

    const removed = await api.deleteEntries('A', [{ uid: 2, identity: sample.__fp({ ...disk.A.entries['2'] }) }]);
    assert.equal(removed.removed, 1);
    assert.equal(disk.A.entries['2'], undefined, '删除只删目标');
    assert.equal(disk.A.entries['1'] !== undefined && disk.A.entries['3'] !== undefined, true, '其余条目保留');
});

test('API：uid 复用后按 uid 删除旧条目会被指纹拒绝', async () => {
    const disk = {
        A: {
            entries: { 2: { uid: 2, key: ['k2'], comment: 'NEW DISTINCT ENTRY', content: '旧正文' } },
            kelaodeEntryIds: { 2: 'T-new' },
        },
    };
    const sample = loadApi(disk);
    const staleFingerprint = sample.__fp({ ...baseEntry(), kelaodeEntryId: 'T-old' });
    const result = await sample.__api.deleteEntries('A', [{ uid: 2, identity: staleFingerprint }]);

    assert.equal(result.removed, 0);
    assert.deepEqual([...result.stale], [2]);
    assert.ok(disk.A.entries['2'], '新条目不能被过期列表删掉');
});
