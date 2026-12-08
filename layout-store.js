import { fingerprintEntry, layoutFields } from './layout-core.js';

export const LAYOUT_KEY = 'kelaode_injection_layout';
const VERSION = 1;
const MAX_STORE_BYTES = 650_000;
const MAX_SNAPSHOTS = 64;
export const CUSTOM = '@custom';
const scopes = ['global', 'character', 'chat'];
const safeEmpty = () => ({ version: VERSION, books: [], snapshots: [], choices: [], drafts: [] });
const asList = (value) => Array.isArray(value) ? value : [];
const keyOf = (bookId, uid) => JSON.stringify([bookId, String(uid)]);
export const matchingLayoutKey = (bookId, uid, fingerprint) => JSON.stringify([bookId, String(uid), fingerprint]);
const owns = (o, k) => o != null && Object.hasOwn(o, k);

export function readLayoutState(settings) {
    const state = settings?.[LAYOUT_KEY];
    return state?.version === VERSION ? state : safeEmpty();
}

export function nextLayoutState(settings) {
    const version = settings?.[LAYOUT_KEY]?.version;
    if (version !== undefined && version !== VERSION) throw new Error('此布局数据由较新版本创建，不能覆盖');
    const state = readLayoutState(settings);
    return {
        version: VERSION, books: [...asList(state.books)], snapshots: [...asList(state.snapshots)],
        choices: [...asList(state.choices)], drafts: [...asList(state.drafts)],
    };
}

export function validateLayoutState(state) {
    if (state.snapshots.length > MAX_SNAPSHOTS) throw new Error('快照上限为 64，请先删除不用的快照');
    // Count UTF-8 bytes, not only JS characters. This avoids large account settings spikes.
    if (new TextEncoder().encode(JSON.stringify(state)).length > MAX_STORE_BYTES) {
        throw new Error('布局数据超过容量上限，请清理旧快照或分批保存');
    }
    return state;
}

function chatIntegrity(context) {
    const value = context.chatMetadata?.integrity;
    return typeof value === 'string' && value.length > 0 && value.length <= 128 ? value : null;
}

/** Avatar filename/group ID + actual chat file identity, not displayed titles. */
export function layoutScope(context) {
    const avatar = context.characters?.[context.characterId]?.avatar;
    const entity = context.groupId != null && context.groupId !== ''
        ? ['group', String(context.groupId)]
        : typeof avatar === 'string' && avatar ? ['character', avatar] : null;
    const chat = context.chatId;
    const integrity = chatIntegrity(context);
    return {
        global: 'global',
        character: entity?.[0] === 'character' ? JSON.stringify(entity) : null,
        chat: entity && typeof chat === 'string' && chat
            ? JSON.stringify([...entity, 'chat-file', chat, integrity]) : null,
    };
}

export const sameLayoutScope = (a, b) => a?.character === b?.character && a?.chat === b?.chat;

export function scopeOwner(scope, kind) {
    const owner = scopes.includes(kind) && scope[kind];
    if (!owner) throw new Error('当前没有可用的角色或聊天存档');
    return owner;
}

function newId(prefix) {
    return prefix + Array.from(crypto.getRandomValues(new Uint32Array(4)), n => n.toString(16).padStart(8, '0')).join('');
}

export const entriesOf = (book) => Object.entries(book?.entries ?? {}).flatMap(([key, entry]) => {
    if (!entry || typeof entry !== 'object') return [];
    const uid = String(entry.uid ?? key);
    return uid ? [[uid, entry]] : [];
});

/** An exact UID + text-fingerprint set, independent of order/positions or names. */
export function bookSignature(entries) {
    const items = entries.map(([uid, entry]) => [String(uid), fingerprintEntry(entry)]);
    if (!items.length || new Set(items.map(([uid]) => uid)).size !== items.length) return null;
    // Double-component hash of the complete set; still require each touched entry to match.
    return fingerprintEntry({ content: JSON.stringify(items.sort(([a], [b]) => a.localeCompare(b, 'en'))) });
}

