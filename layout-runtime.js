import { getContext, extension_settings } from '../../../extensions.js';
import { saveSettings } from '../../../../script.js';
import { world_names } from '../../../world-info.js';
import { getBoundWorldbooks, saveBookChecked, withWorldbookWriteLock } from './worldbook-regex.js';
import { readBookFromDiskResult } from './worldbook-io.js';
import { effectiveWorldbookNames, getBookControl, readSnapshots, snapshotEntryDisabled } from './worldbook-chat.js';
import { createLayoutRow, fingerprintEntry, layoutFields } from './layout-core.js';
import {
    LAYOUT_KEY, applyEntryFields, canPickSnapshot, chooseLayoutSnapshot, createLayoutSnapshot, entriesOf,
    layoutBookIds, layoutScope, matchingLayoutKey, newLayoutDraft, nextLayoutState, readLayoutState,
    sameLayoutScope, selectedLayoutRecords, snapshotChoices, updateLayoutSnapshot, validateLayoutState,
} from './layout-store.js';
import { createPermanentWriter, layoutBookDigest } from './layout-permanent.js';

const JOURNAL_KEY = LAYOUT_KEY + ':recent-permanent-operation:v1';
const DRAW_KEYS = ['kelaode_worldbook_draw_counts', 'kelaode_worldbook_random_options'];
const ROLE = ['system', 'user', 'assistant', 'tool', 'developer', 'function'];
const OBSERVATION_LIMIT = 500;
let observation = null;
let generationRunning = false;
let mutationQueue = Promise.resolve();

function setJournal(journal) {
    if (journal) {
        const encoded = JSON.stringify(journal);
        if (new TextEncoder().encode(encoded).length > 500_000) throw new Error('恢复记录过大，请分批永久保存');
        sessionStorage.setItem(JOURNAL_KEY, encoded);
    } else {
        sessionStorage.removeItem(JOURNAL_KEY);
    }
}
function readJournal() {
    try {
        const journal = JSON.parse(sessionStorage.getItem(JOURNAL_KEY) || 'null');
        return journal?.books?.length ? journal : null;
    } catch { return null; }
}

function scopeIsCurrent(session, context = getContext()) {
    return sameLayoutScope(session.scope, layoutScope(context))
        && session.chatFile === (context.chatId ?? null)
        && (!session.metadata || session.metadata === context.chatMetadata);
}
function demandCurrent(session) {
    if (!scopeIsCurrent(session)) throw new Error('角色或聊天已切换，请重新打开布局');
}

