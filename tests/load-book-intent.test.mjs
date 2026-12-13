import test from 'node:test';
import assert from 'node:assert/strict';
import { createActionsHarness, entry, tick } from './actions-harness.mjs';

// 加载意图：ABA、慢 flush、关面板、换角色、异步渲染期间被覆盖。

test('ABA：晚到的旧 A 不会覆盖新 A', async () => {
    const h = createActionsHarness({ autoLoad: false });
    h.seed('A', [entry(0, 'A-old')]);
    h.seed('B', [entry(0, 'B-old')]);

    const first = h.Actions.loadBook('A');
    await tick();
    h.seed('A', [entry(0, 'A-new')]);
    const second = h.Actions.loadBook('B');
    await tick();
    const third = h.Actions.loadBook('A');
    await tick();

    assert.equal(h.loads.length, 3);
    // 依次释放：第三次 A、B、第一次 A
    h.loads[2].resolve();
    await third;
    h.loads[1].resolve();
    await second;
    h.loads[0].resolve();
    await first;

    assert.equal(h.state.currentBookName, 'A');
    assert.equal(h.state.entriesBookName, 'A');
    assert.equal(h.state.entries[0].content, 'A-new', '旧 A 的回包不能覆盖新 A');
    assert.equal(h.state.entriesIntentId, h.state.loadIntentId);
});

test('前一次 flush 慢时，后一次加载先显示且不被旧回包抢走', async () => {
    const h = createActionsHarness({ saveDelayMs: 60, autoLoad: false });
    h.seed('A', [entry(0, 'A-data')]);
    h.seed('B', [entry(0, 'B-data')]);
    // 造一次已合法发出、还没落盘的编辑
    const loaded = h.Actions.loadBook('A');
    await tick();
    h.loads[0].resolve();
    await loaded;
    h.Actions.updateEntry(0, e => { e.content = 'A-edited'; });
    assert.ok(h.state.debouncer);

    const slow = h.Actions.loadBook('B');
    await tick();
    const fast = h.Actions.loadBook('B');
    await tick();

    // 慢加载还卡在 flush，快加载已经进到读书：只多了 B 这一次读取
    assert.equal(h.loads.length, 2, '慢加载此时还没发出读取');
    assert.equal(h.loads[1].name, 'B');
    h.loads[1].resolve();
    await fast;
    assert.equal(h.state.entries[0].content, 'B-data');

    await slow;
    assert.equal(h.state.currentBookName, 'B', '旧加载不能在 flush 醒来后抢回列表');
    assert.equal(h.state.entries[0].content, 'B-data');
    assert.equal(h.diffs[0].name, 'A', '已发出的编辑写回 A');
    assert.equal(h.diskEntries('A')[0].content, 'A-edited');
});

test('加载中关掉面板，迟到的回包不写状态', async () => {
    const h = createActionsHarness({ autoLoad: false });
    h.seed('A', [entry(0, 'late')]);
    const pending = h.Actions.loadBook('A');
    await tick();
    h.panel.isConnected = false;
    h.loads[0].resolve();
    await pending;
    assert.equal(h.state.entries.length, 0);
    assert.equal(h.state.entriesIntentId, null);
});

test('加载中换了角色，迟到的回包不写状态', async () => {
    const h = createActionsHarness({ autoLoad: false });
    h.seed('A', [entry(0, 'late')]);
    const pending = h.Actions.loadBook('A');
    await tick();
    h.context.characterId = 7;
    h.loads[0].resolve();
    await pending;
    assert.equal(h.state.entries.length, 0);
});

test('过期列表不能被编辑或保存', async () => {
    const h = createActionsHarness({ autoLoad: false });
    h.seed('A', [entry(0, 'stale')]);
    h.seed('B', [entry(0, 'B1')]);
    const first = h.Actions.loadBook('A');
    await tick();
    h.loads[0].resolve();
    await first;
    assert.equal(h.state.entriesBookName, 'A');

    assert.equal(h.Actions.updateEntry(0, e => { e.content = 'edited'; }), true, '当前列表可以编辑');
    assert.equal(h.state.entries[0].content, 'edited');
    assert.ok(h.state.debouncer, '合法编辑应排入保存');
    await h.Actions.flushPendingSave();

    // 换书加载挂住：这份 A 的列表已经过期，不能再编辑，也不能再排保存
    const pendingB = h.Actions.loadBook('B');
    await tick();
    assert.equal(h.state.entriesBookName, null);
    assert.equal(h.Actions.updateEntry(0, e => { e.content = 'stale-again'; }), false);
    assert.equal(h.state.debouncer, null, '拒绝时不能排保存');
    assert.equal(h.diskEntries('A')[0].content, 'edited', 'A 上没有被写入过期内容');

    h.loads[1].resolve();
    await pendingB;
    assert.equal(h.state.entries[0].content, 'B1');
});

test('回包后异步渲染期间被新意图覆盖也不写选择器', async () => {
    const h = createActionsHarness({ autoLoad: false });
    h.seed('A', [entry(0, 'A1')]);
    h.seed('B', [entry(0, 'B1')]);
    let releaseRender = null;
    let renderCalls = 0;
    // 第一次渲染挂住，之后正常返回
    h.ui.renderRegexEditor = () => {
        renderCalls += 1;
        if (renderCalls === 1) return new Promise(resolve => { releaseRender = resolve; });
        return Promise.resolve();
    };
    const pending = h.Actions.loadBook('A');
    await tick();
    h.loads[0].resolve();
    await tick(5);
    assert.ok(releaseRender, 'A 应该已经进到异步渲染');
    // 渲染还挂着时又开了一次加载
    const second = h.Actions.loadBook('B');
    await tick();
    releaseRender();
    await pending;
    assert.equal(h.state.currentBookName, 'B', '异步渲染结束后不能再把过期意图当成当前');
    h.loads[1].resolve();
    await second;
    assert.equal(h.state.entries[0].content, 'B1');
});
