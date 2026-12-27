// R9-B3.1 补充回归：独立复审 13 项之外，覆盖合法失败恢复、同操作重试、过期读与写后身份依赖。
// 真实 ESM 生产模块 + 最小 DOM/内存盘，不替代真实 SillyTavern/Chromium 验收。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRealHarness, entry, tick } from './r9b3-real-harness.mjs';

async function until(check, timeout = 1200) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        const value = check();
        if (value) return value;
        await tick(5);
    }
    throw new Error('timeout waiting for condition');
}

function rule(id, name, extra = {}) {
    return {
        id, scriptName: name, findRegex: `/${id}/g`, replaceString: id, placement: [2],
        markdownOnly: true, trimStrings: [], substituteRegex: 0, runOnEdit: true,
        minDepth: null, maxDepth: null, ...extra,
    };
}

function buttonByText(root, text) {
    return root.querySelectorAll('button').find(button => button.textContent.trim() === text);
}

async function setup() {
    const h = createRealHarness();
    await h.ready;
    const rulesA = h.modules.core.writeBundle({ entries: {} }, [rule('r1', '甲规则一'), rule('r2', '甲规则二')]);
    h.seed('A', [
        entry(1, '甲一', { kelaodeEntryId: 'TA1', order: 1 }),
        entry(2, '甲二', { kelaodeEntryId: 'TA2', order: 2 }),
    ], { extensions: { ...(rulesA.extensions || {}) } });
    const rulesB = h.modules.core.writeBundle({ entries: {} }, [rule('r1', '乙规则一')]);
    h.seed('B', [
        entry(1, '乙一', { kelaodeEntryId: 'TB1', order: 1 }),
        entry(2, '乙二', { kelaodeEntryId: 'TB2', order: 2 }),
    ], { extensions: { ...(rulesB.extensions || {}) } });
    await h.loadNow('A');
    return h;
}

async function openMigration(h) {
    const opening = h.regex.openManager('A');
    const modal = await until(() => h.document.querySelector('.wbr-dialog[open]'));
    await opening;
    buttonByText(modal, '移动已有').click();
    const picker = await until(() => [...h.document.querySelectorAll('.wbr-dialog[open]')].find(dialog => dialog !== modal));
    const checkbox = picker.querySelector('input[type="checkbox"]');
    assert.ok(checkbox);
    checkbox.checked = true;
    checkbox.onchange?.();
    picker.querySelector('.wbr-picker-list').onchange?.();
    return { modal, picker, move: buttonByText(picker, '移到世界书') };
}

const source = rule('source-1', '待迁移规则', { id: 'source-1' });

test('正则迁移：首次明确未生效，重试沿用同一目标 ID 与内容，只追加一份', async () => {
    const h = await setup();
    h.extensionSettings.regex = [JSON.parse(JSON.stringify(source))];
    h.beforePost = () => {
        h.beforePost = null;
        return 'unknown-not-applied';
    };
    const { picker, move } = await openMigration(h);
    move.click();
    await until(() => h.errors.some(message => message.includes('未确认')));
    assert.equal(h.posts.length, 1);
    assert.equal(h.extensionSettings.regex.length, 1, '未生效时源保留');
    assert.equal(h.modules.core.readBundle(h.diskData('A')).some(item => item.scriptName === source.scriptName), false);
    assert.equal(picker.open, true);
    h.errors.length = 0;
    assert.equal(move.disabled, false, '选择保留，可手动重试');
    move.click();
    await until(() => !picker.open || h.errors.length);
    assert.equal(picker.open, false);
    assert.equal(h.posts.length, 2);
    const first = h.modules.core.readBundle(h.posts[0].data).filter(item => item.scriptName === source.scriptName);
    const second = h.modules.core.readBundle(h.posts[1].data).filter(item => item.scriptName === source.scriptName);
    assert.equal(first.length, 1);
    assert.equal(second.length, 1);
    assert.equal(second[0].id, first[0].id, '重试沿用同一目标 ID');
    assert.deepEqual(second[0], first[0]);
    assert.equal(h.modules.core.readBundle(h.diskData('A')).filter(item => item.scriptName === source.scriptName).length, 1);
    assert.equal(h.extensionSettings.regex.some(item => item.id === source.id), false);
});

