import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHarness, entry, tick } from './session-harness.mjs';

// R9-A1：把序白与 DOGG 已确认的反例做成会话引擎（默认路径）的集成回归。
// 这里跑真实的 actions.js + 会话状态机 + 写补丁/回读核对，只把宿主 IO 换成可控内存服务器。
// 慢请求用例走自然防抖、不手动 flush；其余用例用产品自己的 flush 入口控制节奏。

const waitFor = async (fn, timeout = 6000, interval = 25) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        if (fn()) return true;
        await tick(interval);
    }
    return false;
};

async function loadA(h) {
    h.seed('A', [entry(1, 'A-1'), entry(2, 'A-2')]);
    h.seed('B', [entry(1, 'B-1')]);
    await h.loadNow('A');
}

async function save(h, book = 'A') {
    await h.Actions.flushBookSession(book, { waitForInflight: true });
    await tick(0);
}

test('P0-1 慢请求：首笔在途继续输入，释放后自动补写最后一笔（自然防抖，无人为 flush）', async () => {
    const h = createSessionHarness();
    await loadA(h);

    const gate = h.deferred();
    let held = false;
    h.beforePost = async (name, data, index) => {
        if (!held) {
            held = true;
            await gate.promise;
        }
    };

    // 第一笔：正常防抖 1.5s 之后发出，挂住不返回
    h.Actions.updateEntry(2, item => { item.comment = 'B'; });
    const firstSent = await waitFor(() => h.posts.length === 1, 6000);
    assert.equal(firstSent, true, '自然防抖应把第一笔 edit 发出去');

    // 在途期间继续输入 C；等超过一个防抖周期，让第二个定时器撞在途请求
    h.Actions.updateEntry(2, item => { item.comment = 'C'; });
    await tick(1800);
    assert.equal(h.posts.length, 1, '在途期间不应并发第二笔');

    // 放行：不允许手动 flush，补写必须自己排上
    gate.resolve();
    const secondSent = await waitFor(() => h.posts.length === 2, 6000);
    assert.equal(secondSent, true, '首笔返回后必须自动补发最后一笔');
    await tick(600);

    assert.equal(h.byUid('A', 2).comment, 'C', '磁盘必须落在最后一次输入');
    assert.equal(h.posts.length, 2, '两笔写、没有多余重放');
    assert.equal(h.Actions.hasPendingSave(), false, '不应留下待写草稿');
    assert.equal(h.state.debouncer, null);
});

test('P0-2 结清之后新一轮编辑从「实际看到的最新值」建立起点：外部改 X 后编辑 C 不再误报冲突', async () => {
    const h = createSessionHarness();
    await loadA(h);

    h.Actions.updateEntry(2, item => { item.comment = 'B'; });
    await save(h);
    assert.equal(h.byUid('A', 2).comment, 'B');

    // 另一个页面把同一条改成 X，用户重新加载看到 X
    h.setDiskEntry('A', 2, { comment: 'X' });
    await h.loadNow('A');
    assert.equal(h.ui.lastEntries.find(e => e.uid === 2).comment, 'X');

    h.Actions.updateEntry(2, item => { item.comment = 'C'; });
    await save(h);

    assert.equal(h.byUid('A', 2).comment, 'C', '从用户看到的值起算，正常写入 C');
    assert.equal(h.Actions.conflictsState().length, 0, '不应产生误报的冲突草稿');
});

test('P0-2 外部在本次保存前已改回旧值：必须保留磁盘的外部修改，不能静默覆盖', async () => {
    const h = createSessionHarness();
    await loadA(h);

    h.Actions.updateEntry(2, item => { item.comment = 'B'; });
    await save(h);

    h.setDiskEntry('A', 2, { comment: 'X' });
    await h.loadNow('A');                 // 用户看到 X
    h.setDiskEntry('A', 2, { comment: 'B' });   // 外部又改回 B

    h.Actions.updateEntry(2, item => { item.comment = 'C'; });
    await save(h);

    assert.equal(h.byUid('A', 2).comment, 'B', '磁盘保留外部写入，不能被本地 C 覆盖');
    const drafts = h.Actions.conflictsState();
    assert.equal(drafts.length, 1, '被拒的编辑必须留在冲突箱里');
    assert.equal(drafts[0].local, 'C');
    assert.equal(drafts[0].disk, 'B');
});

