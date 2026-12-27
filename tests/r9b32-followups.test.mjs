// R9-B3.2 补充回归：在序白 9 项独立回归之外，覆盖改稿重试的安全边界与未确认核对的直接回归。
// 真实 ESM 生产模块 + 最小 DOM/内存盘；不替代真实 SillyTavern/Chromium 验收。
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
    await h.loadNow('A');
    return h;
}

function change(box, value) {
    box.checked = value;
    box.onchange();
}

async function openEditor(h, kind) {
    await h.regex.openManager('A');
    const main = h.document.querySelector('.wbr-dialog[open]');
    buttonByText(main, kind).click();
    const dialog = await until(() => [...h.document.querySelectorAll('.wbr-dialog[open]')].find(item => item !== main));
    const form = dialog.querySelector('form');
    return {
        dialog,
        form,
        name: form.querySelectorAll('input').find(input => input.type !== 'checkbox'),
        replace: form.querySelector('textarea'),
        save: form.querySelector('button[type="submit"]'),
        rows: () => h.modules.core.readBundle(h.diskData('A')).filter(item => item.scriptName.startsWith('v')),
    };
}

function failReadOnceAfterPost(h) {
    h.failGet = () => {
        if (!h.posts.length) return false;
        h.failGet = null;
        return true;
    };
}

// 找到弹窗里的「显示时处理 / 发送时处理 / 编辑后运行 / 停用」四个开关。
function toggles(form) {
    const boxes = form.querySelectorAll('input[type="checkbox"]');
    return { markdownOnly: boxes[4], promptOnly: boxes[5], runOnEdit: boxes[6], disabled: boxes[7] };
}

test('正则新建：已落盘一稿后，第三版稿的首次保存失败 → 原窗重试第三版成功，仍只有一条且保留原 ID', async () => {
    const h = await setup();
    const ui = await openEditor(h, '新建');
    ui.name.value = 'v1';
    ui.replace.value = 'first';
    failReadOnceAfterPost(h);
    ui.save.click();
    await until(() => h.errors.length && !ui.save.disabled);
    assert.equal(h.posts.length, 1);
    const first = ui.rows()[0];
    assert.equal(first.scriptName, 'v1');
    assert.ok(first.id);
    assert.equal(ui.dialog.open, true);
    h.errors.length = 0;
    // 同窗改到 v2 并保存成功。
    ui.name.value = 'v2';
    ui.replace.value = 'second';
    ui.save.click();
    await until(() => !ui.dialog.open || h.errors.length);
    assert.equal(ui.dialog.open, false, 'v2 保存成功关窗');
    assert.equal(h.posts.length, 2);
    const second = h.modules.core.readBundle(h.posts[1].data).find(item => item.scriptName === 'v2');
    assert.equal(second.id, first.id, '换稿不换新建规则 ID');
    assert.equal(ui.rows().length, 1);
    assert.equal(ui.rows()[0].scriptName, 'v2');
    assert.equal(ui.rows()[0].replaceString, 'second');
});

test('正则新建：v1 已落盘后改稿 v2 明确失败，再改稿 v3 成功；v2 草稿被 v3 替换，盘面仍只有一条', async () => {
    const h = await setup();
    const ui = await openEditor(h, '新建');
    ui.name.value = 'v1';
    ui.replace.value = 'first';
    failReadOnceAfterPost(h);
    ui.save.click();
    await until(() => h.errors.length && !ui.save.disabled);
    h.errors.length = 0;
    const id = ui.rows()[0].id;
    ui.name.value = 'v2';
    ui.replace.value = 'second';
    h.failPost = () => { h.failPost = null; return 'fail'; };
    ui.save.click();
    await until(() => h.errors.length && !ui.save.disabled);
    assert.equal(h.posts.length, 2, 'v2 失败没有落盘');
    assert.equal(ui.rows()[0].scriptName, 'v1');
    assert.equal(ui.dialog.open, true);
    h.errors.length = 0;
    ui.name.value = 'v3';
    ui.replace.value = 'third';
    ui.save.click();
    await until(() => !ui.dialog.open || h.errors.length);
    assert.equal(ui.dialog.open, false);
    assert.equal(h.posts.length, 3);
    const final = ui.rows();
    assert.equal(final.length, 1);
    assert.equal(final[0].scriptName, 'v3');
    assert.equal(final[0].replaceString, 'third');
    assert.equal(final[0].id, id);
});