test('正则迁移：写入成功但通知期间外页改了本次新增规则 → 不删源、不补偿，提示保留', async () => {
    const h = await setup();
    h.extensionSettings.regex = [JSON.parse(JSON.stringify(source))];
    let modified = false;
    h.eventSource.on('worldinfo-updated', () => {
        if (modified) return;
        modified = true;
        const data = h.diskData('A');
        const bundle = data.extensions[h.modules.core.BUNDLE_KEY].regexes;
        const added = bundle.find(item => item.scriptName === source.scriptName);
        added.replaceString = 'EXTERNAL-EDIT';
        h.setBook('A', data);
    });
    const { picker, move } = await openMigration(h);
    move.click();
    await until(() => h.errors.some(message => message.includes('已保留源规则与选择')));
    assert.equal(h.posts.length, 1, '不向已改动的目标补偿');
    assert.equal(picker.open, true);
    assert.equal(h.extensionSettings.regex.some(item => item.id === source.id), true, '目标不再原样匹配，源保留');
    const bundle = h.modules.core.readBundle(h.diskData('A'));
    assert.equal(bundle.find(item => item.scriptName === source.scriptName).replaceString, 'EXTERNAL-EDIT');
    assert.equal(bundle.filter(item => item.scriptName === source.scriptName).length, 1);
});

test('正则迁移：外页改过同 ID 新增规则时源保存失败也不撤销它，保留其余规则与源', async () => {
    const h = await setup();
    h.extensionSettings.regex = [JSON.parse(JSON.stringify(source))];
    let failed = false;
    h.saveScriptsByType = async () => {
        failed = true;
        const data = h.diskData('A');
        const bundle = data.extensions[h.modules.core.BUNDLE_KEY].regexes;
        bundle.find(item => item.scriptName === source.scriptName).replaceString = 'OUTSIDE-CHANGE';
        bundle.push(rule('concurrent-1', '并发新增规则'));
        h.setBook('A', data);
        throw new Error('源位置保存失败');
    };
    const { picker, move } = await openMigration(h);
    move.click();
    await until(() => h.errors.some(message => message.includes('未执行补偿')));
    assert.equal(failed, true);
    assert.equal(h.posts.length, 1, '只发过目标新增，不发会删掉外改规则的补偿');
    const bundle = h.modules.core.readBundle(h.diskData('A'));
    assert.equal(bundle.find(item => item.scriptName === source.scriptName).replaceString, 'OUTSIDE-CHANGE', '外改的同 ID 规则保留');
    assert.ok(bundle.some(item => item.scriptName === '并发新增规则'), '无关并发规则保留');
    assert.equal(h.extensionSettings.regex.length, 1, '源仍在');
    assert.equal(picker.open, true);
    h.saveScriptsByType = null;
});

test('正则迁移：源保存失败且目标仍原样 → 补偿只撤销本次新增，源与并发规则保留', async () => {
    const h = await setup();
    h.extensionSettings.regex = [JSON.parse(JSON.stringify(source))];
    h.saveScriptsByType = async () => {
        const data = h.diskData('A');
        data.extensions[h.modules.core.BUNDLE_KEY].regexes.push(rule('concurrent-2', '并发无关规则'));
        h.setBook('A', data);
        throw new Error('源位置保存失败');
    };
    const { picker, move } = await openMigration(h);
    move.click();
    await until(() => h.errors.some(message => message.includes('源位置保存失败')));
    assert.equal(h.posts.length, 2, '一次新增 + 一次补偿');
    const bundle = h.modules.core.readBundle(h.diskData('A'));
    assert.equal(bundle.some(item => item.scriptName === source.scriptName), false);
    assert.ok(bundle.some(item => item.scriptName === '并发无关规则'));
    assert.equal(h.extensionSettings.regex.length, 1);
    assert.equal(picker.open, true);
    h.errors.length = 0;
    h.saveScriptsByType = null;
    assert.equal(move.disabled, false, '失败后选择仍在，可手动再试');
    move.click();
    await until(() => !picker.open || h.errors.length);
    assert.equal(picker.open, false);
    assert.equal(h.posts.length, 3);
    assert.equal(h.modules.core.readBundle(h.diskData('A')).filter(item => item.scriptName === source.scriptName).length, 1);
    assert.equal(h.extensionSettings.regex.length, 0);
});

