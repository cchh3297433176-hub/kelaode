// R9-A4 补充用例：already 之后续写、弹窗换行归一化的口径。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHarness, entry } from './session-harness.mjs';
import { contentPopupPatch, keyText } from '../worldbook-popup.js';

// P1（already）：响应丢失期间用户接着输入 C，恢复时外部已是 X —— 保 X、留稿、不盲写
test('already 结清后用户续写 C、外部已改成 X：保 X 留稿', async () => {
    const h = createSessionHarness(), a = h.Actions;
    h.seed('A', [entry(1, 'A'), entry(2, 'two')]);
    h.seed('B', [entry(1, 'other')]);
    await h.loadNow('A');
    const s = a.sessionFor('A');
    h.setDiskEntry('A', 1, { comment: 'B' });      // 乙先写好 B
    a.updateEntry(1, e => { e.comment = 'B'; });    // 甲也填 B → 计划是 already
    a.updateEntry(2, e => { e.order = 42; });
    h.failPost = () => 'unknown-applied';
    await a.flushPendingSave({ waitForInflight: true });
    h.failPost = null;
    assert.equal(s.state, 'unverified');
    h.setDiskEntry('A', 1, { comment: 'X' });       // 外部又改成 X
    a.updateEntry(1, e => { e.comment = 'C'; });    // 用户还在甲页，未确认期间续写 C
    await h.loadNow('A');                           // 重载即恢复：already 结清、C 留下
    await a.flushPendingSave({ waitForInflight: true });
    const draft = a.conflictsState().find(item => item.local === 'C');
    assert.deepEqual(
        [s.state, h.byUid('A', 1).comment, h.byUid('A', 2).order, draft?.disk, draft?.origin, h.posts.length],
        // 用户自己先填 B 再续写 C，是同一轮续写：起点仍是他动手前的 A
        ['clean', 'X', 42, 'X', 'A', 1],
    );
});

// P1（弹窗）：比较起点是「赋值之后控件的值」，CRLF 归一化不算修改
test('CRLF 正文没动过：空补丁；只改关键词时正文不提交', () => {
    const raw = 'a\r\nb';
    const controlValue = raw.replace(/\r\n/g, '\n');   // 控件赋值后的实际值
    const shown = { content: controlValue, keyText: keyText(['/foo{1,3}/', 'plain']) };
    assert.deepEqual(contentPopupPatch(shown, { content: controlValue, keyText: shown.keyText }), {});
    const keysOnly = contentPopupPatch(shown, { content: controlValue, keyText: 'k1，k2' });
    assert.deepEqual(keysOnly, { key: ['k1', 'k2'] });
    assert.equal(Object.hasOwn(keysOnly, 'content'), false);
});

// P1（弹窗）：首字符是换行也按控件值比较，改回原样不提交
test('首字符换行：没动过不提交，改回原样也不提交', () => {
    const shown = { content: '\nabc', keyText: 'a,b' };
    assert.deepEqual(contentPopupPatch(shown, { content: '\nabc', keyText: 'a,b' }), {});
    assert.deepEqual(contentPopupPatch(shown, { content: '\nabc-d', keyText: 'a,b' }), { content: '\nabc-d' });
    assert.deepEqual(contentPopupPatch(shown, { content: '\nabc', keyText: 'a,b' }), {});
});
