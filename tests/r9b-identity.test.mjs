// R9-B1：条目身份纯函数契约。
// 这些用例先于实现写：A4 上没有 worldbook-identity.js，整组应当失败。
// 覆盖：索引与重复、坏标、键/uid 一致性、表只诊断、身份判定矩阵、整条持久比较、
// 标记分配，以及非会话入口 saveEntryDiff 的计划结果。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    ENTRY_TAG,
    ENTRY_TAGS_KEY,
    indexBook,
    indexEntries,
    captureTarget,
    captureEntry,
    judgeTarget,
    freshTag,
    useTags,
    planEntryDiff,
} from '../worldbook-identity.js';

const E = (uid, extra = {}) => ({
    uid, key: ['k'], comment: `c${uid}`, content: `b${uid}`,
    order: 0, depth: 4, position: 1, disable: false, ...extra,
});
const book = (...entries) => ({ entries: Object.fromEntries(entries.map(item => [String(item.uid), item])) });
const tagged = (uid, tag, extra = {}) => E(uid, { [ENTRY_TAG]: tag, ...extra });

test('索引：同 uid 的两个实际键记为重复，不折叠成最后一条', () => {
    // 条目数组里合法缺 uid 时按位置补；重复 uid 仍要明确闭锁。
    const index = indexEntries([E(1), E(1, { content: 'dup' })]);
    const target = captureTarget(index, 1);
    assert.equal(target.present, true);
    assert.equal(target.ambiguous, true, '重复 uid 必须明确为 ambiguous');
    assert.equal(index.duplicateUids.has(1), true);

    const resolved = judgeTarget(captureEntry(E(1)), index);
    assert.equal(resolved, 'ambiguous');
});

test('索引：别名键（01）不作为可写目标，也不折叠到 uid 1', () => {
    const index = indexBook({ entries: { '01': E(1) } });
    assert.equal(captureTarget(index, 1).present, false);
    assert.equal(index.anomalies.some(item => item.kind === 'key-mismatch'), true);
});

test('索引：坏标（非字符串/空串以外的非法值）不参与放行', () => {
    const index = indexBook(book(E(1, { [ENTRY_TAG]: 42 })));
    assert.equal(captureTarget(index, 1).ambiguous, true);
    assert.equal(judgeTarget(captureEntry(E(1)), index), 'ambiguous', '起点无标、当前坏标不能当 compatible');
});

test('索引：宿主合法缺 uid 时用实际键，且 uid 与键不一致要报异常', () => {
    const missing = indexBook({ entries: { 7: { content: 'x' } } });
    assert.equal(captureTarget(missing, 7).present, true);
    assert.equal(captureTarget(missing, 7).snapshot, captureEntry({ content: 'x', uid: 7 }).snapshot);

    const mismatch = indexBook({ entries: { 3: { uid: 9, content: 'x' } } });
    assert.equal(captureTarget(mismatch, 9).present, false, '键 3 上放着 uid 9，不能当 uid 9 的目标');
    assert.equal(mismatch.anomalies.some(item => item.kind === 'key-mismatch'), true);
});

test('表只诊断：顶层 kelaodeEntryIds 缺失、残留、相反都不参与判定', () => {
    const origin = indexBook(book(tagged(1, 'T')));
    const current = indexBook({ entries: { 1: tagged(1, 'T') }, [ENTRY_TAGS_KEY]: { 1: 'X' } });
    assert.equal(judgeTarget(captureTarget(origin, 1), current), 'same', '旧表相反也只诊断');

    const tableOnly = indexBook({ entries: { 1: E(1) }, [ENTRY_TAGS_KEY]: { 1: 'T' } });
    assert.equal(captureTarget(tableOnly, 1).tag, '', '只认条目自身标记，不读表回填');
    assert.equal(judgeTarget(captureEntry(E(1)), tableOnly), 'compatible', '仅表有标、整条未变仍是 compatible');
    assert.ok(Array.isArray(tableOnly.diagnostics), '表异常单独记录，不影响判定');
});

test('判定矩阵：同标 same、换标/丢标/移位 stale-target', () => {
    const origin = indexBook(book(tagged(1, 'T')));
    assert.equal(judgeTarget(captureTarget(origin, 1), indexBook(book(tagged(1, 'T')))), 'same');
    assert.equal(judgeTarget(captureTarget(origin, 1), indexBook(book(tagged(1, 'X')))), 'stale-target');
    assert.equal(judgeTarget(captureTarget(origin, 1), indexBook(book(E(1)))), 'stale-target');
    assert.equal(judgeTarget(captureTarget(origin, 1), indexBook(book(tagged(2, 'T')))), 'missing-target');
});

test('判定矩阵：重复标记 ambiguous，但无关 UID 仍可结算', () => {
    const dup = indexBook(book(tagged(1, 'T'), tagged(2, 'T'), E(3)));
    const expected = captureEntry(tagged(1, 'T'));
    assert.equal(judgeTarget(expected, dup), 'ambiguous');
    assert.equal(judgeTarget(captureEntry(tagged(2, 'T')), dup), 'ambiguous');
    assert.equal(judgeTarget(captureEntry(E(3)), dup), 'compatible');

    const { patches, conflicts, changedUids } = planEntryDiff(
        [tagged(1, 'T'), tagged(2, 'T'), E(3)],
        [E(1, { order: 42, [ENTRY_TAG]: 'T' }), E(2, { order: 7, [ENTRY_TAG]: 'T' }), E(3, { order: 9 })],
        book(tagged(1, 'T'), tagged(2, 'T'), E(3)),
    );
    assert.equal(changedUids.includes(3), true, '无关 UID 仍要结算');
    assert.equal(patches.has(1), false);
    assert.equal(patches.has(2), false);
    assert.equal(conflicts.filter(item => item.reason === 'ambiguous').length, 2);
});

