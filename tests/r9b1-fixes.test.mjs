// R9-B1.1：序白复审所列五组反例。先在 b11273f 上复现，再按顺序修。
// 全部使用真实 actions/session/writer + 内存宿主，只替换 I/O 与宿主控件。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHarness, entry, tick } from './session-harness.mjs';
import { BookSession } from '../worldbook-session.js';
import { applySessionWrites, buildSessionPatch } from '../worldbook-session-writer.js';

const tagged = (uid, content, tag, extra = {}) => entry(uid, content, { kelaodeEntryId: tag, ...extra });

async function open(rows, extra = {}) {
    const h = createSessionHarness();
    h.seed('A', rows, extra);
    h.seed('B', [entry(1, 'B-1')]);
    await h.loadNow('A');
    const a = h.Actions;
    return {
        h, a,
        save: () => a.flushPendingSave({ waitForInflight: true }),
        drafts: () => a.conflictsState(),
    };
}

const uidList = h => h.state.entries.map(item => Number(item.uid)).sort((x, y) => x - y);

// ---------------- 1 · 旧行/旧弹窗不能借到另一条的新标记 ----------------

test('B1.1-1a 旧行无标、乙换正文并挂 X 后，旧行编辑不能写到 X 目标', async () => {
    const { h, a, save, drafts } = await open([entry(1, 'old', { order: 0 }), entry(2, 'two')]);
    const token = h.EntryWrites.capture();
    h.setDiskEntry('A', 1, { content: 'REPLACED', kelaodeEntryId: 'X' });
    a.updateEntry(2, item => { item.order = 20; });
    await save();
    assert.equal(h.EntryWrites.stillOwned(token), true, '列表未换，旧凭据仍在');
    const posts = h.posts.length;
    const notes = h.notifications.length;

    assert.equal(a.applyEntryDraft(token, 1, { key: ['old-user-input'] }), true);
    await save();

    assert.equal(h.posts.length, posts, '旧行不能产生第二个 edit');
    assert.equal(h.notifications.length, notes, '没写成功就不发通知');
    const disk = h.disk.get('A').entries['1'];
    assert.equal(disk.kelaodeEntryId, 'X');
    assert.equal(disk.content, 'REPLACED');
    assert.deepEqual(disk.key, [], 'X 目标的 key 原样保留');
    const draft = drafts().find(item => Number(item.uid) === 1);
    assert.equal(draft?.local?.[0], 'old-user-input', '草稿要保留');
    assert.equal(draft?.reason, 'stale-target');

    // 用户主动重开最新目标后仍能正常编辑
    await h.loadNow('A');
    a.updateEntry(1, item => { item.order = 42; });
    await save();
    assert.equal(h.posts.length, posts + 1, '重开后可正常写');
    assert.equal(h.byUid('A', 1).order, 42);
    assert.equal(h.byUid('A', 1).kelaodeEntryId, 'X');
});

test('B1.1-1b 旧行直接改 order，同样不能借 X 的写权', async () => {
    const { h, a, save, drafts } = await open([entry(1, 'old', { order: 0 }), entry(2, 'two')]);
    h.setDiskEntry('A', 1, { content: 'REPLACED', kelaodeEntryId: 'X' });
    a.updateEntry(2, item => { item.order = 20; });
    await save();
    const posts = h.posts.length;

    a.updateEntry(1, item => { item.order = 42; });
    await save();
    assert.equal(h.posts.length, posts);
    assert.equal(h.byUid('A', 1).order, 0);
    assert.equal(drafts().find(item => Number(item.uid) === 1)?.local, 42);
});

test('B1.1-1c 本页已补标 T 后再被乙换成 X：旧行不能借 X', async () => {
    const { h, a, save } = await open([entry(1, 'one'), entry(2, 'two')]);
    a.updateEntry(1, item => { item.order = 42; });
    await save();
    const originalTag = h.byUid('A', 1).kelaodeEntryId;
    assert.equal(typeof originalTag, 'string');

    h.setDiskEntry('A', 1, { content: 'REPLACED', kelaodeEntryId: 'X' });
    a.updateEntry(2, item => { item.order = 20; });
    await save();
    const posts = h.posts.length;

    a.updateEntry(1, item => { item.order = 99; });
    await save();
    assert.equal(h.posts.length, posts, '不能写到 X');
    assert.equal(h.byUid('A', 1).order, 42, '盘上保持第一次写入的 42');
    assert.equal(h.byUid('A', 1).kelaodeEntryId, 'X');
    assert.equal(h.byUid('A', 1).content, 'REPLACED');
});

