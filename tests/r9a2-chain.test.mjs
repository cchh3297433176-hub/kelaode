// R9-A2 补充用例：执行单 1.4 / 2.4 / 3.4 里除序白那 6 条之外要求的分支。
// 与 r9a2-guide.test.mjs 同一个 harness（真实 actions + 会话 + writer，内存宿主）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHarness, entry } from './session-harness.mjs';

const show = (h, uid) => h.state.entries.find(item => Number(item.uid) === Number(uid)) || null;

async function open() {
    const h = createSessionHarness(), a = h.Actions;
    assert.equal(a.engineName(), 'session');
    h.seed('A', [entry(1, 'A'), entry(2, 'A2')]);
    h.seed('B', [entry(1, 'B1')]);
    await h.loadNow('A');
    const edit = (v, id = 1, k = 'comment') => a.updateEntry(id, e => { e[k] = v; });
    const save = () => a.flushPendingSave({ waitForInflight: true });
    return { h, a, s: a.sessionFor('A'), edit, save, external: (patch, uid = 1) => h.setDiskEntry('A', uid, patch) };
}

/** POST 200 落盘，但随后的核对读失败：进入 unverified 且保留原批次。 */
async function unverifiedByReadback() {
    const t = await open(), { h, edit, save } = t;
    h.failGet = name => name === 'A' && h.posts.length >= 1;
    edit('B'); await save();
    h.failGet = null;
    assert.equal(h.byUid('A', 1).comment, 'B');
    assert.equal(t.s.state, 'unverified');
    assert.equal(h.posts.length, 1);
    await h.loadNow('B');
    return t;
}

// ---------- 1.4：可见起点 ----------

test('控件仍在显示 A 时，写入层必须用展示值当起点', async () => {
    const { h, a, save, external } = await open();
    h.type(2, 'order', 42);               // 用户在顺序框里输 42：控件先变
    h.focusField(1, 'comment');          // 用户光标已经在名称框里，只是还没输入
    external({ comment: 'X' });          // 乙页落盘 X
    await save();
    // 正在编辑的那个字段不换（界面和 STATE 都还是 A），安全字段已经同步
    assert.deepEqual([h.controlValue(1, 'comment'), show(h, 1).comment, h.controlValue(2, 'order')], ['A', 'A', 42]);
    const n = h.posts.length;
    h.type(1, 'comment', 'C');           // 用户接着打了 C
    await save();
    const draft = a.conflictsState().find(item => item.local === 'C');
    assert.deepEqual(
        [h.byUid('A', 1).comment, h.byUid('A', 2).order, h.posts.length - n, draft?.disk, draft?.origin, h.controlValue(1, 'comment')],
        ['X', 42, 0, 'X', 'A', 'X'],
    );
});

test('同 UID 的 order 在途不能替 comment 选起点', async () => {
    const { h, a, s, save, external } = await open();
    const gate = h.deferred(), got = h.deferred(); let held = false;
    h.beforeGet = async name => {
        if (name === 'A' && !held && h.posts.length === 1) { held = true; got.resolve(); await gate.promise; }
    };
    a.updateEntry(2, e => { e.order = 42; });
    const p = save(); await got.promise;                 // order 这一批在途、核对回包挂住
    external({ comment: 'K' }, 2);                       // 乙改同一 UID 的另一个字段
    h.type(2, 'comment', 'C2');                          // 面板还显示 A2，用户改成 C2
    gate.resolve(); await p;
    await save();                                        // 下一轮带上 comment
    const draft = a.conflictsState().find(item => item.local === 'C2');
    assert.deepEqual(
        [h.byUid('A', 2).comment, h.byUid('A', 2).order, draft?.disk, draft?.origin],
        ['K', 42, 'K', 'A2'],
    );
});

test('已经看到 X 之后乙又改 B：保留 X/C/B', async () => {
    const { h, a, save, external } = await open();
    external({ comment: 'X' });
    await h.loadNow('A');                                // 重载后界面/STATE 都是 X
    assert.deepEqual([show(h, 1).comment, h.controlValue(1, 'comment')], ['X', 'X']);
    external({ comment: 'B' });                          // 乙又改成 B，面板还不知道
    h.type(1, 'comment', 'C');                           // 用户按看到的 X 改成 C
    await save();
    const draft = a.conflictsState().find(item => item.local === 'C');
    assert.deepEqual(
        [h.byUid('A', 1).comment, draft?.disk, draft?.origin],
        ['B', 'B', 'X'],
    );
});

