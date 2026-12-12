import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../worldbook-tokens.js', import.meta.url), 'utf8');

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

/**
 * 每个用例拿一份新的模块实例：模块内部有缓存和作用域状态。
 * 注入的 getTokenCountAsync 等价于原生异步 tokenizer，只是可控。
 */
async function loadModule({ counter, model = 'gpt-4', tokenizer = 0 }) {
    const context = vm.createContext({ console, setTimeout, clearTimeout });
    const holder = {
        current: {
            mainApi: 'openai',
            powerUserSettings: { tokenizer },
            getTokenizerModel: () => model,
            getTokenCountAsync: text => counter(text),
        },
    };
    const extensionStub = new vm.SyntheticModule(['getContext'], function () {
        this.setExport('getContext', () => holder.current);
    }, { context });
    const module = new vm.SourceTextModule(source, { context, identifier: 'worldbook-tokens.js' });
    await module.link(specifier => {
        if (specifier === '../../../extensions.js') return extensionStub;
        throw new Error(`unexpected import ${specifier}`);
    });
    await module.evaluate();
    return { tokens: module.namespace, holder };
}

function makeEntries(contents, constant = false) {
    return contents.map((content, uid) => ({ uid, content, constant, disable: false }));
}

async function waitFor(scope, guard = 3000) {
    const started = Date.now();
    while (scope.done < scope.total && Date.now() - started < guard) await tick();
    return scope;
}

test('打开时先给待计算，计数回来才显示数字', async () => {
    const { tokens } = await loadModule({ counter: async () => 10 });
    const entries = makeEntries(['甲', '乙', '丙']);

    const scope = tokens.ensure('书A', entries);
    // 同步阶段：一个数都还没有，也不能拿长度去估
    assert.equal(tokens.peek('甲'), null);
    assert.equal(tokens.entryLabel('甲'), '待计算');
    const early = tokens.summarize(entries);
    assert.deepEqual({ pending: early.pending, complete: early.complete }, { pending: 3, complete: false });
    assert.match(tokens.formatSummary(early).text, /待计算 \(0\/3\)/);

    await waitFor(scope);
    assert.equal(tokens.peek('甲'), 10);
    assert.equal(tokens.entryLabel('甲'), '10');
    const done = tokens.summarize(entries);
    assert.equal(done.complete, true);
    assert.equal(done.blue + done.green, 30);
    assert.match(tokens.formatSummary(done).text, /^3 条目 \| 30 Tokens$/);
});

test('空内容按原生语义是 0，不发请求', async () => {
    let calls = 0;
    const { tokens } = await loadModule({ counter: async () => { calls += 1; return 7; } });
    const scope = tokens.ensure('书A', makeEntries(['', '有内容']));
    await waitFor(scope);
    assert.equal(calls, 1);
    assert.equal(tokens.peek(''), 0);
    assert.equal(tokens.entryLabel(''), '0');
});

test('同一段内容只算一次，多个条目共用结果', async () => {
    let calls = 0;
    const { tokens } = await loadModule({ counter: async () => { calls += 1; return 5; } });
    const entries = makeEntries(['重复内容', '重复内容', '重复内容', '另一条']);
    const scope = tokens.ensure('书A', entries);
    await waitFor(scope);
    assert.equal(calls, 2);
    assert.equal(tokens.peek('重复内容'), 5);
    assert.equal(tokens.summarize(entries).complete, true);
});

test('并发有上限，不会一次把所有条目都压上去', async () => {
    let inFlight = 0;
    let peak = 0;
    const { tokens } = await loadModule({
        counter: async () => {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            await new Promise(resolve => setTimeout(resolve, 5));
            inFlight -= 1;
            return 3;
        },
    });
    const entries = makeEntries(Array.from({ length: 12 }, (_, i) => `内容${i}`));
    const scope = tokens.ensure('书A', entries, { concurrency: 2 });
    await waitFor(scope, 5000);
    assert.equal(scope.done, 12);
    assert.ok(peak <= 2, `峰值并发 ${peak} 超过上限`);
});

