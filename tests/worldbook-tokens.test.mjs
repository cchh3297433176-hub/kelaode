import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../worldbook-tokens.js', import.meta.url), 'utf8');

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * 每个用例一份新模块：模块内是单例状态。
 */
async function loadModule(options = {}) {
    const {
        counter = async () => 5,
        model = 'gpt-4',
        tokenizer = 0,
        mainApi = 'openai',
        textgen = { type: 'ooba', model: 'm1' },
        timeoutMs = 400,
        concurrency = 3,
    } = options;
    const context = vm.createContext({ console, setTimeout, clearTimeout });
    const holder = {
        current: {
            mainApi,
            powerUserSettings: { tokenizer },
            textCompletionSettings: textgen,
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
    const ns = module.namespace;
    ns.TokenStats.__configureForTests({ counter, timeoutMs, concurrency });
    return { ns, holder };
}

function makeEntries(prefix, count) {
    return Array.from({ length: count }, (_, uid) => ({
        uid,
        content: `${prefix}-${uid}`,
        constant: uid % 4 === 0,
        disable: false,
    }));
}

async function waitFor(ns, guard = 4000) {
    const started = Date.now();
    while (Date.now() - started < guard) {
        const load = ns.activeLoad();
        if (!load || load.done >= load.total) return load;
        await tick(2);
    }
    return ns.activeLoad();
}

test('打开时先给待计算，计数回来才显示数字，订阅者都会收到进度', async () => {
    const { ns } = await loadModule({ counter: async () => 10 });
    const entries = makeEntries('a', 3);
    ns.beginLoad({ book: 'A' });
    let progress = 0;
    ns.ensure(entries, { onProgress: () => { progress += 1; } });

    assert.equal(ns.peek('a-0'), null);
    assert.equal(ns.entryLabel('a-0'), '待计算');
    assert.match(ns.formatSummary(ns.summarize(entries)).text, /待计算 \(0\/3\)/);

    await waitFor(ns);
    assert.equal(ns.peek('a-0'), 10);
    assert.equal(ns.entryLabel('a-0'), '10');
    assert.ok(progress >= 3, `进度回调 ${progress} 次`);
    const summary = ns.summarize(entries);
    assert.equal(summary.complete, true);
    assert.equal(summary.blue + summary.green, 30);
});

test('面板和弹窗两个订阅者都能收到进度', async () => {
    const { ns } = await loadModule({ counter: async () => 4 });
    ns.beginLoad({ book: 'A' });
    let panel = 0;
    let modal = 0;
    ns.ensure(makeEntries('m', 6), { onProgress: () => { panel += 1; } });
    const off = ns.subscribe(() => { modal += 1; });
    ns.ensure(makeEntries('m', 6));
    await waitFor(ns);
    assert.ok(panel >= 6, `面板回调 ${panel}`);
    assert.ok(modal >= 6, `弹窗回调 ${modal}`);
    off();
    const before = modal;
    ns.ensure(makeEntries('m2', 2));
    await waitFor(ns);
    assert.equal(modal, before, '退订后不应再收到回调');
});

test('空内容按原生语义是 0，不发请求', async () => {
    let calls = 0;
    const { ns } = await loadModule({ counter: async () => { calls += 1; return 7; } });
    ns.beginLoad({ book: 'A' });
    ns.ensure(makeEntries('e', 1).concat([{ uid: 9, content: '', constant: false, disable: false }]));
    await waitFor(ns);
    assert.equal(calls, 1);
    assert.equal(ns.peek(''), 0);
    assert.equal(ns.entryLabel(''), '0');
});

test('同一段内容只算一次', async () => {
    let calls = 0;
    const { ns } = await loadModule({ counter: async () => { calls += 1; return 5; } });
    ns.beginLoad({ book: 'A' });
    const entries = [
        { uid: 0, content: '重复', constant: false, disable: false },
        { uid: 1, content: '重复', constant: false, disable: false },
        { uid: 2, content: '另一条', constant: false, disable: false },
    ];
    ns.ensure(entries);
    await waitFor(ns);
    assert.equal(calls, 2);
    assert.equal(ns.summarize(entries).complete, true);
});

test('并发上限是全局的，跨代次累加也不超', async () => {
    let inFlight = 0;
    let peak = 0;
    const { ns } = await loadModule({
        concurrency: 2,
        counter: async () => {
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            await tick(25);
            inFlight -= 1;
            return 3;
        },
    });
    ns.beginLoad({ book: 'A' });
    ns.ensure(makeEntries('a', 6));
    await tick(10);
    ns.beginLoad({ book: 'B' }, { force: true });
    ns.ensure(makeEntries('b', 6));
    await waitFor(ns);
    await tick(60);
    assert.ok(peak <= 2, `峰值并发 ${peak} 超过全局上限`);
});

test('旧结果乱序回来也各归各位', async () => {
    const resolvers = new Map();
    const { ns } = await loadModule({
        counter: text => new Promise(resolve => resolvers.set(text, resolve)),
    });
    ns.beginLoad({ book: 'A' });
    ns.ensure(makeEntries('x', 2));
    await tick();
    resolvers.get('x-1')(9);
    await tick();
    assert.equal(ns.peek('x-1'), 9);
    assert.equal(ns.peek('x-0'), null);
    resolvers.get('x-0')(2);
    await waitFor(ns);
    assert.equal(ns.peek('x-0'), 2);
});

test('计数失败明确显示失败，不写假值；重新加载后可重试', async () => {
    const attempts = new Map();
    const { ns } = await loadModule({
        counter: async text => {
            const attempt = (attempts.get(text) || 0) + 1;
            attempts.set(text, attempt);
            if (text === 'bad' && attempt === 1) throw new Error('tokenizer 500');
            return 4;
        },
    });
    ns.beginLoad({ book: 'A' });
    const entries = [
        { uid: 0, content: 'good', constant: false, disable: false },
        { uid: 1, content: 'bad', constant: false, disable: false },
    ];
    ns.ensure(entries);
    await waitFor(ns);
    assert.equal(ns.peek('good'), 4);
    assert.equal(ns.peek('bad'), null);
    assert.equal(ns.entryLabel('bad'), '统计失败');
    const summary = ns.summarize(entries);
    assert.equal(summary.failed, 1);
    assert.equal(summary.complete, false);

    ns.beginLoad({ book: 'A' }, { force: true });
    ns.ensure(entries);
    await waitFor(ns);
    assert.equal(ns.peek('bad'), 4);
});

test('原生调用悬挂时有限失败：停队列、剩余标失败，不再追加请求', async () => {
    let calls = 0;
    const { ns } = await loadModule({
        timeoutMs: 40,
        concurrency: 2,
        counter: () => { calls += 1; return new Promise(() => {}); },
    });
    ns.beginLoad({ book: 'A' });
    const entries = makeEntries('hang', 6);
    ns.ensure(entries);
    await tick(140);
    const issued = calls;
    assert.ok(issued <= 2, `超时后仍在发请求：${issued}`);
    const summary = ns.summarize(entries);
    assert.equal(summary.pending, 0, '悬挂的不该永远显示待计算');
    assert.equal(summary.failed, 6);
    await tick(80);
    assert.equal(calls, issued, '停队列后不应再发新请求');
});

test('换书立刻作废旧批次，晚到的结果写不进新书', async () => {
    const resolvers = new Map();
    let calls = 0;
    const { ns } = await loadModule({
        counter: text => { calls += 1; return new Promise(resolve => resolvers.set(text, resolve)); },
    });
    const oldBook = makeEntries('old', 2);
    ns.beginLoad({ book: 'A' });
    ns.ensure(oldBook);
    await tick();
    assert.ok(calls >= 1);

    ns.beginLoad({ book: 'B' }, { force: true });
    for (const resolve of resolvers.values()) resolve(99);
    await tick();
    await tick();

    assert.equal(ns.peek('old-0'), null, '旧结果不该进当前代次');
    assert.equal(ns.entryLabel('old-0'), '待计算');
    assert.equal(ns.summarize(oldBook).pending, 2);
});

test('换书后旧队列不再发新请求', async () => {
    let calls = 0;
    const { ns } = await loadModule({
        concurrency: 1,
        counter: async () => { calls += 1; await tick(8); return 1; },
    });
    ns.beginLoad({ book: 'A' });
    ns.ensure(makeEntries('q', 10));
    await tick();
    const before = calls;
    ns.beginLoad({ book: 'B' }, { force: true });
    await tick(120);
    assert.ok(calls - before <= 1, `换书后仍发出 ${calls - before} 个请求`);
});

test('同一代重复 ensure 不重复发请求', async () => {
    let calls = 0;
    const { ns } = await loadModule({ counter: async () => { calls += 1; return 6; } });
    ns.beginLoad({ book: 'A' });
    const entries = makeEntries('d', 2);
    ns.ensure(entries);
    ns.ensure(entries);
    ns.ensure(entries);
    await waitFor(ns);
    assert.equal(calls, 2);
});

test('切换模型/分词器或文本补全后端都会失效重算', async () => {
    let calls = 0;
    const { ns, holder } = await loadModule({ counter: async () => { calls += 1; return 8; } });
    ns.beginLoad({ book: 'A' });
    const entries = makeEntries('s', 1);
    ns.ensure(entries);
    await waitFor(ns);
    assert.equal(calls, 1);

    assert.equal(ns.refreshSignature(), false, '没换分词器不该清缓存');
    holder.current.getTokenizerModel = () => 'claude';
    assert.equal(ns.refreshSignature(), true);
    assert.equal(ns.peek('s-0'), null);
    ns.beginLoad({ book: 'A' }, { force: true });
    ns.ensure(entries);
    await waitFor(ns);
    assert.equal(calls, 2);

    // 文本补全后端（模型名）变化也算签名变化
    holder.current.textCompletionSettings = { type: 'ooba', model: 'm2' };
    assert.equal(ns.signatureChanged(), true);
});

test('1551 段正文全部收敛，缓存淘汰不影响本代结果', async () => {
    const { ns } = await loadModule({ counter: async () => 7, concurrency: 3 });
    ns.beginLoad({ book: 'big' });
    const entries = makeEntries('big', 1551);
    ns.ensure(entries);
    const load = await waitFor(ns, 15000);
    assert.equal(load.total, 1551);
    const summary = ns.summarize(entries);
    assert.equal(summary.pending, 0, '大书不该有永久待计算');
    assert.equal(summary.complete, true);
    assert.equal(summary.blue + summary.green, 1551 * 7);
});

test('跨书缓存命中直接完成，不重复请求', async () => {
    let calls = 0;
    const { ns } = await loadModule({ counter: async () => { calls += 1; return 2; } });
    ns.beginLoad({ book: 'A' });
    ns.ensure(makeEntries('c', 3));
    await waitFor(ns);
    assert.equal(calls, 3);

    ns.beginLoad({ book: 'B' }, { force: true });
    ns.ensure(makeEntries('c', 3));
    const afterHits = calls;
    await tick(20);
    assert.equal(afterHits, 3, '缓存命中不该再发请求');
    assert.equal(ns.summarize(makeEntries('c', 3)).complete, true);
});

test('全禁用条目也会入队，页头仍只合计启用项', async () => {
    let calls = 0;
    const { ns } = await loadModule({ counter: async text => { calls += 1; return text.length; } });
    ns.beginLoad({ book: 'A' });
    const entries = [
        { uid: 0, content: '停用一', constant: false, disable: true },
        { uid: 1, content: '停用二', constant: false, disable: true },
    ];
    ns.ensure(entries);
    await waitFor(ns);
    assert.equal(calls, 2);
    assert.equal(ns.entryLabel('停用一'), '3');
    const header = ns.summarize(entries, { onlyEnabled: true });
    assert.equal(header.considered, 0);
    assert.match(ns.formatSummary(header).text, /^2 条目 \| 0 Tokens$/);
    const all = ns.summarize(entries);
    assert.equal(all.complete, true);
});

test('同名重载的旧代次结果不会覆盖新条目', async () => {
    const resolvers = new Map();
    const released = new Set();
    const { ns } = await loadModule({
        counter: text => new Promise(resolve => resolvers.set(text, resolve)),
    });
    ns.beginLoad({ book: 'A' }, { force: true });
    ns.ensure(makeEntries('first', 2));
    await tick();

    // 同名重载：新内容，旧批次还挂着
    ns.beginLoad({ book: 'A' }, { force: true });
    ns.ensure(makeEntries('second', 2));
    for (let i = 0; i < 20; i += 1) {
        for (const [text, resolve] of resolvers.entries()) {
            if (released.has(text)) continue;
            released.add(text);
            resolve(text.startsWith('first') ? 111 : 222);
        }
        await tick(5);
        const load = ns.activeLoad();
        if (load.done >= load.total) break;
    }

    const load = ns.activeLoad();
    assert.equal(load.identityKey.startsWith('A|'), true);
    assert.equal(ns.peek('first-0'), null, '旧代次结果不该回到新列表');
    assert.equal(ns.peek('second-0'), 222);
    assert.equal(ns.entryLabel('second-1'), '222');
});

test('作废旧代次会通知订阅者取消', async () => {
    const { ns } = await loadModule({ counter: async () => 1 });
    ns.beginLoad({ book: 'A' });
    let cancelled = 0;
    ns.subscribe((load, extra) => { if (extra?.cancelled) cancelled += 1; });
    ns.beginLoad({ book: 'B' }, { force: true });
    assert.equal(cancelled, 1);
});

test('非 OpenAI 兼容后端的计数标为近似值', async () => {
    const { ns } = await loadModule({ mainApi: 'textgenerationwebui', counter: async () => 12 });
    ns.beginLoad({ book: 'A' });
    const entries = makeEntries('t', 1);
    ns.ensure(entries);
    await waitFor(ns);
    assert.equal(ns.entryLabel('t-0'), '≈12');
    assert.match(ns.formatSummary(ns.summarize(entries, { onlyEnabled: true })).text, /≈12 Tokens/);
});

test('超时不释放真实在途，重开也不叠加', async () => {
    let calls = 0;
    const { ns } = await loadModule({
        timeoutMs: 30,
        concurrency: 2,
        counter: () => { calls += 1; return new Promise(() => {}); },
    });
    ns.beginLoad({ book: 'A' });
    ns.ensure(makeEntries('h', 4));
    await tick(70);
    assert.equal(calls, 2, '并发上限内先发 2 个');
    assert.equal(ns.status().inFlight, 2, '超时不能让真实在途归零');

    // 重新打开另一本：槽位仍被占着，不能再发
    ns.beginLoad({ book: 'B' }, { force: true });
    ns.ensure(makeEntries('h2', 4));
    await tick(70);
    assert.equal(calls, 2, '槽位没归还前不该再派发');
    assert.equal(ns.status().unavailable, true);
    assert.equal(ns.entryLabel('h2-0'), '不可用');
});

test('晚到的 resolve 归还槽位并继续当前队列', async () => {
    const resolvers = [];
    let calls = 0;
    const { ns } = await loadModule({
        timeoutMs: 30,
        concurrency: 2,
        counter: text => {
            calls += 1;
            if (text.startsWith('r2')) return Promise.resolve(5);
            return new Promise(resolve => resolvers.push(resolve));
        },
    });
    ns.beginLoad({ book: 'A' });
    ns.ensure(makeEntries('r', 4));
    await tick(60);
    assert.equal(calls, 2);

    ns.beginLoad({ book: 'B' }, { force: true });
    ns.ensure(makeEntries('r2', 2));
    await tick(20);
    assert.equal(calls, 2, '旧调用仍占着槽位');

    resolvers.forEach(resolve => resolve(1)); // 迟到的 resolve
    await waitFor(ns, 2000);
    assert.ok(calls > 2, '槽位归还后应继续派发');
    assert.equal(ns.peek('r2-0'), 5);
    assert.equal(ns.summarize(makeEntries('r2', 2)).complete, true);
});

test('同代成功项保持终态，超时后新编辑仍能继续', async () => {
    const { ns } = await loadModule({
        timeoutMs: 80,
        concurrency: 2,
        counter: text => {
            if (text === 'ok') return Promise.resolve(9);
            if (text === 'slow') return new Promise(() => {});
            return Promise.resolve(4);
        },
    });
    ns.beginLoad({ book: 'A' });
    const entries = [
        { uid: 0, content: 'ok', constant: false, disable: false },
        { uid: 1, content: 'slow', constant: false, disable: false },
        { uid: 2, content: 'later', constant: false, disable: false },
    ];
    ns.ensure(entries);
    await tick(150);

    assert.equal(ns.peek('ok'), 9, '已成功项必须有终态，不能因为别处超时被丢');
    assert.equal(ns.entryLabel('ok'), '9');
    const summary = ns.summarize(entries);
    assert.equal(summary.failed >= 1, true);

    // 新编辑：预算空出来后仍要能走下去
    ns.ensure([{ uid: 3, content: 'new', constant: false, disable: false }]);
    await tick(60);
    assert.equal(ns.peek('new'), 4, '新编辑不能永久待计算');
});

test('签名变化后由调用方重建代次即可重新排队', async () => {
    let calls = 0;
    const { ns, holder } = await loadModule({ counter: async () => { calls += 1; return 6; } });
    ns.beginLoad({ book: 'A' });
    const entries = makeEntries('m', 2);
    ns.ensure(entries);
    await waitFor(ns);
    assert.equal(calls, 2);

    holder.current.getTokenizerModel = () => 'claude';
    assert.equal(ns.refreshSignature(), true);
    assert.equal(ns.activeLoad(), null, '刷新签名后没有活动代次');

    // UI 的 handleTokenSettingsChanged 会做这两步
    ns.beginLoad({ book: 'A' }, { force: true });
    ns.ensure(entries);
    await waitFor(ns);
    assert.equal(calls, 4, '重建后应重新计数');
    assert.equal(ns.summarize(entries).complete, true);
});

test('解绑只作用于订阅时的那一代', async () => {
    const { ns } = await loadModule({ counter: async () => 3 });
    let hits = 0;
    const shared = () => { hits += 1; };

    ns.beginLoad({ book: 'A' });
    const offA = ns.subscribe(shared);
    ns.ensure(makeEntries('a', 2));
    await waitFor(ns);
    assert.ok(hits > 0);

    ns.beginLoad({ book: 'B' }, { force: true });
    ns.subscribe(shared);
    ns.ensure(makeEntries('b', 2));
    await waitFor(ns);
    const afterB = hits;
    assert.ok(afterB > 0);

    offA(); // 只应删掉 A 那一代的订阅
    ns.ensure(makeEntries('b2', 2));
    await waitFor(ns);
    assert.ok(hits > afterB, 'B 代次的订阅不能被 A 的解绑误删');
});

test('正常排队不算不可用：槽位满但没超时，角标仍是待计算', async () => {
    const { ns } = await loadModule({
        timeoutMs: 5000,
        concurrency: 2,
        counter: () => new Promise(() => {}),
    });
    ns.beginLoad({ book: 'A' });
    const entries = makeEntries('q', 5);
    ns.ensure(entries);
    await tick(20);
    assert.equal(ns.status().inFlight, 2, '两个槽位都在忙着');
    assert.equal(ns.status().unavailable, false, '正常排队不能报统计不可用');
    assert.equal(ns.entryLabel('q-4'), '待计算');
    assert.equal(ns.summarize(entries).pending, 5);
});

test('三槽全部悬挂报不可用，晚 settle 后队列安全恢复（DOGG 反例）', async () => {
    const resolvers = [];
    const { ns } = await loadModule({
        timeoutMs: 40,
        concurrency: 3,
        counter: text => {
            if (text.startsWith('edit')) return Promise.resolve(7);
            return new Promise(resolve => resolvers.push(resolve));
        },
    });
    ns.beginLoad({ book: 'A' });
    ns.ensure(makeEntries('hang', 3));
    await tick(90);
    assert.equal(ns.status().inFlight, 3, '超时不归还真实槽位');
    assert.equal(ns.status().unavailable, true);
    assert.equal(ns.entryLabel('hang-0'), '统计失败', '已经超时的条目要有终态');

    // 三槽挂起时编辑一条：先排队，明确显示不可用，不能永远转圈
    ns.ensure([{ uid: 9, content: 'edit-0', constant: false, disable: false }]);
    await tick(10);
    assert.equal(ns.entryLabel('edit-0'), '不可用', '槽位全悬挂时是明确的不可用态');

    // 晚 settle 到在途 0：停掉的队列要自己恢复，新编辑不能永久待计算
    resolvers.forEach(resolve => resolve(1));
    await tick(40);
    assert.equal(ns.status().inFlight, 0);
    assert.equal(ns.status().unavailable, false, '槽位归还后不能再报不可用');
    assert.equal(ns.peek('edit-0'), 7, '恢复后要真的算出结果');
    assert.equal(ns.summarize([{ content: 'edit-0' }]).complete, true);
});

test('错开三次请求只有 1/3 超时，不算统计不可用', async () => {
    const { ns } = await loadModule({
        timeoutMs: 40,
        concurrency: 3,
        counter: text => {
            if (text === 'slow') return new Promise(() => {});
            return new Promise(resolve => setTimeout(() => resolve(3), 10));
        },
    });
    ns.beginLoad({ book: 'A' });
    const entries = [
        { uid: 0, content: 'slow', constant: false, disable: false },
        { uid: 1, content: 'fast-1', constant: false, disable: false },
        { uid: 2, content: 'fast-2', constant: false, disable: false },
    ];
    ns.ensure(entries);
    await tick(80);
    assert.equal(ns.peek('fast-1'), 3);
    assert.equal(ns.peek('fast-2'), 3);
    assert.equal(ns.entryLabel('slow'), '统计失败');
    assert.equal(ns.status().zombies, 1);
    assert.equal(ns.status().unavailable, false, '单条超时不能把整页判成不可用');
});

test('旧代占满三槽后全部超时：当前代会被通知，页头不停在待计算', async () => {
    const resolvers = [];
    const { ns } = await loadModule({
        timeoutMs: 40,
        concurrency: 3,
        counter: text => {
            if (text.startsWith('new-')) return Promise.resolve(4);
            return new Promise(resolve => resolvers.push({ text, resolve }));
        },
    });
    ns.beginLoad({ book: 'A' });
    ns.ensure(makeEntries('old', 3));
    await tick(5);

    // 切到 B：新代没有槽位，只能等
    ns.beginLoad({ book: 'B' }, { force: true });
    const entries = [
        { uid: 0, content: 'new-0', constant: false, disable: false },
        { uid: 1, content: 'new-1', constant: false, disable: false },
    ];
    let notified = 0;
    ns.subscribe(() => { notified += 1; });
    ns.ensure(entries);
    await tick(60);

    assert.equal(ns.status().unavailable, true, '预算被全部悬挂的旧代占满');
    assert.ok(notified > 0, '当前代要收到全局槽位变化的通知');

    // 旧代真正落定后，当前代自动继续
    resolvers.forEach(item => item.resolve(1));
    await tick(40);
    assert.equal(ns.peek('new-0'), 4);
    assert.equal(ns.status().unavailable, false);
});

test('渲染路径不再调用同步 getTokenCount，且废代次与写入权入口齐全', async () => {
    const ui = await readFile(new URL('../ui.js', import.meta.url), 'utf8');
    const actions = await readFile(new URL('../actions.js', import.meta.url), 'utf8');
    assert.ok(!ui.includes('Actions.getTokenCount('), 'ui.js 仍在渲染路径用同步计数');
    assert.ok(ui.includes('tokenEntriesCurrent()'), 'ui.js 缺少当前书守卫');
    assert.match(ui, /STATE\.entriesBookName === STATE\.currentBookName/);
    assert.match(ui, /TokenStats\.cancelLoad\(\)/, '关闭面板需要作废统计');
    assert.match(ui, /TokenStats\.subscribe\(/, '弹窗需要自己订阅');
    assert.match(ui, /wb-rank-pill" data-uid=/, '排行行需要 uid 才能增量更新');
    assert.match(actions, /TokenStats\.beginLoad\(this\.tokenIdentity\(intent\), \{ force: true \}\)/);
    assert.match(actions, /if \(!TokenStats\.activeLoad\(\)\) \{/, '读回后要补齐统计代次');
    assert.match(actions, /beginLoadIntent\(name\)/);
    assert.match(actions, /EntryWrites\.beginLoad\(name, \{ incarnation: incarnationOf\(name\) \}\)/, '加载开始即收回写权');
    assert.match(actions, /EntryWrites\.finishLoad\(name, STATE\.entries, \{ incarnation: incarnationOf\(name\) \}\)/, '读回后登记写权');
    assert.match(actions, /dropLoadIntent\(/, '过期意图要收回写权');
    assert.match(actions, /verifiedEntryTarget\(/, '条目写入统一走所有权校验');
    assert.match(actions, /STATE\.entriesBookName = name;/);
});
