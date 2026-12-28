// R9-B 目标云酒馆缺书识别兼容：补充反例。
// 真实 ESM 生产模块 + 最小 DOM/内存盘；GET 缺书按目标云宿主返回 HTTP 200 {entries:{}}，
// /api/worldinfo/names 返回磁盘文件名（去 .json）列表。仅隔离验证，不替代真实酒馆验收。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRealHarness, entry, tick } from './r9b3-real-harness.mjs';

const reply = (status, data) => ({
    ok: status >= 200 && status < 300, status,
    json: async () => data,
    text: async () => JSON.stringify(data),
});
const badJson = () => ({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } });
const fileOf = (content = 'incoming', extra = {}) => ({
    name: 'x.json',
    async text() {
        return JSON.stringify({ entries: { 1: entry(1, content) }, ...extra });
    },
});

// mode: 'dummy' = 缺书返回 200 {entries:{}}；'404' = 保留真实 404。
// names(h, calls) 可注入名单响应（默认 [...disk.keys()]）。
async function boot({ mode = 'dummy', names = null, aRows = [entry(1, 'old', { kelaodeEntryId: 'TA1' })], seedX = null } = {}) {
    const h = createRealHarness();
    await h.ready;
    if (aRows) h.seed('A', aRows);
    if (seedX !== null) h.seed('X', seedX);
    h.allowPostCreate = true;
    h.promptValue = 'X';
    h.confirmed = 0;
    h.Actions.confirmBookUpdate = async () => { h.confirmed += 1; return { confirmed: false }; };
    const calls = { get: [], names: [], edit: [], delete: [] };
    const raw = h.fetch;
    h.fetch = async (url, opts) => {
        const u = String(url);
        let body = {};
        try { body = JSON.parse(opts?.body || '{}'); } catch { body = {}; }
        if (u.endsWith('/worldinfo/names')) {
            calls.names.push(body);
            return names ? names(h, calls) : reply(200, [...h.disk.keys()]);
        }
        if (u.endsWith('/worldinfo/get')) calls.get.push(body.name);
        if (u.endsWith('/worldinfo/edit')) calls.edit.push(body.name);
        if (u.endsWith('/worldinfo/delete')) calls.delete.push(body.name);
        const res = await raw(url, opts);
        if (mode === 'dummy' && u.endsWith('/worldinfo/get') && res.status === 404) return reply(200, { entries: {} });
        return res;
    };
    h.calls = calls;
    if (aRows) await h.loadNow('A');
    return h;
}

async function editA(h, content = 'A-after-fail') {
    h.Actions.updateEntry(1, item => { item.content = content; item.comment = content; });
    await h.Actions.flushBookSession('A', { waitForInflight: true });
    return h.byUid('A', 1)?.content;
}

// 一、名单失败矩阵：任何无效/失败的名单都不能当作缺书或空闲。
const badNames = {
    'HTTP 500': () => reply(500, {}),
    '网络异常': () => { throw new Error('names down'); },
    '坏 JSON': () => badJson(),
    '非数组': () => reply(200, { names: ['A', 'X'] }),
    '含非字符串项': () => reply(200, ['A', 42]),
    '含空字符串项': () => reply(200, ['A', '']),
    '含路径分隔符项': () => reply(200, ['A', 'X/Y']),
    '含重复项': () => reply(200, ['A', 'X', 'X']),
};
for (const [kind, make] of Object.entries(badNames)) {
    test(`名单失败（${kind}）：新建/改名/导入新名均零写入，原书保留且仍可编辑`, async () => {
        // 新建
        let h = await boot({ names: make });
        await h.Actions.actionCreateNew();
        assert.equal(h.posts.length, 0);
        assert.equal(h.disk.has('X'), false);
        assert.deepEqual(h.diskData('A'), { entries: { 1: entry(1, 'old', { kelaodeEntryId: 'TA1' }) } });
        assert.equal(h.state.currentBookName, 'A');
        assert.equal(h.Actions.isBookAlive('A'), true);
        assert.equal(h.EntryWrites.isReserved('X'), false);
        assert.ok(h.errors.some(m => m.includes('创建失败') && m.includes('无法确认名称是否可用')), JSON.stringify(h.errors));
        assert.equal(await editA(h), 'A-after-fail', '名单失败后原书仍可正常编辑落盘');

        // 改名
        h = await boot({ names: make });
        await h.Actions.actionRename();
        assert.equal(h.posts.length, 0);
        assert.equal(h.calls.delete.length, 0);
        assert.equal(h.disk.has('X'), false);
        assert.equal(h.byUid('A', 1).content, 'old');
        assert.equal(h.state.currentBookName, 'A');
        assert.equal(h.Actions.isBookAlive('A'), true);
        assert.equal(h.EntryWrites.isReserved('A'), false);
        assert.ok(h.errors.some(m => m.includes('无法确认目标名称是否可用')), JSON.stringify(h.errors));
        assert.equal(await editA(h), 'A-after-fail');

        // 导入新名
        h = await boot({ names: make });
        await h.Actions.actionHandleImport(fileOf());
        assert.equal(h.confirmed, 0, '名单失败时不能进入覆盖确认');
        assert.equal(h.posts.length, 0);
        assert.equal(h.disk.has('X'), false);
        assert.equal(h.state.currentBookName, 'A');
        assert.equal(h.Actions.isBookAlive('A'), true);
        assert.equal(h.EntryWrites.isReserved('X'), false);
        assert.ok(h.errors.some(m => m.includes('无法确认世界书是否存在')), JSON.stringify(h.errors));
    });
}

