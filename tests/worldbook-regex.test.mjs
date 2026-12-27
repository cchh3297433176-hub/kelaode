import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';

// Production scripts are browser ES modules; load without changing the repo's packaging.
const coreSource = await readFile(new URL('../worldbook-regex-core.js', import.meta.url), 'utf8');
const core = await import(`data:text/javascript;base64,${Buffer.from(coreSource).toString('base64')}`);
const rule = (extra = {}) => core.normalizeRegex({ id: 'r1', scriptName: '状态栏', findRegex: '/<status>([\\s\\S]*?)<\/status>/g', replaceString: '<div>$1</div>', ...extra });

test('worldbook JSON round trip retains regex options and unrelated extensions', () => {
    const original = { entries: { 0: { uid: 0, content: '世界观' } }, extensions: { other: { value: 7 } }, custom: 'preserve' };
    const regex = rule({ placement: [1, 2, 5], promptOnly: true, minDepth: 2, maxDepth: 5, trimStrings: ['abc'], runOnEdit: false, substituteRegex: 2 });
    const stored = core.writeBundle(original, [regex]);
    const imported = core.importWorldbook(JSON.parse(JSON.stringify(stored)));
    assert.deepEqual(core.readBundle(imported), [regex]);
    assert.deepEqual(imported.extensions.other, { value: 7 });
    assert.equal(imported.custom, 'preserve');
    assert.equal(original.extensions[core.BUNDLE_KEY], undefined);
});

test('native and helper imports preserve enabled state, placement and destinations', () => {
    const [native] = core.parseRegexImport({ regexes: [rule({ disabled: true, markdownOnly: false, placement: [3, 6] })] });
    assert.equal(native.disabled, true);
    assert.deepEqual(native.placement, [3, 6]);
    const [helper] = core.parseRegexImport({ script_name: 'helper', find_regex: '/foo/g', replace_string: '$1', enabled: false,
        source: { ai_output: true, world_info: true }, destination: { display: false, prompt: true }, min_depth: 3 });
    assert.equal(helper.disabled, true);
    assert.equal(helper.markdownOnly, false);
    assert.equal(helper.promptOnly, true);
    assert.equal(helper.minDepth, 3);
    assert.deepEqual(helper.placement, [2, 5]);
});

test('runtime reconciliation removes only owned copies, preserves ordinary ids and order', () => {
    const ordinary = { id: 'ordinary', scriptName: '用户正则' };
    const old = core.runtimeCopies('旧世界', [rule()]);
    const fresh = core.runtimeCopies('新世界', [rule(), rule({ id: 'r2', disabled: true })]);
    const replaced = core.replaceManaged([ordinary, ...old], fresh);
    assert.equal(replaced[0], ordinary);
    assert.equal(replaced.length, 3);
    assert.equal(replaced[1][core.OWNER_KEY].book, '新世界');
    assert.equal(replaced[2].disabled, true);
    assert.equal(new Set(replaced.map(x => x.id)).size, 3);
    assert.deepEqual(core.replaceManaged(replaced, []), [ordinary]);
});

test('invalid files fail before overwrite, old entry-only books remain compatible', () => {
    assert.throws(() => core.normalizeRegex({ findRegex: '/[/g' }));
    assert.throws(() => core.importWorldbook({ entries: {}, extensions: { [core.BUNDLE_KEY]: { version: 99, regexes: [] } } }));
    assert.throws(() => core.importWorldbook([{ uid: 0 }, { uid: 0 }]));
    assert.deepEqual(core.importWorldbook([{ uid: 0, content: 'a' }]), { entries: { 0: { uid: 0, content: 'a' } } });
    assert.deepEqual(core.readBundle({ entries: {} }), []);
});