export function layoutBookIds(state, books, available) {
    const known = new Set([...available, ...books.keys()]);
    const pairs = new Map();
    const registry = asList(state.books).filter(record => typeof record?.id === 'string' && typeof record?.name === 'string');
    for (const record of registry) {
        if (books.has(record.name)) pairs.set(record.name, record.id);
    }
    const missing = registry.filter(record => record.signature && !known.has(record.name));
    if (!missing.length) return pairs;
    const unmatched = new Map();
    for (const [name, entries] of books) {
        if (pairs.has(name)) continue;
        const signature = bookSignature(entries);
        if (signature) (unmatched.has(signature) ? unmatched.get(signature) : unmatched.set(signature, []).get(signature)).push(name);
    }
    for (const record of missing) {
        const candidates = unmatched.get(record.signature);
        if (candidates?.length === 1 && missing.filter(r => r.signature === record.signature).length === 1) {
            pairs.set(candidates[0], record.id);
        }
    }
    return pairs;
}

/** Called only after an explicit successful manager rename. */
export function relinkLayoutBook(settings, oldName, newName, data) {
    if (oldName === newName || typeof oldName !== 'string' || typeof newName !== 'string' || !newName) return null;
    const lookup = asList(readLayoutState(settings).books);
    if (!lookup.some(b => b.name === oldName) || lookup.some(b => b.name === newName)) return null;
    const state = nextLayoutState(settings);
    state.books = state.books.map(record => record.name === oldName
        ? { ...record, name: newName, signature: bookSignature(entriesOf(data)) }
        : record);
    return validateLayoutState(state);
}

export function relinkLayoutChat(settings, event) {
    const entity = event?.groupId != null && event.groupId !== ''
        ? ['group', String(event.groupId)]
        : typeof event?.avatarId === 'string' && event.avatarId ? ['character', event.avatarId] : null;
    const oldFile = typeof event?.oldFileName === 'string' ? event.oldFileName.replace(/\.jsonl$/, '') : null;
    const newFile = typeof event?.newFileName === 'string' ? event.newFileName.replace(/\.jsonl$/, '') : null;
    if (!entity || !oldFile || !newFile || oldFile === newFile) return null;
    const relink = (owner) => {
        try {
            const tuple = JSON.parse(owner);
            if (tuple.length === 5 && tuple[0] === entity[0] && tuple[1] === entity[1] && tuple[2] === 'chat-file' && tuple[3] === oldFile)
                return JSON.stringify([...entity, 'chat-file', newFile, tuple[4]]);
        } catch {}
        return owner;
    };
    const old = readLayoutState(settings);
    if (![...asList(old.choices), ...asList(old.drafts), ...asList(old.snapshots)].some(x =>
        (x.kind ?? x.scope) === 'chat' && relink(x.owner) !== x.owner)) return null;
    const state = nextLayoutState(settings);
    const hadOwner = new Set([...state.choices, ...state.drafts, ...state.snapshots]
        .filter(x => (x.kind ?? x.scope) === 'chat').map(x => x.owner));
    const safe = (owner) => {
        const mapped = relink(owner);
        return mapped !== owner && hadOwner.has(mapped) ? owner : mapped;
    };
    const retarget = x => (x.kind ?? x.scope) === 'chat' ? { ...x, owner: safe(x.owner) } : x;
    state.choices = state.choices.map(retarget);
    state.drafts = state.drafts.map(retarget);
    state.snapshots = state.snapshots.map(retarget);
    return validateLayoutState(state);
}

function registerBooks(state, catalog, available, needed) {
    const bookIds = layoutBookIds(state, catalog, available);
    for (const name of needed) {
        const entries = catalog.get(name);
        if (!entries) throw new Error('世界书范围已切换，请重新打开布局');
        const id = bookIds.get(name) ?? newId('b-');
        const updated = { id, name, signature: bookSignature(entries) };
        const at = state.books.findIndex(item => item.id === id);
        if (at < 0) state.books.push(updated);
        else state.books[at] = updated;
        bookIds.set(name, id);
    }
    return bookIds;
}

export function canPickSnapshot(snapshot, scope) {
    return snapshot?.scope === 'global' || Boolean(snapshot?.owner && scope[snapshot.scope] === snapshot.owner);
}

export function snapshotChoices(state, scope) {
    return Object.fromEntries(scopes.map(kind => {
        const owner = scope[kind];
        if (!owner) return [kind, null];
        const choice = asList(state.choices).find(c => c.kind === kind && c.owner === owner);
        return [kind, choice?.id ?? null];
    }));
}