test('名单在缺书复核时再次失败/矛盾：不认作缺书、不写入', async () => {
    // 第一次名单说没有 X，重读仍是空壳，复核名单失败。
    let h = await boot({ names: (h, calls) => calls.names.length === 1 ? reply(200, ['A']) : reply(500, {}) });
    await h.Actions.actionCreateNew();
    assert.equal(h.posts.length, 0);
    assert.equal(h.disk.has('X'), false);
    assert.ok(h.errors.some(m => m.includes('names-http-500')), JSON.stringify(h.errors));

    // 第一次名单说没有 X，复核名单突然列出 X（空书刚出现）→ 矛盾，不认作缺书。
    h = await boot({
        names: (h, calls) => {
            if (calls.names.length === 1) {
                h.seed('X', []);
                return reply(200, ['A']);
            }
            return reply(200, [...h.disk.keys()]);
        },
    });
    await h.Actions.actionCreateNew();
    assert.equal(h.posts.length, 0);
    assert.equal(h.disk.has('X'), true);
    assert.deepEqual(h.diskData('X'), { entries: {} });
    assert.ok(h.errors.some(m => m.includes('names-conflict')), JSON.stringify(h.errors));
});

test('名单与重读矛盾：列出 X 但重读 404 → 拒绝；未列出 X 但重读有内容 → 拒绝', async () => {
    // 列出 X 但第二次 GET 明确 404。
    let h = await boot({ names: () => reply(200, ['A', 'X']) });
    const base = h.fetch;
    let xGets = 0;
    h.fetch = async (url, opts) => {
        if (String(url).endsWith('/worldinfo/get') && JSON.parse(opts.body).name === 'X' && ++xGets === 2) return reply(404, {});
        return base(url, opts);
    };
    await h.Actions.actionCreateNew();
    assert.equal(h.posts.length, 0);
    assert.equal(h.disk.has('X'), false);
    assert.ok(h.errors.some(m => m.includes('names-conflict')), JSON.stringify(h.errors));

    // 名单（第一次 GET 之后取）说没有 X；取名单期间另一页写入了真实内容 → 重读有内容但未列出 → 矛盾。
    let seeded = false;
    h = await boot({
        names: (h) => {
            const list = [...h.disk.keys()];
            if (!seeded) { seeded = true; h.seed('X', [entry(1, 'OTHER', { kelaodeEntryId: 'TX' })]); }
            return reply(200, list);
        },
    });
    await h.Actions.actionCreateNew();
    assert.equal(h.posts.length, 0);
    assert.equal(h.byUid('X', 1).content, 'OTHER', '抢占写入的内容保留');
    assert.ok(h.errors.some(m => m.includes('names-conflict')), JSON.stringify(h.errors));
});

// 二、目标抢占：读取等待期间同名书出现，无论空壳还是非空都按已存在拒绝。
for (const kind of ['非空', '真实空书']) {
    test(`目标抢占（读取期间出现${kind}）：新建/改名零写入，目标内容保留`, async () => {
        const rows = kind === '真实空书' ? [] : [entry(1, 'OTHER', { kelaodeEntryId: 'TX' })];
        for (const op of ['create', 'rename']) {
            const h = await boot();
            let seeded = false;
            h.beforeGet = async name => {
                if (name === 'X' && !seeded) { seeded = true; h.seed('X', rows); }
            };
            if (op === 'create') await h.Actions.actionCreateNew();
            else await h.Actions.actionRename();
            assert.equal(h.posts.length, 0, op);
            assert.equal(h.calls.delete.length, 0, op);
            assert.equal(h.disk.has('A'), true, op);
            assert.equal(h.byUid('A', 1).content, 'old', op);
            assert.deepEqual(h.diskData('X'), kind === '真实空书' ? { entries: {} } : { entries: { 1: entry(1, 'OTHER', { kelaodeEntryId: 'TX' }) } }, op);
            assert.equal(h.state.currentBookName, 'A', op);
            assert.equal(h.EntryWrites.isReserved('A'), false, op);
            assert.equal(h.EntryWrites.isReserved('X'), false, op);
        }
    });
}

