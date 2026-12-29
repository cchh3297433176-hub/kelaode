// worldbook-structure.js
// R9-B2：结构操作（新建/复制/删除/排序/批量）的纯计划与核对。
// 只认条目自身标记和冻结的行证据；不读顶层旧表，不补身份。
import {
    ENTRY_TAG,
    captureTarget,
    cloneValue,
    entrySnapshot,
    freshTag,
    indexBook,
    judgeTarget,
    parseUid,
    sameFieldValue,
    stableStringify,
    useTags,
} from './worldbook-identity.js';

/** 这本书下一个可用的 UID：按磁盘上现有合法 UID 的最大值 +1。 */
export function nextUidOf(data) {
    let max = -1;
    for (const [key, raw] of Object.entries(data?.entries || {})) {
        const row = parseUid(raw, key);
        if (row.uid !== null) max = Math.max(max, row.uid);
        else if (row.keyNumber !== null) max = Math.max(max, row.keyNumber);
    }
    return max + 1;
}

// 与 state.js 的 WI_POSITION_MAP / ui.js 的分组键保持同一口径。
const POSITION_KEYS = {
    0: 'before_character_definition',
    1: 'after_character_definition',
    2: 'before_author_note',
    3: 'after_author_note',
    4: 'at_depth',
    5: 'before_example_messages',
    6: 'after_example_messages',
};

/** 排序弹窗的分组键：位置 + @D 深度，与 UI 的分组口径一致。 */
export function groupKeyOf(entry) {
    const position = typeof entry?.position === 'number' ? entry.position : 1;
    const name = POSITION_KEYS[position] || 'after_character_definition';
    if (name === 'at_depth') return `at_depth_${entry?.depth ?? 0}`;
    return name;
}

/**
 * 结构操作的目标核对：同实例同 UID，身份（标记/唯一性/实际键）一致，
 * 且整条持久内容（不含标记）与冻结快照一致。非展示字段变化也算变化。
 */
export function verifyFrozenTarget(index, target) {
    const uid = Number(target?.uid);
    const current = captureTarget(index, uid);
    if (!current.present) return { ok: false, uid, reason: 'missing-target' };
    if (current.ambiguous || target.ambiguous) return { ok: false, uid, reason: 'ambiguous' };
    if (target.key != null && String(current.key) !== String(target.key)) {
        return { ok: false, uid, reason: 'stale-target' };
    }
    const expectedTag = target.tag || '';
    if ((expectedTag || current.tag) && expectedTag !== current.tag) {
        return { ok: false, uid, reason: 'stale-target' };
    }
    if (target.snapshot != null && current.snapshot !== target.snapshot) {
        return { ok: false, uid, reason: 'changed' };
    }
    return { ok: true, uid, key: current.key, tag: current.tag };
}

/** 结构操作的目标证据：只从冻结行/会话证据取，不从旧面板或顶层表补身份。 */
export function captureRowEvidence(entry, extra = {}) {
    const uid = Number(entry?.uid);
    if (!Number.isFinite(uid)) return null;
    return {
        uid,
        tag: typeof entry?.kelaodeEntryId === 'string' && entry.kelaodeEntryId.trim()
            ? entry.kelaodeEntryId
            : '',
        ambiguous: false,
        snapshot: entrySnapshot(entry, uid),
        key: String(uid),
        ...extra,
    };
}

/** 新建条目的计划：按锁内磁盘最大 UID +1，并分配本书未用过的全新自有标记。 */
export function planCreateEntry(diskData, template) {
    const index = indexBook(diskData || {});
    const uid = nextUidOf(diskData);
    const tag = freshTag(useTags(index));
    const entry = { ...cloneValue(template || {}), uid, [ENTRY_TAG]: tag };
    return { uid, tag, entry, snapshot: entrySnapshot(entry, uid), key: String(uid) };
}

/** 删除条目的计划：目标必须与冻结身份/完整快照一致；旧顶层表原样保留。 */
export function planDeleteEntries(diskData, targets) {
    const index = indexBook(diskData || {});
    const entries = { ...(diskData?.entries || {}) };
    const removed = [];
    const failed = [];
    for (const target of targets || []) {
        const verdict = verifyFrozenTarget(index, target);
        if (!verdict.ok) {
            failed.push({ uid: Number(target?.uid), reason: verdict.reason });
            continue;
        }
        delete entries[String(verdict.key)];
        removed.push(verdict.uid);
    }
    return {
        ok: failed.length === 0,
        removed,
        failed,
        data: { ...(diskData || {}), entries },
    };
}

