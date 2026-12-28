// R9-B2.3 补充回归：改名未知/旧名重建、待核对恢复、旧页与 B 的写权、新建未落盘与待核对恢复。
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const url = pathToFileURL(process.cwd() + '/tests/session-harness.mjs');
const harness = readFileSync(url, 'utf8')
    .replaceAll("from '../", "from '" + new URL('../', url).href)
    .replace('import.meta.url', JSON.stringify(url.href));
const { createSessionHarness, entry, tick } = await import('data:text/javascript;base64,' + Buffer.from(harness).toString('base64'));
import * as identity from '../worldbook-identity.js';

const source = path => readFileSync(path, 'utf8').replace(/\r/g, '');
const strip = s => s.replace(/^import .+;\n/gm, '').replace(/^export /gm, '');
const clone = value => structuredClone(value);

async function setup() {
    const h = createSessionHarness();
    h.state.bindings = {};
    h.seed('A', [entry(1, 'old', { kelaodeEntryId: 'TA' })]);
    h.seed('B', [entry(1, 'other', { kelaodeEntryId: 'TB' })]);
    await h.loadNow('A');
    h.trace = [];
    h.events = [];
    h.editMode = 'ok';
    h.deleteMode = 'ok';
    h.deleteIssued = false;
    h.listFail = false;
    h.failGet = null;
    h.apiFailGet = null;
    h.getStatus = null;
    const onNotify = async name => {
        if (name !== 'X') return;
        h.events.push({ name, depth: h.depthNow() });
        if (h.listener) await h.listener(name);
    };
    h.onNotify(onNotify);
    const context = {
        ...h.context, characters: [], getRequestHeaders: () => ({}),
        saveSettingsDebounced() {}, saveMetadataDebounced() {},
        async updateWorldInfoList() { if (h.listFail) throw new Error('list unavailable'); },
    };
    const env = {
        ...identity, structuredClone, AbortSignal, performance, console, getContext: () => ({ ...context }),
        worldInfoCache: h.cache, world_info: { charLore: [] }, world_names: ['A', 'B'], selected_world_info: [],
        STATE: h.state, CONFIG: {}, getCharaFilename: () => 'a.png',
        logger: { info() {}, warn() {}, error() {}, debug() {} }, toastr: { warning() {}, error() {}, success() {} },
        document: { getElementById: () => null, createElement: () => ({ style: {}, classList: { toggle() {} }, remove() {} }), body: { appendChild() {} } },
        event_types: { WORLDINFO_UPDATED: 'updated' }, eventSource: { on() {}, emit: (type, name) => onNotify(name) },
        async fetch(requestUrl, options) {
            const { name, data } = JSON.parse(options.body || '{}');
            const response = (status, obj) => ({ ok: status === 200, status, json: async () => clone(obj) });
            h.trace.push(requestUrl.split('/').pop() + (requestUrl === '/api/worldinfo/names' ? '' : ' ' + name));
            if (requestUrl === '/api/worldinfo/get') {
                if (h.apiFailGet && h.apiFailGet(name)) return response(500, {});
                return h.disk.has(name) ? response(200, h.disk.get(name)) : response(404);
            }
            if (requestUrl === '/api/worldinfo/names') return response(200, [...h.disk.keys()]);
            if (requestUrl === '/api/worldinfo/edit') {
                if (h.editMode === 'fail') return response(500);
                if (h.editMode === 'not-applied') throw new Error('edit request lost before write');
                h.disk.set(name, data);
                if (h.editMode === 'lost') throw new Error('edit reply lost');
                return response(200);
            }
            if (requestUrl === '/api/worldinfo/delete') {
                if (h.deleteMode === 'fail') return response(500);
                if (h.deleteMode === 'lost-not-deleted') throw new Error('delete request lost before delete');
                h.disk.delete(name);
                h.deleteIssued = true;
                if (h.deleteMode === 'lost') throw new Error('delete reply lost');
                return response(200);
            }
            if (requestUrl === '/api/characters/merge-attributes') return response(500);
            throw new Error('Unexpected ' + requestUrl);
        },
    };
    const api = strip(source('api.js'))
        .replace("const { saveBookChecked } = await import('./worldbook-regex.js');", '')
        .replace(/const \[\{ relinkLayoutBook \}, \{ persistLayoutRelink \}\] = await Promise\.all\(\[\s*import\('\.\/layout-store\.js'\), import\('\.\/layout-runtime\.js'\),\s*\]\);/,
            'const relinkLayoutBook = s => s; const persistLayoutRelink = async () => {};');
    const save = strip(source('worldbook-regex.js').match(/export async function saveBookChecked[\s\S]*?\n}/)[0]);
    vm.runInNewContext([strip(source('worldbook-io.js')), save, api, 'globalThis.real = API;'].join('\n'), env);
    h.API.createWorldbook = name => env.real.createWorldbook(name);
    h.API.renameWorldbook = async (...args) => h.report = await env.real.renameWorldbook(...args);
    h.traceState = () => JSON.stringify({
        trace: h.trace, events: h.events, entryPosts: h.posts.map(p => p.name), report: h.report,
        books: [...h.disk.keys()], errors: h.errors, owner: h.EntryWrites.capture()?.book,
        reservedA: h.EntryWrites.isReserved('A'), reservedX: h.EntryWrites.isReserved('X'),
    });
    return h;
}

