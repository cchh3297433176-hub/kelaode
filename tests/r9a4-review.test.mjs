// R9-A4：序白复审给的四个失败用例（already + write，tagged × lost）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHarness, entry } from './session-harness.mjs';

for (const tagged of [false, true]) for (const lost of [true, false]) {
    test('already + write ' + JSON.stringify({ tagged, lost }), async () => {
        const h = createSessionHarness(), a = h.Actions;
        h.seed('A', [entry(1, 'A'), entry(2, 'two')], tagged ? { kelaodeEntryIds: { 1: 't1', 2: 't2' } } : {});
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
