import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHarness, entry, tick } from './session-harness.mjs';

// 加载意图（会话引擎原路径迁移）：ABA、慢保存在途切书、关面板、换角色、异步渲染期间被覆盖。

test('ABA：晚到的旧 A 不会覆盖新 A', async () => {
    const h = createSessionHarness();
    h.seed('A', [entry(0, 'A-old')]);
    h.seed('B', [entry(0, 'B-old')]);
    const gates = [];
    h.beforeGet = async name => {
        if (gates.length >= 3) return;
        const gate = h.deferred();
        gates.push({ name, gate });
        await gate.promise;
    };
    const first = h.Actions.loadBook('A');
    await tick();
    h.seed('A', [entry(0, 'A-new')]);
    const second = h.Actions.loadBook('B');
    await tick();
    const third = h.Actions.loadBook('A');
    await tick();
    assert.deepEqual(gates.map(item => item.name), ['A', 'B', 'A']);
    // 依次释放：第三次 A、B、第一次 A
    gates[2].gate.resolve();
    await third;
    gates[1].gate.resolve();
    await second;
    gates[0].gate.resolve();
    await first;

    assert.equal(h.state.currentBookName, 'A');
    assert.equal(h.state.entriesBookName, 'A');
    assert.equal(h.state.entries[0].content, 'A-new', '旧 A 的回包不能覆盖新 A');
    assert.equal(h.state.entriesIntentId, h.state.loadIntentId);
});

test('A 的保存在途时切到 B 不等待；先挂起的旧 B 回包不覆盖后一次 B', async () => {
    const h = createSessionHarness();
    h.seed('A', [entry(0, 'A-data')]);
    h.seed('B', [entry(0, 'B-old')]);
    await h.loadNow('A');
    const editGate = h.deferred();
    h.beforePost = async name => { if (name === 'A') await editGate.promise; };
    h.Actions.updateEntry(0, e => { e.content = 'A-edited'; });
    const inflight = h.Actions.flushBookSession('A', { waitForInflight: true });
    await tick(10);

    const gates = [];
    h.beforeGet = async name => {
        if (gates.length >= 2) return;
        const gate = h.deferred();
        gates.push({ name, gate });
        await gate.promise;
    };
    const firstB = h.Actions.loadBook('B');            // 取到旧 B 的快照后挂起
    await tick();
    h.seed('B', [entry(0, 'B-new')]);
    const secondB = h.Actions.loadBook('B');           // 后一次拿到新 B
    await tick();
    assert.equal(gates.length, 2);
    gates[1].gate.resolve();
    await secondB;
    assert.equal(h.state.entries[0].content, 'B-new');
    gates[0].gate.resolve();
    await firstB;
    assert.equal(h.state.currentBookName, 'B');
    assert.equal(h.state.entries[0].content, 'B-new', '迟到回包不能把 B 退回旧内容');

    editGate.resolve();
    await inflight;
    assert.equal(h.byUid('A', 0).content, 'A-edited', '已合法发出的 A 保存仍写回 A');
    assert.equal(h.state.currentBookName, 'B');
    assert.equal(h.state.entries[0].content, 'B-new');
    h.beforePost = null;
});

test('加载中关掉面板，迟到的回包不写状态', async () => {
    const h = createSessionHarness();
    h.seed('A', [entry(0, 'late')]);
    const gate = h.deferred();
    h.beforeGet = async () => { await gate.promise; };
    const pending = h.Actions.loadBook('A');
    await tick();
    h.panel.isConnected = false;
    gate.resolve();
    await pending;
    assert.equal(h.state.entries.length, 0);
    assert.equal(h.state.entriesIntentId, null);
});

test('加载中换了角色，迟到的回包不写状态', async () => {
    const h = createSessionHarness();
    h.seed('A', [entry(0, 'late')]);
    const gate = h.deferred();
    h.beforeGet = async () => { await gate.promise; };
    const pending = h.Actions.loadBook('A');
    await tick();
    h.context.characterId = 7;
    gate.resolve();
    await pending;
    assert.equal(h.state.entries.length, 0);
});

test('过期列表不能被编辑或保存', async () => {
    const h = createSessionHarness();
    h.seed('A', [entry(0, 'stale')]);
    h.seed('B', [entry(0, 'B1')]);
    await h.loadNow('A');
    assert.equal(h.state.entriesBookName, 'A');

    assert.equal(h.Actions.updateEntry(0, e => { e.content = 'edited'; }), true, '当前列表可以编辑');
    assert.equal(h.state.entries[0].content, 'edited');
    assert.ok(h.state.debouncer, '合法编辑应排入保存');
    await h.Actions.flushPendingSave();

    // 换书加载挂住：这份 A 的列表已经过期，不能再编辑，也不能再排保存
    const gate = h.deferred();
    h.beforeGet = async name => { if (name === 'B') await gate.promise; };
    const pendingB = h.Actions.loadBook('B');
    await tick();
    assert.equal(h.state.entriesBookName, null);
    assert.equal(h.Actions.updateEntry(0, e => { e.content = 'stale-again'; }), false);
    assert.equal(h.state.debouncer, null, '拒绝时不能排保存');
    assert.equal(h.byUid('A', 0).content, 'edited', 'A 上没有被写入过期内容');

    gate.resolve();
    await pendingB;
    assert.equal(h.state.entries[0].content, 'B1');
});

test('回包后异步渲染期间被新意图覆盖也不写选择器', async () => {
    const h = createSessionHarness();
    h.seed('A', [entry(0, 'A1')]);
    h.seed('B', [entry(0, 'B1')]);
    const getA = h.deferred();
    const getB = h.deferred();
    h.beforeGet = async name => { await (name === 'A' ? getA : getB).promise; };
    let releaseRender = null;
    let renderCalls = 0;
    h.ui.renderRegexEditor = () => {
        renderCalls += 1;
        if (renderCalls === 1) return new Promise(resolve => { releaseRender = resolve; });
        return Promise.resolve();
    };
    const pending = h.Actions.loadBook('A');
    await tick();
    getA.resolve();
    await tick(5);
    assert.ok(releaseRender, 'A 应该已经进到异步渲染');
    // 渲染还挂着时又开了一次加载
    const second = h.Actions.loadBook('B');
    await tick();
    releaseRender();
    await pending;
    assert.equal(h.state.currentBookName, 'B', '异步渲染结束后不能再把过期意图当成当前');
    getB.resolve();
    await second;
    assert.equal(h.state.entries[0].content, 'B1');
});