/** 复制条目的计划：来源必须与冻结身份/完整快照一致；副本分配新 UID 与全新标记。 */
export function planCopyEntry(diskData, target) {
    const index = indexBook(diskData || {});
    const verdict = verifyFrozenTarget(index, target);
    if (!verdict.ok) return { ok: false, reason: verdict.reason, uid: verdict.uid };
    const source = index.entries.get(verdict.uid).raw;
    const uid = nextUidOf(diskData);
    const tag = freshTag(useTags(index));
    const copy = {
        ...cloneValue(source),
        uid,
        comment: `${source.comment || '条目'} (副本)`,
        [ENTRY_TAG]: tag,
    };
    return {
        ok: true,
        uid,
        tag,
        entry: copy,
        snapshot: entrySnapshot(copy, uid),
        sourceUid: verdict.uid,
        sourceTag: index.entries.get(verdict.uid).tag || '',
        sourceSnapshot: index.entries.get(verdict.uid).snapshot,
    };
}

/** 导入/覆盖时给每个进入的条目重新分配全新自有标记；旧标与旧顶层表不沿用。 */
export function rekeyEntries(entries) {
    const used = new Set();
    const out = {};
    for (const [key, raw] of Object.entries(entries || {})) {
        const copy = cloneValue(raw);
        const tag = freshTag(used);
        used.add(tag);
        copy[ENTRY_TAG] = tag;
        out[key] = copy;
    }
    return out;
}

/**
 * 字段级结构写入计划（排序/批量/整表重排共用）。
 * items: [{ uid, evidence, fields: { field: to }, origins: { field: from } }]
 * evidence 只要求身份（同标/无标整条一致）；字段本身再按三方比较。
 * compatible 且真正写入时，同笔补一个本书未用过的新标记。
 */
export function planFieldChanges(diskData, items) {
    const index = indexBook(diskData || {});
    const used = useTags(index);
    const writes = new Map();
    const keys = new Map();
    const receipts = [];
    const conflicts = [];
    const expectedByUid = new Map();
    const changes = [];

    for (const item of items || []) {
        const uid = Number(item?.uid);
        const fields = item?.fields || {};
        const fieldNames = Object.keys(fields);
        if (!fieldNames.length) continue;
        const relation = judgeTarget(item.evidence, index);
        if (relation !== 'same' && relation !== 'compatible') {
            for (const field of fieldNames) {
                receipts.push({ uid, field, kind: 'reject', reason: relation });
            }
            conflicts.push({
                uid, fields: fieldNames, staleIdentity: true, reason: relation,
                local: cloneValue(fields), origins: cloneValue(item.origins || {}),
            });
            continue;
        }
        const target = index.entries.get(uid);
        // 同一个唯一标记的开关已打开时无需写，不能把重复提交记作冲突。
        // 不放宽任何真实写入、换标、无标或多字段操作的核验。
        if (relation === 'same' && fieldNames.length === 1 && fields.excludeRecursion === true
            && target.raw.excludeRecursion === true) {
            receipts.push({ uid, field: 'excludeRecursion', kind: 'already', value: true });
            continue;
        }
        if (item.evidence?.snapshot != null && target.snapshot !== item.evidence.snapshot) {
            for (const field of fieldNames) {
                receipts.push({ uid, field, kind: 'reject', reason: 'changed' });
            }
            conflicts.push({
                uid, fields: fieldNames, staleIdentity: true, reason: 'changed',
                local: cloneValue(fields), origins: cloneValue(item.origins || {}),
            });
            continue;
        }
        const box = {};
        const written = [];
        for (const field of fieldNames) {
            const to = fields[field];
            const from = item.origins ? item.origins[field] : undefined;
            const diskPresent = Object.hasOwn(target.raw, field);
            const diskValue = diskPresent ? target.raw[field] : null;
            if (sameFieldValue(field, target.raw[field], to)) {
                receipts.push({ uid, field, kind: 'already', value: cloneValue(to) });
                continue;
            }
            if (sameFieldValue(field, target.raw[field], from)) {
                box[field] = cloneValue(to);
                written.push(field);
                receipts.push({ uid, field, kind: 'write', value: cloneValue(to) });
                continue;
            }
            receipts.push({ uid, field, kind: 'conflict', value: cloneValue(to), diskValue, diskPresent });
            conflicts.push({
                uid, fields: [field], diskValue, diskPresent,
                local: { [field]: cloneValue(to) }, origins: { [field]: cloneValue(from) },
            });
        }
        if (!written.length) continue;
        const changeFields = {};
        for (const field of written) {
            changeFields[field] = {
                from: item.origins ? cloneValue(item.origins[field]) : undefined,
                to: cloneValue(fields[field]),
            };
        }
        if (relation === 'compatible') {
            const tag = freshTag(used);
            used.add(tag);
            box[ENTRY_TAG] = tag;
            expectedByUid.set(uid, { tag, tagged: true, originTag: '' });
        } else {
            const tag = target.tag || '';
            expectedByUid.set(uid, { tag, tagged: false, originTag: tag });
        }
        writes.set(uid, box);
        keys.set(uid, target.key);
        changes.push({
            uid,
            tag: expectedByUid.get(uid)?.tag || target.tag || '',
            fields: changeFields,
        });
    }
    return { writes, keys, receipts, conflicts, expectedByUid, changes };
}

