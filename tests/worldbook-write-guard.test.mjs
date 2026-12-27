import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHarness, entry, tick } from './session-harness.mjs';
import { EntryWrites } from '../worldbook-write-guard.js';

// 写入所有权（会话引擎原路径迁移）：同一份列表只能写回它自己那本书。
// 反例来自 DOGG 三关实测与 R4 复审：A 列表还在、B 读回挂起时点重排 / 批量 / 弹窗 / 正文保存。

async function readA(h, entries = [entry(0, 'A-0'), entry(1, 'A-1')]) {
    h.seed('A', entries);
    if (!h.disk.has('B')) h.seed('B', [entry(0, 'B-0')]);
    await h.loadNow('A');
    assert.equal(h.state.entriesBookName, 'A');
    assert.ok(EntryWrites.ownsBook('A'), '读回后 A 获得写入权');
}

function holdNextGet(h, book) {
    const gate = h.deferred();
    let used = false;
    h.beforeGet = async name => {
        if (name === book && !used) { used = true; await gate.promise; }
    };
    return gate;
}

test('写入所有权：加载一开始就收回，读回之后才登记', async () => {
    const h = createSessionHarness();
    await readA(h);
    const token = EntryWrites.capture();
    assert.equal(token.book, 'A');

    const gate = holdNextGet(h, 'B');
    const pending = h.Actions.loadBook('B');
    await tick();
    assert.equal(EntryWrites.capture(), null, '加载中谁都拿不到写入权');
    assert.equal(EntryWrites.isLoading(), true);

    gate.resolve();
    await pending;
    assert.equal(EntryWrites.capture().book, 'B');
    assert.equal(EntryWrites.stillOwned(token), false, '换书后旧凭据作废（同名重载也一样）');
});

test('A 列表还在、B 加载挂起：按上下文逻辑重排不写盘（DOGG 反例）', async () => {
    const h = createSessionHarness();
    await readA(h);
    const postsBefore = h.posts.length;

    const gate = holdNextGet(h, 'B');
    const pendingB = h.Actions.loadBook('B');
    await tick();
    assert.equal(h.Actions.canEditEntries(), false);

    const ok = await h.Actions.sortByPriority();
    assert.equal(ok, false, '重排必须被拒绝');
    assert.equal(h.posts.length, postsBefore, '不能对任何一本书落盘');
    assert.ok(h.warnings.some(w => /加载|未写入/.test(w)), '要有明确提示');

    gate.resolve();
    await pendingB;
    assert.equal(h.state.entries[0].content, 'B-0');
    assert.equal(h.posts.length, postsBefore, 'B 读回后也不该补写 A 的内容');
});

test('加载挂起时批量不可递归、拖拽重排、增删复制都被拒绝', async () => {
    const h = createSessionHarness();
    await readA(h);
    const postsBefore = h.posts.length;

    const gate = holdNextGet(h, 'B');
    const pendingB = h.Actions.loadBook('B');
    await tick();

    await assert.rejects(
        () => h.Actions.batchSetExcludeRecursion([0], true),
        /不是当前世界书|加载/,
        '批量操作在过期列表上必须抛错',
    );
    assert.equal(await h.Actions.reorderEntry(0, 1), false);
    assert.equal(await h.Actions.addNewEntry(), false);
    assert.equal(await h.Actions.deleteEntry(0), false);
    assert.equal(await h.Actions.duplicateEntry(0), false);

    assert.equal(h.posts.length, postsBefore, '没有任何落盘');
    assert.equal(h.diskEntries('A').length, 2);
    assert.equal(h.diskEntries('A')[0].content, 'A-0');

    gate.resolve();
    await pendingB;
});

test('读回之后排序只写自己那本，排序语义不变', async () => {
    const h = createSessionHarness();
    await readA(h);
    h.seed('B', [
        entry(0, 'd2', { position: 4, depth: 2, order: 1 }),
        entry(1, 'top', { position: 0, order: 9 }),
        entry(2, 'd8', { position: 4, depth: 8, order: 5 }),
        entry(3, 'after', { position: 1, order: 3 }),
    ]);
    await h.loadNow('B');

    const ok = await h.Actions.sortByPriority();
    assert.equal(ok, true);
    assert.deepEqual(h.state.entries.map(e => e.content), ['top', 'after', 'd8', 'd2'],
        '位置分数优先，同分按 order，再按 uid');
    assert.equal(h.posts.some(item => item.name === 'A'), false, 'A 一次都没被写');
    assert.deepEqual(h.diskEntries('B').map(e => e.content), ['d2', 'top', 'd8', 'after'],
        'B 的磁盘顺序未因查看列表而被改写');
});

