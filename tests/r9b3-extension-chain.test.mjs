// R9-B3 共用扩展保存链：权威打开基准、只等本书、锁外发布/通知、失败保留与未确认核对。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRealHarness, entry, tick } from './r9b3-real-harness.mjs';

async function until(check, timeout = 1000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        const value = check();
        if (value) return value;
        await tick(5);
    }
    throw new Error('timeout waiting for condition');
}

async function setupA() {
    const h = createRealHarness();
    await h.ready;
    h.seed('A', [entry(1, 'disk-alpha', { kelaodeEntryId: 'T1', order: 1 }), entry(2, 'disk-beta', { kelaodeEntryId: 'T2', order: 2 })], { extensions: { other: 7 } });
    await h.loadNow('A');
    return h;
}

async function openSnapshot(h, name = '打开的快照') {
    await h.snapshots.openWorldbookSnapshots('A', { requireCurrentBook: true });
    const dialog = h.document.querySelector('.wb-snapshot-dialog[open]');
    assert.ok(dialog);
    dialog.querySelector('[data-name]').value = name;
    return {
        dialog,
        nameInput: dialog.querySelector('[data-name]'),
        save: dialog.querySelector('[data-save]'),
        status: dialog.querySelector('[data-status]'),
        list: dialog.querySelector('[data-entries]'),
    };
}

test('打开基准走一次权威读而不是宿主缓存；先等同书待写；别的书在途不挡打开', async () => {
    const h = await setupA();
    h.cache.set('A', { entries: { 1: { uid: 1, content: 'stale-host-cache' } } });
    const getsBefore = h.gets.length;
    const postsBefore = h.posts.length;
    await h.snapshots.openWorldbookSnapshots('A', { requireCurrentBook: true });
    const dialog = h.document.querySelector('.wb-snapshot-dialog[open]');
    assert.ok(dialog);
    assert.deepEqual(h.gets.slice(getsBefore).map(item => item.name), ['A'], '打开只做一次本书权威读');
    assert.equal(h.posts.length, postsBefore);
    assert.match(dialog.querySelector('[data-entries]').textContent, /disk-alpha/);
    assert.doesNotMatch(dialog.querySelector('[data-entries]').textContent, /stale-host-cache/);
    dialog.close();

    // 当前书面板有待写：工具条入口先等这本书落盘，再用新盘面建基准。
    h.Actions.updateEntry(1, item => { item.content = 'typed-before-open'; item.comment = 'typed-before-open'; });
    const button = h.document.createElement('button');
    const pendingOpen = h.UI.openSnapshotsFromToolbar(button, h.panel);
    await pendingOpen;
    assert.equal(h.posts.length, postsBefore + 1);
    assert.equal(h.byUid('A', 1).content, 'typed-before-open');
    const opened = h.document.querySelector('.wb-snapshot-dialog[open]');
    assert.ok(opened);
    assert.match(opened.querySelector('[data-entries]').textContent, /typed-before-open/);
    opened.close();
    if (h.state.debouncer) { clearTimeout(h.state.debouncer); h.state.debouncer = null; }

    // 乙书 B 的写请求悬挂时，甲书 A 的弹窗仍能打开。
    h.seed('B', [entry(1, 'b-content', { kelaodeEntryId: 'TB' })]);
    await h.loadNow('B');
    h.Actions.updateEntry(1, item => { item.content = 'B-in-flight'; });
    const gate = h.deferred();
    h.beforePost = async name => { if (name === 'B') await gate.promise; };
    const flushB = h.Actions.flushBookSession('B', { waitForInflight: true });
    await tick(10);
    await h.loadNow('A');
    const openedA = h.snapshots.openWorldbookSnapshots('A', { requireCurrentBook: true });
    await Promise.race([
        openedA,
        new Promise((_, reject) => setTimeout(() => reject(new Error('A 的打开被 B 的在途写阻塞')), 250)),
    ]);
    assert.ok(h.document.querySelector('.wb-snapshot-dialog[open]'));
    h.document.querySelector('.wb-snapshot-dialog[open]').close();
    gate.resolve();
    await flushB;
    h.beforePost = null;
    assert.equal(h.byUid('B', 1).content, 'B-in-flight');
});

