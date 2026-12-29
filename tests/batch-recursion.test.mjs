import test from 'node:test';
import assert from 'node:assert/strict';
import { createRealHarness, entry } from './r9b3-real-harness.mjs';

async function setup() {
    const h = createRealHarness();
    await h.ready;
    h.seed('A', [entry(18, 'sample', { kelaodeEntryId: 'A18', excludeRecursion: false })]);
    h.seed('B', [entry(18, 'other', { kelaodeEntryId: 'B18', excludeRecursion: false })]);
    await h.loadNow('A');
    h.gets.length = 0;
    h.UI.setupModalPositioning = () => {};
    h.open = () => {
        h.UI.openExcludeRecursionModal();
        return h.document.querySelector('#btn-ers-fix-all');
    };
    return h;
}

test('double tap joins one save, verified read updates the warning without extra GETs', async () => {
    const h = await setup();
    const gate = h.deferred();
    h.beforeGet = () => gate.promise;
    const btn = h.open();
    const first = btn.onclick();
    assert.equal(btn.disabled, true);
    assert.equal(btn.querySelector('span').textContent, '正在保存…');
    await btn.onclick();
    gate.resolve();
    await first;
    assert.equal(h.posts.length, 1);
    assert.equal(h.gets.length, 3);
    assert.equal(h.notifications.length, 1);
    assert.equal(h.byUid('A', 18).excludeRecursion, true);
    assert.equal(h.state.entries[0].excludeRecursion, true);
    assert.equal(h.UI.getExcludeRecursionWarningList().length, 0);
    assert.equal(btn.isConnected, false);
    assert.equal(h.errors.length + h.warnings.length, 0);
});

test('same tagged switch already on is a no-op, a replacement is a conflict', async () => {
    for (const replacement of [false, true]) {
        const h = await setup();
        h.setDiskEntry('A', 18, { excludeRecursion: true, kelaodeEntryId: replacement ? 'new' : 'A18' });
        const result = await h.Actions.batchSetExcludeRecursion([18]);
        assert.equal(result.status, replacement ? 'conflict' : 'none');
        assert.equal(h.posts.length, 0);
        assert.equal(h.state.entries[0].excludeRecursion, true);
    }
});

test('switching books during the final preflight cancels the old write', async () => {
    const h = await setup();
    const gate = h.deferred(), entered = h.deferred();
    h.beforeGet = name => {
        if (name === 'A' && h.gets.length === 2) {
            entered.resolve();
            return gate.promise;
        }
    };
    const pending = h.open().onclick();
    await entered.promise;
    await h.loadNow('B');
    gate.resolve();
    await pending;
    assert.equal(h.posts.length, 0);
    assert.equal(h.state.currentBookName, 'B');
    assert.equal(h.errors.length, 0);
    assert.equal(h.warnings.length, 1);
});

test('stale modal warns once, HTTP failure permits retry', async () => {
    const h = await setup();
    const stale = h.open();
    await h.loadNow('A');
    await stale.onclick();
    assert.equal(h.warnings.length, 1);
    assert.equal(h.errors.length, 0);
    assert.equal(h.posts.length, 0);
    h.failPost = () => 'fail';
    const btn = h.open();
    await btn.onclick();
    assert.equal(btn.disabled, false);
    assert.equal(btn.isConnected, true);
    h.failPost = null;
    await btn.onclick();
    assert.equal(h.byUid('A', 18).excludeRecursion, true);
});