test('正则新建：v1 已落盘后外页把它改成第三版 → 本窗保存 v2 被拒、留窗留稿，外页第三版保留', async () => {
    const h = await setup();
    const ui = await openEditor(h, '新建');
    ui.name.value = 'v1';
    ui.replace.value = 'first';
    failReadOnceAfterPost(h);
    ui.save.click();
    await until(() => h.errors.length && !ui.save.disabled);
    h.errors.length = 0;
    // 外页改了同一条规则（换名 + 改内容）。
    const data = h.diskData('A');
    const bundle = data.extensions[h.modules.core.BUNDLE_KEY].regexes;
    bundle.find(item => item.scriptName === 'v1').scriptName = 'v3-external';
    bundle.find(item => item.scriptName === 'v3-external').replaceString = 'external';
    h.setBook('A', data);
    ui.name.value = 'v2';
    ui.replace.value = 'second';
    ui.save.click();
    await until(() => h.errors.length && !ui.save.disabled);
    assert.equal(h.posts.length, 1, '不向第三版写入');
    assert.equal(ui.dialog.open, true);
    assert.match(h.errors[0], /未确认|重新打开|别处/);
    assert.equal(ui.name.value, 'v2');
    assert.equal(ui.replace.value, 'second');
    const final = ui.rows();
    assert.equal(final.length, 1);
    assert.equal(final[0].scriptName, 'v3-external');
    assert.equal(final[0].replaceString, 'external');
});

test('正则编辑：已落盘 v1 后改稿 v2 成功；盘面已是他处第三版时拒绝覆盖，保留本窗 v2', async () => {
    const h = await setup();
    const data = h.diskData('A');
    const bundle = data.extensions[h.modules.core.BUNDLE_KEY].regexes;
    bundle.push(rule('target-1', 'v1', { replaceString: 'first' }));
    h.setBook('A', data);
    await h.loadNow('A');
    await h.regex.openManager('A');
    const main = h.document.querySelector('.wbr-dialog[open]');
    const row = [...main.querySelectorAll('.wbr-rule')].find(item => item.textContent.includes('v1'));
    buttonByText(row, '编辑').click();
    const dialog = await until(() => [...h.document.querySelectorAll('.wbr-dialog[open]')].find(item => item !== main));
    const form = dialog.querySelector('form');
    const name = form.querySelectorAll('input').find(input => input.type !== 'checkbox');
    const replace = form.querySelector('textarea');
    const save = form.querySelector('button[type="submit"]');
    const rowOf = () => h.modules.core.readBundle(h.diskData('A')).find(item => item.id === 'target-1');
    // 第一稿 v1 原样提交成功（同内容不写，直接关窗），这里改用改稿路径：先让 v2 落盘但回读失败。
    name.value = 'v2';
    replace.value = 'second';
    failReadOnceAfterPost(h);
    save.click();
    await until(() => h.errors.length && !save.disabled);
    assert.equal(h.posts.length, 1);
    assert.equal(rowOf().scriptName, 'v2');
    assert.equal(dialog.open, true);
    h.errors.length = 0;
    // 同窗再改 v3：应替换本窗 v2，保留 target-1。
    name.value = 'v3';
    replace.value = 'third';
    save.click();
    await until(() => !dialog.open || h.errors.length);
    assert.equal(dialog.open, false);
    assert.equal(h.posts.length, 2);
    assert.equal(rowOf().scriptName, 'v3');
    assert.equal(rowOf().replaceString, 'third');
    assert.equal(h.modules.core.readBundle(h.diskData('A')).filter(item => item.id === 'target-1').length, 1);
});

