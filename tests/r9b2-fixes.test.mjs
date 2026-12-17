// R9-B1.2：序白复审所列三组反例与两个顺手项。
// 先落失败测试，再按组修；全部使用真实 actions/session/writer + 内存宿主。
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { createSessionHarness, entry, tick } from './session-harness.mjs';
import { BookSession } from '../worldbook-session.js';
import { applySessionWrites, buildSessionPatch, verifySessionPatch } from '../worldbook-session-writer.js';
import {
    ENTRY_TAG, ENTRY_TAGS_KEY, captureTarget, entryFingerprint, freshTag, indexBook,
    parseUid, planEntryDiff, readEntryTags,
} from '../worldbook-identity.js';

// 真实 api.js 的写盘入口：与 r6-write-chain 同一套 vm 沙箱。
const apiSource = readFileSync('api.js', 'utf8')
    .replace(/^import .+;\n/gm, '')
    .replace(/^export /gm, '');

function makeApi(diskInit = {}) {
    const disk = JSON.parse(JSON.stringify(diskInit));
    const writes = [];
    const sample = {
        console, structuredClone: value => structuredClone(value),
        ENTRY_TAG, ENTRY_TAGS_KEY, entryFingerprint, freshTag, planEntryDiff, readEntryTags, parseUid,
        getContext: () => ({
            getRequestHeaders: () => ({}),
            loadWorldInfo: async name => (name in disk ? JSON.parse(JSON.stringify(disk[name])) : null),
            characters: [], characterId: 0,
            updateWorldInfoList: async () => {},
        }),
        getCharaFilename: () => 'a.png',
        world_info: { charLore: [] },
        world_names: Object.keys(disk),
        selected_world_info: [],
        worldInfoCache: { set() {}, delete() {} },
        CONFIG: { settingsKey: 'k' },
        STATE: {},
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        readBookFromDisk: async name => (name in disk ? JSON.parse(JSON.stringify(disk[name])) : null),
        writeBookChecked: async (name, data) => {
            writes.push({ name, data: JSON.parse(JSON.stringify(data)) });
            disk[name] = JSON.parse(JSON.stringify(data));
            return true;
        },
        stableStringify: value => JSON.stringify(value),
        forgetBook: name => { delete disk[name]; },
        event_types: {}, eventSource: { on() {} },
        AbortSignal, performance,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
        document: { getElementById: () => null, createElement: () => ({ style: {}, classList: { toggle() {} } }), body: { appendChild() {} } },
        toastr: { error() {}, warning() {}, success() {} },
    };
    vm.createContext(sample);
    vm.runInContext(`${apiSource}\n;globalThis.__api = API;`, sample);
    return { api: sample.__api, disk, writes };
}

const tagged = (uid, content, tag, extra = {}) => entry(uid, content, { kelaodeEntryId: tag, ...extra });

async function open(rows, extra = {}) {
    const h = createSessionHarness();
    h.seed('A', rows, extra);
    h.seed('B', [entry(1, 'B-1')]);
    await h.loadNow('A');
    const a = h.Actions;
    return {
        h, a,
        save: () => a.flushPendingSave({ waitForInflight: true }),
        drafts: () => a.conflictsState(),
    };
}

// ---------------- 1 · 单页补标后，已打开的弹窗不能丢掉这次保存 ----------------

test('B1.2-1a 自然防抖：首笔补标核实后，旧弹窗保存正文成功且不重复补标', async () => {
    const { h, a, drafts } = await open([entry(1, 'old'), entry(2, 'two')]);
    a.updateEntry(1, e => { e.comment = 'new name'; });
    const token = h.EntryWrites.capture();
    const evidence = a.captureEntryEvidence(1, token);
    assert.ok(token && evidence, '弹窗打开时能冻结目标证据');
    assert.equal(evidence.tag, '');

    await tick(1750); // 等第一轮自动保存核实首次补标
    assert.equal(a.sessionFor('A').state, 'clean');
    assert.equal(h.EntryWrites.stillOwned(token), true, '没有重绘，旧弹窗凭据仍有效');
    assert.equal(h.posts.length, 1);
    const firstTag = h.byUid('A', 1).kelaodeEntryId;
    assert.equal(typeof firstTag, 'string');

    assert.equal(a.applyEntryDraft(token, 1, { content: 'body2' }, evidence), true);
    await tick(1750);
    const disk = h.byUid('A', 1);
    assert.deepEqual(
        [disk.comment, disk.content, disk.kelaodeEntryId, h.posts.length, drafts().length],
        ['new name', 'body2', firstTag, 2, 0],
    );
    assert.equal(h.posts[1].data.entries['1'].kelaodeEntryId, firstTag, '第二笔不另补标');
});

