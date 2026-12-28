// R9-B2：renameWorldbook 的真实结果报告（不吞错、写新失败不删旧、删前复核旧书、删旧失败保留副本）。
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { ENTRY_TAG, entryFingerprint, freshTag, parseUid, planEntryDiff } from '../worldbook-identity.js';

function loadApi(disk, hooks = {}) {
    const source = readFileSync('api.js', 'utf8')
        .replace(/^import .+;\r?\n/gm, '')
        .replace(/^export /gm, '')
        // 沙箱里没有动态 import：写新书的受检写入改走沙箱桩，布局联动 no-op
        .replace("const { saveBookChecked } = await import('./worldbook-regex.js');",
            'const saveBookChecked = async (n, d) => writeBookChecked(n, d);')
        .replace(/const \[\{ relinkLayoutBook \}, \{ persistLayoutRelink \}\] = await Promise\.all\(\[\s*import\('\.\/layout-store\.js'\), import\('\.\/layout-runtime\.js'\),\s*\]\);/,
            "const relinkLayoutBook = s => s; const persistLayoutRelink = async () => {};");
    const sample = {
        console, structuredClone: v => structuredClone(v),
        ENTRY_TAG, entryFingerprint, freshTag, parseUid, planEntryDiff,
        getContext: () => ({
            getRequestHeaders: () => ({}), loadWorldInfo: async () => null,
            characters: [], characterId: 0, chatId: 'chat-1', chatMetadata: {},
            saveSettingsDebounced() {}, saveMetadataDebounced() {}, updateWorldInfoList: async () => {},
        }),
        getCharaFilename: () => 'a.png', world_info: { charLore: [] }, world_names: Object.keys(disk), selected_world_info: [],
        CONFIG: {}, STATE: {}, logger: { info() {}, warn() {}, error() {}, debug() {} },
        readBookFromDisk: async name => (name in disk ? JSON.parse(JSON.stringify(disk[name])) : null),
        readBookFromDiskResult: async name => (name in disk
            ? { status: 'ok', data: JSON.parse(JSON.stringify(disk[name])), error: null }
            : { status: 'missing', data: null, error: null }),
        writeBookChecked: async (name, data) => {
            if (hooks.write) return hooks.write(name, data, disk);
            disk[name] = JSON.parse(JSON.stringify(data));
            return true;
        },
        stableStringify: value => JSON.stringify(value), forgetBook: () => {},
        event_types: {}, eventSource: { on() {} }, AbortSignal, performance,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
        document: { getElementById: () => null, createElement: () => ({ style: {}, classList: { toggle() {} }, remove() {} }), body: { appendChild() {} } },
        toastr: { error() {}, warning() {}, success() {} },
    };
    vm.createContext(sample);
    vm.runInContext(`${source}\n;globalThis.__api = API;`, sample);
    // saveBookChecked 是 renameWorldbook 动态 import 的；沙箱里改成走 hooks 的写桩
    sample.saveBookChecked = sample.writeBookChecked;
    return sample;
}

test('B2-API：改名写新失败 → 不删旧，报告 oldExists=true newExists=false', async () => {
    const disk = { A: { entries: { 1: { uid: 1, content: 'a' } } } };
    const sample = loadApi(disk, { write: async () => { throw new Error('HTTP 500'); } });
    sample.writeBookChecked = async () => { throw new Error('HTTP 500'); };
    const result = await sample.__api.renameWorldbook('A', 'X');
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'write-new');
    assert.equal(result.oldExists, true);
    assert.equal(result.newExists, false);
    assert.ok(disk.A, '旧书保留');
    assert.equal(disk.X, undefined);
});

test('B2-API：改名删前旧书被外部改动 → 不删旧，报告两名都在', async () => {
    const disk = { A: { entries: { 1: { uid: 1, content: 'a' } } } };
    const sample = loadApi(disk, {
        write: async (name, data, d) => {
            d[name] = JSON.parse(JSON.stringify(data));
            d.A.entries['1'].content = 'external';
            return true;
        },
    });
    const result = await sample.__api.renameWorldbook('A', 'X');
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'delete-old');
    assert.equal(result.oldExists, true);
    assert.equal(result.newExists, true);
    assert.equal(disk.A.entries['1'].content, 'external', '旧书未被删');
    assert.ok(disk.X, '新副本保留');
});

test('B2-API：改名删旧失败 → 保留副本，报告两名都在', async () => {
    const disk = { A: { entries: { 1: { uid: 1, content: 'a' } } } };
    const sample = loadApi(disk, { write: async (name, data, d) => { d[name] = JSON.parse(JSON.stringify(data)); return true; } });
    sample.__api.deleteWorldbook = async () => { throw new Error('删除世界书失败（HTTP 500）'); };
    const result = await sample.__api.renameWorldbook('A', 'X');
    assert.equal(result.ok, false);
    assert.equal(result.stage, 'delete-old');
    assert.equal(result.oldExists, true);
    assert.equal(result.newExists, true);
    assert.ok(disk.A, '旧书还在');
    assert.ok(disk.X, '副本保留，不自动删');
});

test('B2-API：改名成功 → 新书可用、旧名删除', async () => {
    const disk = { A: { entries: { 1: { uid: 1, content: 'a', kelaodeEntryId: 'T1' } } } };
    const sample = loadApi(disk);
    sample.__api.deleteWorldbook = async name => { delete disk[name]; };
    const result = await sample.__api.renameWorldbook('A', 'X');
    assert.equal(result.ok, true);
    assert.equal(disk.A, undefined);
    assert.equal(disk.X.entries['1'].content, 'a');
});