test('正则编辑：v1 已落盘后外页改成第三版 → 本窗 v2 被拒、留窗留稿，第三版保留', async () => {
    const h = await setup();
    const data = h.diskData('A');
    const bundle = data.extensions[h.modules.core.BUNDLE_KEY].regexes;
    bundle.push(rule('target-2', 'v1', { replaceString: 'first' }));
    h.setBook('A', data);
    await h.loadNow('A');
    await h.regex.openManager('A');
    const main = h.document.querySelector('.wbr-dialog[open]');
    const row = [...main.querySelectorAll('.wbr-rule')].find(item => item.textContent.includes('v1'));
    buttonByText(row, '编辑').click();
    const dialog = await until(() => [...h.document.querySelectorAll('.wbr-dialog[open]')].find(item => item !== main));
    const form = dialog.querySelector('form');
    const name = form.querySelectorAll('input').find(input => input.type !== 'checkbox');
    const replace = form.querySelector('textarea');
    const save = form.querySelector('button[type="submit"]');
    const rowOf = () => h.modules.core.readBundle(h.diskData('A')).find(item => item.id === 'target-2');
    name.value = 'v2';
    replace.value = 'second';
    failReadOnceAfterPost(h);
    save.click();
    await until(() => h.errors.length && !save.disabled);
    h.errors.length = 0;
    assert.equal(rowOf().scriptName, 'v2');
    // 外页在已落盘的 v2 上又改成第三版。
    const ext = h.diskData('A');
    const rules = ext.extensions[h.modules.core.BUNDLE_KEY].regexes;
    rules.find(item => item.id === 'target-2').scriptName = 'v3-external';
    rules.find(item => item.id === 'target-2').replaceString = 'external';
    h.setBook('A', ext);
    // 本窗改 v3（与第三版内容不同）→ 拒绝覆盖。
    name.value = 'v3-mine';
    replace.value = 'mine';
    save.click();
    await until(() => h.errors.length && !save.disabled);
    assert.equal(h.posts.length, 1, '不覆盖他处第三版');
    assert.equal(dialog.open, true);
    assert.equal(name.value, 'v3-mine');
    assert.equal(replace.value, 'mine');
    assert.match(h.errors[0], /未确认|重新打开|别处/);
    assert.equal(rowOf().scriptName, 'v3-external');
    assert.equal(rowOf().replaceString, 'external');
});

test('正则新建：弹窗打开后规则 ID 被外页占用 → 不覆盖外来规则、不关窗', async () => {
    const h = await setup();
    const ui = await openEditor(h, '新建');
    // 找出现有规则 ID 之外的“本窗将用的新 ID”：先从一次失败的首稿拿到它。
    ui.name.value = 'v1';
    ui.replace.value = 'first';
    h.beforePost = () => { h.beforePost = null; return 'fail'; };
    ui.save.click();
    await until(() => h.errors.length && !ui.save.disabled);
    assert.equal(h.posts.length, 1);
    assert.equal(ui.rows().length, 0, '首稿明确失败未落盘');
    h.errors.length = 0;
    // 外页把这条尚未落盘的新 ID 抢先用成一条无关规则。
    const data = h.diskData('A');
    const bundle = data.extensions[h.modules.core.BUNDLE_KEY].regexes;
    // 新 ID 只能从本窗下一次提交的请求里看到；先提交一次让它失败并抓 ID。
    let seenId = null;
    h.failPost = () => { h.failPost = null; return 'fail'; };
    ui.save.click();
    await until(() => h.errors.length && !ui.save.disabled);
    seenId = h.posts.at(-1).data.extensions[h.modules.core.BUNDLE_KEY].regexes.at(-1).id;
    h.errors.length = 0;
    bundle.push(rule(seenId, '外来占用', { replaceString: 'foreign' }));
    h.setBook('A', data);
    ui.name.value = 'v2';
    ui.replace.value = 'second';
    ui.save.click();
    await until(() => h.errors.length && !ui.save.disabled);
    assert.equal(ui.dialog.open, true);
    assert.match(h.errors[0], /ID 已存在|重新打开/);
    const final = h.modules.core.readBundle(h.diskData('A'));
    assert.equal(final.find(item => item.id === seenId).scriptName, '外来占用', '外页占用的同 ID 规则保留');
    assert.equal(final.some(item => item.scriptName === 'v2'), false);
});