// 三、真实空书：重名保护、确认覆盖也拒写、名单失败时不误删。
test('真实空书占名：新建/改名拒绝；导入即使确认覆盖也拒写；空书内容不变', async () => {
    const h = await boot({ seedX: [] });
    await h.Actions.actionCreateNew();
    assert.equal(h.posts.length, 0);
    assert.deepEqual(h.diskData('X'), { entries: {} });
    assert.ok(h.errors.some(m => m.includes('该名称已存在')), JSON.stringify(h.errors));

    await h.Actions.actionRename();
    assert.equal(h.posts.length, 0);
    assert.equal(h.calls.delete.length, 0);
    assert.equal(h.byUid('A', 1).content, 'old');
    assert.ok(h.warnings.some(m => m.includes('目标名称已存在')), JSON.stringify(h.warnings));

    // 取消覆盖：只确认不写。
    await h.Actions.actionHandleImport(fileOf());
    assert.equal(h.confirmed, 1);
    assert.equal(h.posts.length, 0);
    assert.deepEqual(h.diskData('X'), { entries: {} });

    // 确认覆盖：仍拒写，避免拿空壳当真实内容写回。
    h.Actions.confirmBookUpdate = async () => { h.confirmed += 1; return { confirmed: true, updateRegex: false }; };
    await h.Actions.actionHandleImport(fileOf());
    assert.equal(h.confirmed, 2);
    assert.equal(h.posts.length, 0, '确认后也不覆盖只读到空壳的目标');
    assert.deepEqual(h.diskData('X'), { entries: {} });
    assert.ok(h.warnings.some(m => m.includes('保护已有空书')), JSON.stringify(h.warnings));
});

test('真实空书：名单正常时可加载、可编辑落盘，也可显式删除；名单失败时加载只读、删除/改名取消且不标记删除', async () => {
    let failNames = false;
    const h = await boot({
        seedX: [],
        names: (h) => failNames ? reply(500, {}) : reply(200, [...h.disk.keys()]),
    });
    await h.loadNow('X');
    assert.equal(h.state.currentBookName, 'X');
    assert.equal(h.Actions.isBookAlive('X'), true);
    assert.equal(h.errors.some(m => m.includes('无法加载世界书')), false);
    // 名单失败：加载退回缓存只读（面板保留缓存展示），不标记删除、不授写权。
    failNames = true;
    const startWarn = h.warnings.length;
    await h.loadNow('X');
    assert.equal(h.Actions.isBookAlive('X'), true);
    assert.equal(h.disk.has('X'), true);
    assert.ok(h.warnings.slice(startWarn).some(m => m.includes('只显示缓存内容')), JSON.stringify(h.warnings.slice(startWarn)));
    const beforePosts = h.posts.length;
    assert.equal(h.Actions.updateEntry(0, item => { item.content = 'should-not-save'; }), false, '缓存只读，不授写权');
    await h.Actions.flushBookSession('X', { waitForInflight: true });
    assert.equal(h.posts.length, beforePosts);
    assert.deepEqual(h.diskData('X'), { entries: {} }, '名单失败时不写宿主文件，也不把空壳写进缓存');

    // 名单失败：删除取消，不删文件、不作废旧实例、释放预留。
    const del = await h.Actions.deleteBookWithBarrier('X');
    assert.equal(del.ok, false);
    assert.equal(del.stage, 'read');
    assert.equal(h.calls.delete.length, 0);
    assert.equal(h.disk.has('X'), true);
    assert.equal(h.Actions.isBookAlive('X'), true);
    assert.equal(h.EntryWrites.isReserved('X'), false);
    assert.deepEqual(h.diskData('X'), { entries: {} }, '空书内容原样保留');

    // 名单失败：改名取消。
    h.promptValue = 'Y';
    await h.Actions.actionRename();
    assert.equal(h.calls.edit.length, 0);
    assert.equal(h.calls.delete.length, 0);
    assert.equal(h.disk.has('X'), true);
    assert.equal(h.disk.has('Y'), false);
    assert.equal(h.Actions.isBookAlive('X'), true);

    // 名单恢复：真实空书可正常加载并新增条目落盘（空壳按存在处理）。
    failNames = false;
    await h.loadNow('X');
    assert.equal(h.state.currentBookName, 'X');
    assert.equal(h.Actions.isBookAlive('X'), true);
    assert.equal(h.errors.some(m => m.includes('无法加载世界书')), false);
    const added = await h.Actions.addNewEntry();
    assert.equal(added, true, '真实空书可正常新增条目：' + JSON.stringify(h.warnings) + JSON.stringify(h.errors));
    const created = h.byUid('X', 0);
    assert.ok(created, '真实空书写入的条目落盘：' + JSON.stringify(h.diskData('X')));
    assert.equal(created.comment, '新建条目');
    assert.equal(created.content, '');

    // 名单正常：显式删除才真正删除这本书。
    const removed = await h.Actions.deleteBookWithBarrier('X');
    assert.equal(removed.ok, true);
    assert.deepEqual(h.calls.delete, ['X']);
    assert.equal(h.disk.has('X'), false);
    assert.equal(h.Actions.isBookAlive('X'), false);
});

