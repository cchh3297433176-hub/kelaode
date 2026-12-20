// R9-B2.4 补充回归：恢复时绑定/书单安全迁移与失败上报、恢复等待期间 actionRename 不换目标。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const base = pathToFileURL(process.cwd() + '/');
const code = readFileSync('tests/r9b23-followups.test.mjs', 'utf8').replace(/\r/g, '').split('\ntest(')[0]
    .replace("import * as identity from '../worldbook-identity.js';",
        "import * as identity from '" + new URL('worldbook-identity.js', base).href + "';")
    .replace("if (h.editMode === 'fail')", "if(h.beforeApiEdit)await h.beforeApiEdit(name,data);if (h.editMode === 'fail')")
    .replace('    return h;', String.raw`
    h.names=env.world_names;
    h.globals=env.selected_world_info;
    h.envContext=context;
    h.globals.push('A');
    h.context.chatMetadata.world_info='A';
    h.listRefreshes=0;
    h.context.updateWorldInfoList=context.updateWorldInfoList=async()=>{
        h.listRefreshes++;
        if(h.listFail) throw Error('list unavailable');
        h.names.splice(0,h.names.length,...h.disk.keys());
    };
    h.API.getAllBookNames=()=>env.real.getAllBookNames();
    return h;`);
const { setup } = await import('data:text/javascript;base64,' + Buffer.from(code + '\nexport {setup};').toString('base64'));

const count = (h, item) => h.trace.filter(x => x === item).length;
async function pendingRename() {
    const h = await setup();
    h.deleteMode = 'lost';
    h.apiFailGet = () => h.deleteIssued;
    await h.Actions.actionRename();
    assert.equal(h.report.stage, 'delete-old-unknown');
    h.apiFailGet = null;
    h.deleteMode = 'ok';
    assert.equal(h.events.length, 0);
    return h;
}

test('B2.4 改名恢复：聊天已切换且全局改选 B → 不覆盖新选择，只同步真实书单', async () => {
    const h = await pendingRename();
    h.globals.splice(0, h.globals.length, 'B');
    h.context.chatId = 'chat-2'; // 已切到别的聊天；原聊天对象仍指旧书 A
    await h.loadNow('A');
    assert.equal(h.disk.has('A'), false);
    assert.equal(h.disk.has('X'), true);
    assert.deepEqual([...h.globals], ['B'], '用户的新全局选择不被覆盖');
    assert.equal(h.context.chatMetadata.world_info, 'A', '已切换的聊天绑定不被迁移');
    assert.deepEqual([...h.names].sort(), ['B', 'X'], '宿主书单已按真实文件刷新');
    assert.deepEqual([...h.state.allBookNames].sort(), ['B', 'X']);
    assert.equal(h.events.length, 1);
    assert.equal(h.events[0].depth, 0);
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.equal(count(h, 'edit X'), 1);
    assert.equal(count(h, 'delete A'), 1);
});

test('B2.4 改名恢复：全局仍指旧书 A → 迁移到 X；同聊天里改选的新书 B 不被覆盖', async () => {
    const h = await pendingRename();
    h.context.chatMetadata.world_info = 'B'; // 同一聊天里用户已改选新书
    await h.loadNow('A');
    assert.equal(h.disk.has('A'), false);
    assert.equal(h.disk.has('X'), true);
    assert.deepEqual([...h.globals], ['X'], '仍指旧书的全局绑定迁移到 X');
    assert.equal(h.context.chatMetadata.world_info, 'B', '同聊天的新选择保持 B');
    assert.deepEqual([...h.names].sort(), ['B', 'X']);
    assert.deepEqual([...h.state.allBookNames].sort(), ['B', 'X']);
    assert.equal(h.events.length, 1);
    assert.equal(count(h, 'edit X'), 1);
    assert.equal(count(h, 'delete A'), 1);
});

