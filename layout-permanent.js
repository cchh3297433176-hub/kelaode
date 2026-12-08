import { fingerprintEntry } from './layout-core.js';
import { applyEntryFields, layoutChanges, sameLayoutScope } from './layout-store.js';

const rawKeys = ['position', 'depth', 'order', 'role', 'disable', 'outletName'];
const own = (o, key) => Object.hasOwn(o, key);
const hashBook = (book) => fingerprintEntry({ content: JSON.stringify(book) });
const rawValue = (entry, key) => own(entry, key) ? [true, entry[key]] : [false];
const equivalent = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const optionalProgress = (listener, data) => { try { listener?.(data); } catch {} };

function findByUid(book, uid) {
    const matches = Object.entries(book?.entries ?? {}).filter(([key, value]) => String(value?.uid ?? key) === uid);
    if (matches.length !== 1 || !matches[0][1] || typeof matches[0][1] !== 'object') {
        throw new Error('条目已删除或 UID 重复，请重新打开布局');
    }
    return matches[0];
}

function copyBook(book) {
    return { ...book, entries: { ...book.entries } };
}

/** Build inverse operations, never putting source text in the rollback journal. */
function buildPlan(book, changes) {
    const result = copyBook(book);
    const rows = [];
    for (const { row, fields } of changes) {
        if (!Object.keys(fields).length) continue;
        const [key, entry] = findByUid(book, String(row.uid));
        if (fingerprintEntry(entry) !== row.fingerprint) throw new Error('条目已更新或 UID 已重新使用，保存已停止');
        const after = applyEntryFields(entry, fields);
        if (after === entry) continue;
        const attrs = rawKeys.flatMap(k => {
            const before = rawValue(entry, k), next = rawValue(after, k);
            return equivalent(before, next) ? [] : [{ key: k, before, after: next }];
        });
        rows.push({ uid: String(row.uid), fingerprint: row.fingerprint, attrs });
        result.entries[key] = after;
    }
    return rows.length ? { original: book, result, rows } : null;
}

function restorePlan(book, rows) {
    const result = copyBook(book);
    let count = 0;
    for (const row of rows) {
        if (!Array.isArray(row.attrs)) throw new Error('恢复记录格式无效');
        const [key, entry] = findByUid(book, row.uid);
        if (fingerprintEntry(entry) !== row.fingerprint) throw new Error('条目已更新，不能安全恢复');
        const next = { ...entry };
        let changed = false;
        for (const { key: field, before, after } of row.attrs) {
            if (!rawKeys.includes(field) || !Array.isArray(before) || !Array.isArray(after)) throw new Error('恢复记录字段无效');
            const current = rawValue(entry, field);
            if (equivalent(current, before)) continue; // Unsent or already rolled back.
            if (!equivalent(current, after)) throw new Error('条目的布局此后又被编辑，不能安全覆盖');
            if (before[0] === true) next[field] = before[1];
            else delete next[field];
            changed = true;
        }
        if (changed) {
            result.entries[key] = next;
            count++;
        }
    }
    return { result, count };
}

/**
 * Explicit permanent writes only. Check fresh source against opened editor,
 * write and read back one book at a time, attempt field-only rollback in
 * reverse order on failure. This does not claim an atomic multi-book server
 * transaction: native /api/worldinfo/edit has no CAS/multi-file operation.
 */
