// R9-B2.1 门槛：删除/重命名的权威读取失败，以及导入的新建/覆盖意图与目标版本冻结。
// 真实 actions.js + 会话 + 纯结构计划，只换宿主与 I/O。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHarness, entry, tick } from './session-harness.mjs';
import { createActionsHarness, entry as legacyEntry, loadNow as loadLegacy, tick as legacyTick } from './actions-harness.mjs';
import { ENTRY_TAG } from '../worldbook-identity.js';
import { EntryWrites } from '../worldbook-write-guard.js';

const tagged = (uid, content, tag, extra = {}) => entry(uid, content, { kelaodeEntryId: tag, ...extra });
const waitFor = async (fn, timeout = 2000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        if (fn()) return true;
        await tick(10);
    }
    return false;
};
const fileOf = (content = 'imported', extra = {}) => ({
    name: 'x.json',
    async text() {
        return JSON.stringify({
            entries: { 1: { uid: 1, content, kelaodeEntryId: 'TOLD', comment: content, key: [], order: 0, position: 1 } },
            ...extra,
        });
    },
});
const spyDelete = h => {
    const original = h.API.deleteWorldbook;
    const calls = [];
    h.API.deleteWorldbook = async name => {
        calls.push(name);
        return original(name);
    };
    return calls;
};
const spyRename = h => {
    const original = h.API.renameWorldbook;
    const calls = [];
    h.API.renameWorldbook = async (from, to) => {
        calls.push([from, to]);
        return original(from, to);
    };
    return calls;
};

test('B2.1 删除：首次权威读 500 → 取消保稿，重试成功', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'old', 'TOLD')]);
    await h.loadNow('A');
    h.type(1, 'content', 'DRAFT');
    const calls = spyDelete(h);
    let reads = 0;
    h.getStatus = name => {
        if (name !== 'A') return null;
        reads += 1;
        return reads === 1 ? 'error' : null;
    };
    const first = await h.Actions.deleteBookWithBarrier('A');
    assert.equal(first.ok, false);
    assert.equal(first.stage, 'read');
    assert.equal(calls.length, 0, '首次读失败不得调用删除');
    assert.equal(h.disk.has('A'), true);
    assert.equal(h.byUid('A', 1).content, 'old', '未冲刷的草稿不能写进磁盘或丢失');
    assert.equal(h.EntryWrites.isReserved('A'), false, '取消应释放预留');
    assert.equal(h.Actions.sessionFor('A').intentCount(), 1, '草稿保持未结');
    assert.equal(h.controlValue(1, 'content'), 'DRAFT');
    // 读恢复后重试：自己的待写照常落盘，删除成功
    h.getStatus = null;
    const second = await h.Actions.deleteBookWithBarrier('A');
    assert.equal(second.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(h.disk.has('A'), false);
    assert.equal(h.posts.filter(p => p.name === 'A').length, 1);
    assert.equal(h.posts.find(p => p.name === 'A').data.entries['1'].content, 'DRAFT', '重试先保存自己的草稿');
    assert.equal(h.EntryWrites.isReserved('A'), false);
});

test('B2.1 删除：最终复核 500 → 零删除调用、已落盘草稿保留、释放预留，可重试', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'old', 'TOLD')]);
    await h.loadNow('A');
    h.type(1, 'content', 'DRAFT');
    const calls = spyDelete(h);
    let reads = 0;
    h.getStatus = name => {
        if (name !== 'A') return null;
        reads += 1;
        return reads === 4 ? 'error' : null; // 1 基线，2 flush 读，3 写后核对，4 最终复核
    };
    const first = await h.Actions.deleteBookWithBarrier('A');
    assert.equal(first.ok, false);
    assert.equal(first.stage, 'read');
    assert.equal(calls.length, 0, '最终复核失败不得调用删除');
    assert.equal(h.disk.has('A'), true);
    assert.equal(h.byUid('A', 1).content, 'DRAFT', '自己的修改已落盘且应保留');
    assert.equal(h.EntryWrites.isReserved('A'), false);
    h.getStatus = null;
    const second = await h.Actions.deleteBookWithBarrier('A');
    assert.equal(second.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(h.disk.has('A'), false);
    assert.equal(h.EntryWrites.isReserved('A'), false);
});

