import test from 'node:test';
import assert from 'node:assert/strict';
import { createActionsHarness, entry, tick, loadNow } from './actions-harness.mjs';

// R6：增删复制在等 flush 期间切书，结构操作必须取消（不能落到新选中的书），
// 已经发出的那笔编辑仍按原书落盘。反例来自 DOGG R5 复现第一类。

async function readA(h) {
    h.seed('A', [entry(0, 'A-0'), entry(1, 'A-1')]);
    h.seed('B', [entry(0, 'B-0'), entry(1, 'B-1')]);
    await loadNow(h, 'A');
    assert.equal(h.state.entriesBookName, 'A');
}

async function switchToB(h) {
    const pending = h.Actions.loadBook('B');
    await tick();
    const call = h.loads[h.loads.length - 1];
    assert.equal(call.name, 'B');
    call.resolve();
    await pending;
    assert.equal(h.state.entriesBookName, 'B');
}

for (const [name, run] of [
    ['新建条目', h => h.Actions.addNewEntry()],
    ['删除条目', h => h.Actions.deleteEntry(1)],
    ['复制条目', h => h.Actions.duplicateEntry(1)],
]) {
    test(`等待保存时切书：${name} 取消，编辑仍写回原书`, async () => {
        const h = createActionsHarness({ saveDelayMs: 40 });
        h.autoLoad = false;
        await readA(h);
        const bBefore = JSON.stringify(h.diskEntries('B'));

        assert.equal(h.Actions.updateEntry(0, e => { e.content = 'A-edited'; }), true);
        const structural = run(h);          // 抓凭据 → flush（挂在保存上）
        await tick(10);                     // flush 还没回来
        await switchToB(h);                 // 这期间切到 B
        const result = await structural;

        assert.equal(result, false, '结构操作取消');
        assert.equal(h.creates.length, 0, '没有写新条目');
        assert.equal(h.deletes.length, 0, '没有删条目');
        assert.equal(h.diskEntries('A')[0].content, 'A-edited', 'A 的编辑照常落盘');
        assert.equal(JSON.stringify(h.diskEntries('B')), bBefore, 'B 完全没被碰');
    });
}

test('没有切书时结构操作照常执行', async () => {
    const h = createActionsHarness();
    await readA(h);
    assert.equal(await h.Actions.addNewEntry(), true);
    assert.equal(h.creates.length, 1);
    assert.equal(h.creates[0].name, 'A');
    assert.equal(h.diskEntries('B').length, 2, 'B 不受影响');
});

test('保存失败时结构操作取消，待写快照还在（不会静默丢编辑）', async () => {
    const h = createActionsHarness();
    await readA(h);
    h.Actions.updateEntry(0, e => { e.content = 'A-edited'; });
    h.failSaves(true);
    assert.equal(await h.Actions.addNewEntry(), false);
    assert.equal(h.creates.length, 0);
    assert.equal(h.Actions.hasPendingSave(), true, '失败的编辑仍留着，可以重试');
    assert.equal(h.diskEntries('A')[0].content, 'A-0');
});