// 四、非法名别名：输入名会被宿主清洗/截断改写 → 入口尽早提示改名并停止（不静默更名、不写删、不动绑定）。
// io 层按清洗/截断后的文件名核对名单的防线仍然保留，下面直接调 io 验证。
test('非法名别名：a/b、超长截断名、保留名 con 在新建入口即被提示改名拒绝，零请求零写入、目标不变', async () => {
    // 清洗别名 a/b -> ab.json -> stem ab。已有空书 ab 原样保留。
    let h = await boot({ seedX: null });
    h.seed('ab', []);
    h.promptValue = 'a/b';
    h.calls.get.length = 0;
    h.calls.names.length = 0;
    await h.Actions.actionCreateNew();
    assert.equal(h.posts.length, 0);
    assert.equal(h.calls.get.length, 0, '入口就停止，不再读宿主');
    assert.equal(h.calls.names.length, 0);
    assert.deepEqual(h.diskData('ab'), { entries: {} });
    assert.equal(h.disk.has('a/b'), false);
    assert.deepEqual(h.errors, [], '提示改名而不是报错');
    assert.ok(h.warnings.some(m => m.includes('a/b') && m.includes('ab') && m.includes('请改用不会被改写的名称')), JSON.stringify(h.warnings));
    assert.equal(h.state.currentBookName, 'A');
    assert.equal(h.EntryWrites.isReserved('a/b'), false);
    assert.equal(h.EntryWrites.isReserved('ab'), false);

    // 255 字节截断：长名尾部被截掉后与已有空书同名。
    const stem = 'a'.repeat(250);
    const longName = stem + '.jsonX';
    h = await boot();
    h.seed(stem, []);
    h.promptValue = longName;
    h.calls.get.length = 0;
    h.calls.names.length = 0;
    await h.Actions.actionCreateNew();
    assert.equal(h.posts.length, 0);
    assert.equal(h.calls.get.length, 0);
    assert.equal(h.calls.names.length, 0);
    assert.deepEqual(h.diskData(stem), { entries: {} });
    assert.equal(h.disk.has(longName), false);
    assert.deepEqual(h.errors, []);
    assert.ok(h.warnings.some(m => m.includes('请改用不会被改写的名称')), JSON.stringify(h.warnings));

    // Windows 保留名清洗后为空文件名：同样入口拦下。
    h = await boot();
    h.promptValue = 'con';
    h.calls.get.length = 0;
    h.calls.names.length = 0;
    await h.Actions.actionCreateNew();
    assert.equal(h.posts.length, 0);
    assert.equal(h.calls.get.length, 0);
    assert.equal(h.calls.names.length, 0, '无法核实文件名时不依赖名单');
    assert.ok(h.warnings.some(m => m.includes('con') && m.includes('请改用不会被改写的名称')), JSON.stringify(h.warnings));
});

test('io 层文件名对齐仍生效：a/b 命中既有空书 ab 的 emptyShell；截断名命中；con 无法核实直接 error', async () => {
    // 清洗别名 a/b -> ab.json -> stem ab，名单含 ab → 空壳按存在返回。
    let h = await boot({ seedX: null });
    h.seed('ab', []);
    let r = await h.modules.io.readBookFromDiskResult('a/b', { syncCache: false });
    assert.equal(r.status, 'ok');
    assert.equal(r.emptyShell, true);
    assert.deepEqual(r.data, { entries: {} });

    // 截断名：a*250 + '.jsonX' -> a*250 + '.json'，stem 命中既有空书。
    const stem = 'a'.repeat(250);
    const longName = stem + '.jsonX';
    h = await boot();
    h.seed(stem, []);
    r = await h.modules.io.readBookFromDiskResult(longName, { syncCache: false });
    assert.equal(r.status, 'ok');
    assert.equal(r.emptyShell, true);

    // con 清洗后为空文件名，无法用名单证明存在或缺失 → error，不当作缺书。
    h = await boot();
    r = await h.modules.io.readBookFromDiskResult('con', { syncCache: false });
    assert.equal(r.status, 'error');
    assert.equal(r.error, 'names-unverifiable-name');
    assert.equal(h.calls.names.length, 0);
});