test('B1.1-1d 起点同标重复、乙解除后旧行仍要按起点证据判 ambiguous', async () => {
    const { h, a, save, drafts } = await open([
        tagged(1, 'one', 'T'),
        tagged(2, 'two', 'T'),
        entry(3, 'three'),
    ]);
    // 乙解除重复：只把 UID2 的标记拿走
    const fixed = structuredClone(h.disk.get('A'));
    delete fixed.entries['2'].kelaodeEntryId;
    h.nativeWrite('A', fixed);

    a.updateEntry(3, item => { item.order = 10; });
    await save();
    const posts = h.posts.length;

    a.updateEntry(1, item => { item.order = 42; });
    await save();
    assert.equal(h.posts.length, posts, '旧行起点仍是重复，不能借解除后的干净标');
    assert.equal(drafts().find(item => Number(item.uid) === 1)?.reason, 'ambiguous');

    // 重新加载后目标唯一，才允许写
    await h.loadNow('A');
    a.updateEntry(1, item => { item.order = 42; });
    await save();
    assert.equal(h.byUid('A', 1).order, 42);
});

test('B1.1-1e 旧弹窗提交时目标换标：保留弹窗草稿、不写', async () => {
    const { h, a, save } = await open([entry(1, 'old'), entry(2, 'two')]);
    const token = h.EntryWrites.capture();
    h.setDiskEntry('A', 1, { content: 'REPLACED', kelaodeEntryId: 'X' });
    a.updateEntry(2, item => { item.order = 20; });
    await save();
    const posts = h.posts.length;

    // 弹窗原样拿旧 token 提交正文/关键词
    assert.equal(a.applyEntryDraft(token, 1, { content: 'POPUP', key: ['k'] }), true);
    await save();
    assert.equal(h.posts.length, posts);
    assert.equal(h.byUid('A', 1).content, 'REPLACED');
    assert.equal(h.byUid('A', 1).kelaodeEntryId, 'X');
    assert.equal(a.conflictsState().filter(item => Number(item.uid) === 1).length, 2);
});

test('B1.1-1f 弹窗打开时冻结的证据，提交时仍按打开目标判定', async () => {
    const { h, a, save } = await open([entry(1, 'old'), entry(2, 'two')]);
    const token = h.EntryWrites.capture();
    const evidence = a.captureEntryEvidence(1, token);
    assert.equal(evidence.tag, '');
    h.setDiskEntry('A', 1, { content: 'REPLACED', kelaodeEntryId: 'X' });
    a.updateEntry(2, item => { item.order = 20; });
    await save();
    const posts = h.posts.length;

    assert.equal(a.applyEntryDraft(token, 1, { content: 'POPUP' }, evidence), true);
    await save();
    assert.equal(h.posts.length, posts);
    assert.equal(h.byUid('A', 1).content, 'REPLACED');
});

// ---------------- 2 · 身份拒绝后的高 seq 草稿隔离 ----------------

test('B1.1-2a 核对已读到换标 X 后，同字段更高 seq 不能自动重发', async () => {
    const { h, a, save, drafts } = await open([tagged(1, 'one', 'T', { order: 0 }), entry(2, 'two')]);
    let armed = false;
    h.afterPost = async (name) => {
        if (name !== 'A' || armed) return;
        armed = true;
        a.updateEntry(1, item => { item.order = 43; });       // 发送后又改
        h.setDiskEntry('A', 1, { kelaodeEntryId: 'X', order: 0 }); // 乙换标、order 回 0
    };
    a.updateEntry(1, item => { item.order = 42; });
    await save();
    h.afterPost = null;

    assert.equal(h.posts.length, 1, '身份被拒后不能自动重发第二笔');
    assert.equal(h.Actions.sessionFor('A').intentCount(), 0);
    const rows = drafts().filter(item => Number(item.uid) === 1);
    assert.equal(rows.length, 1, '同一字段的最新 43 只保留一份');
    assert.equal(rows[0].local, 43);
    assert.equal(rows[0].reason, 'stale-target');
    assert.equal(h.byUid('A', 1).order, 0);

    // 防抖/退避时间内不得自己再发
    await tick(1800);
    assert.equal(h.posts.length, 1);

    // 独立合法 UID 仍可写
    a.updateEntry(2, item => { item.order = 7; });
    await save();
    assert.equal(h.posts.length, 2);
    assert.equal(h.byUid('A', 2).order, 7);
});