test('已合法发出的保存不能丢：编辑 A 后切 B，仍写回 A', async () => {
    const h = createSessionHarness();
    await readA(h);

    assert.equal(h.Actions.updateEntry(0, e => { e.content = 'A-edited'; }), true);
    assert.ok(h.state.debouncer);
    const gate = holdNextGet(h, 'B');
    const pendingB = h.Actions.loadBook('B');
    await tick();
    gate.resolve();
    await pendingB;
    await h.Actions.flushBookSession('A', { waitForInflight: true });
    assert.equal(h.byUid('A', 0).content, 'A-edited');
    assert.equal(h.posts.filter(item => item.name === 'A').length, 1);
    assert.equal(h.state.currentBookName, 'B');
});

test('正文弹窗跨书：A 打开的弹窗不能在 B 上提交（R4 复审反例）', async () => {
    const h = createSessionHarness();
    await readA(h);
    const token = EntryWrites.capture();
    const uid = h.state.entries[0].uid;

    await h.loadNow('B');

    const before = h.posts.length;
    const applied = h.Actions.applyEntryDraft(token, uid, { content: 'A 草稿', key: ['a'] });
    assert.equal(applied, false, '旧弹窗凭据不能提交');
    assert.equal(h.posts.length, before, '不落盘');
    assert.equal(h.diskEntries('B')[0].content, 'B-0', 'B 的正文没被 A 的草稿覆盖');

    // 同一本书重新读回后旧凭据也失效
    const tokenB = EntryWrites.capture();
    await h.loadNow('B');
    assert.equal(h.Actions.applyEntryDraft(tokenB, uid, { content: 'x' }), false, '同名重载后旧凭据作废');
});

test('改名等待保存后切书：不会改到另一本（R4 复审反例）', async () => {
    const h = createSessionHarness();
    await readA(h);
    h.seed('B', [entry(0, 'B-0')]);

    // 改名开始时当前书是 A；确认框返回 X；flush 挂在保存上
    h.Actions.updateEntry(0, e => { e.content = 'A-edited'; });
    const editGate = h.deferred();
    h.beforePost = async name => { if (name === 'A') await editGate.promise; };
    const renaming = h.Actions.actionRename();
    await tick(10);
    assert.equal(h.state.currentBookName, 'A');

    // flush 期间切到 B 并读回
    await h.loadNow('B');
    editGate.resolve();
    await renaming;

    assert.equal(h.disk.has('X'), false, '没有把界面上那本改成 X');
    assert.equal(h.disk.has('A'), true, 'A 还在');
    assert.equal(h.byUid('A', 0).content, 'A-edited', 'A 的编辑仍然落盘');
});

test('删书后迟到的读回不再授权，编辑与保存都不复活它（R4 复审反例）', async () => {
    const h = createSessionHarness();
    h.seed('A', [entry(0, 'A-0')]);
    h.seed('B', [entry(0, 'B-0')]);
    await h.loadNow('A');

    const gate = holdNextGet(h, 'B');
    const pendingB = h.Actions.loadBook('B');
    await tick();
    // 管理页直接删除 B，再让挂起的读取带着旧数据回来
    await h.Actions.deleteBookDirectly('B');
    gate.resolve();
    await pendingB;

    assert.equal(h.state.entriesBookName, null, '已删除的书不得重新授权列表');
    assert.equal(EntryWrites.capture(), null);
    assert.equal(h.Actions.updateEntry(0, e => { e.content = 'ghost'; }), false, '删掉的书不能再编辑');

    const before = h.posts.length;
    await h.Actions.flushPendingSave();
    assert.equal(h.posts.length, before, '没有向已删除的书落盘');
    assert.equal(h.disk.has('B'), false, '空书兜底不会把 B 建回来');
});

