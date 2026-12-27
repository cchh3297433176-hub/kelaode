// R9-B3 真实入口回归：面板工具条、快捷悬浮球、配套正则管理器/独立编辑入口。
// 真实 ESM 加载生产模块；DOM 仅是最小桩，不替代真实浏览器/原生 ST 验收。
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

test('面板工具条快照与随机组入口：先等当前书的待写，再打开弹窗并保留原操作', async () => {
    const h = await setup();
    h.Actions.updateEntry(1, item => { item.comment = '面板刚输入'; item.content = '面板刚输入'; });
    const button = h.document.createElement('button');
    button.disabled = false;
    await h.UI.openRandomGroupFromToolbar(button, h.panel);
    assert.equal(h.byUid('A', 1).content, '面板刚输入', '打开随机组前先写入本书待写');
    assert.equal(h.posts.length, 1);
    const randomDialog = h.document.querySelector('.wb-random-dialog[open]');
    assert.ok(randomDialog);
    assert.match(randomDialog.querySelector('[data-list]').textContent, /面板刚输入/);
    assert.equal(button.disabled, false);
    randomDialog.close();

    h.Actions.updateEntry(2, item => { item.comment = '快照基准'; item.content = '快照基准'; });
    const snapshotButton = h.document.createElement('button');
    await h.UI.openSnapshotsFromToolbar(snapshotButton, h.panel);
    assert.equal(h.byUid('A', 2).content, '快照基准');
    const snapshotDialog = h.document.querySelector('.wb-snapshot-dialog[open]');
    assert.ok(snapshotDialog);
    assert.match(snapshotDialog.querySelector('[data-entries]').textContent, /快照基准/);
    assert.equal(snapshotButton.disabled, false);
    snapshotDialog.close();
    if (h.state.debouncer) { clearTimeout(h.state.debouncer); h.state.debouncer = null; }
});

test('快捷悬浮球直开快照：可为非编辑页当前书建立权威基准，并先保存那本书自己的待写', async () => {
    const h = await setup();
    // 先在 B 上产生未写草稿，再切回编辑 A；B 的草稿仍属于 B。
    await h.loadNow('B');
    h.Actions.updateEntry(1, item => { item.comment = '乙书的待写'; item.content = '乙书的待写'; });
    await h.loadNow('A');
    assert.equal(h.state.currentBookName, 'A');
    // 通过快捷悬浮球的收藏项显示 B；真实点击球→行内快照按钮。
    h.extensionSettings.kelaode_worldbook_quick = { pins: ['B'] };
    const shell = h.document.createElement('div'); shell.id = 'sheld';
    const composer = h.document.createElement('div'); composer.id = 'form_sheld';
    shell.append(composer);
    h.document.body.append(shell);
    h.quick.initWorldbookQuick();
    const widget = h.document.querySelector('.wb-quick-widget');
    assert.ok(widget, '快捷悬浮球已挂载');
    const ball = widget.querySelector('[data-ball]');
    ball.click();
    const row = await until(() => widget.querySelectorAll('.wb-quick-row').find(item => item.querySelector('.wb-quick-name')?.textContent === 'B'));
    const snapshotButton = row.querySelector('.wb-quick-icon');
    assert.ok(snapshotButton);
    snapshotButton.click();
    const dialog = await until(() => h.document.querySelector('.wb-snapshot-dialog[open]'));
    assert.equal(dialog.querySelector('[data-book]').textContent, 'B');
    // B 的待写已在打开基准前落盘，弹窗看到的是最新盘面。
    assert.equal(h.byUid('B', 1).content, '乙书的待写');
    assert.match(dialog.querySelector('[data-entries]').textContent, /乙书的待写/);
    assert.equal(h.state.currentBookName, 'A', '快捷入口不切换编辑页当前书');
    const nameInput = dialog.querySelector('[data-name]');
    nameInput.value = '乙的快捷快照';
    dialog.querySelector('[data-save]').click();
    await until(() => dialog.querySelector('[data-status]').textContent.includes('已保存「乙的快捷快照」'));
    assert.equal(h.diskData('B').extensions.kelaode_worldbook_snapshots.length, 1);
    assert.equal(h.diskData('A').extensions.kelaode_worldbook_snapshots, undefined, '不得写到编辑页当前书 A');
    assert.equal(h.state.currentBookName, 'A');
    assert.equal(h.byUid('A', 1).content, '甲一');
    assert.equal(h.byUid('B', 1).content, '乙书的待写');
    assert.deepEqual(h.cache.get('B'), h.diskData('B'));
    dialog.close();
    widget.querySelector('[data-close-menu]').click();
    if (h.state.debouncer) { clearTimeout(h.state.debouncer); h.state.debouncer = null; }
});

