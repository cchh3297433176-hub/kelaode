// R9-B1：条目身份全链的会话集成回归（A4 反例先红后绿）。
// 真实 actions.js + worldbook-session.js + worldbook-session-writer.js，只换宿主与 I/O。
// 夹具分三组：真实条目自身标记、仅顶层旧表、双无标。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHarness, entry, tick } from './session-harness.mjs';

const tagged = (uid, content, tag, extra = {}) => entry(uid, content, { kelaodeEntryId: tag, ...extra });

async function open({ tags = null, table = null } = {}) {
    const h = createSessionHarness();
    const make = (uid, content, extra = {}) => entry(uid, content, {
        ...(tags?.[uid] ? { kelaodeEntryId: tags[uid] } : {}),
        ...extra,
    });
    const a1 = make(1, '甲一', { order: 0 });
    const a2 = make(2, '甲二', { order: 0 });
    h.seed('A', [a1, a2], table ? { kelaodeEntryIds: table } : {});
    h.seed('B', [entry(1, '乙一')]);
    await h.loadNow('A');
    assert.equal(h.Actions.engineName(), 'session');
    const edit = (field, value, uid = 1) => h.Actions.updateEntry(uid, item => { item[field] = value; });
    const save = () => h.Actions.flushPendingSave({ waitForInflight: true });
    return { h, edit, save, session: () => h.Actions.sessionFor('A') };
}

function setOwnTag(h, book, uid, tag) {
    const data = structuredClone(h.disk.get(book));
    if (tag === null) delete data.entries[String(uid)].kelaodeEntryId;
    else data.entries[String(uid)].kelaodeEntryId = tag;
    h.nativeWrite(book, data);
}

const drafts = h => h.Actions.conflictsState();

// ---------- 行 1：自有标记 T、没有书级表，乙只改正文 → 1 edit，保住乙正文和 42 ----------

test('B1-行1 自有标记在条目自身：乙改正文后仍按同一目标写 order，正文保住', async () => {
    const { h, edit, save } = await open({ tags: { 1: 'T' } });
    h.setDiskEntry('A', 1, { content: '乙改过的正文' });
    edit('order', 42);
    await save();

    assert.equal(h.posts.length, 1, '身份相同就该真的写一笔');
    assert.equal(h.byUid('A', 1).order, 42);
    assert.equal(h.byUid('A', 1).content, '乙改过的正文', '不要覆盖乙的正文');
    assert.equal(h.byUid('A', 1).kelaodeEntryId, 'T', '同标路径不重打标记');
    assert.equal(drafts(h).length, 0);
});

// ---------- 行 2：无标或仅旧表有 T，乙换正文 → 0 edit，保 42 草稿 ----------

for (const mode of ['无标', '仅旧表']) {
    test(`B1-行2 ${mode}：乙换正文后不能按 uid 盲写，0 edit 并保住 42 草稿`, async () => {
        const { h, edit, save } = await open(mode === '仅旧表' ? { table: { 1: 'T' } } : {});
        h.setDiskEntry('A', 1, { content: '乙换过的正文' });
        edit('order', 42);
        await save();

        assert.equal(h.posts.length, 0, '整条持久数据变了就不能写');
        assert.equal(h.byUid('A', 1).order, 0, '磁盘保持乙的版本');
        assert.equal(h.byUid('A', 1).content, '乙换过的正文');
        const draft = drafts(h).find(item => Number(item.uid) === 1);
        assert.equal(draft?.local, 42, '本地 42 必须留在草稿里');
        assert.equal(draft?.reason, 'needs-relocate');
        assert.equal(drafts(h).length, 1, '草稿留在冲突箱，不静默丢');
    });
}

// ---------- 行 3：起点自有 T、表 T，乙换标/移除/复制一份 → 三种均拒 ----------

test('B1-行3a 乙把条目自身标记换成 X：stale-target 拒写', async () => {
    const { h, edit, save } = await open({ tags: { 1: 'T' }, table: { 1: 'T' } });
    setOwnTag(h, 'A', 1, 'X');
    edit('order', 42);
    await save();
    assert.equal(h.posts.length, 0);
    assert.equal(h.byUid('A', 1).order, 0);
    assert.equal(drafts(h).find(item => Number(item.uid) === 1)?.reason, 'stale-target');
});