function recordsForKind(state, scope, kind) {
    const owner = scope[kind];
    if (!owner) return [];
    const chosen = asList(state.choices).find(c => c.kind === kind && c.owner === owner)?.id;
    if (!chosen) return [];
    if (chosen === CUSTOM) return asList(asList(state.drafts).find(d => d.kind === kind && d.owner === owner)?.records);
    const snapshot = asList(state.snapshots).find(s => s.id === chosen);
    // A global snapshot may be chosen in narrower scopes. Other snapshots are bound
    // to their original owner but can be selected in the current descendant scope.
    return canPickSnapshot(snapshot, scope) ? asList(snapshot.records) : [];
}

export function selectedLayoutRecords(state, scope) {
    const records = new Map();
    for (const kind of scopes) {
        for (const next of recordsForKind(state, scope, kind)) {
            if (typeof next?.bookId !== 'string' || typeof next?.uid !== 'string' || typeof next?.fingerprint !== 'string') continue;
            const key = matchingLayoutKey(next.bookId, next.uid, next.fingerprint);
            const prev = records.get(key);
            records.set(key, {
                ...next,
                fields: { ...(prev?.fingerprint === next.fingerprint ? prev.fields : {}), ...next.fields },
                locked: typeof next.locked === 'boolean' ? next.locked : prev?.fingerprint === next.fingerprint ? prev.locked : undefined,
            });
        }
    }
    return records;
}

function select(state, scope, kind, id) {
    const owner = scopeOwner(scope, kind);
    state.choices = state.choices.filter(c => c.kind !== kind || c.owner !== owner);
    if (id) state.choices.push({ kind, owner, id });
}

function recordFor(row, bookId, fields = layoutFields(row), locked = Boolean(row.locked)) {
    return { bookId, uid: String(row.uid), fingerprint: row.fingerprint, fields, ...(typeof locked === 'boolean' ? { locked } : {}) };
}

function rowsWithCurrentIdentity(rows, session) {
    const original = new Map(session.rows.map(x => [x.id, x]));
    return rows.map(row => {
        const prev = original.get(row.id);
        if (!prev || prev.fingerprint !== row.fingerprint || prev.book !== row.book || String(prev.uid) !== String(row.uid)) {
            throw new Error('草稿对应的条目已变化，请重新打开布局');
        }
        return [row, prev];
    });
}

export function layoutChanges(session, rows) {
    return rowsWithCurrentIdentity(rows, session).flatMap(([row, prev]) => {
        const oldFields = layoutFields(prev);
        const fields = Object.fromEntries(Object.entries(layoutFields(row)).filter(([k, v]) => v !== oldFields[k]));
        const locked = Boolean(row.locked) !== Boolean(prev.locked) ? Boolean(row.locked) : undefined;
        return Object.keys(fields).length || typeof locked === 'boolean' ? [{ row, fields, locked }] : [];
    });
}

export function newLayoutDraft(state, session, rows, kind, catalog, available) {
    const owner = scopeOwner(session.scope, kind);
    const changes = layoutChanges(session, rows);
    const ids = registerBooks(state, catalog, available, new Set(changes.map(c => c.row.book)));
    const records = new Map(recordsForKind(state, session.scope, kind).map(r => [keyOf(r.bookId, r.uid), r]));
    for (const { row, fields, locked } of changes) {
        const record = recordFor(row, ids.get(row.book), fields, null);
        const key = keyOf(record.bookId, record.uid);
        const before = records.get(key);
        records.set(key, {
            ...record, fields: { ...(before?.fingerprint === record.fingerprint ? before.fields : {}), ...fields },
            ...(typeof locked === 'boolean' ? { locked } : before?.fingerprint === record.fingerprint && typeof before.locked === 'boolean' ? { locked: before.locked } : {}),
        });
    }
    if (!changes.length) return false;
    state.drafts = state.drafts.filter(d => d.kind !== kind || d.owner !== owner);
    state.drafts.push({ kind, owner, records: [...records.values()] });
    select(state, session.scope, kind, CUSTOM);
    return true;
}

function snapshotName(state, name, kind, owner, ignore) {
    const label = typeof name === 'string' ? name.trim() : '';
    if (!label || label.length > 80) throw new Error('请输入 1 到 80 个字符的快照名称');
    if (state.snapshots.some(s => s.id !== ignore && s.owner === owner && s.scope === kind && s.name === label)) {
        throw new Error('该范围已有同名快照');
    }
    return label;
}