test('B2.3 改名：删旧未知且复核读失败 → 旧页不可写、B 可编辑；恢复后结清旧实例且新实例只通知一次', async () => {
    const h = await setup();
    const oldToken = h.EntryWrites.capture();
    h.deleteMode = 'lost'; // 服务端删掉 A，但回包丢失
    h.apiFailGet = name => h.deleteIssued && (name === 'A' || name === 'X');
    await h.Actions.actionRename();
    assert.equal(h.report.ok, false, h.traceState());
    assert.equal(h.report.stage, 'delete-old-unknown', h.traceState());
    assert.equal(h.report.unknown, true, h.traceState());
    assert.equal(h.report.oldExists, null, h.traceState());
    assert.equal(h.report.newExists, null, h.traceState());
    assert.equal(h.disk.has('A'), false);
    assert.equal(h.disk.has('X'), true);
    assert.equal(h.EntryWrites.isReserved('A'), true, '结果未知期间旧名预留保留');
    assert.equal(h.events.length, 0, '未确认前不发布新实例通知');
    assert.equal(h.Actions.updateEntry(1, e => { e.content = 'late edit'; }, oldToken), false);
    await h.Actions.flushBookSession('A', { waitForInflight: true });
    assert.equal(h.disk.has('A'), false, '旧凭据不能复活已删除的旧书');
    // 另一书 B 不受旧名预留影响，仍可加载、编辑、落盘
    await h.loadNow('B');
    h.type(1, 'content', 'B edit');
    await h.Actions.flushBookSession('B', { waitForInflight: true });
    assert.equal(h.byUid('B', 1).content, 'B edit');
    assert.equal(h.posts.filter(p => p.name === 'B').length, 1);
    // 读取恢复：加载新名时只读复核两个名字，结清旧实例与新实例一次，不重放改名
    h.apiFailGet = null;
    const editCount = h.trace.filter(t => t === 'edit X').length;
    const deleteCount = h.trace.filter(t => t === 'delete A').length;
    await h.loadNow('X');
    assert.equal(h.state.currentBookName, 'X', h.traceState());
    assert.equal(h.Actions.isBookAlive('A'), false, h.traceState());
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.equal(h.EntryWrites.isReserved('X'), false);
    assert.equal(h.Actions.sessionFor('X').incarnation, 1, '恢复只换代一次');
    assert.equal(h.events.length, 1, h.traceState());
    assert.equal(h.events[0].depth, 0, h.traceState());
    assert.equal(h.trace.filter(t => t === 'edit X').length, editCount, '恢复不重发 edit X');
    assert.equal(h.trace.filter(t => t === 'delete A').length, deleteCount, '恢复不重发 delete A');
    // 旧页凭据在恢复后仍不能写进后来重建的同名 A
    const rebound = clone(h.disk.get('X'));
    rebound.entries[1].comment = 'different book';
    h.nativeWrite('A', rebound);
    assert.equal(h.Actions.updateEntry(1, e => { e.content = 'late edit'; }, oldToken), false);
    await h.Actions.flushBookSession('A', { waitForInflight: true });
    assert.equal(h.byUid('A', 1).content, 'old');
    assert.equal(h.posts.filter(p => p.name === 'A').length, 0);
});

test('B2.3 改名：删旧未知时旧名已被别的页面改名重建 → 恢复作废旧凭据但保留重建的新书，另一书仍可编辑', async () => {
    const h = await setup();
    const oldToken = h.EntryWrites.capture();
    h.deleteMode = 'lost';
        h.apiFailGet = name => h.deleteIssued && (name === 'A' || name === 'X');
    await h.Actions.actionRename();
    assert.equal(h.report.stage, 'delete-old-unknown', h.traceState());
    const copy = clone(h.disk.get('X'));
    copy.entries[1].comment = 'different book';
    copy.entries[1].content = 'recreated body';
    h.nativeWrite('A', copy); // 另页删后重建同名 A，同 UID 同标记但内容不同
    h.apiFailGet = null;
    await h.loadNow('A'); // 权威恢复：旧名存在但已不是原书
    assert.equal(h.state.currentBookName, 'A');
    assert.equal(h.byUid('A', 1).content, 'recreated body', '重建的新书保留');
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.equal(h.EntryWrites.isReserved('X'), false);
    assert.equal(h.events.length, 1, h.traceState());
    assert.equal(h.events[0].depth, 0, h.traceState());
    assert.equal(h.Actions.updateEntry(1, e => { e.content = 'late edit'; }, oldToken), false, '旧凭据必须失效');
    await h.Actions.flushBookSession('A', { waitForInflight: true });
    assert.equal(h.byUid('A', 1).content, 'recreated body');
    assert.equal(h.posts.filter(p => p.name === 'A').length, 0);
    // B 仍可编辑
    await h.loadNow('B');
    h.type(1, 'content', 'B edit');
    await h.Actions.flushBookSession('B', { waitForInflight: true });
    assert.equal(h.byUid('B', 1).content, 'B edit');
    assert.equal(h.posts.filter(p => p.name === 'B').length, 1);
});

