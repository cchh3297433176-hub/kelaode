// worldbook-identity.js
// R9-B1：条目身份的唯一纯函数来源。不依赖宿主、Actions、UI 或 I/O。
//
// 判定口径：
//   - 只认条目自身的 kelaodeEntryId。顶层 kelaodeEntryIds 只做诊断，缺失、残留、
//     冲突都不参与放行或否决，也不新建、不更新、不删键。
//   - 身份先按「同书实例、同 UID」定位目标，再比较两边的真实标记：
//       同标且各自唯一          same
//       一侧有标/换标/缺条      stale-target
//       任一侧重复/坏标/键冲突  ambiguous
//       双无标且整条持久数据一致 compatible
//       双无标但任一持久字段变了 needs-relocate
//   - 整条比较以原始持久字段为准：对象键序稳定、数组保序，未知扩展原样保留，
//     缺失与 null 保持区别；仅对宿主/面板共有的缺省字段按同一套默认值解释。
export const ENTRY_TAG = 'kelaodeEntryId';
export const ENTRY_TAGS_KEY = 'kelaodeEntryIds';

// 身份凭据不是用户字段：任何通用 patch 都不能改。
export const RESERVED_FIELDS = new Set(['uid', ENTRY_TAG]);

export const DEFAULT_FIELDS = {
    content: '',
    comment: '',
    key: [],
    disable: false,
    constant: false,
    order: 0,
    position: 1,
    depth: 4,
};

// 开关类字段：写错条目代价最直接（把别人的条目关掉），阶段 A 的逐字段合并仍按它判风险。
export const FLAG_FIELDS = new Set([
    'disable', 'constant', 'selective', 'excludeRecursion', 'preventRecursion',
    'delayUntilRecursion', 'useProbability', 'vectorized', 'addMemo',
    'caseSensitive', 'matchWholeWords', 'useGroupScoring',
]);

// 键序无关的序列化：内容比较专用，不依赖 worldbook-io，避免纯函数模块被宿主 import 拖住。
export function stableStringify(value) {
    if (value === undefined) return 'undefined';
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? String(value);
    if (Array.isArray(value)) return `[${value.map(item => stableStringify(item)).join(',')}]`;
    const keys = Object.keys(value).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

export function cloneValue(value) {
    if (Array.isArray(value)) return value.map(item => cloneValue(item));
    if (value && typeof value === 'object') {
        const out = {};
        for (const key of Object.keys(value)) out[key] = cloneValue(value[key]);
        return out;
    }
    return value;
}

// 归一化比较口径：缺省字段按同一套默认值解释，未知字段缺省为 null。
export function normField(field, value) {
    if (value === undefined) {
        if (Object.hasOwn(DEFAULT_FIELDS, field)) return cloneValue(DEFAULT_FIELDS[field]);
        return null;
    }
    return value;
}

function sameField(field, a, b) {
    return stableStringify(normField(field, a)) === stableStringify(normField(field, b));
}

/**
 * 字段级相等：已知缺省字段沿用 A 的统一口径（缺省=默认值）；
 * 未知扩展保留「缺失」与 null 的区别，不做默认值折叠。
 */
export function sameFieldValue(field, a, b) {
    if (Object.hasOwn(DEFAULT_FIELDS, field)) return sameField(field, a, b);
    const hasA = a !== undefined;
    const hasB = b !== undefined;
    if (hasA !== hasB) return false;
    return stableStringify(a) === stableStringify(b);
}

// 宿主条目的实际键只接受规范十进制（无前导零）。别名键、键/uid 错位都不作为可写目标。
const CANONICAL_KEY = /^(0|[1-9]\d*)$/;

function canonicalKeyNumber(key) {
    if (typeof key === 'number') return Number.isSafeInteger(key) && key >= 0 ? key : null;
    if (typeof key !== 'string' || !CANONICAL_KEY.test(key)) return null;
    const value = Number(key);
    return Number.isSafeInteger(value) ? value : null;
}

// 显式 uid 只接受安全非负整数或等价的规范数字串；布尔、数组、空串、null、
// 前导零、带空白、指数写法、小数与超过 MAX_SAFE_INTEGER 都算异常值。
function parseUidValue(rawUid) {
    if (typeof rawUid === 'number') {
        return Number.isSafeInteger(rawUid) && rawUid >= 0
            ? { valid: true, uid: rawUid }
            : { valid: false, uid: null };
    }
    if (typeof rawUid === 'string') {
        const value = canonicalKeyNumber(rawUid);
        return value === null ? { valid: false, uid: null } : { valid: true, uid: value };
    }
    return { valid: false, uid: null };
}

/**
 * 受检 uid 解析：只有字段真正缺失（undefined）时才允许回退到规范键；
 * 显式异常值（null、空串、布尔、数组、前导零、非规范数值、超精度等）一律闭锁，
 * 不能因为 Number() 恰好相等就混进合法目标。
 */
export function parseUid(raw, key) {
    const keyNumber = canonicalKeyNumber(key);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { uid: null, invalidUid: true, keyMismatch: false, keyNumber, fallback: false, missing: false };
    }
    const rawUid = raw.uid;
    if (rawUid === undefined) {
        return keyNumber === null
            ? { uid: null, invalidUid: true, keyMismatch: false, keyNumber, fallback: false, missing: true }
            : { uid: keyNumber, invalidUid: false, keyMismatch: false, keyNumber, fallback: true, missing: true };
    }
    const parsed = parseUidValue(rawUid);
    if (!parsed.valid) {
        return { uid: null, invalidUid: true, keyMismatch: false, keyNumber, fallback: false, missing: false };
    }
    return {
        uid: parsed.uid,
        invalidUid: false,
        keyMismatch: keyNumber === null || keyNumber !== parsed.uid,
        keyNumber,
        fallback: false,
        missing: false,
    };
}

