import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSessionPatch, applySessionWrites, verifySessionPatch } from '../worldbook-session-writer.js';
import { BookSession } from '../worldbook-session.js';

// R9 阶段 A 的逐字段计划 + B1 的身份判定：身份先于值比较、缺省字段统一口径、零写不发 POST。
// B1 起不再注入自制比较器：buildSessionPatch 直接使用生产 worldbook-identity.js。

const E = (uid, extra = {}) => ({
    uid, key: ['k'], comment: `c${uid}`, content: `body${uid}`, order: uid, depth: 4, position: 1, disable: false, ...extra,
});
const T = (uid, tag, extra = {}) => E(uid, { kelaodeEntryId: tag, ...extra });

function sessionWith(entries = [E(2)]) {
    const s = new BookSession('A');
    s.observe({ entries: Object.fromEntries(entries.map(e => [String(e.uid), e])) }, s.beginRead());
    return s;
}

function plan(diskData, session) {
    const batch = session.beginBatch();
    return { batch, ...buildSessionPatch(diskData, batch) };
}

test('同标且磁盘值已经等于发送值：判 already，不写入也不补标', () => {
    const s = sessionWith([T(2, 't2')]);
    s.setIntent(2, 'comment', 'B');
    // 模拟别的页面先写成了同一个值（标记保持）
    const disk = { entries: { 2: T(2, 't2', { comment: 'B' }) } };
    const { writes, receipts } = plan(disk, s);
    assert.equal(writes.size, 0, '零写');
    assert.equal(receipts[0].kind, 'already');
});

test('双无标整条一致：判 compatible，真的写时同笔补标', () => {
    const s = sessionWith([E(2)]);
    s.setIntent(2, 'comment', 'B');
    const disk = { entries: { 2: E(2) } };
    const { receipts, writes, expectedByUid } = plan(disk, s);
    assert.equal(receipts[0].kind, 'write');
    assert.equal(writes.get(2).comment, 'B');
    assert.equal(typeof writes.get(2).kelaodeEntryId, 'string');
    assert.equal(expectedByUid.get(2).tagged, true);
});

test('双无标但整条变了：needs-relocate 拒整 UID，连「外部值刚好等于 mine」也拒', () => {
    for (const external of [{ comment: 'X' }, { comment: 'B' }, { content: 'X' }, { order: 9 }]) {
        const s = sessionWith([E(2)]);
        s.setIntent(2, 'comment', 'B');
        const disk = { entries: { 2: E(2, external) } };
        const { writes, receipts } = plan(disk, s);
        assert.equal(writes.size, 0, `${JSON.stringify(external)}: 不该写`);
        assert.equal(receipts[0].kind, 'reject');
        assert.equal(receipts[0].reason, 'needs-relocate');
        assert.equal(receipts[0].diskValue, disk.entries[2].comment);
    }
});

test('同标磁盘已是第三个值：判 conflict，不覆盖对方', () => {
    const s = sessionWith([T(2, 't2')]);
    s.setIntent(2, 'comment', 'B');
    const { writes, receipts } = plan({ entries: { 2: T(2, 't2', { comment: 'X' }) } }, s);
    assert.equal(writes.size, 0);
    assert.equal(receipts[0].kind, 'conflict');
    assert.equal(receipts[0].diskValue, 'X');
});

test('身份不同：任何字段都拒绝，不因为旧值相同就放行', () => {
    for (const field of ['content', 'key', 'order', 'depth', 'position', 'disable']) {
        const s = sessionWith([T(2, 'T-old')]);
        const value = field === 'key' ? ['NEW'] : (field === 'disable' ? true : 42);
        s.setIntent(2, field, value);
        const disk = { entries: { 2: T(2, 'T-new', { comment: 'NEW DISTINCT' }) }, kelaodeEntryIds: { 2: 'T-new' } };
        const { writes, receipts } = plan(disk, s);
        assert.equal(writes.size, 0, `${field}: 不该写`);
        assert.equal(receipts[0].kind, 'reject');
        assert.equal(receipts[0].reason, 'stale-target');
    }
});

test('同标不同字段照常合并；双无标有变化时开关字段也一起拒', () => {
    const s1 = sessionWith([T(2, 't2')]);
    s1.setIntent(2, 'disable', true);
    const same = plan({ entries: { 2: T(2, 't2', { content: 'X' }) } }, s1);
    assert.equal(same.receipts[0].kind, 'write', '同一条被外部改正文时 disable 仍能合并');

    const s2 = sessionWith([E(2)]);
    s2.setIntent(2, 'disable', true);
    const untagged = plan({ entries: { 2: E(2, { content: 'X' }) } }, s2);
    assert.equal(untagged.writes.size, 0);
    assert.equal(untagged.receipts[0].reason, 'needs-relocate');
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
    assert.equal(next.kelaodeEntryIds['2'], 'T', '旧表原样保留，不更新不删除');
    assert.notEqual(next.entries['2'].kelaodeEntryId, 'T', '不把旧表标记回填到条目');
});

test('写后回读：等于发送值确认，等于第三方值转冲突', () => {
    const receipts = [
        { uid: 2, field: 'comment', kind: 'write', value: 'B' },
        { uid: 2, field: 'order', kind: 'write', value: 42 },
    ];
    const expected = new Map([[2, { tag: '', tagged: false, originTag: '' }]]);
    const same = verifySessionPatch({ entries: { 2: E(2, { comment: 'B', order: 42 }) } }, receipts, expected);
    assert.deepEqual(same.map(r => r.kind), ['confirmed', 'confirmed']);

    const third = verifySessionPatch({ entries: { 2: E(2, { comment: 'X', order: 42 }) } }, receipts, expected);
    assert.equal(third[0].kind, 'conflict');
    assert.equal(third[0].diskValue, 'X');
    assert.equal(third[1].kind, 'confirmed');
});

test('写后回读发现条目没了：按拒绝处理，不复活', () => {
    const receipts = [{ uid: 2, field: 'comment', kind: 'write', value: 'B' }];
    const gone = verifySessionPatch({ entries: {} }, receipts, null);
    assert.equal(gone[0].kind, 'reject');
    assert.equal(gone[0].reason, 'missing-after-write');
});

test('写后回读目标换了标：值相等也不能确认', () => {
    const receipts = [{ uid: 2, field: 'comment', kind: 'write', value: 'B' }];
    const expected = new Map([[2, { tag: 't-new', tagged: true, originTag: '' }]]);
    const swapped = verifySessionPatch({ entries: { 2: T(2, 't-other', { comment: 'B' }) } }, receipts, expected);
    assert.equal(swapped[0].kind, 'reject');
    assert.equal(swapped[0].reason, 'stale-target');

    const missing = verifySessionPatch({ entries: { 2: E(2, { comment: 'B' }) } }, receipts, expected);
    assert.equal(missing[0].kind, 'reject');
    assert.equal(missing[0].reason, 'tag-missing');
});