async function runtime() {
    const state = { globals: ['A'], character: { primary: 'A', additional: ['A'] }, chat: 'A', metadata: {}, books: {
        A: core.writeBundle({ entries: {} }, [rule()]), B: core.writeBundle({ entries: {} }, [rule({ id: 'r2' })]),
    }, settings: { regex: [{ id: 'user', scriptName: 'untouched' }, ...core.runtimeCopies('stale', [rule()])] }, persona: {}, waits: {} };
    const context = vm.createContext({ console, structuredClone, crypto, setTimeout, clearTimeout, queueMicrotask,
        fetch: async (_url, { body }) => {
            const { name, data } = JSON.parse(body);
            state.books[name] = data;
            return { ok: true };
        },
        document: { getElementById: () => null, querySelectorAll: () => [] }, toastr: { error() {} } });
    const coreModule = new vm.SourceTextModule(coreSource, { context });
    const ctx = { get chatMetadata() { return state.metadata; }, getRequestHeaders: () => ({}), saveWorldInfo: async (name, book) => { state.books[name] = structuredClone(book); }, loadWorldInfo: async name => { if (state.waits[name]) await state.waits[name]; return state.books[name]; } };
    const bindings = {
        '../../../extensions.js': { getContext: () => ctx, extension_settings: state.settings },
        '../../../../script.js': { eventSource: { on() {}, async emit() {} }, event_types: {}, updateMessageBlock() {} },
        '../../../world-info.js': { worldInfoCache: new Map(), world_names: Object.keys(state.books) },
        '../../../power-user.js': { power_user: state.persona },
        '../../regex/engine.js': { SCRIPT_TYPES: { GLOBAL: 'global', SCOPED: 'scoped', PRESET: 'preset' }, getScriptsByType: () => state.settings.regex, saveScriptsByType() {}, getCurrentPresetAPI() {}, getCurrentPresetName() {} },
        './api.js': { API: { getAllBookNames: async () => Object.keys(state.books), getGlobalBindings: async () => state.globals, getCharBindings: async () => state.character, getChatBinding: async () => state.chat } },
        './state.js': { STATE: {} },
        './worldbook-io.js': {
            writeBookChecked: async (name, data) => { state.books[name] = structuredClone(data); return true; },
            readBookFromDisk: async name => (state.books[name] ? structuredClone(state.books[name]) : null),
            readBookFromDiskResult: async name => (state.books[name]
                ? { status: 'ok', data: structuredClone(state.books[name]), error: null }
                : { status: 'missing', data: null, error: null }),
        },
    };
    const modules = new Map();
    for (const [name, exports] of Object.entries(bindings)) modules.set(name, new vm.SyntheticModule(Object.keys(exports), function () {
        for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
    }, { context }));
    const readModule = async name => new vm.SourceTextModule(await readFile(new URL(`../${name}`, import.meta.url), 'utf8'), { context });
    const identityModule = await readModule('worldbook-identity.js');
    const chatModule = await readModule('worldbook-chat.js');
    const queueModule = await readModule('worldbook-write-queue.js');
    const sharedWriteModule = await readModule('worldbook-shared-write.js');
    const module = await readModule('worldbook-regex.js');
    await identityModule.link(() => {});
    await identityModule.evaluate();
    await chatModule.link(specifier => {
        if (specifier === './worldbook-identity.js') return identityModule;
        throw new Error('Missing fixture module ' + specifier);
    });
    await chatModule.evaluate();
    await queueModule.link(() => {});
    await queueModule.evaluate();
    await sharedWriteModule.link(() => {});
    await sharedWriteModule.evaluate();
    sharedWriteModule.namespace.installSharedWriteHooks({
        captureBookDialog: (kind, name) => ({ book: name, kind }),
        prepareBookForEdit: async ticket => structuredClone(state.books[ticket.book]),
        bookTicketCurrent: () => true,
        updateExtensionBook: async (name, update, options = {}) => {
            if (!state.books[name]) throw new Error('世界书不存在');
            const next = update(structuredClone(state.books[name]), { ticket: options.ticket });
            state.books[name] = structuredClone(next);
            return structuredClone(next);
        },
    });
    modules.set('./worldbook-regex-core.js', coreModule);
    modules.set('./worldbook-chat.js', chatModule);
    modules.set('./worldbook-identity.js', identityModule);
    modules.set('./worldbook-write-queue.js', queueModule);
    modules.set('./worldbook-shared-write.js', sharedWriteModule);
    await module.link(specifier => modules.get(specifier));
    await module.evaluate();
    return { state, sync: module.namespace.synchronize, bind: module.namespace.bindGeneratedRegexes, listTargets: module.namespace.listBindingTargets };
}

test('multiple binding sources load a book once; character/chat switches clear stale copies', async () => {
    const { state, sync } = await runtime();
    await sync();
    assert.equal(state.settings.regex.length, 2);
    assert.equal(state.settings.regex[1][core.OWNER_KEY].book, 'A');
    state.globals = []; state.character = { primary: null, additional: [] }; state.chat = 'B';
    await sync();
    assert.equal(state.settings.regex.length, 2);
    assert.equal(state.settings.regex[1][core.OWNER_KEY].book, 'B');
    state.chat = null; await sync();
    assert.equal(state.settings.regex.length, 1);
    assert.equal(state.settings.regex[0].id, 'user');
});

test('late reads from previous chat never overwrite the new chat, concurrent user edits survive', async () => {
    const { state, sync } = await runtime();
    let release;
    state.waits.A = new Promise(resolve => { release = resolve; });
    const oldSync = sync();
    await new Promise(resolve => setImmediate(resolve));
    state.globals = ['B']; state.character = { primary: null, additional: [] }; state.chat = null;
    await sync();
    state.settings.regex.push({ id: 'added-during-sync' });
    release(); await oldSync;
    assert.equal(state.settings.regex.find(core.isManaged)[core.OWNER_KEY].book, 'B');
    assert.ok(state.settings.regex.some(x => x.id === 'added-during-sync'));
});

