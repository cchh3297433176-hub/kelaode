// R9-B3 real-ESM harness: production browser modules are loaded from their original sources.
// Only SillyTavern host modules and I/O endpoints are replaced; imports stay real and linked by ESM.
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMiniDom } from './r9b3-dom.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
const clone = value => (value === undefined ? undefined : structuredClone(value));

export function entry(uid, content, extra = {}) {
    return {
        uid, content, constant: false, disable: false, comment: content, key: [],
        order: 0, position: 1, ...extra,
    };
}

export function createRealHarness() {
    const document = createMiniDom();
    const panel = document.createElement('div');
    panel.id = 'enhanced-wb-panel-v6';
    panel.isConnectedOverride = true;
    document.body.append(panel);
    const storage = new Map();
    const disk = new Map();
    const cache = new Map();
    const gets = [];
    const posts = [];
    const notifications = [];
    const cacheWrites = [];
    const warnings = [];
    const errors = [];
    const toasts = [];
    const lockViolations = [];
    const eventListeners = new Map();
    const hostWorldNames = [];
    const hostWorldInfo = { charLore: [] };
    const selectedWorldInfo = [];
    const extensionSettings = { WorldbookEditor_Metadata: {}, regex: [] };
    const powerUser = {};
    const context = {
        characterId: 0, groupId: null, chatId: 'chat-1', chatMetadata: {},
        extensionSettings, characters: [], chat: [],
        loadWorldInfo: async name => (disk.has(name) ? clone(disk.get(name)) : null),
        updateWorldInfoList: async () => {},
        getRequestHeaders: () => ({}),
        saveMetadataDebounced() {},
        saveSettingsDebounced() {},
    };
    const noop = () => {};
    const toastr = {
        error(message) { errors.push(message); toasts.push({ level: 'error', message }); },
        warning(message) { warnings.push(message); toasts.push({ level: 'warning', message }); },
        success(message) { toasts.push({ level: 'success', message }); },
        info(message) { toasts.push({ level: 'info', message }); },
    };
    const h = {
        document, disk, cache, gets, posts, notifications, cacheWrites, warnings, errors, toasts,
        panel,
        lockViolations, context, extensionSettings, hostWorldNames, hostWorldInfo,
        beforeGet: null, afterGet: null, failGet: null, getStatus: null,
        beforePost: null, afterPost: null, failPost: null, allowPostCreate: false,
        promptValue: 'X',
        entry,
        tick,
        deferred() {
            let resolve;
            const promise = new Promise(r => { resolve = r; });
            return { promise, resolve };
        },
        seed(name, entries, extra = {}) {
            const rows = Array.isArray(entries)
                ? Object.fromEntries(entries.map(item => [String(item.uid), clone(item)]))
                : clone(entries || {});
            disk.set(name, { ...clone(extra), entries: rows });
            if (!hostWorldNames.includes(name)) hostWorldNames.push(name);
            return disk.get(name);
        },
        setBook(name, data) {
            disk.set(name, clone(data));
            if (!hostWorldNames.includes(name)) hostWorldNames.push(name);
        },
        deleteBook(name) {
            disk.delete(name);
            const at = hostWorldNames.indexOf(name);
            if (at >= 0) hostWorldNames.splice(at, 1);
        },
        diskData(name) { return disk.has(name) ? clone(disk.get(name)) : null; },
        diskEntries(name) {
            const data = disk.get(name);
            if (!data) return null;
            return Object.entries(data.entries || {}).map(([, item]) => clone(item));
        },
        byUid(name, uid) {
            return (h.diskEntries(name) || []).find(item => Number(item.uid) === Number(uid)) || null;
        },
        setDiskEntry(name, uid, patch) {
            const data = clone(h.diskData(name));
            const key = Object.keys(data.entries || {}).find(k => Number(data.entries[k]?.uid ?? k) === Number(uid)) ?? String(uid);
            data.entries[key] = { ...(data.entries[key] || { uid }), ...patch };
            disk.set(name, data);
        },
        replaceEntryRaw(name, uid, raw) {
            const data = clone(h.diskData(name));
            const key = Object.keys(data.entries || {}).find(k => Number(data.entries[k]?.uid ?? k) === Number(uid)) ?? String(uid);
            if (raw === undefined) delete data.entries[key]; else data.entries[key] = raw;
            disk.set(name, data);
        },
        nativeWrite(name, data) {
            disk.set(name, clone(data));
            if (data && !hostWorldNames.includes(name)) hostWorldNames.push(name);
        },
        getListeners(type) { return eventListeners.get(type) || []; },
        async loadNow(name) {
            await h.Actions.loadBook(name);
            await tick();
            return h.state.entries;
        },
        cloudEvents: eventListeners,
    };

    const sandbox = {
        console, structuredClone, crypto: globalThis.crypto, performance, AbortSignal,
        setTimeout, clearTimeout, queueMicrotask, URL, Blob,
        document,
        window: {
            innerWidth: 1280, innerHeight: 800, document,
            addEventListener() {}, removeEventListener() {},
            getComputedStyle: () => ({ getPropertyValue: () => '' }),
            setTimeout, clearTimeout, requestAnimationFrame: cb => setTimeout(() => cb(Date.now()), 0),
        },
        localStorage: {
            getItem(key) { return storage.has(key) ? storage.get(key) : null; },
            setItem(key, value) { storage.set(key, String(value)); },
            removeItem(key) { storage.delete(key); },
        },
        toastr,
        getComputedStyle: () => ({ getPropertyValue: () => '' }),
        confirm: () => true,
        prompt: () => h.promptValue,
        MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
        ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
        requestAnimationFrame: cb => setTimeout(() => cb(Date.now()), 0),
        cancelAnimationFrame: id => clearTimeout(id),
        Option: function Option(text, value) {
            const el = document.createElement('option');
            el.textContent = text;
            if (value !== undefined) el.value = value;
            return el;
        },
        Event: class Event { constructor(type, init = {}) { this.type = type; this.defaultPrevented = false; Object.assign(this, init); } preventDefault() { this.defaultPrevented = true; } },
        CustomEvent: class CustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
    };
    const vmContext = vm.createContext(sandbox);

    const eventSource = {
        on(type, fn) {
            const list = eventListeners.get(type) || [];
            list.push(fn);
            eventListeners.set(type, list);
        },
        async emit(type, ...args) {
            if (type === 'worldinfo-updated') {
                notifications.push({ name: args[0], data: clone(args[1]), at: Date.now() });
                if (h.lockActive) lockViolations.push({ type, name: args[0] });
            }
            for (const fn of [...(eventListeners.get(type) || [])]) {
                try { await fn(...args); } catch { /* host listeners are isolated */ }
            }
        },
    };
    const eventTypes = {
        WORLDINFO_UPDATED: 'worldinfo-updated', CHAT_CHANGED: 'chat-changed', CHARACTER_SELECTED: 'character-selected',
        CHARACTER_EDITED: 'character-edited', SETTINGS_UPDATED: 'settings-updated', CHARACTER_DELETED: 'character-deleted',
        GENERATION_AFTER_COMMANDS: 'generation-after-commands', WORLDINFO_SETTINGS_UPDATED: 'worldinfo-settings-updated',
        PRESET_CHANGED: 'preset-changed', PERSONA_CHANGED: 'persona-changed',
    };
    h.eventSource = eventSource;
    const host = {};
    const responseJson = (status, value) => ({
        ok: status >= 200 && status < 300, status,
        json: async () => clone(value),
        text: async () => JSON.stringify(value),
    });
    h.fetch = async (url, options = {}) => {
        const pathname = String(url);
        let payload = {};
        try { payload = JSON.parse(options.body || '{}'); } catch { payload = {}; }
        if (pathname.endsWith('/worldinfo/get')) {
            const name = payload.name;
            const snapshot = disk.has(name) ? clone(disk.get(name)) : null;
            const record = { name, at: Date.now(), snapshot };
            gets.push(record);
            if (h.beforeGet) await h.beforeGet(name, snapshot, record);
            if (h.failGet && h.failGet(name, gets.length)) return responseJson(500, { error: 'injected get failure' });
            const forced = h.getStatus ? h.getStatus(name, gets.length) : null;
            if (forced === 'error') return responseJson(500, { error: 'injected get error' });
            if (forced === 'missing') return responseJson(404, { error: 'missing' });
            if (!snapshot) return responseJson(404, { error: 'missing' });
            if (h.afterGet) await h.afterGet(name, snapshot, record);
            return responseJson(200, snapshot);
        }
        if (pathname.endsWith('/worldinfo/edit')) {
            const { name, data } = payload;
            const record = { name, data: clone(data), at: Date.now() };
            posts.push(record);
            let decision = h.beforePost ? await h.beforePost(name, record.data, posts.length) : undefined;
            if (!decision && h.failPost) decision = h.failPost(name, record.data, posts.length);
            if (decision === 'fail') return responseJson(500, { error: 'injected post failure' });
            if (decision === 'not-sent') throw new TypeError('invalid payload');
            if (!disk.has(name) && !h.allowPostCreate) return responseJson(404, { error: 'missing book' });
            if (decision === 'unknown-not-applied') throw new TypeError('network dropped before send');
            disk.set(name, clone(data));
            if (!hostWorldNames.includes(name)) hostWorldNames.push(name);
            if (h.afterPost) await h.afterPost(name, record.data, posts.length);
            if (decision === 'unknown-applied') throw new TypeError('network dropped after send');
            return responseJson(200, { ok: true });
        }
        if (pathname.endsWith('/worldinfo/delete')) {
            if (!disk.has(payload.name)) return responseJson(404, { error: 'missing' });
            disk.delete(payload.name);
            const at = hostWorldNames.indexOf(payload.name);
            if (at >= 0) hostWorldNames.splice(at, 1);
            return responseJson(200, { ok: true });
        }
        if (pathname.endsWith('/worldinfo/names')) return responseJson(200, [...disk.keys()]);
        return responseJson(200, { ok: true });
    };

    host['../../../extensions.js'] = { getContext: () => context, extension_settings: extensionSettings };
    host['../../../../script.js'] = {
        eventSource, event_types: eventTypes, updateMessageBlock() {},
        saveSettings() {},
    };
    host['../../../utils.js'] = { getCharaFilename: () => 'avatar.png' };
    host['../../../world-info.js'] = {
        worldInfoCache: cache, world_names: hostWorldNames, world_info: hostWorldInfo,
        selected_world_info: selectedWorldInfo,
    };
    host['../../../power-user.js'] = { power_user: powerUser };
    host['../../regex/engine.js'] = {
        SCRIPT_TYPES: { GLOBAL: 'global', SCOPED: 'scoped', PRESET: 'preset' },
        getScriptsByType: () => extensionSettings.regex || [],
        saveScriptsByType: async (remaining, type) => {
            if (h.saveScriptsByType) return h.saveScriptsByType(remaining, type);
            extensionSettings.regex = clone(remaining);
        },
        getCurrentPresetAPI: () => 'api',
        getCurrentPresetName: () => 'preset',
    };
    sandbox.getContext = () => context;
    sandbox.extension_settings = extensionSettings;
    sandbox.power_user = powerUser;
    sandbox.worldInfoCache = cache;
    sandbox.world_names = hostWorldNames;
    sandbox.world_info = hostWorldInfo;
    sandbox.selected_world_info = selectedWorldInfo;
    sandbox.fetch = (url, options) => h.fetch(url, options);

    const hostModules = new Map();
    for (const [specifier, exports] of Object.entries(host)) {
        if (!exports) continue;
        const names = Object.keys(exports);
        hostModules.set(specifier, new vm.SyntheticModule(names, function setHostExports() {
            for (const name of names) this.setExport(name, exports[name]);
        }, { context: vmContext, identifier: specifier }));
    }
    const localModules = new Map();
    function loadLocal(filePath) {
        const resolved = path.resolve(filePath);
        if (localModules.has(resolved)) return localModules.get(resolved);
        const mod = new vm.SourceTextModule(readFileSync(resolved, 'utf8'), {
            context: vmContext,
            identifier: resolved,
            importModuleDynamically: async (specifier, referencing) => resolve(specifier, referencing),
        });
        localModules.set(resolved, mod);
        return mod;
    }
    function resolve(specifier, referencing) {
        if (hostModules.has(specifier)) return hostModules.get(specifier);
        if (specifier.startsWith('./') || specifier.startsWith('../')) {
            return loadLocal(path.resolve(path.dirname(referencing.identifier), specifier));
        }
        throw new Error(`Unresolved hosted module: ${specifier}`);
    }
    h.ready = (async () => {
        const actionsMod = loadLocal(path.join(ROOT, 'actions.js'));
        await actionsMod.link((specifier, referencing) => resolve(specifier, referencing));
        await actionsMod.evaluate();
        const namespace = relative => localModules.get(path.join(ROOT, relative)).namespace;
        h.Actions = actionsMod.namespace.Actions;
        h.UI = namespace('ui.js').UI;
        h.random = namespace('worldbook-random.js');
        h.snapshots = namespace('worldbook-snapshots.js');
        h.regex = namespace('worldbook-regex.js');
        h.quick = namespace('worldbook-quick.js');
        h.modules = {
            actions: actionsMod.namespace, ui: namespace('ui.js'), random: h.random,
            snapshots: h.snapshots, regex: h.regex, quick: h.quick,
            queue: namespace('worldbook-write-queue.js'), state: namespace('state.js'),
            io: namespace('worldbook-io.js'), identity: namespace('worldbook-identity.js'),
            chat: namespace('worldbook-chat.js'), popup: namespace('worldbook-popup.js'),
            core: namespace('worldbook-regex-core.js'), structure: namespace('worldbook-structure.js'),
            session: namespace('worldbook-session.js'), writer: namespace('worldbook-session-writer.js'),
            guard: namespace('worldbook-write-guard.js'), shared: namespace('worldbook-shared-write.js'),
            api: namespace('api.js'),
        };
        h.state = namespace('state.js').STATE;
        h.EntryWrites = namespace('worldbook-write-guard.js').EntryWrites;
        // UI methods that need the full panel are stubbed for engine tests; UI entry tests call the real handlers directly.
        const noop = () => {};
        for (const name of ['updateHeaderInfo', 'renderList', 'renderBookSelector', 'renderManageView', 'updateManageGlider',
            'handleTokenSettingsChanged', 'renderGlobalStats', 'renderTokenSummary', 'updateCardStatus', 'initTooltips']) {
            h.UI[name] = noop;
        }
        return h;
    })();
    return h;
}
