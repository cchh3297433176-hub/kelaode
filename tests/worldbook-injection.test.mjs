import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../worldbook-chat.js', import.meta.url), 'utf8');
const context = vm.createContext({ crypto });
const identity = new vm.SourceTextModule(await readFile(new URL('../worldbook-identity.js', import.meta.url), 'utf8'), { context });
const module = new vm.SourceTextModule(source, { context });
await identity.link(() => {});
await identity.evaluate();
await module.link(specifier => {
    if (specifier === './worldbook-identity.js') return identity;
    throw new Error('Missing fixture module ' + specifier);
});
await module.evaluate();
const { effectiveWorldbookNames, regexWorldbookNames, writeBookControl, getBookControl, snapshotEntryDisabled, captureSnapshotState } = module.namespace;
const key = 'kelaode_worldbook_controls';
const list = values => Array.from(values);
const names = ['主书', '旧常用', '新常用'];

test('whole book injection pause keeps bindings, regex, quick snapshots and per-entry group overrides intact', () => {
    const entry = { uid: 2, comment: 'retain settings', disable: false };
    const saved = { fingerprint: captureSnapshotState(entry, true).fingerprint, disabled: true };
    const metadata = { [key]: [{ name: '主书', snapshot: 'existing', groupStates: { 2: saved } }], unrelated: 1 };
    let saves = 0;
    const chat = { chatId: 'one', chatMetadata: metadata, saveMetadataDebounced() { saves++; } };
    const bound = ['主书'];
    writeBookControl(chat, 'one', '主书', { injectionEnabled: false });
    assert.deepEqual(list(effectiveWorldbookNames(bound, metadata, names)), []);
    assert.deepEqual(list(regexWorldbookNames(bound, metadata, names)), bound);
    writeBookControl(chat, 'one', '主书', { injectionEnabled: true });
    const restored = getBookControl(metadata, '主书');
    assert.equal(restored.snapshot, 'existing');
    assert.equal(snapshotEntryDisabled(undefined, entry, restored.groupStates), true);
    assert.deepEqual(list(effectiveWorldbookNames(bound, metadata, names)), bound);
    assert.deepEqual(list(regexWorldbookNames(bound, metadata, names)), bound);
    assert.equal(entry.disable, false);
    assert.equal(metadata.unrelated, 1);
    assert.equal(saves, 2);
    assert.throws(() => writeBookControl(chat, 'two', '主书', { injectionEnabled: true }), /聊天已切换/);
});

test('legacy metadata preferences are read without mutation; only legacy-on preserves an unbound regex', () => {
    const bound = ['主书'];
    const metadata = { [key]: [
        { name: '主书', enabled: false },
        { name: '旧常用', enabled: true, injectionEnabled: false },
        { name: '新常用', injectionEnabled: true },
        { name: '已删除', enabled: true, injectionEnabled: true },
    ] };
    const before = structuredClone(metadata);
    assert.deepEqual(list(effectiveWorldbookNames(bound, metadata, names)), ['新常用']);
    assert.deepEqual(list(regexWorldbookNames(bound, metadata, names)), ['主书', '旧常用']);
    assert.deepEqual(metadata, before);
    assert.deepEqual(list(effectiveWorldbookNames(bound, {}, names)), bound);
    assert.deepEqual(list(regexWorldbookNames(bound, {}, names)), bound);
});