test('B1.2-1b 本页补标后弹窗改关键词：标记不变、无额外补标请求', async () => {
    const { h, a, save, drafts } = await open([entry(1, 'old'), entry(2, 'two')]);
    a.updateEntry(1, e => { e.comment = 'new name'; });
    const token = h.EntryWrites.capture();
    const evidence = a.captureEntryEvidence(1, token);
    await save();
    const firstTag = h.byUid('A', 1).kelaodeEntryId;
    assert.equal(typeof firstTag, 'string');

    assert.equal(a.applyEntryDraft(token, 1, { key: ['k1', 'k2'] }, evidence), true);
    await save();
    const disk = h.byUid('A', 1);
    assert.deepEqual(
        [disk.key, disk.comment, disk.kelaodeEntryId, h.posts.length, drafts().length],
        [['k1', 'k2'], 'new name', firstTag, 2, 0],
    );
});

test('B1.2-1c 本页补 T 后外页换成 X：旧弹窗不能借 T 写入', async () => {
    const { h, a, save, drafts } = await open([entry(1, 'old'), entry(2, 'two')]);
    a.updateEntry(1, e => { e.comment = 'new name'; });
    const token = h.EntryWrites.capture();
    const evidence = a.captureEntryEvidence(1, token);
    await save();
    assert.equal(typeof h.byUid('A', 1).kelaodeEntryId, 'string');

    h.setDiskEntry('A', 1, { content: 'REPLACED', kelaodeEntryId: 'X' });
    const posts = h.posts.length;
    assert.equal(a.applyEntryDraft(token, 1, { content: 'POPUP' }, evidence), true);
    await save();
    const disk = h.byUid('A', 1);
    assert.deepEqual([disk.content, disk.kelaodeEntryId, h.posts.length, disk.kelaodeEntryId], [
        'REPLACED', 'X', posts, 'X',
    ]);
    assert.equal(drafts().find(item => Number(item.uid) === 1)?.reason, 'stale-target');
});

test('B1.2-1d 本页补 T 后出现重复标记：旧弹窗按 ambiguous 拒写', async () => {
    const { h, a, save, drafts } = await open([entry(1, 'old'), entry(2, 'two')]);
    a.updateEntry(1, e => { e.comment = 'new name'; });
    const token = h.EntryWrites.capture();
    const evidence = a.captureEntryEvidence(1, token);
    await save();
    const firstTag = h.byUid('A', 1).kelaodeEntryId;

    h.setDiskEntry('A', 2, { kelaodeEntryId: firstTag });
    const posts = h.posts.length;
    assert.equal(a.applyEntryDraft(token, 1, { content: 'POPUP' }, evidence), true);
    await save();
    assert.equal(h.posts.length, posts);
    assert.equal(h.byUid('A', 1).content, 'old');
    assert.equal(drafts().find(item => Number(item.uid) === 1)?.reason, 'ambiguous');
});

test('B1.2-1e 会话重绘致旧 token 失效：弹窗保存返回 false，不假成功', async () => {
    const { h, a, save } = await open([entry(1, 'old'), entry(2, 'two')]);
    a.updateEntry(1, e => { e.comment = 'new name'; });
    const token = h.EntryWrites.capture();
    const evidence = a.captureEntryEvidence(1, token);
    await save();
    assert.equal(typeof h.byUid('A', 1).kelaodeEntryId, 'string');

    // 另一条产生冲突，触发整表重绘并换掉旧凭据
    h.setDiskEntry('A', 2, { order: 9 });
    a.updateEntry(2, e => { e.order = 20; });
    await save();
    assert.equal(h.EntryWrites.stillOwned(token), false);
    const posts = h.posts.length;
    assert.equal(a.applyEntryDraft(token, 1, { content: 'POPUP' }, evidence), false);
    await save();
    assert.equal(h.posts.length, posts);
    assert.equal(h.byUid('A', 1).content, 'old');
});

