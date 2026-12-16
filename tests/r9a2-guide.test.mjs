// R9-A2：序白执行单里的 6 条受控内存 IO 用例。
// 直接跑真实 actions.js + worldbook-session.js + worldbook-session-writer.js，
// 宿主换成 tests/session-harness.mjs 的可控内存服务器（真实 GET/POST 语义、可挂起、可注入失败）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHarness, entry } from './session-harness.mjs';

async function open(tag = false) {
    const h = createSessionHarness(), a = h.Actions;
    assert.equal(a.engineName(), 'session');
    // tagged 组用条目自身的真实标记；仅顶层表不再参与身份。
    h.seed('A', [
        entry(1, 'A', tag ? { kelaodeEntryId: 'tag1' } : {}),
        entry(2, 'A2', tag ? { kelaodeEntryId: 'tag2' } : {}),
    ]);
    h.seed('B', [entry(1, 'B1')]);
    await h.loadNow('A');
    const edit = (v, id = 1, k = 'comment') => a.updateEntry(id, e => e[k] = v);
    const save = () => a.flushPendingSave({ waitForInflight: true });
    return { h, a, s: a.sessionFor('A'), edit, save, external: () => h.setDiskEntry('A', 1, { comment: 'X' }) };
}

for (const tag of [false, true]) test('visible ' + tag, async () => {
    const { h, a, edit, save, external } = await open(tag);
    external(); edit(42, 2, 'order'); await save();
    const shown = h.state.entries.find(e => e.uid === 1).comment, n = h.posts.length;
    assert.ok(['A', 'X'].includes(shown));
    edit('C'); await save();
    const draft = a.conflictsState().find(c => c.local === 'C' && c.disk === 'X');
    assert.deepEqual([h.byUid('A', 1).comment, h.byUid('A', 2).order, h.posts.length - n, draft?.origin],
        shown === 'A' ? ['X', 42, 0, 'A'] : ['C', 42, 1, undefined]);
});

test('late verify', { timeout: 4000 }, async () => {
    const { h, s, edit, save, external } = await open();
    const gate = h.deferred(), got = h.deferred(); let held = false;
    h.beforeGet = async name => {
        if (name === 'A' && !held && h.posts.length === 1) { held = true; got.resolve(); await gate.promise }
    };
    edit(42, 2, 'order'); const p = save(); await got.promise;
    try {
        external(); await h.loadNow('A');
        assert.equal(s.observed.get(1).comment, 'X');
        assert.equal(h.cache.get('A').entries[1].comment, 'X');
    } finally { gate.resolve() }
    await p;
    assert.deepEqual([s.observed.get(1).comment, h.cache.get('A').entries[1].comment,
        h.notifications.map(e => e.data.entries[1].comment), h.byUid('A', 2).order], ['X', 'X', ['X'], 42]);
});

async function unknown() {
    const t = await open(), { h, s, edit, save } = t;
    h.failPost = () => 'unknown-applied'; edit('B'); await save(); h.failPost = null;
    assert.equal(h.byUid('A', 1).comment, 'B');
    assert.equal(s.state, 'unverified'); await h.loadNow('B');
    return t;
}

for (const cached of ['A', 'B']) test('fallback ' + cached, async () => {
    const { h, s, external } = await unknown();
    if (cached === 'B') { h.cache.set('A', structuredClone(h.disk.get('A'))); external() }
    assert.equal(h.cache.get('A').entries[1].comment, cached);
    h.context.loadWorldInfo = async n => structuredClone(h.cache.get(n));
    h.failGet = n => n === 'A'; await h.loadNow('A');
    h.failGet = null; // 结束故障注入，避免失败版本的重试计时器一直运行
    assert.deepEqual([s.state, !!s.unverifiedBatch, s.canDoStructure(), h.posts.length, h.notifications.length],
        ['unverified', true, false, 1, 0]);
});

test('recover', async () => {
    const { h, s } = await unknown(), n = h.gets.length;
    await h.loadNow('A');
    assert.deepEqual([s.state, h.gets.slice(n).filter(g => g.name === 'A').length, h.posts.length,
        h.notifications.map(e => e.data.entries[1].comment)], ['clean', 1, 1, ['B']]);
});