test('旧结果乱序回来也各归各位', async () => {
    const resolvers = new Map();
    const { tokens } = await loadModule({
        counter: text => new Promise(resolve => resolvers.set(text, value => resolve(value))),
    });
    const scope = tokens.ensure('书A', makeEntries(['慢', '快']));
    await tick();
    // 后发的先回
    resolvers.get('快')(9);
    await tick();
    assert.equal(tokens.peek('快'), 9);
    assert.equal(tokens.peek('慢'), null);
    resolvers.get('慢')(2);
    await waitFor(scope);
    assert.equal(tokens.peek('慢'), 2);
    const summary = tokens.summarize(makeEntries(['慢', '快']));
    assert.equal(summary.blue + summary.green, 11);
});

test('计数失败明确显示失败，不写假值也不缓存', async () => {
    const attempts = new Map();
    const { tokens } = await loadModule({
        counter: async text => {
            const attempt = (attempts.get(text) || 0) + 1;
            attempts.set(text, attempt);
            if (text === '坏' && attempt === 1) throw new Error('tokenizer 500');
            return 4;
        },
    });
    const entries = makeEntries(['好', '坏']);
    const scope = tokens.ensure('书A', entries);
    await waitFor(scope);
    assert.equal(tokens.peek('好'), 4);
    assert.equal(tokens.peek('坏'), null);
    assert.equal(tokens.entryLabel('坏'), '统计失败');
    const summary = tokens.summarize(entries);
    assert.equal(summary.failed, 1);
    assert.equal(summary.complete, false);
    assert.match(tokens.formatSummary(summary).text, /1 条统计失败，其余 4 Tokens/);

    // 失败项不会被当成已完成，重新打开这本书时还会重试
    tokens.beginBook('书A');
    const retry = tokens.ensure('书A', entries);
    await waitFor(retry);
    assert.equal(tokens.peek('坏'), 4);
});

test('换书立刻作废旧批次，晚到的结果写不进新书', async () => {
    const resolvers = new Map();
    let calls = 0;
    const { tokens } = await loadModule({
        counter: text => {
            calls += 1;
            return new Promise(resolve => resolvers.set(text, resolve));
        },
    });
    const bookA = makeEntries(['A1', 'A2']);
    tokens.ensure('书A', bookA);
    await tick();
    assert.ok(calls >= 1);

    // 换书：新作用域，旧批次作废
    const scopeB = tokens.beginBook('书B');
    const oldResolve = [...resolvers.values()];
    for (const resolve of oldResolve) resolve(99);
    await tick();
    await tick();

    assert.equal(tokens.peek('A1'), null, '旧书结果不该进缓存');
    assert.equal(tokens.peek('A2'), null);
    assert.equal(tokens.entryLabel('A1'), '待计算');
    assert.equal(scopeB.bookName, '书B');
    assert.equal(tokens.summarize(bookA).pending, 2);
});

test('换书后取消：旧批次不再发新请求', async () => {
    let calls = 0;
    const { tokens } = await loadModule({
        counter: async () => {
            calls += 1;
            await new Promise(resolve => setTimeout(resolve, 5));
            return 1;
        },
    });
    const entries = makeEntries(Array.from({ length: 10 }, (_, i) => `条目${i}`));
    tokens.ensure('书A', entries, { concurrency: 1 });
    await tick();
    const before = calls;
    tokens.beginBook('书B');
    await new Promise(resolve => setTimeout(resolve, 80));
    const issued = calls - before;
    assert.ok(issued <= 1, `换书后仍发出 ${issued} 个计数请求`);
});

test('同一本书重复 ensure 不会重复发请求', async () => {
    let calls = 0;
    const { tokens } = await loadModule({ counter: async () => { calls += 1; return 6; } });
    const entries = makeEntries(['甲', '乙']);
    const scope = tokens.ensure('书A', entries);
    tokens.ensure('书A', entries);
    tokens.ensure('书A', entries);
    await waitFor(scope);
    assert.equal(calls, 2);
});