test('B1.1-2b 换标 + 不同字段续写：两条余稿都隔离，不再自动队列', async () => {
    const { h, a, save, drafts } = await open([tagged(1, 'one', 'T', { order: 0 }), entry(2, 'two')]);
    let armed = false;
    h.afterPost = async (name) => {
        if (name !== 'A' || armed) return;
        armed = true;
        a.updateEntry(1, item => { item.comment = 'C'; });
        const data = structuredClone(h.disk.get('A'));
        delete data.entries['1'].kelaodeEntryId;
        data.entries['1'].order = 0;
        h.nativeWrite('A', data);
    };
    a.updateEntry(1, item => { item.order = 42; });
    await save();
    h.afterPost = null;

    assert.equal(h.posts.length, 1);
    const rows = drafts().filter(item => Number(item.uid) === 1);
    assert.deepEqual(rows.map(item => item.field).sort(), ['comment', 'order']);
    assert.equal(rows.every(item => item.reason === 'tag-missing'), true);
    await tick(1800);
    assert.equal(h.posts.length, 1, '不再自动重发');
    assert.equal(h.byUid('A', 1).order, 0);
    assert.equal(h.byUid('A', 1).comment, 'one');
});

test('B1.1-2c 核对时目标缺条：order 与后续 comment 都隔离', async () => {
    const { h, a, save, drafts } = await open([tagged(1, 'one', 'T'), entry(2, 'two')]);
    let armed = false;
    h.afterPost = async (name) => {
        if (name !== 'A' || armed) return;
        armed = true;
        a.updateEntry(1, item => { item.comment = 'C'; });
        const data = structuredClone(h.disk.get('A'));
        delete data.entries['1'];
        h.nativeWrite('A', data);
    };
    a.updateEntry(1, item => { item.order = 42; });
    await save();
    h.afterPost = null;

    const rows = drafts().filter(item => Number(item.uid) === 1);
    assert.equal(rows.length, 2);
    assert.equal(rows.every(item => item.reason === 'missing-after-write'), true);
    assert.equal(h.posts.length, 1);
    await tick(1800);
    assert.equal(h.posts.length, 1);
});

test('B1.1-2d 锁内预读就判身份失效：不 POST、不自动重试、草稿保留', async () => {
    const { h, a, save, drafts } = await open([tagged(1, 'one', 'T', { order: 0 }), entry(2, 'two')]);
    h.setDiskEntry('A', 1, { kelaodeEntryId: 'X', order: 0 });
    a.updateEntry(1, item => { item.order = 42; });
    await save();
    assert.equal(h.posts.length, 0, '锁内预读身份失效就不该发 POST');
    assert.equal(a.conflictsState().find(item => Number(item.uid) === 1)?.reason, 'stale-target');
    await tick(1800);
    assert.equal(h.posts.length, 0);
    assert.equal(a.sessionFor('A').intentCount(), 0);
    assert.equal(drafts().filter(item => Number(item.uid) === 1).length, 1);
});

// ---------------- 3 · 判定对象与实际写入键必须一致 ----------------

test('B1.1-3a 条目挪到 "01"、键 "1" 放 uid3：不能把 UID1 写到 uid3 上', async () => {
    const { h, a, save, drafts } = await open([tagged(1, 'one', 'T', { order: 0 }), entry(2, 'two')]);
    const weird = {
        entries: {
            '01': { uid: 1, key: ['k'], comment: 'one', content: 'one', order: 0, disable: false, kelaodeEntryId: 'T' },
            '1': { uid: 3, key: ['k'], comment: 'three', content: 'three', order: 0, disable: false, kelaodeEntryId: 'U' },
            '2': { uid: 2, key: ['k'], comment: 'two', content: 'two', order: 0, disable: false },
        },
    };
    h.nativeWrite('A', weird);
    const before = structuredClone(weird);

    a.updateEntry(1, item => { item.order = 42; });
    await save();
    assert.equal(h.posts.length, 0, '键错位目标不能判 same 后写错键');
    assert.deepEqual(h.disk.get('A'), before, '拒写时原始 JSON 完全不变');
    assert.equal(drafts().find(item => Number(item.uid) === 1)?.local, 42);
});

test('B1.1-3b 被跳过的第二行标记仍要计入重复判定', async () => {
    const { h, a, save, drafts } = await open([tagged(1, 'one', 'T'), tagged(2, 'two', 'T')]);
    const weird = {
        entries: {
            '1': { uid: 1, key: ['k'], comment: 'one', content: 'one', order: 0, kelaodeEntryId: 'T' },
            '2': { uid: 2, key: ['k'], comment: 'two', content: 'two', order: 0, kelaodeEntryId: 'T' },
            '3': { uid: 2, key: ['k'], comment: 'dup', content: 'dup', order: 0, kelaodeEntryId: 'T' },
        },
    };
    h.nativeWrite('A', weird);
    a.updateEntry(1, item => { item.order = 42; });
    await save();
    assert.equal(h.posts.length, 0, 'T 在异常行上重复也算 ambiguous');
    assert.equal(drafts().find(item => Number(item.uid) === 1)?.reason, 'ambiguous');
});