test('B2.1 删除：自身待保存修改落盘后正常删除，不误判外部改动', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'old', 'TOLD')]);
    await h.loadNow('A');
    h.type(1, 'content', 'DRAFT');
    const calls = spyDelete(h);
    const result = await h.Actions.deleteBookWithBarrier('A');
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(h.posts.filter(p => p.name === 'A').length, 1);
    assert.equal(h.disk.has('A'), false);
    assert.equal(h.EntryWrites.isReserved('A'), false);
});

test('B2.1 删除：最终复核 404 → 零删除调用、按已不存在结清、释放预留', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'old', 'TOLD')]);
    await h.loadNow('A');
    const calls = spyDelete(h);
    let reads = 0;
    h.beforeGet = async name => {
        if (name !== 'A') return;
        reads += 1;
        if (reads === 2) h.disk.delete('A'); // 外部已删除，最终读拿到 404
    };
    h.getStatus = name => (name === 'A' && reads === 2 ? 'missing' : null);
    const result = await h.Actions.deleteBookWithBarrier('A');
    assert.equal(result.ok, true, '明确的 missing 不是读取失败');
    assert.equal(result.confirmedMissing, true);
    assert.equal(calls.length, 0, '404 时不得再发删除请求');
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.equal(h.Actions.isBookAlive('A'), false, '明确缺书后旧实例作废');
});

test('B2.1 重命名：首次权威读 500 → 取消保稿，重试成功', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'old', 'TOLD')]);
    await h.loadNow('A');
    h.type(1, 'content', 'DRAFT');
    const calls = spyRename(h);
    let reads = 0;
    h.getStatus = name => {
        if (name !== 'A') return null;
        reads += 1;
        return reads === 1 ? 'error' : null;
    };
    await h.Actions.actionRename();
    assert.equal(calls.length, 0, '首次读失败不得调用改名');
    assert.equal(h.disk.has('A'), true);
    assert.equal(h.disk.has('X'), false);
    assert.equal(h.byUid('A', 1).content, 'old');
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.equal(h.Actions.sessionFor('A').intentCount(), 1, '草稿保持未结');
    h.getStatus = null;
    await h.Actions.actionRename();
    assert.equal(calls.length, 1);
    assert.equal(h.disk.has('A'), false);
    assert.equal(h.disk.has('X'), true);
    assert.equal(h.byUid('X', 1).content, 'DRAFT', '重试先保存自己的草稿');
    assert.equal(h.byUid('X', 1)[ENTRY_TAG], 'TOLD', '改名不改条目标记');
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.equal(h.Actions.isBookAlive('A'), false);
});

test('B2.1 重命名：最终复核 500 → 零改名、保稿、释放预留，可重试', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'old', 'TOLD')]);
    await h.loadNow('A');
    h.type(1, 'content', 'DRAFT');
    const calls = spyRename(h);
    let reads = 0;
    h.getStatus = name => {
        if (name !== 'A') return null;
        reads += 1;
        return reads === 4 ? 'error' : null; // 1 基线，2 flush 读，3 写后核对，4 最终复核
    };
    await h.Actions.actionRename();
    assert.equal(calls.length, 0, '最终复核失败不得调用改名');
    assert.equal(h.disk.has('A'), true);
    assert.equal(h.disk.has('X'), false);
    assert.equal(h.byUid('A', 1).content, 'DRAFT');
    assert.equal(h.EntryWrites.isReserved('A'), false);
    h.getStatus = null;
    await h.Actions.actionRename();
    assert.equal(calls.length, 1);
    assert.equal(h.disk.has('A'), false);
    assert.equal(h.disk.has('X'), true);
    assert.equal(h.byUid('X', 1).content, 'DRAFT');
    assert.equal(h.EntryWrites.isReserved('A'), false);
});

test('B2.1 重命名：最终复核 404 → 零改名、旧实例作废、释放预留', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'old', 'TOLD')]);
    await h.loadNow('A');
    const calls = spyRename(h);
    let reads = 0;
    h.beforeGet = async name => {
        if (name !== 'A') return;
        reads += 1;
        if (reads === 2) h.disk.delete('A');
    };
    h.getStatus = name => (name === 'A' && reads === 2 ? 'missing' : null);
    await h.Actions.actionRename();
    assert.equal(calls.length, 0, '最终 404 不得调用改名');
    assert.equal(h.disk.has('X'), false, '不得创建新名');
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.equal(h.Actions.isBookAlive('A'), false, '旧书已确认不存在，旧实例应作废');
});

