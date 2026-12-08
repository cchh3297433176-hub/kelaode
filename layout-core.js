// Pure layout model. Never call native activation from a preview: that can advance
// random draws, timed effects and recursion even when no model request is made.
const MAX_DEPTH = 10000; // SillyTavern public/script.js MAX_INJECTION_DEPTH
const ORDER_BOUND = 1_000_000_000; // Applies to this editor's writes, not existing entries.
const DEFAULT_DEPTH = 4;
const DEFAULT_ORDER = 100;
const MAX_HISTORY = 80;

const positionLabels = ['角色定义前', '角色定义后', '作者注释前', '作者注释后', '聊天深度', '示例消息前', '示例消息后', '出口'];
const roleLabels = ['系统', '用户', '助手'];
export const POSITIONS = Object.freeze(positionLabels.map((label, value) => Object.freeze({ value, label })));
export const ROLES = Object.freeze(roleLabels.map((label, value) => Object.freeze({ value, label })));

function boundedInteger(value, fallback, lo, hi) {
    if (value === null || value === undefined || (typeof value === 'string' && !value.trim())) return fallback;
    if (typeof value !== 'number' && typeof value !== 'string') return fallback;
    const n = Number(value);
    return Number.isSafeInteger(n) && n >= lo && n <= hi ? (n || 0) : fallback;
}

function str(value) { return typeof value === 'string' ? value : ''; }
function triggerList(value) { return Array.isArray(value) ? value.filter(x => typeof x === 'string') : []; }

/**
 * Scope to the entry's underlying text and triggers, not display name or mutable
 * layout. Empty rows use title as a last-resort guard. Avoid applying a saved
 * row to a different entry reusing the same UID. Populated rows allow title
 * changes; editing the content or triggers deliberately invalidates
 * the saved row. This non-cryptographic guard is only for identity compatibility.
 */
