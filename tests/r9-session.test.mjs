import test from 'node:test';
import assert from 'node:assert/strict';
import { BookSession, SessionStore, ConflictStore, normField } from '../worldbook-session.js';

// R9 阶段 A 的状态机契约：字段意图、逐字段确认、回执四态、迟到读、冲突箱、回收。
// 这些断言直接对应序白终审里的三条 P0 约束，不依赖浏览器。

const E = (uid, extra = {}) => ({
    uid, key: ['k'], comment: `c${uid}`, content: `body${uid}`, order: uid, depth: 4, position: 1, disable: false, ...extra,
});

function sessionWith(entries = [E(1), E(2)]) {
    const s = new BookSession('A');
    s.observe({ entries: Object.fromEntries(entries.map(e => [String(e.uid), e])) }, s.beginRead());
    return s;
}

test('同一字段连续编辑只留一条意图，比较起点保持第一次的原值', () => {
    const s = sessionWith();
    const seq1 = s.setIntent(2, 'comment', 'B');
    const seq2 = s.setIntent(2, 'comment', 'C');
    assert.ok(seq2 > seq1);
    const intent = s.getIntent(2, 'comment');
    assert.equal(intent.value, 'C', '值取最新输入');
    assert.equal(intent.originValue, 'c2', '比较起点仍是编辑前的磁盘值');
    assert.equal(intent.seq, seq2);
    assert.equal(s.intentCount(), 1, '同一字段不叠加');
});

test('回执只清匹配序号的意图：B 确认后 C 必须还在，起点推进到 B', () => {
    const s = sessionWith();
    s.setIntent(2, 'comment', 'B');
    const batch = s.beginBatch();
    s.setIntent(2, 'comment', 'C');            // 在途继续输入
    s.applyReceipts(batch, [{ uid: 2, field: 'comment', kind: 'confirmed', value: 'B' }]);

    const intent = s.getIntent(2, 'comment');
    assert.ok(intent, 'C 不能被 B 的回执吞掉');
    assert.equal(intent.value, 'C');
    assert.equal(intent.originValue, 'B', '后续比较起点要从 B 继续');
    assert.equal(s.originOf(2).comment, 'B', '已确认的字段值推进到起点');
    assert.equal(s.state, 'dirty', '还有未确认的意图');
});

test('回执之后没有新输入时清空意图，并且视图取确认值', () => {
    const s = sessionWith();
    s.setIntent(2, 'comment', 'B');
    const batch = s.beginBatch();
    s.applyReceipts(batch, [{ uid: 2, field: 'comment', kind: 'confirmed', value: 'B' }]);

    assert.equal(s.getIntent(2, 'comment'), null);
    assert.equal(s.state, 'clean');
    assert.equal(s.materialize().find(e => e.uid === 2).comment, 'B', '视图用已确认值');
});

test('already-equal 也算确认，不产生写也不会留下意图', () => {
    const s = sessionWith();
    s.setIntent(2, 'comment', 'B');
    const batch = s.beginBatch();
    s.applyReceipts(batch, [{ uid: 2, field: 'comment', kind: 'already', value: 'B' }]);

    assert.equal(s.getIntent(2, 'comment'), null);
    assert.equal(s.state, 'clean');
});

test('冲突把草稿移进冲突箱，比较起点不推进、磁盘值不被覆盖', () => {
    const s = sessionWith();
    s.setIntent(2, 'comment', 'LOCAL');
    const batch = s.beginBatch();
    s.applyReceipts(batch, [{ uid: 2, field: 'comment', kind: 'conflict', value: 'LOCAL', diskValue: 'REMOTE' }]);

    assert.equal(s.getIntent(2, 'comment'), null, '冲突字段不再挂意图');
    assert.equal(s.originOf(2).comment, 'c2', '起点保持不变，等用户处理');
    assert.equal(s.conflicts.list().length, 1);
    const item = s.conflicts.list()[0];
    assert.equal(item.uid, 2);
    assert.equal(item.local, 'LOCAL');
    assert.equal(item.disk, 'REMOTE');
});

test('结果未知时保留意图并进入 unverified，起点不推进', () => {
    const s = sessionWith();
    s.setIntent(2, 'comment', 'B');
    const batch = s.beginBatch();
    s.markUnverified(batch, 'network-timeout');

    assert.equal(s.getIntent(2, 'comment')?.value, 'B', '草稿必须留着');
    assert.equal(s.state, 'unverified');
    assert.equal(s.originOf(2).comment, 'c2');
    assert.equal(s.canDoStructure(), false, '未确认时不允许结构操作');
});