test('正则迁移：源保存失败前已切聊天 → 不向新上下文补偿，源与目标副本都保留', async () => {
    const h = await setup();
    h.extensionSettings.regex = [JSON.parse(JSON.stringify(source))];
    h.saveScriptsByType = async () => {
        h.context.chatId = 'chat-2';
        h.context.chatMetadata = {};
        throw new Error('源位置保存失败');
    };
    const { picker, move } = await openMigration(h);
    move.click();
    await until(() => h.errors.some(message => message.includes('未执行补偿')));
    assert.equal(h.posts.length, 1);
    assert.equal(h.extensionSettings.regex.length, 1);
    assert.equal(h.modules.core.readBundle(h.diskData('A')).filter(item => item.scriptName === source.scriptName).length, 1);
    assert.equal(picker.open, true);
    h.saveScriptsByType = null;
});

test('正则迁移：外页并发新增无关规则，正常迁移保留它', async () => {
    const h = await setup();
    h.extensionSettings.regex = [JSON.parse(JSON.stringify(source))];
    let added = false;
    h.eventSource.on('worldinfo-updated', () => {
        if (added) return;
        added = true;
        const data = h.diskData('A');
        data.extensions[h.modules.core.BUNDLE_KEY].regexes.push(rule('concurrent-3', '外页并发规则'));
        h.setBook('A', data);
    });
    const { picker, move } = await openMigration(h);
    move.click();
    await until(() => !picker.open);
    const bundle = h.modules.core.readBundle(h.diskData('A'));
    assert.equal(bundle.filter(item => item.scriptName === source.scriptName).length, 1);
    assert.ok(bundle.some(item => item.scriptName === '外页并发规则'), '无关并发新增保留');
    assert.equal(h.extensionSettings.regex.length, 0);
    assert.equal(h.posts.length, 1);
});

test('同类生成新 ID 的入口：绑定生成正则回读失败后重试只结清，不追加第二份', async () => {
    const h = await setup();
    const input = { scriptName: '生成状态栏', findRegex: '/gen/g', replaceString: '<b>x</b>', placement: [2], markdownOnly: true };
    h.beforePost = () => {
        h.beforePost = null;
        return 'unknown-applied';
    };
    h.failGet = () => {
        if (h.posts.length === 0) return false;
        h.failGet = null;
        return true;
    };
    await assert.rejects(h.regex.bindGeneratedRegexes('A', [input]), /未确认/);
    assert.equal(h.posts.length, 1);
    const afterFirst = h.modules.core.readBundle(h.diskData('A'));
    assert.equal(afterFirst.filter(item => item.scriptName === '生成状态栏').length, 1);
    const result = await h.regex.bindGeneratedRegexes('A', [input]);
    assert.equal(result.count, 1);
    assert.equal(h.posts.length, 1, '已落盘的同操作不重发');
    const afterRetry = h.modules.core.readBundle(h.diskData('A'));
    assert.equal(afterRetry.filter(item => item.scriptName === '生成状态栏').length, 1);
    assert.equal(h.notifications.length, 0, '只读结清不补发成功通知');
});

test('同类生成新 ID 的入口：导入正则回读失败保留同一批目标，恢复后重试不追加第二份', async () => {
    const h = await setup();
    const opening = h.regex.openManager('A');
    const modal = await until(() => h.document.querySelector('.wbr-dialog[open]'));
    await opening;
    const file = modal.querySelector('input[type="file"]');
    assert.ok(file, '导入文件输入存在');
    file.files = [{ text: async () => JSON.stringify([{ scriptName: '导入规则', findRegex: '/imp/g', replaceString: 'y', placement: [2] }]) }];
    h.beforePost = () => {
        h.beforePost = null;
        return 'unknown-applied';
    };
    h.failGet = () => {
        if (h.posts.length === 0) return false;
        h.failGet = null;
        return true;
    };
    await file.onchange();
    assert.equal(h.posts.length, 1);
    assert.equal(h.errors.length, 1);
    assert.match(h.errors[0], /未确认/);
    assert.equal(h.modules.core.readBundle(h.diskData('A')).filter(item => item.scriptName === '导入规则').length, 1);
    await file.onchange();
    assert.equal(h.posts.length, 1, '同一批文件重试不重新生成 ID 追加');
    assert.equal(h.errors.length, 1, '第二次只读结清成功');
    assert.equal(h.modules.core.readBundle(h.diskData('A')).filter(item => item.scriptName === '导入规则').length, 1);
    assert.equal(h.notifications.length, 0);
});