export function fingerprintEntry(entry) {
    const content = str(entry?.content);
    const key = triggerList(entry?.key), secondary = triggerList(entry?.keysecondary);
    const weak = !content.trim() && !key.some(x => x.trim()) && !secondary.some(x => x.trim());
    const identity = JSON.stringify([content, key, secondary, weak ? str(entry?.comment) : '']);
    let a = 2166136261, b = 0x9747b28c;
    for (let i = 0; i < identity.length; i++) {
        const unit = identity.charCodeAt(i);
        a = Math.imul(a ^ unit, 16777619);
        b = Math.imul(b ^ unit, 0x5bd1e995);
    }
    return 'v1:' + (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
}

export function createLayoutRow(book, uid, entry, { bookId = book, locked = false, random = false } = {}) {
    const key = String(uid ?? entry?.uid ?? '');
    if (!key || typeof book !== 'string' || !book || typeof bookId !== 'string' || !bookId) {
        throw new TypeError('缺少世界书或条目标识');
    }
    return {
        id: JSON.stringify([bookId, key]),
        book, bookId, uid: key, fingerprint: fingerprintEntry(entry),
        position: boundedInteger(entry?.position, 0, 0, 7),
        depth: boundedInteger(entry?.depth, DEFAULT_DEPTH, 0, MAX_DEPTH),
        order: boundedInteger(entry?.order, DEFAULT_ORDER, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
        role: boundedInteger(entry?.role, 0, 0, 2),
        disabled: Boolean(entry?.disable),
        locked: Boolean(locked), random: Boolean(random),
        title: str(entry?.comment) || ('条目 #' + key), content: str(entry?.content),
        outletName: str(entry?.outletName),
    };
}

export function layoutFields(row) {
    return {
        position: row.position, depth: row.depth, order: row.order, role: row.role,
        disabled: row.disabled, outletName: row.outletName ?? '',
    };
}

function sameFields(a, b) {
    return a.position === b.position && a.depth === b.depth && a.order === b.order &&
        a.role === b.role && a.disabled === b.disabled && a.outletName === b.outletName && a.locked === b.locked;
}

function lane(row) {
    if (row.position === 4) return JSON.stringify([4, row.depth, row.role]);
    if (row.position === 7) return JSON.stringify([7, row.outletName ?? '']);
    return String(row.position);
}

/**
 * Display independent slots, not a global prompt ordering. Native world-info.js
 * scans high Order first, then unshifts accepted entries into most prompt lanes;
 * the Outlet lane instead pushes. Depth uses oldest-to-newest, high Depth first;
 * role buckets on the inspected 1.19.1 insertion paths are reversed to A/U/S.
 * Equal Order depend on activation timing, source priority and recursion. Return
 * zero so caller's stable input order is retained, not claimed as a final order.
 */
export function compareLayoutRows(a, b) {
    if (a.position !== b.position) return a.position - b.position;
    if (a.position === 4) {
        const region = b.depth - a.depth || b.role - a.role;
        if (region) return region;
    }
    if (a.position === 7) {
        const outlet = (a.outletName ?? '').localeCompare(b.outletName ?? '');
        if (outlet) return outlet;
        return b.order - a.order;
    }
    return a.order - b.order;
}

export function sortLayoutRows(rows) {
    return [...rows].sort(compareLayoutRows);
}

function normalizePatch(patch, current) {
    const v = {};
    for (const [key, lo, hi] of [['position', 0, 7], ['depth', 0, MAX_DEPTH], ['order', -ORDER_BOUND, ORDER_BOUND], ['role', 0, 2]]) {
        if (!Object.hasOwn(patch, key)) continue;
        const x = boundedInteger(patch[key], null, lo, hi);
        if (x === null) throw new RangeError(key + ' 必须是 ' + lo + ' 到 ' + hi + ' 之间的整数');
        v[key] = x;
    }
    if (Object.hasOwn(patch, 'disabled')) {
        if (typeof patch.disabled !== 'boolean') throw new TypeError('启用状态无效');
        v.disabled = patch.disabled;
    }
    if (Object.hasOwn(patch, 'outletName')) {
        if (typeof patch.outletName !== 'string' || patch.outletName.length > 120) throw new TypeError('出口名称无效');
        v.outletName = patch.outletName.trim();
    }
    if ((v.position ?? current.position) === 7 && !(v.outletName ?? current.outletName)?.trim()) {
        if (v.position !== undefined || v.outletName !== undefined) throw new Error('请先填写出口名称');
    }
    return v;
}

function chooseOrders(length, prev, next, step) {
    const lo = prev === undefined ? -ORDER_BOUND - 1 : Math.max(prev, -ORDER_BOUND - 1);
    const hi = next === undefined ? ORDER_BOUND + 1 : Math.min(next, ORDER_BOUND + 1);
    if (hi - lo - 1 < length) return null;
    const stride = Math.min(step, Math.floor((hi - lo) / (length + 1)));
    const start = prev === undefined
        ? (next === undefined ? 0 : Math.min(next - stride * length, ORDER_BOUND - (length - 1) * stride))
        : Math.max(prev + stride, -ORDER_BOUND);
    return Array.from({ length }, (_, i) => start + i * stride);
}

/** Local draft: rows use copy-on-write, history stores only the affected rows. */
export function createLayoutDraft(rows) {
    const baseline = new Map(rows.map(row => [row.id, Object.freeze({ ...row })]));
    if (baseline.size !== rows.length) throw new Error('布局中有重复的条目标识');
    const current = new Map(baseline);
    const touched = new Set();
    const undo = [], redo = [];

    function idsOf(ids) {
        return [...new Set(typeof ids === 'string' ? [ids] : ids ?? [])];
    }
    function demand(ids, includeLocked = false) {
        return idsOf(ids).map(id => {
            const row = current.get(id);
            if (!row) throw new Error('找不到条目，请刷新布局');
            if (!includeLocked && row.locked) throw new Error('所选条目已锁定，请先解锁');
            return row;
        });
    }
    function put(row) {
        current.set(row.id, row);
        if (sameFields(row, baseline.get(row.id))) touched.delete(row.id);
        else touched.add(row.id);
    }
    function commit(rows) {
        const changes = rows.flatMap(row => {
            const before = current.get(row.id);
            return sameFields(before, row) ? [] : [{ before, after: Object.freeze(row) }];
        });
        if (!changes.length) return false;
        changes.forEach(({ after }) => put(after));
        undo.push(changes);
        if (undo.length > MAX_HISTORY) undo.shift();
        redo.length = 0;
        return true;
    }
    function edit(ids, patch) {
        return commit(demand(ids).map(row => ({ ...row, ...normalizePatch(patch, row) })));
    }
    function move(ids, target) {
        if (!target || typeof target !== 'object') throw new TypeError('缺少目标位置');
        const moving = sortLayoutRows(demand(ids));
        if (!moving.length) return false;
        const movedIds = new Set(moving.map(row => row.id));
        const anchor = target.beforeId == null ? null : current.get(target.beforeId);
        if (target.beforeId != null && !anchor) throw new Error('目标条目已不存在');
        if (anchor && movedIds.has(anchor.id)) return false;
        const dest = {};
        // Dropping ahead of an existing row uses its actual native lane.
        const origin = anchor ?? moving[0];
        dest.position = target.position ?? origin.position;
        if (Number(dest.position) === 4) {
            dest.depth = target.depth ?? origin.depth;
            dest.role = target.role ?? origin.role;
        }
        if (Number(dest.position) === 7) dest.outletName = target.outletName ?? origin.outletName;
        const updated = moving.map(row => ({ ...row, ...normalizePatch(dest, row) }));
        const key = lane(updated[0]);
        if (anchor && lane(anchor) !== key) throw new Error('目标位置与占位条目不一致');
        const rest = sortLayoutRows([...current.values()].filter(row => !movedIds.has(row.id) && lane(row) === key));
        const index = anchor ? rest.findIndex(row => row.id === anchor.id) : rest.length;
        const unchanged = updated.every((row, i) => sameFields(row, moving[i]));
        if (unchanged) {
            const originalLane = sortLayoutRows([...current.values()].filter(row => lane(row) === key));
            const destination = [...rest.slice(0, index), ...updated, ...rest.slice(index)];
            if (originalLane.every((row, i) => row.id === destination[i]?.id)) return false;
        }
        const sign = updated[0].position === 7 ? -1 : 1;
        const prior = index ? sign * rest[index - 1].order : undefined;
        const next = index < rest.length ? sign * rest[index].order : undefined;
        const quick = chooseOrders(updated.length, prior, next, 10);
        if (quick) return commit(updated.map((row, i) => ({ ...row, order: sign * quick[i] || 0 })));

        // No integer gap (frequent with model-generated repeated orders). Only
        // rewrite the unlocked run between the nearest locked rows, not the book.
        let left = index, right = index;
        while (left > 0 && !rest[left - 1].locked && !rest[left - 1].random) left--;
        while (right < rest.length && !rest[right].locked && !rest[right].random) right++;
        const sequence = [...rest.slice(left, index), ...updated, ...rest.slice(index, right)];
        const numbers = chooseOrders(sequence.length,
            left ? sign * rest[left - 1].order : undefined,
            right < rest.length ? sign * rest[right].order : undefined, 10);
        if (!numbers) throw new Error('相邻锁定条目或随机组之间没有可用顺序，请改换位置');
        return commit(sequence.map((row, i) => ({ ...row, order: sign * numbers[i] || 0 })));
    }
    function organize(ids, { step = 10 } = {}) {
        if (boundedInteger(step, null, 1, 1000) === null) throw new RangeError('顺序间隔必须在 1–1000 之间');
        const selection = ids === undefined
            ? [...current.values()].filter(row => !row.locked && !row.random)
            : demand(ids);
        const selected = new Set(selection.map(row => row.id));
        const groups = bucket(sortLayoutRows([...current.values()]), lane);
        const nextRows = [];
        for (const list of groups.values()) {
            const sign = list[0].position === 7 ? -1 : 1;
            for (let i = 0; i < list.length;) {
                if (!selected.has(list[i].id)) { i++; continue; }
                const start = i;
                while (i < list.length && selected.has(list[i].id)) i++;
                const numbers = chooseOrders(i - start, start ? sign * list[start - 1].order : undefined,
                    i < list.length ? sign * list[i].order : undefined, Number(step));
                if (!numbers) throw new Error('选中条目周围没有可用顺序；请选择连续区域或解锁相邻条目');
                for (let j = start; j < i; j++) nextRows.push({ ...list[j], order: sign * numbers[j - start] || 0 });
            }
        }
        return commit(nextRows);
    }

    return {
        get rows() { return sortLayoutRows([...current.values()]); },
        get baseline() { return sortLayoutRows([...baseline.values()]); },
        get dirty() { return touched.size > 0; },
        get canUndo() { return undo.length > 0; },
        get canRedo() { return redo.length > 0; },
        edit, move, organize,
        setLocked(ids, locked) {
            if (typeof locked !== 'boolean') throw new TypeError('锁定状态无效');
            return commit(demand(ids, true).map(row => ({ ...row, locked })));
        },
        undo() {
            if (!undo.length) return false;
            const change = undo.pop();
            change.forEach(({ before }) => put(before));
            redo.push(change);
            return true;
        },
        redo() {
            if (!redo.length) return false;
            const change = redo.pop();
            change.forEach(({ after }) => put(after));
            undo.push(change);
            return true;
        },
        reset() {
            if (!touched.size) return false;
            return commit([...touched].map(id => baseline.get(id)));
        },
        changes() { return [...touched].map(id => current.get(id)); },
    };
}

function bucket(rows, keyOf) {
    const result = new Map();
    for (const row of rows) {
        const key = keyOf(row);
        const group = result.get(key);
        if (group) group.push(row);
        else result.set(key, [row]);
    }
    return result;
}

function multi(groups, extra) {
    return [...groups].filter(([, rows]) => rows.length > 1)
        .map(([key, rows]) => ({ key, rows, count: rows.length, ...extra(rows[0]) }));
}

function roughTokens(text) {
    // This is a weight indicator, not model tokenization or a budget prediction.
    let ascii = 0, other = 0;
    for (const c of text) {
        if (c.codePointAt(0) < 128) ascii++;
        else other++;
    }
    return Math.ceil(ascii / 4 + other);
}

export function detectLayoutIssues(rows, { estimateTokens, includeRandom = false } = {}) {
    const active = rows.filter(row => !row.disabled && (includeRandom || !row.random));
    const tokens = new Map(active.map(row => {
        const measured = estimateTokens?.(row.content, row);
        return [row.id, Number.isFinite(measured) && measured >= 0 ? measured : roughTokens(row.content ?? '')];
    }));
    const total = [...tokens.values()].reduce((sum, n) => sum + n, 0);
    const depthClusters = multi(bucket(active.filter(row => row.position === 4), row => row.depth),
        row => ({ position: 4, depth: row.depth }));
    const collisions = multi(bucket(active, row => JSON.stringify([
        row.position, row.depth, row.role, row.order, row.position === 7 ? row.outletName : '',
    ])), row => ({ position: row.position, depth: row.depth, role: row.role, order: row.order }));
    // Use exact full content internally; don't expose the text as a UI/group ID.
    const duplicates = multi(bucket(active.filter(row => row.content?.trim()), row => row.content), () => ({}))
        .map(group => ({ ...group, key: 'duplicate:' + group.rows[0].id }));
    const concentration = [...bucket(active, lane)].flatMap(([key, rows]) => {
        const regionTokens = rows.reduce((sum, row) => sum + tokens.get(row.id), 0);
        const tokenShare = total ? regionTokens / total : 0;
        const countShare = rows.length / active.length;
        if (!(rows.length >= 6 || (active.length >= 4 && rows.length >= 3 && countShare >= 0.6) ||
            (regionTokens >= 512 && (tokenShare >= 0.5 || regionTokens >= 2048)))) return [];
        return [{
            key, rows, count: rows.length, position: rows[0].position, depth: rows[0].depth, role: rows[0].role,
            tokens: regionTokens, tokenShare, countShare, estimated: !estimateTokens,
        }];
    });
    return { depthClusters, collisions, concentration, duplicates, totalTokens: total };
}