test('B1-行3b 乙移除条目自身标记：stale-target 拒写', async () => {
    const { h, edit, save } = await open({ tags: { 1: 'T' }, table: { 1: 'T' } });
    setOwnTag(h, 'A', 1, null);
    edit('order', 42);
    await save();
    assert.equal(h.posts.length, 0);
    assert.equal(h.byUid('A', 1).order, 0);
    assert.equal(drafts(h).find(item => Number(item.uid) === 1)?.reason, 'stale-target');
});

test('B1-行3c 乙给 UID2 也挂 T：重复判 ambiguous，拒写', async () => {
    const { h, edit, save } = await open({ tags: { 1: 'T' }, table: { 1: 'T' } });
    setOwnTag(h, 'A', 2, 'T');
    edit('order', 42);
    await save();
    assert.equal(h.posts.length, 0);
    assert.equal(h.byUid('A', 1).order, 0);
    assert.equal(h.byUid('A', 2).order, 0);
    assert.equal(drafts(h).find(item => Number(item.uid) === 1)?.reason, 'ambiguous');
});

// ---------- 行 4：纯旧条目首次写 42 → 同一 POST 带 42 和新标记 ----------

test('B1-行4 纯旧条目首次实际写入：同一 POST 含 42 与新唯一标记', async () => {
    const { h, edit, save } = await open();
    edit('order', 42);
    await save();

    assert.equal(h.posts.length, 1);
    const sent = h.posts[0].data.entries['1'];
    assert.equal(sent.order, 42);
    assert.equal(typeof sent.kelaodeEntryId, 'string');
    assert.ok(sent.kelaodeEntryId.length > 0);
    assert.equal(h.byUid('A', 1).kelaodeEntryId, sent.kelaodeEntryId);
    assert.equal(h.disk.get('A').kelaodeEntryIds, undefined, 'B1 不重建/不更新顶层旧表');

    // 下一笔仍认这个新标：再改正文应是同标合并，不再补第二个标
    const tag = sent.kelaodeEntryId;
    h.Actions.updateEntry(1, item => { item.content = '续写'; });
    await save();
    assert.equal(h.posts.length, 2);
    assert.equal(h.byUid('A', 1).kelaodeEntryId, tag, '同页下一笔沿用同一标记');
    assert.equal(h.byUid('A', 1).content, '续写');
});

// ---------- 行 5：POST 后核对前换标，或响应丢失再重载 → 不能确认旧目标，保稿，不追加 edit ----------

test('B1-行5a POST 后核对前换成 X（order 也碰巧 42）：不能确认，保稿且不追加 edit', async () => {
    const { h, edit, save } = await open({ tags: { 1: 'T' } });
    let held = false;
    h.beforeGet = async (name) => {
        if (name !== 'A' || held || h.posts.length !== 1) return;
        held = true;
        setOwnTag(h, 'A', 1, 'X');
    };
    // beforeGet 在快照之后触发；用 afterPost 在落盘后、核对前替换条目标记
    h.afterPost = async (name) => {
        if (name === 'A') setOwnTag(h, 'A', 1, 'X');
    };
    edit('order', 42);
    await save();
    h.afterPost = null;
    h.beforeGet = null;

    assert.equal(h.posts.length, 1, '核对失败不能自动追加一笔');
    assert.equal(h.byUid('A', 1).kelaodeEntryId, 'X');
    assert.equal(h.byUid('A', 1).order, 42, 'POST 本身已落盘');
    const draft = drafts(h).find(item => Number(item.uid) === 1);
    assert.equal(draft?.local, 42, '不能确认旧目标时保稿');
    assert.equal(h.notifications.length, 0, '身份未确认不发成功通知');
});

test('B1-行5b 响应丢失后乙把标记换成 X、order 碰巧 42：核对不能确认，保稿不重放', async () => {
    const { h, edit, save } = await open({ tags: { 1: 'T' } });
    h.failPost = () => 'unknown-applied';
    edit('order', 42);
    await save();
    h.failPost = null;
    assert.equal(h.byUid('A', 1).order, 42);

    setOwnTag(h, 'A', 1, 'X');
    await h.loadNow('A');

    assert.equal(h.posts.length, 1, '核对不得重放写请求');
    assert.equal(h.byUid('A', 1).order, 42);
    assert.equal(h.byUid('A', 1).kelaodeEntryId, 'X');
    const draft = drafts(h).find(item => Number(item.uid) === 1);
    assert.equal(draft?.local, 42, '保稿');
    assert.equal(h.notifications.length, 0);
});