test('合法名称不被误伤：中文、全角冒号、空格、emoji、带 .json 后缀的书名都能正常新建', async () => {
    for (const name of ['普通中文书名', '夜市：一楼主', '带 空格 的书', '书📚名', 'book.v2']) {
        const h = await boot();
        h.promptValue = name;
        await h.Actions.actionCreateNew();
        assert.equal(h.posts.length, 1, name + ' 应正常创建：' + JSON.stringify({ warnings: h.warnings, errors: h.errors }));
        assert.equal(h.disk.has(name), true, name);
        assert.equal(h.state.currentBookName, name, name);
        assert.deepEqual(h.errors, [], name);
    }
});

// 五、写后未落盘：edit 返回 200 但文件没有真正写下去，不能报成功。
test('写后未落盘（新建）：明确失败、不认领、不占预留，不自动重放', async () => {
    const h = await boot();
    h.afterPost = async name => { if (name === 'X') h.deleteBook('X'); };
    await h.Actions.actionCreateNew();
    assert.equal(h.posts.length, 1);
    assert.deepEqual(h.calls.edit, ['X']);
    assert.equal(h.disk.has('X'), false);
    assert.equal(h.state.currentBookName, 'A');
    assert.equal(h.Actions.isBookAlive('A'), true);
    assert.equal(h.EntryWrites.isReserved('X'), false);
    assert.ok(h.errors.some(m => m.includes('创建失败') && m.includes('写入后读不到')), JSON.stringify(h.errors));
    assert.equal(h.notifications.some(item => item.name === 'X'), false);
    assert.equal(h.byUid('A', 1).content, 'old');
    // 之后的普通加载/核对不补发、不重放。
    await h.loadNow('A');
    await tick(5);
    assert.equal(h.posts.length, 1);
    assert.equal(h.disk.has('X'), false);
});

test('写后未落盘（改名）：保留旧书、不删旧、释放预留，不自动重放', async () => {
    const h = await boot();
    h.afterPost = async name => { if (name === 'X') h.deleteBook('X'); };
    await h.Actions.actionRename();
    assert.equal(h.posts.length, 1);
    assert.deepEqual(h.calls.edit, ['X']);
    assert.equal(h.calls.delete.length, 0);
    assert.equal(h.disk.has('X'), false);
    assert.equal(h.disk.has('A'), true);
    assert.equal(h.byUid('A', 1).content, 'old');
    assert.equal(h.state.currentBookName, 'A');
    assert.equal(h.Actions.isBookAlive('A'), true);
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.ok(h.errors.some(m => m.includes('重命名失败')), JSON.stringify(h.errors));
    await h.loadNow('A');
    await tick(5);
    assert.equal(h.posts.length, 1);
    assert.equal(h.calls.delete.length, 0);
    assert.equal(h.byUid('A', 1).content, 'old');
});

test('写后未落盘（导入新名）：保留未确认提示、不报成功、不自动重放', async () => {
    const h = await boot();
    h.afterPost = async name => { if (name === 'X') h.deleteBook('X'); };
    await h.Actions.actionHandleImport(fileOf());
    assert.equal(h.posts.length, 1);
    assert.deepEqual(h.calls.edit, ['X']);
    assert.equal(h.disk.has('X'), false);
    assert.equal(h.state.currentBookName, 'A');
    assert.equal(h.Actions.isBookAlive('A'), true);
    assert.ok(h.warnings.some(m => m.includes('导入结果未确认')), JSON.stringify(h.warnings));
    assert.equal(h.notifications.some(item => item.name === 'X'), false);
    assert.equal(h.byUid('A', 1).content, 'old');
    await h.loadNow('A');
    await tick(5);
    assert.equal(h.posts.length, 1);
    assert.equal(h.disk.has('X'), false);
});

test('新建请求未落盘且结果未知：明确失败、零残留', async () => {
    const h = await boot();
    h.beforePost = async name => name === 'X' ? 'unknown-not-applied' : undefined;
    await h.Actions.actionCreateNew();
    assert.equal(h.posts.length, 1);
    assert.equal(h.disk.has('X'), false);
    assert.equal(h.EntryWrites.isReserved('X'), false);
    assert.ok(h.errors.some(m => m.includes('创建失败') && m.includes('新建请求结果未知')), JSON.stringify(h.errors));
    assert.equal(h.notifications.some(item => item.name === 'X'), false);
});