test('B2.1 导入：首次权威读 500 → 不猜测新建/覆盖，零写入，可重试', async () => {
    // 新建导入：目标名首次读取失败
    {
        const h = createSessionHarness();
        h.allowPostCreate = true;
        let confirmCalls = 0;
        h.Actions.confirmBookUpdate = async () => { confirmCalls += 1; return { confirmed: true, updateRegex: false }; };
        let reads = 0;
        h.getStatus = name => {
            if (name !== 'X') return null;
            reads += 1;
            return reads === 1 ? 'error' : null;
        };
        await h.Actions.actionHandleImport(fileOf('imported'));
        assert.equal(confirmCalls, 0);
        assert.equal(h.posts.length, 0, '读取失败不能当成书不存在并新建');
        assert.equal(h.disk.has('X'), false);
        assert.equal(h.EntryWrites.isReserved('X'), false);
        h.getStatus = null;
        await h.Actions.actionHandleImport(fileOf('imported'));
        assert.equal(h.posts.length, 1);
        assert.equal(h.byUid('X', 1).content, 'imported');
        assert.equal(h.disk.has('X'), true);
        assert.equal(h.EntryWrites.isReserved('X'), false);
    }
    // 覆盖导入：确认前的基线读取失败
    {
        const h = createSessionHarness();
        h.seed('A', [tagged(1, 'old', 'TOLD')]);
        await h.loadNow('A');
        let confirmCalls = 0;
        h.Actions.confirmBookUpdate = async () => { confirmCalls += 1; return { confirmed: true, updateRegex: false }; };
        let reads = 0;
        h.getStatus = name => {
            if (name !== 'A') return null;
            reads += 1;
            return reads === 1 ? 'error' : null;
        };
        await h.Actions.actionHandleImport(fileOf('imported'), 'A');
        assert.equal(confirmCalls, 0, '基线读不到不能弹旧确认或直接覆盖');
        assert.equal(h.posts.length, 0);
        assert.equal(h.byUid('A', 1).content, 'old');
        assert.equal(h.EntryWrites.isReserved('A'), false);
        h.getStatus = null;
        await h.Actions.actionHandleImport(fileOf('imported'), 'A');
        assert.equal(confirmCalls, 1);
        assert.equal(h.posts.length, 1);
        assert.equal(h.byUid('A', 1).content, 'imported');
    }
});

test('B2.1 导入：新建等待期间出现同名书 → 不覆盖，重新发起才走确认覆盖', async () => {
    const h = createSessionHarness();
    h.allowPostCreate = true;
    let confirmCalls = 0;
    let confirmArgs = null;
    h.Actions.confirmBookUpdate = async (...args) => {
        confirmCalls += 1;
        confirmArgs = args;
        return { confirmed: true, updateRegex: false };
    };
    const gate = h.deferred();
    let xReads = 0;
    h.beforeGet = async name => {
        if (name !== 'X') return;
        xReads += 1;
        if (xReads === 1) await gate.promise; // 首次权威读（准备新建）的等待期间，他页建了同名书
    };
    const running = h.Actions.actionHandleImport(fileOf('imported'));
    await waitFor(() => xReads === 1);
    h.seed('X', [tagged(1, 'ORIGINAL', 'TX')]);
    gate.resolve();
    await running;
    await tick(20);
    assert.equal(confirmCalls, 0, '最初按新建意图执行，不得自动弹覆盖确认');
    assert.equal(h.posts.length, 0, '同名书后来出现时先取消，不直接 POST');
    assert.equal(h.byUid('X', 1).content, 'ORIGINAL');
    assert.equal(h.byUid('X', 1)[ENTRY_TAG], 'TX');
    assert.equal(h.EntryWrites.isReserved('X'), false, '取消后释放预留');
    // 用户收到提示后重新发起，此时应正常询问是否覆盖；确认后覆盖成功并重建标记
    h.beforeGet = null;
    await h.Actions.actionHandleImport(fileOf('imported-2'));
    assert.equal(confirmCalls, 1, '重新发起才确认覆盖');
    assert.equal(confirmArgs?.[0], 'X');
    assert.equal(h.posts.length, 1);
    assert.equal(h.byUid('X', 1).content, 'imported-2');
    assert.notEqual(h.byUid('X', 1)[ENTRY_TAG], 'TOLD', '导入条目标记重建');
    assert.equal(h.EntryWrites.isReserved('X'), false);
});

