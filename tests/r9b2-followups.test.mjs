// R9-B2 收尾：空旧书不算疑似替换；导入在待核对票据结清前不被预留卡住。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHarness, entry, tick } from './session-harness.mjs';

const tagged = (uid, content, tag, extra = {}) => entry(uid, content, { kelaodeEntryId: tag, ...extra });

test('B2 收尾：旧书为空时外部写入内容不触发疑似替换，不换代', async () => {
    const h = createSessionHarness();
    h.seed('A', []);
    await h.loadNow('A');
    const before = h.Actions.sessionFor('A').instanceId;
    h.nativeWrite('A', { entries: { 1: { uid: 1, content: 'x', kelaodeEntryId: 'X1', comment: 'x', key: [], constant: false, disable: false, order: 0, position: 1 } } });
    await h.loadNow('A');
    assert.equal(h.Actions.sessionFor('A').instanceId, before, '空旧书不算替换，实例不变');
    assert.equal(h.byUid('A', 1).content, 'x');
});

test('B2 收尾：导入结果未知保留预留；核对确认已生效后再次导入不被预留卡住', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'old', 'TOLD')]);
    await h.loadNow('A');
    const file = { name: 'a.json', async text() { return JSON.stringify({ entries: { 1: { uid: 1, content: 'imported', kelaodeEntryId: 'TOLD' } } }); } };
    h.Actions.confirmBookUpdate = async () => ({ confirmed: true, updateRegex: false });
    // 第一次导入：POST 已落盘但回读失败 → unconfirmed，保留预留
    let failAfter = false;
    h.afterPost = async () => { failAfter = true; };
    h.failGet = (name, index) => failAfter && index >= 2;
    await h.Actions.actionHandleImport(file, 'A');
    await tick(20);
    assert.equal(h.byUid('A', 1).content, 'imported', 'POST 已落盘');
    assert.equal(h.EntryWrites.isReserved('A'), true, '未确认保留预留');
    // 第二次导入：先只读核对确认上次已生效（结清+释放预留），本次才能继续
    h.failGet = null;
    h.afterPost = null;
    const file2 = { name: 'a.json', async text() { return JSON.stringify({ entries: { 1: { uid: 1, content: 'imported-again', kelaodeEntryId: 'TOLD' } } }); } };
    await h.Actions.actionHandleImport(file2, 'A');
    await tick(20);
    assert.equal(h.byUid('A', 1).content, 'imported-again', '核对结清后新导入成功');
    assert.equal(h.EntryWrites.isReserved('A'), false, '成功后预留释放');
});
