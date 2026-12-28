// 序白 · 协作台 #28 · f0bd878 复审。在 kelaode 仓库根目录执行
// node --experimental-vm-modules --test --test-isolation=none /path/to/r9b-host-review.test.mjs
// 沿用仓库的真实 ESM + 内存宿主。文件名只模拟本例涉及的半角冒号。
// 前三项为正常对照。别名用例按最小方案「提示换名并拒写」验收。
// 若改为明确展示并使用规范名，按等效方案改测用户确认、文件名、绑定、缓存和通知一致。
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
const { createRealHarness, entry } = await import(pathToFileURL(resolve('tests/r9b3-real-harness.mjs')).href);
const alias = '夜市:一楼';
const real = '夜市一楼';
const valid = '夜市：一楼';
const row = text => entry(1, text, { kelaodeEntryId: 'tag-' + text });

async function run(op, name, { occupied = false, race = false } = {}) {
    const h = createRealHarness();
    await h.ready;
    h.seed('A', race ? [] : [row('ORIGINAL')]);
    if (occupied) h.seed(real, [row('KEEP')]);
    const raw = h.fetch;
    h.fetch = async (url, opts) => {
        const body = JSON.parse(opts?.body || '{}');
        if (body.name) body.name = body.name.replaceAll(':', '');
        const response = await raw(url, { ...opts, body: JSON.stringify(body) });
        if (url.endsWith('/get') && response.status === 404)
            return { ok: true, status: 200, json: async () => ({ entries: {} }) };
        return response;
    };
    await h.loadNow('A');
    h.allowPostCreate = true;
    h.context.chatMetadata.world_info = 'A';
    h.promptValue = name;
    h.confirmations = [];
    h.Actions.confirmBookUpdate = async target => {
        h.confirmations.push(target);
        return { confirmed: true };
    };
    if (race) h.beforePost = async target => {
        // 模拟另一页先建空书，本页 edit 在送达前断开。首次读回顺利，不制造额外 500。
        h.seed(target, []);
        return 'unknown-not-applied';
    };
    if (op === 'create') await h.Actions.actionCreateNew();
    if (op === 'rename') await h.Actions.actionRename();
    if (op === 'import') await h.Actions.actionHandleImport({
        name: 'incoming.json', text: async () => JSON.stringify({ entries: { 1: row('NEW') } }),
    });
    return h;
}

const ops = ['create', 'rename', 'import'];
for (const op of ops) test('合法全角冒号 / ' + op, async () => {
    const h = await run(op, valid);
    assert.equal(h.posts.length, 1);
    assert.ok(h.disk.has(valid));
    assert.equal(h.disk.has('A'), op !== 'rename');
    assert.equal(h.context.chatMetadata.world_info, op === 'rename' ? valid : 'A');
    if (op !== 'create') assert.equal(h.byUid(valid, 1).content, op === 'import' ? 'NEW' : 'ORIGINAL');
});
for (const op of ops) test('半角冒号会改变实际文件名 / ' + op, async () => {
    const h = await run(op, alias);
    assert.equal(h.posts.length, 0, JSON.stringify({ files: [...h.disk.keys()], bound: h.context.chatMetadata.world_info, current: h.state.currentBookName }));
    assert.equal(h.context.chatMetadata.world_info, 'A');
    assert.equal(h.byUid('A', 1).content, 'ORIGINAL');
    assert.equal(h.disk.has(real), false);
});
test('导入覆盖确认不得显示另一书名', async () => {
    const h = await run('import', alias, { occupied: true });
    assert.equal(h.byUid(real, 1).content, 'KEEP', JSON.stringify({ confirmed: h.confirmations, edited: h.posts.map(p => p.name) }));
    assert.equal(h.posts.length, 0);
    assert.equal(h.confirmations.includes(alias), false);
});
for (const op of ['create', 'rename']) test('请求未送达、另一页建同名空书、立即读回成功 / ' + op, async () => {
    const h = await run(op, 'X', { race: true });
    assert.equal(h.posts.length, 1);
    assert.deepEqual(h.diskData('X'), { entries: {} });
    assert.ok(h.disk.has('A'), '不能删除原书');
    assert.equal(h.context.chatMetadata.world_info, 'A');
    assert.equal(h.notifications.some(n => n.name === 'X'), false, '不能认领别页空书并发布本页成功通知');
    assert.equal(h.state.currentBookName, 'A');
});
