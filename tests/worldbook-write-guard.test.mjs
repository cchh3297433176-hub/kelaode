import test from 'node:test';
import assert from 'node:assert/strict';
import { createActionsHarness, entry, tick } from './actions-harness.mjs';
import { EntryWrites } from '../worldbook-write-guard.js';

// R4 P0：同一份列表只能写回它自己那本书。
// 反例来自 DOGG 三关实测：A 列表还在、B 读回挂起时点「按上下文逻辑重排」，磁盘上的 B 被写进 A 的条目。

function book(name, entries) {
    return entries;
}

async function readA(h, entries = [entry(0, 'A-0'), entry(1, 'A-1')]) {
    const pending = h.Actions.loadBook('A');
    await tick();
    h.loads[0].resolve(book('A', entries));
    await pending;
    assert.equal(h.state.entriesBookName, 'A');
    assert.ok(EntryWrites.ownsBook('A'), '读回后 A 获得写入权');
}

test('写入所有权：加载一开始就收回，读回之后才登记', async () => {
    const h = createActionsHarness();
    await readA(h);
    const token = EntryWrites.capture();
    assert.deepEqual({ book: token.book, version: token.version }, { book: 'A', version: token.version });

    const pending = h.Actions.loadBook('B');
    await tick();
    assert.equal(EntryWrites.capture(), null, '加载中谁都拿不到写入权');
    assert.equal(EntryWrites.isLoading(), true);

    h.loads[1].resolve([entry(0, 'B-0')]);
    await pending;
    assert.equal(EntryWrites.capture().book, 'B');
    assert.equal(EntryWrites.stillOwned(token), false, '换书后旧凭据作废（同名重载也一样）');
});

test('A 列表还在、B 加载挂起：按上下文逻辑重排不写盘（DOGG 反例）', async () => {
    const h = createActionsHarness();
    await readA(h);
    const baseline = h.saves.length;

    const pendingB = h.Actions.loadBook('B');
    await tick();
    assert.equal(h.Actions.canEditEntries(), false);

    const ok = await h.Actions.sortByPriority();
    assert.equal(ok, false, '重排必须被拒绝');
    assert.equal(h.saves.length, baseline, '不能对任何一本书落盘');
    assert.ok(h.warnings.some(w => /加载|未写入/.test(w)), '要有明确提示');

    h.loads[1].resolve([entry(0, 'B-0')]);
    await pendingB;
    assert.equal(h.state.entries[0].content, 'B-0');
    assert.equal(h.saves.length, baseline, 'B 读回后也不该补写 A 的内容');
});

test('加载挂起时批量改不可递归、拖拽重排、增删复制都被拒绝', async () => {
    const h = createActionsHarness();
    await readA(h);
    const baseline = { saves: h.saves.length, creates: 0, deletes: 0 };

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

    assert.equal(h.saves.length, baseline.saves, '没有任何落盘');
    assert.equal(h.creates.length, baseline.creates, '没有新建条目');
    assert.equal(h.deletes.length, baseline.deletes, '没有删除条目');

    h.loads[1].resolve([entry(0, 'B-0')]);
    await pendingB;
});

test('读回之后排序只写自己那本，排序语义不变', async () => {
    const h = createActionsHarness();
    await readA(h);
    const pendingB = h.Actions.loadBook('B');
    await tick();
    h.loads[1].resolve([
        entry(0, 'd2', { position: 4, depth: 2, order: 1 }),
        entry(1, 'top', { position: 0, order: 9 }),
        entry(2, 'd8', { position: 4, depth: 8, order: 5 }),
        entry(3, 'after', { position: 1, order: 3 }),
    ]);
    await pendingB;

    const before = h.saves.length;
    const ok = await h.Actions.sortByPriority();
    assert.equal(ok, true);
    assert.equal(h.saves.length, before + 1, '只写一次');
    const saved = h.saves[h.saves.length - 1];
    assert.equal(saved.name, 'B', '写的是当前这本');
    assert.deepEqual(saved.entries.map(e => e.content), ['top', 'after', 'd8', 'd2'],
        '位置分数优先，同分按 order，再按 uid');
    assert.equal(h.saves.some(s => s.name === 'A'), false, 'A 一次都没被写');
});

test('已合法发出的保存不能丢：编辑 A 后切 B，仍写回 A', async () => {
    const h = createActionsHarness();
    await readA(h);

    assert.equal(h.Actions.updateEntry(0, e => { e.content = 'A-edited'; }), true);
    assert.ok(h.state.debouncer);

    const pendingB = h.Actions.loadBook('B');
    await tick();
    // loadBook 一开始的 flush 把这次编辑写回 A
    const write = h.saves.find(s => s.name === 'A');
    assert.ok(write, '已经发出的保存要落盘');
    assert.equal(write.entries[0].content, 'A-edited');
    assert.equal(h.saves.some(s => s.name === 'B'), false);

    h.loads[1].resolve([entry(0, 'B-0')]);
    await pendingB;
});

test('弹窗保存凭据：开着 A 的排序弹窗，切到 B 读回后保存被拒', async () => {
    const h = createActionsHarness();
    await readA(h);
    const token = EntryWrites.capture();

    const pendingB = h.Actions.loadBook('B');
    await tick();
    h.loads[1].resolve([entry(0, 'B-0')]);
    await pendingB;

    const before = h.saves.length;
    assert.equal(await h.Actions.saveEntryOrder(token), false, '旧弹窗凭据不能提交');
    assert.equal(h.saves.length, before, '不落盘');

    // 同一本书重新读回后，旧凭据也失效（版本变了）
    const tokenB = EntryWrites.capture();
    assert.equal(tokenB.book, 'B');
    const again = h.Actions.loadBook('B');
    await tick();
    h.loads[2].resolve([entry(0, 'B-1')]);
    await again;
    assert.equal(await h.Actions.saveEntryOrder(tokenB), false, '同名重载后旧凭据作废');
});

test('加载中不给改名和删除：书级按钮用的是刚选中的名字', async () => {
    const h = createActionsHarness();
    await readA(h);
    const pendingB = h.Actions.loadBook('B');
    await tick();
    await h.Actions.actionRename();
    await h.Actions.actionDelete();
    assert.ok(h.warnings.length >= 2, '改名和删除都要先拒绝');
    h.loads[1].resolve([entry(0, 'B-0')]);
    await pendingB;
});

test('B 加载中切模型：读回后按新签名重建统计代次（DOGG 反例）', async () => {
    const h = createActionsHarness();
    const pending = h.Actions.loadBook('B');
    await tick();
    // 模型/分词器切换：refreshSignature 把当前代次作废
    h.tokenState.current = null;
    const before = h.tokenBegins.length;
    h.loads[0].resolve([entry(0, 'B-0'), entry(1, 'B-1')]);
    await pending;

    assert.equal(h.tokenBegins.length, before + 1, '读回后必须补一代，不能停在 0/12');
    assert.equal(h.tokenBegins.at(-1).identity.book, 'B');
    assert.equal(h.tokenBegins.at(-1).options.force, true);
});

test('统计代次还活着时读回不重复换代', async () => {
    const h = createActionsHarness();
    const pending = h.Actions.loadBook('B');
    await tick();
    const before = h.tokenBegins.length;
    h.loads[0].resolve([entry(0, 'B-0')]);
    await pending;
    assert.equal(h.tokenBegins.length, before, '没有签名变化就不该重置统计队列');
});