test('B1.1-3c 显式非法 uid 不能退回键值', async () => {
    const { h, a, save, drafts } = await open([tagged(1, 'one', 'T', { order: 0 })]);
    h.nativeWrite('A', {
        entries: { '1': { uid: 'oops', key: ['k'], comment: 'one', content: 'one', order: 0, kelaodeEntryId: 'T' } },
    });
    a.updateEntry(1, item => { item.order = 42; });
    await save();
    assert.equal(h.posts.length, 0);
    assert.equal(drafts().find(item => Number(item.uid) === 1)?.reason, 'missing-target');
});

test('B1.1-3d 同一批里合法 UID 仍可写，异常 UID 拒写', async () => {
    const { h, a, save } = await open([tagged(1, 'one', 'T', { order: 0 }), entry(2, 'two')]);
    h.nativeWrite('A', {
        entries: {
            '1': { uid: 'oops', key: ['k'], comment: 'one', content: 'one', order: 0, kelaodeEntryId: 'T' },
            '2': { uid: 2, key: [], comment: 'two', content: 'two', order: 0 },
        },
    });
    a.updateEntry(1, item => { item.order = 42; });
    a.updateEntry(2, item => { item.order = 7; });
    await save();
    assert.equal(h.posts.length, 1);
    assert.equal(h.byUid('A', 2).order, 7);
    assert.equal(h.disk.get('A').entries['1'].uid, 'oops');
    assert.equal(h.disk.get('A').entries['1'].order, 0);
});

test('B1.1-3e 写入器使用受检实际键，不按 String(uid) 重新寻址', () => {
    const s = new BookSession('A');
    s.observe({ entries: { '2': { uid: 2, content: 'two', order: 0 } } }, s.beginRead());
    s.setIntent(2, 'order', 7);
    const batch = s.beginBatch();
    const plan = buildSessionPatch({ entries: { '2': { uid: 2, content: 'two', order: 0 } } }, batch);
    assert.equal(plan.keys.get(2), '2');
});

test('B1.1-3f applySessionWrites 拒绝把字段写到实际键上的另一个 uid', () => {
    const disk = { entries: { '1': { uid: 3, order: 0 } } };
    const writes = new Map([[1, { order: 42 }]]);
    const keys = new Map([[1, '1']]);
    const next = applySessionWrites(disk, writes, keys);
    assert.equal(next.entries['1'].uid, 3);
    assert.equal(next.entries['1'].order, 0, '不能写到 uid3 上');
});

// ---------------- 4 · 唯一旧标下，断线未落盘应判 not-written ----------------

test('B1.1-4a 唯一旧标 + unknown-not-applied：按原值判未写，重试后落盘', async () => {
    const { h, a, save, drafts } = await open([tagged(1, 'one', 'T', { comment: 'A-2' })]);
    h.failPost = () => 'unknown-not-applied';
    a.updateEntry(1, item => { item.comment = 'B'; });
    await save();
    h.failPost = null;
    assert.equal(h.byUid('A', 1).comment, 'A-2');
    assert.equal(h.Actions.pendingSaveState()[0]?.state, 'unverified');

    await save();
    assert.equal(h.posts.length, 2, '判未写后要允许正常重写');
    assert.equal(h.byUid('A', 1).comment, 'B');
    assert.equal(drafts().length, 0);
});

test('B1.1-4b 原来有标却丢标：即使值相等也不能确认，保留草稿', async () => {
    const { h, a, save, drafts } = await open([tagged(1, 'one', 'T', { comment: 'A-2' })]);
    h.failPost = () => 'unknown-not-applied';
    a.updateEntry(1, item => { item.comment = 'B'; });
    await save();
    h.failPost = null;
    const data = structuredClone(h.disk.get('A'));
    delete data.entries['1'].kelaodeEntryId;
    data.entries['1'].comment = 'B';       // 出现发送值却缺标
    h.nativeWrite('A', data);

    await save();
    assert.equal(h.posts.length, 1, '不能凭相等值确认，也不能自动重发');
    assert.equal(drafts().find(item => Number(item.uid) === 1)?.reason, 'tag-missing');
    assert.equal(h.byUid('A', 1).comment, 'B');
});

// ---------------- 5 · 契约补齐 ----------------

