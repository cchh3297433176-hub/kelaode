// R9-B2 门槛：书实例、结构操作屏障与书级操作在挂起点/切书/重建/双击/监听器重入下的行为。
// 真实 actions.js + 会话 + 纯结构计划，只换宿主与 I/O。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHarness, entry, tick } from './session-harness.mjs';
import { ENTRY_TAG } from '../worldbook-identity.js';

const tagged = (uid, content, tag, extra = {}) => entry(uid, content, { kelaodeEntryId: tag, ...extra });
const drafts = h => h.Actions.conflictsState();
const waitFor = async (fn, timeout = 2000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        if (fn()) return true;
        await tick(20);
    }
    return false;
};

test('B2 门槛：等 flush 时切书，结构操作取消，编辑照常写回原书，新书零触碰', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'a', 'T1')]);
    h.seed('B', [tagged(1, 'b', 'T2')]);
    await h.loadNow('A');
    const gate = h.deferred();
    h.beforePost = async (name, data, index) => {
        if (name === 'A' && index === 1) await gate.promise;
    };
    h.Actions.updateEntry(1, e => { e.content = 'a-edited'; });
    const op = h.Actions.addNewEntry();
    await tick(20);
    // flush 挂在 POST 上时切到 B
    const switching = h.loadNow('B');
    await tick(20);
    gate.resolve();
    const result = await op;
    await switching;
    assert.equal(result, false, '切书后结构操作取消');
    assert.equal(h.posts.length, 1, '只有编辑那一笔 POST');
    assert.equal(h.byUid('A', 1).content, 'a-edited', 'A 的编辑照常落盘');
    assert.equal(h.diskEntries('A').length, 1, '没有新建条目');
    assert.equal(h.byUid('B', 1).content, 'b', 'B 没被碰');
});

test('B2 门槛：排队期间换聊天，结构操作取消', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'a', 'T1')]);
    await h.loadNow('A');
    // 先占住写队列：在队列外换聊天，等操作真正排队时上下文已变
    const gate = h.deferred();
    let queued = false;
    h.beforePost = async (name, data, index) => {
        if (!queued && index === 1) { queued = true; await gate.promise; }
    };
    h.Actions.updateEntry(1, e => { e.content = 'a-edited'; });
    const flushing = h.Actions.flushPendingSave({ waitForInflight: true });
    await tick(20);
    assert.equal(queued, true, 'flush 挂在 POST 上，写队列被占');
    const op = h.Actions.addNewEntry();
    await tick(10);
    h.context.chatId = 'chat-2';
    gate.resolve();
    await flushing;
    const result = await op;
    assert.equal(result, false, '上下文换了以后不写');
    assert.equal(h.posts.length, 1, '只有编辑那一笔');
    assert.equal(h.diskEntries('A').length, 1);
});

test('B2 门槛：GET 已取旧快照后被外页改目标，复制/删除取消且零 edit', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'one', 'T1'), tagged(2, 'two', 'T2')]);
    await h.loadNow('A');
    const gate = h.deferred();
    let held = false;
    // 结构操作自己的锁内权威读是第 2 次 GET（第 1 次是 loadBook）
    h.beforeGet = async (name, snapshot, record) => {
        if (!held && h.gets.length >= 2) { held = true; await gate.promise; }
    };
    const op = h.Actions.duplicateEntry(1);
    await tick(20);
    assert.equal(held, true, '结构操作的权威读已取到旧快照');
    h.setDiskEntry('A', 1, { content: 'CHANGED' });
    gate.resolve();
    assert.equal(await op, false, '目标变化后取消');
    assert.equal(h.posts.length, 0, '零 POST');
    assert.equal(h.diskEntries('A').length, 2, '没有新增副本');
});