test('整条持久比较：双无标整条一致 compatible，任何持久字段变化 needs-relocate', () => {
    const base = E(1);
    const same = indexBook(book(E(1)));
    assert.equal(judgeTarget(captureEntry(base), same), 'compatible');

    for (const [field, value] of [
        ['probability', 55], ['order', 9], ['content', 'changed'], ['comment', 'changed'],
        ['key', ['x']], ['extensions', { depth: 3 }], ['unknownNew', 'x'],
    ]) {
        const changed = indexBook(book(E(1, { [field]: value })));
        assert.equal(judgeTarget(captureEntry(base), changed), 'needs-relocate', `${field} 变化要拒绝`);
    }
    const nested = indexBook(book(E(1, { extensions: { foo: { a: [1, 2] } } })));
    assert.equal(judgeTarget(captureEntry(base), nested), 'needs-relocate', '嵌套扩展变化也要拒绝');
});

test('整条持久比较：对象键序无关，数组顺序有关，缺失与 null 有区别', () => {
    const origin = captureEntry({ uid: 1, a: 1, b: { x: 2, y: 3 }, list: [1, 2] });
    const reordered = indexBook({ entries: { 1: { list: [1, 2], b: { y: 3, x: 2 }, a: 1, uid: 1 } } });
    assert.equal(judgeTarget(origin, reordered), 'compatible', '键序不同不是数据变化');

    const arrayChanged = indexBook({ entries: { 1: { uid: 1, a: 1, b: { x: 2, y: 3 }, list: [2, 1] } } });
    assert.equal(judgeTarget(origin, arrayChanged), 'needs-relocate', '数组保序');

    const nullValue = indexBook({ entries: { 1: { uid: 1, a: 1, b: { x: 2, y: 3 }, list: [1, 2], extra: null } } });
    const missing = indexBook({ entries: { 1: { uid: 1, a: 1, b: { x: 2, y: 3 }, list: [1, 2] } } });
    assert.equal(judgeTarget(origin, missing), 'compatible');
    assert.equal(judgeTarget(origin, nullValue), 'needs-relocate', 'null 与缺失不是同一个值');
});

test('freshTag：避开本书已用标记，返回唯一值', () => {
    const index = indexBook(book(tagged(1, 'used-1'), tagged(2, 'used-2')));
    const used = useTags(index);
    const tag = freshTag(used);
    assert.equal(typeof tag, 'string');
    assert.ok(tag.length > 0);
    assert.equal(used.has(tag), false);
    assert.notEqual(freshTag(used), tag, '连续分配也要不同');
});

test('planEntryDiff：同标不同字段合并，同字段第三值进冲突', () => {
    const before = [tagged(1, 'T', { comment: 'c', order: 0, content: 'body' })];
    const after = [tagged(1, 'T', { comment: 'mine', order: 0, content: 'body' })];
    const disk = book(tagged(1, 'T', { comment: 'c', order: 0, content: 'theirs' }));
    const merged = planEntryDiff(before, after, disk);
    assert.equal(merged.changedUids.includes(1), true);
    assert.equal(merged.patches.get(1).comment, 'mine');
    assert.equal(merged.patches.get(1).content, undefined, '外部改的正文不写');
    assert.equal(merged.patches.get(1)[ENTRY_TAG], undefined, '同标路径不重打标记');

    const third = planEntryDiff(before, after, book(tagged(1, 'T', { comment: 'X', order: 0, content: 'body' })));
    assert.equal(third.changedUids.length, 0);
    assert.equal(third.conflicts.some(item => item.uid === 1 && item.fields.includes('comment')), true);
});

test('planEntryDiff：compatible 的首次实际写入同一笔补标，纯 already 不补', () => {
    const before = [E(1)];
    const after = [E(1, { order: 42 })];
    const disk = book(E(1));
    const first = planEntryDiff(before, after, disk);
    const patch = first.patches.get(1);
    assert.equal(patch.order, 42);
    assert.equal(typeof patch[ENTRY_TAG], 'string', '同一笔写里带新标记');
    assert.equal(first.expectedByUid.get(1).tagged, true);

    const already = planEntryDiff(before, [E(1)], book(E(1)));
    assert.equal(already.patches.size, 0);
    assert.equal(already.expectedByUid.size, 0);
});

test('planEntryDiff：reserved 字段不能被普通 patch 修改', () => {
    const before = [E(1)];
    const after = [E(1, { uid: 9, [ENTRY_TAG]: 'FORGED', order: 42 })];
    const result = planEntryDiff(before, after, book(E(1)));
    // uid 被改过的行整个失去起点：不能按新 uid 找目标，也不能把伪造标记写进磁盘
    assert.equal(result.patches.size, 0);
    assert.equal(result.conflicts.some(item => item.reason === 'missing-origin'), true);
    assert.equal(result.changedUids.length, 0);
});
