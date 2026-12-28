import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

// worldbook-io.js：权威读取 + 受检写入 + 落盘核对。
// 反例来自 DOGG R5 复验：宿主全局防抖吞保存、整本旧快照覆盖、保存失败被当成成功。
const source = readFileSync('worldbook-io.js', 'utf8')
    .replace(/^import .+;\n/gm, '')
    .replace(/^export /gm, '');

function makeIo({ disk = {}, editStatus = 200, mismatch = false } = {}) {
    const cache = new Map();           // 客户端缓存：故意留成旧内容
    const calls = [];
    const emitted = [];
    const sample = {
        console, AbortSignal,
        getContext: () => ({ getRequestHeaders: () => ({ 'X-CSRF-Token': 't' }) }),
        worldInfoCache: {
            set(name, data) { cache.set(name, data); },
            get(name) { return cache.get(name); },
            delete(name) { cache.delete(name); },
        },
        event_types: { WORLDINFO_UPDATED: 'wi-updated' },
        eventSource: { async emit(kind, name) { emitted.push({ kind, name, self: sample.io.isSelfWrite(name) }); } },
        logger: { warn() {}, info() {}, error() {} },
        fetch: async (url, params) => {
            const body = JSON.parse(params.body);
            calls.push({ url, body, cache: params.cache });
            if (url.includes('/api/worldinfo/get')) {
                if (!(body.name in disk)) return { status: 404, ok: false };
                return { ok: true, status: 200, json: async () => JSON.parse(JSON.stringify(disk[body.name])) };
            }
            if (url.includes('/api/worldinfo/names')) {
                return { ok: true, status: 200, json: async () => Object.keys(disk) };
            }
            if (editStatus !== 200) return { ok: false, status: editStatus };
            disk[body.name] = mismatch ? { entries: { 9: { uid: 9 } } } : JSON.parse(JSON.stringify(body.data));
            return { ok: true, status: 200 };
        },
    };
    sample.io = null;
    vm.createContext(sample);
    vm.runInContext(`${source}\n;globalThis.__io = { readBookFromDisk, writeBookChecked, stableStringify, isSelfWrite, forgetBook };`, sample);
    sample.io = sample.__io;
    return { io: sample.io, cache, calls, disk, emitted };
}

test('权威读取绕开客户端缓存：返回磁盘内容并带 no-cache', async () => {
    const { io, cache, calls, disk } = makeIo({ disk: { A: { entries: { 1: { uid: 1, comment: 'A-1' } } } } });
    cache.set('A', { entries: { 1: { uid: 1, comment: '旧的缓存' } } });

    const data = await io.readBookFromDisk('A');
    assert.equal(data.entries[1].comment, 'A-1');
    assert.equal(calls[0].cache, 'no-cache');
    assert.equal(cache.get('A').entries[1].comment, 'A-1', '读完顺手把宿主缓存对齐');
    assert.equal(await io.readBookFromDisk('NOPE'), null, '不存在的书返回 null');
});

test('受检写入：等原生接口返回、对齐缓存、回读一致才算成功', async () => {
    const { io, cache, calls, disk, emitted } = makeIo({ disk: {} });
    const data = { entries: { 1: { uid: 1, comment: 'new' } } };
    assert.equal(await io.writeBookChecked('A', data), true);
    assert.equal(calls.filter(item => item.url.includes('/edit')).length, 1);
    assert.equal(calls.at(-1).url, '/api/worldinfo/get', '保存后要回读核对');
    assert.equal(disk.A.entries[1].comment, 'new');
    assert.equal(cache.get('A').entries[1].comment, 'new');
    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].self, true, '自己发起的更新在事件里打标，面板不必再重载');
    assert.equal(io.isSelfWrite('A'), false, '事件结束后标记清掉');
});

test('非 2xx 必须抛错，不能当成保存成功', async () => {
    const { io } = makeIo({ disk: {}, editStatus: 500 });
    await assert.rejects(() => io.writeBookChecked('A', { entries: {} }), /HTTP 500/);
});

test('回读与写入不一致要报落盘核对失败', async () => {
    const { io } = makeIo({ disk: {}, mismatch: true });
    await assert.rejects(() => io.writeBookChecked('A', { entries: { 1: { uid: 1 } } }), /落盘核对失败/);
});

test('stableStringify 与键序无关，能看出真实差异', () => {
    const { io } = makeIo();
    assert.equal(io.stableStringify({ a: 1, b: [2, { d: 4, c: 3 }] }), io.stableStringify({ b: [2, { c: 3, d: 4 }], a: 1 }));
    assert.notEqual(io.stableStringify({ a: 1 }), io.stableStringify({ a: 2 }));
});

test('删书后宿主缓存摘掉，权威读取读不到', async () => {
    const { io, cache, disk } = makeIo({ disk: { A: { entries: {} } } });
    await io.readBookFromDisk('A');
    io.forgetBook('A');
    assert.equal(cache.has('A'), false);
    delete disk.A;
    assert.equal(await io.readBookFromDisk('A'), null);
});
