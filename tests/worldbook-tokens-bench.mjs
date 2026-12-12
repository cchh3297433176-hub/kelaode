// 合成对照：现行同步计数路径 vs 统计路径异步候选。
// 只比较统计这一段，不是整个面板、也不是真机。条件与 DOGG 四场景一致：
// 每本 120 条、原生分词接口 20ms、原生计数缓存按聊天保留。
//   node tests/worldbook-tokens-bench.mjs
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const LATENCY_MS = 20;
const ENTRIES = 120;
const source = await readFile(new URL('../worldbook-tokens.js', import.meta.url), 'utf8');

const now = () => performance.now();
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const countOf = text => Math.ceil(text.length / 4);

function busy(ms) {
    const end = now() + ms;
    while (now() < end) { /* 模拟同步 XHR 卡住主线程 */ }
}

function makeEntries(prefix, count = ENTRIES) {
    return Array.from({ length: count }, (_, uid) => ({
        uid,
        constant: uid % 4 === 0,
        disable: false,
        comment: `${prefix}条目${uid}`,
        content: `${prefix}正文${uid}`.repeat(6),
    }));
}

async function loadTokens() {
    const context = vm.createContext({ console, setTimeout, clearTimeout });
    const holder = {
        current: {
            mainApi: 'openai',
            powerUserSettings: { tokenizer: 0 },
            getTokenizerModel: () => 'gpt-4',
            getTokenCountAsync: () => 0,
        },
    };
    const stub = new vm.SyntheticModule(['getContext'], function () {
        this.setExport('getContext', () => holder.current);
    }, { context });
    const module = new vm.SourceTextModule(source, { context, identifier: 'worldbook-tokens.js' });
    await module.link(specifier => {
        if (specifier === '../../../extensions.js') return stub;
        throw new Error(`unexpected import ${specifier}`);
    });
    await module.evaluate();
    return module.namespace;
}

/** 主线程长任务探针：记录定时器被卡住的最大间隔。 */
function startProbe() {
    let last = now();
    let worst = 0;
    const timer = setInterval(() => {
        const current = now();
        worst = Math.max(worst, current - last);
        last = current;
    }, 1);
    return {
        stop() {
            clearInterval(timer);
            // 一次都没跑到就说明整段时间都被卡住了
            return Math.round(Math.max(worst, now() - last));
        },
    };
}

// 两条路径各自一份「原生按聊天缓存」，跨场景保留，才测得出重开变热。
const syncCache = new Map();
const asyncCache = new Map();

function syncCount(text) {
    if (typeof text !== 'string' || text.length === 0) return 0;
    if (syncCache.has(text)) return syncCache.get(text);
    busy(LATENCY_MS);
    const value = countOf(text);
    syncCache.set(text, value);
    return value;
}

async function asyncCount(text) {
    if (typeof text !== 'string' || text.length === 0) return 0;
    if (asyncCache.has(text)) return asyncCache.get(text);
    await sleep(LATENCY_MS);
    const value = countOf(text);
    asyncCache.set(text, value);
    return value;
}

function syncRender(books) {
    const before = syncCache.size;
    const probe = startProbe();
    const started = now();
    let firstPaint = 0;
    for (const entries of books) {
        // 页头统计（只算启用条目）
        for (const entry of entries) {
            if (entry.disable) continue;
            syncCount(entry.content);
        }
        // 列表渲染，每张卡再取一次（命中缓存）
        for (const entry of entries) syncCount(entry.content);
        firstPaint = now() - started;
    }
    const worstBlock = probe.stop();
    return {
        firstPaint: Math.round(firstPaint),
        complete: Math.round(now() - started),
        worstBlock,
        requests: syncCache.size - before,
    };
}

async function asyncRender(tokens, currentBook) {
    const before = asyncCache.size;
    const probe = startProbe();
    const started = now();
    tokens.beginLoad({ book: currentBook.name }, { force: true });
    const scope = tokens.ensure(currentBook.entries);
    const firstPaint = now() - started;
    await new Promise(resolve => {
        const check = () => (scope.done >= scope.total ? resolve() : setTimeout(check, 1));
        check();
    });
    const complete = now() - started;
    const worstBlock = probe.stop();
    return {
        firstPaint: Math.round(firstPaint),
        complete: Math.round(complete),
        worstBlock,
        requests: asyncCache.size - before,
    };
}

const tokens = await loadTokens();
tokens.TokenStats.__configureForTests({ counter: asyncCount, concurrency: 3 });

const coldBook = { name: '冷书', entries: makeEntries('甲') };
const roleBooks = [
    { name: '角色A旧书', entries: makeEntries('乙') },
    { name: '角色B新书', entries: makeEntries('丙') },
];
const dropdownBook = { name: '未计数书D', entries: makeEntries('丁') };

const rows = [];
const record = (label, sync, asyncRun) => rows.push({ label, sync, asyncRun });

record('首开（120 条冷书）', syncRender([coldBook.entries]), await asyncRender(tokens, coldBook));
record('重开同一本（热）', syncRender([coldBook.entries]), await asyncRender(tokens, coldBook));
record('切角色后开（只算当前书）', syncRender(roleBooks.map(book => book.entries)), await asyncRender(tokens, roleBooks[1]));
record('下拉切未计数书（120 条）', syncRender([dropdownBook.entries]), await asyncRender(tokens, dropdownBook));

console.log(`# 统计路径合成对照（每本 ${ENTRIES} 条，原生分词接口 ${LATENCY_MS}ms）\n`);
console.log('| 场景 | 现行：首绘 | 现行：完整 | 现行：最长阻塞 | 现行：计数请求 | 候选：首绘 | 候选：完整 | 候选：最长阻塞 | 候选：计数请求 |');
console.log('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
for (const row of rows) {
    const { sync, asyncRun } = row;
    console.log(`| ${row.label} | ${sync.firstPaint} ms | ${sync.complete} ms | ${sync.worstBlock} ms | ${sync.requests} | ${asyncRun.firstPaint} ms | ${asyncRun.complete} ms | ${asyncRun.worstBlock} ms | ${asyncRun.requests} |`);
}