test('P0-3 结果未知：真实落盘但响应丢失，核对确认已写入后正常继续', async () => {
    const h = createSessionHarness();
    await loadA(h);

    h.beforePost = async (name, data, index) => (index === 1 ? 'unknown-applied' : undefined);
    h.Actions.updateEntry(2, item => { item.comment = 'B'; });
    await save(h);

    assert.equal(h.byUid('A', 2).comment, 'B', '写其实已经落盘');
    assert.equal(h.Actions.pendingSaveState()[0]?.state, 'unverified');

    // 网络恢复：核对只读不重放
    h.beforePost = null;
    await save(h);
    assert.equal(h.posts.length, 1, '核对不得盲目重放写请求');
    assert.equal(h.Actions.hasPendingSave(), false, '确认发送值之后退出未确认');
    assert.equal(h.Actions.conflictsState().length, 0);

    // 之后的新编辑照常走
    h.Actions.updateEntry(2, item => { item.comment = 'C'; });
    await save(h);
    assert.equal(h.byUid('A', 2).comment, 'C');
    assert.equal(h.posts.length, 2);
});

test('P0-3 结果未知：回读失败后再次读取也失败，保持未确认；恢复后才退出', async () => {
    const h = createSessionHarness();
    await loadA(h);

    let reads = 0;
    h.failGet = () => { reads += 1; return reads > 1; };   // 初始加载放行，之后全失败
    h.Actions.updateEntry(2, item => { item.comment = 'B'; });
    await save(h);
    assert.equal(h.byUid('A', 2).comment, 'B');
    assert.equal(h.Actions.pendingSaveState()[0]?.state, 'unverified');

    await save(h);                       // 核对时读取仍失败
    assert.equal(h.Actions.pendingSaveState()[0]?.state, 'unverified');
    assert.equal(h.posts.length, 1);

    h.failGet = null;
    await save(h);                       // 读取恢复，核对到发送值
    assert.equal(h.Actions.hasPendingSave(), false);
    assert.equal(h.posts.length, 1);
});

test('P0-3 结果未知：磁盘还是原值（没写进去）→ 保留草稿并按核对结果重写', async () => {
    const h = createSessionHarness();
    await loadA(h);

    h.beforePost = async (name, data, index) => (index === 1 ? 'unknown-not-applied' : undefined);
    h.Actions.updateEntry(2, item => { item.comment = 'B'; });
    await save(h);
    assert.equal(h.byUid('A', 2).comment, 'A-2', '第一笔确实没写进去');
    assert.equal(h.Actions.pendingSaveState()[0]?.state, 'unverified');

    h.beforePost = null;
    await save(h);                       // 核对自己原值 → 允许重写
    assert.equal(h.byUid('A', 2).comment, 'B', '核对确认未写入后才重写');
    assert.equal(h.Actions.hasPendingSave(), false);
    assert.equal(h.posts.length, 2);
});

test('P0-3 结果未知：磁盘是第三方值 → 进冲突箱、磁盘优先、不重放', async () => {
    const h = createSessionHarness();
    await loadA(h);

    h.beforePost = async (name, data, index) => (index === 1 ? 'unknown-applied' : undefined);
    h.Actions.updateEntry(2, item => { item.comment = 'B'; });
    await save(h);
    assert.equal(h.byUid('A', 2).comment, 'B');

    h.setDiskEntry('A', 2, { comment: 'X' });   // 外部又改成第三方值
    h.beforePost = null;
    await save(h);

    assert.equal(h.byUid('A', 2).comment, 'X', '磁盘优先，不拿本地值覆盖');
    assert.equal(h.posts.length, 1, '第三方值不触发重放');
    const drafts = h.Actions.conflictsState();
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].disk, 'X');
    assert.equal(h.Actions.hasPendingSave(), false);
});

test('P0-4 冲突草稿：跨书唯一 ID，按 ID 取到正确的那一本；会话回收不丢', async () => {
    const h = createSessionHarness();
    h.seed('A', [entry(1, 'A-1'), entry(2, 'A-2')]);
    h.seed('B', [entry(1, 'B-1'), entry(2, 'B-2')]);
    await h.loadNow('A');

    // A 上造一个冲突
    h.Actions.updateEntry(2, item => { item.comment = 'A-LOCAL'; });
    h.setDiskEntry('A', 2, { comment: 'A-REMOTE' });
    await save(h);

    // B 上再造一个冲突
    await h.loadNow('B');
    h.Actions.updateEntry(2, item => { item.comment = 'B-LOCAL'; });
    h.setDiskEntry('B', 2, { comment: 'B-REMOTE' });
    await save(h, 'B');

    const drafts = h.Actions.conflictsState();
    assert.equal(drafts.length, 2);
    const ids = new Set(drafts.map(item => item.id));
    assert.equal(ids.size, 2, '跨书草稿 ID 必须唯一');
    const bDraft = drafts.find(item => item.book === 'B');
    const taken = h.Actions.dropSessionConflict(bDraft.id);
    assert.equal(taken.book, 'B', '按 ID 取到的是 B 那一份');
    assert.equal(taken.local, 'B-LOCAL');
    const left = h.Actions.conflictsState();
    assert.equal(left.length, 1);
    assert.equal(left[0].book, 'A', 'A 的草稿不受影响');

    // 顺序打开另外 6 本书：A 的草稿和 ID 都不消失
    for (const name of ['C', 'D', 'E', 'F', 'G', 'H']) {
        h.seed(name, [entry(1, `${name}-1`)]);
        await h.loadNow(name);
    }
    const after = h.Actions.conflictsState();
    assert.equal(after.length, 1);
    assert.equal(after[0].book, 'A');
    assert.equal(after[0].local, 'A-LOCAL');
});

