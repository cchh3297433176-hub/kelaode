// R9-A3：序白复审给的 3 条失败用例（受控内存 IO，真实 actions + 会话 + writer）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHarness, entry, tick } from './session-harness.mjs';

async function start(tag = false) {
    const h = createSessionHarness(), a = h.Actions;
    h.seed('A', [
        entry(1, 'A', tag ? { kelaodeEntryId: 't1' } : {}),
        entry(2, 'two', tag ? { kelaodeEntryId: 't2' } : {}),
    ]);
    h.seed('B', [entry(1, 'other')]);
    await h.loadNow('A');
    assert.equal(a.engineName(), 'session');
    const lose = async () => {
        h.failPost = () => 'unknown-applied';
        await a.flushPendingSave({ waitForInflight: true });
        h.failPost = null;
        assert.equal(a.sessionFor('A').state, 'unverified');
        await h.loadNow('B');
    };
    return { h, a, lose };
}

test('keep conflict 同标：写成功部分、冲突字段留当时证据', async () => {
    const { h, a, lose } = await start(true);
    h.setDiskEntry('A', 1, { comment: 'X' });
    a.updateEntry(1, e => e.comment = 'C');
    a.updateEntry(2, e => e.order = 42);
    await lose();
    assert.deepEqual([h.posts.length, h.byUid('A', 1).comment, h.byUid('A', 2).order], [1, 'X', 42]);
    h.setDiskEntry('A', 1, { comment: 'A' });
    await h.loadNow('A'); await tick(150);
    const saved = a.conflictsState().some(c => c.local === 'C' && c.origin === 'A' && c.disk === 'X');
    assert.deepEqual([h.posts.length, h.byUid('A', 1).comment, h.byUid('A', 2).order, saved,
        a.sessionFor('A').intentCount(), h.notifications.length], [1, 'A', 42, true, 0, 1]);
});

test('keep conflict 双无标：受影响 UID 拒写，无关 UID 仍结算', async () => {
    const { h, a } = await start(false);
    h.setDiskEntry('A', 1, { comment: 'X' });
    a.updateEntry(1, e => e.comment = 'C');
    a.updateEntry(2, e => e.order = 42);
    await a.flushPendingSave({ waitForInflight: true });

    assert.deepEqual([h.posts.length, h.byUid('A', 1).comment, h.byUid('A', 2).order,
        a.conflictsState().length, a.sessionFor('A').intentCount(), h.notifications.length],
        [1, 'X', 42, 1, 0, 1]);
});

test('slow recovery listener', { timeout: 4000 }, async () => {
    const { h, a, lose } = await start();
    a.updateEntry(1, e => e.comment = 'B'); await lose();
    await a.init();
    const gate = h.deferred(), got = h.deferred();
    h.getListeners('worldinfo-updated').push(async () => { got.resolve(); await gate.promise });
    const p = h.loadNow('A'); await got.promise;
    try {
        h.setDiskEntry('A', 1, { comment: 'X' }); await h.loadNow('A');
        assert.equal(h.cache.get('A').entries[1].comment, 'X');
    } finally { gate.resolve() }
    await p;
    assert.deepEqual([h.byUid('A', 1).comment, h.controlValue(1, 'comment'),
        a.sessionFor('A').observed.get(1).comment, h.cache.get('A').entries[1].comment,
        h.notifications.length], ['X', 'X', 'X', 'X', 1]);
});