// 六、名单确认存在、但只读到空壳：不能当作本次新建/改名写入的成果来认领。
test('旧空壳不被认领为新建成果：回包未知且核对读失败 → 待核对保留；名单确认存在仍不认领、不通知、不自动重放', async () => {
    const h = await boot();
    h.beforePost = async name => name === 'X' ? 'unknown-applied' : undefined;
    h.failGet = name => name === 'X' && h.posts.length > 0;
    await h.Actions.actionCreateNew();
    assert.equal(h.posts.length, 1);
    assert.deepEqual(h.diskData('X'), { entries: {} });
    assert.equal(h.EntryWrites.isReserved('X'), true);
    assert.equal(h.notifications.some(item => item.name === 'X'), false);
    assert.equal(h.state.currentBookName, 'A');

    h.failGet = null;
    const first = await h.Actions.reconcilePendingCreate('X');
    assert.equal(first.ok, false);
    assert.equal(first.stage, 'unknown');
    assert.equal(h.EntryWrites.isReserved('X'), true, '名单确认存在但只读到空壳，不认领也不释放');
    assert.equal(h.notifications.some(item => item.name === 'X'), false);
    assert.equal(h.posts.length, 1);

    await h.loadNow('X');
    assert.equal(h.EntryWrites.isReserved('X'), true, '重载核对仍不认领');
    assert.equal(h.notifications.some(item => item.name === 'X'), false);
    assert.equal(h.posts.length, 1);
    assert.deepEqual(h.diskData('X'), { entries: {} });
});

test('旧空壳不被认领为空书改名的新副本：待核对保留、旧书与副本都在、不删旧、不通知、不重放', async () => {
    const h = await boot({ aRows: [] });
    h.beforePost = async name => name === 'X' ? 'unknown-applied' : undefined;
    h.failGet = name => name === 'X' && h.posts.length > 0;
    await h.Actions.actionRename();
    assert.equal(h.posts.length, 1);
    assert.equal(h.calls.delete.length, 0);
    assert.equal(h.disk.has('A'), true);
    assert.deepEqual(h.diskData('X'), { entries: {} });
    assert.equal(h.notifications.some(item => item.name === 'X'), false);
    assert.equal(h.state.currentBookName, 'A');

    h.failGet = null;
    const first = await h.Actions.reconcilePendingNewCopy('X');
    assert.equal(first.ok, false);
    assert.equal(first.stage, 'unknown');
    assert.equal(h.calls.delete.length, 0);
    assert.equal(h.notifications.some(item => item.name === 'X'), false);
    assert.equal(h.posts.length, 1);

    await h.loadNow('A');
    assert.equal(h.calls.delete.length, 0, '重开旧书核对仍不删旧');
    assert.equal(h.notifications.some(item => item.name === 'X'), false);
    assert.equal(h.posts.length, 1);
    assert.equal(h.disk.has('A'), true);
    assert.deepEqual(h.diskData('X'), { entries: {} });
});

test('真实空书正常改名（名单正常）：新副本与旧书都为空时仍按读回核对完成，只删旧、不重放', async () => {
    const h = await boot({ aRows: [] });
    await h.Actions.actionRename();
    assert.equal(h.posts.length, 1);
    assert.deepEqual(h.calls.edit, ['X']);
    assert.deepEqual(h.calls.delete, ['A']);
    assert.equal(h.disk.has('A'), false);
    assert.deepEqual(h.diskData('X'), { entries: {} });
    assert.equal(h.Actions.isBookAlive('A'), false);
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.equal(h.errors.some(m => m.includes('重命名失败')), false, JSON.stringify(h.errors));
});

// 七、请求数：普通非空书不增加 names 请求；真实 404 路径保留；GET 失败不查名单。
test('普通非空书：加载与保存只走 GET/edit，不请求 names', async () => {
    const h = await boot();
    h.calls.get.length = 0;
    h.calls.names.length = 0;
    await h.loadNow('A');
    assert.equal(h.calls.names.length, 0);
    assert.equal(h.calls.get.length, 1);
    h.Actions.updateEntry(1, item => { item.content = 'edited'; item.comment = 'edited'; });
    await h.Actions.flushBookSession('A', { waitForInflight: true });
    assert.equal(h.calls.names.length, 0);
    assert.equal(h.byUid('A', 1).content, 'edited');
    assert.equal(h.posts.length, 1);
});