test('ui.js 的配套正则编辑器入口走权威基准；独立编辑入口可编辑非当前书 B 而不碰 A', async () => {
    const h = await setup();
    h.cache.set('A', { entries: {}, extensions: { kelaode_worldbook_regex: { version: 1, regexes: [rule('stale', '缓存里的旧规则')] } } });
    const host = h.document.createElement('div');
    host.id = 'wb-regex-editor';
    h.panel.append(host);
    h.state.editorMode = 'regex';
    const getsBefore = h.gets.length;
    await h.UI.renderRegexEditor();
    assert.equal(h.gets.length, getsBefore + 1, '编辑器只做一次权威打开读');
    const rows = host.querySelectorAll('.wbr-rule');
    assert.deepEqual(rows.map(row => row.textContent.includes('甲规则一') || row.textContent.includes('甲规则二')), [true, true]);
    assert.doesNotMatch(host.textContent, /缓存里的旧规则/);
    // 点真实行的「编辑」，保存后只改 A 的规则一
    rows[0].querySelectorAll('button')[0].click();
    const modal = await until(() => h.document.querySelector('.wbr-dialog[open]'));
    const form = modal.querySelector('form');
    const inputs = form.querySelectorAll('input').filter(input => input.type !== 'checkbox');
    inputs[0].value = '甲规则一·面板改';
    form.querySelector('button[type="submit"]').click();
    await until(() => !modal.open);
    assert.equal(h.modules.core.readBundle(h.diskData('A'))[0].scriptName, '甲规则一·面板改');
    assert.equal(h.modules.core.readBundle(h.diskData('A'))[1].scriptName, '甲规则二');
    assert.equal(h.modules.core.readBundle(h.diskData('B'))[0].scriptName, '乙规则一');
    host.remove();

    // 独立入口：当前页仍为 A，encode 编辑指向 B 的规则一。
    h.state.editorMode = 'entries';
    assert.equal(h.state.currentBookName, 'A');
    const opening = h.regex.openManager('B', 'r1');
    const edit = await until(() => h.document.querySelector('.wbr-dialog[open]'));
    const editForm = edit.querySelector('form');
    const editInputs = editForm.querySelectorAll('input').filter(input => input.type !== 'checkbox');
    editInputs[0].value = '乙规则一·独立改';
    editForm.querySelector('button[type="submit"]').click();
    await opening;
    assert.equal(h.modules.core.readBundle(h.diskData('B'))[0].scriptName, '乙规则一·独立改');
    assert.equal(h.modules.core.readBundle(h.diskData('A'))[0].scriptName, '甲规则一·面板改');
    assert.equal(h.state.currentBookName, 'A');
});

test('原生正则面板的编辑按钮（worldbook-regex.js:192）仍打开独立编辑弹窗并走共用保存链', async () => {
    const h = await setup();
    h.context.chatMetadata.world_info = 'A';
    const container = h.document.createElement('div');
    container.id = 'regex_container';
    container.innerHTML = '<div class="regex_settings"><div class="inline-drawer"><div class="inline-drawer-content"></div></div></div>';
    h.document.body.append(container);
    await h.regex.initWorldbookRegex();
    const panel = await until(() => h.document.querySelector('#wbr-native-panel'));
    const row = await until(() => panel.querySelectorAll('.wbr-rule').find(item => item.textContent.includes('甲规则一')));
    const editButton = row.querySelectorAll('button').find(button => button.textContent.trim() === '编辑');
    assert.ok(editButton, '原生面板编辑按钮存在');
    editButton.click();
    const modal = await until(() => h.document.querySelector('.wbr-dialog[open]'));
    const form = modal.querySelector('form');
    const inputs = form.querySelectorAll('input').filter(input => input.type !== 'checkbox');
    inputs[0].value = '原生面板进入后修改';
    form.querySelector('button[type="submit"]').click();
    await until(() => !modal.open);
    assert.equal(h.modules.core.readBundle(h.diskData('A')).find(item => item.id === 'r1').scriptName, '原生面板进入后修改');
    assert.equal(h.modules.core.readBundle(h.diskData('B'))[0].scriptName, '乙规则一');
});