for (const mode of ['field', 'extension', 'newer-read']) test('过期 missing 读不得清书或授权旧弹窗：' + mode, async () => {
    const h = await setup();
    const wait = h.deferred(), started = h.deferred();
    let heldIndex = 0;
    h.beforeGet = async name => {
        if (heldIndex) return;
        heldIndex = h.gets.length;
        started.resolve();
        await wait.promise;
    };
    // 只有被挂起的那一次旧读返回 404；之后的读照常返回盘面。
    h.getStatus = (name, index) => (index === heldIndex ? 'missing' : null);
    const opening = h.snapshots.openWorldbookSnapshots('A').catch(error => error);
    await started.promise;
    if (mode === 'field') {
        h.Actions.updateEntry(1, item => { item.content = 'NEW'; });
        await h.Actions.flushBookSession('A', { waitForInflight: true });
    } else if (mode === 'extension') {
        await h.regex.updateBook('A', b => ({ ...b, entries: { ...b.entries, 1: { ...b.entries[1], content: 'NEW' } } }));
    } else {
        h.setDiskEntry('A', 1, { content: 'NEW' });
        await h.Actions.prepareBookForEdit(h.Actions.captureBookDialog('regex-editor', 'A'));
    }
    assert.deepEqual([h.byUid('A', 1).content, h.cache.get('A').entries[1].content, h.Actions.sessionFor('A').observed.get(1).content], ['NEW', 'NEW', 'NEW']);
    wait.resolve();
    const result = await opening;
    assert.equal(typeof result?.message, 'string', '过期 missing 不得当成正常打开');
    assert.match(result.message, /变化|重新打开|不存在/);
    assert.equal(h.document.querySelector('.wb-snapshot-dialog[open]'), null, '旧弹窗不得打开');
    assert.equal(h.Actions.isBookAlive('A'), true, '过期 missing 不得标记删书');
    assert.equal(h.byUid('A', 1).content, 'NEW');
    assert.equal(h.cache.get('A').entries[1].content, 'NEW', '缓存不得被清或回退');
    assert.equal(h.Actions.sessionFor('A').observed.get(1).content, 'NEW');
});

test('慢书的打开读不阻塞另一本书的弹窗', async () => {
    const h = await setup();
    const gate = h.deferred(), started = h.deferred();
    let holdA = true;
    h.beforeGet = async name => {
        if (name !== 'A' || !holdA) return;
        holdA = false;
        started.resolve();
        await gate.promise;
    };
    const openingA = h.snapshots.openWorldbookSnapshots('A').catch(error => error);
    await started.promise;
    const openingB = h.snapshots.openWorldbookSnapshots('B');
    await Promise.race([
        openingB,
        new Promise((_, reject) => setTimeout(() => reject(new Error('B 的打开被慢书 A 阻塞')), 300)),
    ]);
    const dialogB = [...h.document.querySelectorAll('.wb-snapshot-dialog[open]')].find(dialog => dialog.querySelector('[data-book]').textContent === 'B');
    assert.ok(dialogB, 'B 弹窗已打开');
    dialogB.close();
    gate.resolve();
    const errorA = await openingA;
    assert.equal(errorA, undefined);
    const dialogA = [...h.document.querySelectorAll('.wb-snapshot-dialog[open]')].find(dialog => dialog.querySelector('[data-book]').textContent === 'A');
    assert.ok(dialogA, 'A 弹窗在放行后正常打开');
    dialogA.close();
    h.beforeGet = null;
});

async function openSnapshot(h) {
    await h.snapshots.openWorldbookSnapshots('A', { requireCurrentBook: true });
    const dialog = h.document.querySelector('.wb-snapshot-dialog[open]');
    assert.ok(dialog, 'snapshot dialog opened');
    return {
        dialog,
        name: dialog.querySelector('[data-name]'),
        save: dialog.querySelector('[data-save]'),
        status: dialog.querySelector('[data-status]'),
        list: dialog.querySelector('[data-entries]'),
        group: dialog.querySelector('[data-group]'),
    };
}

function change(box, value) {
    box.checked = value;
    box.onchange();
}