test('真实 404 宿主：非空书改名全程不请求 names；GET 500 读取失败也不请求 names', async () => {
    let h = await boot({ mode: '404' });
    h.calls.names.length = 0;
    await h.Actions.actionRename();
    assert.equal(h.calls.names.length, 0, '404 缺书与非空读写都不查名单');
    assert.equal(h.posts.length, 1);
    assert.equal(h.byUid('X', 1).content, 'old');
    assert.equal(h.disk.has('A'), false);

    h = await boot();
    h.failGet = name => name === 'X';
    h.calls.names.length = 0;
    await h.Actions.actionCreateNew();
    assert.equal(h.calls.names.length, 0, 'GET 明确失败不查名单');
    assert.equal(h.posts.length, 0);
    assert.ok(h.errors.some(m => m.includes('创建失败')), JSON.stringify(h.errors));
});

// 八、首次核对就成功读到空壳（不额外注入 GET 失败）：另一页先建了同名空书、本页写入未送达 → 不认领、不通知、不删旧、不改绑。
test('首次核对即为空壳：新建未送达且另一页已建同名空书 → 保留待核对、不通知成功、手动重试不重发', async () => {
    const h = await boot();
    h.beforePost = async name => {
        if (name !== 'X') return undefined;
        h.seed('X', []); // 另一页先建了同名空书；本页 edit 在送达前断开
        return 'unknown-not-applied';
    };
    const before = h.gets.length;
    await h.Actions.actionCreateNew();
    assert.equal(h.posts.length, 1);
    assert.deepEqual(h.calls.edit, ['X']);
    assert.deepEqual(h.diskData('X'), { entries: {} }, '盘面只有另一页的空书');
    assert.ok(h.gets.length > before, '首次核对确实读了 GET');
    assert.equal(h.notifications.some(item => item.name === 'X'), false, '不能认领别页空书并通知成功');
    assert.equal(h.toasts.some(item => item.level === 'success' && String(item.message).includes('新建成功')), false);
    assert.equal(h.state.currentBookName, 'A');
    assert.equal(h.Actions.isBookAlive('A'), true);
    assert.deepEqual(h.errors, [], '未确认不是明确失败');
    assert.ok(h.warnings.some(m => m.includes('新建结果未确认')), JSON.stringify(h.warnings));
    assert.equal(h.EntryWrites.isReserved('X'), true, '结果未知保留预留与待核对');
    assert.equal(h.EntryWrites.isReserved('A'), false);

    // 用户再次点新建：只做只读核对，名单确认存在但只读到空壳 → 仍不认领、不重发。
    await h.Actions.actionCreateNew();
    assert.equal(h.posts.length, 1, '不自动重发 edit');
    assert.equal(h.EntryWrites.isReserved('X'), true);
    assert.equal(h.notifications.some(item => item.name === 'X'), false);
    assert.ok(h.warnings.some(m => m.includes('该名称的新建结果仍未确认')), JSON.stringify(h.warnings));
    assert.equal(h.state.currentBookName, 'A', '不偷切到别页的空书');

    // 重载核对同样不认领，预留与待核对保留，不重放。
    await h.loadNow('X');
    assert.equal(h.notifications.some(item => item.name === 'X'), false);
    assert.equal(h.posts.length, 1);
    assert.equal(h.EntryWrites.isReserved('X'), true);
    assert.deepEqual(h.diskData('X'), { entries: {} });
});

test('首次核对即为空壳：API 层新建直接核对也返回待核对而不是成功', async () => {
    const h = await boot();
    h.beforePost = async name => {
        if (name !== 'X') return undefined;
        h.seed('X', []);
        return 'unknown-not-applied';
    };
    const result = await h.modules.api.API.createWorldbook('X');
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.created, null);
    assert.equal(result.pending, true);
    assert.equal(result.posted, 'unknown');
    assert.match(String(result.error), /空壳/);
    assert.equal(h.posts.length, 1);
    assert.deepEqual(h.diskData('X'), { entries: {} });
});

