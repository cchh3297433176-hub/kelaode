// worldbook-session-writer.js
// 把一批字段意图翻译成「要写哪些字段」和「每个字段的回执状态」。
// 纯函数，不碰网络、不碰状态：输入是权威读到的整本数据 + 批次快照，输出是待写补丁与回执计划。
//
// 顺序固定：先判目标存在与身份，再比值。身份不明不能因为某个字段恰好相等就放行——
// 那等于把「磁盘上有个一样的值」当成了「这条就是同一条」。

// 身份判定与开关字段由调用方注入：这几个纯函数因此可以脱离宿主模块单独测试。
import { normField } from './worldbook-session.js';

function same(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * @param {object} diskData 权威读到的整本数据（含 entries 与顶层扩展块）
 * @param {object} batch    BookSession.beginBatch() 的冻结快照
 * @returns {{ writes: Map<number, object>, receipts: Array<object> }}
 *   receipts[].kind: write | already | conflict | reject
 */
export function buildSessionPatch(diskData, batch, identity) {
    const writes = new Map();
    const receipts = [];
    const tags = identity.readEntryTags(diskData);
    const flagFields = identity.flagFields;
    const diskEntries = diskData?.entries || {};

    for (const intent of batch.intents) {
        const key = String(intent.uid);
        const diskEntry = diskEntries[key];
        const base = batch.origin.get(Number(intent.uid)) || null;
        const push = (extra) => receipts.push({ uid: intent.uid, field: intent.field, ...extra });

        if (!diskEntry) {
            push({ kind: 'reject', reason: 'missing-target' });
            continue;
        }

        // 身份先于值比较：阶段 A 沿用 R8 的判定（条目/表都不带可信代次时就维持原合并语义）
        const relation = identity.compareEntry(diskEntry, base || diskEntry, tags[key] || tags[String(diskEntry.uid)] || '');

        if (relation === 'different') {
            push({ kind: 'reject', reason: 'stale-identity', diskValue: diskEntry[intent.field] ?? null });
            continue;
        }

        const theirs = normField(intent.field, diskEntry[intent.field]);
        const mine = normField(intent.field, intent.value);
        const old = normField(intent.field, intent.originValue);

        if (same(theirs, mine)) {
            push({ kind: 'already', value: intent.value });
            continue;
        }

        // 身份没确认时动开关，会关掉别人的条目
        if (relation === 'unconfirmed' && flagFields.has(intent.field)) {
            push({ kind: 'reject', reason: 'unconfirmed-flag', diskValue: diskEntry[intent.field] ?? null });
            continue;
        }

        if (same(theirs, old)) {
            const box = writes.get(Number(intent.uid)) || {};
            box[intent.field] = intent.value;
            writes.set(Number(intent.uid), box);
            push({ kind: 'write', value: intent.value });
            continue;
        }

        // 磁盘已经是第三个值：保留磁盘，本地进冲突箱
        push({ kind: 'conflict', value: intent.value, diskValue: diskEntry[intent.field] ?? null });
    }

    return { writes, receipts };
}

/**
 * 把待写字段合并进整本数据。只碰写到的字段，其余条目、扩展块与缺省字段原样保留。
 */
export function applySessionWrites(diskData, writes) {
    if (!writes || !writes.size) return diskData;
    const entries = { ...(diskData.entries || {}) };
    for (const [uid, fields] of writes) {
        const key = String(uid);
        if (!entries[key]) continue;
        entries[key] = { ...entries[key], ...fields };
    }
    return { ...diskData, entries };
}

/**
 * 写后回读核对：只核本次真正发出去的字段。
 * 等于发送值 → confirmed；等于第三方值 → conflict；读不到 → 交给调用方标 unverified。
 */
export function verifySessionPatch(diskData, receipts) {
    const entries = diskData?.entries || {};
    return receipts.map((receipt) => {
        if (receipt.kind !== 'write') return receipt;
        const diskEntry = entries[String(receipt.uid)];
        if (!diskEntry) {
            return { ...receipt, kind: 'reject', reason: 'missing-after-write' };
        }
        const actual = normField(receipt.field, diskEntry[receipt.field]);
        if (same(actual, normField(receipt.field, receipt.value))) return { ...receipt, kind: 'confirmed' };
        return { ...receipt, kind: 'conflict', diskValue: diskEntry[receipt.field] ?? null };
    });
}