test('B1.2-1f 已有 T：弹窗先提交再 flush 正常；在途时提交也能随后落盘', async () => {
    const { h, a, save, drafts } = await open([tagged(1, 'one', 'T', { order: 0 }), entry(2, 'two')]);
    const token = h.EntryWrites.capture();
    const evidence = a.captureEntryEvidence(1, token);
    assert.equal(evidence.tag, 'T');
    assert.equal(a.applyEntryDraft(token, 1, { content: 'body2' }, evidence), true);
    await save();
    assert.deepEqual([h.byUid('A', 1).content, h.byUid('A', 1).kelaodeEntryId, drafts().length], ['body2', 'T', 0]);

    const gate = h.deferred();
    h.beforePost = async (name, data, index) => {
        if (name === 'A' && index === 2) await gate.promise;
    };
    a.updateEntry(1, e => { e.order = 42; });
    const pending = save();
    await tick(10);
    const token2 = h.EntryWrites.capture();
    const evidence2 = a.captureEntryEvidence(1, token2);
    assert.equal(a.applyEntryDraft(token2, 1, { content: 'body3' }, evidence2), true);
    gate.resolve();
    await pending;
    h.beforePost = null;
    await save();
    assert.deepEqual(
        [h.byUid('A', 1).content, h.byUid('A', 1).order, h.byUid('A', 1).kelaodeEntryId, drafts().length],
        ['body3', 42, 'T', 0],
    );
    assert.equal(h.posts.length, 3);
});

test('B1.2-1g 丢响应未核对时旧弹窗仍可提交，随后的权威恢复确认补标并落盘正文', async () => {
    const { h, a, save, drafts } = await open([entry(1, 'old'), entry(2, 'two')]);
    const token = h.EntryWrites.capture();
    const evidence = a.captureEntryEvidence(1, token);
    assert.equal(evidence.tag, '');
    h.failPost = () => 'unknown-applied';
    a.updateEntry(1, e => { e.comment = 'new name'; });
    await save();
    h.failPost = null;
    assert.equal(a.sessionFor('A').state, 'unverified');
    assert.equal(typeof h.byUid('A', 1).kelaodeEntryId, 'string');
    assert.equal(h.EntryWrites.stillOwned(token), true, '未重绘，弹窗凭据仍有效');

    // 用户没先重载，直接在仍打开的弹窗里保存正文；随后 flush 先核对上一笔再写这一笔
    assert.equal(a.applyEntryDraft(token, 1, { content: 'body2' }, evidence), true);
    await save();
    assert.equal(a.sessionFor('A').state, 'clean');
    const firstTag = h.byUid('A', 1).kelaodeEntryId;
    const disk = h.byUid('A', 1);
    assert.deepEqual(
        [disk.comment, disk.content, disk.kelaodeEntryId, h.posts.length, drafts().length],
        ['new name', 'body2', firstTag, 2, 0],
    );
});

// ---------------- 2 · 类型开关的字段缺失证据 ----------------

test('B1.2-2a 唯一 T 无外改：类型开关两字段一次写入，selective 不再报 conflict', async () => {
    const { h, a, save, drafts } = await open([tagged(1, 'old', 'T')]);
    a.updateEntry(1, e => { e.constant = true; e.selective = false; });
    await save();
    const disk = h.byUid('A', 1);
    assert.deepEqual(
        [disk.constant, disk.selective, h.posts.length, drafts().length, a.sessionFor('A').intentCount()],
        [true, false, 1, 0, 0],
    );
});

test('B1.2-2b 双无标首笔 unknown-not-applied：两字段按整条原值判未写，flush 后同标落盘', async () => {
    const { h, a, save, drafts } = await open([entry(1, 'old')]);
    h.failPost = () => 'unknown-not-applied';
    a.updateEntry(1, e => { e.constant = true; e.selective = false; });
    await save();
    h.failPost = null;
    assert.equal(h.posts.length, 1);
    assert.equal(a.sessionFor('A').state, 'unverified');
    assert.equal(Object.hasOwn(h.byUid('A', 1), 'selective'), false, '首笔没有落盘');

    await save();
    const disk = h.byUid('A', 1);
    assert.deepEqual(
        [disk.constant, disk.selective, h.posts.length, drafts().length, a.sessionFor('A').intentCount()],
        [true, false, 2, 0, 0],
    );
    assert.equal(typeof disk.kelaodeEntryId, 'string');
    assert.equal(h.posts[1].data.entries['1'].kelaodeEntryId, disk.kelaodeEntryId, '两字段与同一个新标一同落盘');
});

