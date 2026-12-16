// R9-A3 补充用例：执行单要求但 r9a3-review.test.mjs 没覆盖的分支。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHarness, entry, tick } from './session-harness.mjs';
import { contentPopupPatch, keyText } from '../worldbook-popup.js';

async function start(tag = false) {
    const h = createSessionHarness(), a = h.Actions;
    // tagged 组必须是条目自身的真实标记；顶层表只诊断，不再回填。
    h.seed('A', [
        entry(1, 'A', tag ? { kelaodeEntryId: 't1' } : {}),
        entry(2, 'two', tag ? { kelaodeEntryId: 't2' } : {}),
    ]);
    h.seed('B', [entry(1, 'other')]);
    await h.loadNow('A');
    const lose = async () => {
        h.failPost = () => 'unknown-applied';
        await a.flushPendingSave({ waitForInflight: true });
        h.failPost = null;
        assert.equal(a.sessionFor('A').state, 'unverified');
        await h.loadNow('B');
    };
    return { h, a, lose };
}

// P0：混合回执结算完之后，冲突字段退出队列，后续编辑只写自己的改动
test('冲突字段退出自动写队列：后续编辑不重放旧冲突', async () => {
    const { h, a, lose } = await start();
    h.setDiskEntry('A', 1, { comment: 'X' });
    a.updateEntry(1, e => { e.comment = 'C'; });
    a.updateEntry(2, e => { e.order = 42; });
    await lose();
    h.setDiskEntry('A', 1, { comment: 'A' });          // 乙把 X 改回原值
    await h.loadNow('A'); await tick(150);
    const postsBefore = h.posts.length;
    a.updateEntry(2, e => { e.comment = 'two-edited'; });
    await a.flushPendingSave({ waitForInflight: true });
    assert.deepEqual(
        [h.posts.length - postsBefore, h.byUid('A', 1).comment, h.byUid('A', 2).comment, a.conflictsState().length],
        [1, 'A', 'two-edited', 1],
    );
});

// P0：同一 UID 上「一个字段冲突 + 另一个字段写进去」也要分开结算（同标正例）
test('同标同 UID 两字段：conflict 保留当时证据，write 按盘值确认', async () => {
    const { h, a, lose } = await start(true);
    h.setDiskEntry('A', 1, { comment: 'X' });
    a.updateEntry(1, e => { e.comment = 'C'; });       // conflict
    a.updateEntry(1, e => { e.order = 42; });          // write
    await lose();
    assert.deepEqual([h.byUid('A', 1).comment, h.byUid('A', 1).order], ['X', 42]);
    h.setDiskEntry('A', 1, { comment: 'A' });
    await h.loadNow('A'); await tick(150);
    const draft = a.conflictsState().find(item => item.local === 'C');
    assert.deepEqual(
        [h.posts.length, h.byUid('A', 1).comment, h.byUid('A', 1).order, draft?.origin, draft?.disk,
            a.sessionFor('A').intentCount(), h.notifications.length],
        [1, 'A', 42, 'A', 'X', 0, 1],
    );
});

// B1 反例：双无标且整条变化时，同一 UID 的两字段都拒，不能按字段拆开放行
test('双无标同 UID 两字段：整 UID 拒绝并各留一份草稿', async () => {
    const { h, a } = await start();
    h.setDiskEntry('A', 1, { comment: 'X' });
    a.updateEntry(1, e => { e.comment = 'C'; });
    a.updateEntry(1, e => { e.order = 42; });
    await a.flushPendingSave({ waitForInflight: true });

    assert.equal(h.posts.length, 0, '身份不明时一字段都不写');
    assert.deepEqual([h.byUid('A', 1).comment, h.byUid('A', 1).order], ['X', 0]);
    assert.equal(a.conflictsState().filter(item => Number(item.uid) === 1).length, 2);
    assert.equal(a.sessionFor('A').intentCount(), 0, '拒绝的意图退出自动写队列');
    assert.equal(h.notifications.length, 0);
});

// P0：POST 成功但核对读失败（readback-failed）同样按冻结回执结算
test('POST 成功但核对读失败：混合回执照样分开结算', async () => {
    const { h, a } = await start();
    h.setDiskEntry('A', 1, { comment: 'X' });
    a.updateEntry(1, e => { e.comment = 'C'; });
    a.updateEntry(2, e => { e.order = 42; });
    h.failGet = name => name === 'A' && h.posts.length >= 1;     // 只让核对读失败
    await a.flushPendingSave({ waitForInflight: true });
    h.failGet = null;
    assert.equal(a.sessionFor('A').state, 'unverified');
    assert.deepEqual([h.byUid('A', 1).comment, h.byUid('A', 2).order], ['X', 42]);
    await h.loadNow('B');
    h.setDiskEntry('A', 1, { comment: 'A' });
    const before = h.posts.length;
    await h.loadNow('A'); await tick(150);
    const draft = a.conflictsState().find(item => item.local === 'C');
    assert.deepEqual(
        [h.posts.length - before, h.byUid('A', 1).comment, h.byUid('A', 2).order, draft?.disk,
            a.sessionFor('A').intentCount(), h.notifications.length],
        [0, 'A', 42, 'X', 0, 1],
    );
});

