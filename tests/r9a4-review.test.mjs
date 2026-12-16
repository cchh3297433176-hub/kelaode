// R9-A4：序白复审给的四个失败用例（already + write，tagged × lost）。
// B1 起 tagged 组使用条目自身真实标记；双无标整条变化则按新规范拒绝，单独列出。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHarness, entry } from './session-harness.mjs';

const tagged = (uid, content, tag) => entry(uid, content, { kelaodeEntryId: tag });

for (const lost of [true, false]) {
    test('already + write 同标 ' + JSON.stringify({ lost }), async () => {
        const h = createSessionHarness(), a = h.Actions;
        h.seed('A', [tagged(1, 'A', 't1'), tagged(2, 'two', 't2')]);
        h.seed('B', [entry(1, 'other')]); await h.loadNow('A');
        assert.equal(a.engineName(), 'session');
        const s = a.sessionFor('A');
        h.setDiskEntry('A', 1, { comment: 'B' });
        a.updateEntry(1, e => e.comment = 'B');
        a.updateEntry(2, e => e.order = 42);
        const external = () => h.setDiskEntry('A', 1, { comment: 'X' });
        let held = false;
        if (lost) h.failPost = () => 'unknown-applied';
        else h.beforeGet = async name => {
            if (name === 'A' && !held && h.posts.length === 1) {
                held = true; external(); await h.loadNow('A');
            }
        };
        await a.flushPendingSave({ waitForInflight: true });
        if (lost) {
            assert.equal(s.state, 'unverified'); h.failPost = null;
            await h.loadNow('B'); external(); await h.loadNow('A');
        } else assert.ok(held);
        const check = () => assert.deepEqual([s.state, h.posts.length, h.notifications.length,
            h.byUid('A', 2).order, h.byUid('A', 1).comment, h.cache.get('A').entries[1].comment,
            s.observed.get(1).comment, s.viewEntry(1).comment, h.controlValue(1, 'comment')],
            ['clean', 1, 1, 42, 'X', 'X', 'X', 'X', 'X']);
        check(); await h.loadNow('A'); check();
    });
}

test('already + write 双无标：整 UID 拒绝，already 也不能单独确认', async () => {
    const h = createSessionHarness(), a = h.Actions;
    h.seed('A', [entry(1, 'A'), entry(2, 'two')]);
    h.seed('B', [entry(1, 'other')]); await h.loadNow('A');
    const s = a.sessionFor('A');
    h.setDiskEntry('A', 1, { comment: 'B' });
    a.updateEntry(1, e => e.comment = 'B');
    a.updateEntry(2, e => e.order = 42);
    await a.flushPendingSave({ waitForInflight: true });

    assert.deepEqual([s.state, h.posts.length, h.notifications.length,
        h.byUid('A', 1).comment, h.byUid('A', 2).order,
        a.conflictsState().filter(item => Number(item.uid) === 1).length],
        ['clean', 1, 1, 'B', 42, 1]);
});