test('切换模型/分词器后旧计数失效并重算', async () => {
    let calls = 0;
    const { tokens, holder } = await loadModule({ counter: async () => { calls += 1; return 8; } });
    const entries = makeEntries(['甲']);
    const scope = tokens.ensure('书A', entries);
    await waitFor(scope);
    assert.equal(calls, 1);
    assert.equal(tokens.peek('甲'), 8);

    assert.equal(tokens.refreshSignature(), false, '没换分词器不该清缓存');
    holder.current.getTokenizerModel = () => 'claude';
    assert.equal(tokens.refreshSignature(), true);
    assert.equal(tokens.peek('甲'), null);
    const rescope = tokens.ensure('书A', entries);
    await waitFor(rescope);
    assert.equal(calls, 2);
    assert.equal(tokens.peek('甲'), 8);
});

test('onProgress 会推进度，取消后不再回调', async () => {
    let progress = 0;
    const { tokens } = await loadModule({
        counter: async () => {
            await new Promise(resolve => setTimeout(resolve, 2));
            return 1;
        },
    });
    const entries = makeEntries(Array.from({ length: 8 }, (_, i) => `条目${i}`));
    const scope = tokens.ensure('书A', entries, { concurrency: 2, onProgress: () => { progress += 1; } });
    await waitFor(scope, 5000);
    const settled = progress;
    assert.ok(settled >= 8, `进度回调 ${settled} 次`);
    tokens.cancel();
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.equal(progress, settled);
});

test('统计栏只在全部算完时给总数，禁用条目仍计入条目数', async () => {
    const { tokens } = await loadModule({ counter: async text => text.length });
    const entries = [
        { uid: 0, content: '蓝蓝蓝', constant: true, disable: false },
        { uid: 1, content: '绿绿', constant: false, disable: false },
        { uid: 2, content: '停用', constant: false, disable: true },
    ];
    const scope = tokens.ensure('书A', entries);
    const partial = tokens.summarize(entries, { onlyEnabled: true });
    assert.equal(partial.count, 3);
    assert.equal(partial.considered, 2);
    assert.equal(partial.pending, 2);
    assert.match(tokens.formatSummary(partial).text, /3 条目 \| 待计算 \(0\/2\)/);

    await waitFor(scope);
    const done = tokens.summarize(entries, { onlyEnabled: true });
    assert.equal(done.complete, true);
    assert.equal(tokens.formatSummary(done).text, '3 条目 | 5 Tokens');
});

test('改内容后旧的计数不再顶替，重新算完才显示', async () => {
    const { tokens } = await loadModule({ counter: async text => text.length });
    const entry = { uid: 0, content: '旧正文', constant: false, disable: false };
    const entries = [entry];
    const scope = tokens.ensure('书A', entries);
    await waitFor(scope);
    assert.equal(tokens.peek('旧正文'), 3);
    assert.equal(tokens.entryLabel(entry.content), '3');

    // 编辑正文：新内容没算过，先显示待计算
    entry.content = '改过之后的正文';
    assert.equal(tokens.peek(entry.content), null);
    assert.equal(tokens.entryLabel(entry.content), '待计算');
    const rescope = tokens.ensure('书A', entries);
    await waitFor(rescope);
    assert.equal(tokens.entryLabel(entry.content), '7');
    // 旧内容仍在缓存里，不算被污染
    assert.equal(tokens.peek('旧正文'), 3);
});

test('渲染路径不再调用同步 getTokenCount，也不会统计上一本书', async () => {
    const ui = await readFile(new URL('../ui.js', import.meta.url), 'utf8');
    const actions = await readFile(new URL('../actions.js', import.meta.url), 'utf8');
    assert.ok(!ui.includes('Actions.getTokenCount('), 'ui.js 仍在渲染路径用同步计数');
    assert.ok(ui.includes('tokenEntriesCurrent()'), 'ui.js 缺少当前书守卫');
    assert.match(ui, /STATE\.entriesBookName === STATE\.currentBookName/);
    assert.match(actions, /STATE\.entriesBookName = null;\s*\n\s*TokenStats\.beginBook\(name\);/);
    assert.match(actions, /STATE\.entriesBookName = name;/);
});