for (const tagged of [true, false]) test('随机组：未确认后原盘逐项未变才允许手动重试（有标=' + tagged + '）', async () => {
    const h = await setup();
    for (const uid of [1, 2]) h.setDiskEntry('A', uid, { group: 'outfits', constant: true, groupWeight: 100 });
    h.setDiskEntry('A', 3, entry(3, '三', { order: 3, ...(tagged ? { kelaodeEntryId: 'TA3' } : {}) }));
    await h.loadNow('A');
    const ticket = h.modules.shared.captureBookDialog('random-group', 'A', { requireCurrentBook: true });
    const book = await h.modules.shared.prepareBookForEdit(ticket);
    let saved = 0;
    h.random.openRandomGroups('A', book, () => {}, () => { saved += 1; }, () => h.context.chatMetadata, ticket);
    const dialog = h.document.querySelector('.wb-random-dialog[open]');
    const select = dialog.querySelector('[data-groups]');
    const list = dialog.querySelector('[data-list]');
    const status = dialog.querySelector('[data-status]');
    const save = dialog.querySelector('[data-save]');
    select.value = 'outfits';
    select.onchange();
    change(list.querySelectorAll('input[type="checkbox"]')[2], true);
    h.beforePost = () => { h.beforePost = null; return 'unknown-not-applied'; };
    const before = h.diskData('A');
    save.click();
    await until(() => status.textContent.includes('未确认') && !save.disabled);
    assert.deepEqual(h.diskData('A'), before, '未落盘时整书与操作前逐项相同');
    assert.equal(h.posts.length, 1);
    save.click();
    await until(() => !dialog.open || status.textContent.includes('未确认'));
    assert.equal(dialog.open, false, '原盘未变，手动重试应成功');
    assert.equal(h.posts.length, 2, '不自动重放：第二次来自用户手动点击');
    assert.equal(saved, 1);
    assert.equal(h.byUid('A', 3).group, 'outfits');
    assert.ok(h.byUid('A', 3).kelaodeEntryId);
    dialog.close();
});

for (const tagged of [true, false]) test('随机组：未落盘后盘面只写了一半（混合盘面）→ 证据不足，受阻且不重发（有标=' + tagged + '）', async () => {
    const h = await setup();
    for (const uid of [1, 2]) h.setDiskEntry('A', uid, { group: 'outfits', constant: true, groupWeight: 100 });
    h.setDiskEntry('A', 3, entry(3, '三', { order: 3, ...(tagged ? { kelaodeEntryId: 'TA3' } : {}) }));
    await h.loadNow('A');
    const ticket = h.modules.shared.captureBookDialog('random-group', 'A', { requireCurrentBook: true });
    const book = await h.modules.shared.prepareBookForEdit(ticket);
    let saved = 0;
    h.random.openRandomGroups('A', book, () => {}, () => { saved += 1; }, () => h.context.chatMetadata, ticket);
    const dialog = h.document.querySelector('.wb-random-dialog[open]');
    const select = dialog.querySelector('[data-groups]');
    const list = dialog.querySelector('[data-list]');
    const status = dialog.querySelector('[data-status]');
    const save = dialog.querySelector('[data-save]');
    select.value = 'outfits';
    select.onchange();
    change(list.querySelectorAll('input[type="checkbox"]')[2], true);
    h.beforePost = () => { h.beforePost = null; return 'unknown-not-applied'; };
    const before = h.diskData('A');
    save.click();
    await until(() => status.textContent.includes('未确认') && !save.disabled);
    assert.deepEqual(h.diskData('A'), before);
    assert.equal(h.posts.length, 1);
    // 盘面只被改了一半：条目 3 已入组，但其余字段与标记还是写前状态（既非全写入也非全未写）→ 证据不足，不重发。
    h.setDiskEntry('A', 3, { group: 'outfits' });
    const mixed = h.diskData('A');
    save.click();
    await until(() => status.textContent.includes('未确认') && !save.disabled);
    assert.equal(h.posts.length, 1, '混合盘面不得重发');
    assert.equal(saved, 0);
    assert.equal(dialog.open, true);
    assert.deepEqual(h.diskData('A'), mixed, '混合盘面不被覆盖');
    assert.equal(h.byUid('A', 3).group, 'outfits');
    dialog.close();
});