test('B2.4 改名恢复：书单刷新失败单独上报，仍结清新实例/旧凭据并通知一次', async () => {
    const h = await pendingRename();
    const start = h.toasts.length;
    h.listFail = true;
    await h.loadNow('A');
    assert.equal(h.disk.has('A'), false);
    assert.equal(h.disk.has('X'), true);
    assert.ok(h.listRefreshes >= 1, '恢复阶段尝试刷新宿主书单');
    const messages = h.toasts.slice(start).map(t => t.message);
    assert.ok(messages.some(m => /刷新世界书列表/.test(m) && m.includes('A') && m.includes('X')), JSON.stringify(messages));
    assert.equal(h.events.length, 1);
    assert.equal(h.events[0].depth, 0);
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.equal(h.EntryWrites.isReserved('X'), false);
    assert.equal(h.Actions.isBookAlive('A'), false);
    assert.equal(h.Actions.sessionFor('X').incarnation, 1);
    assert.equal(count(h, 'edit X'), 1);
    assert.equal(count(h, 'delete A'), 1);
});

test('B2.4 改名恢复：主世界书绑定迁移失败单独上报两个名字，文件结果仍结算一次', async () => {
    const h = await setup();
    h.envContext.characters = [{ avatar: 'a.png', data: { extensions: { world: 'A' } } }];
    h.envContext.characterId = 0;
    h.context.characters = h.envContext.characters;
    h.context.characterId = 0;
    h.deleteMode = 'lost';
    h.apiFailGet = () => h.deleteIssued;
    await h.Actions.actionRename();
    assert.equal(h.report.stage, 'delete-old-unknown');
    h.apiFailGet = null;
    h.deleteMode = 'ok';
    const start = h.toasts.length;
    await h.loadNow('A');
    assert.equal(h.disk.has('A'), false);
    assert.equal(h.disk.has('X'), true);
    const messages = h.toasts.slice(start).map(t => t.message);
    assert.ok(messages.some(m => /绑定|关联/.test(m) && m.includes('A') && m.includes('X')), JSON.stringify(messages));
    assert.deepEqual([...h.names].sort(), ['B', 'X'], '书单刷新本身已完成');
    assert.equal(h.events.length, 1);
    assert.equal(h.events[0].depth, 0);
    assert.equal(h.Actions.sessionFor('X').incarnation, 1);
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.equal(count(h, 'edit X'), 1);
    assert.equal(count(h, 'delete A'), 1);
});

test('B2.4 actionRename 待核对恢复等待期间切到 B → 不把 B 当新操作目标', async () => {
    const h = await pendingRename();
    const gate = h.deferred();
    const seen = h.deferred();
    let held = false;
    h.beforeGet = async name => {
        if (held || name !== 'X') return;
        held = true;
        seen.resolve();
        await gate.promise;
    };
    const task = h.Actions.actionRename();
    await seen.promise;
    await h.loadNow('B');
    const tokenB = h.EntryWrites.capture();
    gate.resolve();
    await task;
    assert.equal(h.state.currentBookName, 'B');
    assert.equal(h.EntryWrites.stillOwned(tokenB), true);
    assert.equal(h.disk.has('A'), false);
    assert.equal(h.disk.has('X'), true);
    assert.equal(h.events.length, 1);
    assert.equal(count(h, 'edit X'), 1);
    assert.equal(count(h, 'delete A'), 1);
    assert.ok(!h.trace.includes('delete B'), JSON.stringify(h.trace));
});

test('B2.4 新建恢复：书单刷新失败单报名字，实例/通知/请求各一次', async () => {
    const h = await setup();
    h.editMode = 'lost';
    h.apiFailGet = name => name === 'X';
    await h.Actions.actionCreateNew();
    assert.equal(h.EntryWrites.isReserved('X'), true);
    h.editMode = 'ok';
    h.apiFailGet = null;
    const start = h.toasts.length;
    h.listFail = true;
    await h.loadNow('X');
    assert.equal(h.disk.has('X'), true);
    assert.ok(h.listRefreshes >= 1);
    const messages = h.toasts.slice(start).map(t => t.message);
    assert.ok(messages.some(m => /刷新世界书列表/.test(m) && m.includes('X')), JSON.stringify(messages));
    assert.equal(h.events.length, 1);
    assert.equal(h.events[0].depth, 0);
    assert.equal(h.Actions.sessionFor('X').incarnation, 1);
    assert.equal(h.EntryWrites.isReserved('X'), false);
    assert.equal(count(h, 'edit X'), 1);
    assert.equal(h.state.currentBookName, 'X');
});