test('未发送 / 写入失败保留全部意图，可重试且起点不动', () => {
    const s = sessionWith();
    s.setIntent(2, 'comment', 'B');
    const batch = s.beginBatch();
    s.failBatch(batch, 'http-500');

    assert.equal(s.getIntent(2, 'comment')?.value, 'B');
    assert.equal(s.state, 'failed');
    assert.equal(s.originOf(2).comment, 'c2');
});

test('外部刷新不改写编辑起点，只更新观测值', () => {
    const s = sessionWith();
    s.setIntent(2, 'comment', 'B');
    // 外部把磁盘改成 X，组件按事件触发一次观测
    s.observe({ entries: { 1: E(1), 2: E(2, { comment: 'X' }) } }, s.beginRead());

    assert.equal(s.originOf(2).comment, 'c2', '起点不能被外部刷新改写');
    assert.equal(s.getIntent(2, 'comment')?.value, 'B');
    assert.equal(s.observedOf(2).comment, 'X', '观测值跟磁盘走');
    assert.equal(s.materialize().find(e => e.uid === 2).comment, 'B', '视图显示本地草稿');
});

test('迟到的读请求被拒绝：读序号、写入代次、会话代号三重校验', () => {
    const s = sessionWith();
    const old = s.beginRead();
    s.beginRead();                                   // 有更新的读
    const applied = s.observe({ entries: { 2: E(2, { comment: 'LATE' }) } }, old);
    assert.equal(applied, false, '旧读序号不能采用');
    assert.equal(s.observedOf(2).comment, 'c2');

    const before = s.beginRead();
    s.setIntent(2, 'comment', 'B');
    const batch = s.beginBatch();
    s.applyReceipts(batch, [{ uid: 2, field: 'comment', kind: 'confirmed', value: 'B' }]);
    const applied2 = s.observe({ entries: { 2: E(2, { comment: 'c2' }) } }, before);
    assert.equal(applied2, false, '读发起之后发生过确认写入，这份读可能落后');

    s.epoch += 1;
    const stale = s.beginRead();
    s.epoch += 1;
    assert.equal(s.observe({ entries: { 2: E(2) } }, stale), false, '会话代号变了也不能采用');
});

test('未知 UID 的意图被拒并进冲突箱，不会凭空写新条目', () => {
    const s = sessionWith();
    s.setIntent(9, 'comment', 'GHOST');
    const batch = s.beginBatch();
    s.applyReceipts(batch, [{ uid: 9, field: 'comment', kind: 'reject', reason: 'missing-target' }]);

    assert.equal(s.getIntent(9, 'comment'), null);
    assert.equal(s.conflicts.list().some(item => item.uid === 9 && item.reason === 'missing-target'), true);
});

test('纯结构操作没有意图时也能判定位，不会在空意图上崩', () => {
    const s = sessionWith();
    assert.equal(s.intentCount(), 0);
    assert.equal(s.canDoStructure(), true);
    const batch = s.beginBatch();
    assert.equal(batch.toSeq, 0);
    assert.equal(s.lastSeq(), 0);
});

test('会话回收：干净会话按 TTL 清理并释放全部引用', () => {
    const store = new SessionStore({ ttl: 10, max: 2 });
    const s = store.ensure('A');
    s.observe({ entries: { 1: E(1) } }, s.beginRead());
    assert.equal(store.size(), 1);
    store.evict(Date.now() + 1000);
    assert.equal(store.size(), 0, '过期且干净要被回收');
    assert.equal(store.ensure('A').intentCount(), 0);
});

test('会话回收：有未保存意图或未确认状态的会话不被静默淘汰', () => {
    const store = new SessionStore({ ttl: 0, max: 1 });
    const a = store.ensure('A');
    a.observe({ entries: { 1: E(1) } }, a.beginRead());
    a.setIntent(1, 'comment', 'B');
    const b = store.ensure('B');
    b.observe({ entries: { 1: E(1) } }, b.beginRead());
    store.ensure('C');
    const names = store.names();
    assert.equal(names.includes('A'), true, '脏会话要留着');
});

test('规范化比较把缺省字段按同一口径解释', () => {
    assert.equal(normField('depth', undefined), 4);
    assert.equal(normField('position', undefined), 1);
    assert.equal(normField('disable', undefined), false);
    assert.deepEqual(normField('key', undefined), []);
    assert.equal(normField('content', undefined), '');
    assert.equal(normField('comment', 'x'), 'x');
    assert.equal(normField('unknownField', undefined), null);
});

test('冲突箱独立于会话：条目被删后草稿仍可取', () => {
    const box = new ConflictStore();
    box.add({ book: 'A', uid: 2, field: 'content', local: 'LOCAL', disk: 'REMOTE', reason: 'conflict' });
    assert.equal(box.list().length, 1);
    const item = box.list()[0];
    box.take(item.id);
    assert.equal(box.list().length, 0);
});