test('POST 明确 500：失败保留名称与控件选择，不发布缓存/通知；同一弹窗重试一次成功', async () => {
    const h = await setupA();
    const ui = await openSnapshot(h, '重试快照');
    const firstBox = ui.list.querySelector('input[type="checkbox"]');
    firstBox.checked = false;
    firstBox.onchange();
    const cacheBefore = h.cache.get('A');
    let failOnce = true;
    h.failPost = () => {
        if (!failOnce) return undefined;
        failOnce = false;
        return 'fail';
    };
    ui.save.click();
    await until(() => ui.status.textContent.includes('HTTP 500'));
    assert.equal(h.posts.length, 1);
    assert.equal(ui.dialog.open, true);
    assert.equal(ui.nameInput.value, '重试快照');
    assert.equal(firstBox.checked, false, '草稿开关未被回滚');
    assert.equal(h.diskData('A').extensions.kelaode_worldbook_snapshots, undefined);
    assert.deepEqual(h.cache.get('A'), cacheBefore, '失败不得提前发布缓存');
    assert.equal(h.notifications.length, 0);

    ui.save.click();
    await until(() => ui.status.textContent.includes('已保存「重试快照」'));
    assert.equal(h.posts.length, 2);
    assert.equal(ui.dialog.open, true, '快照弹窗成功后保持打开以便继续保存');
    const saved = h.diskData('A').extensions.kelaode_worldbook_snapshots;
    assert.equal(saved.length, 1);
    assert.equal(saved[0].states['1'].disabled, true);
    assert.deepEqual(h.cache.get('A'), h.diskData('A'));
    assert.equal(h.notifications.length, 1);
});

test('POST 断线但已落盘：只读回读按后置条件确认，成功一次、通知一次，不重复写', async () => {
    const h = await setupA();
    const ui = await openSnapshot(h, '断线已写');
    let once = true;
    h.failPost = () => {
        if (!once) return undefined;
        once = false;
        return 'unknown-applied';
    };
    ui.save.click();
    await until(() => ui.status.textContent.includes('已保存「断线已写」'));
    assert.equal(ui.dialog.open, true);
    assert.equal(h.posts.length, 1, '只读核对后不重发');
    assert.equal(h.diskData('A').extensions.kelaode_worldbook_snapshots.length, 1);
    assert.equal(h.notifications.length, 1);
    assert.deepEqual(h.cache.get('A'), h.diskData('A'));
    ui.dialog.close();
});

test('POST 断线且核对未生效：未确认时零通知、不提前发布；再次核对明确未生效后允许重新发起', async () => {
    const h = await setupA();
    const ui = await openSnapshot(h, '断线未写');
    const cacheBefore = h.cache.get('A');
    let once = true;
    h.failPost = () => {
        if (!once) return undefined;
        once = false;
        return 'unknown-not-applied';
    };
    ui.save.click();
    await until(() => ui.status.textContent.includes('未确认'));
    assert.equal(ui.dialog.open, true);
    assert.equal(ui.nameInput.value, '断线未写');
    assert.equal(h.posts.length, 1);
    assert.equal(h.diskData('A').extensions.kelaode_worldbook_snapshots, undefined);
    assert.deepEqual(h.cache.get('A'), cacheBefore);
    assert.equal(h.notifications.length, 0);

    ui.save.click();
    await until(() => ui.status.textContent.includes('已保存「断线未写」'));
    assert.equal(h.posts.length, 2, '明确未生效后由用户再次点击才重新发起');
    assert.equal(ui.dialog.open, true);
    assert.equal(h.diskData('A').extensions.kelaode_worldbook_snapshots.length, 1);
    assert.equal(h.notifications.length, 1);
    ui.dialog.close();
});

