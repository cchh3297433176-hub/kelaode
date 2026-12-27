// R9-B3 / R6-2：快照、随机组、配套正则的目标复核正反例。
// 直接加载生产源码（真实 ESM 链接），只替换宿主与 HTTP；不使用剥离 import 的沙箱。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRealHarness, entry, tick } from './r9b3-real-harness.mjs';

async function until(check, timeout = 800) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
        const value = check();
        if (value) return value;
        await tick(5);
    }
    throw new Error('timeout waiting for condition');
}

function ruleOne(extra = {}) {
    return {
        id: 'r1', scriptName: '规则一', findRegex: '/beta/g', replaceString: 'x',
        placement: [2], markdownOnly: true, disabled: false, ...extra,
    };
}

async function baseHarness({ withRegex = false, withGroup = false } = {}) {
    const h = createRealHarness();
    await h.ready;
    const rows = [
        entry(1, 'alpha', { kelaodeEntryId: 'T1', order: 1 }),
        entry(2, 'beta', { kelaodeEntryId: 'T2', order: 2 }),
    ];
    if (withGroup) for (const row of rows) Object.assign(row, { constant: true, group: 'outfits', groupWeight: 100 });
    const extensions = { other: 7 };
    if (withRegex) {
        extensions[h.modules.core.BUNDLE_KEY] = {
            version: 1,
            regexes: [{ ...ruleOne(), trimStrings: [], substituteRegex: 0, runOnEdit: true, minDepth: null, maxDepth: null }],
        };
    }
    h.seed('A', rows, { extensions });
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

async function openRegexEdit(h, ruleId = 'r1') {
    const opening = h.regex.openManager('A', ruleId);
    await tick(10);
    const dialog = await until(() => h.document.querySelector('.wbr-dialog[open]'));
    return { dialog, opening };
}

test('R6-2 正例：乙先改 UID2 并新增 UID3，甲随后打开并保存快照/随机组/正则都保留两项外改', async () => {
    const h = await baseHarness({ withRegex: true, withGroup: true });
    h.setDiskEntry('A', 2, { content: 'beta-by-B' });
    h.setDiskEntry('A', 3, { uid: 3, content: 'gamma-by-B', comment: 'gamma-by-B', key: ['g'], constant: false, disable: false, order: 3, position: 1 });

    // 快照
    {
        const beforePosts = h.posts.length;
        const ui = await openSnapshot(h);
        ui.name.value = '乙之后';
        ui.save.click();
        await until(() => ui.status.textContent.includes('已保存「乙之后」'));
        assert.equal(h.posts.length, beforePosts + 1);
        assert.equal(h.byUid('A', 2).content, 'beta-by-B');
        assert.equal(h.byUid('A', 3).content, 'gamma-by-B');
        const saved = h.diskData('A').extensions.kelaode_worldbook_snapshots.at(-1);
        assert.deepEqual(Object.keys(saved.states).sort(), ['1', '2', '3']);
        assert.equal(h.byUid('A', 3).kelaodeEntryId, undefined, '扩展保存不补写条目身份');
        ui.dialog.close();
    }

    // 随机组：把乙新增的 UID3 选入 outfits 并改名，保留乙正文
    {
        const beforePosts = h.posts.length;
        const ui = await openRandom(h);
        ui.select.value = 'outfits';
        ui.select.onchange();
        const boxes = ui.list.querySelectorAll('input[type="checkbox"]');
        assert.equal(boxes.length, 3);
        boxes[2].checked = true;
        boxes[2].onchange();
        ui.label.value = '乙之后的分组';
        ui.label.oninput();
        assert.equal(ui.save.disabled, false);
        ui.save.click();
        await until(() => !ui.dialog.open);
        assert.equal(h.posts.length, beforePosts + 1);
        assert.equal(h.byUid('A', 2).content, 'beta-by-B');
        assert.equal(h.byUid('A', 3).content, 'gamma-by-B');
        assert.equal(h.byUid('A', 3).group, 'outfits');
        assert.equal(typeof h.byUid('A', 3).kelaodeEntryId, 'string');
        assert.equal(h.byUid('A', 1).kelaodeEntryId, 'T1');
        assert.equal(h.byUid('A', 2).kelaodeEntryId, 'T2');
    }

    // 配套正则：编辑打开时已在乙落盘之后
    {
        const beforePosts = h.posts.length;
        const ui = await openRegexEdit(h);
        const form = ui.dialog.querySelector('form');
        const textInputs = form.querySelectorAll('input').filter(input => input.type !== 'checkbox');
        textInputs[0].value = '规则一·甲改';
        form.querySelector('button[type="submit"]').click();
        await ui.opening;
        assert.equal(ui.dialog.open, false);
        assert.equal(h.posts.length, beforePosts + 1);
        assert.equal(h.byUid('A', 2).content, 'beta-by-B');
        assert.equal(h.byUid('A', 3).content, 'gamma-by-B');
        assert.equal(h.modules.core.readBundle(h.diskData('A'))[0].scriptName, '规则一·甲改');
    }
});

test('正例：弹窗已开，乙改可靠同标条目的非依赖字段或新增无关项；快照/随机组/正则均保留外改且不丢选择', async () => {
    const h = await baseHarness({ withRegex: true, withGroup: true });

    // 快照：打开后乙改 UID2 的 order 并新增 UID4
    {
        const ui = await openSnapshot(h);
        ui.name.value = '并发保留';
        const firstBox = ui.list.querySelector('input[type="checkbox"]');
        firstBox.checked = false;
        firstBox.onchange();
        h.setDiskEntry('A', 2, { order: 42 });
        h.setDiskEntry('A', 4, { uid: 4, content: 'new-by-B', comment: 'new-by-B', disable: true, order: 4 });
        ui.save.click();
        await until(() => ui.status.textContent.includes('已保存「并发保留」'));
        assert.equal(h.byUid('A', 2).order, 42);
        assert.equal(h.byUid('A', 4).content, 'new-by-B');
        const snap = h.diskData('A').extensions.kelaode_worldbook_snapshots.at(-1);
        assert.equal(snap.states['1'].disabled, true);
        assert.equal(snap.states['2'].disabled, false);
        assert.equal(snap.states['4'].disabled, true, '外部纯新增沿用当前盘值');
        assert.equal(h.byUid('A', 1).kelaodeEntryId, 'T1', '扩展保存不改条目');
        ui.dialog.close();
    }

    // 随机组：打开后乙改 UID1 非依赖字段（comment/order）；甲只改分组设置，正常成功
    {
        const ui = await openRandom(h);
        ui.select.value = 'outfits';
        ui.select.onchange();
        ui.label.value = '保留并发修改';
        ui.label.oninput();
        h.setDiskEntry('A', 1, { comment: '甲弹窗外的新标题', content: 'alpha' });
        h.setDiskEntry('A', 2, { order: 77 });
        ui.save.click();
        await until(() => !ui.dialog.open);
        assert.equal(h.byUid('A', 1).comment, '甲弹窗外的新标题');
        assert.equal(h.byUid('A', 2).order, 77);
        assert.equal(h.byUid('A', 1).kelaodeEntryId, 'T1');
        assert.equal(h.byUid('A', 2).kelaodeEntryId, 'T2');
    }

    // 配套正则：打开后乙改条目并并发新增另一条规则，甲编辑规则一仍成功
    {
        const ui = await openRegexEdit(h);
        const form = ui.dialog.querySelector('form');
        const textInputs = form.querySelectorAll('input').filter(input => input.type !== 'checkbox');
        textInputs[0].value = '规则一·并发后保存';
        h.setDiskEntry('A', 2, { content: 'outside-during-modal' });
        const data = h.diskData('A');
        data.extensions[h.modules.core.BUNDLE_KEY].regexes.push({
            ...ruleOne({ id: 'r2', scriptName: '乙新增规则', trimStrings: [], substituteRegex: 0, runOnEdit: true, minDepth: null, maxDepth: null }),
        });
        h.setBook('A', data);
        form.querySelector('button[type="submit"]').click();
        await ui.opening;
        assert.equal(ui.dialog.open, false);
        assert.equal(h.byUid('A', 2).content, 'outside-during-modal');
        const bundle = h.modules.core.readBundle(h.diskData('A'));
        assert.deepEqual(bundle.map(rule => rule.scriptName), ['规则一·并发后保存', '乙新增规则']);
    }
});

test('反例：快照目标被同 UID、同名、同旧散列的无标条目替换 → 整体拒绝、零写、选择与缓存保留', async () => {
    const h = await baseHarness();
    const data = h.diskData('A');
    delete data.entries['1'].kelaodeEntryId;
    delete data.entries['2'].kelaodeEntryId;
    data.entries['2'].comment = '稳定名称';
    data.entries['2'].key = ['k'];
    data.entries['2'].keysecondary = [];
    data.entries['2'].content = '旧正文';
    h.setBook('A', data);
    await h.loadNow('A');
    const ui = await openSnapshot(h);
    ui.name.value = '不应保存';
    const boxes = ui.list.querySelectorAll('input[type="checkbox"]');
    boxes[0].checked = false;
    boxes[0].onchange();
    const cacheBefore = h.cache.get('A');
    const postsBefore = h.posts.length;
    const oldFingerprint = h.modules.chat.entryFingerprint(h.byUid('A', 2));
    // 同名/关键词不变，旧快照散列也不变；只有旧散列没覆盖的正文换了，且无可靠标记。
    h.setDiskEntry('A', 2, { content: '被替换的正文' });
    assert.equal(h.modules.chat.entryFingerprint(h.byUid('A', 2)), oldFingerprint);
    ui.save.click();
    await until(() => ui.status.textContent.includes('删除、替换或重复'));
    assert.equal(h.posts.length, postsBefore);
    assert.equal(ui.dialog.open, true);
    assert.equal(ui.name.value, '不应保存');
    assert.equal(ui.list.querySelector('input[type="checkbox"]').checked, false, '控件选择保留');
    assert.deepEqual(h.cache.get('A'), cacheBefore, '拒写不覆盖宿主缓存');
    assert.equal(h.byUid('A', 2).content, '被替换的正文');
    ui.dialog.close();
});

test('反例：快照的分组模式只核所选成员，未选成员可保留外改；所选成员被换则整体拒绝', async () => {
    const h = await baseHarness();
    const data = h.diskData('A');
    delete data.entries['1'].kelaodeEntryId;
    delete data.entries['2'].kelaodeEntryId;
    data.entries['2'].comment = '稳定名称2';
    data.entries['2'].key = ['k2'];
    data.entries['2'].keysecondary = [];
    data.entries['2'].content = '旧正文2';
    h.setBook('A', data);
    await h.loadNow('A');
    const ui = await openSnapshot(h);
    ui.name.value = '只管第一条';
    const groupMode = ui.dialog.querySelector('[data-group]');
    groupMode.checked = true;
    groupMode.onchange();
    // 开启分组模式后每行有两个 checkbox：启用 + 纳入；只纳入 UID1。
    const rows = ui.list.querySelectorAll('input[type="checkbox"]');
    assert.equal(rows.length, 4);
    const includeFirst = rows[1];
    includeFirst.checked = true;
    includeFirst.onchange();
    h.setDiskEntry('A', 2, { content: '未选中的外部正文变化' });
    ui.save.click();
    await until(() => ui.status.textContent.includes('已保存「只管第一条」'));
    const saved = h.diskData('A').extensions.kelaode_worldbook_snapshots.at(-1);
    assert.equal(saved.kind, 'group');
    assert.deepEqual(Object.keys(saved.states), ['1']);
    assert.equal(h.byUid('A', 2).content, '未选中的外部正文变化');
    ui.dialog.close();

    // 重新打开，纳入 UID2 后乙替换 UID2：应整次拒绝
    const ui2 = await openSnapshot(h);
    ui2.name.value = '含第二条';
    const gm2 = ui2.dialog.querySelector('[data-group]');
    gm2.checked = true;
    gm2.onchange();
    const boxes2 = ui2.list.querySelectorAll('input[type="checkbox"]');
    const includeSecond = boxes2[3];
    // 当前条目按 order 排序：UID1 第一行、UID2 第二行；第二行启用(2),纳入(3)
    includeSecond.checked = true;
    includeSecond.onchange();
    const before = h.posts.length;
    h.setDiskEntry('A', 2, { content: '所选对象被替换' });
    ui2.save.click();
    await until(() => ui2.status.textContent.includes('删除、替换或重复'));
    assert.equal(h.posts.length, before);
    assert.equal(ui2.dialog.open, true);
    assert.equal(ui2.name.value, '含第二条');
    ui2.dialog.close();
});

test('反例：快照打开后可靠同标条目的依赖字段变化、聊天切换、整书同名换代都拒绝且保留弹窗选择', async () => {
    const h = await baseHarness();
    let ui = await openSnapshot(h);
    ui.name.value = '同标但依赖变了';
    h.setDiskEntry('A', 2, { comment: 'beta-renamed' });
    let before = h.posts.length;
    ui.save.click();
    await until(() => ui.status.textContent.includes('依赖的状态已变化'));
    assert.equal(h.posts.length, before);
    assert.equal(ui.dialog.open, true);
    ui.dialog.close();

    // 恢复盘面后测聊天切换
    h.setDiskEntry('A', 2, { comment: 'beta' });
    ui = await openSnapshot(h);
    ui.name.value = '切聊天不应保存';
    const metadataBefore = h.context.chatMetadata;
    h.context.chatId = 'chat-2';
    h.context.chatMetadata = {};
    before = h.posts.length;
    ui.save.click();
    await until(() => /变化|切换/.test(ui.status.textContent));
    assert.equal(h.posts.length, before);
    assert.equal(ui.dialog.open, true);
    assert.equal(ui.name.value, '切聊天不应保存');
    assert.equal(h.context.chatMetadata !== metadataBefore, true);
    assert.deepEqual(h.context.chatMetadata, {});
    ui.dialog.close();

    // 切回原聊天，测整书同名覆盖换代
    h.context.chatId = 'chat-1';
    h.context.chatMetadata = metadataBefore;
    ui = await openSnapshot(h);
    ui.name.value = '换代不应保存';
    h.Actions.reviveBook('A', { bump: true });
    before = h.posts.length;
    ui.save.click();
    await until(() => /变化|重新打开/.test(ui.status.textContent));
    assert.equal(h.posts.length, before);
    assert.equal(ui.dialog.open, true);
    assert.equal(ui.name.value, '换代不应保存');
    ui.dialog.close();
});

test('快照应用到聊天另核当前聊天与弹窗实例；聊天切换后不得把旧分组写进新聊天', async () => {
    const h = await baseHarness();
    const rows = h.diskEntries('A');
    const fp = h.modules.chat.entryFingerprint(rows[0]);
    const data = h.diskData('A');
    data.extensions.kelaode_worldbook_snapshots = [{
        id: 'g1', name: '旧分组', kind: 'group', states: { '1': { fingerprint: fp, disabled: true } },
    }];
    h.setBook('A', data);
    await h.loadNow('A');
    await h.snapshots.openWorldbookSnapshots('A', { requireCurrentBook: true });
    const dialog = h.document.querySelector('.wb-snapshot-dialog[open]');
    const metadataBefore = h.context.chatMetadata;
    h.context.chatId = 'chat-2';
    h.context.chatMetadata = {};
    const button = dialog.querySelector('[data-snapshots]').children.find(el => el.dataset.snapshotId === 'g1');
    button.onclick();
    assert.match(dialog.querySelector('[data-status]').textContent, /变化|切换/);
    assert.deepEqual(h.context.chatMetadata, {}, '新聊天的元数据不得被旧分组写入');
    assert.equal(metadataBefore.kelaode_worldbook_controls, undefined);
    dialog.close();
});

test('随机组反例：移出成员/待选成员被换、组设置被他页改动、可靠同标依赖字段变化，都整次拒绝且保留选择', async () => {
    const h = await baseHarness({ withGroup: true });
    // 把候选条目 3、4 加上（无组、无高级触发）
    h.setDiskEntry('A', 3, { uid: 3, content: 'candidate-3', comment: 'candidate-3', key: [], constant: false, disable: false, order: 3, position: 1 });
    h.setDiskEntry('A', 4, { uid: 4, content: 'candidate-4', comment: 'candidate-4', key: [], constant: false, disable: false, order: 4, position: 1 });
    await h.loadNow('A');

    // 1) 移出成员被替换（无标整条变化）
    let ui = await openRandom(h);
    ui.select.value = 'outfits';
    ui.select.onchange();
    const boxes = ui.list.querySelectorAll('input[type="checkbox"]');
    boxes[1].checked = false; // 移出 UID2
    boxes[1].onchange();
    ui.label.value = '移出成员';
    ui.label.oninput();
    // 去掉 UID2 的标记，模拟被无标新对象替换
    const data = h.diskData('A');
    delete data.entries['2'].kelaodeEntryId;
    h.setBook('A', data);
    const before = h.posts.length;
    h.setDiskEntry('A', 2, { content: 'replacement-of-removed' });
    ui.save.click();
    await until(() => ui.status.textContent.includes('候选条目已变化'));
    assert.equal(h.posts.length, before);
    assert.equal(ui.dialog.open, true);
    assert.equal(boxes[1].checked, false, '移出选择保留');
    assert.equal(ui.label.value, '移出成员');
    ui.dialog.close();

    // 恢复 UID2 带标，重载
    const restored = h.diskData('A');
    restored.entries['2'] = entry(2, 'beta', { kelaodeEntryId: 'T2', constant: true, group: 'outfits', groupWeight: 100, order: 2 });
    h.setBook('A', restored);
    await h.loadNow('A');

    // 2) 组设置被他页改动（count）
    ui = await openRandom(h);
    ui.select.value = 'outfits';
    ui.select.onchange();
    ui.label.value = '甲想改标签';
    ui.label.oninput();
    const changed = h.diskData('A');
    changed.extensions.kelaode_worldbook_draw_counts = { outfits: 2 };
    h.setBook('A', changed);
    const beforeSettings = h.posts.length;
    ui.save.click();
    await until(() => ui.status.textContent.includes('包含组已变化'));
    assert.equal(h.posts.length, beforeSettings);
    assert.equal(ui.dialog.open, true);
    assert.equal(ui.label.value, '甲想改标签');
    ui.dialog.close();

    // 3) 可靠同标条目的依赖字段被他页改（groupWeight）
    const clean = h.diskData('A');
    delete clean.extensions.kelaode_worldbook_draw_counts;
    h.setBook('A', clean);
    await h.loadNow('A');
    ui = await openRandom(h);
    ui.select.value = 'outfits';
    ui.select.onchange();
    const list = ui.list.querySelectorAll('input[type="checkbox"]');
    list[2].checked = true; // 加入 UID3（无标，打开时整条一致）
    list[2].onchange();
    ui.label.value = '加入第三条';
    ui.label.oninput();
    // UID1 有可靠标记，只改它不参与覆盖判定的字段可以；这里改依赖字段 constant -> 应拒绝
    h.setDiskEntry('A', 1, { groupWeight: 300 });
    const beforeDependency = h.posts.length;
    ui.save.click();
    await until(() => ui.status.textContent.includes('候选条目已变化'));
    assert.equal(h.posts.length, beforeDependency);
    assert.equal(ui.dialog.open, true);
    assert.equal(list[2].checked, true, '待选新增成员的选择保留');
    assert.equal(ui.label.value, '加入第三条');
    ui.dialog.close();
});

test('随机组补标边界：只有实际改动的兼容成员同笔补标，仅改组设置不标条目；无标外改仍拒写', async () => {
    const h = createRealHarness();
    await h.ready;
    // 1/2/3/4 都无标；1/2 原成员
    const rows = [
        entry(1, 'a', { group: 'g', constant: true, groupWeight: 100, order: 1 }),
        entry(2, 'b', { group: 'g', constant: true, groupWeight: 100, order: 2 }),
        entry(3, 'c', { order: 3 }),
        entry(4, 'd', { order: 4 }),
    ];
    h.seed('A', rows, { extensions: { other: 9 } });
    await h.loadNow('A');
    // 仅改设置：不改成员、不改条目字段
    let ui = await openRandom(h);
    ui.select.value = 'g';
    ui.select.onchange();
    ui.label.value = '只改设置';
    ui.label.oninput();
    ui.save.click();
    await until(() => !ui.dialog.open);
    assert.ok(h.diskEntries('A').every(item => item.kelaodeEntryId === undefined), '仅改扩展设置不补标');
    assert.equal(h.diskData('A').extensions.kelaode_worldbook_random_options.g.label, '只改设置');

    // 改成员：移出 2、加入 3；只给真正变动的 2（移出）、3（加入）补标
    ui = await openRandom(h);
    ui.select.value = 'g';
    ui.select.onchange();
    const boxes = ui.list.querySelectorAll('input[type="checkbox"]');
    boxes[1].checked = false;
    boxes[1].onchange();
    boxes[2].checked = true;
    boxes[2].onchange();
    ui.save.click();
    await until(() => !ui.dialog.open);
    const stored = h.diskData('A');
    assert.equal(typeof stored.entries['2'].kelaodeEntryId, 'string');
    assert.equal(typeof stored.entries['3'].kelaodeEntryId, 'string');
    assert.equal(stored.entries['1'].kelaodeEntryId, undefined, '保留成员未改字段，不补标');
    assert.equal(stored.entries['4'].kelaodeEntryId, undefined, '未选成员不补标');
    assert.equal(new Set(Object.values(stored.entries).map(e => e.kelaodeEntryId).filter(Boolean)).size, 2);
    assert.equal(stored.entries['2'].group, '');
    assert.equal(stored.entries['2'].disable, true);
    assert.equal(stored.entries['3'].group, 'g');
});

test('随机组反例：待选新成员保持同 UID 且仍符合入组资格，被无标新对象替换时整次拒绝', async () => {
    const h = createRealHarness();
    await h.ready;
    h.seed('A', [
        entry(1, 'member-1', { group: 'g', constant: true, groupWeight: 100, order: 1 }),
        entry(2, 'member-2', { group: 'g', constant: true, groupWeight: 100, order: 2 }),
        entry(3, 'candidate-old', { order: 3 }),
    ], { extensions: { other: 5 } });
    await h.loadNow('A');
    const ui = await openRandom(h);
    ui.select.value = 'g';
    ui.select.onchange();
    const boxes = ui.list.querySelectorAll('input[type="checkbox"]');
    boxes[2].checked = true;
    boxes[2].onchange();
    ui.label.value = '选择第三条';
    ui.label.oninput();
    // 同 UID、仍无组、仍无高级触发限制，但已经是另一个无标对象。
    h.setDiskEntry('A', 3, { content: 'candidate-swapped', comment: 'candidate-swapped' });
    const before = h.posts.length;
    const cacheBefore = h.cache.get('A');
    ui.save.click();
    await until(() => ui.status.textContent.includes('候选条目已变化'));
    assert.equal(h.posts.length, before, '整次拒绝，零 edit');
    assert.equal(ui.dialog.open, true);
    assert.equal(boxes[2].checked, true, '待选选择保留');
    assert.equal(ui.label.value, '选择第三条');
    assert.deepEqual(h.cache.get('A'), cacheBefore, '拒写不覆盖宿主缓存');
    assert.equal(h.byUid('A', 3).group, undefined);
    assert.equal(h.byUid('A', 3).kelaodeEntryId, undefined);
    assert.equal(h.byUid('A', 3).content, 'candidate-swapped');
    ui.dialog.close();
});

test('正则反例：打开后规则内容被换、相邻规则变化、整书换代都拒绝；不误写其他规则', async () => {
    const h = await baseHarness({ withRegex: true });
    // 给规则一增加一个相邻的规则零；排序唯一确定
    const data = h.diskData('A');
    const r0 = { ...ruleOne({ id: 'r0', scriptName: '规则零' }), trimStrings: [], substituteRegex: 0, runOnEdit: true, minDepth: null, maxDepth: null };
    data.extensions[h.modules.core.BUNDLE_KEY].regexes = [r0, ...data.extensions[h.modules.core.BUNDLE_KEY].regexes];
    h.setBook('A', data);
    await h.loadNow('A');

    // 1) 现有规则被外页改了内容
    let ui = await openRegexEdit(h, 'r1');
    let form = ui.dialog.querySelector('form');
    let inputs = form.querySelectorAll('input').filter(input => input.type !== 'checkbox');
    inputs[0].value = '甲修改';
    const changed = h.diskData('A');
    changed.extensions[h.modules.core.BUNDLE_KEY].regexes.find(rule => rule.id === 'r1').replaceString = '外页改过';
    h.setBook('A', changed);
    let before = h.posts.length;
    form.querySelector('button[type="submit"]').click();
    await until(() => h.errors.some(message => message.includes('已在别处被修改或删除')));
    assert.equal(h.posts.length, before);
    assert.equal(ui.dialog.open, true, '失败保留编辑弹窗');
    assert.equal(inputs[0].value, '甲修改');
    assert.equal(h.modules.core.readBundle(h.diskData('A')).find(rule => rule.id === 'r1').replaceString, '外页改过');
    ui.dialog.close();

    // 2) 相邻位置变化：打开管理器，点 r1 的 ↑ 前把 r2 插到 r0 和 r1 之间
    const managerOpening = h.regex.openManager('A');
    await managerOpening;
    const manager = h.document.querySelector('.wbr-dialog[open]');
    assert.ok(manager);
    // 找到包含 r1 的行（规则顺序 r0,r1），第二行的按钮：编辑、↑、移除
    const rows = manager.querySelectorAll('.wbr-rule');
    assert.equal(rows.length, 2);
    const upButton = rows[1].querySelectorAll('button')[1];
    const beforeAdjacent = h.diskData('A');
    const extra = { ...ruleOne({ id: 'r2', scriptName: '插入规则' }), trimStrings: [], substituteRegex: 0, runOnEdit: true, minDepth: null, maxDepth: null };
    beforeAdjacent.extensions[h.modules.core.BUNDLE_KEY].regexes.splice(1, 0, extra);
    h.setBook('A', beforeAdjacent);
    before = h.posts.length;
    upButton.click();
    await until(() => h.errors.some(message => message.includes('相邻正则已变化')));
    assert.equal(h.posts.length, before);
    assert.deepEqual(h.modules.core.readBundle(h.diskData('A')).map(rule => rule.id), ['r0', 'r2', 'r1']);
    manager.close();

    // 3) 整书换代：新打开编辑弹窗后同名覆盖换代，保存拒绝
    await h.loadNow('A');
    ui = await openRegexEdit(h, 'r1');
    form = ui.dialog.querySelector('form');
    inputs = form.querySelectorAll('input').filter(input => input.type !== 'checkbox');
    inputs[0].value = '换代不应写入';
    h.Actions.reviveBook('A', { bump: true });
    before = h.posts.length;
    form.querySelector('button[type="submit"]').click();
    await until(() => h.errors.some(message => /变化|重新打开|替换/.test(message)));
    assert.equal(h.posts.length, before);
    assert.equal(ui.dialog.open, true);
    ui.dialog.close();
});
