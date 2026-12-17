import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { ENTRY_TAG, ENTRY_TAGS_KEY, entryFingerprint, freshTag, parseUid, planEntryDiff, readEntryTags } from '../worldbook-identity.js';

// api.js 的写盘语义（R6）：
// 读基准 = 磁盘上的当前内容；只三方合并改动过的字段；增删按磁盘 uid 排；
// 另一页面的写入不会被整本旧快照抹掉。反例来自 DOGG R5 复现的「跨页面编辑」。
const source = readFileSync('api.js', 'utf8')
    .replace(/^import .+;\n/gm, '')
    .replace(/^export /gm, '');

const clone = value => JSON.parse(JSON.stringify(value));

function makeApi(diskInit = {}) {
    const disk = clone(diskInit);
    const writes = [];
    const sample = {
        console, structuredClone: value => structuredClone(value),
        ENTRY_TAG, ENTRY_TAGS_KEY, entryFingerprint, freshTag, parseUid, planEntryDiff, readEntryTags,
        getContext: () => ({
            getRequestHeaders: () => ({}),
            loadWorldInfo: async name => (name in disk ? clone(disk[name]) : null),
            characters: [], characterId: 0,
            updateWorldInfoList: async () => {},
        }),
        getCharaFilename: () => 'a.png',
        world_info: { charLore: [] },
        world_names: Object.keys(disk),
        selected_world_info: [],
        worldInfoCache: { set() {}, delete() {} },
        CONFIG: { settingsKey: 'k' },
        STATE: {},
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        // 真实的 worldbook-io 语义：权威读盘 + 受检写入
        readBookFromDisk: async name => (name in disk ? clone(disk[name]) : null),
        writeBookChecked: async (name, data) => {
            writes.push({ name, data: clone(data) });
            disk[name] = clone(data);
            return true;
        },
        stableStringify: value => JSON.stringify(value),
        forgetBook: name => { delete disk[name]; },
        event_types: {}, eventSource: { on() {} },
        AbortSignal, performance,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
        document: { getElementById: () => null, createElement: () => ({ style: {}, classList: { toggle() {} } }), body: { appendChild() {} } },
        toastr: { error() {}, warning() {}, success() {} },
    };
    vm.createContext(sample);
    vm.runInContext(`${source}\n;globalThis.__api = API;`, sample);
    return { api: sample.__api, disk, writes };
}

const E = (uid, comment, content = `c-${uid}`) => ({ uid, comment, content });

test('跨页面：另一页改过的字段和新增条目都保住，只写自己改的那一处', async () => {
    const { api, disk } = makeApi({
        A: { entries: { 1: E(1, 'A1'), 2: E(2, 'A2') } },
    });
    // 本页加载时的快照
    const before = [E(1, 'A1'), E(2, 'A2')];
    // 另一页面：改 A/2、加 uid 3
    disk.A.entries['2'] = E(2, 'A2-page2');
    disk.A.entries['3'] = E(3, 'A3-page2');
    // 本页只改了 A/1
    const after = [{ ...E(1, 'A1-edit') }, E(2, 'A2')];

    const result = await api.saveEntryDiff('A', before, after);
    assert.equal(result.ok, true);
    assert.equal(result.changed, 1);
    assert.deepEqual([...result.changedUids], [1]);
    assert.deepEqual(result.conflicts, []);
    assert.equal(typeof result.tags['1'], 'string', '同一笔带回本页补的标记');
    assert.equal(disk.A.entries['1'].comment, 'A1-edit');
    assert.equal(disk.A.entries['2'].comment, 'A2-page2', '另一页面的修改不被抹掉');
    assert.ok(disk.A.entries['3'], '另一页面新增的条目不被抹掉');
});