test('B2 门槛：POST 已落盘但核对读不到 → posted-unverified，保留票据不重放；核对后结清', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'one', 'T1')]);
    await h.loadNow('A');
    // GET 1=load、2=结构锁内读、3=POST 前复核；第 4 次（POST 后回读）起失败
    h.failGet = (name, index) => index >= 4;
    const first = await h.Actions.addNewEntry();
    assert.equal(first, false, '核对不到不能当成功');
    assert.equal(h.posts.length, 1, '只发一次');
    assert.equal(h.diskEntries('A').length, 2, 'POST 其实已落盘');
    // 再次点击：未确认操作先只读核对，读失败 → 仍挡住
    assert.equal(await h.Actions.addNewEntry(), false, '证据不足继续阻止');
    assert.equal(h.posts.length, 1, '不重放');
    // 读恢复：先只读核对确认上次已生效（结清），本次才执行
    h.failGet = null;
    const second = await h.Actions.addNewEntry();
    assert.equal(second, true, '核对已生效后，新的操作可以执行');
    assert.equal(h.posts.length, 2, '新操作是新 POST，不是重放');
    assert.equal(h.diskEntries('A').length, 3);
});

test('B2 门槛：结构操作双击只发一次 POST', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'one', 'T1')]);
    await h.loadNow('A');
    const gate = h.deferred();
    h.beforePost = async (name, data, index) => {
        if (index === 1) await gate.promise;
    };
    const first = h.Actions.addNewEntry();
    await tick(10);
    const second = h.Actions.addNewEntry();
    await tick(10);
    gate.resolve();
    const results = await Promise.all([first, second]);
    assert.equal(results.filter(Boolean).length, 1, '只成功一次');
    assert.equal(h.posts.length, 1, '双击只发一次 POST');
    assert.equal(h.diskEntries('A').length, 2, '只新建一条');
});

test('B2 门槛：删除明确失败解除预留并保书；未知且核对不到保留预留，核对后才解除', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'a', 'T1')]);
    await h.loadNow('A');
    // 明确失败：API.deleteWorldbook 返回 false
    const original = h.API.deleteWorldbook;
    let mode = 'false';
    h.API.deleteWorldbook = async name => {
        if (mode === 'false') return false;
        if (mode === 'throw') throw new Error('删除世界书失败（HTTP 500）');
        if (mode === 'unknown') { diskDelete(name); throw new Error('network dropped'); }
        return original(name);
    };
    const diskDelete = name => h.disk.delete(name);
    const first = await h.Actions.deleteBookWithBarrier('A');
    assert.equal(first.ok, false);
    assert.equal(h.EntryWrites.isReserved('A'), false, '明确失败解除预留');
    assert.equal(h.disk.has('A'), true, '书还在');
    // 未知且核对不到（读取失败）：保留预留。load(1)、删除失败两读(2,3)、基线(4)、版本复核(5) 成功，删除后的核对读(6)起失败
    mode = 'unknown';
    h.failGet = (name, index) => index >= 6;
    const second = await h.Actions.deleteBookWithBarrier('A');
    assert.equal(second.ok, false);
    assert.equal(second.stage, 'unknown');
    assert.equal(h.EntryWrites.isReserved('A'), true, '未知保留预留');
    // 再次调用：先只读核对，确认书已不在 → 结清并按成功处理
    h.failGet = null;
    const third = await h.Actions.deleteBookWithBarrier('A');
    assert.equal(third.ok, true, '核对确认书已不在');
    assert.equal(h.EntryWrites.isReserved('A'), false, '结清后解除预留');
});