test('B1.1-5a updater 改 uid 被拒时，原行/列表/意图完全不变', async () => {
    const { h, a, save } = await open([tagged(1, 'one', 'T'), entry(2, 'two')]);
    const beforeRows = structuredClone(h.state.entries);
    const beforeIntents = a.sessionFor('A').intentCount();
    const applied = a.updateEntry(1, item => { item.uid = 2; item.comment = 'BROKEN'; });
    assert.equal(applied, false);
    assert.deepEqual(h.state.entries, beforeRows);
    assert.deepEqual(uidList(h), [1, 2]);
    assert.equal(a.sessionFor('A').intentCount(), beforeIntents);
    await save();
    assert.equal(h.posts.length, 0);
    assert.equal(h.byUid('A', 1).comment, 'one');
});

test('B1.1-5b buildSessionPatch 过滤保留字段，只接受内部补标', () => {
    const s = new BookSession('A');
    s.observe({ entries: { '1': { uid: 1, content: 'one', order: 0 } } }, s.beginRead());
    s.setIntent(1, 'order', 42);
    const batch = s.beginBatch();
    batch.intents.push({ uid: 1, field: 'kelaodeEntryId', value: 'FORGED', originValue: undefined, seq: batch.toSeq + 1 });
    batch.toSeq += 1;
    const plan = buildSessionPatch({ entries: { '1': { uid: 1, content: 'one', order: 0 } } }, batch);
    const writes = plan.writes.get(1);
    assert.equal(writes.order, 42);
    assert.notEqual(writes.kelaodeEntryId, 'FORGED');
    assert.equal(typeof writes.kelaodeEntryId, 'string');
    assert.equal(plan.receipts.some(item => item.field === 'kelaodeEntryId'), false, '保留字段不产生回执');
});

test('B1.1-5c 冲突草稿带 seq、原值存在性与磁盘存在性，缺失/ null 可辨', () => {
    const s = new BookSession('A');
    s.observe({ entries: { '1': { uid: 1, content: 'one', order: 0 } } }, s.beginRead());
    s.setIntent(1, 'selective', true, { originPresent: false });
    const batch = s.beginBatch();
    s.applyReceipts(batch, [{ uid: 1, field: 'selective', kind: 'reject', reason: 'needs-relocate' }], {
        data: { entries: { '1': { uid: 1, content: 'one', order: 0, selective: null } } },
    });
    const draft = s.conflicts.list().at(-1);
    assert.equal(typeof draft.seq, 'number');
    assert.equal(draft.originPresent, false);
    assert.equal(draft.diskPresent, true);
    assert.equal(draft.disk, null);
    assert.equal(draft.expectedTag, '');
    assert.equal(draft.origin, null);

    const s2 = new BookSession('A');
    s2.observe({ entries: { '1': { uid: 1, content: 'one', order: 0, selective: null } } }, s2.beginRead());
    s2.setIntent(1, 'selective', false, { originPresent: true, originValue: null });
    const b2 = s2.beginBatch();
    s2.applyReceipts(b2, [{ uid: 1, field: 'selective', kind: 'reject', reason: 'needs-relocate' }], {
        data: { entries: { '1': { uid: 1, content: 'one', order: 0 } } },
    });
    const d2 = s2.conflicts.list().at(-1);
    assert.equal(d2.originPresent, true);
    assert.equal(d2.origin, null);
    assert.equal(d2.diskPresent, false);
    assert.equal(d2.disk, null);

    const roundtrip = JSON.parse(JSON.stringify(s2.conflicts.list()));
    assert.equal(roundtrip[0].originPresent, true);
    assert.equal(roundtrip[0].diskPresent, false);
});

test('B1.1-5d 会话作废时草稿也带 seq、原身份依据与字段存在性', () => {
    const s = new BookSession('A');
    s.observe({ entries: { '1': { uid: 1, content: 'one', comment: 'c', order: 0 } } }, s.beginRead());
    s.setIntent(1, 'selective', true, { originPresent: false });
    s.invalidate('orphan', { draftReason: 'book-deleted' });
    const draft = s.conflicts.list().at(-1);
    assert.equal(typeof draft.seq, 'number');
    assert.equal(draft.originPresent, false);
    assert.equal(draft.diskPresent, false);
    assert.equal(draft.expectedTag, '');
    assert.equal(draft.reason, 'book-deleted');
    const roundtrip = JSON.parse(JSON.stringify(s.conflicts.list()));
    assert.equal(roundtrip[0].originPresent, false);
    assert.equal(roundtrip[0].diskPresent, false);
});