test('B1.2-2c 原始 selective 缺失、乙换正文并写 null：拒写且草稿区分缺失与 null', async () => {
    const { h, a, save, drafts } = await open([tagged(1, 'old', 'T')]);
    h.setDiskEntry('A', 1, { content: 'X', selective: null });
    a.updateEntry(1, e => { e.selective = true; });
    await save();
    assert.equal(h.posts.length, 0);
    const draft = drafts().find(item => Number(item.uid) === 1 && item.field === 'selective');
    assert.ok(draft);
    assert.equal(draft.originPresent, false);
    assert.equal(draft.origin, null);
    assert.equal(draft.diskPresent, true);
    assert.equal(draft.disk, null);
    assert.equal(draft.reason, 'conflict');
});

test('B1.2-2d 起点已有 false / null：原值存在性保留，两字段正常写入', async () => {
    for (const original of [false, null]) {
        const { h, a, save, drafts } = await open([tagged(1, 'old', 'T', { constant: true, selective: original })]);
        a.updateEntry(1, e => { e.constant = false; e.selective = true; });
        await save();
        const disk = h.byUid('A', 1);
        assert.deepEqual(
            [disk.constant, disk.selective, drafts().length, h.posts.length],
            [false, true, 0, 1],
            `起点 selective=${String(original)}`,
        );
    }
});

test('B1.2-2e setIntent 不把缺失字段补成默认值写进 origin', () => {
    const s = new BookSession('A');
    s.observe({ entries: { '1': { uid: 1, content: 'one', order: 0 } } }, s.beginRead());
    const originEntry = { uid: 1, content: 'one', order: 0 };
    s.setIntent(1, 'selective', true, { originEntry, originPresent: false });
    s.setIntent(1, 'depth', 9, { originEntry, originPresent: false });
    assert.equal(Object.hasOwn(s.originOf(1), 'selective'), false);
    assert.equal(Object.hasOwn(s.originOf(1), 'depth'), false);
    assert.equal(s.getIntent(1, 'selective').originValue, undefined);
    assert.equal(s.getIntent(1, 'depth').originValue, undefined);
});

test('B1.2-2f 双无标且无外改：类型开关两字段与同一个新标一次写入', async () => {
    const { h, a, save, drafts } = await open([entry(1, 'old')]);
    a.updateEntry(1, e => { e.constant = true; e.selective = false; });
    await save();
    const disk = h.byUid('A', 1);
    assert.deepEqual(
        [disk.constant, disk.selective, typeof disk.kelaodeEntryId, h.posts.length, drafts().length],
        [true, false, 'string', 1, 0],
    );
    assert.deepEqual(h.posts[0].data.entries['1'].selective, false);
});

// ---------------- 3 · UID 判定与最终写入一致 ----------------

test('B1.2-3a 安装时保留别名键造成的歧义：旧行拒写，重载后可写', async () => {
    const h = createSessionHarness();
    const a = h.Actions;
    h.seed('B', [entry(1, 'B-1')]);
    h.nativeWrite('A', {
        entries: {
            '1': { uid: 1, key: ['k'], comment: 'one', content: 'one', order: 0, disable: false, kelaodeEntryId: 'T' },
            '01': { uid: 1, key: ['k'], comment: 'alias', content: 'alias', order: 0, disable: false, kelaodeEntryId: 'X' },
        },
    });
    await h.loadNow('A');
    assert.equal(a.sessionFor('A').displayedEvidence.get(1)?.ambiguous, true, '安装行要保留完整歧义结论');

    // 乙移除别名，不重载：旧行仍按安装时的歧义证据拒写
    h.nativeWrite('A', {
        entries: {
            '1': { uid: 1, key: ['k'], comment: 'one', content: 'one', order: 0, disable: false, kelaodeEntryId: 'T' },
        },
    });
    const posts = h.posts.length;
    a.updateEntry(1, e => { e.order = 42; });
    await a.flushPendingSave({ waitForInflight: true });
    assert.equal(h.posts.length, posts);
    assert.equal(h.byUid('A', 1).order, 0);
    assert.equal(a.conflictsState().find(item => Number(item.uid) === 1)?.reason, 'ambiguous');

    // 主动重载干净数据后正常编辑
    await h.loadNow('A');
    a.updateEntry(1, e => { e.order = 42; });
    await a.flushPendingSave({ waitForInflight: true });
    assert.equal(h.posts.length, posts + 1);
    assert.equal(h.byUid('A', 1).order, 42);
});