test('P0-4 当前活跃书闲置后第一次编辑仍有起点（会话被回收也不误判冲突）', async () => {
    const h = createSessionHarness({ ttl: 0 });   // 立刻过期，模拟闲置超过 TTL
    h.seed('A', [entry(1, 'A-1'), entry(2, 'A-2')]);
    await h.loadNow('A');

    // 面板一直停在 A；下一次 ensure/evict 会尝试回收它
    await tick(5);
    assert.equal(h.Actions.sessionFor('A').intentCount(), 0);

    h.Actions.updateEntry(2, item => { item.comment = 'AFTER-IDLE'; });
    await save(h);

    assert.equal(h.byUid('A', 2).comment, 'AFTER-IDLE', '活跃视图的起点不能丢');
    assert.equal(h.Actions.conflictsState().length, 0, '不能误报空起点冲突');
});

test('P0-5 本插件确认删书后，旧意图不写进同名新建；草稿留在冲突箱', async () => {
    const h = createSessionHarness();
    await loadA(h);

    h.Actions.updateEntry(2, item => { item.comment = 'OLD-DRAFT'; });   // 还没到防抖
    h.Actions.markBookDeleted('A');
    assert.equal(h.Actions.conflictsState().some(item => item.book === 'A' && item.local === 'OLD-DRAFT'), true,
        '删书时未结草稿转成孤立草稿');

    // 另一页在同一名字下原生重建（内容是新实例）
    h.nativeWrite('A', { entries: { 1: entry(1, 'NEW-1'), 2: entry(2, 'NEW-B') } });
    h.Actions.reviveBook('A');

    // 触发一次全局 flush：旧会话必须已经作废，旧意图不能写进新书
    h.Actions.updateEntry(1, item => { item.content = 'B-EDIT'; });   // 当前书是 B
    await save(h, 'B');
    await tick(2000);   // 给旧的防抖计时器足够机会
    assert.equal(h.byUid('A', 2).comment, 'NEW-B', '同名新书不得继承旧编辑');
    assert.equal(h.byUid('A', 1).comment, 'NEW-1');
});

test('P0-5 删书时的在途写：迟到回执作废，不把书建回来', async () => {
    const h = createSessionHarness();
    await loadA(h);

    const gate = h.deferred();
    h.beforePost = async () => { await gate.promise; };
    h.Actions.updateEntry(2, item => { item.comment = 'INFLIGHT'; });
    const sent = await waitFor(() => h.posts.length === 1, 6000);
    assert.equal(sent, true);

    h.Actions.markBookDeleted('A');
    h.disk.delete('A');                 // 服务器上文件已删
    gate.resolve();
    await tick(500);

    assert.equal(h.disk.has('A'), false, '已删的书不能被迟到的写入重建');
    assert.equal(h.Actions.hasPendingSave(), false);
});

