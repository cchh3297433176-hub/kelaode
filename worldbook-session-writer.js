// worldbook-session-writer.js
// 把一批字段意图翻译成「要写哪些字段」和「每个字段的回执状态」。
// 纯函数，不碰网络、不碰状态：输入是权威读到的整本数据 + 批次快照，输出是待写补丁与回执计划。
//
// 顺序固定：先按 UID 判一次身份，只在身份通过后做逐字段三方比较。
//   same         进入阶段 A 的逐字段比较（already / write / conflict）
//   compatible   双无标且整条持久数据一致：真正有改动时同一笔补一个新标记
//   其它         stale-target / ambiguous / needs-relocate / missing-target 一律拒整 UID
// 标记不是用户意图、不是回执字段，也不冒充 UI 字段：它只随实际业务写入进入同一个 patch。

import {
    ENTRY_TAG,
    captureTarget,
    freshTag,
    judgeTarget,
    indexBook,
    sameFieldValue,
    useTags,
} from './worldbook-identity.js';

function diskValueOf(target, field) {
    const raw = target?.raw;
    return raw && Object.hasOwn(raw, field) ? raw[field] : null;
}

function groupIntents(intents) {
    const byUid = new Map();
    for (const intent of intents || []) {
        const uid = Number(intent.uid);
        const list = byUid.get(uid) || [];
        list.push(intent);
        byUid.set(uid, list);
    }
    return byUid;
}

function cloneFieldValue(value) {
    return Array.isArray(value) ? value.slice() : value;
}

/**
 * @param {object} diskData 权威读到的整本数据（含 entries 与顶层扩展块）
 * @param {object} batch    BookSession.beginBatch() 的冻结快照（含 originIdentity）
 * @returns {{ writes: Map<number, object>, receipts: Array<object>, expectedByUid: Map<number, object> }}
 *   receipts[].kind: write | already | conflict | reject
 *   expectedByUid: uid -> { tag, tagged, originTag }，核对与未确认恢复共用
 */
export function buildSessionPatch(diskData, batch) {
    const writes = new Map();
    const receipts = [];
    const expectedByUid = new Map();
    const index = indexBook(diskData);
    const used = useTags(index);

    for (const [uid, intents] of groupIntents(batch.intents)) {
        const current = captureTarget(index, uid);
        const push = (intent, extra) => receipts.push({ uid, field: intent.field, ...extra });

        if (!current.present) {
            for (const intent of intents) push(intent, { kind: 'reject', reason: 'missing-target' });
            continue;
        }
        const expected = batch.originIdentity?.get(uid) || null;
        const relation = judgeTarget(expected, index);
        if (relation !== 'same' && relation !== 'compatible') {
            for (const intent of intents) {
                push(intent, {
                    kind: 'reject',
                    reason: relation,
                    diskValue: diskValueOf(index.entries.get(uid), intent.field),
                });
            }
            continue;
        }

        const box = {};
        let wrote = false;
        for (const intent of intents) {
            const theirs = index.entries.get(uid).raw[intent.field];
            const mine = intent.value;
            if (sameFieldValue(intent.field, theirs, mine)) {
                push(intent, { kind: 'already', value: cloneFieldValue(mine) });
                continue;
            }
            if (relation === 'compatible') {
                // 双无标整条一致：磁盘仍是用户起点，这一笔可以写，并同笔补标
                box[intent.field] = cloneFieldValue(mine);
                wrote = true;
                push(intent, { kind: 'write', value: cloneFieldValue(mine) });
                continue;
            }
            if (sameFieldValue(intent.field, theirs, intent.originValue)) {
                box[intent.field] = cloneFieldValue(mine);
                wrote = true;
                push(intent, { kind: 'write', value: cloneFieldValue(mine) });
                continue;
            }
            // 磁盘已经是第三个值：保留磁盘，本地进冲突箱
            push(intent, {
                kind: 'conflict',
                value: cloneFieldValue(mine),
                diskValue: diskValueOf(index.entries.get(uid), intent.field),
            });
        }

        if (!wrote) {
            // 纯 already / conflict 不补标，也不发 POST
            continue;
        }
        if (relation === 'compatible') {
            const tag = freshTag(used);
            used.add(tag);
            box[ENTRY_TAG] = tag;
            expectedByUid.set(uid, { tag, tagged: true, originTag: '' });
        } else {
            const tag = expected?.tag || current.tag || '';
            expectedByUid.set(uid, { tag, tagged: false, originTag: tag });
        }
        writes.set(uid, box);
    }

    return { writes, receipts, expectedByUid };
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
 * 写后回读核对：先验证同 UID 的目标、唯一性与本批预期标记，再比对发送值。
 * 等于发送值 → confirmed；身份失效 → reject；身份有效但值不同 → conflict。
 * 混合批里的 already/conflict/reject 原样保留，不重新当成 write。
 */
export function verifySessionPatch(diskData, receipts, expectedByUid = null) {
    const index = indexBook(diskData || {});
    return receipts.map((receipt) => {
        if (receipt.kind !== 'write') return receipt;
        const uid = Number(receipt.uid);
        const current = captureTarget(index, uid);
        const base = { uid, field: receipt.field };
        if (!current.present) {
            return { ...receipt, ...base, kind: 'reject', reason: 'missing-after-write' };
        }
        const raw = index.entries.get(uid).raw;
        const diskValue = Object.hasOwn(raw, receipt.field) ? raw[receipt.field] : null;
        if (current.ambiguous) {
            return { ...receipt, ...base, kind: 'reject', reason: 'ambiguous', diskValue };
        }
        const expectation = expectedByUid instanceof Map
            ? expectedByUid.get(uid)
            : (expectedByUid?.[uid] || null);
        const expectedTag = expectation ? (expectation.tag || expectation.originTag || '') : '';
        if (expectedTag && current.tag !== expectedTag) {
            return {
                ...receipt,
                ...base,
                kind: 'reject',
                reason: current.tag ? 'stale-target' : 'tag-missing',
                diskValue,
            };
        }
        if (sameFieldValue(receipt.field, raw[receipt.field], receipt.value)) {
            return { ...receipt, ...base, kind: 'confirmed' };
        }
        return { ...receipt, ...base, kind: 'conflict', diskValue };
    });
}
