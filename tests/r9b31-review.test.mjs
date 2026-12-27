// R9-B3.1 独立回归。放入 tests/，使用同目录的 r9b3-real-harness.mjs。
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
    };
}

function change(box, value) {
    box.checked = value;
    box.onchange();
}

for (const mode of ['normal', 'import', 'external', 'retry']) test('正则迁移 ' + mode, async () => {
    const h = await setup();
    const source = rule('source-1', '待迁移规则', { id: 'source-1' });
    const resetRegex = () => {
        h.extensionSettings.regex = [JSON.parse(JSON.stringify(source))];
    };
    const openManagerA = async () => {
        const opening = h.regex.openManager('A');
        const modal = await until(() => h.document.querySelector('.wbr-dialog[open]'));
        await opening;
        return { opening, modal };
    };
    const chooseSourceAndMove = async modal => {
        buttonByText(modal, '移动已有').click();
        const picker = await until(() => [...h.document.querySelectorAll('.wbr-dialog[open]')].find(dialog => dialog !== modal));
        const checkbox = picker.querySelector('input[type="checkbox"]');
        assert.ok(checkbox);
        checkbox.checked = true;
        checkbox.onchange?.();
        picker.querySelector('.wbr-picker-list').onchange?.();
        const move = buttonByText(picker, '移到世界书');
        assert.equal(move.disabled, false);
        move.click();
        return picker;
    };

    resetRegex();
    const {modal} = await openManagerA();
    const old = h.diskData('A');
    let notified = 0;
    h.eventSource.on('worldinfo-updated', async () => {
        if (++notified !== 1) return;
        if (mode === 'import') {
            h.Actions.confirmBookUpdate = async () => ({confirmed:true, updateRegex:true});
            await h.Actions.actionHandleImport({name:'replacement.json', text:async () => JSON.stringify(old)}, 'A');
        }
        if (mode === 'external') h.nativeWrite('A', old);
    });
    if (mode === 'retry') {
        h.beforePost = () => {
            h.beforePost = null;
            return 'unknown-applied';
        };
        h.failGet = () => {
            if (h.posts.length === 0) return false;
            h.failGet = null;
            return true;
        };
    }
    const picker = await chooseSourceAndMove(modal);
    const count = () => h.modules.core.readBundle(h.diskData('A')).filter(r => r.scriptName === source.scriptName).length;
    const inSource = () => h.extensionSettings.regex.some(r => r.id === source.id);
    await until(() => !picker.open || h.errors.length);
    if (mode === 'retry') {
        assert.equal(h.posts.length, 1);
        assert.equal(count(), 1);
        assert.equal(inSource(), true);
        h.errors.length = 0;
        const button = buttonByText(picker, '移到世界书');
        if (!button.disabled) {
            button.click();
            await until(() => !picker.open || h.errors.length || h.posts.length > 1 || button.disabled);
            await tick(30);
        }
        assert.equal(count(), 1, '同一次迁移不得生成第二份规则');
        assert.equal(h.posts.length, 1);
    } else if (mode === 'normal') {
        assert.equal(count(), 1);
        assert.equal(inSource(), false);
        assert.equal(picker.open, false);
    } else {
        assert.equal(count(), 0, '目标应已被替换');
        assert.equal(h.posts.length, mode === 'import' ? 2 : 1);
        assert.equal(inSource(), true, '目标已丢失副本，必须保留源');
        assert.equal(picker.open, true);
    }
});

for (const mode of ['normal','field','extension','newer-read']) test('弹窗延迟读 ' + mode, async () => {
    const h = await setup(), wait = h.deferred(), started = h.deferred();
    h.beforeGet = async () => {
        h.beforeGet = null;
        started.resolve();
        await wait.promise;
    };
    const values = () => [h.byUid('A',1).content, h.cache.get('A').entries[1].content,
        h.Actions.sessionFor('A').observed.get(1).content];
    const opening = h.snapshots.openWorldbookSnapshots('A').catch(e => e.message);
    await started.promise;
    try {
        if (mode === 'field') {
            h.Actions.updateEntry(1, item => { item.content = 'NEW'; });
            await h.Actions.flushBookSession('A', {waitForInflight:true});
        } else if (mode === 'extension') {
            await h.regex.updateBook('A', b => ({...b, entries:{...b.entries, 1:{...b.entries[1], content:'NEW'}}}));
        } else if (mode === 'newer-read') {
            h.setDiskEntry('A', 1, {content:'NEW'});
            await h.Actions.prepareBookForEdit(h.Actions.captureBookDialog('regex-editor','A'));
        }
        if (mode !== 'normal') assert.deepEqual(values(), ['NEW','NEW','NEW'], '先确认新值已发布');
    } finally { wait.resolve(); }
    await opening;
    if (mode === 'normal') assert.ok(h.document.querySelector('.wb-snapshot-dialog[open]'));
    else assert.deepEqual(values(), ['NEW','NEW','NEW'], '迟到的旧读不得倒灌');
});

for (const swap of [false,true]) test('先存分组再存全快照，替换未选对象=' + swap, async () => {
    const h = await setup(), ui = await openSnapshot(h), group = ui.dialog.querySelector('[data-group]');
    change(group, true);
    const boxes = ui.list.querySelectorAll('input[type="checkbox"]');
    change(boxes[1], true);
    change(boxes[2], false);
    if (swap) h.setDiskEntry('A', 2, {kelaodeEntryId:'NEW2', content:'replacement'});
    ui.name.value = 'group1';
    ui.save.click();
    await until(() => ui.status.textContent.includes('已保存'));
    assert.equal(h.posts.length, 1);
    change(group, false);
    ui.name.value = 'full2';
    ui.save.click();
    await until(() => !ui.save.disabled);
    const snaps = h.modules.chat.readSnapshots(h.diskData('A'));
    assert.deepEqual(Object.keys(snaps[0].states), ['1']);
    if (swap) {
        assert.notEqual(snaps[1]?.states[2]?.disabled, true, '旧目标的草稿禁止交给新对象');
        if (h.posts.length === 1) assert.equal(ui.name.value, 'full2');
    } else {
        assert.equal(h.posts.length, 2);
        assert.equal(snaps[1].states[2].disabled, true, '同一对象的未选草稿不能丢');
    }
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
for (const mode of ['same','swap','swap-unknown']) test('随机组读回 ' + mode, async () => {
    const h = await setup();
    h.setDiskEntry('A', 3, entry(3,'条目三',{kelaodeEntryId:'TA3',order:3}));
    for (const id of [1,2]) h.setDiskEntry('A', id, {group:'outfits',constant:true,groupWeight:100});
    const ui = await openRandom(h);
    ui.select.value = 'outfits';
    ui.select.onchange();
    change(ui.list.querySelectorAll('input[type="checkbox"]')[2], true);
    if (mode === 'swap-unknown') h.beforePost = () => 'unknown-applied';
    h.afterPost = () => h.setDiskEntry('A', 3, {content:'external', ...(mode !== 'same' ? {kelaodeEntryId:'SWAP3'} : {})});
    assert.equal(ui.save.disabled, false);
    ui.save.click();
    await until(() => !ui.dialog.open || !ui.save.disabled);
    assert.equal(h.posts.length, 1);
    assert.equal(h.byUid('A',3).group,'outfits');
    assert.equal(h.byUid('A',3).content,'external');
    assert.equal(ui.saved(), mode === 'same' ? 1 : 0);
    assert.equal(h.notifications.length, mode === 'same' ? 1 : 0);
    assert.equal(ui.dialog.open, mode !== 'same');
});