test('B2.1 导入：覆盖确认期间外部修改目标 → 零写入、保稿、不换代', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'old', 'TOLD')]);
    await h.loadNow('A');
    h.type(1, 'content', 'DRAFT');
    const gate = h.deferred();
    let confirmCalls = 0;
    h.Actions.confirmBookUpdate = async () => {
        confirmCalls += 1;
        await gate.promise;
        return { confirmed: true, updateRegex: false };
    };
    const importing = h.Actions.actionHandleImport(fileOf('imported'), 'A');
    await waitFor(() => confirmCalls === 1);
    h.setDiskEntry('A', 1, { content: 'EXTERNAL' }); // 确认期间他页修改目标
    gate.resolve();
    await importing;
    await tick(20);
    assert.equal(confirmCalls, 1);
    assert.equal(h.posts.length, 0, '旧确认不能用于已变更的目标');
    assert.equal(h.byUid('A', 1).content, 'EXTERNAL', '外部修改保留，未被导入覆盖');
    assert.equal(h.Actions.sessionFor('A').incarnation, 0, '取消不换代');
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.equal(h.Actions.sessionFor('A').intentCount(), 1, '旧草稿仍在');
    assert.equal(h.controlValue(1, 'content'), 'DRAFT');
    // 重新确认（以当前磁盘为基线）后正常覆盖；旧草稿进冲突箱
    h.Actions.confirmBookUpdate = async () => { confirmCalls += 1; return { confirmed: true, updateRegex: false }; };
    await h.Actions.actionHandleImport(fileOf('imported-2'), 'A');
    await tick(20);
    assert.equal(h.posts.length, 1);
    assert.equal(h.byUid('A', 1).content, 'imported-2');
    assert.equal(h.Actions.sessionFor('A').incarnation, 1, '成功后只换代一次');
    assert.equal(h.EntryWrites.isReserved('A'), false);
    const drafts = h.Actions.conflictsState();
    assert.ok(drafts.some(item => item.local === 'DRAFT'), '旧草稿保留在冲突箱');
});

test('B2.1 导入：覆盖确认期间删除并同名重建 → 不覆盖新书、重新确认后才覆盖', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'old', 'TOLD')]);
    await h.loadNow('A');
    const gate = h.deferred();
    let confirmCalls = 0;
    h.Actions.confirmBookUpdate = async () => {
        confirmCalls += 1;
        await gate.promise;
        return { confirmed: true, updateRegex: false };
    };
    const importing = h.Actions.actionHandleImport(fileOf('imported'), 'A');
    await waitFor(() => confirmCalls === 1);
    h.disk.delete('A'); // 确认期间被删除并同名重建
    h.seed('A', [tagged(1, 'REBORN', 'XNEW')]);
    gate.resolve();
    await importing;
    await tick(20);
    assert.equal(h.posts.length, 0, '同名重建是另一个版本，旧确认不能沿用');
    assert.equal(h.byUid('A', 1).content, 'REBORN');
    assert.equal(h.byUid('A', 1)[ENTRY_TAG], 'XNEW');
    assert.equal(h.Actions.sessionFor('A').incarnation, 0);
    assert.equal(h.EntryWrites.isReserved('A'), false);
    h.Actions.confirmBookUpdate = async () => { confirmCalls += 1; return { confirmed: true, updateRegex: false }; };
    await h.Actions.actionHandleImport(fileOf('imported-2'), 'A');
    await tick(20);
    assert.equal(confirmCalls, 2);
    assert.equal(h.posts.length, 1);
    assert.equal(h.byUid('A', 1).content, 'imported-2');
    assert.notEqual(h.byUid('A', 1)[ENTRY_TAG], 'TOLD');
});