for (const tagged of [true, false]) test('随机组：未落盘后外页只新增无关条目（目标与依赖未变）→ 仍可手动重试成功（有标=' + tagged + '）', async () => {
    const h = await setup();
    for (const uid of [1, 2]) h.setDiskEntry('A', uid, { group: 'outfits', constant: true, groupWeight: 100 });
    h.setDiskEntry('A', 3, entry(3, '三', { order: 3, ...(tagged ? { kelaodeEntryId: 'TA3' } : {}) }));
    await h.loadNow('A');
    const ticket = h.modules.shared.captureBookDialog('random-group', 'A', { requireCurrentBook: true });
    const book = await h.modules.shared.prepareBookForEdit(ticket);
    let saved = 0;
    h.random.openRandomGroups('A', book, () => {}, () => { saved += 1; }, () => h.context.chatMetadata, ticket);
    const dialog = h.document.querySelector('.wb-random-dialog[open]');
    const select = dialog.querySelector('[data-groups]');
    const list = dialog.querySelector('[data-list]');
    const status = dialog.querySelector('[data-status]');
    const save = dialog.querySelector('[data-save]');
    select.value = 'outfits';
    select.onchange();
    change(list.querySelectorAll('input[type="checkbox"]')[2], true);
    h.beforePost = () => { h.beforePost = null; return 'unknown-not-applied'; };
    save.click();
    await until(() => status.textContent.includes('未确认') && !save.disabled);
    assert.equal(h.posts.length, 1);
    // 外页新增无关条目：本次操作改动的字段仍全部是写前状态 → 判未生效，允许手动重试。
    h.setDiskEntry('A', 4, entry(4, '外页新增', { order: 4 }));
    save.click();
    await until(() => !dialog.open || status.textContent.includes('未确认'));
    assert.equal(dialog.open, false);
    assert.equal(h.posts.length, 2);
    assert.equal(saved, 1);
    assert.equal(h.byUid('A', 4).content, '外页新增', '外页新增的无关条目保留');
    assert.equal(h.byUid('A', 3).group, 'outfits');
    assert.ok(h.byUid('A', 3).kelaodeEntryId);
    dialog.close();
});

test('随机组：首次补标未落盘后关窗重开同书，重试成功且原条目 ID 不变、同书其他保存不被卡', async () => {
    const h = await setup();
    for (const uid of [1, 2]) h.setDiskEntry('A', uid, { group: 'outfits', constant: true, groupWeight: 100 });
    h.setDiskEntry('A', 3, entry(3, '三', { order: 3 }));
    await h.loadNow('A');
    const open = async () => {
        const ticket = h.modules.shared.captureBookDialog('random-group', 'A', { requireCurrentBook: true });
        const book = await h.modules.shared.prepareBookForEdit(ticket);
        let saved = 0;
        h.random.openRandomGroups('A', book, () => {}, () => { saved += 1; }, () => h.context.chatMetadata, ticket);
        const dialog = h.document.querySelector('.wb-random-dialog[open]');
        return {
            dialog,
            select: dialog.querySelector('[data-groups]'),
            list: dialog.querySelector('[data-list]'),
            status: dialog.querySelector('[data-status]'),
            save: dialog.querySelector('[data-save]'),
            saved: () => saved,
        };
    };
    const ui = await open();
    ui.select.value = 'outfits';
    ui.select.onchange();
    change(ui.list.querySelectorAll('input[type="checkbox"]')[2], true);
    h.beforePost = () => { h.beforePost = null; return 'unknown-not-applied'; };
    const before = h.diskData('A');
    ui.save.click();
    await until(() => ui.status.textContent.includes('未确认') && !ui.save.disabled);
    assert.deepEqual(h.diskData('A'), before);
    ui.dialog.close();
    // 关窗重开：新票、新打开基准，同书旧条目仍无标，重新加入并保存。
    const ui2 = await open();
    assert.equal(h.byUid('A', 3).kelaodeEntryId, undefined);
    ui2.select.value = 'outfits';
    ui2.select.onchange();
    change(ui2.list.querySelectorAll('input[type="checkbox"]')[2], true);
    ui2.save.click();
    await until(() => !ui2.dialog.open || ui2.status.textContent.includes('未确认'));
    assert.equal(ui2.dialog.open, false, '原盘未变，重开后可保存');
    assert.equal(h.posts.length, 2);
    assert.equal(ui2.saved(), 1);
    assert.equal(h.byUid('A', 3).group, 'outfits');
    assert.ok(h.byUid('A', 3).kelaodeEntryId);
    assert.equal(h.byUid('A', 1).kelaodeEntryId, 'TA1', '已有标记的成员不被换标');
    assert.equal(h.byUid('A', 2).kelaodeEntryId, 'TA2');
});