test('快照：分组保存后替换未选对象被拒，但重新分组保存仍可成功；外页新增条目按当前盘值纳入', async () => {
    const h = await setup();
    const ui = await openSnapshot(h);
    change(ui.group, true);
    let boxes = ui.list.querySelectorAll('input[type="checkbox"]');
    change(boxes[1], true);
    change(boxes[2], false);
    // 外页新增一个条目，再替换未选中的 UID2。
    h.setDiskEntry('A', 3, { uid: 3, content: '外页新增', comment: '外页新增', disable: true, order: 3, position: 1 });
    h.setDiskEntry('A', 2, { kelaodeEntryId: 'NEW2', content: 'replacement' });
    ui.name.value = 'group1';
    ui.save.click();
    await until(() => ui.status.textContent.includes('已保存'));
    assert.equal(h.posts.length, 1);
    let snaps = h.modules.chat.readSnapshots(h.diskData('A'));
    assert.deepEqual(Object.keys(snaps[0].states), ['1']);
    // 全快照再存：未选 UID2 被替换 → 拒绝，保留名称与选择。
    change(ui.group, false);
    ui.name.value = 'full2';
    ui.save.click();
    await until(() => !ui.save.disabled);
    assert.equal(h.posts.length, 1);
    assert.match(ui.status.textContent, /已变化|重新打开/);
    assert.equal(ui.dialog.open, true);
    assert.equal(ui.name.value, 'full2');
    // 重新只分组保存仍有效的 UID1：合法成功，新出现的 UID3 不进入旧选择。
    change(ui.group, true);
    ui.name.value = 'group2';
    ui.save.click();
    await until(() => ui.status.textContent.includes('已保存「group2」'));
    assert.equal(h.posts.length, 2);
    snaps = h.modules.chat.readSnapshots(h.diskData('A'));
    assert.deepEqual(Object.keys(snaps[1].states), ['1']);
    // 切回全快照：UID2 仍是被替换的对象，继续拒绝；关掉再重开才重新签发草稿。
    change(ui.group, false);
    ui.name.value = 'full3';
    ui.save.click();
    await until(() => !ui.save.disabled);
    assert.equal(h.posts.length, 2, '旧草稿不得交给替换对象');
    assert.equal(h.byUid('A', 2).kelaodeEntryId, 'NEW2');
    ui.dialog.close();
    // 重新打开后：全快照保存成功，新条目 UID3 按当前盘值（停用）纳入，UID2 用新对象自己的盘值。
    const ui2 = await openSnapshot(h);
    ui2.name.value = 'full4';
    ui2.save.click();
    await until(() => ui2.status.textContent.includes('已保存「full4」'));
    assert.equal(h.posts.length, 3);
    const saved = h.modules.chat.readSnapshots(h.diskData('A')).at(-1);
    assert.deepEqual(Object.keys(saved.states).sort(), ['1', '2', '3']);
    assert.equal(saved.states['3'].disabled, true, '新条目沿用当前盘值');
    assert.equal(saved.states['2'].disabled, false, 'UID2 用新对象自身盘值');
    ui2.dialog.close();
});

test('快照：目标条目被外页删除后全快照拒绝，分组仅存仍在的所选成员成功', async () => {
    const h = await setup();
    const ui = await openSnapshot(h);
    ui.name.value = 'full-deleted';
    h.replaceEntryRaw('A', 2, undefined);
    ui.save.click();
    await until(() => !ui.save.disabled);
    assert.equal(h.posts.length, 0, '目标删除时全快照整体拒绝');
    assert.match(ui.status.textContent, /删除、替换或重复|重新打开/);
    assert.equal(ui.dialog.open, true);
    change(ui.group, true);
    const boxes = ui.list.querySelectorAll('input[type="checkbox"]');
    // 弹窗自己的 book 只在保存成功后更新：两行（UID1、已被外页删除的 UID2）各带启用 + 纳入。
    assert.equal(boxes.length, 4);
    change(boxes[1], true);
    ui.name.value = 'group-alive';
    ui.save.click();
    await until(() => ui.status.textContent.includes('已保存「group-alive」'));
    assert.equal(h.posts.length, 1);
    const saved = h.modules.chat.readSnapshots(h.diskData('A'))[0];
    assert.deepEqual(Object.keys(saved.states), ['1']);
    ui.dialog.close();
});

async function openRandom(h) {
    const ticket = h.modules.shared.captureBookDialog('random-group', 'A', { requireCurrentBook: true });
    const book = await h.modules.shared.prepareBookForEdit(ticket);
    let saved = 0;
    h.random.openRandomGroups('A', book, () => {}, () => { saved += 1; }, () => h.context.chatMetadata, ticket);
    const dialog = h.document.querySelector('.wb-random-dialog[open]');
    assert.ok(dialog, 'random dialog opened');
    return {
        dialog,
        select: dialog.querySelector('[data-groups]'),
        label: dialog.querySelector('[data-label]'),
        rotation: dialog.querySelector('[data-rotation]'),
        list: dialog.querySelector('[data-list]'),
        status: dialog.querySelector('[data-status]'),
        save: dialog.querySelector('[data-save]'),
        saved: () => saved,
    };
}

