// R9-B2.5 补充回归：写新待核对（未发删旧）复核再失败保留记录、旧书不封锁、恢复不删旧/不改绑。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const prelude = readFileSync('tests/r9b24-followups.test.mjs', 'utf8').replace(/\r/g, '').split('\ntest(')[0];
const { setup } = await import('data:text/javascript;base64,' + Buffer.from(prelude + '\nexport {setup};').toString('base64'));
const count = (h, item) => h.trace.filter(x => x === item).length;

test('B2.5 写新待核对：复核再失败保留记录且不封原书；恢复后只读核对 X、同步书单、不删 A/不改绑', async () => {
    const h = await setup();
    h.editMode = 'lost';
    h.apiFailGet = n => n === 'X' && h.disk.has('X');
    await h.Actions.actionRename();
    assert.equal(h.report.newExists, null);
    assert.equal(h.report.stage, 'write-new');
    assert.equal(h.events.length, 0);
    assert.equal(h.EntryWrites.isReserved('A'), false, '尚未发删旧，不长期封住旧书');
    assert.ok(h.EntryWrites.capture()?.book === 'A');
    // 恢复网络但 Actions 的核对读仍失败：旧书仍可打开、编辑、落盘，待核对记录保留
    h.apiFailGet = null;
    h.getStatus = name => name === 'X' ? 'error' : null;
    await h.loadNow('A');
    assert.equal(h.state.currentBookName, 'A');
    assert.equal(h.events.length, 0, '复核仍失败不得提前发通知/结算');
    h.type(1, 'content', 'old edited');
    await h.Actions.flushBookSession('A', { waitForInflight: true });
    assert.equal(h.byUid('A', 1).content, 'old edited', '旧书可继续正常保存');
    assert.equal(h.posts.filter(p => p.name === 'A').length, 1);
    assert.equal(h.trace.includes('delete A'), false);
    assert.deepEqual([...h.globals], ['A']);
    // 读取恢复，重开原书 A：对 X 只读复核一次，确认新副本、同步书单，但不续删 A/不改绑
    h.getStatus = null;
    const countX = () => h.trace.filter(t => t === 'get X').length + h.gets.filter(g => g.name === 'X').length;
    const before = countX();
    await h.loadNow('A');
    assert.ok(countX() > before, '重开原书必须对 X 发起只读复核');
    assert.equal(h.state.currentBookName, 'A');
    assert.equal(h.disk.has('A') && h.disk.has('X'), true);
    assert.equal(h.byUid('A', 1).content, 'old edited', '旧书内容保持');
    assert.equal(h.byUid('X', 1).content, 'old', '新副本保持首次写入内容');
    assert.equal(count(h, 'edit X'), 1, '恢复不重发 edit X');
    assert.equal(h.trace.includes('delete A'), false, '恢复不得续删旧 A');
    assert.deepEqual([...h.globals], ['A'], '不得迁移旧书全局绑定');
    assert.equal(h.context.chatMetadata.world_info, 'A', '不得迁移旧书聊天绑定');
    assert.ok(h.state.allBookNames.includes('X'));
    assert.ok(h.names.includes('X'));
    assert.equal(h.events.length, 1);
    assert.equal(h.events[0].name, 'X');
    assert.equal(h.events[0].depth, 0);
    assert.equal(h.Actions.sessionFor('X').incarnation, 1);
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.equal(h.EntryWrites.capture()?.book, 'A');
    // 旧 A 仍可继续写
    h.type(1, 'content', 'old edited again');
    await h.Actions.flushBookSession('A', { waitForInflight: true });
    assert.equal(h.byUid('A', 1).content, 'old edited again');
});

test('B2.5 写新待核对：复核确认 X 未落盘 → 解除待核对、旧书保留，不通知不删旧', async () => {
    const h = await setup();
    h.editMode = 'not-applied'; // 请求未写盘且丢回包
    let xGets = 0;
    h.apiFailGet = n => n === 'X' && ++xGets === 2; // 写前查重可读，写后首次读 X 失败 → 新副本待核对
    await h.Actions.actionRename();
    assert.equal(h.report.newExists, null);
    assert.equal(h.report.stage, 'write-new');
    assert.equal(h.EntryWrites.isReserved('A'), false);
    h.editMode = 'ok';
    h.apiFailGet = null;
    await h.loadNow('A');
    assert.equal(h.disk.has('X'), false);
    assert.equal(h.disk.has('A'), true);
    assert.equal(h.events.length, 0, '未生成副本不得通知');
    assert.equal(h.trace.includes('delete A'), false);
    assert.deepEqual([...h.globals], ['A']);
    assert.equal(count(h, 'edit X'), 1, '只读核对不重发 edit');
    h.type(1, 'content', 'still editable');
    await h.Actions.flushBookSession('A', { waitForInflight: true });
    assert.equal(h.byUid('A', 1).content, 'still editable');
});

test('B2.5 写新待核对：X 恢复可读但内容已变 → 不认领、不通知、不删旧 A', async () => {
    const h = await setup();
    h.editMode = 'lost';
    h.apiFailGet = n => n === 'X' && h.disk.has('X');
    await h.Actions.actionRename();
    assert.equal(h.report.newExists, null);
    h.disk.get('X').entries[1].content = 'changed elsewhere';
    h.apiFailGet = null;
    await h.loadNow('A');
    assert.equal(h.disk.has('A'), true);
    assert.equal(h.disk.has('X'), true);
    assert.equal(h.state.currentBookName, 'A');
    assert.equal(h.events.length, 0, '内容不匹配不得认领/通知');
    assert.equal(h.trace.includes('delete A'), false);
    assert.deepEqual([...h.globals], ['A']);
    assert.equal(h.Actions.sessionFor('X').incarnation, 0, '未换代认领外部副本');
    assert.equal(h.EntryWrites.isReserved('A'), false);
});