// P0：没发出去的 C 不能凭未发送记录发成功通知
test('未发送的冲突字段不产生成功通知', async () => {
    const { h, a, lose } = await start();
    h.setDiskEntry('A', 1, { comment: 'X' });
    a.updateEntry(1, e => { e.comment = 'C'; });
    a.updateEntry(2, e => { e.order = 42; });
    await lose();
    h.setDiskEntry('A', 2, { order: 88 });             // 送出的 42 也不匹配了
    const notesBefore = h.notifications.length;
    await h.loadNow('A'); await tick(150);
    const orderDraft = a.conflictsState().find(item => Number(item.uid) === 2);
    assert.deepEqual(
        [h.notifications.length - notesBefore, h.byUid('A', 2).order, h.byUid('A', 1).comment,
            orderDraft?.local, orderDraft?.disk],
        [0, 88, 'X', 42, 88],
    );
});

// P2：单字段保存不再整表扫一遍（viewEntry 次数与书大小脱钩）
test('单字段保存不整表扫描', async () => {
    const h = createSessionHarness(), a = h.Actions;
    const rows = Array.from({ length: 80 }, (_, i) => entry(i + 1, 'row-' + (i + 1)));
    h.seed('A', rows);
    h.seed('B', [entry(1, 'other')]);
    await h.loadNow('A');
    const session = a.sessionFor('A');
    const original = session.viewEntry.bind(session);
    let calls = 0;
    session.viewEntry = (...args) => { calls += 1; return original(...args); };
    // 列表迭代也计数：保存阶段不应该再整表遍历
    const entries = h.state.entries;
    let iterations = 0;
    Object.defineProperty(entries, Symbol.iterator, {
        configurable: true,
        value: function* () {
            for (let i = 0; i < entries.length; i += 1) { iterations += 1; yield entries[i]; }
        },
    });
    a.updateEntry(40, e => { e.order = 42; });
    await a.flushPendingSave({ waitForInflight: true });
    session.viewEntry = original;
    delete entries[Symbol.iterator];
    assert.equal(Number(h.byUid('A', 40).order), 42);
    assert.ok(calls < rows.length, `viewEntry 调用 ${calls} 次，条数 ${rows.length}`);
    assert.ok(calls <= 6, `viewEntry 调用 ${calls} 次`);
    assert.equal(iterations, 0, `保存阶段遍历了 ${iterations} 条`);
});

// P1（弹窗）：只改正文时，带逗号的关键词数组原样保留
test('弹窗只改正文：关键词数组不被 join/split 改形', async () => {
    const h = createSessionHarness(), a = h.Actions;
    h.seed('A', [entry(1, 'A')]);
    h.seed('B', [entry(1, 'other')]);
    h.setDiskEntry('A', 1, { key: ['/foo{1,3}/', 'plain'] });
    await h.loadNow('A');
    const shown = h.byUid('A', 1);
    const original = { content: shown.content, keyText: keyText(shown.key) };
    const patch = contentPopupPatch(original, { content: 'NEW CONTENT', keyText: original.keyText });
    assert.deepEqual(Object.keys(patch), ['content']);
    assert.equal(a.applyEntryDraft(null, 1, patch), true);
    await a.flushPendingSave({ waitForInflight: true });
    assert.deepEqual([h.byUid('A', 1).content, h.byUid('A', 1).key], ['NEW CONTENT', ['/foo{1,3}/', 'plain']]);
});

// P1（弹窗）：只改关键词，中文逗号按英文逗号解析
test('弹窗只改关键词：中文逗号正常解析，正文不动', async () => {
    const h = createSessionHarness(), a = h.Actions;
    h.seed('A', [entry(1, 'A')]);
    h.seed('B', [entry(1, 'other')]);
    h.setDiskEntry('A', 1, { key: ['old1', 'old2'] });
    await h.loadNow('A');
    const shown = h.byUid('A', 1);
    const original = { content: shown.content, keyText: keyText(shown.key) };
    const patch = contentPopupPatch(original, { content: original.content, keyText: 'k1，k2, k3' });
    assert.deepEqual(patch, { key: ['k1', 'k2', 'k3'] });
    assert.equal(a.applyEntryDraft(null, 1, patch), true);
    await a.flushPendingSave({ waitForInflight: true });
    assert.deepEqual([h.byUid('A', 1).key, h.byUid('A', 1).content], [['k1', 'k2', 'k3'], 'A']);
});

// P1（弹窗）：旧弹窗凭据失效时保稿不写
test('弹窗凭据失效：返回 false 且不写盘', async () => {
    const h = createSessionHarness(), a = h.Actions;
    h.seed('A', [entry(1, 'A')]);
    h.seed('B', [entry(1, 'other')]);
    await h.loadNow('A');
    const token = h.EntryWrites.capture();
    assert.ok(token);
    await h.loadNow('B');                               // 换书 → 旧凭据作废
    const applied = a.applyEntryDraft(token, 1, { content: 'STALE WRITE' });
    assert.equal(applied, false);
    assert.notEqual(h.byUid('A', 1).content, 'STALE WRITE');
    assert.equal(h.posts.length, 0);
});

// P1（弹窗）：什么都没改 → 空补丁，不写不排队
test('弹窗什么都没改：空补丁', async () => {
    const h = createSessionHarness(), a = h.Actions;
    h.seed('A', [entry(1, 'A')]);
    await h.loadNow('A');
    const shown = h.byUid('A', 1);
    const original = { content: shown.content, keyText: keyText(shown.key) };
    assert.deepEqual(contentPopupPatch(original, { content: original.content, keyText: original.keyText }), {});
    // 改回原样也算没动过
    assert.deepEqual(contentPopupPatch(original, { content: 'TEMP', keyText: 'temp' }), { content: 'TEMP', key: ['temp'] });
    assert.deepEqual(contentPopupPatch(original, { content: original.content, keyText: original.keyText }), {});
    assert.equal(h.posts.length, 0);
});