test('首次核对即为空壳：空书改名未送达且另一页已建同名空书 → 不认领、不删旧、不改绑、不通知、不重放', async () => {
    const h = await boot({ aRows: [] });
    h.context.chatMetadata.world_info = 'A';
    h.beforePost = async name => {
        if (name !== 'X') return undefined;
        h.seed('X', []); // 另一页先建了同名空书；本页 edit 在送达前断开
        return 'unknown-not-applied';
    };
    const before = h.gets.length;
    await h.Actions.actionRename();
    assert.equal(h.posts.length, 1);
    assert.deepEqual(h.calls.edit, ['X']);
    assert.deepEqual(h.calls.delete, [], '不得删旧书');
    assert.ok(h.gets.length > before, '首次核对确实读了 GET');
    assert.equal(h.disk.has('A'), true, '原书保留');
    assert.deepEqual(h.diskData('X'), { entries: {} }, '别页的空书原样保留，未被改写');
    assert.equal(h.context.chatMetadata.world_info, 'A', '不得迁移绑定');
    assert.equal(h.notifications.some(item => item.name === 'X'), false, '不能认领并通知成功');
    assert.equal(h.state.currentBookName, 'A');
    assert.equal(h.Actions.isBookAlive('A'), true);
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.ok(h.errors.some(m => m.includes('重命名失败') && m.includes('空壳')), JSON.stringify(h.errors));
    assert.equal(h.disk.has('Y'), false);

    // 之后再核对/重载原书：只读，不续删旧书、不重发 edit、不通知。
    await h.loadNow('A');
    await tick(5);
    assert.equal(h.posts.length, 1, '不自动重发 edit');
    assert.deepEqual(h.calls.delete, [], '不删旧书');
    assert.equal(h.disk.has('A'), true);
    assert.equal(h.notifications.some(item => item.name === 'X'), false);
    assert.equal(h.context.chatMetadata.world_info, 'A');
});

test('首次核对即为空壳：API 层空书改名直接核对报告未认领、旧书仍在', async () => {
    const h = await boot({ aRows: [] });
    h.beforePost = async name => {
        if (name !== 'X') return undefined;
        h.seed('X', []);
        return 'unknown-not-applied';
    };
    const report = await h.modules.api.API.renameWorldbook('A', 'X', { baseline: { entries: {} }, valid: () => true });
    assert.equal(report.ok, false, JSON.stringify(report));
    assert.equal(report.stage, 'write-new');
    assert.equal(report.newExists, true);
    assert.equal(report.newOwned, false, '不认领别页空书');
    assert.equal(report.oldDeleted, false);
    assert.equal(report.oldExists, true);
    assert.equal(report.stages.writeNew, 'unknown');
    assert.equal(h.posts.length, 1);
    assert.equal(h.disk.has('A'), true);
    assert.deepEqual(h.diskData('X'), { entries: {} });
    assert.match(String(report.error), /空壳/);
});

test('非空书改名回包未知但已落盘：按内容核对仍可认领（不误伤正常恢复），只删旧一次、通知一次', async () => {
    const h = await boot();
    h.context.chatMetadata.world_info = 'A';
    h.beforePost = async name => name === 'X' ? 'unknown-applied' : undefined;
    await h.Actions.actionRename();
    assert.equal(h.posts.length, 1);
    assert.deepEqual(h.calls.edit, ['X']);
    assert.deepEqual(h.calls.delete, ['A']);
    assert.equal(h.disk.has('A'), false);
    assert.equal(h.byUid('X', 1).content, 'old');
    assert.equal(h.context.chatMetadata.world_info, 'X');
    assert.equal(h.notifications.filter(item => item.name === 'X').length, 1, '确认后只通知一次');
    assert.equal(h.errors.some(m => m.includes('重命名失败')), false, JSON.stringify(h.errors));
    assert.equal(h.state.currentBookName, 'X');
    assert.equal(h.EntryWrites.isReserved('A'), false);
    assert.equal(h.EntryWrites.isReserved('X'), false);
});

test('空书导入结果未知且另一页已建同名空书：不认领、不通知成功、保留未确认、不重放', async () => {
    const h = await boot();
    const emptyFile = { name: 'empty.json', async text() { return JSON.stringify({ entries: {} }); } };
    h.beforePost = async name => {
        if (name !== 'X') return undefined;
        h.seed('X', []); // 另一页先建了同名空书；本页导入在送达前断开
        return 'unknown-not-applied';
    };
    await h.Actions.actionHandleImport(emptyFile);
    assert.equal(h.posts.length, 1);
    assert.deepEqual(h.calls.edit, ['X']);
    assert.deepEqual(h.diskData('X'), { entries: {} });
    assert.equal(h.notifications.some(item => item.name === 'X'), false, '不能认领并通知成功');
    assert.equal(h.toasts.some(item => item.level === 'success' && String(item.message).includes('导入成功')), false);
    assert.equal(h.state.currentBookName, 'A');
    assert.equal(h.Actions.isBookAlive('A'), true);
    assert.equal(h.byUid('A', 1).content, 'old');
    assert.deepEqual(h.errors, [], JSON.stringify(h.errors));
    assert.ok(h.warnings.some(m => m.includes('导入结果未确认')), JSON.stringify(h.warnings));
    // 之后的普通加载/核对不重放、不补发成功通知。
    await h.loadNow('A');
    await tick(5);
    assert.equal(h.posts.length, 1);
    assert.equal(h.notifications.some(item => item.name === 'X'), false);
    assert.deepEqual(h.diskData('X'), { entries: {} });
});