test('P1 迟到 GET 不污染观测与宿主缓存，面板也不回退', async () => {
    const h = createSessionHarness();
    await loadA(h);

    // 1) 首笔写在途（挂住），期间切到 B 再回 A
    const postGate = h.deferred();
    h.beforePost = async () => { await postGate.promise; };
    h.Actions.updateEntry(2, item => { item.comment = 'B'; });
    const sent = await waitFor(() => h.posts.length === 1, 6000);
    assert.equal(sent, true);
    await h.Actions.loadBook('B');

    // 2) 切回 A 的读在写之前发起：截住它，快照还是旧值 A-2
    const readGate = h.deferred();
    let armed = false;
    h.beforeGet = async (name) => {
        if (!armed && name === 'A') { armed = true; await readGate.promise; }
    };
    armed = true;
    const loadPromise = h.Actions.loadBook('A');
    const staleRead = await waitFor(() => h.gets.some(item => item.name === 'A' && item.snapshot?.entries?.['2']?.comment === 'A-2'), 2000);
    assert.equal(staleRead, true, '应发起一次读到旧值的加载');

    // 3) 先放行写与核对（磁盘 B），最后才交付那份旧读
    const holder = h.beforePost;
    h.beforePost = null;
    postGate.resolve();
    await tick(120);
    assert.equal(h.byUid('A', 2).comment, 'B', '写已落盘并核对');
    readGate.resolve();
    await loadPromise;
    await tick(50);

    assert.equal(h.Actions.sessionFor('A').observedOf(2).comment, 'B', '旧读不能覆盖已确认的观测');
    assert.equal(h.cache.get('A').entries['2'].comment, 'B', '宿主缓存不能被旧读写脏');
    assert.equal(h.ui.lastEntries.find(item => item.uid === 2).comment, 'B', '界面不能回退到旧值');
    assert.equal(h.Actions.hasPendingSave(), false);
    void holder;
});

test('P1 普通字段保存成功发一次兼容通知，且不在写锁内', async () => {
    const h = createSessionHarness();
    await loadA(h);

    h.Actions.updateEntry(2, item => { item.comment = 'B'; });
    await save(h);

    assert.equal(h.notifications.length, 1, '一次确认写只发一次通知');
    assert.equal(h.notifications[0].name, 'A');
    assert.equal(h.lockViolations.length, 0, '通知必须在写入锁之外');
    assert.equal(h.notifications[0].data.entries['2'].comment, 'B', '通知带的是已确认落盘的数据');
});

test('P1 noop：没有补丁时也接受权威 disk，界面与缓存不再停在旧值', async () => {
    const h = createSessionHarness();
    await loadA(h);

    // 用户在面板上输入恰好的磁盘值：already-equal，不产生写
    h.setDiskEntry('A', 2, { comment: 'EDITED' });
    h.Actions.updateEntry(2, item => { item.comment = 'EDITED'; });
    await save(h);

    assert.equal(h.posts.length, 0, '没有补丁就不发 POST');
    assert.equal(h.cache.get('A').entries['2'].comment, 'EDITED', '缓存要接受这份权威读');
    assert.equal(h.state.entries.find(item => item.uid === 2).comment, 'EDITED', '面板列表要跟上磁盘');
    assert.equal(h.Actions.sessionFor('A').observedOf(2).comment, 'EDITED');
    assert.equal(h.Actions.hasPendingSave(), false);
});

test('P1 noop 冲突：磁盘第三方值时界面/缓存更新，重复轮次不再重复警告', async () => {
    const h = createSessionHarness();
    await loadA(h);

    h.setDiskEntry('A', 2, { comment: 'REMOTE' });   // 外部改，但没触发重载
    h.Actions.updateEntry(2, item => { item.comment = 'LOCAL'; });
    await save(h);

    const warningCount = h.warnings.filter(item => typeof item === 'string' && item.includes('不一致')).length;
    assert.equal(warningCount, 1, '这一轮只警告一次');
    assert.equal(h.ui.lastEntries.find(item => item.uid === 2).comment, 'REMOTE');
    assert.equal(h.cache.get('A').entries['2'].comment, 'REMOTE');
    const drafts = h.Actions.conflictsState();
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].disk, 'REMOTE');

    // 再来一轮没有新冲突的动作：不能再重绘/重复提示
    h.Actions.updateEntry(1, item => { item.comment = 'A-1b'; });
    await save(h);
    const laterWarnings = h.warnings.filter(item => typeof item === 'string' && item.includes('不一致')).length;
    assert.equal(laterWarnings, 1, '历史冲突不重复警告');
});

test('P1 切角色/聊天不等在途保存，页面先在新区里可用', async () => {
    const h = createSessionHarness();
    await loadA(h);

    const gate = h.deferred();
    h.beforePost = async () => { await gate.promise; };
    h.Actions.updateEntry(2, item => { item.comment = 'B'; });
    const sent = await waitFor(() => h.posts.length === 1, 6000);
    assert.equal(sent, true);

    const started = Date.now();
    await h.Actions.handleContextSwitch('character');
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 1500, `切换不应等慢写（用了 ${elapsed}ms）`);
    assert.ok(h.state.entriesIntentId, '切换后列表应重新获得写权');
    assert.equal(h.state.entriesBookName, 'A');

    gate.resolve();
    await tick(600);
    assert.equal(h.byUid('A', 2).comment, 'B', '在途写最终落盘');
    assert.equal(h.Actions.hasPendingSave(), false);
});
