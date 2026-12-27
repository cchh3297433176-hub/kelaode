// R9-B3.2 独立回归。放入 tests/，使用同目录的 r9b3-real-harness.mjs。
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
function change(box, value) {
    box.checked = value;
    box.onchange();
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

for (const kind of ['编辑','新建']) for (const mode of ['same','changed','unsent']) {
    test('正则 ' + kind + ' 核对失败后重试 ' + mode, async () => {
        const h = await setup();
        await h.regex.openManager('A');
        const main = h.document.querySelector('.wbr-dialog[open]');
        buttonByText(main,kind).click();
        const dialog = await until(() => h.document.querySelectorAll('.wbr-dialog[open]').find(d => d !== main));
        const form = dialog.querySelector('form');
        const name = form.querySelectorAll('input').find(x => x.type !== 'checkbox');
        const replace = form.querySelector('textarea');
        const save = form.querySelector('button[type="submit"]');
        const rows = () => h.modules.core.readBundle(h.diskData('A')).filter(x => ['v1','v2'].includes(x.scriptName));
        name.value = 'v1';
        replace.value = 'first';
        if (mode === 'unsent') h.beforePost = () => {
            h.beforePost = null;
            return 'unknown-not-applied';
        };
        h.failGet = () => {
            if (!h.posts.length) return false;
            h.failGet = null;
            return true;
        };
        save.click();
        await until(() => h.errors.length && !save.disabled);
        assert.ok(dialog.open);
        assert.equal(h.posts.length,1);
        assert.equal(rows().length,mode === 'unsent' ? 0 : 1);
        h.errors.length = 0;
        if (mode !== 'same') {
            name.value = 'v2';
            replace.value = 'second';
        }
        save.click();
        await until(() => !dialog.open || h.errors.length);
        console.log({kind,mode,open:dialog.open,posts:h.posts.length,rules:rows().map(r => [r.scriptName,r.replaceString]),errors:h.errors});
        if (mode === 'changed' && dialog.open) {
            assert.ok(h.errors.length);
            assert.equal(name.value,'v2');
            assert.equal(replace.value,'second');
            assert.equal(rows().length,1);
            return;
        }
        assert.equal(dialog.open,false);
        assert.equal(h.posts.length,mode === 'same' ? 1 : 2);
        assert.equal(rows().length,1);
        assert.equal(rows()[0].scriptName, mode === 'same' ? 'v1' : 'v2');
        assert.equal(rows()[0].replaceString, mode === 'same' ? 'first' : 'second');
    });
}
for (const tagged of [true,false]) test('随机组未落盘后手动重试，原条目有标=' + tagged, async () => {
    const h = await setup();
    for (const uid of [1,2]) h.setDiskEntry('A',uid,{group:'outfits',constant:true,groupWeight:100});
    h.setDiskEntry('A',3,entry(3,'三',{order:3,...(tagged ? {kelaodeEntryId:'TA3'} : {})}));
    await h.loadNow('A');
    const ui = await openRandom(h);
    ui.select.value = 'outfits';
    ui.select.onchange();
    change(ui.list.querySelectorAll('input[type="checkbox"]')[2],true);
    h.beforePost = () => { h.beforePost = null; return 'unknown-not-applied'; };
    const before = h.diskData('A');
    ui.save.click();
    await until(() => ui.status.textContent.includes('未确认') && !ui.save.disabled);
    assert.deepEqual(h.diskData('A'),before);
    assert.equal(h.posts.length,1);
    ui.save.click();
    await until(() => !ui.dialog.open || !ui.save.disabled);
    console.log({tagged,posts:h.posts.length,saved:ui.saved(),status:ui.status.textContent});
    assert.equal(h.posts.length,2);
    assert.equal(ui.saved(),1);
    assert.equal(h.byUid('A',3).group,'outfits');
    assert.ok(h.byUid('A',3).kelaodeEntryId);
});

test('旧书未落盘，重载同书后可保存快照', async () => {
    const h = await setup();
    for (const uid of [1,2]) h.setDiskEntry('A',uid,{group:'outfits',constant:true,groupWeight:100});
    h.setDiskEntry('A',3,entry(3,'三',{order:3}));
    await h.loadNow('A');
    const ui = await openRandom(h);
    ui.select.value = 'outfits';
    ui.select.onchange();
    change(ui.list.querySelectorAll('input[type="checkbox"]')[2],true);
    h.beforePost = () => { h.beforePost = null; return 'unknown-not-applied'; };
    const before = h.diskData('A');
    ui.save.click();
    await until(() => ui.status.textContent.includes('未确认') && !ui.save.disabled);
    assert.deepEqual(h.diskData('A'),before);
    ui.dialog.close();
    await h.loadNow('A');
    await h.snapshots.openWorldbookSnapshots('A', {requireCurrentBook:true});
    const dialog = h.document.querySelector('.wb-snapshot-dialog[open]');
    dialog.querySelector('[data-name]').value='snapshot_after_reopen';
    const save = dialog.querySelector('[data-save]');
    save.click();
    await until(() => !save.disabled);
    console.log({posts:h.posts.length,snapshot:dialog.querySelector('[data-status]').textContent});
    assert.equal(h.posts.length,2);
    assert.equal(h.modules.chat.readSnapshots(h.diskData('A')).at(-1)?.name,'snapshot_after_reopen');
});