export function createPermanentWriter({ loadBook, saveBook, getJournal, setJournal, withLock = fn => fn(), canWrite = () => true }) {
    async function preparedWrite(name, original, result) {
        const live = await loadBook(name);
        if (hashBook(live) !== hashBook(original)) throw new Error('世界书在保存前又被编辑，请刷新布局');
        await saveBook(name, result);
        if (hashBook(await loadBook(name)) !== hashBook(result)) throw new Error('服务器写入结果与预期不一致');
    }

    async function restoreJournal(journal, progress, reverse = false) {
        const names = reverse ? [...journal.books].reverse() : journal.books;
        let recovered = 0, entries = 0;
        const pending = [];
        // Manual restoration batches preflight before any writes, so a stale
        // book won't allow restoring half of a requested recovery.
        for (const item of names) {
            try {
                const original = await loadBook(item.name);
                const plan = restorePlan(original, item.rows);
                pending.push({ item, original, ...plan });
            } catch { if (!reverse) throw new Error('恢复前核对失败：世界书或条目已变更。没有写入任何内容。'); else pending.push({ item, failed: true }); }
        }
        const failed = [];
        for (const [index, plan] of pending.entries()) {
            try {
                if (plan.failed) throw new Error('恢复冲突');
                optionalProgress(progress, { index: index + 1, total: pending.length, book: plan.item.name, phase: 'restore' });
                if (plan.count) {
                    await preparedWrite(plan.item.name, plan.original, plan.result);
                    recovered++;
                    entries += plan.count;
                }
            } catch {
                failed.push(plan.item);
            }
        }
        setJournal(failed.length ? { ...journal, books: failed } : null);
        if (failed.length) throw new Error(`有 ${failed.length} 本书未能安全恢复；保留了恢复记录，未强行覆盖现有条目`);
        return { books: recovered, entries };
    }

    return {
        apply(session, rows, { onProgress } = {}) {
            return withLock(async () => {
                if (!canWrite(session)) throw new Error('聊天已切换，请重新打开布局');
                const existing = getJournal();
                if (existing?.pending) throw new Error('上一次写入尚未确认，请先恢复上一次操作');
                const changes = layoutChanges(session, rows);
                const keyed = new Map();
                for (const change of changes) {
                    if (!Object.keys(change.fields).length) continue;
                    const name = change.row.book;
                    if (!keyed.has(name)) keyed.set(name, []);
                    keyed.get(name).push(change);
                }
                const plans = [];
                for (const [name, items] of keyed) {
                    const original = await loadBook(name);
                    if (session.sourceDigests.get(name) !== hashBook(original)) {
                        throw new Error('世界书与打开编辑器时不一致，未写入。请重新打开布局');
                    }
                    const plan = buildPlan(original, items);
                    if (plan) plans.push({ name, ...plan });
                }
                const entries = plans.reduce((n, p) => n + p.rows.length, 0);
                if (!plans.length) return { books: 0, entries };
                if (!canWrite(session)) throw new Error('聊天已切换，请重新打开布局');

                const backup = { createdAt: Date.now(), pending: true, scope: session.scope, books: plans.map(p => ({ name: p.name, rows: p.rows })) };
                setJournal(backup);
                const attempted = [];
                try {
                    for (const [index, p] of plans.entries()) {
                        if (!canWrite(session)) throw new Error('聊天已切换，停止后续写入');
                        optionalProgress(onProgress, { index: index + 1, total: plans.length, book: p.name, phase: 'write' });
                        attempted.push({ name: p.name, rows: p.rows });
                        await preparedWrite(p.name, p.original, p.result);
                    }
                    setJournal({ ...backup, pending: false });
                    return { books: plans.length, entries };
                } catch (error) {
                    try {
                        await restoreJournal({ ...backup, books: attempted }, onProgress, true);
                        setJournal(existing ?? null);
                    } catch (restoreError) {
                        throw new Error('写入未全部完成。' + restoreError.message);
                    }
                    throw new Error(error.message + '；本次写入已回退');
                }
            });
        },
        restore(session, { onProgress } = {}) {
            return withLock(async () => {
                if (!canWrite(session)) throw new Error('聊天已切换，请重新打开布局');
                const journal = getJournal();
                if (journal?.scope && !sameLayoutScope(journal.scope, session.scope)) throw new Error('请回到执行永久保存时的角色和存档再恢复');
                if (!Array.isArray(journal?.books) || !journal.books.length) throw new Error('这个标签页没有可恢复的原始布局');
                return restoreJournal(journal, onProgress);
            });
        },
    };
}

export const layoutBookDigest = hashBook;