test('防抖旧列表不会覆盖这期间的新增、删除与外部更新（R4 复审反例）', async () => {
    const h = createSessionHarness();
    h.seed('A', [entry(1, 'one'), entry(2, 'two')]);
    await h.loadNow('A');

    // 编辑 1，还没落盘就删除 2
    h.Actions.updateEntry(1, e => { e.content = 'one-edited'; });
    await h.Actions.deleteEntry(2);
    assert.deepEqual(h.diskEntries('A').map(e => e.uid), [1], '删除先生效');
    assert.equal(h.diskEntries('A')[0].content, 'one-edited', '编辑也落盘');

    // 外部新增 UID 3（模拟别的写入链），再触发一次加载
    const external = JSON.parse(JSON.stringify(h.disk.get('A')));
    external.entries['3'] = entry(3, 'external');
    h.nativeWrite('A', external);
    await h.loadNow('A');
    await h.Actions.flushPendingSave();

    assert.deepEqual(h.diskEntries('A').map(e => e.uid).sort(), [1, 3], '外部新增的条目还在，删除的没复活');
    assert.equal(h.byUid('A', 1).content, 'one-edited');
});

test('排序弹窗：取消不污染数据，确认只写这一本（R4 复审反例）', async () => {
    const h = createSessionHarness();
    await readA(h, [entry(0, 'A-0'), entry(1, 'A-1')]);

    // 模拟弹窗：私有 orderMap，取消时直接丢弃
    const token = EntryWrites.capture();
    const cancelled = new Map([[0, 2], [1, 1]]);
    assert.equal(cancelled.size, 2);
    assert.deepEqual(h.state.entries.map(e => e.order), [0, 0], '取消后列表里的 order 没被改过');

    const orders = new Map([[0, 2], [1, 1]]);
    const saved = await h.Actions.saveEntryOrder(token, orders);
    assert.equal(saved.status, 'ok');
    assert.deepEqual(
        h.diskEntries('A').sort((a, b) => a.uid - b.uid).map(e => e.order),
        [2, 1],
        '确认后才写入新顺序',
    );
});

test('换聊天：撤销写权并按新身份重新验证（R4 复审反例）', async () => {
    const h = createSessionHarness();
    await readA(h);

    h.context.chatId = 'chat-2';
    await h.Actions.handleContextSwitch('chat');
    await tick();

    // 重新读回后才重新获得写权
    assert.equal(h.state.entriesBookName, 'A');
    assert.equal(EntryWrites.ownsBook('A'), true);
    assert.equal(h.context.chatId, 'chat-2');
    assert.equal(h.byUid('A', 0).content, 'A-0');
});

test('保存失败不丢编辑：保留待写快照，可重试（R4 复审反例）', async () => {
    const h = createSessionHarness();
    await readA(h);

    h.Actions.updateEntry(0, e => { e.content = 'kept'; });
    h.failPost = () => 'fail';
    await assert.rejects(() => h.Actions.flushPendingSave(), /HTTP 500/);
    assert.equal(h.Actions.hasPendingSave(), true, '失败后快照还在');

    h.failPost = null;
    assert.equal(await h.Actions.flushBookSession('A', { waitForInflight: true }), true, '重试成功');
    assert.equal(h.byUid('A', 0).content, 'kept');
    assert.equal(h.Actions.hasPendingSave(), false);
});

test('B 加载中切模型：读回后按新签名重建统计代次（DOGG 反例）', async () => {
    const h = createSessionHarness();
    h.seed('B', [entry(0, 'B-0'), entry(1, 'B-1')]);
    const gate = holdNextGet(h, 'B');
    const pending = h.Actions.loadBook('B');
    await tick();
    // 模型/分词器切换：refreshSignature 把当前代次作废
    h.tokenState.current = null;
    const before = h.tokenBegins.length;
    gate.resolve();
    await pending;

    assert.equal(h.tokenBegins.length, before + 1, '读回后必须补一代，不能停在 0/12');
    assert.equal(h.tokenBegins.at(-1).identity.book, 'B');
    assert.equal(h.tokenBegins.at(-1).options.force, true);
});

test('统计代次还活着时读回不重复换代', async () => {
    const h = createSessionHarness();
    h.seed('B', [entry(0, 'B-0')]);
    const gate = holdNextGet(h, 'B');
    const pending = h.Actions.loadBook('B');
    await tick();
    const before = h.tokenBegins.length;
    gate.resolve();
    await pending;
    assert.equal(h.tokenBegins.length, before, '没有签名变化就不该重置统计队列');
});