test('两边都改同一个字段：保留磁盘版本并报冲突，不静默覆盖', async () => {
    const { api, disk } = makeApi({ A: { entries: { 1: E(1, 'A1') } } });
    const before = [E(1, 'A1')];
    disk.A.entries['1'] = E(1, 'A1-page2');
    const after = [E(1, 'A1-edit')];

    const result = await api.saveEntryDiff('A', before, after);
    assert.equal(result.ok, true);
    assert.equal(result.changed, 0);
    assert.equal(JSON.stringify(result.conflicts), JSON.stringify([{
        uid: 1, fields: ['comment'], staleIdentity: true, reason: 'needs-relocate',
    }]));
    assert.equal(disk.A.entries['1'].comment, 'A1-page2');
});

test('条目在别处被删：报告删除冲突，不复活', async () => {
    const { api, disk } = makeApi({ A: { entries: { 1: E(1, 'A1') } } });
    const before = [E(1, 'A1'), E(2, 'A2')];
    delete disk.A.entries['2'];
    const after = [E(1, 'A1'), E(2, 'A2-edit')];

    const result = await api.saveEntryDiff('A', before, after);
    assert.equal(JSON.stringify(result.conflicts), JSON.stringify([{ uid: 2, fields: [], deleted: true }]));
    assert.equal(disk.A.entries['2'], undefined, '已经被删的条目不能写回来');
});

test('API：键错位 / 别名键不写入，原始 JSON 完全不变（B1.1）', async () => {
    const weird = {
        A: {
            entries: {
                '01': { uid: 1, key: ['k'], comment: 'one', content: 'one', order: 0, kelaodeEntryId: 'T' },
                '1': { uid: 3, key: ['k'], comment: 'three', content: 'three', order: 0, kelaodeEntryId: 'U' },
            },
        },
    };
    const { api, disk, writes } = makeApi(weird);
    const before = [{ uid: 1, key: ['k'], comment: 'one', content: 'one', order: 0, kelaodeEntryId: 'T' }];
    const after = [{ ...before[0], order: 42 }];
    const result = await api.saveEntryDiff('A', before, after);
    assert.equal(result.changed, 0);
    assert.deepEqual(disk, weird, '拒写时原始 JSON 不变');
    assert.equal(writes.length, 0);
    assert.equal(result.conflicts[0]?.reason, 'missing-target');
});

test('新增条目按磁盘最大 uid 排，不跟另一页面撞号', async () => {
    const { api, disk } = makeApi({ A: { entries: { 1: E(1, 'A1') } } });
    disk.A.entries['3'] = E(3, 'A3-page2');

    const added = await api.createEntry('A', [{ comment: '新建', content: '' }]);
    assert.equal(added.length, 1);
    assert.equal(added[0].uid, 4);
    assert.equal(Object.keys(disk.A.entries).sort().join(','), '1,3,4');
});

test('删除条目只按 uid 删，另一页面新增的条目不受影响', async () => {
    const { api, disk } = makeApi({ A: { entries: { 1: E(1, 'A1'), 2: E(2, 'A2') } } });
    disk.A.entries['3'] = E(3, 'A3-page2');

    const removal = await api.deleteEntries('A', [2]);
    assert.equal(removal.ok, true);
    assert.equal(removal.removed, 1);
    assert.equal(Object.keys(disk.A.entries).sort().join(','), '1,3');
});

test('整表保存以磁盘为基准合并，不丢另一页面的条目', async () => {
    const { api, disk } = makeApi({ A: { entries: { 1: E(1, 'A1') } } });
    disk.A.entries['3'] = E(3, 'A3-page2');

    assert.equal(await api.saveBookEntries('A', [E(2, 'A2-new')]), true);
    assert.equal(Object.keys(disk.A.entries).sort().join(','), '1,2,3');
    assert.equal(disk.A.entries['2'].comment, 'A2-new');
});

test('书已经不在了就不再写（删书后迟到的保存不建回）', async () => {
    const { api, writes } = makeApi({});
    assert.equal(await api.saveBookEntries('GONE', [E(1, 'x')]), false);
    assert.equal(writes.length, 0);
    assert.equal((await api.saveEntryDiff('GONE', [], [E(1, 'x')])).ok, false);
});
