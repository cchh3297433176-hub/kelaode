import { captureTarget, indexBook, judgeTarget } from './worldbook-identity.js';

const CHAT_KEY = 'kelaode_worldbook_controls';
const SNAPSHOT_KEY = 'kelaode_worldbook_snapshots';

function chatControls(metadata) {
    const controls = metadata?.[CHAT_KEY];
    return Array.isArray(controls) ? controls.filter(control => typeof control?.name === 'string') : [];
}

export function getBookControl(metadata, name) {
    return chatControls(metadata).find(control => control.name === name) ?? {};
}

export function effectiveWorldbookNames(bound, metadata, available) {
    // v2.11 stored a combined quick-toggle as "enabled". Retain its injection
    // decision until the user makes an independent choice; do not rewrite old data.
    const names = new Set(bound);
    for (const control of chatControls(metadata)) {
        const { name } = control;
        const enabled = typeof control.injectionEnabled === 'boolean' ? control.injectionEnabled : control.enabled;
        if (enabled === false) names.delete(name);
        if (enabled === true && available?.includes(name)) names.add(name);
    }
    return [...names];
}

export function regexWorldbookNames(bound, metadata, available) {
    const names = new Set(bound);
    // A legacy quick activation of an unbound book used to install its regex.
    // Preserve this older explicit participation. A legacy pause never removes
    // a bound book's display/send filter, and new injection-only switches never
    // install or remove a regex.
    for (const { name, enabled } of chatControls(metadata)) {
        if (enabled === true && available?.includes(name)) names.add(name);
    }
    return [...names];
}

export function writeBookControl(context, chatId, name, patch) {
    if (!chatId || context.chatId !== chatId || !context.chatMetadata) {
        throw new Error('聊天已切换，请重新打开');
    }
    const metadata = context.chatMetadata;
    const current = getBookControl(metadata, name);
    const control = { ...current, ...patch, name };
    const remaining = chatControls(metadata).filter(item => item.name !== name);
    if (typeof control.enabled === 'boolean' || typeof control.injectionEnabled === 'boolean' || control.snapshot || Object.keys(control.groupStates ?? {}).length) remaining.push(control);
    if (remaining.length) metadata[CHAT_KEY] = remaining;
    else delete metadata[CHAT_KEY];
    context.saveMetadataDebounced();
}

export function readSnapshots(book) {
    const snapshots = book?.extensions?.[SNAPSHOT_KEY];
    if (!Array.isArray(snapshots)) return [];
    return snapshots.filter(snapshot => typeof snapshot?.name === 'string'
        && typeof snapshot.id === 'string' && snapshot.states && typeof snapshot.states === 'object');
}

export function entryFingerprint(entry) {
    // An entry UID can be reused after a deletion. Match its title/keys as well.
    const identity = JSON.stringify([
        entry.comment ?? '', entry.key ?? [], entry.keysecondary ?? [], entry.comment ? '' : entry.content ?? '',
    ]);
    let hash = 2166136261;
    for (let i = 0; i < identity.length; i++) hash = Math.imul(hash ^ identity.charCodeAt(i), 16777619);
    return hash >>> 0;
}

export function snapshotEntryDisabled(snapshot, entry, groupStates) {
    const group = Object.hasOwn(groupStates ?? {}, entry.uid) ? groupStates[entry.uid] : null;
    if (group?.fingerprint === entryFingerprint(entry) && typeof group.disabled === 'boolean') return group.disabled;
    const state = Object.hasOwn(snapshot?.states ?? {}, entry.uid) ? snapshot.states[entry.uid] : null;
    return state?.fingerprint === entryFingerprint(entry) && typeof state.disabled === 'boolean'
        ? state.disabled
        : Boolean(entry.disable);
}

