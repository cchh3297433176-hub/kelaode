import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSessionPatch, applySessionWrites, verifySessionPatch } from '../worldbook-session-writer.js';
import { BookSession } from '../worldbook-session.js';

// R9 阶段 A 的写入计划：身份先于值比较、缺省字段统一口径、零写不发 POST。
// compareEntry 用与 api.js 相同的三态语义注入，保证这些断言不依赖宿主模块。

const FLAG_FIELDS = new Set(['disable', 'constant', 'excludeRecursion']);
const identity = {
    readEntryTags: data => data?.kelaodeEntryIds || {},
    flagFields: FLAG_FIELDS,
    // same / different / unconfirmed
    compareEntry: (diskEntry, baseEntry, diskTag) => {
        if (diskTag && baseEntry?.kelaodeEntryId) return diskTag === baseEntry.kelaodeEntryId ? 'same' : 'different';
        if (diskTag || baseEntry?.kelaodeEntryId) return 'different';
        const key = entry => JSON.stringify({ k: entry?.key ?? [], c: entry?.comment ?? '', t: entry?.content ?? '' });
        return key(diskEntry) === key(baseEntry) ? 'same' : 'unconfirmed';
    },
};

const E = (uid, extra = {}) => ({
    uid, key: ['k'], comment: `c${uid}`, content: `body${uid}`, order: uid, depth: 4, position: 1, disable: false, ...extra,
});

function sessionWith(entries = [E(2)]) {
    const s = new BookSession('A');
    s.observe({ entries: Object.fromEntries(entries.map(e => [String(e.uid), e])) }, s.beginRead());
    return s;
}

function plan(diskData, session) {
    const batch = session.beginBatch();
    return { batch, ...buildSessionPatch(diskData, batch, identity) };
}

test('磁盘值已经等于发送值：判 already，不写入也不留意图', () => {
    const s = sessionWith();
    s.setIntent(2, 'comment', 'B');
    // 模拟别的页面先写成了同一个值
    const disk = { entries: { 2: E(2, { comment: 'B' }) } };
    const { writes, receipts } = plan(disk, s);
    assert.equal(writes.size, 0, '零写');
    assert.equal(receipts[0].kind, 'already');
});

test('磁盘仍是编辑起点：判 write', () => {
    const s = sessionWith();
    s.setIntent(2, 'comment', 'B');
    const { writes, receipts } = plan({ entries: { 2: E(2) } }, s);
    assert.equal(receipts[0].kind, 'write');
    assert.equal(writes.get(2).comment, 'B');
});

test('磁盘已是第三个值：判 conflict，不覆盖对方', () => {
    const s = sessionWith();
    s.setIntent(2, 'comment', 'B');
    const { writes, receipts } = plan({ entries: { 2: E(2, { comment: 'X' }) } }, s);
    assert.equal(writes.size, 0);
    assert.equal(receipts[0].kind, 'conflict');
    assert.equal(receipts[0].diskValue, 'X');
});

test('身份不同：任何字段都拒绝，不因为旧值相同就放行', () => {
    for (const field of ['content', 'key', 'order', 'depth', 'position', 'disable']) {
        const s = sessionWith([E(2, { kelaodeEntryId: 'T-old' })]);
        const value = field === 'key' ? ['NEW'] : (field === 'disable' ? true : 42);
        s.setIntent(2, field, value);
        const disk = { entries: { 2: E(2, { comment: 'NEW DISTINCT', kelaodeEntryId: 'T-new' }) }, kelaodeEntryIds: { 2: 'T-new' } };
        const { writes, receipts } = plan(disk, s);
        assert.equal(writes.size, 0, `${field}: 不该写`);
        assert.equal(receipts[0].kind, 'reject');
        assert.equal(receipts[0].reason, 'stale-identity');
    }
});

test('身份未确认 + 开关字段：拒绝；非开关字段维持合并', () => {
    const s1 = sessionWith();
    s1.setIntent(2, 'disable', true);
    const flag = plan({ entries: { 2: E(2, { comment: 'X' }) } }, s1);
    assert.equal(flag.receipts[0].kind, 'reject');
    assert.equal(flag.receipts[0].reason, 'unconfirmed-flag');

    const s2 = sessionWith();
    s2.setIntent(2, 'order', 42);
    const plain = plan({ entries: { 2: E(2, { content: 'X' }) } }, s2);
    assert.equal(plain.receipts[0].kind, 'write', '同一条被外部改正文时 order 仍能合并');
});

test('目标 UID 不存在：拒绝并交给冲突箱，不凭空建条', () => {
    const s = sessionWith();
    s.setIntent(9, 'comment', 'GHOST');
    const { writes, receipts } = plan({ entries: {} }, s);
    assert.equal(writes.size, 0);
    assert.equal(receipts[0].kind, 'reject');
    assert.equal(receipts[0].reason, 'missing-target');
});

test('旧数据缺 depth：按同一口径解释，不误报冲突', () => {
    const s = sessionWith([{ uid: 2, key: ['k'], comment: 'c2', content: 'body2', order: 2, position: 1, disable: false }]);
    s.setIntent(2, 'depth', 9);
    // 磁盘上这条本来就没有 depth 字段
    const disk = { entries: { 2: { uid: 2, key: ['k'], comment: 'c2', content: 'body2', order: 2, position: 1, disable: false } } };
    const { writes, receipts } = plan(disk, s);
    assert.equal(receipts[0].kind, 'write', '缺省 4 与写入 9 应当可以正常写');
    assert.equal(writes.get(2).depth, 9);
});

test('只写被改的字段，其他条目与扩展块原样保留', () => {
    const disk = { entries: { 2: E(2), 3: E(3, { content: 'keep' }) }, kelaodeEntryIds: { 2: 'T' }, other: { keep: true } };
    const s = new BookSession('A');
    s.observe({ entries: { 2: E(2) }, kelaodeEntryIds: { 2: 'T' } }, s.beginRead());
    s.observe({ entries: { 2: E(2), 3: E(3, { content: 'keep' }) }, kelaodeEntryIds: { 2: 'T' } }, s.beginRead());
    s.setIntent(2, 'comment', 'B');
    const { writes } = plan(disk, s);
    const next = applySessionWrites(disk, writes);
    assert.equal(next.entries['2'].comment, 'B');
    assert.equal(next.entries['2'].content, 'body2', '未触碰的字段保持原样');
    assert.equal(next.entries['3'].content, 'keep', '别的条目不动');
    assert.deepEqual(next.other, { keep: true }, '扩展块保留');
});

test('写后回读：等于发送值确认，等于第三方值转冲突', () => {
    const receipts = [
        { uid: 2, field: 'comment', kind: 'write', value: 'B' },
        { uid: 2, field: 'order', kind: 'write', value: 42 },
    ];
    const same = verifySessionPatch({ entries: { 2: E(2, { comment: 'B', order: 42 }) } }, receipts);
    assert.deepEqual(same.map(r => r.kind), ['confirmed', 'confirmed']);

    const third = verifySessionPatch({ entries: { 2: E(2, { comment: 'X', order: 42 }) } }, receipts);
    assert.equal(third[0].kind, 'conflict');
    assert.equal(third[0].diskValue, 'X');
    assert.equal(third[1].kind, 'confirmed');
});

test('写后回读发现条目没了：按拒绝处理，不复活', () => {
    const receipts = [{ uid: 2, field: 'comment', kind: 'write', value: 'B' }];
    const gone = verifySessionPatch({ entries: {} }, receipts);
    assert.equal(gone[0].kind, 'reject');
    assert.equal(gone[0].reason, 'missing-after-write');
});