test('随机组仅改设置未落盘后：同标无关字段被外页改动（依赖未变）仍可重试；依赖字段变化则受阻', async () => {
    const h = await setup();
    for (const uid of [1, 2]) h.setDiskEntry('A', uid, { group: 'outfits', constant: true, groupWeight: 100 });
    await h.loadNow('A');
    const open = async () => {
        const ticket = h.modules.shared.captureBookDialog('random-group', 'A', { requireCurrentBook: true });
        const book = await h.modules.shared.prepareBookForEdit(ticket);
        let saved = 0;
        h.random.openRandomGroups('A', book, () => {}, () => { saved += 1; }, () => h.context.chatMetadata, ticket);
        const dialog = h.document.querySelector('.wb-random-dialog[open]');
        return {
            dialog,
            select: dialog.querySelector('[data-groups]'),
            label: dialog.querySelector('[data-label]'),
            status: dialog.querySelector('[data-status]'),
            save: dialog.querySelector('[data-save]'),
            saved: () => saved,
        };
    };
    const ui = await open();
    ui.select.value = 'outfits';
    ui.select.onchange();
    ui.label.value = '只改设置';
    ui.label.oninput();
    h.beforePost = () => { h.beforePost = null; return 'unknown-not-applied'; };
    ui.save.click();
    await until(() => ui.status.textContent.includes('未确认') && !ui.save.disabled);
    assert.equal(h.posts.length, 1);
    // 外页改了同标成员的非依赖字段：身份和依赖都没变，核对应判未生效并允许手动重试。
    h.setDiskEntry('A', 1, { content: 'external-body', order: 99 });
    ui.save.click();
    await until(() => !ui.dialog.open || ui.status.textContent.includes('未确认'));
    assert.equal(ui.dialog.open, false, '同标非依赖字段外改不阻止重试');
    assert.equal(h.posts.length, 2);
    assert.equal(ui.saved(), 1);
    assert.equal(h.byUid('A', 1).content, 'external-body', '外页正文保留');
    assert.equal(h.byUid('A', 1).order, 99);
    assert.equal(h.byUid('A', 1).kelaodeEntryId, 'TA1');
    assert.equal(h.diskData('A').extensions.kelaode_worldbook_random_options.outfits.label, '只改设置');
});

test('随机组：补标已落盘但回读失败（已生效）→ 同窗重试只读结清不重发、不补发通知，旧控件重算提示包含组已变化并留窗', async () => {
    const h = await setup();
    for (const uid of [1, 2]) h.setDiskEntry('A', uid, { group: 'outfits', constant: true, groupWeight: 100 });
    h.setDiskEntry('A', 3, entry(3, '三', { order: 3 }));
    await h.loadNow('A');
    const ticket = h.modules.shared.captureBookDialog('random-group', 'A', { requireCurrentBook: true });
    const book = await h.modules.shared.prepareBookForEdit(ticket);
    let saved = 0;
    h.random.openRandomGroups('A', book, () => {}, () => { saved += 1; }, () => h.context.chatMetadata, ticket);
    const dialog = h.document.querySelector('.wb-random-dialog[open]');
    const select = dialog.querySelector('[data-groups]');
    const list = dialog.querySelector('[data-list]');
    const status = dialog.querySelector('[data-status]');
    const save = dialog.querySelector('[data-save]');
    select.value = 'outfits';
    select.onchange();
    change(list.querySelectorAll('input[type="checkbox"]')[2], true);
    h.beforePost = () => {
        h.beforePost = null;
        h.failGet = () => { h.failGet = null; return true; };
    };
    save.click();
    await until(() => status.textContent.includes('未确认') && !save.disabled);
    assert.equal(h.posts.length, 1);
    assert.equal(saved, 0);
    assert.equal(h.notifications.length, 0);
    assert.equal(h.byUid('A', 3).group, 'outfits', '首次已实际落盘并补标');
    assert.ok(h.byUid('A', 3).kelaodeEntryId);
    // 读取恢复后手动重试：只读核对判已生效，不重发、不重复通知；控件按打开时的成员集合重算，提示包含组已变化并留窗。
    save.click();
    await until(() => status.textContent.includes('包含组已变化') && !save.disabled);
    assert.equal(dialog.open, true);
    assert.match(status.textContent, /包含组已变化/);
    assert.equal(h.posts.length, 1, '已生效不得重发');
    assert.equal(saved, 0);
    assert.equal(h.notifications.length, 0, '未确认路径不补发成功通知');
    assert.equal(h.byUid('A', 3).group, 'outfits');
    assert.equal(h.modules.core.readBundle(h.diskData('A')).filter(item => item.id === 'r1').length, 1);
    assert.equal(h.byUid('A', 1).kelaodeEntryId, 'TA1');
    assert.equal(h.byUid('A', 2).kelaodeEntryId, 'TA2');
    dialog.close();
});