test('POST 成功但回读失败：标未确认、不发布；读失败时阻止重复；恢复后只读结清且不自动重放', async () => {
    const h = await setupA();
    const ui = await openSnapshot(h, '回读失败');
    const cacheBefore = h.cache.get('A');
    let failNextGet = false;
    h.beforePost = name => {
        if (name !== 'A') return;
        failNextGet = true;
        h.beforePost = null;
    };
    h.failGet = (name, index) => {
        if (name === 'A' && failNextGet) {
            failNextGet = false;
            return true;
        }
        return false;
    };
    ui.save.click();
    await until(() => ui.status.textContent.includes('未确认'));
    assert.equal(h.posts.length, 1);
    assert.equal(h.diskData('A').extensions.kelaode_worldbook_snapshots.length, 1, '第一次已实际落盘');
    assert.deepEqual(h.cache.get('A'), cacheBefore, '回读失败不得把旧/猜的值写入缓存');
    assert.equal(h.notifications.length, 0);
    assert.equal(ui.dialog.open, true);
    assert.equal(ui.nameInput.value, '回读失败');

    // 后续读取也失败：保留未确认保护，不再 POST。
    h.getStatus = () => 'error';
    ui.save.click();
    await until(() => ui.status.textContent.includes('上一次操作结果仍未确认'));
    assert.equal(h.posts.length, 1);
    assert.equal(ui.dialog.open, true);
    assert.equal(h.notifications.length, 0);

    // 恢复读取：只读结清上一笔（已生效），再按新盘面重算本次保存；同名快照拒绝而不是自动重放。
    h.getStatus = null;
    h.failGet = null;
    ui.save.click();
    await until(() => ui.status.textContent.includes('已有同名快照'));
    assert.equal(h.posts.length, 1, '已确认落盘的上一笔绝不自动重发');
    assert.equal(ui.dialog.open, true);
    assert.equal(h.notifications.length, 0, '未确认路径不补发成功通知');
    // 换成新名称后可以继续正常保存。
    ui.nameInput.value = '恢复后的新快照';
    ui.save.click();
    await until(() => ui.status.textContent.includes('已保存「恢复后的新快照」'));
    assert.equal(h.posts.length, 2);
    assert.equal(h.notifications.length, 1);
    assert.equal(h.diskData('A').extensions.kelaode_worldbook_snapshots.length, 2);
    ui.dialog.close();
});

test('通知在写锁之外发布：监听器重入同一队列不会死锁；首次锁外发布即完成', async () => {
    const h = await setupA();
    let reentered = false;
    h.eventSource.on('worldinfo-updated', async () => {
        const queued = h.modules.queue.withWorldbookWriteLock(async () => 'ok');
        await Promise.race([
            queued,
            new Promise((_, reject) => setTimeout(() => reject(new Error('通知仍在写锁内')), 200)),
        ]);
        reentered = true;
    });
    const ui = await openSnapshot(h, '锁外通知');
    ui.save.click();
    await until(() => ui.status.textContent.includes('已保存「锁外通知」'));
    assert.equal(reentered, true);
    assert.equal(h.posts.length, 1);
    assert.equal(h.notifications.length, 1);
});

test('生产只保留按书会话写入路径：没有 legacy 开关或运行时切换方法', async () => {
    const h = await setupA();
    assert.equal(h.Actions.engineName(), 'session');
    assert.equal(h.Actions.setEngine, undefined);
    h.Actions.updateEntry(1, item => { item.content = 'session-only'; });
    await h.Actions.flushPendingSave();
    assert.equal(h.posts.length, 1);
    assert.equal(h.posts[0].data.entries['1'].content, 'session-only');
    assert.equal(h.byUid('A', 1).content, 'session-only');
});