export function uidOf(entry, fallback = null) {
    const raw = entry?.uid;
    if (raw === undefined) return canonicalKeyNumber(fallback);
    const parsed = parseUidValue(raw);
    return parsed.valid ? parsed.uid : null;
}

/**
 * 世界书实例替换的疑似判定（B2 §6）：
 * 旧书有非空自有标记集合，新书却没有任何一个旧标记（无连续证据），且身份结构明显换了：
 *   - 新书出现了自有标记（全都不是旧标记）；或
 *   - 新书整本无标，但有条目按 uid 对不上旧条目的持久快照（整书内容换过）。
 * 仅新增/改单条、单个丢标、顶层表丢失、普通重载、删除条目（剩下的都能对上旧快照）都不算。
 * 完全同名同内容恢复、外部完整克隆（标记和内容都一样）无法证明历史连续性，属不可辨边界。
 */
export function isSuspectedReplacement(previous, next, { allowEmptyPrevious = false } = {}) {
    const before = previous?.entries instanceof Map ? previous : indexBook(previous || {});
    const after = next?.entries instanceof Map ? next : indexBook(next || {});
    if (!before.entries.size) {
        // 空旧书没有可对照的标记：只有新旧都空才算「同一份空书」。
        if (!allowEmptyPrevious) return false;
        return after.entries.size > 0;
    }
    if (!after.entries.size) return false;
    const oldTags = new Set();
    for (const target of before.entries.values()) if (target.tag) oldTags.add(target.tag);
    if (!oldTags.size) return false;
    const newTags = new Set();
    for (const target of after.entries.values()) if (target.tag) newTags.add(target.tag);
    for (const tag of newTags) if (oldTags.has(tag)) return false;
    if (newTags.size) return true;
    // 新书整本无标：只有在不止一处结构/内容对不上旧快照时才怀疑整本替换。
    // 单条书只改字段或单个条目丢标仍走条目身份矩阵（stale-target），不换代。
    let differences = 0;
    const uids = new Set([...before.entries.keys(), ...after.entries.keys()]);
    for (const uid of uids) {
        const old = before.entries.get(uid);
        const current = after.entries.get(uid);
        if (!old || !current || old.snapshot !== current.snapshot) differences += 1;
    }
    return differences >= 2;
}

export function entryTagOf(entry) {
    const tag = entry?.[ENTRY_TAG];
    return typeof tag === 'string' && tag.trim() ? tag : '';
}

// 条目上出现过标记字段，但不是一个可用的真实标记。坏标只能判 ambiguous，不能当无标放行。
export function hasBadTag(entry) {
    if (!entry || typeof entry !== 'object' || !Object.hasOwn(entry, ENTRY_TAG)) return false;
    const tag = entry[ENTRY_TAG];
    return !(typeof tag === 'string' && tag.trim());
}