export function storeSnapshot(book, name, states, members) {
    const existing = readSnapshots(book);
    if (existing.some(snapshot => snapshot.name === name)) throw new Error('已有同名快照，请换个名字');
    const id = Array.from(crypto.getRandomValues(new Uint32Array(2))).join('-');
    const entries = Object.values(book.entries ?? {});
    const saved = {
        id,
        name,
        ...(members ? { kind: 'group' } : {}),
        states: Object.fromEntries(entries.filter(entry => !members || (
            members.has(entry.uid) && states.get(entry.uid)?.fingerprint === entryFingerprint(entry)
        )).map(entry => {
            const draft = states.get(entry.uid);
            const fingerprint = entryFingerprint(entry);
            return [entry.uid, { fingerprint, disabled: draft?.fingerprint === fingerprint ? draft.disabled : Boolean(entry.disable) }];
        })),
    };
    if (members && !Object.keys(saved.states).length) throw new Error('请选择仍存在的分组条目');
    return { ...book, extensions: { ...book.extensions, [SNAPSHOT_KEY]: [...existing, saved] } };
}

export function captureSnapshotState(entry, disabled, draftFor = null) {
    return {
        fingerprint: entryFingerprint(entry),
        disabled,
        ...(draftFor ? { draftFor } : {}),
    };
}

/** 打开快照弹窗时冻结的逐条目标证据；只存内存，不写书、不进历史快照格式。 */
export function captureSnapshotTargets(book) {
    const index = indexBook(book);
    const targets = new Map();
    for (const uid of index.entries.keys()) targets.set(uid, captureTarget(index, uid));
    return targets;
}

/**
 * 保存前核对：全快照核对打开时纳入的全部原对象；分组只核对本次所选成员。
 * 目标身份失效、重复/坏标，或保存依赖的旧散列字段已变，整次拒绝。
 * 外部纯新增不在 targets 中，由 storeSnapshot 按当前盘值纳入（不套旧草稿）。
 */
export function validateSnapshotDraft(currentBook, states, members, targets) {
    const index = indexBook(currentBook);
    const draft = states instanceof Map ? states : new Map(Object.entries(states || {}));
    const savedTargets = targets instanceof Map ? targets : new Map(Object.entries(targets || {}));
    const selected = members ? new Set([...members].map(Number)) : null;
    if (selected && !selected.size) throw new Error('请选择仍存在的分组条目');
    const uids = selected ? [...selected] : [...savedTargets.keys()].map(Number);
    for (const uid of uids) {
        const target = savedTargets.get(uid) ?? savedTargets.get(String(uid));
        if (!target || !target.present) throw new Error('快照目标已变化，请重新打开');
        const relation = judgeTarget(target, index);
        if (relation !== 'same' && relation !== 'compatible') {
            throw new Error('快照目标已被删除、替换或重复，请重新打开');
        }
        const current = index.entries.get(uid);
        const state = draft.get(uid) ?? draft.get(String(uid));
        if (!current || !state || state.fingerprint !== entryFingerprint(current.raw)) {
            throw new Error('快照目标所依赖的状态已变化，请重新打开');
        }
        // 每笔草稿绑定它生成时看到的那条对象：一次只保存所选成员的分组不会替未选成员
        // 重新签发草稿；未选成员在期间被同 UID 的另一个对象替换后，切回全快照再存必须拒绝。
        if (state.draftFor) {
            const draftRelation = judgeTarget(state.draftFor, index);
            if (draftRelation !== 'same' && draftRelation !== 'compatible') {
                throw new Error('快照草稿对应的条目已变化，请重新打开');
            }
        }
    }
    return true;
}

export function applyEntryGroup(context, chatId, name, book, group) {
    const control = getBookControl(context.chatMetadata, name);
    const changes = Object.values(book.entries ?? {}).flatMap(entry => {
        const state = Object.hasOwn(group.states, entry.uid) ? group.states[entry.uid] : null;
        return state?.fingerprint === entryFingerprint(entry) ? [[entry.uid, state]] : [];
    });
    if (!changes.length) throw new Error('分组里的条目已找不到，请重新保存');
    writeBookControl(context, chatId, name, { groupStates: { ...control.groupStates, ...Object.fromEntries(changes) } });
}