test('B2.1 导入：覆盖确认期间目标被删除 → 不降级新建、零写入、释放预留', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'old', 'TOLD')]);
    await h.loadNow('A');
    h.allowPostCreate = true; // 真实宿主对不存在名字的 edit 会创建文件，不能让覆盖意图变成新建
    const gate = h.deferred();
    let confirmCalls = 0;
    h.Actions.confirmBookUpdate = async () => {
        confirmCalls += 1;
        await gate.promise;
        return { confirmed: true, updateRegex: false };
    };
    const importing = h.Actions.actionHandleImport(fileOf('imported'), 'A');
    await waitFor(() => confirmCalls === 1);
    h.disk.delete('A');
    gate.resolve();
    await importing;
    await tick(20);
    assert.equal(h.posts.length, 0, '覆盖意图目标消失时不得走新建分支');
    assert.equal(h.disk.has('A'), false, '不得用导入文件悄悄重建');
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.equal(h.Actions.sessionFor('A').incarnation, 0);
    // 目标恢复后重新发起才会再次确认并覆盖
    h.seed('A', [tagged(1, 'REBORN', 'XNEW')]);
    h.Actions.confirmBookUpdate = async () => ({ confirmed: true, updateRegex: false });
    await h.Actions.actionHandleImport(fileOf('imported-2'), 'A');
    await tick(20);
    assert.equal(h.posts.length, 1);
    assert.equal(h.byUid('A', 1).content, 'imported-2');
});

test('B2.1 导入：确认弹窗期间切聊天/角色/世界书 → 取消、零写入、预留释放，恢复后可重试', async () => {
    for (const mode of ['chat', 'character', 'book']) {
        const h = createSessionHarness();
        h.seed('A', [tagged(1, 'old', 'TOLD')]);
        h.seed('B', [tagged(1, 'b', 'TB')]);
        await h.loadNow('A');
        const gate = h.deferred();
        let confirmCalls = 0;
        h.Actions.confirmBookUpdate = async () => {
            confirmCalls += 1;
            if (confirmCalls === 1) await gate.promise;
            return { confirmed: true, updateRegex: false };
        };
        const importing = h.Actions.actionHandleImport(fileOf('imported'), 'A');
        await waitFor(() => confirmCalls === 1);
        if (mode === 'chat') h.context.chatId = 'chat-2';
        else if (mode === 'character') h.context.characterId = 7;
        else await h.loadNow('B');
        gate.resolve();
        await importing;
        await tick(20);
        assert.equal(h.posts.length, 0, `${mode} 切换后旧确认必须失效`);
        assert.equal(h.byUid('A', 1).content, 'old');
        assert.equal(h.Actions.sessionFor('A').incarnation, 0);
        assert.equal(h.EntryWrites.isReserved('A'), false);
        // 恢复上下文后重试
        if (mode === 'chat') h.context.chatId = 'chat-1';
        else if (mode === 'character') h.context.characterId = 0;
        else await h.loadNow('A');
        await h.Actions.actionHandleImport(fileOf('imported-2'), 'A');
        await tick(20);
        assert.equal(confirmCalls, 2);
        assert.equal(h.posts.length, 1);
        assert.equal(h.byUid('A', 1).content, 'imported-2');
    }
});

test('B2.1 导入：用户取消确认 → 不预留不写入，重新发起成功', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'old', 'TOLD')]);
    await h.loadNow('A');
    let confirmCalls = 0;
    h.Actions.confirmBookUpdate = async () => {
        confirmCalls += 1;
        return confirmCalls === 1 ? { confirmed: false, updateRegex: false } : { confirmed: true, updateRegex: false };
    };
    await h.Actions.actionHandleImport(fileOf('imported'), 'A');
    assert.equal(h.posts.length, 0);
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.equal(h.byUid('A', 1).content, 'old');
    await h.Actions.actionHandleImport(fileOf('imported-2'), 'A');
    await tick(20);
    assert.equal(confirmCalls, 2);
    assert.equal(h.posts.length, 1);
    assert.equal(h.byUid('A', 1).content, 'imported-2');
});

test('B2.1 导入：结果未知后 loadBook 权威读结清 → 预留释放，可继续删除', async () => {
    const h = createSessionHarness();
    h.seed('A', [tagged(1, 'old', 'TOLD')]);
    await h.loadNow('A');
    let failAfter = false;
    h.afterPost = async () => { failAfter = true; };
    h.failGet = name => failAfter && name === 'A';
    let confirmCalls = 0;
    h.Actions.confirmBookUpdate = async () => {
        confirmCalls += 1;
        return { confirmed: true, updateRegex: false };
    };
    await h.Actions.actionHandleImport(fileOf('imported'), 'A');
    await tick(20);
    assert.equal(h.posts.length, 1);
    assert.equal(h.byUid('A', 1).content, 'imported', 'POST 已落盘');
    assert.equal(h.EntryWrites.isReserved('A'), true, '结果未知保留预留');
    // 下一次 loadBook 的权威读确认导入已生效：应结清未确认结构操作并释放导入预留
    h.failGet = null;
    h.afterPost = null;
    await h.loadNow('A');
    assert.equal(h.EntryWrites.isReserved('A'), false, 'loadBook 结清后不得继续永久占着预留');
    const calls = spyDelete(h);
    const result = await h.Actions.deleteBookWithBarrier('A');
    assert.equal(result.ok, true, '释放后可以继续删除');
    assert.equal(calls.length, 1);
    assert.equal(h.disk.has('A'), false);
});