test('failed book load removes old runtime copies without deleting ordinary rules', async () => {
    const { state, sync } = await runtime();
    await sync(); state.globals = ['missing']; state.character = { primary: null, additional: [] }; state.chat = null;
    await assert.rejects(sync(), /无法读取/);
    assert.equal(state.settings.regex.length, 1);
    assert.equal(state.settings.regex[0].id, 'user');
});

test('a missing book before a healthy book does not suppress the latter’s filters', async () => {
    const { state, sync } = await runtime();
    state.globals = ['missing', 'B'];
    state.character = { primary: null, additional: [] };
    state.chat = null;
    await assert.rejects(sync(), /无法读取/);
    assert.deepEqual(Array.from(state.settings.regex.filter(core.isManaged), rule => rule[core.OWNER_KEY].book), ['B']);
});

test('persona book participates in reconciliation', async () => {
    const { state, sync } = await runtime();
    state.persona.persona_description_lorebook = 'B'; await sync();
    assert.equal(state.settings.regex.filter(core.isManaged).length, 2);
});

test('legacy unbound quick participation is respected, but neither pause field removes bound regexes', async () => {
    const { state, sync } = await runtime();
    state.metadata = { kelaode_worldbook_controls: [{ name: 'A', enabled: false }, { name: 'B', enabled: true }] };
    await sync();
    assert.deepEqual(Array.from(state.settings.regex.filter(core.isManaged), rule => rule[core.OWNER_KEY].book), ['A', 'B']);
    state.metadata.kelaode_worldbook_controls = [
        { name: 'A', enabled: false, injectionEnabled: true },
        { name: 'B', enabled: true, injectionEnabled: false },
    ];
    await sync();
    assert.deepEqual(Array.from(state.settings.regex.filter(core.isManaged), rule => rule[core.OWNER_KEY].book), ['A', 'B']);
    state.metadata.kelaode_worldbook_controls = [
        { name: 'A', injectionEnabled: false },
        { name: 'B', injectionEnabled: true },
    ];
    await sync();
    assert.deepEqual(Array.from(state.settings.regex.filter(core.isManaged), rule => rule[core.OWNER_KEY].book), ['A']);
    state.metadata = {};
    await sync();
    assert.deepEqual(Array.from(state.settings.regex.filter(core.isManaged), rule => rule[core.OWNER_KEY].book), ['A']);
});

test('same-chat refresh failure retains still-bound send/display rules', async () => {
    const { state, sync } = await runtime();
    await sync();
    const bound = state.settings.regex.find(core.isManaged);
    delete state.books.A;
    await assert.rejects(sync(), /无法读取/);
    assert.equal(state.settings.regex.find(core.isManaged), bound);
    state.metadata = {};
    await assert.rejects(sync(), /无法读取/);
    assert.equal(state.settings.regex.find(core.isManaged), undefined);
});

test('pausing linkage clears runtime copies while preserving portable originals', async () => {
    const { state, sync } = await runtime();
    await sync();
    state.settings.kelaode_worldbook_regex_enabled = false;
    await sync();
    assert.equal(state.settings.regex.length, 1);
    assert.equal(core.readBundle(state.books.A).length, 1);
    state.settings.kelaode_worldbook_regex_enabled = true;
    await sync();
    assert.equal(state.settings.regex.length, 2);
});


test('generator binding appends display and send rules atomically without enabling the book', async () => {
    const { state, bind, listTargets } = await runtime();
    state.globals = ['A']; state.character = { primary: 'A', additional: [] }; state.chat = null;
    const target = await listTargets();
    assert.deepEqual(Array.from(target.all), ['A', 'B']);
    assert.equal(target.primary, 'A');
    assert.deepEqual(Object.keys(target).sort(), ['all', 'global', 'primary']);
    const before = core.readBundle(state.books.B).length;
    await bind('B', [{ script_name: '生成状态栏', find_regex: '/foo/g', replace_string: '<div>foo</div>',
        source: { ai_output: true }, destination: { display: true, prompt: false } },
        { script_name: '发送过滤', find_regex: '/foo/g', replace_string: '', min_depth: 3,
            source: { ai_output: true }, destination: { display: false, prompt: true } }]);
    const saved = core.readBundle(state.books.B);
    assert.equal(saved.length, before + 2);
    assert.equal(saved.at(-1).promptOnly, true);
    assert.equal(saved.at(-1).minDepth, 3);
    assert.equal(saved.at(-2).markdownOnly, true);
    assert.deepEqual(state.globals, ['A']);
    assert.equal(state.settings.regex.filter(core.isManaged).every(x => x[core.OWNER_KEY].book === 'A'), true);
    await assert.rejects(bind('missing', [rule()]), /目标世界书已删除/);
    const count = saved.length;
    await assert.rejects(bind('B', [rule(), { find_regex: '/[/g' }]));
    assert.equal(core.readBundle(state.books.B).length, count);
});
