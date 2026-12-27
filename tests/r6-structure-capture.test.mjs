import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHarness, entry, tick } from './session-harness.mjs';

// R6（会话引擎原路径迁移）：增删复制在等本书 flush 期间切书，结构操作必须取消、不能落到新选中的书，
// 已经发出的那笔编辑仍按原书落盘。

async function readA(h) {
    h.seed('A', [entry(0, 'A-0'), entry(1, 'A-1')]);
    h.seed('B', [entry(0, 'B-0'), entry(1, 'B-1')]);
    await h.loadNow('A');
    assert.equal(h.state.entriesBookName, 'A');
}

for (const [name, run] of [
    ['新建条目', h => h.Actions.addNewEntry()],
    ['删除条目', h => h.Actions.deleteEntry(1)],
    ['复制条目', h => h.Actions.duplicateEntry(1)],
]) {
    test(`等待保存时切书：${name} 取消，编辑仍写回原书`, async () => {
        const h = createSessionHarness();
        await readA(h);
        const bBefore = JSON.stringify(h.disk.get('B'));
        const gate = h.deferred();
        h.beforePost = async book => { if (book === 'A') await gate.promise; };

        assert.equal(h.Actions.updateEntry(0, e => { e.content = 'A-edited'; }), true);
        const structural = run(h);          // 抓凭据 → 等 A 的 flush（挂在 POST 上）
        await tick(10);
        await h.loadNow('B');               // 这期间切到 B，不等 A 的在途保存
        assert.equal(h.state.currentBookName, 'B');
        gate.resolve();
        const result = await structural;

        assert.equal(result, false, '结构操作取消');
        assert.equal(h.byUid('A', 0).content, 'A-edited', 'A 的编辑照常落盘');
        assert.equal(JSON.stringify(h.disk.get('B')), bBefore, 'B 完全没被碰');
        assert.equal(h.posts.filter(item => item.name === 'A').length, 1, '只有原编辑那一笔写 A');
        assert.equal(h.posts.filter(item => item.name === 'B').length, 0);
    });
}

test('没有切书时结构操作照常执行', async () => {
    const h = createSessionHarness();
    await readA(h);
    assert.equal(await h.Actions.addNewEntry(), true);
    assert.equal(h.posts.length, 1);
    assert.equal(h.posts[0].name, 'A');
    assert.equal(h.diskEntries('A').length, 3);
    assert.equal(h.diskEntries('B').length, 2, 'B 不受影响');
});

test('保存失败时结构操作取消，待写快照还在（不会静默丢编辑）', async () => {
    const h = createSessionHarness();
    await readA(h);
    h.Actions.updateEntry(0, e => { e.content = 'A-edited'; });
    h.failPost = () => 'fail';
    assert.equal(await h.Actions.addNewEntry(), false);
    assert.equal(h.posts.length, 1, '只有失败的编辑请求，没有新建写入');
    assert.equal(h.Actions.hasPendingSave(), true, '失败的编辑仍留着，可以重试');
    assert.equal(h.byUid('A', 0).content, 'A-0');
    assert.equal(h.Actions.pendingSaveState()[0].state, 'failed');
    // 清理测试遗留的失败重试计时器：恢复写入并结清，避免进程挂到自动退避耗尽。
    h.failPost = null;
    await h.Actions.flushBookSession('A', { waitForInflight: true });
    if (h.state.debouncer) { clearTimeout(h.state.debouncer); h.state.debouncer = null; }
});