test('旧弹窗只改正文、外部改过关键词：双无标整条变化，拒写并保稿（B1 新规范）', async () => {
    const { h, a, save, external } = await open();
    external({ key: ['Y'] });                            // 乙页改关键词
    // 弹窗打开时正文是 A，用户只改正文
    assert.equal(a.applyEntryDraft(null, 1, { content: 'C' }), true);
    assert.equal(a.sessionFor('A').getIntent(1, 'key'), null);
    await save();
    assert.deepEqual([h.byUid('A', 1).content, h.byUid('A', 1).key], ['A', ['Y']], '不写回旧起点');
    assert.equal(h.posts.length, 0, '整 UID 拒绝，不按字段合并');
    assert.equal(a.conflictsState().some(item => item.local === 'C' && item.reason === 'needs-relocate'), true);
});

// ---------- 2.4 / 3.4：核对、恢复与通知 ----------

test('正常保存基准仍是 get → edit → get，通知一次', async () => {
    const { h, save } = await open();
    const gets = h.gets.length, posts = h.posts.length, notes = h.notifications.length;
    h.type(1, 'comment', 'C');
    await save();
    assert.deepEqual(
        [h.gets.length - gets, h.posts.length - posts, h.notifications.length - notes, h.byUid('A', 1).comment],
        [2, 1, 1, 'C'],
    );
});

test('POST 后回读失败：缓存 A 不能解除 unverified', async () => {
    const { h, s } = await unverifiedByReadback();
    h.context.loadWorldInfo = async name => structuredClone(h.cache.get(name));
    h.failGet = name => name === 'A';
    await h.loadNow('A');
    h.failGet = null;
    assert.deepEqual(
        [s.state, !!s.unverifiedBatch, s.canDoStructure(), h.posts.length, h.notifications.length,
            show(h, 1).comment, h.controlValue(1, 'comment')],
        ['unverified', true, false, 1, 0, 'A', 'A'],
    );
});

test('POST 后回读失败：缓存 B、盘 X 也不能放行结构操作', async () => {
    const { h, s, external } = await unverifiedByReadback();
    h.cache.set('A', structuredClone(h.disk.get('A')));   // 宿主缓存里是 B
    external({ comment: 'X' });                            // 盘已经是 X
    h.context.loadWorldInfo = async name => structuredClone(h.cache.get(name));
    h.failGet = name => name === 'A';
    await h.loadNow('A');
    h.failGet = null;
    assert.deepEqual(
        [s.state, !!s.unverifiedBatch, s.canDoStructure(), h.byUid('A', 1).comment, h.posts.length, h.notifications.length],
        ['unverified', true, false, 'X', 1, 0],
    );
});

test('持续断网往返：反复切书切回都不结算、不写、不通知', async () => {
    const { h, s } = await unverifiedByReadback();
    h.context.loadWorldInfo = async name => structuredClone(h.cache.get(name));
    h.failGet = name => name === 'A';
    for (let round = 0; round < 3; round += 1) {
        await h.loadNow('A');
        await h.loadNow('B');
    }
    h.failGet = null;
    assert.deepEqual([s.state, !!s.unverifiedBatch, h.posts.length, h.notifications.length], ['unverified', true, 1, 0]);
});

test('恢复时盘上已是第三方值 X：保盘留冲突，不发通知', async () => {
    const { h, a, s, external } = await unverifiedByReadback();
    external({ comment: 'X' });                            // 未确认期间乙把这条改成 X
    await h.loadNow('A');
    const draft = a.conflictsState().find(item => item.local === 'B');
    assert.deepEqual(
        [s.state, s.unverifiedBatch, h.byUid('A', 1).comment, draft?.disk, draft?.origin, h.notifications.length],
        ['clean', null, 'X', 'X', 'A', 0],
    );
});

test('恢复确认 B 后补发一次通知，后续 C 单独一次', async () => {
    const { h, save } = await unverifiedByReadback();
    await h.loadNow('A');
    const afterRecover = h.notifications.map(item => item.data.entries[1].comment);
    h.type(1, 'comment', 'C');
    await save();
    assert.deepEqual(
        [afterRecover, h.notifications.map(item => item.data.entries[1].comment), h.byUid('A', 1).comment],
        [['B'], ['B', 'C'], 'C'],
    );
});

test('恢复后同一批只通知一次（重复触发不重复发）', async () => {
    const { h } = await unverifiedByReadback();
    await h.loadNow('A');
    await h.loadNow('A');
    await h.Actions.flushPendingSave({ waitForInflight: true });
    assert.deepEqual(h.notifications.map(item => item.data.entries[1].comment), ['B']);
});