test('B1.2-3b 显式异常 uid 不参与索引；合法数字串与安全整数可用，缺 uid 回退规范键', () => {
    for (const raw of [true, [1], '01', null, '', 1.5, -1, Number.MAX_SAFE_INTEGER + 1, ' 1', '1e2']) {
        const index = indexBook({ entries: { '1': { uid: raw, content: 'one', order: 0, kelaodeEntryId: 'T' } } });
        assert.equal(captureTarget(index, 1).present, false, `${JSON.stringify(raw)} 不应成为 uid1`);
        assert.equal(index.anomalies.some(item => item.kind === 'bad-uid'), true, `${JSON.stringify(raw)} 记 bad-uid`);
    }
    const text = indexBook({ entries: { '1': { uid: '1', content: 'one', kelaodeEntryId: 'T' } } });
    assert.equal(captureTarget(text, 1).present, true, '合法规范数字串可用');
    const missing = indexBook({ entries: { '1': { content: 'one', kelaodeEntryId: 'T' } } });
    assert.equal(captureTarget(missing, 1).present, true, '真正缺 uid 时回退规范键');
    assert.equal(missing.entries.get(1).snapshot,
        captureTarget(indexBook({ entries: { '1': { uid: 1, content: 'one', kelaodeEntryId: 'T' } } }), 1).snapshot);
    const aliasMissing = indexBook({ entries: { '01': { content: 'one' } } });
    assert.equal(captureTarget(aliasMissing, 1).present, false, '非规范键不能回退');
});

test('B1.2-3c 写入器与受检解析一致：合法缺 uid 按规范键写入，异常 uid 拒写', () => {
    const missing = { entries: { '1': { order: 0, kelaodeEntryId: 'T' } } };
    const next = applySessionWrites(missing, new Map([[1, { order: 42 }]]), new Map([[1, '1']]));
    assert.equal(next.entries['1'].order, 42);
    assert.equal(Object.hasOwn(next.entries['1'], 'uid'), false, '不补写 uid');

    for (const bad of [true, [1], '01']) {
        const disk = { entries: { '1': { uid: bad, order: 0 } } };
        const after = applySessionWrites(disk, new Map([[1, { order: 42 }]]), new Map([[1, '1']]));
        assert.equal(after.entries['1'].order, 0, `${JSON.stringify(bad)} 不能借规范键写入`);
    }
});

test('B1.2-3d 同批异常目标拒写、合法 UID 仍结算（writer）', () => {
    const s = new BookSession('A');
    const data = { entries: {
        '1': { uid: true, content: 'bad', order: 0 },
        '2': { uid: 2, content: 'two', order: 0 },
    } };
    s.observe(data, s.beginRead());
    s.setIntent(2, 'order', 7);
    const batch = s.beginBatch();
    const plan = buildSessionPatch(data, batch);
    assert.equal(plan.writes.has(1), false);
    assert.equal(plan.writes.get(2)?.order, 7);
    assert.equal(plan.keys.get(2), '2');
});

test('B1.2-3e 真实 API：合法缺 uid 按规范键写入且不补写 uid，异常数据 0 edit 有拒绝', async () => {
    const missing = { A: { entries: { '1': { order: 0, kelaodeEntryId: 'T' } } } };
    const { api, disk, writes } = makeApi(missing);
    const before = [{ uid: 1, order: 0, kelaodeEntryId: 'T' }];
    const after = [{ uid: 1, order: 42, kelaodeEntryId: 'T' }];
    const result = await api.saveEntryDiff('A', before, after);
    assert.equal(result.changed, 1);
    assert.deepEqual([...result.changedUids], [1]);
    assert.equal(disk.A.entries['1'].order, 42);
    assert.equal(Object.hasOwn(disk.A.entries['1'], 'uid'), false, '不补写无关字段');
    assert.equal(writes.length, 1);

    for (const bad of [true, [1], '01', 'oops']) {
        const weird = { A: { entries: { '1': { uid: bad, order: 0, kelaodeEntryId: 'T' } } } };
        const apiCase = makeApi(weird);
        const out = await apiCase.api.saveEntryDiff('A',
            [{ uid: 1, order: 0, kelaodeEntryId: 'T' }],
            [{ uid: 1, order: 42, kelaodeEntryId: 'T' }]);
        assert.equal(out.changed, 0, `${JSON.stringify(bad)}: 0 edit`);
        assert.deepEqual(apiCase.disk, weird, `${JSON.stringify(bad)}: 原始 JSON 不变`);
        assert.equal(apiCase.writes.length, 0);
        assert.ok(out.conflicts.length > 0, `${JSON.stringify(bad)}: 有明确拒绝`);
    }
});