test('B2 门槛：删 A 后同名导入重建，新书是独立实例，旧实例不再复活', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'old', 'TOLD')]);
    await h.loadNow('A');
    h.Actions.updateEntry(1, e => { e.content = 'DRAFT'; });
    const deleted = await h.Actions.deleteBookWithBarrier('A');
    assert.equal(deleted.ok, true, '删除成功');
    assert.equal(h.disk.has('A'), false, 'A 已删');
    assert.equal(h.posts.length, 1, '删前把草稿落盘一次');
    assert.equal(h.posts[0].data.entries['1'].content, 'DRAFT', '删前把草稿落盘保住了');
    assert.equal(h.Actions.isBookAlive('A'), false, '旧 A 标记为删除');
    // 同名导入重建（新书）
    h.seed('A', [tagged(1, 'reborn', 'TNEW')]);
    const file = { name: 'a.json', async text() { return JSON.stringify({ entries: { 1: { uid: 1, content: 'imported', kelaodeEntryId: 'TOLD' } } }); } };
    h.Actions.confirmBookUpdate = async () => ({ confirmed: true, updateRegex: false });
    await h.Actions.actionHandleImport(file, 'A');
    await tick(50);
    assert.equal(h.byUid('A', 1).content, 'imported');
    assert.notEqual(h.byUid('A', 1)[ENTRY_TAG], 'TOLD', '导入旧标不沿用');
    // 新实例可以正常编辑
    h.Actions.updateEntry(1, e => { e.content = 'new-edit'; });
    await h.Actions.flushPendingSave({ waitForInflight: true });
    assert.equal(h.byUid('A', 1).content, 'new-edit');
});

test('B2 门槛：改名目标已存在 → 取消；写新失败 → 旧书保留且不改代；删旧失败 → 报告两名状态', async () => {
    for (const mode of ['exists', 'write-new', 'delete-old']) {
        const h = createSessionHarness();
        h.seed('A', [tagged(1, 'a', 'T1')]);
        if (mode === 'exists') h.seed('X', [tagged(1, 'x', 'TX')]);
        await h.loadNow('A');
        h.context.characterId = 0;
        const calls = [];
        h.API.renameWorldbook = async (from, to) => {
            calls.push({ from, to });
            if (mode === 'write-new') {
                h.disk.set(to, { entries: { 1: { uid: 1, content: 'a', kelaodeEntryId: 'T1' } } });
                throw new Error('HTTP 500');
            }
            if (mode === 'delete-old') {
                h.disk.set(to, { ...h.disk.get(from) });
                throw new Error('删除世界书失败（HTTP 500）');
            }
            h.disk.set(to, h.disk.get(from));
            h.disk.delete(from);
            return { ok: true };
        };
        await h.Actions.actionRename();
        if (mode === 'exists') {
            assert.equal(calls.length, 0, '目标已存在时不调用改名');
            assert.equal(h.disk.get('A').entries['1'].content, 'a');
            assert.equal(h.disk.get('X').entries['1'].content, 'x');
        } else if (mode === 'write-new') {
            assert.equal(h.disk.has('A'), true, '写新失败保留旧书');
            assert.equal(h.Actions.sessionFor('A').incarnation, 0, '不换代');
        } else {
            assert.equal(h.disk.has('A'), true, '旧书还在（API 抛错前没删）');
            assert.equal(h.Actions.sessionFor('A').incarnation, 0, '失败不换代');
        }
    }
});

test('B2 门槛：通知监听器重入写队列不卡死', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'a', 'T1')]);
    await h.loadNow('A');
    // 监听器在通知时再发起一次结构操作（入队）：不能死锁
    let triggered = false;
    h.getListeners('worldinfo-updated').push(async () => {
        if (triggered) return;
        triggered = true;
        await tick(5);
        h.Actions.addNewEntry().catch(() => {});
    });
    const result = await h.Actions.addNewEntry();
    assert.equal(result, true, '第一次新建成功');
    await tick(80);
    assert.equal(h.diskEntries('A').length >= 2, true, '没有卡死，条目已落盘');
});

test('B2 门槛：书级操作单飞——删书未完成时另一个书级操作被挡', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'a', 'T1')]);
    h.seed('B', [tagged(1, 'b', 'T2')]);
    await h.loadNow('A');
    const gate = h.deferred();
    let deleteCalls = 0;
    h.API.deleteWorldbook = async name => {
        deleteCalls += 1;
        await gate.promise;
        h.disk.delete(name);
        return true;
    };
    const deleting = h.Actions.actionDelete();
    await tick(20);
    const second = await h.Actions.actionDelete();
    assert.equal(second, undefined, '上一个书级操作没完成时直接返回');
    assert.equal(deleteCalls, 1, '只有一个删除请求');
    gate.resolve();
    await deleting;
    assert.equal(h.disk.has('A'), false, '第一个删除完成');
});