// 顶层表只读，供诊断；不参与身份。
export function readEntryTags(data) {
    const tags = data?.[ENTRY_TAGS_KEY];
    return tags && typeof tags === 'object' && !Array.isArray(tags) ? tags : {};
}

function randomTag() {
    const uuid = globalThis.crypto?.randomUUID;
    if (typeof uuid === 'function') return uuid.call(globalThis.crypto);
    return `ke-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 分配一个本书未用过的标记；不修改传入集合，调用方真正写入时自行登记。 */
export function freshTag(used) {
    const taken = used instanceof Set ? used : new Set(used || []);
    for (let attempt = 0; attempt < 64; attempt += 1) {
        const tag = randomTag();
        if (!taken.has(tag)) return tag;
    }
    let tag = randomTag();
    while (taken.has(tag)) tag = `${randomTag()}-${Math.random().toString(36).slice(2, 6)}`;
    return tag;
}

/** 本书当前所有条目自身标记的集合。 */
export function useTags(index) {
    const used = new Set();
    if (!index?.entries) return used;
    for (const target of index.entries.values()) {
        if (target.tag) used.add(target.tag);
    }
    return used;
}

/**
 * 原始持久内容快照：排除身份标记、归一 uid、补上宿主会省略的已知默认字段。
 * 未知字段（含 null）原样进入比较，缺失和 null 不会被折叠。
 */
export function entrySnapshot(entry, uid = null) {
    const target = { ...(entry || {}) };
    const resolved = uid == null ? uidOf(target) : Number(uid);
    delete target[ENTRY_TAG];
    delete target.uid;
    for (const [field, value] of Object.entries(DEFAULT_FIELDS)) {
        if (!Object.hasOwn(target, field) || target[field] === undefined) target[field] = cloneValue(value);
    }
    const normalized = { uid: resolved, ...target };
    return stableStringify(normalized);
}

// 标记占用用的 token：能定位到 uid 的就按 uid 计，解析不出的按实际键计。
function tagToken(row, key) {
    return row.uid === null ? `k${key}` : `u${row.uid}`;
}

function makeTarget(raw, uid, key, { duplicateUid = false } = {}) {
    return {
        uid,
        key: String(key),
        raw,
        tag: entryTagOf(raw),
        badTag: hasBadTag(raw),
        keyMismatch: false,
        duplicateUid,
        snapshot: entrySnapshot(raw, uid),
    };
}

function finishIndex(entries, anomalies = [], diagnostics = [], table = {}, tagUse = new Map(), collidedUids = new Set()) {
    const byTag = new Map();
    for (const [tag, tokens] of tagUse) byTag.set(tag, new Set(tokens));
    const duplicateUids = new Set();
    for (const target of entries.values()) {
        if (target.duplicateUid) duplicateUids.add(target.uid);
    }
    return { entries, byTag, duplicateUids, collidedUids, anomalies, diagnostics, table };
}

/** 一次权威快照一个索引。重复 uid 保留第一条并记录异常，不折叠成最后一条。 */
export function indexBook(data) {
    const entries = new Map();
    const anomalies = [];
    const diagnostics = [];
    const tagUse = new Map();
    const collidedUids = new Set();
    const table = readEntryTags(data);
    const hasEntries = !!data && typeof data === 'object' && !Array.isArray(data) && Object.hasOwn(data, 'entries');
    const rawEntries = hasEntries ? data.entries : null;
    const isPlainMap = !!rawEntries && typeof rawEntries === 'object' && !Array.isArray(rawEntries);
    if (hasEntries && !isPlainMap) anomalies.push({ kind: 'bad-container' });
    const source = isPlainMap ? rawEntries : {};

    const noteTag = (raw, row, key) => {
        const tag = entryTagOf(raw);
        if (!tag) return;
        const tokens = tagUse.get(tag) || new Set();
        tokens.add(tagToken(row, key));
        tagUse.set(tag, tokens);
    };

    for (const [key, raw] of Object.entries(source)) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            anomalies.push({ kind: 'bad-entry', key });
            continue;
        }
        const row = parseUid(raw, key);
        // 先收集这条行实际占用的标记：即使它本身因键/uid 异常被闭锁，也不能让重复标记漏检。
        noteTag(raw, row, key);
        if (row.invalidUid) {
            anomalies.push({ kind: 'bad-uid', key, uid: raw.uid });
            continue;
        }
        if (row.keyMismatch) {
            anomalies.push({ kind: 'key-mismatch', key, uid: row.uid });
            // 异常行声称占用同一个 uid：该 uid 的目标不能再当唯一证据。
            collidedUids.add(row.uid);
            continue;
        }
        const uid = row.uid;
        const duplicateUid = entries.has(uid);
        if (duplicateUid) {
            anomalies.push({ kind: 'duplicate-uid', uid, key });
            entries.get(uid).duplicateUid = true;
            continue;
        }
        entries.set(uid, makeTarget(raw, uid, key));
    }

    for (const [uidKey, tag] of Object.entries(table)) {
        const uid = Number(uidKey);
        const target = Number.isFinite(uid) ? entries.get(uid) : null;
        if (!target) {
            diagnostics.push({ kind: 'table-uid-missing', uid: uidKey, tag });
        } else if (target.tag !== tag) {
            diagnostics.push({
                kind: target.tag ? 'table-mismatch' : 'table-only',
                uid,
                tag,
                entryTag: target.tag,
            });
        }
    }

    return finishIndex(entries, anomalies, diagnostics, table, tagUse, collidedUids);
}

/**
 * 从面板条目数组建索引（saveEntryDiff 的「改前」一侧、或会话起点）。
 * 数组里合法缺 uid 时按位置补，导入数组归一后的格式也能读。
 */
export function indexEntries(rows) {
    const entries = new Map();
    const anomalies = [];
    const tagUse = new Map();
    (Array.isArray(rows) ? rows : []).forEach((raw, position) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            anomalies.push({ kind: 'bad-entry', key: position });
            return;
        }
        const rawUid = raw.uid;
        const key = rawUid === undefined ? String(position + 1) : String(rawUid);
        const row = parseUid(raw, key);
        const tag = entryTagOf(raw);
        if (tag) {
            const tokens = tagUse.get(tag) || new Set();
            tokens.add(tagToken(row, key));
            tagUse.set(tag, tokens);
        }
        if (row.invalidUid || row.keyMismatch) {
            anomalies.push({ kind: row.invalidUid ? 'bad-uid' : 'key-mismatch', key, uid: raw.uid });
            return;
        }
        const uid = row.uid;
        if (entries.has(uid)) {
            anomalies.push({ kind: 'duplicate-uid', uid, key: position });
            entries.get(uid).duplicateUid = true;
            return;
        }
        entries.set(uid, makeTarget(raw, uid, uid, {}));
    });
    return finishIndex(entries, anomalies, [], {}, tagUse);
}

export function captureTarget(index, uid) {
    const key = Number(uid);
    const target = index?.entries?.get(key);
    if (!target) return { uid: key, present: false };
    const tagCount = target.tag ? (index.byTag.get(target.tag)?.size || 0) : 0;
    return {
        uid: key,
        present: true,
        tag: target.tag,
        tagCount,
        ambiguous: !!(target.duplicateUid || target.badTag || target.keyMismatch
            || tagCount > 1 || index.collidedUids?.has(key)),
        snapshot: target.snapshot,
        key: target.key,
    };
}

/** 从单条面板条目捕获起点证据（会话被回收、或面板行先于索引存在时）。 */
export function captureEntry(entry) {
    const uid = uidOf(entry);
    if (uid === null) return { uid: null, present: false };
    const raw = { ...(entry || {}) };
    delete raw.uid;
    const tag = entryTagOf(entry);
    return {
        uid,
        present: true,
        tag,
        tagCount: tag ? 1 : 0,
        ambiguous: hasBadTag(entry),
        snapshot: entrySnapshot(entry, uid),
        key: String(uid),
    };
}

/**
 * 身份判定矩阵。expected 是起点证据（captureTarget / captureEntry 的结果），
 * index 是当前权威快照的索引。
 */
export function judgeTarget(expected, index) {
    if (!expected || !expected.present) return 'missing-origin';
    if (!index?.entries) return 'missing-target';
    const current = captureTarget(index, expected.uid);
    if (!current.present) return 'missing-target';
    if (expected.ambiguous || current.ambiguous) return 'ambiguous';
    if (expected.key != null && current.key != null && String(expected.key) !== String(current.key)) {
        return 'stale-target';
    }
    if (expected.tag && current.tag) return expected.tag === current.tag ? 'same' : 'stale-target';
    if (expected.tag || current.tag) return 'stale-target';
    return expected.snapshot === current.snapshot ? 'compatible' : 'needs-relocate';
}

function explicitChangedFields(before, after) {
    const changed = [];
    for (const field of Object.keys(after || {})) {
        if (RESERVED_FIELDS.has(field)) continue;
        if (!sameFieldValue(field, before?.[field], after[field])) changed.push(field);
    }
    return changed;
}

/**
 * 非会话入口（saveEntryDiff）的纯计划：按 UID 判一次身份，按字段三方结算。
 * 返回：
 *   patches        uid -> 要写的字段（compatible 首次实际写入时含新标记）
 *   changedUids    真正要写盘的 UID
 *   conflicts      { uid, fields, staleIdentity?, reason?, deleted? }
 *   expectedByUid  uid -> { tag, tagged, originTag }
 */
export function planEntryDiff(beforeEntries, afterEntries, diskData) {
    const originIndex = indexEntries(beforeEntries || []);
    const currentIndex = indexBook(diskData || {});
    const beforeByUid = new Map();
    for (const [uid, target] of originIndex.entries) beforeByUid.set(uid, target.raw);
    const patches = new Map();
    const keys = new Map();
    const conflicts = [];
    const changedUids = [];
    const expectedByUid = new Map();
    const used = useTags(currentIndex);

    for (const after of afterEntries || []) {
        const uid = uidOf(after);
        if (uid === null) continue;
        const before = beforeByUid.get(uid);
        if (!before) {
            const fields = explicitChangedFields({}, after);
            if (fields.length) {
                conflicts.push({ uid, fields, staleIdentity: true, reason: 'missing-origin' });
            }
            continue;
        }
        const changed = explicitChangedFields(before, after);
        if (!changed.length) continue;

        const current = captureTarget(currentIndex, uid);
        if (!current.present) {
            const anomalous = currentIndex.anomalies.some(item => item.kind === 'key-mismatch'
                || item.kind === 'bad-uid' || item.uid === uid);
            conflicts.push(anomalous
                ? { uid, fields: changed, staleIdentity: true, reason: 'missing-target' }
                : { uid, fields: [], deleted: true });
            continue;
        }
        const expected = captureTarget(originIndex, uid);
        const relation = judgeTarget(expected, currentIndex);

        if (relation === 'same' || relation === 'compatible') {
            const patch = {};
            const blockedByValue = [];
            const target = currentIndex.entries.get(uid);
            for (const field of changed) {
                const theirs = target.raw[field];
                const mine = after[field];
                if (sameFieldValue(field, theirs, mine)) continue;
                if (sameFieldValue(field, theirs, before[field])) {
                    patch[field] = cloneValue(mine);
                    continue;
                }
                blockedByValue.push(field);
            }
            const blocked = Object.keys(patch).length;
            if (blocked) {
                if (relation === 'compatible') {
                    patch[ENTRY_TAG] = freshTag(used);
                    used.add(patch[ENTRY_TAG]);
                }
                patches.set(uid, patch);
                keys.set(uid, target.key);
                changedUids.push(uid);
                expectedByUid.set(uid, {
                    tag: relation === 'compatible' ? patch[ENTRY_TAG] : expected.tag,
                    tagged: relation === 'compatible',
                    originTag: expected.tag,
                });
            }
            if (blockedByValue.length) conflicts.push({ uid, fields: blockedByValue });
            continue;
        }

        conflicts.push({ uid, fields: changed, staleIdentity: true, reason: relation });
    }

    return { patches, keys, conflicts, changedUids, expectedByUid };
}

// ---------- 兼容旧入口的纯比较（api.js 继续导出同名函数） ----------

export function entryIdentity(entry) {
    if (!entry || typeof entry !== 'object') return '';
    return stableStringify({
        key: entry.key ?? [],
        comment: entry.comment ?? '',
        content: entry.content ?? '',
    });
}

export function entryFingerprint(entry) {
    if (!entry || typeof entry !== 'object') return '';
    return stableStringify({
        tag: entryTagOf(entry),
        key: entry.key ?? [],
        comment: entry.comment ?? '',
        content: entry.content ?? '',
    });
}

export function compareEntry(diskEntry, baseEntry, diskTag) {
    const baseTag = entryTagOf(baseEntry);
    const currentTag = diskTag || '';
    if (currentTag && baseTag) return currentTag === baseTag ? 'same' : 'different';
    if (currentTag || baseTag) return 'different';
    return entryIdentity(diskEntry) === entryIdentity(baseEntry) ? 'same' : 'unconfirmed';
}