test('B1.2-3f 真实 API：同批异常目标拒绝、合法 UID 照常写入', async () => {
    const weird = { A: { entries: {
        '1': { uid: 'oops', order: 0, kelaodeEntryId: 'T' },
        '2': { uid: 2, order: 0, kelaodeEntryId: 'U' },
    } } };
    const { api, disk } = makeApi(weird);
    const before = [
        { uid: 1, order: 0, kelaodeEntryId: 'T' },
        { uid: 2, order: 0, kelaodeEntryId: 'U' },
    ];
    const after = [
        { uid: 1, order: 42, kelaodeEntryId: 'T' },
        { uid: 2, order: 7, kelaodeEntryId: 'U' },
    ];
    const result = await api.saveEntryDiff('A', before, after);
    assert.deepEqual([...result.changedUids], [2]);
    assert.equal(disk.A.entries['2'].order, 7);
    assert.equal(disk.A.entries['1'].uid, 'oops');
    assert.equal(disk.A.entries['1'].order, 0);
    assert.equal(result.conflicts.some(item => Number(item.uid) === 1), true);
});

// ---------------- 两个顺手项 ----------------

test('B1.2-顺手1 updater 改嵌套字段后因 uid 被拒：原行与观测都不变', async () => {
    const { h, a, save } = await open([
        tagged(1, 'one', 'T', { extensions: { v: { n: 1 } } }),
        entry(2, 'two'),
    ]);
    const beforeRows = structuredClone(h.state.entries);
    const observedBefore = structuredClone(a.sessionFor('A').observed.get(1));
    const applied = a.updateEntry(1, item => {
        item.extensions.v.n = 2;
        item.uid = 2;
    });
    assert.equal(applied, false);
    assert.deepEqual(h.state.entries, beforeRows);
    assert.deepEqual(a.sessionFor('A').observed.get(1), observedBefore);
    await save();
    assert.equal(h.posts.length, 0);
    assert.equal(a.sessionFor('A').intentCount(), 0);
});

test('B1.2-顺手2 写回执缺预期身份证据时保稿拒绝，不凭字段相等确认', () => {
    const receipts = [{ uid: 2, field: 'comment', kind: 'write', value: 'B' }];
    const disk = { entries: { '2': { uid: 2, key: ['k'], comment: 'B', content: 'body2', order: 2, depth: 4, position: 1, disable: false } } };
    const noExpect = verifySessionPatch(disk, receipts, null);
    assert.equal(noExpect[0].kind, 'reject');
    assert.equal(noExpect[0].reason, 'missing-expectation');
    const empty = verifySessionPatch(disk, receipts, new Map());
    assert.equal(empty[0].kind, 'reject');
    assert.equal(empty[0].reason, 'missing-expectation');
    // 明确给出「双无标」证据的旧路径仍按字段确认（A4 恢复）
    const expected = new Map([[2, { tag: '', tagged: false, originTag: '' }]]);
    const ok = verifySessionPatch(disk, receipts, expected);
    assert.equal(ok[0].kind, 'confirmed');
});

test('B1.2-顺手2b 未确认恢复缺预期证据时拒绝保稿，不凭相等值确认', () => {
    const s = new BookSession('A');
    s.observe({ entries: { '2': { uid: 2, comment: 'c2', content: 'body2', order: 2 } } }, s.beginRead());
    s.setIntent(2, 'comment', 'B');
    const batch = s.beginBatch(); // 故意不 noteBatchPlan：缺预期身份证据
    s.markUnverified(batch, 'network-timeout', {
        receipts: [{ uid: 2, field: 'comment', kind: 'write', value: 'B' }], posted: true,
    });
    const result = s.reconcileUnverified({ entries: { '2': { uid: 2, comment: 'B', content: 'body2', order: 2 } } });
    const draft = s.conflicts.list().at(-1);
    assert.equal(result.resolved, true);
    assert.equal(draft?.reason, 'missing-expectation');
    assert.equal(s.getIntent(2, 'comment'), null);
    assert.equal(s.state, 'clean');
});