/**
 * 排序弹窗的计划：以打开时冻结的分组为原子单位。
 * 同组任一成员身份/成员集合/原 order 对不上 → 整组不写；独立组仍可成功。
 */
export function planSortGroups(diskData, groups, orders) {
    const index = indexBook(diskData || {});
    const used = useTags(index);
    const result = {
        writes: new Map(),
        keys: new Map(),
        receipts: [],
        conflicts: [],
        expectedByUid: new Map(),
        groups: [],
        changes: [],
    };
    const readOrder = uid => (orders instanceof Map ? orders.get(Number(uid)) : orders?.[uid]);

    for (const group of groups || []) {
        const members = group.items || [];
        const changes = [];
        for (const member of members) {
            const next = readOrder(member.uid);
            if (typeof next === 'number' && next !== (member.order ?? 0)) {
                changes.push({ member, next });
            }
        }
        if (!changes.length) {
            result.groups.push({ key: group.key, status: 'none' });
            continue;
        }
        let reason = null;
        const diskMembers = [];
        for (const [uid, target] of index.entries) {
            if (groupKeyOf(target.raw) === group.key) diskMembers.push(uid);
        }
        const frozenUids = members.map(member => Number(member.uid)).sort((a, b) => a - b);
        if (diskMembers.sort((a, b) => a - b).join(',') !== frozenUids.join(',')) {
            reason = 'membership-changed';
        }
        if (!reason) {
            for (const member of members) {
                const relation = judgeTarget(member.evidence, index);
                if (relation !== 'same' && relation !== 'compatible') { reason = relation; break; }
                const target = index.entries.get(Number(member.uid));
                if (!target) { reason = 'missing-target'; break; }
                if (groupKeyOf(target.raw) !== group.key) { reason = 'membership-changed'; break; }
                if ((target.raw.order ?? 0) !== (member.order ?? 0)) { reason = 'order-changed'; break; }
            }
        }
        if (reason) {
            result.groups.push({ key: group.key, status: 'conflict', reason });
            const changed = new Map(changes.map(({ member, next }) => [Number(member.uid), next]));
            for (const member of members) {
                const uid = Number(member.uid);
                result.conflicts.push({
                    uid,
                    fields: ['order'],
                    staleIdentity: true,
                    reason,
                    local: { order: changed.has(uid) ? changed.get(uid) : (member.order ?? 0) },
                    origins: { order: member.order ?? 0 },
                });
            }
            for (const member of members) {
                result.receipts.push({ uid: Number(member.uid), field: 'order', kind: 'reject', reason });
            }
            continue;
        }
        let groupChanged = 0;
        for (const { member, next } of changes) {
            const uid = Number(member.uid);
            const target = index.entries.get(uid);
            const relation = judgeTarget(member.evidence, index);
            if (sameFieldValue('order', target.raw.order, next)) {
                result.receipts.push({ uid, field: 'order', kind: 'already', value: next });
                continue;
            }
            const box = { order: next };
            result.receipts.push({ uid, field: 'order', kind: 'write', value: next });
            if (relation === 'compatible') {
                const tag = freshTag(used);
                used.add(tag);
                box[ENTRY_TAG] = tag;
                result.expectedByUid.set(uid, { tag, tagged: true, originTag: '' });
            } else {
                const tag = target.tag || '';
                result.expectedByUid.set(uid, { tag, tagged: false, originTag: tag });
            }
            result.writes.set(uid, box);
            result.keys.set(uid, target.key);
            result.changes.push({
                uid,
                tag: result.expectedByUid.get(uid)?.tag || target.tag || '',
                fields: { order: { from: member.order ?? 0, to: next } },
            });
            groupChanged += 1;
        }
        result.groups.push({ key: group.key, status: groupChanged ? 'ok' : 'none' });
    }
    return result;
}