// ---------- 门禁其余断言 ----------

test('B1 门禁：同标同字段第三值 → 冲突草稿，不覆盖磁盘', async () => {
    const { h, edit, save } = await open({ tags: { 1: 'T' } });
    h.setDiskEntry('A', 1, { comment: '乙的第三值' });
    edit('comment', '我的值');
    await save();
    assert.equal(h.posts.length, 0);
    const draft = drafts(h).find(item => Number(item.uid) === 1);
    assert.equal(draft?.local, '我的值');
    assert.equal(draft?.disk, '乙的第三值');
    assert.equal(h.byUid('A', 1).comment, '乙的第三值');
});

test('B1 门禁：同批成功 + 拒绝 + 未触碰，只写合法 UID', async () => {
    const { h, edit, save } = await open({ tags: { 1: 'T', 2: 'T2' } });
    h.setDiskEntry('A', 2, { content: '乙改的甲二' });
    edit('order', 42, 1);
    edit('order', 99, 2);          // UID2 双无标且整条变了？它是同标 T2，这里乙改正文、身份相同
    await save();

    assert.equal(h.posts.length, 1);
    assert.equal(h.byUid('A', 1).order, 42, '合法 UID 要写');
    assert.equal(h.byUid('A', 2).order, 99, '同标不同字段也要合并');
    assert.equal(h.byUid('A', 2).content, '乙改的甲二', '对方正文保住');
    assert.equal(drafts(h).length, 0);
});

test('B1 门禁：双无标同批里一个合法一个被拒，被拒 UID 不写', async () => {
    const { h, edit, save } = await open();
    h.setDiskEntry('A', 2, { content: '乙改的甲二' });
    edit('order', 42, 1);
    edit('order', 99, 2);
    await save();

    assert.equal(h.posts.length, 1);
    assert.equal(h.byUid('A', 1).order, 42);
    assert.equal(h.byUid('A', 2).order, 0, '被拒 UID 不写');
    assert.equal(drafts(h).some(item => Number(item.uid) === 2 && item.reason === 'needs-relocate'), true);
});

test('B1 门禁：重复解除后重试能写，且沿用原标', async () => {
    const { h, edit, save } = await open({ tags: { 1: 'T' } });
    setOwnTag(h, 'A', 2, 'T');
    edit('order', 42);
    await save();
    assert.equal(h.posts.length, 0);

    setOwnTag(h, 'A', 2, null);          // 重复解除
    await h.loadNow('A');                 // 用户刷新看到唯一标记后再重试
    edit('order', 42);                    // 用户重试
    await save();
    assert.equal(h.posts.length, 1);
    assert.equal(h.byUid('A', 1).order, 42);
    assert.equal(h.byUid('A', 1).kelaodeEntryId, 'T');
});

test('B1 门禁：跨书同标互不影响', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, '甲', 'T')]);
    h.seed('B', [tagged(1, '乙', 'T')]);
    await h.loadNow('A');
    h.Actions.updateEntry(1, item => { item.comment = '甲改'; });
    await h.Actions.flushPendingSave({ waitForInflight: true });

    assert.equal(h.posts.length, 1);
    assert.equal(h.posts[0].name, 'A');
    assert.equal(h.byUid('A', 1).comment, '甲改');
    assert.equal(h.byUid('B', 1).comment, '乙', 'B 不被碰');
    assert.equal(h.byUid('A', 1).kelaodeEntryId, 'T');
});

test('B1 门禁：conflictsState 可序列化导出，两次导出不删草稿，JSON 往返还原', async () => {
    const { h, edit, save } = await open();
    h.setDiskEntry('A', 1, { content: '乙换过' });
    edit('order', 42);
    await save();

    const first = h.Actions.conflictsState();
    const second = h.Actions.conflictsState();
    assert.equal(first.length, 1);
    assert.equal(second.length, 1);
    assert.equal(JSON.stringify(first), JSON.stringify(second));
    const roundtrip = JSON.parse(JSON.stringify(first));
    assert.equal(roundtrip[0].local, 42);
    assert.equal(roundtrip[0].origin, 0);
    assert.equal(roundtrip[0].book, 'A');
    assert.equal(typeof roundtrip[0].reason, 'string');
    assert.equal(drafts(h).length, 1, '导出不是取出');
});