export function createLayoutSnapshot(state, session, { name, scope: kind, rows }, catalog, available) {
    const owner = scopeOwner(session.scope, kind);
    const pairs = rowsWithCurrentIdentity(rows, session);
    if (!pairs.length) throw new Error('没有可保存的布局条目');
    const ids = registerBooks(state, catalog, available, new Set(rows.map(row => row.book)));
    const record = {
        id: newId('s-'), name: snapshotName(state, name, kind, owner), scope: kind, owner,
        updatedAt: Date.now(), records: rows.map(row => recordFor(row, ids.get(row.book))),
    };
    state.snapshots.push(record);
    return record;
}

export function updateLayoutSnapshot(state, session, id, action, name) {
    const before = state.snapshots.find(s => s.id === id && canPickSnapshot(s, session.scope));
    if (!before) throw new Error('找不到兼容的布局快照');
    const at = state.snapshots.indexOf(before);
    if (action === 'delete') {
        state.snapshots.splice(at, 1);
        state.choices = state.choices.filter(c => c.id !== id);
        return null;
    }
    const updated = {
        ...before, name: snapshotName(state, name, before.scope, before.owner, action === 'rename' ? id : null), updatedAt: Date.now(),
        ...(action === 'duplicate' ? { id: newId('s-') } : {}),
    };
    if (action === 'rename') state.snapshots[at] = updated;
    else if (action === 'duplicate') state.snapshots.push(updated);
    else throw new Error('不支持的快照操作');
    return updated;
}

export function chooseLayoutSnapshot(state, session, id, kind) {
    if (id && !state.snapshots.some(s => s.id === id && canPickSnapshot(s, session.scope)
        && scopes.indexOf(kind) >= scopes.indexOf(s.scope))) throw new Error('快照不适用于此范围');
    select(state, session.scope, kind, id);
}

/** Only validated primitive fields. Never let a corrupted storage record escape to the native scanner. */
export function applyEntryFields(entry, fields) {
    const changes = {};
    for (const [key, lo, hi] of [['position', 0, 7], ['depth', 0, 10000], ['order', -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER], ['role', 0, 2]]) {
        const val = fields?.[key];
        if (Number.isSafeInteger(val) && val >= lo && val <= hi && val !== entry[key]) changes[key] = val;
    }
    if (owns(fields, 'disabled') && typeof fields.disabled === 'boolean' && fields.disabled !== Boolean(entry.disable)) changes.disable = fields.disabled;
    if (typeof fields?.outletName === 'string' && fields.outletName.length <= 120 && fields.outletName !== (entry.outletName ?? '')) changes.outletName = fields.outletName;
    return Object.keys(changes).length ? { ...entry, ...changes } : entry;
}

/** Apply only to request-local arrays. Never mutate or fetch the source books. */
export function applyLayoutEntries(buckets, context, available = []) {
    const state = readLayoutState(context.extensionSettings);
    const records = selectedLayoutRecords(state, layoutScope(context));
    if (!records.size) return;
    const catalog = new Map();
    const targetIds = new Set([...records.values()].map(r => r.bookId));
    const wantedRows = new Set([...records.values()].map(r => keyOf(r.bookId, r.uid)));
    const availableNames = new Set(available);
    const registry = asList(state.books).filter(b => b && targetIds.has(b.id));
    const exactNames = new Set(registry.map(b => b.name));
    const inspectAliases = registry.some(b => b.signature && !availableNames.has(b.name));
    const seen = new Set(), duplicate = new Set();
    for (const bucket of buckets) {
        for (const entry of bucket) {
            if (!entry.world || entry.uid == null || (!inspectAliases && !exactNames.has(entry.world))) continue;
            if (!catalog.has(entry.world)) catalog.set(entry.world, []);
            catalog.get(entry.world).push([String(entry.uid), entry]);
            const lookup = keyOf(entry.world, entry.uid);
            if (seen.has(lookup)) duplicate.add(lookup);
            seen.add(lookup);
        }
    }
    const bookIds = layoutBookIds(state, catalog, available);
    for (const bucket of buckets) {
        for (let i = 0; i < bucket.length; i++) {
            const entry = bucket[i], bookId = bookIds.get(entry.world);
            if (!bookId || !wantedRows.has(keyOf(bookId, entry.uid)) || duplicate.has(keyOf(entry.world, entry.uid))) continue;
            const record = records.get(matchingLayoutKey(bookId, entry.uid, fingerprintEntry(entry)));
            if (record) {
                bucket[i] = applyEntryFields(entry, record.fields);
            }
        }
    }
}