function storedFieldRecord(raw, field) {
    const present = !!raw && Object.hasOwn(raw, field);
    return { present, value: present ? raw[field] : undefined };
}

function sameStoredRecord(aPresent, aValue, bPresent, bValue) {
    return aPresent === bPresent && stableStringify(aValue) === stableStringify(bValue);
}

/**
 * 扩展更新（快照/随机组/配套正则）的后置条件：只比较本次真正改动的顶层字段与条目字段。
 * 外页随后新增无关条目或修改无关字段，不得把已确认落盘的本笔操作拖成永远未确认。
 */
export function createBookUpdatePostcondition(baseline, next, options = {}) {
    const before = baseline && typeof baseline === 'object' ? baseline : {};
    const after = next && typeof next === 'object' ? next : {};
    const top = [];
    const topKeys = new Set([...Object.keys(before), ...Object.keys(after)]);
    topKeys.delete('entries');
    for (const key of topKeys) {
        const from = storedFieldRecord(before, key);
        const to = storedFieldRecord(after, key);
        if (sameStoredRecord(from.present, from.value, to.present, to.value)) continue;
        top.push({ key, fromPresent: from.present, from: cloneValue(from.value),
            toPresent: to.present, to: cloneValue(to.value) });
    }
    const beforeIndex = indexBook(before);
    const afterIndex = indexBook(after);
    const entries = [];
    const uids = new Set([...beforeIndex.entries.keys(), ...afterIndex.entries.keys()]);
    for (const uid of uids) {
        const oldTarget = beforeIndex.entries.get(uid);
        const newTarget = afterIndex.entries.get(uid);
        if (!oldTarget && newTarget) {
            entries.push({ uid, kind: 'added', key: newTarget.key, tag: newTarget.tag, snapshot: newTarget.snapshot });
            continue;
        }
        if (oldTarget && !newTarget) {
            entries.push({ uid, kind: 'removed', key: oldTarget.key, tag: oldTarget.tag, snapshot: oldTarget.snapshot });
            continue;
        }
        if (!oldTarget || !newTarget) continue;
        const fields = {};
        const names = new Set([...Object.keys(oldTarget.raw), ...Object.keys(newTarget.raw)]);
        names.delete('uid');
        for (const field of names) {
            const from = storedFieldRecord(oldTarget.raw, field);
            const to = storedFieldRecord(newTarget.raw, field);
            if (sameStoredRecord(from.present, from.value, to.present, to.value)) continue;
            fields[field] = { fromPresent: from.present, from: cloneValue(from.value),
                toPresent: to.present, to: cloneValue(to.value) };
        }
        if (Object.keys(fields).length) {
            const fromTarget = captureTarget(beforeIndex, uid);
            const toTarget = captureTarget(afterIndex, uid);
            entries.push({
                uid,
                kind: 'changed',
                fromTag: fromTarget.tag || '',
                toTag: toTarget.tag || '',
                fromKey: fromTarget.key != null ? String(fromTarget.key) : null,
                toKey: toTarget.key != null ? String(toTarget.key) : null,
                fromAmbiguous: !!fromTarget.ambiguous,
                toAmbiguous: !!toTarget.ambiguous,
                fromSnapshot: fromTarget.snapshot,
                ...(toTarget.tag ? {} : { toSnapshot: toTarget.snapshot }),
                fields,
            });
        }
    }
    // 只改顶层设置（例如随机组只改标签/轮换）时没有 changed 条目，但本次操作仍依赖
    // 这些组内条目的身份：写后回读与后续未确认核对都要确认它们仍是写前那批对象。
    const identity = [];
    const seenDependencies = new Set();
    for (const dependency of options.dependencies || []) {
        const uid = Number(dependency && typeof dependency === 'object' ? dependency.uid : dependency);
        if (!Number.isFinite(uid) || seenDependencies.has(uid)) continue;
        seenDependencies.add(uid);
        const toTarget = captureTarget(afterIndex, uid);
        if (!toTarget.present) {
            identity.push({ uid, missing: true });
            continue;
        }
        identity.push({
            uid,
            tag: toTarget.tag || '',
            key: toTarget.key != null ? String(toTarget.key) : null,
            ambiguous: !!toTarget.ambiguous,
            ...(toTarget.tag ? {} : { snapshot: toTarget.snapshot }),
        });
    }
    return { kind: 'book-update', expected: { top, entries, identity } };
}