test('B2.1 正常路径：新建导入与带正则选择的覆盖导入仍成功', async () => {
    // 新建导入：无同名目标，不弹覆盖确认，POST 创建并重建标记
    {
        const h = createSessionHarness();
        h.allowPostCreate = true;
        let confirmCalls = 0;
        h.Actions.confirmBookUpdate = async () => { confirmCalls += 1; return { confirmed: true, updateRegex: false }; };
        await h.Actions.actionHandleImport(fileOf('brand-new'));
        await tick(20);
        assert.equal(confirmCalls, 0);
        assert.equal(h.posts.length, 1);
        assert.equal(h.byUid('X', 1).content, 'brand-new');
        assert.notEqual(h.byUid('X', 1)[ENTRY_TAG], 'TOLD');
        assert.equal(h.EntryWrites.isReserved('X'), false);
        assert.equal(h.Actions.isBookAlive('X'), true);
    }
    // 覆盖导入：确认拿到 hasRegex，updateRegex=true 选择保留并生效
    {
        const h = createSessionHarness();
        h.seed('A', [tagged(1, 'old', 'TOLD'), tagged(2, 'keep', 'TKEEP')]);
        await h.loadNow('A');
        let confirmArgs = null;
        h.Actions.confirmBookUpdate = async (...args) => {
            confirmArgs = args;
            return { confirmed: true, updateRegex: true };
        };
        const file = fileOf('with-bundle', { extensions: { bundle: { version: 1, regexes: [] } } });
        await h.Actions.actionHandleImport(file, 'A');
        await tick(20);
        assert.equal(confirmArgs?.[0], 'A');
        assert.equal(confirmArgs?.[1], 'x.json');
        assert.equal(confirmArgs?.[2], true, '确认框仍收到 hasRegex');
        assert.equal(h.posts.length, 1);
        assert.equal(h.byUid('A', 1).content, 'with-bundle');
        assert.notEqual(h.byUid('A', 1)[ENTRY_TAG], 'TOLD', '旧标记不沿用');
        assert.equal(h.byUid('A', 2), null, '覆盖删除未包含在导入里的原条目');
        assert.equal(h.EntryWrites.isReserved('A'), false);
        assert.equal(h.Actions.sessionFor('A').incarnation, 1);
        assert.ok(h.notifications.some(n => n.name === 'A'), '成功后仍发兼容通知');
    }
});

test('B2.1 旧引擎：自身待写落盘后正常删除/改名，不被误判外部改动', async () => {
    const hDelete = createActionsHarness({ saveDelayMs: 0 });
    hDelete.seed('A', [legacyEntry(0, 'old'), legacyEntry(1, 'keep')]);
    await loadLegacy(hDelete, 'A');
    hDelete.Actions.updateEntry(0, e => { e.content = 'DRAFT'; });
    const removed = await hDelete.Actions.deleteBookWithBarrier('A');
    assert.equal(removed.ok, true, '旧引擎有自己待写时删除仍成功');
    assert.equal(hDelete.disk.has('A'), false);
    assert.equal(hDelete.diffs.length, 1, '删除前把自己的草稿落盘一次');
    assert.equal(hDelete.diffs[0].after.find(e => Number(e.uid) === 0).content, 'DRAFT');
    assert.equal(EntryWrites.isReserved('A'), false);

    const hRename = createActionsHarness({ saveDelayMs: 0 });
    hRename.seed('A', [legacyEntry(0, 'old'), legacyEntry(1, 'keep')]);
    await loadLegacy(hRename, 'A');
    hRename.Actions.updateEntry(0, e => { e.content = 'DRAFT'; });
    await hRename.Actions.actionRename();
    assert.equal(hRename.disk.has('A'), false, '旧引擎改名成功');
    assert.equal(hRename.disk.has('X'), true);
    assert.equal(hRename.disk.get('X').find(e => Number(e.uid) === 0).content, 'DRAFT');
    assert.equal(EntryWrites.isReserved('A'), false);
});