test('正则移到世界书：保留并发无关规则；源保存失败只撤销本次新增 id，不向换代目标补偿', async () => {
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

    // 1) 正常迁移：源规则移除，目标新增全新 id 的副本，并发新增的无关规则保留。
    resetRegex();
    let { modal } = await openManagerA();
    let picker = await chooseSourceAndMove(modal);
    await until(() => !picker.open);
    let bundle = h.modules.core.readBundle(h.diskData('A'));
    assert.ok(bundle.some(item => item.scriptName === '待迁移规则'));
    assert.equal(h.extensionSettings.regex.length, 0);
    assert.equal(h.posts.length, 1);
    modal.close();

    // 2) 源保存失败：先写目标，再触发失败；期间目标出现并发无关规则。
    h.extensionSettings.regex = [rule('source-2', '失败迁移规则')];
    h.posts.length = 0;
    h.errors.length = 0;
    let failedOnce = false;
    h.saveScriptsByType = async () => {
        failedOnce = true;
        const data = h.diskData('A');
        const key = h.modules.core.BUNDLE_KEY;
        data.extensions[key].regexes.push(rule('concurrent-1', '并发新增规则'));
        h.setBook('A', data);
        throw new Error('源位置保存失败');
    };
    ({ modal } = await openManagerA());
    picker = await chooseSourceAndMove(modal);
    await until(() => h.errors.some(message => message.includes('源位置保存失败')));
    assert.equal(failedOnce, true);
    assert.equal(h.posts.length, 2, '一次目标新增 + 一次按 id 补偿');
    bundle = h.modules.core.readBundle(h.diskData('A'));
    assert.equal(bundle.some(item => item.scriptName === '失败迁移规则'), false, '本次新增的规则被撤销');
    assert.ok(bundle.some(item => item.scriptName === '并发新增规则'), '并发的无关规则不被补偿盖掉');
    assert.equal(h.extensionSettings.regex.length, 1, '源规则仍在原位置');
    assert.equal(picker.open, true, '迁移失败保留弹窗');
    h.errors.length = 0;
    h.saveScriptsByType = null;
    picker.close();
    modal.close();

    // 3) 目标写入已生效，但源保存失败前目标已经换代：绝不向新实例补偿。
    h.extensionSettings.regex = [rule('source-3', '换代迁移规则')];
    h.posts.length = 0;
    h.errors.length = 0;
    const beforeA = h.diskData('A');
    h.saveScriptsByType = async () => {
        h.Actions.reviveBook('A', { bump: true });
        throw new Error('源位置保存失败');
    };
    ({ modal } = await openManagerA());
    picker = await chooseSourceAndMove(modal);
    await until(() => h.errors.some(message => message.includes('未执行补偿')));
    assert.equal(h.posts.length, 1, '换代后不能发补偿写');
    assert.equal(h.extensionSettings.regex.length, 1);
    assert.ok(h.modules.core.readBundle(h.diskData('A')).some(item => item.scriptName === '换代迁移规则'));
    assert.equal(h.modules.core.readBundle(beforeA).some(item => item.scriptName === '换代迁移规则'), false);
    h.saveScriptsByType = null;
    picker.close();
    modal.close();
});

test('正则迁移目标写入结果未知：不删源、不重试、不补偿新实例，保留弹窗与错误提示', async () => {
    const h = await setup();
    h.extensionSettings.regex = [rule('source-unknown', '未知迁移规则')];
    const opening = h.regex.openManager('A');
    const modal = await until(() => h.document.querySelector('.wbr-dialog[open]'));
    await opening;
    buttonByText(modal, '移动已有').click();
    const picker = await until(() => [...h.document.querySelectorAll('.wbr-dialog[open]')].find(dialog => dialog !== modal));
    const checkbox = picker.querySelector('input[type="checkbox"]');
    checkbox.checked = true;
    checkbox.onchange?.();
    picker.querySelector('.wbr-picker-list').onchange?.();
    const beforePosts = h.posts.length;
    let once = true;
    h.failPost = () => {
        if (!once) return undefined;
        once = false;
        return 'unknown-not-applied';
    };
    buttonByText(picker, '移到世界书').click();
    await until(() => h.errors.some(message => message.includes('未确认')));
    assert.equal(h.posts.length, beforePosts + 1, '只尝试一次，不自动重发');
    assert.equal(h.extensionSettings.regex.length, 1, '结果未知不得删源');
    assert.equal(h.modules.core.readBundle(h.diskData('A')).some(item => item.scriptName === '未知迁移规则'), false);
    picker.close();
    modal.close();
});