test('B2.3 改名：删旧请求丢失但旧名原样仍在 → 两本都在、旧页与 B 都能继续编辑', async () => {
    const h = await setup();
    const oldToken = h.EntryWrites.capture();
    h.deleteMode = 'lost-not-deleted'; // 回包丢失，但服务端没删 A
    await h.Actions.actionRename();
    assert.equal(h.report.ok, false, h.traceState());
    assert.equal(h.report.oldExists, true, h.traceState());
    assert.equal(h.report.newExists, true, h.traceState());
    assert.equal(h.disk.has('A'), true);
    assert.equal(h.disk.has('X'), true);
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.equal(h.EntryWrites.isReserved('X'), false);
    assert.equal(h.events.length, 1, h.traceState());
    assert.equal(h.events[0].depth, 0, h.traceState());
    // 旧页原书仍是原实例，仍可写
    h.Actions.updateEntry(1, e => { e.content = 'old page edit'; }, oldToken);
    await h.Actions.flushBookSession('A', { waitForInflight: true });
    assert.equal(h.byUid('A', 1).content, 'old page edit');
    assert.equal(h.posts.filter(p => p.name === 'A').length, 1);
    // 另一书 B 仍可编辑
    await h.loadNow('B');
    h.type(1, 'content', 'B edit');
    await h.Actions.flushBookSession('B', { waitForInflight: true });
    assert.equal(h.byUid('B', 1).content, 'B edit');
    assert.equal(h.posts.filter(p => p.name === 'B').length, 1);
});

for (const recovery of ['retryCreate', 'loadBook']) {
    test(`B2.3 新建：edit 已落盘但核对读失败 → 待核对不重发；${recovery === 'retryCreate' ? '再次新建只确认' : 'loadBook 恢复'}一次`, async () => {
        const h = await setup();
        h.editMode = 'lost'; // edit X 已写入磁盘但回包丢失
        h.apiFailGet = name => name === 'X'; // API 的写后读回失败
        await h.Actions.actionCreateNew();
        assert.equal(h.disk.has('X'), true, h.traceState());
        assert.equal(h.trace.filter(t => t === 'edit X').length, 1);
        assert.equal(h.EntryWrites.isReserved('X'), true);
        assert.equal(h.events.length, 0, '未确认前不通知');
        assert.equal(h.state.currentBookName, 'A');
        assert.equal(h.errors.some(x => x.includes('创建失败')), false, h.traceState());
        // 待核对读取仍失败：再次操作也不得重发 edit
        h.getStatus = name => name === 'X' ? 'error' : null;
        await h.Actions.actionCreateNew();
        assert.equal(h.trace.filter(t => t === 'edit X').length, 1);
        assert.equal(h.EntryWrites.isReserved('X'), true);
        // 读取恢复：按权威读确认已创建的同一本
        h.getStatus = null;
        h.apiFailGet = null;
        if (recovery === 'loadBook') {
            await h.loadNow('X');
            assert.equal(h.state.currentBookName, 'X');
        } else {
            await h.Actions.actionCreateNew();
            assert.equal(h.state.currentBookName, 'A', '确认已存在后不另起新书、不偷切页面');
        }
        assert.equal(h.disk.has('X'), true);
        assert.equal(h.trace.filter(t => t === 'edit X').length, 1, '恢复不重发 edit X');
        assert.equal(h.Actions.sessionFor('X').incarnation, 1, '只结算一次新实例');
        assert.equal(h.EntryWrites.isReserved('X'), false);
        assert.equal(h.events.length, 1, h.traceState());
        assert.equal(h.events[0].depth, 0, h.traceState());
    });
}

test('B2.3 新建：请求未落盘且查不到文件 → 明确失败、不占预留，恢复后可正常重试', async () => {
    const h = await setup();
    h.editMode = 'not-applied';
    await h.Actions.actionCreateNew();
    assert.equal(h.disk.has('X'), false, h.traceState());
    assert.equal(h.trace.filter(t => t === 'edit X').length, 1);
    assert.equal(h.EntryWrites.isReserved('X'), false);
    assert.equal(h.events.length, 0);
    assert.equal(h.errors.some(x => x.includes('创建失败')), true, '未落盘要明确报失败');
    h.editMode = 'ok';
    await h.Actions.actionCreateNew();
    assert.equal(h.disk.has('X'), true, h.traceState());
    assert.equal(h.trace.filter(t => t === 'edit X').length, 2, '恢复后重试只再发一笔');
    assert.equal(h.state.currentBookName, 'X');
    assert.equal(h.EntryWrites.isReserved('X'), false);
    assert.equal(h.events.length, 1, h.traceState());
    assert.equal(h.events[0].depth, 0, h.traceState());
});