test('B2 门槛：外部同名整体替换在 load 时作废旧实例并重读新书', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'old1', 'T1'), tagged(2, 'old2', 'T2')]);
    await h.loadNow('A');
    const before = h.Actions.sessionFor('A').instanceId;
    // 外部把整本书换成全新标记的新条目
    h.nativeWrite('A', { entries: {
        1: { uid: 1, content: 'new1', kelaodeEntryId: 'X1', comment: 'new1', key: [], constant: false, disable: false, order: 0, position: 1 },
        2: { uid: 2, content: 'new2', kelaodeEntryId: 'X2', comment: 'new2', key: [], constant: false, disable: false, order: 0, position: 1 },
    } });
    await h.loadNow('A');
    const after = h.Actions.sessionFor('A').instanceId;
    assert.notEqual(after, before, '疑似替换换了新会话实例');
    assert.equal(h.byUid('A', 1).content, 'new1');
    assert.equal(h.state.entries[0].content, 'new1');
});

test('B2 门槛：结构操作在途时继续输入，旧计划取消，新输入由防抖落盘', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'one', 'T1')]);
    await h.loadNow('A');
    const gate = h.deferred();
    let held = false;
    h.beforeGet = async (name, snapshot, record) => {
        // 挂在结构操作的 POST 前复核读（第 3 次 GET）上
        if (!held && h.gets.length >= 3) { held = true; await gate.promise; }
    };
    const op = h.Actions.addNewEntry();
    await tick(20);
    assert.equal(held, true, '结构操作已进入锁内读');
    h.Actions.updateEntry(1, e => { e.content = 'typed-meanwhile'; });
    gate.resolve();
    const result = await op;
    assert.equal(result, false, '有新增意图，结构操作取消');
    assert.equal(h.posts.length, 0, '结构操作没有偷偷 POST');
    h.beforeGet = null;
    await h.Actions.flushPendingSave({ waitForInflight: true });
    assert.equal(h.byUid('A', 1).content, 'typed-meanwhile', '新输入由正常 flush 落盘');
    assert.equal(h.diskEntries('A').length, 1, '没有多出条目');
});

test('B2 门槛：导入覆盖等待期间切书/换聊天 → 取消且不换代；书级预留挡住同书结构操作', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'old', 'TOLD')]);
    await h.loadNow('A');
    const gate = h.deferred();
    let held = false;
    h.beforePost = async (name, data, index) => {
        if (!held && name === 'A' && index === 1) { held = true; await gate.promise; }
    };
    h.Actions.updateEntry(1, e => { e.content = 'a-edited'; });
    const flushing = h.Actions.flushPendingSave({ waitForInflight: true });
    await tick(20);
    assert.equal(held, true);
    const file = { name: 'a.json', async text() { return JSON.stringify({ entries: { 1: { uid: 1, content: 'imported', kelaodeEntryId: 'TOLD' } } }); } };
    h.Actions.confirmBookUpdate = async () => ({ confirmed: true, updateRegex: false });
    const importing = h.Actions.actionHandleImport(file, 'A');
    await tick(20);
    // 导入已预留 A：同书结构操作被挡（stillOwned 不看预留，但 runStructureOperation 的 flush 后仍拿不到写权）
    const blocked = await h.Actions.addNewEntry();
    assert.equal(blocked, false, '导入预留期间结构操作被挡');
    h.context.chatId = 'chat-2';
    gate.resolve();
    await flushing;
    await importing;
    assert.equal(h.byUid('A', 1).content, 'a-edited', '在途那笔按原书结算，旧草稿没有写进新书');
    assert.equal(h.diskEntries('A').length, 1, '导入被取消，未写入新内容');
    assert.equal(h.Actions.sessionFor('A').incarnation, 0, '取消不换代');
    assert.equal(h.EntryWrites.isReserved('A'), false, '预留已解除');
});