async function randomSetup(h) {
    h.setDiskEntry('A', 3, entry(3, '条目三', { kelaodeEntryId: 'TA3', order: 3 }));
    for (const id of [1, 2]) h.setDiskEntry('A', id, { group: 'outfits', constant: true, groupWeight: 100 });
    await h.loadNow('A');
}

for (const mode of ['sent', 'unknown']) test('随机组：回读失败后未确认，外页换标使核对受阻且不重放（' + mode + '）', async () => {
    const h = await setup();
    await randomSetup(h);
    const ui = await openRandom(h);
    ui.select.value = 'outfits';
    ui.select.onchange();
    change(ui.list.querySelectorAll('input[type="checkbox"]')[2], true);
    if (mode === 'unknown') h.beforePost = () => {
        h.beforePost = null;
        return 'unknown-applied';
    };
    h.failGet = () => {
        if (h.posts.length === 0) return false;
        h.failGet = null;
        return true;
    };
    ui.save.click();
    await until(() => ui.status.textContent.includes('未确认'));
    assert.equal(h.posts.length, 1);
    assert.equal(ui.saved(), 0);
    assert.equal(h.notifications.length, 0);
    assert.equal(ui.dialog.open, true);
    // 外页保留分组字段但换标、改正文；之后的未确认核对必须受阻。
    h.setDiskEntry('A', 3, { kelaodeEntryId: 'SWAP3', content: 'external' });
    assert.equal(ui.save.disabled, false, '控件仍可操作');
    ui.save.click();
    await until(() => ui.status.textContent.includes('未确认'));
    assert.equal(h.posts.length, 1, '不得重放');
    assert.equal(ui.saved(), 0);
    assert.equal(h.notifications.length, 0);
    assert.equal(ui.dialog.open, true);
    assert.equal(h.byUid('A', 3).kelaodeEntryId, 'SWAP3', '外页换标保留，不被覆盖');
    assert.equal(h.byUid('A', 3).group, 'outfits');
    ui.dialog.close();
});

for (const mode of ['swap', 'missing', 'ambiguous', 'same-tag']) test('随机组仅改设置时的依赖身份：' + mode, async () => {
    const h = await setup();
    await randomSetup(h);
    const ui = await openRandom(h);
    ui.select.value = 'outfits';
    ui.select.onchange();
    ui.label.value = '只改设置';
    ui.label.oninput();
    assert.equal(ui.save.disabled, false);
    h.afterPost = () => {
        if (mode === 'swap') h.setDiskEntry('A', 1, { kelaodeEntryId: 'SWAP1' });
        else if (mode === 'missing') h.replaceEntryRaw('A', 2, undefined);
        else if (mode === 'ambiguous') h.setDiskEntry('A', 2, { kelaodeEntryId: '' });
        else h.setDiskEntry('A', 1, { content: 'external-non-dependency', order: 99 });
    };
    ui.save.click();
    await until(() => !ui.dialog.open || ui.status.textContent.includes('未确认'));
    if (mode === 'same-tag') {
        assert.equal(ui.dialog.open, false);
        assert.equal(ui.saved(), 1);
        assert.equal(h.notifications.length, 1);
        assert.equal(h.byUid('A', 1).content, 'external-non-dependency', '同标无关字段外改保留');
        assert.equal(h.byUid('A', 1).order, 99);
        assert.equal(h.byUid('A', 1).kelaodeEntryId, 'TA1');
        assert.equal(h.diskData('A').extensions.kelaode_worldbook_random_options.outfits.label, '只改设置');
    } else {
        assert.equal(h.posts.length, 1);
        assert.equal(ui.saved(), 0);
        assert.equal(h.notifications.length, 0);
        assert.equal(ui.dialog.open, true);
        assert.match(ui.status.textContent, /未确认/);
        if (mode === 'swap') assert.equal(h.byUid('A', 1).kelaodeEntryId, 'SWAP1');
        if (mode === 'missing') assert.equal(h.byUid('A', 2), null);
        if (mode === 'ambiguous') assert.equal(h.byUid('A', 2).kelaodeEntryId, '');
        ui.dialog.close();
    }
});