/** 结构操作结果未知时，用后续权威读只读核对操作后置条件。 */
export function checkStructurePostcondition(pending, data) {
    const index = data ? indexBook(data) : null;
    const present = uid => !!(index && index.entries.has(Number(uid)));
    const matchesTarget = (expected) => {
        const current = captureTarget(index, expected.uid);
        if (!current.present) return 'missing';
        if (current.ambiguous) return 'ambiguous';
        if ((expected.tag || '') !== (current.tag || '')) return 'tag';
        if (expected.snapshot != null && current.snapshot !== expected.snapshot) return 'content';
        return 'same';
    };
    switch (pending?.kind) {
        case 'create-entry': {
            if (!index) return 'blocked';
            const state = matchesTarget(pending.expected);
            if (state === 'missing') return 'not-applied';
            return state === 'same' ? 'applied' : 'blocked';
        }
        case 'delete-entry': {
            if (!index) return 'blocked';
            if (!present(pending.expected.uid)) return 'applied';
            return matchesTarget(pending.expected) === 'same' ? 'not-applied' : 'blocked';
        }
        case 'copy-entry': {
            if (!index) return 'blocked';
            const copyState = matchesTarget(pending.expected.copy);
            if (copyState === 'same') return 'applied';
            if (copyState !== 'missing') return 'blocked';
            return matchesTarget(pending.expected.source) === 'same' ? 'not-applied' : 'blocked';
        }
        case 'field-changes': {
            if (!index) return 'blocked';
            const changes = pending.expected.changes || [];
            if (!changes.length) return 'not-applied';
            let applied = 0;
            let unchanged = 0;
            for (const change of changes) {
                const target = index.entries.get(Number(change.uid));
                if (!target) return 'blocked';
                if (change.tag && target.tag !== change.tag) return 'blocked';
                for (const [field, pair] of Object.entries(change.fields || {})) {
                    if (sameFieldValue(field, target.raw[field], pair.to)) applied += 1;
                    else if (sameFieldValue(field, target.raw[field], pair.from)) unchanged += 1;
                    else return 'blocked';
                }
            }
            const total = applied + unchanged;
            if (!total) return 'not-applied';
            if (applied === total) return 'applied';
            if (unchanged === total) return 'not-applied';
            return 'blocked';
        }
        case 'create-book':
        case 'import-new': {
            if (!data) return 'not-applied';
            return stableStringify(data.entries || {}) === pending.expected.entriesStable ? 'applied' : 'blocked';
        }
        case 'import-overwrite': {
            if (!data) return pending.baselineStable ? 'blocked' : 'not-applied';
            if (stableStringify(data.entries || {}) === pending.expected.entriesStable
                && (pending.expected.extensionsStable == null
                    || stableStringify(data.extensions || {}) === pending.expected.extensionsStable)) {
                return 'applied';
            }
            if (pending.baselineStable && stableStringify(data) === pending.baselineStable) return 'not-applied';
            return 'blocked';
        }
        case 'delete-book': {
            if (!data) return 'applied';
            if (pending.baselineStable && stableStringify(data) === pending.baselineStable) return 'not-applied';
            return 'blocked';
        }
        case 'rename-book': {
            if (!data) return 'not-applied';
            return stableStringify(data) === pending.expected.dataStable ? 'applied' : 'blocked';
        }
        case 'book-update': {
            if (!data) return 'blocked';
            const index = indexBook(data);
            const identityMatches = (item) => {
                if (item.missing) return false;
                const current = captureTarget(index, item.uid);
                if (!current.present || current.ambiguous) return false;
                if ((item.tag || '') !== (current.tag || '')) return false;
                if (item.key != null && String(current.key) !== String(item.key)) return false;
                if (!item.tag && item.snapshot != null && current.snapshot !== item.snapshot) return false;
                return true;
            };
            // 已由 changed 完整核验的目标（前后身份 + 全部变更字段）不再套用只适合写后身份的前置判断：
            // 否则首次补标未落盘、原盘逐项未变时到不了 not-applied，会一直卡住同书后续保存。
            const changedUids = new Set((pending.expected?.entries || [])
                .filter(item => item.kind === 'changed').map(item => Number(item.uid)));
            for (const item of pending.expected?.identity || []) {
                if (changedUids.has(Number(item.uid))) continue;
                if (!identityMatches(item)) return 'blocked';
            }
            let applied = 0;
            let unchanged = 0;
            let total = 0;
            const expectValue = (currentPresent, currentValue, fromPresent, fromValue, toPresent, toValue) => {
                if (sameStoredRecord(currentPresent, currentValue, toPresent, toValue)) return 'applied';
                if (sameStoredRecord(currentPresent, currentValue, fromPresent, fromValue)) return 'unchanged';
                return 'blocked';
            };
            for (const item of pending.expected?.top || []) {
                total += 1;
                const state = expectValue(Object.hasOwn(data, item.key), data[item.key],
                    item.fromPresent, item.from, item.toPresent, item.to);
                if (state === 'blocked') return 'blocked';
                if (state === 'applied') applied += 1;
                else unchanged += 1;
            }
            for (const item of pending.expected?.entries || []) {
                if (item.kind === 'added') {
                    total += 1;
                    const current = captureTarget(index, item.uid);
                    if (!current.present) unchanged += 1;
                    else if (!current.ambiguous && current.tag === (item.tag || '')
                        && current.snapshot === item.snapshot && String(current.key) === String(item.key)) applied += 1;
                    else return 'blocked';
                } else if (item.kind === 'removed') {
                    total += 1;
                    const current = captureTarget(index, item.uid);
                    if (!current.present) applied += 1;
                    else if (!current.ambiguous && current.tag === (item.tag || '')
                        && current.snapshot === item.snapshot && String(current.key) === String(item.key)) unchanged += 1;
                    else return 'blocked';
                } else if (item.kind === 'changed') {
                    const current = captureTarget(index, item.uid);
                    if (!current.present || current.ambiguous) return 'blocked';
                    const identityOf = (tag, key, ambiguous, snapshot) => !ambiguous
                        && (tag === undefined || (current.tag || '') === (tag || ''))
                        && (key == null || String(current.key) === String(key))
                        && (tag || snapshot == null || current.snapshot === snapshot);
                    const atTo = identityOf(item.toTag, item.toKey, item.toAmbiguous, item.toSnapshot);
                    const atFrom = identityOf(item.fromTag, item.fromKey, item.fromAmbiguous, item.fromSnapshot);
                    const target = index.entries.get(Number(item.uid));
                    let allTo = true;
                    let allFrom = true;
                    for (const [field, pair] of Object.entries(item.fields || {})) {
                        const currentField = storedFieldRecord(target.raw, field);
                        if (!sameStoredRecord(currentField.present, currentField.value,
                            pair.toPresent, pair.to)) allTo = false;
                        if (!sameStoredRecord(currentField.present, currentField.value,
                            pair.fromPresent, pair.from)) allFrom = false;
                    }
                    total += 1;
                    // 身份与字段都要落在同一边：写到一半或换了标/内容，都算证据不足。
                    if (allTo && atTo) applied += 1;
                    else if (allFrom && atFrom) unchanged += 1;
                    else return 'blocked';
                }
            }
            if (!total) return 'not-applied';
            if (applied === total) return 'applied';
            if (unchanged === total) return 'not-applied';
            return 'blocked';
        }
        default:
            return 'blocked';
    }
}
