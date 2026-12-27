import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { EntryWrites } from '../worldbook-write-guard.js';
import { SessionStore, normField } from '../worldbook-session.js';
import {
    ENTRY_TAG, ENTRY_TAGS_KEY, entryFingerprint, entryIdentity, entrySnapshot, freshTag, indexBook, isSuspectedReplacement,
    judgeTarget, parseUid, planEntryDiff, readEntryTags, sameFieldValue, useTags, captureEntry, captureTarget,
} from '../worldbook-identity.js';
import {
    captureRowEvidence, checkStructurePostcondition, createBookUpdatePostcondition, groupKeyOf, nextUidOf, planCopyEntry, planCreateEntry,
    planDeleteEntries, planFieldChanges, planSortGroups, rekeyEntries,
} from '../worldbook-structure.js';

// 直接跑真实的 actions.js（去掉 import/export 后放进沙箱），
// ST/API/UI 换成可控桩；世界书内容放在一份内存「磁盘」里，
// 读改写按 uid 合并，和 api.js 的语义保持一致。
const source = await readFile(new URL('../actions.js', import.meta.url), 'utf8');
const stripped = source.replace(/^import[\s\S]*?from\s+['"][^'"]+['"];?\r?\n/gm, '').replace(/^export /gm, '');

export const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

export function entry(uid, content, extra = {}) {
    return { uid, content, constant: false, disable: false, comment: content, key: [], order: 0, position: 1, ...extra };
}

/**
 * actions.js 的沙箱 harness：内存宿主 + 可挂起的读取 + 写入记录。
 */