async function checkedSettings(state) {
    const before = extension_settings[LAYOUT_KEY];
    extension_settings[LAYOUT_KEY] = state;
    try {
        await saveSettings();
        // Native saveSettings catches failures and returns no success status;
        // the only honest confirmation is to read back this one state key.
        const response = await fetch('/api/settings/get', {
            method: 'POST', headers: getContext().getRequestHeaders(), cache: 'no-store', body: '{}', signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) throw new Error('无法核对');
        const data = await response.json();
        const value = (typeof data.settings === 'string' ? JSON.parse(data.settings) : data.settings)?.extension_settings?.[LAYOUT_KEY];
        if (JSON.stringify(value) !== JSON.stringify(state)) throw new Error('保存结果不一致');
    } catch {
        if (extension_settings[LAYOUT_KEY] === state) {
            if (before === undefined) delete extension_settings[LAYOUT_KEY];
            else extension_settings[LAYOUT_KEY] = before;
        }
        throw new Error('未能确认布局设置已保存。草稿仍在编辑器中，不要直接覆盖，请检查网络再试');
    }
}

function mutate(session, operation) {
    const work = mutationQueue.catch(() => {}).then(async () => {
        demandCurrent(session);
        // Do not overwrite another operation's selections from a stale editor.
        if (session.persistedState !== extension_settings[LAYOUT_KEY]) {
            throw new Error('布局设置刚刚发生变化，请刷新后再试');
        }
        const state = nextLayoutState(extension_settings);
        const result = operation(state);
        if (result === false) return false;
        await checkedSettings(validateLayoutState(state));
        return result;
    });
    mutationQueue = work;
    return work;
}

export function persistLayoutRelink(transform) {
    const work = mutationQueue.catch(() => {}).then(async () => {
        const state = transform(extension_settings);
        if (!state) return false;
        await checkedSettings(validateLayoutState(state));
        return true;
    });
    mutationQueue = work;
    return work;
}

function managedRandom(entry, book) {
    const groups = typeof entry.group === 'string' ? entry.group.split(',').map(x => x.trim()).filter(Boolean) : [];
    return groups.length === 1 && (DRAW_KEYS.some(key => Object.hasOwn(book?.extensions?.[key] ?? {}, groups[0]))
        || /-[a-f0-9]{16}$/i.test(groups[0])); // legacy manager ID, including single-draw groups
}

async function loadFreshBook(name) {
    if (!world_names.includes(name)) throw new Error('世界书已重命名或删除，请重新打开');
    // 与条目/结构/改名共用同一套权威读：200 空壳只有在实时名单确认存在时才算存在，名单失败/矛盾按读取失败拒写。
    const result = await readBookFromDiskResult(name, { syncCache: false });
    if (result.status === 'missing') throw new Error('世界书已删除或不能读取');
    if (result.status !== 'ok') throw new Error(`读取世界书失败（${result.error || '读取失败'}）`);
    if (!result.data?.entries || typeof result.data.entries !== 'object') throw new Error('世界书已删除或不能读取');
    return result.data;
}

const writer = createPermanentWriter({
    loadBook: loadFreshBook, saveBook: saveBookChecked,
    getJournal: readJournal, setJournal, withLock: withWorldbookWriteLock,
    canWrite: scopeIsCurrent,
});

async function loadLayoutContext() {
    const context = getContext();
    const session = {
        scope: layoutScope(context), metadata: context.chatMetadata, chatFile: context.chatId ?? null,
        persistedState: extension_settings[LAYOUT_KEY],
    };
    const bound = await getBoundWorldbooks();
    demandCurrent(session);
    const available = [...world_names];
    const names = effectiveWorldbookNames(bound, context.chatMetadata, available).filter(name => available.includes(name));
    const books = new Map();
    const failures = [];
    // Bounded parallelism avoids delaying a generation or competing with asset loads.
    for (let i = 0; i < names.length; i += 6) {
        const loaded = await Promise.all(names.slice(i, i + 6).map(async name => {
            try { return [name, await context.loadWorldInfo(name)]; }
            catch { return [name, null]; }
        }));
        demandCurrent(session);
        for (const [name, book] of loaded) {
            if (book?.entries && typeof book.entries === 'object') books.set(name, book);
            else failures.push(name);
        }
    }
    const state = readLayoutState(extension_settings);
    const catalog = new Map([...books].map(([name, book]) => [name, entriesOf(book)]));
    const bookIds = layoutBookIds(state, catalog, available);
    const records = selectedLayoutRecords(state, session.scope);
    const rows = [];
    const duplicateUids = [];
    const sourceDigests = new Map();
    const sourceFields = new Map();
    const fieldsApplied = new Map();
    for (const [name, book] of books) {
        sourceDigests.set(name, layoutBookDigest(book));
        const bookId = bookIds.get(name) ?? 'new:' + name;
        const control = getBookControl(session.metadata, name);
        const legacy = readSnapshots(book).find(item => item.id === control.snapshot);
        const uidCounts = new Map();
        for (const [uid] of catalog.get(name)) uidCounts.set(uid, (uidCounts.get(uid) ?? 0) + 1);
        for (const [uid, raw] of catalog.get(name)) {
            if (uidCounts.get(uid) !== 1) { if (!duplicateUids.includes(name)) duplicateUids.push(name); continue; }
            const record = records.get(matchingLayoutKey(bookId, uid, fingerprintEntry(raw)));
            const overlaid = applyEntryFields({ ...raw, uid }, record?.fields);
            const disable = snapshotEntryDisabled(legacy, overlaid, control.groupStates);
            const effective = { ...overlaid, disable };
            const row = createLayoutRow(name, uid, effective, { bookId, locked: record?.locked, random: managedRandom(raw, book) });
            rows.push(row);
            sourceFields.set(row.id, layoutFields(createLayoutRow(name, uid, raw, { bookId })));
            if (record) fieldsApplied.set(row.id, Object.keys(record.fields ?? {}));
        }
    }
    const selected = snapshotChoices(state, session.scope);
    const snapshots = (Array.isArray(state.snapshots) ? state.snapshots : []).filter(s => canPickSnapshot(s, session.scope))
        .map(({ id, name, scope, updatedAt, records }) => ({
            id, name, scope, updatedAt, count: Array.isArray(records) ? records.length : 0,
        }));
    return {
        ...session, rows, catalog, available, sourceDigests, selected, snapshots, sourceFields, fieldsApplied,
        recent: readRecentLayoutActivation(), failures, duplicateUids, recoverable: Boolean(readJournal()),
    };
}

function permanentBaseline(session) {
    // A permanent apply of the current layout also materializes selected layout
    // fields, not unrelated entry-enable overrides from old snapshot features.
    return {
        ...session,
        rows: session.rows.map(row => {
            const source = session.sourceFields.get(row.id);
            const keys = session.fieldsApplied.get(row.id) ?? [];
            return { ...row, ...Object.fromEntries(keys.map(k => [k, source[k]])) };
        }),
    };
}

export const layoutAdapter = {
    load: loadLayoutContext,
    isCurrent: scopeIsCurrent,
    saveDraft: (session, rows, { scope } = {}) => mutate(session, state => newLayoutDraft(state, session, rows,
        scope ?? (session.scope.chat ? 'chat' : session.scope.character ? 'character' : 'global'), session.catalog, session.available)),
    createSnapshot: (session, input) => mutate(session, state => createLayoutSnapshot(state, session, input, session.catalog, session.available)),
    renameSnapshot: (session, id, name) => mutate(session, state => updateLayoutSnapshot(state, session, id, 'rename', name)),
    duplicateSnapshot: (session, id, name) => mutate(session, state => updateLayoutSnapshot(state, session, id, 'duplicate', name)),
    deleteSnapshot: (session, id) => mutate(session, state => updateLayoutSnapshot(state, session, id, 'delete')),
    selectSnapshot: (session, id, scope) => mutate(session, state => chooseLayoutSnapshot(state, session, id, scope)),
    restoreBase: (session, scope) => mutate(session, state => chooseLayoutSnapshot(state, session, null, scope)),
    applyPermanent: (session, rows, options) => writer.apply(permanentBaseline(session), rows, options),
    restorePermanent: (session, options) => writer.restore(session, options),
    recent: readRecentLayoutActivation,
};

function contextMatches(record, context) {
    return record && typeof context.chatId !== 'undefined' && record.chatId === context.chatId
        && record.metadata === context.chatMetadata && sameLayoutScope(record.scope, layoutScope(context));
}

export function beginLayoutGeneration(context, _type, _options, dryRun = false) {
    if (dryRun || !layoutScope(context).chat) return;
    // No native generation ID in activation/settings-ready events. If generation
    // starts overlap, don't attach ambiguous data to either.
    const ambiguous = generationRunning;
    generationRunning = true;
    observation = {
        chatId: context.chatId, scope: layoutScope(context), metadata: context.chatMetadata,
        at: Date.now(), status: ambiguous ? 'unknown' : 'pending', ambiguous,
        entries: [], hashes: new Map(), lengths: new Set(), outgoing: null, budget: null, scanBudget: new WeakMap(),
    };
}

export function finishLayoutGeneration(context) {
    generationRunning = false;
    if (contextMatches(observation, context) && observation.status === 'pending') observation.status = 'unknown';
    if (observation) { observation.hashes.clear(); observation.lengths.clear(); }
}

/** SCAN_DONE also fires during dry runs, so never publish it on its own.
 * The native non-dry activation event returns the exact same entry objects. */
export function recordLayoutScan(payload, context) {
    if (!generationRunning || !contextMatches(observation, context) || observation.ambiguous) return;
    const map = payload?.activated?.entries;
    const budget = payload?.budget;
    if (!map || typeof map.values !== 'function' || !Number.isSafeInteger(budget?.current)
        || budget.current < 0 || typeof budget.overflowed !== 'boolean') return;
    let count = 0;
    for (const entry of map.values()) {
        if (entry && typeof entry === 'object') observation.scanBudget.set(entry, budget);
        if (++count === OBSERVATION_LIMIT) break;
    }
}

export function recordLayoutActivation(entries, context) {
    if (!generationRunning || !contextMatches(observation, context) || observation.ambiguous || !Array.isArray(entries)) return;
    if (observation.status === 'activated') {
        // Multiple scans in a generation cannot be attributed to a single outgoing payload.
        observation.outgoing = null;
    }
    observation.status = entries.length ? 'activated' : 'unknown';
    observation.totalEntries = entries.length;
    const sample = entries.slice(0, OBSERVATION_LIMIT);
    const scan = sample.length ? observation.scanBudget.get(sample[0]) : null;
    observation.budget = scan && sample.every(entry => observation.scanBudget.get(entry) === scan)
        ? { limit: scan.current, overflowed: scan.overflowed } : null;
    observation.entries = entries.slice(0, OBSERVATION_LIMIT).map(entry => {
        const row = createLayoutRow(String(entry.world || '未标记世界书'), String(entry.uid ?? '?'), entry);
        return { book: row.book, uid: row.uid, title: row.title, position: row.position,
            depth: row.depth, order: row.order, role: row.role, outletName: row.outletName };
    });
    const hashes = new Map();
    for (let i = 0; i < Math.min(entries.length, OBSERVATION_LIMIT); i++) {
        const content = entries[i]?.content;
        if (typeof content !== 'string' || content.length > 16_384 || !content.trim()) continue;
        const key = rawTextFingerprint(content);
        hashes.set(key, hashes.has(key) ? null : i);
    }
    observation.hashes = hashes;
    observation.lengths = new Set([...hashes.keys()].map(key => Number.parseInt(key, 10)));
}

function rawTextFingerprint(content) {
    return content.length + ':' + fingerprintEntry({ content });
}

/** OpenAI-compatible payload at the native pre-send hook. No request text retained.
 * A full-text unique fingerprint match is an annotation, never source proof. */
export function recordLayoutOutgoing(payload, context) {
    if (!generationRunning || !contextMatches(observation, context) || observation.ambiguous || !Array.isArray(payload?.messages)) return;
    const seen = new Map(), requested = [];
    for (let i = 0; i < payload.messages.length; i++) {
        const message = payload.messages[i];
        const key = typeof message?.content === 'string' && observation.lengths.has(message.content.length)
            ? rawTextFingerprint(message.content) : null;
        if (key && observation.hashes.has(key)) seen.set(key, (seen.get(key) ?? 0) + 1);
        if (i < OBSERVATION_LIMIT) requested.push({ index: i, role: ROLE.includes(message?.role) ? message.role : 'other', key });
    }
    observation.outgoing = {
        count: payload.messages.length, source: 'CHAT_COMPLETION_SETTINGS_READY',
        messages: requested.map(({ index, role, key }) => {
            const candidate = key && seen.get(key) === 1 ? observation.hashes.get(key) : null;
            const entry = Number.isInteger(candidate) ? observation.entries[candidate] : null;
            return { index, role, ...(entry ? { match: { book: entry.book, uid: entry.uid, title: entry.title } } : {}) };
        }),
    };
}

export function readRecentLayoutActivation(context = getContext()) {
    if (!contextMatches(observation, context)) return { status: 'none', entries: [], at: null, finalAvailable: false, outgoing: null };
    const { status, entries, at, totalEntries, outgoing, budget } = observation;
    return { status, entries, at, totalEntries, finalAvailable: false, outgoing, budget };
}