export function createActionsHarness({ saveDelayMs = 0, autoLoad = true } = {}) {
    EntryWrites.reset();
    const panel = { isConnected: true };
    const context = { characterId: 0, groupId: null, chatId: 'chat-1' };
    const state = {
        currentBookName: null,
        entries: [],
        entriesBookName: null,
        entriesIntentId: null,
        loadIntent: null,
        loadIntentId: 0,
        debouncer: null,
        editLock: false,
        pendingReload: false,
        allBookNames: ['A', 'B'],
        metadata: {},
        currentView: 'editor',
        isManageDirty: false,
    };
    const saves = [];
    const creates = [];
    const deletes = [];
    const copies = [];
    const diffs = [];
    const loads = [];
    const tokenBegins = [];
    const warnings = [];
    const errors = [];
    const tokenState = { current: { id: 1 } };
    const disk = new Map();          // 书名 -> 条目数组（内存宿主）
    const bookOps = [];
    // 读取默认自动读回；需要挂起时序的用例把它设成 false
    const harness = { autoLoad };
    let saveShouldFail = false;
    let nextDiff = null;

    const clone = value => JSON.parse(JSON.stringify(value));
    // 身份纯函数直接来自生产模块，不再在测试工具里另写一套比较器
    const identityOf = entryIdentity;
    const fingerprintOf = entryFingerprint;
    const diskEntries = name => (disk.has(name) ? clone(disk.get(name)) : null);
    const storeEntries = (name, entries) => disk.set(name, clone(entries));

    const sandbox = {
        console,
        // 这些用例覆盖的是旧路径：开关固定成 legacy，不注册第二套写入链
        localStorage: { getItem: () => 'legacy', setItem() {}, removeItem() {} },
        SessionStore,
        normField,
        buildSessionPatch: () => ({ writes: new Map(), receipts: [] }),
        applySessionWrites: (data, writes, keys) => {
            if (!writes || !writes.size) return data;
            const entries = { ...(data.entries || {}) };
            for (const [uid, fields] of writes) {
                const key = keys instanceof Map && keys.get(uid) != null ? String(keys.get(uid)) : String(uid);
                if (entries[key]) entries[key] = { ...entries[key], ...fields };
            }
            return { ...data, entries };
        },
        verifySessionPatch: receipts => receipts,
        postBook: async () => ({ status: 'failed' }),
        readBookFromDisk: async name => (disk.has(name) ? JSON.parse(JSON.stringify(disk.get(name))) : null),
        readBookFromDiskResult: async name => (disk.has(name)
            ? { status: 'ok', data: JSON.parse(JSON.stringify(disk.get(name))), error: null }
            : { status: 'missing', data: null, error: null }),
        forgetBook: () => {},
        isSelfWrite: () => false,
        notifyBookUpdated: async () => {},
        stableStringify: value => JSON.stringify(value),
        ENTRY_TAG,
        ENTRY_TAGS_KEY,
        entrySnapshot,
        freshTag,
        sameFieldValue,
        useTags,
        captureEntry,
        captureTarget,
        indexBook,
        isSuspectedReplacement,
        parseUid,
        readEntryTags,
        judgeTarget,
        captureRowEvidence,
        checkStructurePostcondition,
        createBookUpdatePostcondition,
        groupKeyOf,
        nextUidOf,
        planCopyEntry,
        planCreateEntry,
        planDeleteEntries,
        planFieldChanges,
        planSortGroups,
        rekeyEntries,
        acceptBookSnapshot: () => {},
        setTimeout,
        clearTimeout,
        structuredClone: value => structuredClone(value),
        confirm: () => true,
        prompt: () => 'X',
        getContext: () => context,
        event_types: {},
        eventSource: { on() {} },
        getCharaFilename: () => 'avatar.png',
        CONFIG: { id: 'panel', btnId: 'btn' },
        STATE: state,
        THEME_KEY: 'k',
        withWorldbookWriteLock: operation => Promise.resolve().then(operation),
        API: {
            // 读取在发起时快照：删除后返回的仍是旧数据，和真实宿主一致
            loadBook: name => {
                const snapshot = diskEntries(name);
                return new Promise((resolve, reject) => {
                    const call = { name, resolve: () => resolve(snapshot), reject, snapshot };
                    loads.push(call);
                    // 默认自动读回，只有需要挂起时序的用例才关掉
                    if (harness.autoLoad !== false) setTimeout(() => { try { call.resolve(); } catch { /* noop */ } }, 0);
                });
            },
            saveBookEntries: async (name, entries, options = {}) => {
                saves.push({ name, entries: clone(entries), source: entries });
                if (saveShouldFail) throw new Error('disk full');
                if (!disk.has(name) && options.allowCreate !== true) return false;
                storeEntries(name, entries);
                return true;
            },
            saveEntryDiff: async (name, before, after) => {
                diffs.push({ name, before: clone(before || []), after: clone(after || []) });
                if (nextDiff) { const stub = nextDiff; nextDiff = null; return stub; }
                if (saveDelayMs) await tick(saveDelayMs);
                if (saveShouldFail) throw new Error('disk full');
                const current = diskEntries(name);
                if (!current) return { ok: false, changed: 0 };
                const data = { entries: Object.fromEntries(current.map(item => [String(item.uid), item])) };
                const plan = planEntryDiff(before || [], after || [], data);
                if (!plan.changedUids.length) return { ok: true, changed: 0, conflicts: plan.conflicts };
                const touched = new Set(plan.changedUids);
                const byUid = new Map(current.map(item => [Number(item.uid), item]));
                for (const [uid, patch] of plan.patches) {
                    byUid.set(Number(uid), { ...byUid.get(Number(uid)), ...clone(patch) });
                }
                storeEntries(name, [...byUid.values()]);
                const tags = {};
                for (const [uid, patch] of plan.patches) {
                    if (patch.kelaodeEntryId) tags[uid] = patch.kelaodeEntryId;
                }
                return { ok: true, changed: touched.size, changedUids: plan.changedUids, conflicts: plan.conflicts, tags };
            },
            createEntry: async (name, newEntries) => {
                creates.push({ name, entries: clone(newEntries) });
                const current = diskEntries(name);
                if (!current) return false;
                // 与磁盘行为一致：新建条目的标记不在条目上（生产在顶层表里），先按无标落盘
                storeEntries(name, [...clone(newEntries), ...current]);
                return true;
            },
            deleteEntries: async (name, targets) => {
                const uids = (targets || []).map(item => Number(typeof item === 'object' && item !== null ? item.uid : item));
                deletes.push({ name, uids: [...uids] });
                const current = diskEntries(name);
                if (!current) return { ok: false, removed: 0, missing: [], stale: [] };
                const stale = [];
                const remaining = current.filter(item => {
                    if (!uids.includes(Number(item.uid))) return true;
                    const target = (targets || []).find(entry => Number(entry?.uid ?? entry) === Number(item.uid));
                    const expected = typeof target === 'object' && target !== null ? target.identity : null;
                    if (expected && fingerprintOf(item) !== expected) { stale.push(Number(item.uid)); return true; }
                    return false;
                });
                storeEntries(name, remaining);
                return { ok: true, removed: uids.length - stale.length, missing: [], stale };
            },
            copyEntry: async (name, uid, identity) => {
                copies.push({ name, uid, identity });
                const current = diskEntries(name);
                if (!current) return { ok: false, reason: 'book-missing' };
                const source = current.find(item => Number(item.uid) === Number(uid));
                if (!source) return { ok: false, reason: 'deleted' };
                if (identity && fingerprintOf(source) !== identity) return { ok: false, reason: 'stale' };
                const maxUid = current.reduce((max, item) => Math.max(max, Number(item.uid) || 0), -1);
                const copy = { ...clone(source), uid: maxUid + 1, comment: `${source.comment || '条目'} (副本)`, kelaodeEntryId: `copy-${maxUid + 1}` };
                storeEntries(name, [...clone(current), copy]);
                return { ok: true, added: copy };
            },
            getAllBookNames: async () => [...disk.keys()],
            getCharBindings: async () => ({ primary: null, additional: [] }),
            getGlobalBindings: async () => [],
            getChatBinding: async () => null,
            getMetadata: () => ({}),
            saveMetadata: async () => {},
            deleteWorldbook: async name => {
                bookOps.push({ op: 'delete', name });
                if (!disk.has(name)) return false;
                disk.delete(name);
                state.allBookNames = state.allBookNames.filter(item => item !== name);
                return true;
            },
            renameWorldbook: async (oldName, newName) => {
                bookOps.push({ op: 'rename', name: oldName, newName });
                if (!disk.has(oldName)) return false;
                disk.set(newName, disk.get(oldName));
                disk.delete(oldName);
                state.allBookNames = state.allBookNames.map(item => (item === oldName ? newName : item));
                return true;
            },
            createWorldbook: async name => {
                bookOps.push({ op: 'create', name });
                disk.set(name, []);
                return true;
            },
        },
        setCharBindings: async () => {},
        charSetAuxWorlds: () => {},
        UI: {
            updateHeaderInfo() {},
            renderList() {},
            renderRegexEditor: async () => {},
            renderBookSelector() {},
            renderManageView() {},
            updateManageGlider() {},
            handleTokenSettingsChanged() {},
            renderGlobalStats() {},
            renderTokenSummary() {},
            updateCardStatus() {},
        },
        logger: { info() {}, warn() {}, error() {} },
        EntryWrites,
        entryIdentity: identityOf,
        entryFingerprint: fingerprintOf,
        TokenStats: {
            beginLoad: (identity, options) => {
                tokenState.current = { identity, options };
                tokenBegins.push({ identity, options });
                return tokenState.current;
            },
            activeLoad: () => tokenState.current,
            cancelLoad() { tokenState.current = null; },
            ensure() {},
            entryLabel: () => '待计算',
            subscribe: () => () => {},
        },
        BUNDLE_KEY: 'bundle',
        importWorldbook: input => input,
        readBundle: () => ({}),
        writeBundle: book => book,
        confirmBookUpdate: async () => ({ confirmed: false, updateRegex: false }),
        pickUpdateBook: () => {},
        requestRegexSync: () => {},
        installSharedWriteHooks: () => {},
        saveBookChecked: async () => {},
        updateBook: async () => {},
        applyKelaodeTheme() {},
        resolveKelaodeTheme: () => ({}),
        document: {
            getElementById: id => (id === 'panel' ? panel : null),
            querySelector: () => null,
            querySelectorAll: () => [],
        },
        toastr: {
            error(message) { errors.push(message); },
            success() {},
            info() {},
            warning(message) { warnings.push(message); },
        },
    };
    vm.createContext(sandbox);
    // const 不会挂到全局对象上，显式暴露给测试
    vm.runInContext(`${stripped}\n;globalThis.__Actions = Actions;`, sandbox);
    return Object.assign(harness, {
        Actions: sandbox.__Actions,
        ui: sandbox.UI,
        state,
        context,
        panel,
        saves,
        creates,
        deletes,
        copies,
        diffs,
        loads,
        tokenBegins,
        tokenState,
        warnings,
        errors,
        disk,
        bookOps,
        seed(name, entries) {
            storeEntries(name, entries);
            if (!state.allBookNames.includes(name)) state.allBookNames.push(name);
            return entries;
        },
        diskEntries,
        failSaves(value = true) { saveShouldFail = value; },
        stubNextDiff(result) { nextDiff = result; },
    });
}

/**
 * 走一次完整加载：发起、resolve 内存里的数据、等状态落定。
 */
export async function loadNow(harness, name) {
    const pending = harness.Actions.loadBook(name);
    await tick();
    const call = harness.loads[harness.loads.length - 1];
    if (!call || call.name !== name) throw new Error(`没有登记 ${name} 的加载`);
    call.resolve();
    await pending;
    return call;
}
