// actions.js

import { getContext } from '../../../extensions.js';
import { event_types, eventSource } from '../../../../script.js';
import { getCharaFilename } from '../../../utils.js';
import { CONFIG, STATE, THEME_KEY } from './state.js';
import { API, setCharBindings, charSetAuxWorlds } from './api.js';
import { UI } from './ui.js';
import { logger } from './logger.js';
import { EntryWrites } from './worldbook-write-guard.js';
import { acceptBookSnapshot, forgetBook, isSelfWrite, notifyBookUpdated, postBook, readBookFromDisk, readBookFromDiskResult } from './worldbook-io.js';
import { PANEL_FIELDS, SessionStore, entriesFromBookData, normField } from './worldbook-session.js';
import { applySessionWrites, buildSessionPatch, verifySessionPatch } from './worldbook-session-writer.js';
import { TokenStats } from './worldbook-tokens.js';
import { BUNDLE_KEY, importWorldbook, readBundle, writeBundle } from './worldbook-regex-core.js';
import { ENTRY_TAG, captureEntry, captureTarget, entryFingerprint, entrySnapshot, indexBook, isSuspectedReplacement, stableStringify } from './worldbook-identity.js';
import { checkStructurePostcondition, createBookUpdatePostcondition, groupKeyOf, planCopyEntry, planCreateEntry, planDeleteEntries, planFieldChanges, planSortGroups, rekeyEntries } from './worldbook-structure.js';
import { confirmBookUpdate, pickUpdateBook, requestRegexSync, withWorldbookWriteLock } from './worldbook-regex.js';
import { installSharedWriteHooks } from './worldbook-shared-write.js';

import { applyKelaodeTheme, resolveKelaodeTheme } from './worldbook-theme.js';

// 加载意图序号：每次 loadBook 在第一个 await 之前就登记，晚到的回包据此丢弃。
let loadIntentSeq = 0;
// 加载请求序号：恢复待核对操作前的 await 期间用户又选书，旧请求不得继续导航抢回页面。
let loadRequestSeq = 0;

// 上下文代号：换角色/群/聊天都加一，旧的加载意图与写权一起作废。
let contextEpoch = 0;

// 已被删掉的书：迟到的读回不能重新授权，迟到的保存不能把它建回来。
const deletedBooks = new Set();

// 书的实例代号：本插件确认删书、覆盖导入或重建之后递增；旧批次与旧草稿不能继承到新实例。
const bookIncarnations = new Map();
function incarnationOf(book) {
    return bookIncarnations.get(book) || 0;
}
function bumpIncarnation(book) {
    const next = incarnationOf(book) + 1;
    bookIncarnations.set(book, next);
    return next;
}

// 未确认的结构/书级操作：同一本书只留一条，后续操作先只读核对，不自动重放。
const unconfirmedStructure = new Map();
// 导入结果未知时保留的预留：只由导入自己的核对/结清路径释放，不误放别的书级操作持有的预留
const importReservations = new Set();
function releaseImportReservation(book) {
    if (importReservations.delete(book)) EntryWrites.releaseBook(book);
}
// 未确认结构操作已由权威读结清：连同导入自己持有的预留一起释放。
function settleUnconfirmedStructure(book) {
    unconfirmedStructure.delete(book);
    releaseImportReservation(book);
}
// 删除结果未知的书：保留预留，直到一次权威读确认它还在或已经不在。
const pendingDeletes = new Map();
// 改名删旧回包/复核未知、新建落盘结果未知：保留预留与待核对信息，后续权威读结清，绝不自动重放。
const pendingRenames = new Map();
const pendingCreates = new Map();
// 写新已落盘但首次读回失败（尚未发删旧）：按新名保存待核对副本，旧书不预留、不阻止继续编辑。
const pendingNewCopies = new Map();
function dropPendingNewCopiesFor(book) {
    if (!book) return;
    for (const [key, entry] of pendingNewCopies) {
        if (key === book || entry.oldName === book || entry.newName === book) pendingNewCopies.delete(key);
    }
}
let structureOpSeq = 0;

// 扩展写入口（快照/随机组/配套正则）的同步票据：书实例、会话实例、页面上下文都冻结在这里。
// 独立编辑入口可能操作的不是编辑页当前书，因此默认不要求 currentBookName 相同；
// 只有从编辑页当前书发起的入口才带 requireCurrentBook。
function captureBookDialogTicket(kind, name, { requireCurrentBook = false } = {}) {
    if (!name) return null;
    const context = getContext();
    const session = sessions.get(name) || null;
    return {
        opId: ++structureOpSeq,
        kind: kind || 'extension-update',
        book: name,
        incarnation: incarnationOf(name),
        instanceId: session?.instanceId ?? null,
        sessionId: session?.instanceId ?? null,
        epoch: contextEpoch,
        charId: context?.characterId ?? null,
        groupId: context?.groupId ?? null,
        chatId: context?.chatId ?? null,
        chatMetadata: context?.chatMetadata ?? null,
        requireCurrentBook: !!requireCurrentBook,
        intentId: requireCurrentBook ? STATE.loadIntentId : null,
    };
}

function bookInstanceIsCurrent(ticket) {
    return !!ticket?.book && !deletedBooks.has(ticket.book)
        && incarnationOf(ticket.book) === ticket.incarnation;
}

function bookTicketIsCurrent(ticket) {
    if (!bookInstanceIsCurrent(ticket)) return false;
    if (contextEpoch !== ticket.epoch) return false;
    const context = getContext();
    if ((context?.characterId ?? null) !== ticket.charId || (context?.groupId ?? null) !== ticket.groupId
        || (context?.chatId ?? null) !== ticket.chatId) return false;
    if (ticket.chatMetadata !== undefined && (context?.chatMetadata ?? null) !== ticket.chatMetadata) return false;
    const boundSession = ticket.sessionId ?? ticket.instanceId;
    if (boundSession != null) {
        const session = sessions.get(ticket.book);
        if (!session || session.instanceId !== boundSession || session.incarnation !== ticket.incarnation) return false;
    }
    if (ticket.requireCurrentBook) {
        if (STATE.currentBookName !== ticket.book) return false;
        if (ticket.intentId != null && STATE.loadIntentId !== ticket.intentId) return false;
    }
    return true;
}

function extensionWriteError(message, code = 'stale-ticket') {
    const error = new Error(message);
    error.code = code;
    return error;
}


/** 当前面板里实际显示的那本书的列表；只有同书实例、同加载意图且仍持有写权时才拿来重建观测。 */
function activeEntriesFor(book) {
    if (!book) return null;
    if (STATE.currentBookName !== book || STATE.entriesBookName !== book) return null;
    if (!STATE.entriesIntentId || STATE.entriesIntentId !== STATE.loadIntentId) return null;
    if (!Array.isArray(STATE.entries) || !STATE.entries.length) return null;
    const intent = STATE.loadIntent;
    if (!intent || intent.id !== STATE.entriesIntentId || intent.book !== book || intent.epoch !== contextEpoch) return null;
    const token = EntryWrites.capture();
    if (!token || token.book !== book || token.entries !== STATE.entries) return null;
    if (token.incarnation != null && token.incarnation !== incarnationOf(book)) return null;
    return STATE.entries;
}

// 失败按书退避：最多自动试这么多次，之后要等用户新输入或手动重试。
const SAVE_MAX_AUTO_RETRIES = 5;

function cloneField(value) {
    return Array.isArray(value) ? value.slice() : value;
}

function sameFieldValue(field, a, b) {
    return JSON.stringify(normField(field, a)) === JSON.stringify(normField(field, b));
}

/**
 * 面板列表生成时顺带建 uid 索引：保存阶段只按变化的 uid 查找，不再整表扫一遍。
 * 索引跟着那一份数组走（对齐 list 引用），列表一换就自动失效，不按书名长期复用。
 */
function indexPanelEntries(entries) {
    const byUid = new Map();
    for (const entry of entries || []) {
        if (entry && Number.isFinite(Number(entry.uid))) byUid.set(Number(entry.uid), entry);
    }
    STATE.entriesIndex = { list: entries, byUid };
    return byUid;
}

function panelIndex() {
    if (STATE.entriesIndex && STATE.entriesIndex.list === STATE.entries) return STATE.entriesIndex.byUid;
    return indexPanelEntries(STATE.entries);
}

/**
 * 确认时的版本对照：只把「不是本页自己提交的」差异算作外部改动。
 * own.writes: uid -> Map(field -> 本页已提交的值)；own.displayed: 行证据；
 * own.legacyTagFill: 旧引擎没有行证据时，只对本页确实写过该条目的补标放行。
 * 字段相等按 normField/sameFieldValue 口径；顶层非条目字段属于整书，任何差异都算外部改动。
 */
function externalChangeBetween(baseline, current, own = null) {
    const topOf = data => {
        if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
        const { entries: _entries, ...rest } = data;
        return rest;
    };
    const beforeTop = topOf(baseline);
    const afterTop = topOf(current);
    if (stableStringify(beforeTop) !== stableStringify(afterTop)) return true;
    const before = indexBook(baseline || {});
    const after = indexBook(current || {});
    // indexBook 会跳过非法 UID、键/UID 错位、重复 UID 和坏条目行；
    // 版本对照必须同时看原始键集合与被索引排除的行，不能因为异常行不参与写入就当成没变。
    const containerOf = data => {
        if (!data || typeof data !== 'object' || Array.isArray(data) || !Object.hasOwn(data, 'entries')) {
            return { kind: 'missing', value: undefined };
        }
        const rows = data.entries;
        if (rows && typeof rows === 'object' && !Array.isArray(rows)) return { kind: 'map', value: rows };
        return { kind: 'raw', value: rows };
    };
    const beforeContainer = containerOf(baseline);
    const afterContainer = containerOf(current);
    // entries 缺失、非普通映射（数组/null/原始值）与合法对象是不同形态；
    // 非普通映射按原值对照，不能把数组等异常容器当成空书而放行覆盖/删除/改名。
    if (beforeContainer.kind !== afterContainer.kind) return true;
    if (beforeContainer.kind === 'raw'
        && stableStringify(beforeContainer.value) !== stableStringify(afterContainer.value)) return true;
    const beforeRaw = beforeContainer.kind === 'map' ? beforeContainer.value : {};
    const afterRaw = afterContainer.kind === 'map' ? afterContainer.value : {};
    const beforeKeys = Object.keys(beforeRaw).sort();
    const afterKeys = Object.keys(afterRaw).sort();
    if (beforeKeys.length !== afterKeys.length || beforeKeys.some((key, index) => key !== afterKeys[index])) return true;
    const indexedKeys = index => new Set([...index.entries.values()].map(target => String(target.key)));
    const beforeIndexed = indexedKeys(before);
    const afterIndexed = indexedKeys(after);
    for (const key of beforeKeys) {
        const excludedBefore = !beforeIndexed.has(key);
        const excludedAfter = !afterIndexed.has(key);
        if (excludedBefore !== excludedAfter) return true;
        // 本页自己的写入只发生在可索引的合法行上；异常行被排除在写入目标之外，任何原始变化都算外部改动。
        if (excludedBefore && stableStringify(beforeRaw[key]) !== stableStringify(afterRaw[key])) return true;
    }
    // own.writes: uid -> Map(field -> 本页已提交的值)；只有「磁盘上现在就是本页提交的那个值」才算自己的改动。
    // own.displayed: 本页确认补标后的展示标记（行证据），用于识别自己首笔写入补上的新标。
    const ownWrites = own?.writes instanceof Map ? own.writes : new Map();
    const displayed = own?.displayed instanceof Map ? own.displayed : null;
    const legacyTagFill = own?.legacyTagFill === true;
    const uids = new Set([...before.entries.keys(), ...after.entries.keys()]);
    for (const uid of uids) {
        const old = before.entries.get(uid);
        const now = after.entries.get(uid);
        if (!old || !now) return true;
        const mine = ownWrites.get(uid) || null;
        if (old.tag !== now.tag) {
            // 只有旧条目无标、本页确实提交过该 uid 的字段、且新标就是本页确认的展示标，才算自己补的标
            const ownTag = !!mine && old.tag === ''
                && ((!!displayed && displayed.get(uid)?.tag === now.tag)
                    || (legacyTagFill && now.tag !== ''));
            if (!ownTag) return true;
        }
        const fields = new Set([...Object.keys(old.raw), ...Object.keys(now.raw)]);
        fields.delete('uid');
        fields.delete(ENTRY_TAG);
        for (const field of fields) {
            if (sameFieldValue(field, old.raw[field], now.raw[field])) continue;
            // 字段不同：只有本页提交过这个字段且磁盘值仍等于本页提交值，才是自己的改动
            if (mine && mine.has(field) && sameFieldValue(field, mine.get(field), now.raw[field])) continue;
            return true;
        }
    }
    return false;
}

/**
 * 发起书级操作时的页面票据：上下文、加载意图与当前书都冻结在等待之前。
 * 发送前必须重新对照，避免等待期间切书/换聊天后把旧操作落到新页面或原书的新实例上。
 */
function capturePageTicket() {
    const context = getContext();
    return {
        epoch: contextEpoch,
        loadIntentId: STATE.loadIntentId,
        currentBookName: STATE.currentBookName,
        charId: context?.characterId ?? null,
        groupId: context?.groupId ?? null,
        chatId: context?.chatId ?? null,
    };
}

function pageTicketCurrent(ticket) {
    if (!ticket) return false;
    const context = getContext();
    return contextEpoch === ticket.epoch
        && STATE.loadIntentId === ticket.loadIntentId
        && STATE.currentBookName === ticket.currentBookName
        && (context?.characterId ?? null) === ticket.charId
        && (context?.groupId ?? null) === ticket.groupId
        && (context?.chatId ?? null) === ticket.chatId;
}

function sessionAutoFlushable(session) {
    if (session.state === 'unverified' || session.state === 'orphan') return false;
    if (!session.intentCount()) return false;
    if (session.state === 'failed' && (session.failures || 0) >= SAVE_MAX_AUTO_RETRIES) return false;
    return true;
}

/**
 * 按书的待写状态。一条记录 = 一轮还没确认落盘的编辑：
 *   book    目标书
 *   before  已经确认落盘的基线（成功写完后按实际写入的字段推进，失败保持不动）
 *   entries 面板里的当前列表（后续编辑就地改这份数组）
 *   status  dirty 排队 / inflight 在途 / failed 失败待重试
 * 失败时记录不摘除，后续编辑只会更新 entries，不会把 before 换成「已经含未保存值」的新快照；
 * 成功时只按这次真正写出去的字段推进 before——否则下一轮会把自己的写入当成外部改动，
 * 或者把「改回原值」当成没有变化而静默丢掉。
 */
const pendingWrites = new Map();
let pendingFlush = null;
let retryTimer = null;

// R9 阶段 A：按书的会话。开关只在初始化时读一次，两条路径不并存（不重复注册监听、不重复写入、失败也不自动降级）。
const SESSION_ENGINE_KEY = 'wb_save_engine_v9';
const sessions = new SessionStore({
    ttl: 30 * 60 * 1000,
    max: 8,
    // 当前面板正在编辑的那本书不能被 TTL/LRU 回收：起点一丢，第一次编辑就会把磁盘值误判成外部冲突
    isPinned: session => session.book === STATE.currentBookName
        && STATE.entriesBookName === session.book
        && !!STATE.entriesIntentId,
    // 万一会话仍被回收，至少从面板显示的那份列表恢复观测，别让编辑失去起点
    seedEntries: book => activeEntriesFor(book),
});
const sessionFlights = new Map();     // book -> { session, promise }：旧实例的 Promise 不挡新实例
function flightFor(session) {
    const entry = sessionFlights.get(session.book);
    return entry && entry.session === session ? entry : null;
}
let useSessions = false;   // 未初始化时走旧路径，避免半初始化状态就开始写

function readEngineChoice() {
    try {
        return localStorage.getItem(SESSION_ENGINE_KEY) !== 'legacy';
    } catch {
        return true;
    }
}

// 书级操作单飞：改名、删除一次只跑一个。
let bookOperation = null;

export const Actions = {
    /**
     * 把还没确认落盘的编辑写回磁盘。只写改动过的字段，不新增/删除条目。
     * 同一时刻只跑一轮：在途期间的新编辑会留在同一份记录里，等这轮结束后再带上，
     * 失败不摘除记录（保留首次基线），所以后续成功不会把之前失败的那笔当成已存过。
     */
    async flushPendingSave({ waitForInflight = false, background = false, auto = false } = {}) {
        if (useSessions) return this.flushSessions({ waitForInflight, background, auto });
        if (STATE.debouncer) {
            clearTimeout(STATE.debouncer);
            STATE.debouncer = null;
        }
        if (!pendingWrites.size && !pendingFlush) return true;
        if (pendingFlush) {
            // 已经有一轮在写：等不等它由调用方决定。
            // 换书加载不等（进得去的页面先连上），导入/导出/结构操作/上下文切换要等。
            return waitForInflight ? pendingFlush : true;
        }

        pendingFlush = (async () => {
            let failure = null;
            for (const record of [...pendingWrites.values()]) {
                if (deletedBooks.has(record.book)) {
                    pendingWrites.delete(record.book);
                    logger.warn(`条目保存取消："${record.book}" 已删除`);
                    continue;
                }
                record.status = 'inflight';
                // 这份快照是这一次真正发出去的内容；写完比对 revision，
                // 不一致说明写期间又改了，记录留着让下一轮补上
                const revision = record.revision;
                const sent = structuredClone(record.entries);
                try {
                    const result = await withWorldbookWriteLock(
                        () => API.saveEntryDiff(record.book, record.before, sent),
                    );
                    this.lastSaveError = null;
                    // ok=false：目标书已经不在了，不重试、也不重建
                    if (result?.ok !== false) {
                        // 先按「实际确认写入的字段」推进基线，再处理冲突：
                        // 写成功的部分从此算已落盘，后面还没写的编辑按新基线重新算 diff
                        record.before = this.advanceBaseline(record.before, sent, result);
                        await this.handleMergeConflicts(record.book, result?.conflicts || []);
                        if (record.revision === revision) {
                            pendingWrites.delete(record.book);
                        } else {
                            record.status = 'dirty';
                        }
                    } else {
                        pendingWrites.delete(record.book);
                    }
                } catch (error) {
                    record.status = 'failed';
                    record.error = String(error?.message || error);
                    this.lastSaveError = { book: record.book, message: record.error };
                    logger.error('条目保存失败', error);
                    failure = failure || error;
                }
            }
            if (failure) throw failure;
            // 写成功了但记录还在（写期间又编辑过）：马上补一轮，别把这次编辑留到下次换书才写
            if (pendingWrites.size) this.schedulePendingRetry();
            return true;
        })().finally(() => { pendingFlush = null; });
        return pendingFlush;
    },

    /**
     * 写入成功后推进基线：没有冲突的条目按发出去的值算「已落盘」；
     * 有冲突的条目只推进没被拒的字段，被拒的格子保留旧基线，等用户处理。
     * 这样同一轮里「写完又改」的部分下一轮能准确重放，不会把刚写成的值当成外部改动。
     */
    advanceBaseline(before, sent, result) {
        const conflicts = result?.conflicts || [];
        // 本笔实际补上的身份标记也要进基线：否则下一轮会把「磁盘多了一个新标」误判成外部换条。
        const tags = result?.tags || {};
        if (!conflicts.length) {
            const next = structuredClone(sent);
            for (const item of next) {
                const tag = tags[Number(item.uid)];
                if (tag) item.kelaodeEntryId = tag;
            }
            return next;
        }
        const baseByUid = new Map((before || []).map(item => [Number(item.uid), item]));
        const blocked = new Map();
        for (const item of conflicts) {
            blocked.set(Number(item.uid), new Set(item.fields || []));
        }
        return sent.map(entry => {
            const uid = Number(entry.uid);
            const fields = blocked.get(uid);
            if (!fields) return structuredClone(entry);
            const prev = baseByUid.get(uid);
            if (!prev) return structuredClone(entry);
            // fields 为空 = 整条都没写（磁盘上已删，或身份对不上）
            if (!fields.size) return structuredClone(prev);
            const merged = structuredClone(entry);
            const tag = tags[uid];
            if (tag) merged.kelaodeEntryId = tag;
            for (const field of fields) {
                if (Object.hasOwn(prev, field)) merged[field] = structuredClone(prev[field]);
                else delete merged[field];
            }
            return merged;
        });
    },

    /**
     * 会话引擎：按书单飞、全局写队列串行，界面上的切书与编辑不等别的书。
     * 与旧路径互斥——开关在 init() 里定一次，失败也不自动降级。
     */
    engineName() {
        return useSessions ? 'session' : 'legacy';
    },

    // 仅供隔离测试与回退：初始化阶段调用一次，运行中不允许来回切
    setEngine(name) {
        useSessions = name === 'session';
        return useSessions;
    },

    sessionFor(book) {
        return sessions.ensure(book, { incarnation: incarnationOf(book) });
    },

    /**
     * 会话失效判定：本插件已删书、已换实例，或会话自身被标 orphan。
     * 迟到的回执按它丢弃，不碰面板也不碰宿主缓存。
     */
    isStaleSession(session) {
        if (!session) return true;
        if (session.state === 'orphan') return true;
        return !this.isBookAlive(session.book);
    },

    async flushSessions({ waitForInflight = false, background = false, auto = false } = {}) {
        if (STATE.debouncer) {
            clearTimeout(STATE.debouncer);
            STATE.debouncer = null;
        }
        const books = [...sessions.all()]
            .filter(session => session.intentCount() > 0
                || session.state === 'failed'
                || (session.state === 'unverified' && session.intentCount() > 0))
            .map(session => session.book);
        if (!books.length) return true;
        const runs = books.map(book => this.flushBookSession(book, { waitForInflight, auto }));
        if (background) {
            // 切角色/聊天只要求「不挡切换」：写入继续在自己的队列里跑完，失败体现在会话状态里
            for (const run of runs) run.catch(() => {});
            return true;
        }
        const results = await Promise.allSettled(runs);
        // 还有需要自动补写的（退避中的、或在途结束后又冒出输入的）就继续排
        if ([...sessions.all()].some(session => sessionAutoFlushable(session) && !flightFor(session))) {
            this.schedulePendingRetry();
        }
        const failed = results.find(item => item.status === 'rejected');
        if (failed) throw failed.reason;
        return true;
    },

    async flushBookSession(book, { waitForInflight = false, auto = false, skipReconcile = false } = {}) {
        const session = this.sessionFor(book);
        if (this.isStaleSession(session)) return true;
        const inflight = flightFor(session);
        if (inflight) return waitForInflight ? inflight.promise : true;
        // 上笔结果未知：先做一次只读核对。核对得出来就退出 unverified；读不到就一直保持，等下次触发。
        // 切回这本书的加载会自己发一次权威读，那个读兼做核对（见 loadBook 的 skipReconcile），
        // 否则同一次切换会连发两次 GET。
        if (session.state === 'unverified' && !skipReconcile) {
            const reconciled = await this.reconcileSession(session);
            if (!reconciled || !session.intentCount()) return true;
        }
        if (!session.intentCount()) return true;
        // 失败退避：只有用户又有新输入（或手动操作要求等待）时才立刻重试；
        // 自动补写与其它书的防抖都必须等这本书的退避时间到。
        const hasNewInput = session.lastSeq() > (session.failedSeq || 0);
        if (session.state === 'failed' && !hasNewInput && !waitForInflight
            && session.retryAt && Date.now() < session.retryAt) {
            return true;
        }
        if (auto) {
            if (session.state === 'failed' && (session.failures || 0) > SAVE_MAX_AUTO_RETRIES) return true;
            if (session.retryAt && Date.now() < session.retryAt) return true;
        }

        const promise = this.runSessionBatch(session);
        sessionFlights.set(book, { session, promise });
        try {
            return await promise;
        } finally {
            // 只清理自己那一个 flight：旧实例的 Promise 不得清掉同名新实例的 flight
            if (sessionFlights.get(book)?.session === session) sessionFlights.delete(book);
            // 本轮结束时还有没写完的就接着排：不再看 legacy pendingWrites
            if (session.intentCount() && session.state !== 'unverified' && session.state !== 'orphan') {
                this.schedulePendingRetry();
            }
        }
    },

    /**
     * 核对上一笔结果未知的写入：只读不重放，按发送值/原值/第三方值分别结算。
     * 返回是否已经退出 unverified。
     */
    async reconcileSession(session, { disk = null, render = true } = {}) {
        if (!session || session.state !== 'unverified' || !session.unverifiedBatch) return false;
        const pending = session.unverifiedBatch;
        let data = disk;
        if (!data) {
            const token = session.beginRead();
            try {
                data = await readBookFromDisk(session.book, { syncCache: false });
            } catch {
                return false;
            }
            if (!data) return false;
            if (!session.acceptRead(token, { strict: false })) return false;
            if (!session.observe(data, token)) return false;
            acceptBookSnapshot(session.book, data);
        }
        if (this.isStaleSession(session)) return false;
        const result = session.reconcileUnverified(data);
        if (!result?.resolved) return false;
        if (result.addedConflicts) this.warnSessionConflicts(session, result.addedConflicts);
        // 这一批真的写进去了（盘上就是发送值）：按批次补一次兼容通知，负载用刚读到的权威快照。
        // already/conflict/reject 不在这里冒充成功写入。
        if (pending?.posted && (result.receipts || []).some(receipt => receipt.kind === 'confirmed')) {
            await this.notifySessionBatch(session, pending.batch, data);
        }
        if (render && session.book === STATE.currentBookName) {
            try { this.applySessionView(session); } catch (error) {
                logger.warn('会话视图刷新失败', { error: String(error?.message || error) });
            }
        }
        if (session.intentCount() && session.state === 'dirty') this.schedulePendingRetry();
        return true;
    },

    /**
     * 兼容通知的唯一出口：按批次只发一次，负载是最新已接受快照。
     * 必须在写入锁之外调用（监听器可能重入写队列）。
     */
    async notifySessionBatch(session, batch, data) {
        if (!session || !batch || !data) return;
        try {
            await notifyBookUpdated(session.book, data, {
                incarnation: session.incarnation,
                instanceId: session.instanceId,
                batchId: batch.id,
            });
        } catch (error) {
            logger.warn('世界书更新通知失败', { error: String(error?.message || error) });
        }
    },

    warnSessionConflicts(session, added) {
        const recent = session.conflicts.list(session.book).slice(-added);
        const fields = [...new Set(recent.map(item => item.field))];
        toastr.warning(`有 ${added} 项编辑与磁盘不一致（${fields.join('、')}），已留在草稿里`);
        const overflow = session.conflicts.takeOverflowNotice();
        if (overflow) toastr.warning(`冲突草稿已有 ${overflow} 条，没有丢弃任何一条；建议导出后清理`);
    },

    async runSessionBatch(session) {
        if (session.state === 'unverified' || session.state === 'orphan') return true;
        const batch = session.beginBatch();
        if (!batch.intents.length) {
            session.endBatch(batch);
            return true;
        }
        let outcome;
        try {
            outcome = await withWorldbookWriteLock(() => this.sessionWriteStep(session, batch));
        } catch (error) {
            if (this.isStaleSession(session)) {
                session.endBatch(batch);
                return true;
            }
            session.failBatch(batch, String(error?.message || error));
            throw error;
        }
        // 写期间书被本插件删掉、或换成了另一个实例：迟到回执一律作废
        if (this.isStaleSession(session)) {
            session.endBatch(batch);
            return true;
        }

        try {
            switch (outcome.status) {
                case 'noop': {
                    // 权威读没产生补丁，但那份 disk 仍是最新事实：接受它，界面与宿主缓存才不会停在旧值
                    if (outcome.disk && outcome.token) {
                        // 仍然有效才发布：出锁之后若有更晚的读被接纳，这份回包只能当历史
                        if (session.acceptRead(outcome.token, { strict: true })) {
                            acceptBookSnapshot(session.book, outcome.disk);
                            session.observe(outcome.disk, session.beginRead());
                        }
                    }
                    const beforeConflicts = session.conflicts.size();
                    session.applyReceipts(batch, outcome.receipts, { data: outcome.disk || null });
                    const added = session.conflicts.size() - beforeConflicts;
                    this.syncSessionPanel(session);
                    await this.afterSessionReceipts(session, { refresh: added > 0, added });
                    break;
                }
                case 'posted':
                    await this.verifySessionWrite(session, batch, outcome);
                    break;
                case 'missing': {
                    const beforeConflicts = session.conflicts.size();
                    session.applyReceipts(batch, batch.intents.map(intent => ({
                        uid: intent.uid, field: intent.field, kind: 'reject', reason: 'missing-target',
                    })), { data: null });
                    const added = session.conflicts.size() - beforeConflicts;
                    await this.afterSessionReceipts(session, { refresh: true, added });
                    break;
                }
                case 'stale':
                    session.endBatch(batch);
                    break;
                case 'unknown':
                    session.markUnverified(batch, outcome.error || 'unknown-outcome', {
                        receipts: outcome.receipts || [], sent: outcome.next || null, posted: true,
                    });
                    toastr.warning('保存结果未知，编辑已保留；请刷新核对后再继续');
                    await this.afterSessionReceipts(session);
                    break;
                default:
                    session.failBatch(batch, outcome.error);
                    throw new Error(outcome.error || '保存失败');
            }
        } finally {
            if (session.intentCount() && session.state !== 'unverified' && session.state !== 'orphan') {
                this.schedulePendingRetry();
            }
        }
        return true;
    },

    // 锁内：复核 → 权威读 → 算补丁 → 写。任何一步发现会话已换就退出，不写。
    async sessionWriteStep(session, batch) {
        if (this.isStaleSession(session)) return { status: 'stale' };
        if (session.epoch !== batch.epoch || session.incarnation !== batch.incarnation) return { status: 'stale' };
        const token = session.beginRead();
        let disk = null;
        try {
            disk = await readBookFromDisk(session.book, { syncCache: false });
        } catch (error) {
            return { status: 'failed', error: String(error?.message || error) };
        }
        if (!disk) return { status: 'missing' };
        // 读发起之后有过确认写入，或已有更新的读：这一份不可信
        if (!session.acceptRead(token)) return { status: 'stale' };
        if (this.isStaleSession(session)) return { status: 'stale' };

        const plan = buildSessionPatch(disk, batch);
        // 身份预期在本批计划里冻结：核对与未确认恢复都按它判，不回到最新 observed 或表上找
        session.noteBatchPlan(batch, plan.expectedByUid);
        if (!plan.writes.size) return { status: 'noop', receipts: plan.receipts, disk, token };

        const next = applySessionWrites(disk, plan.writes, plan.keys);
        const posted = await postBook(session.book, next);
        if (posted.status === 'sent') return { status: 'posted', receipts: plan.receipts, next, disk };
        if (posted.status === 'unknown') return { status: 'unknown', error: posted.error, receipts: plan.receipts, next };
        return { status: 'failed', error: posted.error || `HTTP ${posted.httpStatus}`, receipts: plan.receipts };
    },

    async verifySessionWrite(session, batch, outcome) {
        const token = session.beginRead();
        let disk = null;
        try {
            disk = await readBookFromDisk(session.book, { syncCache: false });
        } catch {
            disk = null;
        }
        if (this.isStaleSession(session)) return;
        // 「核对这次写了什么」和「能不能更新整本书」分开：
        // 只有仍然有效的读（书实例、写代次、读序号都对得上）才可以发布到宿主缓存、观测与通知；
        // 迟到的旧回包最多拿来核对本批字段，不推进界面、不覆盖更新的快照。
        const basis = this.verifyBasis(session, token, disk);
        if (!basis) {
            // 写已经发出去了，但没能确认落盘：不推进起点，标未确认并留下原批次
            session.markUnverified(batch, disk ? 'stale-readback' : 'readback-failed', {
                receipts: outcome.receipts || [], sent: outcome.next || null, posted: true,
            });
            toastr.warning(disk
                ? '已提交写入，但核对读到的是更早的状态；编辑已保留，稍后核对落盘'
                : '已提交写入但没能确认落盘，编辑已保留');
            this.schedulePendingRetry();
            return;
        }
        const receipts = verifySessionPatch(basis.data, outcome.receipts, batch.expectedByUid);
        const beforeConflicts = session.conflicts.size();
        session.applyReceipts(batch, receipts, { data: basis.data });
        const added = session.conflicts.size() - beforeConflicts;
        if (basis.fresh) {
            acceptBookSnapshot(session.book, disk);
            session.observe(disk, session.beginRead());
        }
        // 只有本批真有字段确认落盘才发成功通知：身份失效（换标/缺标/重复）时
        // 即使磁盘值碰巧相等也不能冒充成功；旧回包同样不能发。
        if (receipts.some(receipt => receipt.kind === 'confirmed')) {
            await this.notifySessionBatch(session, batch, session.lastAcceptedData() || basis.data);
        }
        this.syncSessionPanel(session);
        await this.afterSessionReceipts(session, { refresh: added > 0, added });
    },

    /**
     * 写后核对的依据。先看这次读是否仍然算数；不算数时，如果会话已经接纳了更晚的读，
     * 就用那份来核本批字段——旧回包不能倒灌观测、宿主缓存或通知。
     */
    verifyBasis(session, token, disk) {
        if (disk && session.acceptRead(token, { strict: true })) return { data: disk, fresh: true };
        const newer = session.acceptedSince(token);
        if (newer) return { data: newer, fresh: false };
        return null;
    },

    // ---------- R9-B3：弹窗/扩展写入口的共用保存链 ----------

    captureBookDialog(kind, name, options = {}) {
        return captureBookDialogTicket(kind, name, options);
    },

    bookTicketCurrent(ticket) {
        return bookTicketIsCurrent(ticket);
    },

    /**
     * 建立弹窗打开基准：先等这本书自己的待写，再用一次权威读拿盘面。
     * 不使用宿主缓存兜底，不把别的书的在途写算进来；读被接受后才刷新会话与宿主缓存。
     */
    async prepareBookForEdit(ticket) {
        const stale = message => extensionWriteError(message, 'stale-ticket');
        if (!bookTicketIsCurrent(ticket)) throw stale('世界书或页面已变化，请重新打开');
        const book = ticket.book;
        const existing = sessions.get(book);
        if (existing) {
            try {
                await this.flushBookSession(book, { waitForInflight: true });
            } catch {
                throw extensionWriteError('条目尚未保存，操作已取消', 'flush');
            }
            if (!bookTicketIsCurrent(ticket)) throw stale('世界书或页面已变化，请重新打开');
            const afterFlush = sessions.get(book);
            if (!afterFlush || (existing.instanceId && afterFlush.instanceId !== existing.instanceId)) {
                throw stale('世界书会话已更换，请重新打开');
            }
        }
        const afterWait = sessions.get(book);
        if (afterWait) {
            if (afterWait.state === 'unverified') {
                throw extensionWriteError('上一笔保存结果未确认，请刷新核对后再操作', 'unverified');
            }
            if (afterWait.state === 'failed' || afterWait.state === 'orphan'
                || afterWait.intentCount() > 0 || afterWait.batch) {
                throw extensionWriteError('条目尚未保存，操作已取消', 'dirty');
            }
        }
        const read = await readBookFromDiskResult(book, { syncCache: false });
        if (!bookTicketIsCurrent(ticket)) throw stale('世界书或页面已变化，请重新打开');
        if (read.status === 'missing') {
            this.markBookDeleted(book);
            throw extensionWriteError('世界书不存在', 'missing');
        }
        if (read.status === 'error') {
            throw extensionWriteError(`无法读取世界书：${read.error || '读取失败'}`, 'read');
        }
        const session = sessions.get(book) || this.sessionFor(book);
        if (session.incarnation !== ticket.incarnation) throw stale('世界书已更换，请重新打开');
        if (session.state === 'unverified') {
            throw extensionWriteError('上一笔保存结果未确认，请刷新核对后再操作', 'unverified');
        }
        if (session.state === 'failed' || session.state === 'orphan'
            || session.intentCount() > 0 || session.batch) {
            throw extensionWriteError('条目尚未保存，操作已取消', 'dirty');
        }
        const token = session.beginRead();
        if (!session.observe(read.data, token)) throw stale('世界书或页面已变化，请重新打开');
        if (!bookTicketIsCurrent(ticket) && (ticket.sessionId ?? ticket.instanceId) != null) {
            throw stale('世界书会话已更换，请重新打开');
        }
        // 第一次建立会话时把会话实例号补进票据；之后同名重建/回收重开都能识别。
        if (ticket.sessionId == null) ticket.sessionId = session.instanceId;
        if (!bookTicketIsCurrent(ticket)) throw stale('世界书或页面已变化，请重新打开');
        if (session.intentCount() > 0 || session.batch || session.state === 'failed' || session.state === 'unverified') {
            throw extensionWriteError('条目尚未保存，请稍后重试', 'dirty');
        }
        acceptBookSnapshot(book, read.data);
        if (book === STATE.currentBookName) {
            try { this.syncSessionPanel(session); } catch (error) {
                logger.warn('打开弹窗前同步面板失败', { error: String(error?.message || error) });
            }
        }
        return read.data;
    },

    /**
     * 快照/随机组/配套正则共用的保存链：
     * 同步票据 → 等本书待写（锁外）→ 未确认核对 → 锁内新读与更新/写前复核/只读回读 → 锁外发布。
     * 不自动重放；失败或未确认都抛错，由调用方保留弹窗里的选择与草稿。
     */
    async updateExtensionBook(name, update, options = {}) {
        if (!name || typeof update !== 'function') throw new Error('世界书更新参数无效');
        const ticket = options.ticket
            || this.captureBookDialog(options.kind || 'extension-update', name, {
                requireCurrentBook: !!options.requireCurrentBook,
            });
        if (!ticket || ticket.book !== name) throw extensionWriteError('世界书已变化，请重新打开');
        const assertTicket = (message = '世界书或页面已变化，请重新打开') => {
            if (!bookTicketIsCurrent(ticket)) throw extensionWriteError(message, 'stale-ticket');
        };
        const assertSessionReady = () => {
            const session = sessions.get(name);
            if (!session) return;
            if (session.incarnation !== ticket.incarnation) {
                throw extensionWriteError('世界书已更换，请重新打开', 'stale-ticket');
            }
            const bound = ticket.sessionId ?? ticket.instanceId;
            if (bound != null && session.instanceId !== bound) {
                throw extensionWriteError('世界书会话已更换，请重新打开', 'stale-ticket');
            }
            if (session.state === 'unverified') {
                throw extensionWriteError('上一笔保存结果未确认，请刷新核对后再操作', 'unverified');
            }
            if (session.state === 'failed' || session.state === 'orphan' || session.batch) {
                throw extensionWriteError('条目尚未保存，操作已取消', 'dirty');
            }
            if (session.intentCount() > 0) {
                throw extensionWriteError('条目尚未保存，操作已取消', 'dirty');
            }
        };
        assertTicket();
        if (options.wait !== false) {
            if (sessions.get(name)) {
                try {
                    await this.flushBookSession(name, { waitForInflight: true });
                } catch {
                    throw extensionWriteError('条目尚未保存，操作已取消', 'flush');
                }
            }
            assertTicket();
            assertSessionReady();
        }
        // 一次实际保存分配一个写操作号：同一弹窗里的多次修改各自通知、各自核对，不共用去重键。
        const writeId = ++structureOpSeq;
        let outcome;
        try {
            outcome = await withWorldbookWriteLock(async () => {
                assertTicket('世界书或页面已变化，操作已取消');
                // 同书上一次操作结果未知：先在这把锁里只读核对；证据不足就不写。
                const pendingCheck = await this.checkPendingStructureLocked(name);
                if (!pendingCheck.ok) {
                    throw extensionWriteError('上一次操作结果仍未确认，请刷新核对后再继续', 'unconfirmed');
                }
                const read = await readBookFromDiskResult(name, { syncCache: false });
                assertTicket('世界书或页面已变化，操作已取消');
                if (read.status === 'missing') return { status: 'missing' };
                if (read.status === 'error') {
                    throw extensionWriteError(`无法读取世界书：${read.error || '读取失败'}`, 'read');
                }
                const disk = read.data;
                assertSessionReady();
                const next = update(disk, { ticket, opId: ticket.opId });
                if (!next || typeof next !== 'object' || Array.isArray(next) || typeof next.then === 'function') {
                    throw new Error('世界书更新结果无效');
                }
                if (stableStringify(next) === stableStringify(disk)) {
                    return { status: 'none', disk, next: disk };
                }
                const pending = createBookUpdatePostcondition(disk, next);
                // 紧贴 POST 前再只读一次：GET 返回后、计划期间外页是否已改动整书盘面。
                const recheck = await readBookFromDiskResult(name, { syncCache: false });
                assertTicket('世界书或页面已变化，操作已取消');
                if (recheck.status === 'missing') return { status: 'missing' };
                if (recheck.status === 'error') {
                    throw extensionWriteError(`无法读取世界书：${recheck.error || '读取失败'}`, 'read');
                }
                if (stableStringify(recheck.data) !== stableStringify(disk)) {
                    throw extensionWriteError('世界书在保存前被改动，请重新打开后再试', 'changed');
                }
                assertSessionReady();
                const posted = await postBook(name, next);
                if (posted.status === 'sent') {
                    let back = null;
                    try { back = await readBookFromDiskResult(name, { syncCache: false }); } catch { /* 未确认 */ }
                    if (back?.status === 'ok' && checkStructurePostcondition(pending, back.data) === 'applied') {
                        return { status: 'written', disk: back.data, next };
                    }
                    unconfirmedStructure.set(name, {
                        opId: writeId, kind: 'book-update', pending,
                        baselineStable: stableStringify(disk),
                    });
                    return { status: 'posted-unverified' };
                }
                if (posted.status === 'failed') {
                    throw extensionWriteError(`保存世界书失败（HTTP ${posted.httpStatus}）`, 'post-failed');
                }
                if (posted.status === 'not-sent') {
                    throw extensionWriteError('保存请求未发送', 'not-sent');
                }
                // 超时/断线：可能已落盘，只读核对；绝不自动重发。
                let back = null;
                try { back = await readBookFromDiskResult(name, { syncCache: false }); } catch { /* 未确认 */ }
                if (back?.status === 'ok' && checkStructurePostcondition(pending, back.data) === 'applied') {
                    return { status: 'written', disk: back.data, next };
                }
                unconfirmedStructure.set(name, {
                    opId: writeId, kind: 'book-update', pending,
                    baselineStable: stableStringify(disk),
                });
                return { status: 'unconfirmed' };
            });
        } catch (error) {
            throw error;
        }
        if (outcome.status === 'missing') {
            this.markBookDeleted(name);
            throw extensionWriteError('世界书不存在', 'missing');
        }
        if (outcome.status === 'unconfirmed' || outcome.status === 'posted-unverified') {
            toastr.warning('保存结果未确认，修改已保留；请刷新核对后再继续');
            throw extensionWriteError('保存结果未确认，修改已保留；请刷新核对后再继续', 'unconfirmed');
        }
        if (!bookInstanceIsCurrent(ticket)) {
            throw extensionWriteError('这本书已被替换，操作结果未应用到当前世界书', 'replaced');
        }
        // 锁外发布：只把已验证的快照交给同一个书实例；通知按 opId 只发一次。
        let session = sessions.get(name);
        if (!session) session = this.sessionFor(name);
        let latest = outcome.disk;
        if (session && session.incarnation === ticket.incarnation && session.state !== 'orphan') {
            const token = session.beginRead();
            if (session.observe(outcome.disk, token)) latest = session.lastAcceptedData() || latest;
        }
        acceptBookSnapshot(name, latest);
        if (outcome.status === 'written') {
            const current = sessions.get(name);
            try {
                await notifyBookUpdated(name, latest, {
                    incarnation: incarnationOf(name),
                    instanceId: current?.instanceId ?? 0,
                    batchId: 'extension-' + writeId,
                });
            } catch (error) {
                logger.warn('扩展保存通知失败', { error: String(error?.message || error) });
            }
        }
        const after = sessions.get(name);
        if (after && after.book === STATE.currentBookName && after.state !== 'orphan') {
            try { this.syncSessionPanel(after); } catch (error) {
                logger.warn('扩展保存后面板同步失败', { error: String(error?.message || error) });
            }
        }
        return outcome.next || outcome.disk;
    },


    /**
     * 把已确认落盘、又不在本批意图里的字段差量同步到面板：
     * 用户没有重载也要看到别的页面已经改好的 X。正在输入/聚焦的控件由 UI 层跳过，
     * 这里只镜像 UI 真正应用成功的字段，保证「界面显示的」和「面板里的」始终是同一份。
     */
    syncSessionPanel(session) {
        if (!session || session.state === 'orphan') return 0;
        if (session.book !== STATE.currentBookName || STATE.entriesBookName !== session.book) return 0;
        if (!STATE.entriesIntentId || !Array.isArray(STATE.entries) || !STATE.entries.length) return 0;
        if (typeof UI.applyEntryFields !== 'function') return 0;
        // 只处理这次观测里真的变过的那几条：单字段保存不再整表扫一遍
        const pending = session.pendingPanelSync();
        if (!pending.length) return 0;
        const byUid = panelIndex();
        let total = 0;
        for (const rawUid of pending) {
            const uid = Number(rawUid);
            const entry = byUid.get(uid);
            if (!entry) { session.clearPanelSync(uid); continue; }
            const view = session.viewEntry(uid);
            if (!view) { session.clearPanelSync(uid); continue; }
            const patch = {};
            for (const field of PANEL_FIELDS) {
                if (session.hasIntent(uid, field)) continue;   // 本地草稿优先，不拿盘值盖掉
                if (sameFieldValue(field, entry[field], view[field])) continue;
                patch[field] = cloneField(view[field]);
            }
            if (!Object.keys(patch).length) { session.clearPanelSync(uid); continue; }
            const applied = UI.applyEntryFields(uid, patch);
            if (!applied) { session.keepPanelSync(uid); continue; }
            for (const [field, value] of Object.entries(applied)) {
                entry[field] = cloneField(value);
                total += 1;
            }
            // selective 没有独立控件，但类型开关会把它一起写成意图：跟着同一次已接受快照对齐，
            // 免得下一轮把旧值当成「第三个值」报冲突。
            if (Object.hasOwn(applied, 'constant') && Object.hasOwn(patch, 'selective')
                && !Object.hasOwn(applied, 'selective')) {
                entry.selective = cloneField(patch.selective);
            }
            // 控件真的换了值：这一行的展示快照要跟着走（含上面的 selective 联动），
            // 下一轮起点仍取用户看到的这份。
            session.noteDisplayedEntry(uid, entry);
            // 还在聚焦/正在输入的字段这一轮没换掉，留着下次再同步
            if (Object.keys(patch).some(field => !Object.hasOwn(applied, field))) session.keepPanelSync(uid);
            else session.clearPanelSync(uid);
        }
        return total;
    },

    async afterSessionReceipts(session, { refresh = false, added = 0 } = {}) {
        if (added > 0) {
            this.warnSessionConflicts(session, added);
            refresh = true;      // 被拒的字段要从卡片上撤掉草稿，必须重绘
        }
        // 纯确认不重绘：视图内容本来就是用户看到的那份，千条级别重建整张列表是白花时间
        if (!refresh || session.book !== STATE.currentBookName) return;
        try { this.applySessionView(session); } catch (error) { logger.warn('会话视图刷新失败', { error: String(error?.message || error) }); }
    },

    applySessionView(session) {
        const entries = session.materialize();
        // 会话没有观测时不要重绘：那会把面板列表清空，等下一次权威读
        if (!entries.length) return;
        entries.sort((a, b) => {
            const scoreA = this.getEntrySortScore(a);
            const scoreB = this.getEntrySortScore(b);
            if (scoreA !== scoreB) return scoreB - scoreA;
            return (a.order ?? 0) - (b.order ?? 0) || a.uid - b.uid;
        });
        STATE.entries = entries;
        STATE.entriesBookName = session.book;
        indexPanelEntries(STATE.entries);
        // 列表真正安装时冻结每一行的身份证据；后续 observe 不把新标灌回旧行。
        session.installPanelRows(STATE.entries);
        // 整表重绘后控件就是派生视图的一份拷贝，不需要再逐条补同步
        session.clearAllPanelSync();
        if (EntryWrites.isLoading?.()) return;
        EntryWrites.finishLoad(session.book, entries, { incarnation: session.incarnation });
        UI.renderList();
        UI.updateHeaderInfo();
    },

    conflictsState() {
        return sessions.listConflicts();
    },

    dropSessionConflict(id) {
        return sessions.takeConflict(id);
    },

    /**
     * 自动补写调度：按「仍有未确认意图的会话」排下一轮，不再依赖 legacy pendingWrites。
     * 三种情况分开：新输入立刻补写、失败按书退避、结果未知不自动重放。
     */
    schedulePendingRetry(delay = null) {
        if (retryTimer) return;
        if (STATE.debouncer) return;      // 防抖计时器本来就会 flush，不排两份
        let wait = delay;
        if (wait == null) {
            const now = Date.now();
            let best = null;
            if (useSessions) {
                for (const session of sessions.all()) {
                    if (!sessionAutoFlushable(session)) continue;
                    if (flightFor(session)) continue;
                    const due = Math.max(0, (session.retryAt || 0) - now);
                    best = best == null ? due : Math.min(best, due);
                }
            }
            if (best == null) {
                if (!pendingWrites.size) return;
                best = 250;
            }
            wait = best;
        }
        retryTimer = setTimeout(() => {
            retryTimer = null;
            const hasWork = useSessions
                ? [...sessions.all()].some(session => sessionAutoFlushable(session) && !flightFor(session))
                : pendingWrites.size > 0;
            if (!hasWork) return;
            this.flushPendingSave({ waitForInflight: false, auto: true }).catch(() => {
                // 失败已经体现在会话状态与提示里，这里只避免未处理的 rejection
            });
        }, Math.max(0, wait));
    },

    hasPendingSave() {
        if (useSessions) {
            return [...sessions.all()].some(session => session.intentCount() > 0
                || session.state === 'failed' || session.state === 'unverified');
        }
        return pendingWrites.size > 0;
    },

    pendingSaveState() {
        if (useSessions) {
            return [...sessions.all()]
                .filter(session => session.intentCount() > 0 || session.state !== 'clean')
                .map(session => session.describe());
        }
        return [...pendingWrites.values()].map(record => ({
            book: record.book,
            status: record.status,
            error: record.error || null,
        }));
    },

    /**
     * 合并冲突的处理：保留磁盘版本，提示用户，并按磁盘重载面板。
     */
    async handleMergeConflicts(book, conflicts) {
        if (!conflicts?.length) return;
        const fields = new Set(conflicts.flatMap(item => item.fields || []));
        const stale = conflicts.some(item => item.staleIdentity);
        toastr.warning(stale
            ? `有 ${conflicts.length} 条条目的身份已变化（可能被重新分配了 uid），没有写入`
            : `有 ${conflicts.length} 条条目已在别处被修改或删除，保留了磁盘上的版本`);
        logger.warn('条目保存存在外部改动', {
            book,
            uids: conflicts.map(item => item.uid),
            fields: [...fields],
            stale,
        });
        await this.reloadCurrentBookQuietly(book);
    },

    async reloadCurrentBookQuietly(book) {
        if (!book || STATE.currentBookName !== book) return;
        try { await this.loadBook(book); }
        catch (error) { logger.warn('外部改动后重载失败', error); }
    },

    /**
     * 写入凭据：必须是当前已验证的列表，且这次加载意图没有被覆盖。
     * token 传入时还要复核「同一个版本」——弹窗排队期间书被换掉就作废。
     */
    verifiedEntryTarget(origin, token = null) {
        const owned = token ? (EntryWrites.stillOwned(token) ? token : null) : EntryWrites.capture();
        const valid = !!owned && owned.entries === STATE.entries && this.canEditEntries()
            && !deletedBooks.has(owned.book);
        if (!valid) {
            logger.warn(`条目写入被拒绝：${origin}`, EntryWrites.describe());
            return null;
        }
        return { book: owned.book, entries: owned.entries, version: owned.version };
    },

    rejectEntryWrite(origin, { silent = false } = {}) {
        if (silent) return;
        const loading = EntryWrites.isLoading();
        toastr.warning(loading
            ? '世界书正在加载，完成后再操作'
            : '这份列表已不是当前世界书的，未写入磁盘');
        logger.warn(`条目写入未执行：${origin}`);
    },

    /**
     * 一次落盘：目标、版本和「改前的样子」都要对得上。
     * after 是「准备写下去的列表」——排序弹窗和批量在私有副本上算，不改共享列表，
     * 所以失败后同一个弹窗再点一次还能重新发请求，不会因为内存已经改过而变成「没有变化」。
     * 返回写入结果（ok / status / changed / changedUids / conflicts），不再只给布尔值：
     * 排序和批量要据此区分全成、部分成功、冲突、失败与没有变化。
     */
    async commitEntries(target, before, after, origin) {
        const list = Array.isArray(after) ? after : target.entries;
        if (!EntryWrites.stillOwned(target) || target.entries !== STATE.entries) {
            this.rejectEntryWrite(origin);
            return { ok: false, status: 'rejected', changed: 0, changedUids: [], conflicts: [] };
        }
        if (deletedBooks.has(target.book)) {
            logger.warn(`条目写入取消："${target.book}" 已删除`);
            return { ok: false, status: 'rejected', changed: 0, changedUids: [], conflicts: [] };
        }
        if (useSessions) {
            // 会话引擎：按字段差异生成结构计划，复用共用屏障与草稿箱
            const token = EntryWrites.capture();
            if (!token) {
                this.rejectEntryWrite(origin);
                return { ok: false, status: 'rejected', changed: 0, changedUids: [], conflicts: [] };
            }
            const ticket = this.structureTicket(origin, token);
            const byUid = new Map((before || []).map(item => [Number(item?.uid), item]));
            const items = [];
            for (const item of list || []) {
                const uid = Number(item?.uid);
                const prior = byUid.get(uid);
                if (!prior) continue;
                const fields = {};
                const origins = {};
                let changed = false;
                for (const field of Object.keys(item || {})) {
                    if (field === 'uid' || field === ENTRY_TAG) continue;
                    if (sameFieldValue(field, prior[field], item[field])) continue;
                    fields[field] = structuredClone(item[field]);
                    origins[field] = structuredClone(prior[field]);
                    changed = true;
                }
                if (!changed) continue;
                const evidence = this.captureStructureEvidence([uid], token)[0];
                if (!evidence) continue;
                items.push({ uid, evidence, fields, origins });
            }
            if (!items.length) {
                return { ok: true, status: 'none', changed: 0, changedUids: [], conflicts: [], book: target.book };
            }
            const outcome = await this.runStructureOperation(ticket, (disk, t, session) => {
                const resolved = items.map(item => ({
                    ...item,
                    evidence: this.resolveStructureEvidence(item.evidence, session),
                }));
                const plan = planFieldChanges(disk, resolved);
                if (!plan.writes.size) {
                    return {
                        conflicts: plan.conflicts, receipts: plan.receipts,
                        nothingToWrite: true, disk,
                    };
                }
                return {
                    data: applySessionWrites(disk, plan.writes, plan.keys),
                    pending: { kind: 'field-changes', expected: { changes: plan.changes } },
                    changedUids: [...plan.writes.keys()],
                    conflicts: plan.conflicts,
                    receipts: plan.receipts,
                };
            });
            const status = outcome.status === 'ok' || outcome.status === 'none' ? outcome.status
                : (outcome.status === 'partial' || outcome.status === 'conflict') ? outcome.status : 'failed';
            return {
                ok: status === 'ok' || status === 'none' || status === 'partial',
                status, changed: outcome.changed || 0, changedUids: outcome.changedUids || [],
                conflicts: outcome.conflicts || [], book: target.book,
                ...(outcome.status === 'unconfirmed' || outcome.status === 'posted-unverified' || outcome.status === 'cancelled' || outcome.status === 'rejected' || outcome.status === 'failed'
                    ? { barrierStatus: outcome.status } : {}),
            };
        }
        try {
            const result = await withWorldbookWriteLock(
                () => API.saveEntryDiff(target.book, before, list),
            );
            if (result?.ok === false) {
                return { ok: false, status: 'failed', changed: 0, changedUids: [], conflicts: [], book: target.book };
            }
            const conflicts = result?.conflicts || [];
            const changed = result?.changed || 0;
            const status = conflicts.length ? (changed ? 'partial' : 'conflict') : (changed ? 'ok' : 'none');
            return {
                ok: true, status, changed, changedUids: result?.changedUids || [], conflicts, book: target.book,
            };
        } catch (error) {
            this.lastSaveError = { book: target.book, message: String(error?.message || error) };
            logger.error('条目保存失败', error);
            return {
                ok: false, status: 'failed', changed: 0, changedUids: [], conflicts: [],
                book: target.book, error: String(error?.message || error),
            };
        }
    },

    /**
     * 把写入结果按实际落盘情况说清楚，并在部分/冲突时按磁盘重载面板。
     */
    async reportWriteOutcome(outcome, { success, none } = {}) {
        if (!outcome) return;
        switch (outcome.status) {
            case 'ok':
                if (success) toastr.success(success);
                await this.reloadCurrentBookQuietly(outcome.book);
                break;
            case 'none':
                if (none) toastr.info(none);
                break;
            case 'partial':
                toastr.warning(`${outcome.changed} 项已保存，${outcome.conflicts.length} 项已有外部修改，未写入`);
                await this.reloadCurrentBookQuietly(outcome.book);
                break;
            case 'conflict':
                toastr.warning(`${outcome.conflicts.length} 项已有外部修改或已被删除，未写入`);
                await this.reloadCurrentBookQuietly(outcome.book);
                break;
            case 'failed':
                toastr.error('保存失败，编辑还在，可重试');
                break;
            case 'rejected':
                break;
        }
    },

    /**
     * 一轮编辑开始：第一次编辑时拍基线。之后同一本书的编辑沿用它，
     * 这样即使中间某次保存失败，后面再编辑也不会把失败的那笔算进基线里。
     */
    beginEntryRound(target) {
        const existing = pendingWrites.get(target.book);
        if (existing) {
            existing.entries = target.entries;
            return existing;
        }
        const record = {
            book: target.book,
            before: structuredClone(target.entries),
            entries: target.entries,
            status: 'dirty',
            error: null,
            revision: 0,
        };
        pendingWrites.set(target.book, record);
        return record;
    },

    /**
     * 排一次防抖保存。基线只在本轮第一次编辑前拍一次。
     */
    scheduleEntrySave(target) {
        if (STATE.debouncer) clearTimeout(STATE.debouncer);
        if (useSessions) this.sessionFor(target.book).lastTouchedAt = Date.now();
        else this.beginEntryRound(target);
        STATE.debouncer = setTimeout(() => {
            STATE.debouncer = null;
            this.flushPendingSave().catch(() => {
                toastr.error('条目保存失败，编辑还在，可重试');
            });
        }, 1500); // 延长防抖以减少 I/O
    },

    async loadBoundBooksSetAsync() {
        return await API.getAllBoundBookNames();
    },

    getEntrySortScore(entry) {
        const context = getContext();
        const anDepth = (context.chatMetadata && context.chatMetadata['note_depth'])
            ?? (context.extensionSettings && context.extensionSettings.note && context.extensionSettings.note.defaultDepth)
            ?? 4;
        const pos = typeof entry.position === 'number' ? entry.position : 1;

        if (pos === 0) return 100000; 
        if (pos === 1) return 90000;  
        if (pos === 5) return 80000;  
        if (pos === 6) return 70000;  
        if (pos === 4) return entry.depth ?? 4;
        if (pos === 2) return anDepth + 0.6;
        if (pos === 3) return anDepth + 0.4;
        return -9999;
    },

    async init() {
        if (STATE.isInitialized) return;
        // 引擎开关只在这里读一次：之后不再切换，也不因为某次失败自动降级
        useSessions = readEngineChoice();
        UI.initTooltips();
        this.registerCharDeleteListener();

        const es = eventSource;
        const et = event_types;

        es.on(et.SETTINGS_UPDATED, () => {
            if (document.getElementById(CONFIG.id)) {
                this.refreshAllContext();
                // 分词器/模型切换后旧计数不再有效，重画角标与统计栏
                UI.handleTokenSettingsChanged?.();
            }
        });
        es.on(et.WORLDINFO_UPDATED, (name, data) => {
            if (STATE.currentBookName !== name) return;
            // 自己刚写完的那一份：面板里已经是磁盘上的内容，不必再整本重载
            if (isSelfWrite(name)) return;
            if (useSessions) {
                // 会话引擎只做失效标记，不整本重读：重载会把编辑起点和草稿一起冲掉。
                // 真正的合并发生在下一次权威读（保存或用户主动刷新）时。
                const session = sessions.get(name);
                if (session) session.lastTouchedAt = Date.now();
                if (STATE.editLock) STATE.pendingReload = true;
                return;
            }
            if (STATE.editLock) {
                // 编辑锁开启中：先记下有更新待应用，暂不刷新/重排，避免打断正在编辑的输入框
                STATE.pendingReload = true;
                return;
            }
            this.loadBook(name);
        });
        es.on(et.CHAT_CHANGED, () => {
            if (document.getElementById(CONFIG.id)) this.handleContextSwitch('chat');
        });
        es.on(et.CHARACTER_SELECTED, () => {
            setTimeout(() => {
                if (document.getElementById(CONFIG.id)) this.handleContextSwitch('character');
            }, 100);
        });
        es.on(et.CHARACTER_EDITED, () => { if (document.getElementById(CONFIG.id)) this.refreshAllContext(); });

        STATE.isInitialized = true;
        await this.refreshAllContext();
        logger.info("Initialization complete.");
    },

    /**
     * 换角色/群/聊天：先保存已经发出的编辑，再作废旧上下文里的写权与统计，
     * 然后按当前身份重新读一次同一本书——编辑和统计都要在新上下文里重新验证过才启用。
     */
    async handleContextSwitch(origin) {
        contextEpoch += 1;
        if (useSessions) {
            // 会话按书保留、写入继续在自己的队列里：切换不等任何在途保存，进得去的页面先连上
            this.flushPendingSave({ background: true }).catch(() => {});
        } else {
            try {
                await this.flushPendingSave({ waitForInflight: true });
            } catch {
                // 保存失败不阻断上下文切换，但待写快照留着，用户能看到提示
                toastr.error('切换前保存失败，编辑还在，可稍后重试');
            }
        }
        EntryWrites.invalidate();
        STATE.entriesIntentId = null;
        TokenStats.cancelLoad();
        await this.refreshAllContext();
        if (STATE.currentBookName) await this.loadBook(STATE.currentBookName);
        logger.info('上下文已切换', { origin, epoch: contextEpoch });
    },

    markBookDeleted(book, { keepPendingRename = false } = {}) {
        if (!book) return;
        // 本插件已经确认这本书没了：立即作废这本书的写入资格，未结草稿转成孤立草稿。
        // 只动这一本：管理页删乙书不能撤销甲书正在编辑的凭据。
        const session = sessions.get(book);
        if (session) session.invalidate('orphan', { draftReason: 'book-deleted' });
        sessions.drop(book);
        bumpIncarnation(book);
        deletedBooks.add(book);
        unconfirmedStructure.delete(book);
        pendingDeletes.delete(book);
        if (!keepPendingRename) pendingRenames.delete(book);
        pendingCreates.delete(book);
        dropPendingNewCopiesFor(book);
        importReservations.delete(book);
        EntryWrites.releaseBook(book);
        // 这本书挂起的加载意图立即失效：迟到的读回不能再授权写权，别的书不受影响
        if (STATE.loadIntent?.book === book) {
            loadIntentSeq += 1;
            STATE.loadIntentId = loadIntentSeq;
            STATE.loadIntent = null;
        }
        EntryWrites.invalidateBook(book);
        pendingWrites.delete(book);
        sessionFlights.delete(book);
        forgetBook(book);
        if (STATE.currentBookName === book) {
            STATE.currentBookName = null;
            STATE.entries = [];
            indexPanelEntries(STATE.entries);
            STATE.entriesBookName = null;
            STATE.entriesIntentId = null;
            TokenStats.cancelLoad();
        }
    },

    reviveBook(book, { bump = true } = {}) {
        if (!book) return;
        deletedBooks.delete(book);
        // 同名重建/导入覆盖是另一个实例：旧会话不复活，旧草稿留在冲突箱里
        sessions.drop(book, { draftReason: 'book-replaced' });
        if (bump) bumpIncarnation(book);
        EntryWrites.invalidateBook(book);
        unconfirmedStructure.delete(book);
        pendingDeletes.delete(book);
        pendingRenames.delete(book);
        pendingCreates.delete(book);
        dropPendingNewCopiesFor(book);
        importReservations.delete(book);
        EntryWrites.releaseBook(book);
    },

    /**
     * 新建结果未知时只读核对：明确已有匹配的空书才认领一次；明确不存在才解除占用允许重试。
     * 读取仍失败就保留待核对与预留，禁止自动重发。
     */
    async reconcilePendingCreate(name) {
        const pending = pendingCreates.get(name);
        if (!pending) return { ok: true, idle: true };
        if (pending.check) return pending.check;
        const work = (async () => {
            let read;
            try {
                read = await readBookFromDiskResult(name, { syncCache: false });
            } catch (error) {
                return { ok: false, stage: 'unknown', error: String(error?.message || error) };
            }
            // 提交结果前再次确认仍是同一笔待核对，防期间被删除/重建/另一轮结算覆盖。
            if (pendingCreates.get(name) !== pending) return { ok: true, idle: true, superseded: true };
            if (read.status === 'error') return { ok: false, stage: 'unknown', error: read.error };
            if (read.status === 'missing') {
                pendingCreates.delete(name);
                EntryWrites.releaseBook(name);
                return { ok: true, created: false };
            }
            if (stableStringify(read.data) !== stableStringify({ entries: {} })) {
                pendingCreates.delete(name);
                EntryWrites.releaseBook(name);
                return { ok: false, stage: 'conflict', exists: true };
            }
            // 先同步认领结算（删待核对、换代、发布快照），再在锁外等待宿主刷新和通知。
            pendingCreates.delete(name);
            this.reviveBook(name);
            EntryWrites.releaseBook(name);
            acceptBookSnapshot(name, read.data);
            let listRefreshError = null;
            try {
                await getContext().updateWorldInfoList();
            } catch (error) {
                listRefreshError = String(error?.message || error);
            }
            if (listRefreshError) {
                toastr.error(`世界书 "${name}" 已创建，但刷新世界书列表待处理：${listRefreshError}`);
            }
            await notifyBookUpdated(name, read.data, {
                incarnation: incarnationOf(name),
                instanceId: sessions.get(name)?.instanceId ?? 0,
                batchId: pending.batchId,
            }).catch(() => {});
            try { await this.refreshAllContext(); } catch {}
            if (listRefreshError) {
                return { ok: false, stage: 'list-refresh', created: true, data: read.data, listRefreshError };
            }
            return { ok: true, created: true, data: read.data };
        })();
        pending.check = work;
        try {
            return await work;
        } finally {
            if (pending.check === work) delete pending.check;
        }
    },

    /**
     * 改名删旧结果未知后的只读恢复：同时复核旧名与新名。
     * 旧名仍在 → 删除未生效，释放旧名占用；旧名已缺且新副本仍匹配 → 结清旧实例并认领新实例一次。
     */
    async reconcilePendingRename(oldName) {
        const pending = pendingRenames.get(oldName);
        if (!pending) return { ok: true, idle: true };
        if (pending.check) return pending.check;
        const work = (async () => {
            const newName = pending.newName;
            try {
                if (!pending.oldConfirmed) {
                    const oldRead = await readBookFromDiskResult(oldName, { syncCache: false });
                    if (pendingRenames.get(oldName) !== pending) return { ok: true, idle: true, superseded: true };
                    if (oldRead.status === 'error') {
                        return { ok: false, stage: 'unknown', error: oldRead.error };
                    }
                    if (oldRead.status === 'missing') {
                        // 旧名已确认不存在：立即作废旧实例、拒旧写并释放旧占用；
                        // 但新名尚未核对完成的事实必须保留在 pendingRenames 中，不能随普通缺书加载被清掉。
                        pending.oldConfirmed = true;
                        this.markBookDeleted(oldName, { keepPendingRename: true });
                    } else if (oldRead.status === 'ok') {
                        const newPreview = await readBookFromDiskResult(newName, { syncCache: false });
                        if (pendingRenames.get(oldName) !== pending) return { ok: true, idle: true, superseded: true };
                        if (newPreview.status === 'error') {
                            return { ok: false, stage: 'unknown', error: newPreview.error };
                        }
                        const newExists = newPreview.status === 'ok';
                        const newOwned = newExists && !!pending.data
                            && stableStringify(newPreview.data) === stableStringify(pending.data);
                        const oldUnchanged = !!pending.data
                            && stableStringify(oldRead.data) === stableStringify(pending.data);
                        pendingRenames.delete(oldName);
                        if (oldUnchanged) EntryWrites.releaseBook(oldName);
                        else this.reviveBook(oldName);
                        if (newOwned) {
                            this.reviveBook(newName);
                            EntryWrites.releaseBook(newName);
                            acceptBookSnapshot(newName, newPreview.data);
                            if (!oldUnchanged) {
                                toastr.warning(`旧名 "${oldName}" 已被重建，绑定或关联待核对（旧名 "${oldName}"、新名 "${newName}"）`);
                            }
                            let listRefreshError = null;
                            try {
                                await getContext().updateWorldInfoList();
                            } catch (error) {
                                listRefreshError = String(error?.message || error);
                                toastr.error(`世界书 "${newName}" 已生成，但刷新世界书列表待处理（旧名 "${oldName}"、新名 "${newName}"）：${listRefreshError}`);
                            }
                            await notifyBookUpdated(newName, newPreview.data, {
                                incarnation: incarnationOf(newName),
                                instanceId: sessions.get(newName)?.instanceId ?? 0,
                                batchId: pending.batchId,
                            }).catch(() => {});
                            try { await this.refreshAllContext(); } catch {}
                        }
                        return { ok: true, oldExists: true, oldUnchanged, oldReplaced: !oldUnchanged, newExists, newOwned };
                    }
                }
                const newRead = await readBookFromDiskResult(newName, { syncCache: false });
                if (pendingRenames.get(oldName) !== pending) return { ok: true, idle: true, superseded: true };
                if (newRead.status === 'error') {
                    return { ok: false, stage: 'unknown', error: newRead.error, oldSettled: pending.oldConfirmed === true };
                }
                const newExists = newRead.status === 'ok';
                const newOwned = newExists && !!pending.data
                    && stableStringify(newRead.data) === stableStringify(pending.data);
                pendingRenames.delete(oldName);
                if (!newOwned) {
                    return { ok: false, oldExists: false, newExists, newOwned: false };
                }
                // 同步认领新实例与快照，再在锁外完成宿主书单/绑定/布局并通知。
                this.reviveBook(newName);
                EntryWrites.releaseBook(newName);
                acceptBookSnapshot(newName, newRead.data);
                let completion = null;
                if (typeof pending.complete === 'function') {
                    const context = getContext();
                    const scope = {
                        avatar: context?.characters?.[context?.characterId]?.avatar,
                        chatId: context?.chatId ?? null,
                        chatMetadata: context?.chatMetadata ?? null,
                    };
                    try {
                        completion = await pending.complete(scope);
                    } catch (error) {
                        completion = {
                            ok: false, bindingError: String(error?.message || error),
                            pending: ['binding'], stages: { binding: 'failed' },
                        };
                    }
                }
                if (completion) {
                    if (completion.listRefreshError) {
                        toastr.error(`世界书文件已重命名为 "${newName}"，但刷新世界书列表待处理（旧名 "${oldName}"、新名 "${newName}"）：${completion.listRefreshError}`);
                    }
                    if (completion.bindingError || (completion.pending || []).some(item => item === 'layout' || item === 'chat-binding')) {
                        toastr.warning(`世界书文件已重命名为 "${newName}"，但绑定或关联待处理（旧名 "${oldName}"、新名 "${newName}"）${completion.bindingError ? '：' + completion.bindingError : ''}`);
                    }
                } else {
                    toastr.warning(`世界书文件已重命名为 "${newName}"，但宿主书单/绑定迁移待核对（旧名 "${oldName}"、新名 "${newName}"）`);
                }
                await notifyBookUpdated(newName, newRead.data, {
                    incarnation: incarnationOf(newName),
                    instanceId: sessions.get(newName)?.instanceId ?? 0,
                    batchId: pending.batchId,
                }).catch(() => {});
                try { await this.refreshAllContext(); } catch {}
                return { ok: true, oldExists: false, newExists, newOwned, completion };
            } catch (error) {
                return { ok: false, stage: 'unknown', error: String(error?.message || error) };
            }
        })();
        pending.check = work;
        try {
            return await work;
        } finally {
            if (pending.check === work) delete pending.check;
        }
    },

    /**
     * 写新已落盘但首次读回失败（尚未发删旧）：只读核对新名一次，结清新副本并同步书单。
     * 旧书与旧绑定原样保留，绝不续删旧名、重发 edit 或改绑；复核再失败则保留记录。
     */
    async reconcilePendingNewCopy(newName) {
        const pending = pendingNewCopies.get(newName);
        if (!pending) return { ok: true, idle: true };
        if (pending.check) return pending.check;
        const work = (async () => {
            let read;
            try {
                read = await readBookFromDiskResult(newName, { syncCache: false });
            } catch (error) {
                return { ok: false, stage: 'unknown', error: String(error?.message || error) };
            }
            if (pendingNewCopies.get(newName) !== pending) return { ok: true, idle: true, superseded: true };
            if (read.status === 'error') {
                toastr.warning(`新书 "${newName}" 的写入结果仍未确认（旧名 "${pending.oldName}" 仍保留），请稍后再刷新核对`);
                return { ok: false, stage: 'unknown', error: read.error };
            }
            if (read.status === 'missing') {
                pendingNewCopies.delete(newName);
                toastr.warning(`新书 "${newName}" 未写入（旧名 "${pending.oldName}" 仍保留），可重新发起`);
                return { ok: true, newExists: false, newOwned: false, verified: true };
            }
            const matches = !!pending.data
                && stableStringify(read.data) === stableStringify(pending.data);
            pendingNewCopies.delete(newName);
            if (!matches) {
                toastr.warning(`新书 "${newName}" 已存在但内容与本次写入不一致（旧名 "${pending.oldName}" 仍保留），未认领`);
                try { await getContext().updateWorldInfoList(); } catch {}
                try { await this.refreshAllContext(); } catch {}
                return { ok: false, stage: 'mismatch', newExists: true, newOwned: false, verified: false };
            }
            // 先同步认领新实例与快照；旧书/旧全局/旧聊天/旧角色绑定完全不动，也不发删旧。
            this.reviveBook(newName);
            EntryWrites.releaseBook(newName);
            acceptBookSnapshot(newName, read.data);
            let listRefreshError = null;
            try {
                await getContext().updateWorldInfoList();
            } catch (error) {
                listRefreshError = String(error?.message || error);
            }
            if (listRefreshError) {
                toastr.error(`新书 "${newName}" 已核对写入，但刷新世界书列表待处理（旧名 "${pending.oldName}"、新名 "${newName}"）：${listRefreshError}`);
            } else {
                toastr.warning(`新书 "${newName}" 已核对写入；旧书 "${pending.oldName}" 仍保留，未迁移旧书绑定`);
            }
            await notifyBookUpdated(newName, read.data, {
                incarnation: incarnationOf(newName),
                instanceId: sessions.get(newName)?.instanceId ?? 0,
                batchId: pending.batchId,
            }).catch(() => {});
            try { await this.refreshAllContext(); } catch {}
            return { ok: true, newExists: true, newOwned: true, verified: true, listRefreshError };
        })().catch(error => ({ ok: false, stage: 'unknown', error: String(error?.message || error) }));
        pending.check = work;
        try {
            return await work;
        } finally {
            if (pending.check === work) delete pending.check;
        }
    },

    isBookAlive(book) {
        return !!book && !deletedBooks.has(book);
    },

    /**
     * 在第一个 await 之前登记加载意图：谁要加载哪本书、属于哪个角色/群/聊天、哪个面板。
     */
    beginLoadIntent(name) {
        const context = getContext();
        loadIntentSeq += 1;
        const intent = {
            id: loadIntentSeq,
            epoch: contextEpoch,
            book: name,
            charId: context?.characterId ?? null,
            groupId: context?.groupId ?? null,
            chatId: context?.chatId ?? null,
            panel: document.getElementById(CONFIG.id),
        };
        STATE.loadIntent = intent;
        STATE.loadIntentId = intent.id;
        return intent;
    },

    /**
     * 这次意图还算不算数：序号没被覆盖、上下文没换、面板还活着、角色/群/聊天没换。
     */
    intentIsCurrent(intent) {
        if (!intent || intent.id !== STATE.loadIntentId) return false;
        if (intent.epoch !== contextEpoch) return false;
        if (!intent.panel || !intent.panel.isConnected) return false;
        const context = getContext();
        return (context?.characterId ?? null) === intent.charId
            && (context?.groupId ?? null) === intent.groupId
            && (context?.chatId ?? null) === intent.chatId;
    },

    /**
     * 当前列表能不能编辑/保存：必须属于最新意图，且这条意图仍然有效。
     */
    canEditEntries() {
        if (!STATE.entriesIntentId || STATE.entriesIntentId !== STATE.loadIntentId) return false;
        return this.intentIsCurrent(STATE.loadIntent);
    },

    /**
     * 统计代次的身份：书 + 角色/群 + 聊天 + 加载意图。任一项变化都算新一代。
     */
    tokenIdentity(intent = STATE.loadIntent) {
        const context = getContext();
        return {
            book: STATE.currentBookName,
            charId: context?.characterId ?? null,
            groupId: context?.groupId ?? null,
            chatId: context?.chatId ?? null,
            load: intent?.id ?? null,
        };
    },

    async refreshAllContext() {
        try {
            // 快速加载核心数据（不包含耗时的 boundBooksSet）
            const [all, char, glob, chat] = await Promise.all([
                API.getAllBookNames(),
                API.getCharBindings(),
                API.getGlobalBindings(),
                API.getChatBinding()
            ]);

            STATE.allBookNames = all.sort((a, b) => a.localeCompare(b));
            STATE.bindings.char = char;
            STATE.bindings.global = glob;
            STATE.bindings.chat = chat;
            STATE.metadata = API.getMetadata();

            // 清理已删除世界书的孤儿元数据
            const metaKeys = Object.keys(STATE.metadata);
            let needsSave = false;
            metaKeys.forEach(key => {
                // 全局偏好不是世界书的元数据，即使当前没有同名书也不能当孤儿清理。
                if (key === '__GLOBAL_CONFIG__') return;
                if (!STATE.allBookNames.includes(key)) {
                    delete STATE.metadata[key];
                    needsSave = true;
                }
            });
            if (needsSave) {
                await API.saveMetadata(STATE.metadata);
            }

            if (STATE.currentView === 'manage' && document.getElementById(CONFIG.id)) {
                this.refreshManageBindings();
            }

            UI.renderBookSelector();
            requestRegexSync();
        } catch (e) {
            logger.error("Failed to refresh context:", e);
        }
    },

    async refreshManageBindings() {
        const panel = document.getElementById(CONFIG.id);
        if (!panel || STATE.currentView !== 'manage') return;
        try {
            const map = await this.loadBoundBooksSetAsync();
            if (document.getElementById(CONFIG.id) !== panel || STATE.currentView !== 'manage') return;
            if (STATE.boundBooksSet === map) return;
            STATE.boundBooksSet = map;
            STATE.isManageDirty = true;
            UI.renderManageView(document.getElementById('wb-manage-search')?.value || '');
        } catch {
            logger.warn('管理页绑定统计加载失败');
        }
    },

    async switchView(viewName) {
        await this.flushPendingSave();
        UI.updateGlider(viewName);
        document.querySelectorAll('.wb-tab').forEach(el => {
            el.classList.toggle('active', el.dataset.tab === viewName);
        });

        setTimeout(() => {
            STATE.currentView = viewName;
            document.querySelectorAll('.wb-view-section').forEach(el => el.classList.add('wb-hidden'));
            const targetView = document.getElementById(`wb-view-${viewName}`);
            if (targetView) targetView.classList.remove('wb-hidden');

            if (viewName === 'binding') {
                UI.renderBindingView();
            } else if (viewName === 'manage') {
                // 修复一：确保视图显示后再计算滑块位置
                UI.updateManageGlider(STATE.manageTab);
                this.refreshManageBindings();

                if (STATE.isManageDirty) {
                    UI.renderManageView();
                    // 这里原本直接修改，移到 renderManageView 内部管理
                }
            } else if (viewName === 'editor') {
                if (STATE.currentBookName && !STATE.allBookNames.includes(STATE.currentBookName)) {
                    STATE.currentBookName = null;
                    STATE.entries = [];
                    indexPanelEntries(STATE.entries);
                    STATE.entriesBookName = null;
                    STATE.entriesIntentId = null;
                    EntryWrites.invalidate();
                    UI.renderList();
                }
                UI.renderBookSelector();
                UI.updateHeaderInfo();
            }
        }, 10);
    },

    /**
     * 意图作废时连带收回写入权：新的加载自己会登记，晚到的旧加载不碰它。
     */
    dropLoadIntent(intent) {
        if (STATE.loadIntentId === intent?.id) EntryWrites.abandonLoad();
    },

    async loadBook(name) {
        if (!name) return;
        const requestId = ++loadRequestSeq;
        // 未知的新建/改名结果先按权威读结清一次；读取仍失败时保持待核对，不抢写也不重放。
        if (pendingCreates.has(name)) await this.reconcilePendingCreate(name);
        if (pendingNewCopies.size) {
            for (const pending of [...pendingNewCopies.values()]) {
                if (name === pending.oldName || name === pending.newName) {
                    await this.reconcilePendingNewCopy(pending.newName);
                }
            }
        }
        if (pendingRenames.size) {
            for (const [oldName, pending] of [...pendingRenames.entries()]) {
                if (name === oldName || name === pending.newName) await this.reconcilePendingRename(oldName);
            }
        }
        // 恢复核对前的 await 期间用户已选了别的书：只结算原操作，旧请求不得继续加载抢回页面。
        if (requestId !== loadRequestSeq) return;
        if (!this.isBookAlive(name)) {
            logger.warn(`拒绝加载已删除的世界书："${name}"`);
            return;
        }
        // 第一个 await 之前先登记意图：之后每次回包都要复核自己还算不算数
        const intent = this.beginLoadIntent(name);
        // 换书即收回旧列表的写权：加载期间的编辑、排序、批量都落不到新书上
        EntryWrites.beginLoad(name, { incarnation: incarnationOf(name) });
        if (useSessions) {
            // 只结这本书自己那笔；不等在途、也不因为别的书失败而取消这次切换。
            // 本书没结算的意图留在会话里，回来时按草稿恢复。
            // 未确认的书跳过高频抢跑的核对：这次加载自己的直读兼做核对，一次 GET 结清。
            const preSession = this.sessionFor(name);
            this.flushBookSession(name, {
                waitForInflight: false,
                skipReconcile: preSession.state === 'unverified',
            }).catch(() => {});
        } else {
            try {
                await this.flushPendingSave();
            } catch {
                // 保存失败时不带着未落盘的编辑去换书：这次加载取消，面板保持原样
                this.dropLoadIntent(intent);
                toastr.error(`"${name}" 加载取消：上一本书的条目尚未保存`);
                return;
            }
        }
        if (!this.intentIsCurrent(intent)) {
            this.dropLoadIntent(intent);
            return;
        }

        STATE.currentBookName = name;
        // 换书节点上立刻作废旧书的统计批次，避免把上一本的计数算进来；同名重载算新一代
        STATE.entriesBookName = null;
        STATE.entriesIntentId = null;
        TokenStats.beginLoad(this.tokenIdentity(intent), { force: true });
        document.getElementById('wb-regex-editor')?.replaceChildren();

        try {
            let loadedEntries = null;
            let provisional = false;
            if (useSessions) {
                let session = this.sessionFor(name);
                let rawData = null;
                let observed = false;
                let replacedOnce = false;
                let attempts = 0;
                // 读令牌在请求发出之前取：晚到的回包不能重新获得授权。
                // 若这次读期间有确认写入或更晚的读抢先，就重读一次——「被抢先」不是内容错误。
                while (!observed && attempts < 4) {
                    attempts += 1;
                    const token = session.beginRead();
                    let read;
                    try {
                        read = await readBookFromDiskResult(name, { syncCache: false });
                    } catch (error) {
                        read = { status: 'error', data: null, error: String(error?.message || error) };
                    }
                    if (read.status === 'missing') {
                        // 这次加载已经被更新的加载/切书取代：迟到的 404 不能作废新实例
                        if (!this.intentIsCurrent(intent)) {
                            this.dropLoadIntent(intent);
                            return;
                        }
                        // 有效权威读明确缺书：作废旧实例，不能当普通读取失败继续编辑
                        this.markBookDeleted(name);
                        toastr.error(`无法加载世界书 "${name}"：这本书已不存在`);
                        return;
                    }
                    if (read.status === 'error') {
                        // 读取失败（超时/坏 JSON/非 2xx）：不是删除，也不观测、不写缓存、不授写权。
                        // 旧会话与待写保留，宿主缓存只配临时展示。
                        logger.warn('权威读取失败，退回宿主缓存', { book: name, error: read.error });
                        const cached = await getContext().loadWorldInfo(name);
                        if (!cached) throw new Error(`Worldbook ${name} not found`);
                        loadedEntries = entriesFromBookData(cached);
                        provisional = true;
                        break;
                    }
                    rawData = read.data;
                    // 外部同名整体替换：旧书有非空标记集合而新书无任何旧标记、身份结构明显换了。
                    // 只换代一次，新实例重读一次再观测；单条变化/丢标/普通重载不走这里。
                    // 旧书为空时不触发：没有旧身份集合可对照，不算「旧非空身份集合无连续证据」
                    if (!replacedOnce && session.identityIndex && session.identityIndex.entries.size > 0
                        && isSuspectedReplacement(session.identityIndex, indexBook(rawData))) {
                        replacedOnce = true;
                        session.invalidate('replaced', { draftReason: 'book-replaced' });
                        sessions.drop(name, { draftReason: 'book-replaced' });
                        bumpIncarnation(name);
                        session = this.sessionFor(name);
                        continue;
                    }
                    observed = session.observe(rawData, token);
                    if (observed) {
                        // 有效直读一被接受，就在同一个同步段发布到宿主缓存。
                        // 后面还有 await（核对、通知）：期间别的页面的更新不能被这份旧快照回填覆盖。
                        acceptBookSnapshot(name, rawData);
                    }
                }
                if (!provisional && !observed) {
                    // 连续被更晚的读抢先：交给更晚的那次加载，不覆盖它的授权
                    this.dropLoadIntent(intent);
                    return;
                }
                if (!provisional) {
                    // 上次结构操作结果未知的话，这份权威读正好用来核对：已生效结清一次，
                    // 明确未生效允许重新发起，证据不足继续阻止重复。不在这里自动重放。
                    const pendingOp = unconfirmedStructure.get(name);
                    if (pendingOp && rawData) {
                        const verdict = checkStructurePostcondition(pendingOp.pending, rawData);
                        if (verdict === 'applied' || verdict === 'not-applied') settleUnconfirmedStructure(name);
                    }
                    // 上次保存结果未知的话，这份权威读正好用来核对：发送值/原值/第三方值分别结算。
                    // 复用同一次读取，不再另发核对请求。
                    if (session.state === 'unverified') {
                        await this.reconcileSession(session, { disk: rawData, render: false });
                    }
                }
            } else {
                loadedEntries = await API.loadBook(name);
            }
            // 回包后复核：ABA、换角色、关面板、删书都会让这次意图失效
            if (!this.intentIsCurrent(intent) || !this.isBookAlive(name)) {
                // 只有这次意图仍是最新时才清列表状态：过期加载不能把新加载的授权擦掉
                if (STATE.loadIntentId === intent.id) {
                    STATE.entriesBookName = null;
                    STATE.entriesIntentId = null;
                }
                this.dropLoadIntent(intent);
                return;
            }

            // 会话引擎的视图是派生物的：observed 之上叠 confirmed 与 intents，
            // 所以重载不会把本地草稿冲掉，也不会把磁盘里的旧值当成新编辑
            STATE.entries = useSessions && !provisional
                ? this.sessionFor(name).materialize()
                : loadedEntries;
            STATE.entriesBookName = name;
            STATE.entriesIntentId = intent.id;
            indexPanelEntries(STATE.entries);
            // 这份列表马上整表重绘，控件就等于派生视图，不需要再逐条补同步
            if (useSessions && !provisional) this.sessionFor(name).clearAllPanelSync();
            STATE.entries.sort((a, b) => {
                const scoreA = this.getEntrySortScore(a);
                const scoreB = this.getEntrySortScore(b);
                if (scoreA !== scoreB) return scoreB - scoreA;
                return (a.order ?? 0) - (b.order ?? 0) || a.uid - b.uid;
            });
            // 列表真正安装时冻结每一行的身份证据；后续 observe 不把新标灌回旧行。
            // 缓存降级的临时展示不安装证据：那会把旧会话冻结的行换成缓存内容。
            if (!provisional) this.sessionFor(name).installPanelRows(STATE.entries);

            // 加载期间换过模型/分词器的话，代次已经被作废；这里按读回的列表补一代，
            // 不让统计停在空的 0/12
            if (!TokenStats.activeLoad()) {
                TokenStats.beginLoad(this.tokenIdentity(intent), { force: true });
            }

            if (provisional) {
                // 缓存内容只配看：不授予写权，编辑、排序、结构操作都按「不是当前列表」拒绝
                EntryWrites.abandonLoad();
                toastr.warning('权威读取失败，面板暂时只显示缓存内容，编辑已暂停；请重试加载');
            } else {
                // 读回的这个列表现在才获得写权：其余入口都拿不到这份凭据
                EntryWrites.finishLoad(name, STATE.entries, { incarnation: incarnationOf(name) });
            }

            UI.updateHeaderInfo();
            UI.renderList();
            await UI.renderRegexEditor();
            // 异步渲染之后再复核一次，避免把过期列表的编辑器/选择器当成当前
            if (!this.intentIsCurrent(intent)) {
                this.dropLoadIntent(intent);
                return;
            }

            const selector = document.getElementById('wb-book-selector');
            if (selector) selector.value = name;
        } catch (e) {
            if (this.intentIsCurrent(intent)) {
                EntryWrites.abandonLoad();
                logger.error("Load book failed", e);
                toastr.error(`无法加载世界书 "${name}"`);
            } else {
                this.dropLoadIntent(intent);
            }
        }
    },

    toggleEditLock() {
        STATE.editLock = !STATE.editLock;
        if (!STATE.editLock && STATE.pendingReload) {
            // 关闭编辑锁时，如果编辑期间有未应用的更新，此时统一补一次刷新
            STATE.pendingReload = false;
            this.loadBook(STATE.currentBookName);
        }
        return STATE.editLock;
    },

    updateEntry(uid, updater, token = null, targetEvidence = null, fieldOrigins = null) {
        // 过期列表不能成为编辑来源：它可能已经被更新的加载覆盖
        const target = this.verifiedEntryTarget('entry-edit', token);
        if (!target) {
            // 输入框里可能已经打上新字，但这份列表不是当前书的：静默拒绝，不排保存
            this.rejectEntryWrite('entry-edit', { silent: true });
            return false;
        }
        const entry = target.entries.find(e => e.uid === uid);
        if (!entry) return false;

        // updater 先跑在单条独立候选上：校验通过后才把允许字段提交给真实行与意图。
        // 失败时原行、索引、意图、基线完全不变，不会出现「拒绝前先改了 live 对象」。
        const before = structuredClone(entry);
        // updater 在单条深拷贝候选上运行：嵌套字段怎么改都不会碰到 live 行、索引或观测。
        const candidate = structuredClone(entry);
        const originalUid = entry.uid;
        updater(candidate);
        if (candidate.uid !== originalUid) {
            // uid 是写权凭据，不是用户字段：改了就整笔拒绝，不为新 uid 找目标
            logger.warn(`条目编辑被拒绝：updater 改了 uid（${originalUid} → ${candidate.uid}）`);
            return false;
        }
        // 身份标记是凭据，不接受通用 updater 改动（混在普通字段里也一样）。
        if (JSON.stringify(candidate.kelaodeEntryId) !== JSON.stringify(before.kelaodeEntryId)) {
            if (Object.hasOwn(before, 'kelaodeEntryId')) candidate.kelaodeEntryId = before.kelaodeEntryId;
            else delete candidate.kelaodeEntryId;
        }
        const changed = Object.keys(candidate).filter(field => field !== 'uid'
            && field !== 'kelaodeEntryId'
            && JSON.stringify(candidate[field]) !== JSON.stringify(before[field]));
        const copyField = value => structuredClone(value);
        // 弹窗这类入口可以带上「打开时」的字段起点：只覆盖这次提交涉及的字段，
        // 其余字段仍取当前行，避免把已经确认过的别的字段一起倒回旧值。
        let originBase = before;
        if (fieldOrigins && typeof fieldOrigins === 'object') {
            originBase = structuredClone(before);
            for (const [field, origin] of Object.entries(fieldOrigins)) {
                if (!origin || typeof origin !== 'object') continue;
                if (origin.present) originBase[field] = structuredClone(origin.value);
                else delete originBase[field];
            }
        }
        if (useSessions) {
            const session = this.sessionFor(target.book);
            // 弹窗提交带打开时的行证据：同一本书、同一份列表、同一行版本，
            // 或本页已核实的首次补标关系，才允许沿用标记；否则保稿拒写。
            let resolvedEvidence = targetEvidence;
            if (targetEvidence) {
                resolvedEvidence = session.resolveEntryEvidence(uid, targetEvidence);
                if (!resolvedEvidence) {
                    logger.warn(`条目写入被拒绝：弹窗证据已失效（uid ${uid}）`);
                    return false;
                }
            }
            for (const field of changed) {
                entry[field] = copyField(candidate[field]);
                // 起点取用户此刻看到的值；身份证据由会话在第一次 setIntent 时冻结。
                session.setIntent(entry.uid, field, entry[field], {
                    originEntry: originBase,
                    originValue: originBase[field],
                    originPresent: Object.hasOwn(originBase, field),
                    targetEvidence: resolvedEvidence,
                });
            }
        } else if (changed.length) {
            // 基线必须在动手之前拍：第一次编辑时记下「改前的样子」，
            // 之后同一本书的编辑沿用它，失败过的值不会被当成已保存的基线
            const record = this.beginEntryRound(target);
            for (const field of changed) entry[field] = copyField(candidate[field]);
            record.revision += 1;
            record.entries = target.entries;
        }
        UI.updateCardStatus && UI.updateCardStatus(uid);
        UI.renderGlobalStats();

        // 更新搜索文本缓存
        const card = document.querySelector(`.wb-card[data-uid="${uid}"]`);
        if (card) {
            const comment = entry.comment || '';
            const content = entry.content || '';
            card.dataset.searchText = `${comment} ${content}`.toLowerCase();
            // 如果当前有搜索词，重新验证显隐状态
            const searchInput = document.getElementById('wb-search-entry');
            if (searchInput && searchInput.value) {
                const term = searchInput.value.toLowerCase();
                const hasMatch = card.dataset.searchText.includes(term);
                card.classList.toggle('hidden', !hasMatch);
            }
        }

        this.scheduleEntrySave(target);
        return true;
    },

    /**
     * 正文弹窗保存：正文和关键词一次写入，凭据与条目身份在提交时统一复核。
     * 失败时调用方保持弹窗打开，草稿不丢。
     */
    applyEntryDraft(token, uid, patch = {}, targetEvidence = null, fieldOrigins = null) {
        return this.updateEntry(uid, entry => {
            if (Object.hasOwn(patch, 'content')) entry.content = patch.content;
            if (Object.hasOwn(patch, 'key')) entry.key = patch.key;
        }, token, targetEvidence, fieldOrigins);
    },

    /** 弹窗打开时冻结目标身份证据；提交时把它带回去，旧弹窗不能借到替换对象的新标。 */
    captureEntryEvidence(uid, token = null) {
        const owned = token ? (EntryWrites.stillOwned(token) ? token : null) : EntryWrites.capture();
        if (!owned) return null;
        const session = sessions.get(owned.book);
        const row = session?.displayedEvidence?.get(Number(uid));
        if (!row) return null;
        return {
            ...structuredClone(row),
            book: session.book,
            instanceId: session.instanceId,
        };
    },

    /**
     * 增删复制前先把待保存的编辑落盘，再复核「还是不是刚才那本书」：
     * 凭据必须在动手之前抓，flush 之后只做复核——等待期间切了书就取消这次结构操作，
     * 已经发出的那笔编辑仍按原书落盘，不会被取消，也不会落到新选中的书。
     */
    /**
     * 旧引擎（legacy）的增删复制前置：先把待保存的编辑落盘，再复核「还是不是刚才那本书」。
     * 会话引擎走 runStructureOperation 共用屏障，不走这里。
     */
    async settleBeforeStructureChange(origin) {
        const token = EntryWrites.capture();
        if (!token) {
            this.rejectEntryWrite(origin);
            return null;
        }
        if (useSessions) {
            const session = this.sessionFor(token.book);
            // 先 flush（内部会做一次只读核对）；核对不出来的「结果未知」仍然阻止结构操作
            try {
                await this.flushBookSession(token.book, { waitForInflight: true });
            } catch {
                toastr.error('条目尚未保存，操作已取消');
                return null;
            }
            if (session.state === 'unverified') {
                toastr.warning('上一笔保存结果未确认，请刷新核对后再操作');
                return null;
            }
            if (session.intentCount() > 0 || session.state === 'failed' || session.state === 'orphan') {
                toastr.error('条目尚未保存，操作已取消');
                return null;
            }
        } else {
            try {
                await this.flushPendingSave({ waitForInflight: true });
            } catch {
                this.rejectEntryWrite(origin);
                toastr.error('条目尚未保存，操作已取消');
                return null;
            }
        }
        const verified = this.verifiedEntryTarget(origin, token);
        if (!verified) {
            toastr.warning('已切换到其他世界书，这次操作没有执行');
            return null;
        }
        return verified;
    },

    // ---------- R9-B2：结构/书级操作屏障 ----------

    /**
     * 同步取票据：opId、类型、书、实例代次、列表 token、上下文版本、当前会话实例。
     * 票据只带这些不可变标识，证据在各自的 capture* 里冻结成字符串快照。
     */
    /**
     * 本页对这本书已提交（在途）或刚确认的字段：用于确认基线对照时排除自己的改动。
     * 会话里 observed 已是确认后磁盘，confirmed 里还留着确认值，意图里是未发草稿。
     */
    collectOwnPendingChanges(book) {
        // 确认时刻（flush 之前）拍下本页尚未落盘的意图值：flush 之后只有磁盘等于这些值的字段才算自己的改动。
        // 冲突/被拒的意图不会让磁盘等于本页值，自然不会被排除。
        if (!useSessions) {
            const writes = new Map();
            const record = pendingWrites.get(book);
            if (record) {
                const beforeByUid = new Map();
                for (const item of record.before || []) {
                    const key = Number(item?.uid);
                    if (Number.isFinite(key)) beforeByUid.set(key, item);
                }
                for (const item of record.entries || []) {
                    const key = Number(item?.uid);
                    const before = beforeByUid.get(key);
                    if (!Number.isFinite(key) || !before) continue;
                    const box = new Map();
                    for (const field of Object.keys(item)) {
                        if (field === 'uid' || field === ENTRY_TAG) continue;
                        if (!sameFieldValue(field, before[field], item[field])) box.set(field, structuredClone(item[field]));
                    }
                    if (box.size) writes.set(key, box);
                }
            }
            return { writes, displayed: null, legacyTagFill: true };
        }
        const writes = new Map();
        const session = sessions.get(book);
        if (session) {
            for (const [uid, fields] of session.intents || []) {
                const key = Number(uid);
                if (!Number.isFinite(key)) continue;
                const box = writes.get(key) || new Map();
                for (const [field, record] of fields) box.set(field, structuredClone(record.value));
                writes.set(key, box);
            }
            if (session.batch) {
                for (const intent of session.batch.intents || []) {
                    const key = Number(intent.uid);
                    if (!Number.isFinite(key)) continue;
                    const box = writes.get(key) || new Map();
                    box.set(intent.field, structuredClone(intent.value));
                    writes.set(key, box);
                }
            }
        }
        return { writes, displayed: session?.displayedEvidence || null };
    },

    structureTicket(kind, token, extra = {}) {
        if (!token) return null;
        const session = useSessions ? sessions.get(token.book) : null;
        const context = getContext();
        return {
            opId: ++structureOpSeq,
            kind,
            book: token.book,
            incarnation: incarnationOf(token.book),
            token,
            epoch: contextEpoch,
            intentId: STATE.loadIntentId,
            charId: context?.characterId ?? null,
            groupId: context?.groupId ?? null,
            chatId: context?.chatId ?? null,
            instanceId: session?.instanceId ?? null,
            ...extra,
        };
    },

    /**
     * 冻结结构操作目标：行身份（标记/唯一性/实际键）取面板冻结行，
     * 完整持久内容取会话当前视图（观测 + 已确认 + 未发草稿），等待前的点击时刻固定。
     */
    captureStructureEvidence(uids, token = null) {
        const owned = token ? (EntryWrites.stillOwned(token) ? token : null) : EntryWrites.capture();
        if (!owned) return [];
        const session = useSessions ? sessions.get(owned.book) : null;
        const rows = [];
        for (const rawUid of uids || []) {
            const uid = Number(rawUid);
            if (!Number.isFinite(uid)) continue;
            const row = session?.displayedEvidence?.get(uid) || null;
            const view = session ? session.viewEntry(uid) : null;
            const entry = view || (owned.entries || []).find(item => Number(item?.uid) === uid) || null;
            if (!entry) continue;
            const ownTag = typeof entry[ENTRY_TAG] === 'string' && entry[ENTRY_TAG].trim() ? entry[ENTRY_TAG] : '';
            rows.push({
                uid,
                present: true,
                tag: row ? (row.tag || '') : ownTag,
                ambiguous: row ? !!row.ambiguous : false,
                snapshot: entrySnapshot(entry, uid),
                key: row && row.key != null ? String(row.key) : String(uid),
                book: owned.book,
                instanceId: session?.instanceId ?? null,
                version: row?.version ?? null,
            });
        }
        return rows;
    },

    /**
     * 排序弹窗打开时冻结各组成员、位置/深度（分组键）和原 order。
     * 保存时只用这份冻结分组，不拿最新列表重算。
     */
    captureSortGroups(token = null) {
        const owned = token ? (EntryWrites.stillOwned(token) ? token : null) : EntryWrites.capture();
        if (!owned) return [];
        const session = useSessions ? sessions.get(owned.book) : null;
        const entries = session ? session.materialize() : (owned.entries || []);
        const groups = new Map();
        for (const entry of entries) {
            const uid = Number(entry?.uid);
            if (!Number.isFinite(uid)) continue;
            const key = groupKeyOf(entry);
            const evidence = this.captureStructureEvidence([uid], owned)[0];
            if (!evidence) continue;
            if (!groups.has(key)) groups.set(key, { key, items: [] });
            groups.get(key).items.push({ uid, order: entry.order ?? 0, evidence });
        }
        return [...groups.values()];
    },

    /**
     * 等待期间本页刚确认过首次补标：只有面板行带可核对的「无标 → T」关系、
     * 且整条持久内容仍吻合时，才允许把冻结证据的标记推进到 T；否则保持原证据让计划拒写。
     */
    resolveStructureEvidence(evidence, session) {
        if (!evidence) return null;
        const row = session?.displayedEvidence?.get(Number(evidence.uid));
        if (!row || !row.tag || row.tag === evidence.tag) return evidence;
        const proof = row.tagProof;
        if (proof && Number(proof.uid) === Number(evidence.uid)
            && (proof.fromTag || '') === (evidence.tag || '')
            && proof.toTag === row.tag
            && (row.key == null || String(row.key) === String(evidence.key))) {
            return { ...evidence, tag: row.tag, ambiguous: false };
        }
        return evidence;
    },

    /** 结构操作冲突进草稿箱：按目标项留证据，不污染字段意图队列。 */
    recordStructureConflicts(book, incarnation, conflicts, disk) {
        if (!book || !conflicts?.length) return;
        const index = disk ? indexBook(disk) : null;
        for (const item of conflicts) {
            const uid = Number(item.uid);
            const field = item.fields?.[0] || 'order';
            const target = index?.entries?.get(uid) || null;
            const diskPresent = target ? Object.hasOwn(target.raw, field) : false;
            sessions.conflicts.add({
                book,
                incarnation,
                uid,
                field,
                fields: [...(item.fields || [field])],
                seq: null,
                local: structuredClone(item.local ?? null),
                disk: diskPresent ? structuredClone(target.raw[field]) : null,
                diskPresent,
                origin: structuredClone(item.origins?.[field] ?? null),
                originPresent: !!(item.origins && Object.hasOwn(item.origins, field)),
                expectedTag: target?.tag || '',
                staleIdentity: !!item.staleIdentity,
                reason: item.reason || 'conflict',
            });
        }
    },

    /**
     * 共用结构屏障：未确认核对 → 锁外只等本书 → 锁内复核 → 权威读 → 计划 → POST → 回读核对 → 锁外发布。
     * 任何一步发现实例/意图/目标变了都取消；结果未知只保留票据与后置条件，绝不自动重放。
     */
    async runStructureOperation(ticket, planner) {
        const empty = { changed: 0, changedUids: [], conflicts: [], receipts: [] };
        if (!ticket?.book) return { ...empty, status: 'rejected', reason: 'ticket' };
        const book = ticket.book;
        if (deletedBooks.has(book)) return { ...empty, status: 'rejected', reason: 'deleted', book };

        // 同书上一次结构操作结果未知：先只读核对，绝不重放
        const pending = unconfirmedStructure.get(book);
        if (pending) {
            const check = await readBookFromDiskResult(book, { syncCache: false });
            if (check.status === 'ok') {
                const verdict = checkStructurePostcondition(pending.pending, check.data);
                if (verdict === 'applied' || verdict === 'not-applied') {
                    settleUnconfirmedStructure(book);
                } else {
                    toastr.warning('上一次结构操作结果仍未确认，请刷新核对后再继续');
                    return { ...empty, status: 'unconfirmed', book };
                }
            } else if (check.status === 'missing') {
                this.markBookDeleted(book);
                toastr.warning(`世界书 "${book}" 已不存在`);
                return { ...empty, status: 'cancelled', reason: 'missing', book };
            } else {
                toastr.warning('上一次结构操作结果仍未确认，请刷新核对后再继续');
                return { ...empty, status: 'unconfirmed', book };
            }
        }

        // 锁外：只等这本书自己的待写，别的书在途不挡
        try {
            if (useSessions) await this.flushBookSession(book, { waitForInflight: true });
            else await this.flushPendingSave({ waitForInflight: true });
        } catch {
            toastr.error('条目尚未保存，操作已取消');
            return { ...empty, status: 'cancelled', reason: 'flush', book };
        }
        if (useSessions) {
            const session = this.sessionFor(book);
            if (this.isStaleSession(session) || session.incarnation !== ticket.incarnation) {
                return { ...empty, status: 'rejected', reason: 'session', book };
            }
            if (session.state === 'unverified') {
                toastr.warning('上一笔保存结果未确认，请刷新核对后再操作');
                return { ...empty, status: 'unverified', book };
            }
            if (session.intentCount() > 0 || session.state === 'failed' || session.state === 'orphan' || session.batch) {
                toastr.error('条目尚未保存，操作已取消');
                return { ...empty, status: 'cancelled', reason: 'dirty', book };
            }
        }

        let outcome;
        try {
            outcome = await withWorldbookWriteLock(async () => {
                const fail = (reason, status = 'cancelled') => ({ ...empty, status, reason, book });
                if (!EntryWrites.stillOwned(ticket.token, { ignoreReservation: true })) return fail('token', 'rejected');
                if (ticket.token.book !== book) return fail('book', 'rejected');
                if (incarnationOf(book) !== ticket.incarnation) return fail('incarnation', 'rejected');
                if (deletedBooks.has(book)) return fail('deleted', 'rejected');
                if (contextEpoch !== ticket.epoch) return fail('epoch', 'rejected');
                if (STATE.loadIntentId !== ticket.intentId) return fail('intent', 'rejected');
                if (STATE.currentBookName !== book) return fail('current', 'rejected');
                const context = getContext();
                if ((context?.characterId ?? null) !== ticket.charId || (context?.groupId ?? null) !== ticket.groupId
                    || (context?.chatId ?? null) !== ticket.chatId) return fail('context', 'rejected');
                const session = useSessions ? sessions.get(book) : null;
                if (useSessions) {
                    if (!session || this.isStaleSession(session) || session.incarnation !== ticket.incarnation) return fail('session', 'rejected');
                    if (ticket.instanceId != null && session.instanceId !== ticket.instanceId) return fail('instance', 'rejected');
                    if (!session.canDoStructure()) return fail(session.state === 'unverified' ? 'unverified' : 'dirty');
                }
                const read = await readBookFromDiskResult(book, { syncCache: false });
                if (read.status === 'missing') return fail('missing');
                if (read.status === 'error') return { ...empty, status: 'failed', stage: 'read', error: read.error, book };
                const disk = read.data;
                let plan;
                try { plan = planner(disk, ticket, session); }
                catch (error) { return { ...empty, status: 'failed', stage: 'plan', error: String(error?.message || error), book }; }
                if (!plan || plan.cancel) return { ...empty, status: 'cancelled', reason: plan?.cancel || 'plan', book };
                const conflicts = plan.conflicts || [];
                if (plan.nothingToWrite || !plan.data) {
                    return { ...empty, status: conflicts.length ? 'conflict' : 'none', plan, disk, conflicts, receipts: plan.receipts || [], book };
                }
                const next = plan.data;
                // 紧贴 POST 再核票据、实例与前提
                if (!EntryWrites.stillOwned(ticket.token, { ignoreReservation: true })) return fail('token', 'rejected');
                if (incarnationOf(book) !== ticket.incarnation || contextEpoch !== ticket.epoch
                    || STATE.loadIntentId !== ticket.intentId || STATE.currentBookName !== book) return fail('changed', 'rejected');
                if (useSessions) {
                    const current = sessions.get(book);
                    if (!current || current !== session || current.state === 'orphan' || current.incarnation !== ticket.incarnation) {
                        return fail('session', 'rejected');
                    }
                }
                // 计划之后、POST 之前再读一次：整书必须仍是计划所用的那份盘面。
                // 外页在 GET 已取旧快照之后换了 UID / 同名导入 / 继续输入，这里都能看见并取消。
                const recheck = await readBookFromDiskResult(book, { syncCache: false });
                if (recheck.status === 'missing') return fail('missing');
                if (recheck.status === 'error') return { ...empty, status: 'failed', stage: 'read', error: recheck.error, book };
                if (stableStringify(recheck.data) !== stableStringify(disk)) {
                    return { ...empty, status: 'cancelled', reason: 'changed', book };
                }
                // 锁内等待期间用户又输入了新的意图（或排了新批次）：取消，交给防抖按最新状态写，不偷偷执行旧计划
                if (useSessions && (session.intentCount() > 0 || session.batch)) {
                    return { ...empty, status: 'cancelled', reason: 'dirty', book };
                }
                const posted = await postBook(book, next);
                if (posted.status === 'sent') {
                    const back = await readBookFromDiskResult(book, { syncCache: false });
                    if (back.status === 'ok' && (stableStringify(back.data) === stableStringify(next)
                        || checkStructurePostcondition(plan.pending, back.data) === 'applied')) {
                        return { status: 'written', plan, disk: back.data, conflicts, receipts: plan.receipts || [], changedUids: plan.changedUids || [], book };
                    }
                    unconfirmedStructure.set(book, { opId: ticket.opId, kind: ticket.kind, pending: plan.pending, baselineStable: plan.baselineStable || null });
                    return { status: 'posted-unverified', plan, disk: back.status === 'ok' ? back.data : null, conflicts, receipts: plan.receipts || [], book };
                }
                if (posted.status === 'failed') return { ...empty, status: 'failed', stage: 'post', httpStatus: posted.httpStatus, book };
                if (posted.status === 'not-sent') return { ...empty, status: 'failed', stage: 'not-sent', book };
                // unknown：只读核对，不重放
                const back = await readBookFromDiskResult(book, { syncCache: false });
                if (back.status === 'ok' && checkStructurePostcondition(plan.pending, back.data) === 'applied') {
                    return { status: 'written', plan, disk: back.data, conflicts, receipts: plan.receipts || [], changedUids: plan.changedUids || [], book };
                }
                unconfirmedStructure.set(book, { opId: ticket.opId, kind: ticket.kind, pending: plan.pending, baselineStable: plan.baselineStable || null });
                return { status: 'unconfirmed', plan, disk: back.status === 'ok' ? back.data : null, conflicts, receipts: plan.receipts || [], book };
            });
        } catch (error) {
            logger.error('结构操作失败', error);
            toastr.error('操作失败，请重试');
            return { ...empty, status: 'failed', stage: 'lock', error: String(error?.message || error), book };
        }

        // 锁外：结算结果与发布
        if (outcome.status === 'written') {
            if (outcome.conflicts?.length) this.recordStructureConflicts(book, ticket.incarnation, outcome.conflicts, outcome.disk);
            const session = useSessions ? sessions.get(book) : null;
            acceptBookSnapshot(book, outcome.disk);
            if (session && !this.isStaleSession(session) && session.incarnation === ticket.incarnation) {
                if (EntryWrites.stillOwned(ticket.token) && STATE.currentBookName === book) {
                    await this.loadBook(book);
                } else {
                    session.observe(outcome.disk, session.beginRead());
                }
            }
            const changed = (outcome.changedUids || []).length;
            const conflicts = outcome.conflicts || [];
            const status = conflicts.length ? (changed ? 'partial' : 'conflict') : (changed ? 'ok' : 'none');
            // 兼容通知：锁外发一次，按结构 opId 去重；负载用最新已接受快照
            const currentSession = useSessions ? sessions.get(book) : null;
            const latest = currentSession?.lastAcceptedData?.() || outcome.disk;
            if (changed && latest) {
                try {
                    await notifyBookUpdated(book, latest, {
                        incarnation: incarnationOf(book),
                        instanceId: currentSession?.instanceId ?? 0,
                        batchId: 'structure-' + ticket.opId,
                    });
                } catch (error) {
                    logger.warn('结构操作通知失败', { error: String(error?.message || error) });
                }
            }
            return { ...outcome, status, changed, changedUids: outcome.changedUids || [], conflicts };
        }
        if (outcome.status === 'none' || outcome.status === 'conflict') {
            if (outcome.conflicts?.length) this.recordStructureConflicts(book, ticket.incarnation, outcome.conflicts, outcome.disk);
            return { ...outcome, status: outcome.conflicts?.length ? 'conflict' : 'none', changed: 0, changedUids: [], conflicts: outcome.conflicts || [] };
        }
        if (outcome.status === 'unconfirmed' || outcome.status === 'posted-unverified') {
            toastr.warning('操作结果未确认，已保留核对信息；请刷新核对后再继续');
        } else if (outcome.status === 'failed') {
            toastr.error('操作失败，请重试');
        }
        return { ...empty, ...outcome, changed: 0, changedUids: [], conflicts: outcome.conflicts || [] };
    },

    async addNewEntry() {
        if (useSessions) {
            const token = EntryWrites.capture();
            if (!token) {
                this.rejectEntryWrite('create-entry');
                return false;
            }
            const ticket = this.structureTicket('create-entry', token);
            const newEntry = {
                comment: '新建条目', disable: false, content: '',
                constant: true, key: [], order: 0, position: 0, depth: 4, probability: 100, selective: true,
            };
            const outcome = await this.runStructureOperation(ticket, disk => {
                const plan = planCreateEntry(disk, newEntry);
                return {
                    data: { ...disk, entries: { ...(disk.entries || {}), [String(plan.uid)]: plan.entry } },
                    pending: { kind: 'create-entry', expected: { uid: plan.uid, tag: plan.tag, snapshot: plan.snapshot } },
                    changedUids: [plan.uid],
                    conflicts: [],
                };
            });
            return outcome.status === 'ok';
        }
        const target = await this.settleBeforeStructureChange('create-entry');
        if (!target) return false;

        const newEntry = {
            comment: '新建条目', disable: false, content: '',
            constant: true, key: [], order: 0, position: 0, depth: 4, probability: 100, selective: true
        };
        // 排队到真正执行时再复核一次：这期间切书就不写
        const written = await withWorldbookWriteLock(() => {
            if (!EntryWrites.stillOwned(target)) return false;
            return API.createEntry(target.book, [newEntry]);
        });
        // 写入期间被换书的话，不把用户拽回原来的书
        if (written !== false && EntryWrites.stillOwned(target)) await this.loadBook(target.book);
        return written !== false;
    },

    async deleteEntry(uid) {
        if (!confirm("确定要删除此条目吗？")) return false;
        if (useSessions) {
            const token = EntryWrites.capture();
            if (!token) {
                this.rejectEntryWrite('delete-entry');
                return false;
            }
            const ticket = this.structureTicket('delete-entry', token);
            const target = this.captureStructureEvidence([uid], token)[0] || null;
            if (!target) {
                toastr.error('删除未执行：世界书已变化，请刷新后重试');
                return false;
            }
            const outcome = await this.runStructureOperation(ticket, disk => {
                const plan = planDeleteEntries(disk, [target]);
                if (!plan.ok) {
                    return { conflicts: plan.failed.map(item => ({
                        uid: item.uid, fields: ['content'], staleIdentity: true, reason: item.reason,
                        local: null, origins: {},
                    })), nothingToWrite: true };
                }
                return {
                    data: plan.data,
                    pending: { kind: 'delete-entry', expected: { uid: target.uid, tag: target.tag, snapshot: target.snapshot } },
                    changedUids: plan.removed,
                    conflicts: [],
                };
            });
            if (outcome.status === 'ok') return true;
            if (outcome.status === 'conflict' || outcome.status === 'none' || outcome.status === 'partial') {
                toastr.error('删除未执行：世界书已变化，请刷新后重试');
                logger.warn('删除被拒：条目身份或内容已变化', { book: ticket.book, uid });
            }
            return false;
        }
        const target = await this.settleBeforeStructureChange('delete-entry');
        if (!target) return false;
        // 动手前记下这一条的身份：uid 可能在这期间被别的页面重新分配
        const entry = target.entries.find(e => e.uid === uid);
        if (!entry) return false;
        const expected = entryFingerprint(entry);
        const result = await withWorldbookWriteLock(() => {
            if (!EntryWrites.stillOwned(target)) return { ok: false, reason: 'stale-list' };
            return API.deleteEntries(target.book, [{ uid, identity: expected }]);
        });
        if (EntryWrites.stillOwned(target)) await this.loadBook(target.book);
        if (!result || result.ok === false) {
            toastr.error('删除未执行：世界书已变化，请刷新后重试');
            return false;
        }
        if (result.stale?.length) {
            toastr.warning('这个条目的 uid 已被重新分配，删除未执行，请刷新后重试');
            logger.warn('删除被拒：条目身份已变化', { book: target.book, uid });
            return false;
        }
        return true;
    },

    async duplicateEntry(uid) {
        if (useSessions) {
            const token = EntryWrites.capture();
            if (!token) {
                this.rejectEntryWrite('duplicate-entry');
                return false;
            }
            const ticket = this.structureTicket('duplicate-entry', token);
            const source = this.captureStructureEvidence([uid], token)[0] || null;
            if (!source) {
                toastr.warning('这个条目已在别处被删除，复制未执行');
                return false;
            }
            const outcome = await this.runStructureOperation(ticket, disk => {
                const plan = planCopyEntry(disk, source);
                if (!plan.ok) {
                    return { conflicts: [{
                        uid: source.uid, fields: ['content'], staleIdentity: true, reason: plan.reason,
                        local: null, origins: {},
                    }], nothingToWrite: true };
                }
                return {
                    data: { ...disk, entries: { ...(disk.entries || {}), [String(plan.uid)]: plan.entry } },
                    pending: {
                        kind: 'copy-entry',
                        expected: {
                            copy: { uid: plan.uid, tag: plan.tag, snapshot: plan.snapshot },
                            source: { uid: source.uid, tag: source.tag, snapshot: source.snapshot },
                        },
                    },
                    changedUids: [plan.uid],
                    conflicts: [],
                };
            });
            if (outcome.status === 'ok') {
                toastr.success("已复制条目");
                return true;
            }
            if (outcome.status === 'conflict' || outcome.status === 'none' || outcome.status === 'partial') {
                const reason = outcome.conflicts?.[0]?.reason;
                if (reason === 'missing-target') toastr.warning('这个条目已在别处被删除，复制未执行');
                else if (reason === 'stale-target' || reason === 'changed') toastr.warning('这个条目已被修改或 uid 被重新分配，复制未执行，请刷新后重试');
                else toastr.error('复制未执行：世界书已变化');
                logger.warn('复制被拒', { book: ticket.book, uid, reason });
            }
            return false;
        }
        const target = await this.settleBeforeStructureChange('duplicate-entry');
        if (!target) return false;
        const original = target.entries.find(e => e.uid === uid);
        if (!original) return false;
        const expected = entryFingerprint(original);

        const result = await withWorldbookWriteLock(() => {
            if (!EntryWrites.stillOwned(target)) return { ok: false, reason: 'stale-list' };
            return API.copyEntry(target.book, uid, expected);
        });
        if (EntryWrites.stillOwned(target)) await this.loadBook(target.book);
        if (!result || result.ok === false) {
            if (result?.reason === 'deleted') toastr.warning('这个条目已在别处被删除，复制未执行');
            else if (result?.reason === 'stale') toastr.warning('这个条目已被修改或 uid 被重新分配，复制未执行，请刷新后重试');
            else toastr.error('复制未执行：世界书已变化');
            logger.warn('复制被拒', { book: target.book, uid, reason: result?.reason });
            return false;
        }
        toastr.success("已复制条目");
        return true;
    },
    /**
     * 按上下文逻辑重排：位置分数 → order → uid。只动内存里的顺序，写盘单独一次。
     */
    sortEntries(entries) {
        entries.sort((a, b) => {
            const scoreA = this.getEntrySortScore(a);
            const scoreB = this.getEntrySortScore(b);
            if (scoreA !== scoreB) return scoreB - scoreA;
            const orderA = a.order ?? 0;
            const orderB = b.order ?? 0;
            if (orderA !== orderB) return orderA - orderB;
            return a.uid - b.uid;
        });
    },

    async sortByPriority() {
        const target = this.verifiedEntryTarget('sort-by-priority');
        if (!target) {
            this.rejectEntryWrite('sort-by-priority');
            return false;
        }
        const before = structuredClone(target.entries);
        // 在副本上算新顺序：写失败时面板保持原样，用户可以再点一次
        const after = structuredClone(target.entries);
        this.sortEntries(after);
        const outcome = await this.commitEntries(target, before, after, 'sort-by-priority');
        await this.reportWriteOutcome(outcome, { success: '已重新按上下文逻辑重排', none: '排序没有变化' });
        return outcome.status === 'ok' || outcome.status === 'none';
    },

    /**
     * 分组排序弹窗的保存：order 只在弹窗的私有副本里，确认时才从已确认基线算出一份新列表。
     * 不提前改共享列表——失败后共享状态没被污染，同一个弹窗再点一次会真的重新发请求。
     * token 是打开弹窗时取到的凭据，书被换掉就作废。
     */
    async saveEntryOrder(token, orders = null, groups = null) {
        if (useSessions) {
            const owned = token ? (EntryWrites.stillOwned(token) ? token : null) : EntryWrites.capture();
            if (!owned) {
                this.rejectEntryWrite('sort-modal-save');
                return { ok: false, status: 'rejected', changed: 0, changedUids: [], conflicts: [] };
            }
            const frozen = Array.isArray(groups) && groups.length ? groups : this.captureSortGroups(owned);
            const ticket = this.structureTicket('sort-modal-save', owned);
            const outcome = await this.runStructureOperation(ticket, (disk, t, session) => {
                const resolved = frozen.map(group => ({
                    ...group,
                    items: (group.items || []).map(member => ({
                        ...member,
                        evidence: this.resolveStructureEvidence(member.evidence, session),
                    })),
                }));
                const plan = planSortGroups(disk, resolved, orders);
                if (!plan.writes.size) {
                    return { conflicts: plan.conflicts, receipts: plan.receipts, nothingToWrite: true, disk, groups: plan.groups };
                }
                return {
                    data: applySessionWrites(disk, plan.writes, plan.keys),
                    pending: { kind: 'field-changes', expected: { changes: plan.changes } },
                    changedUids: [...plan.writes.keys()],
                    conflicts: plan.conflicts,
                    receipts: plan.receipts,
                    groups: plan.groups,
                };
            });
            if (outcome.status === 'failed' || outcome.status === 'rejected' || outcome.status === 'cancelled'
                || outcome.status === 'unconfirmed' || outcome.status === 'posted-unverified') {
                return {
                    ok: false, status: outcome.status === 'unconfirmed' || outcome.status === 'posted-unverified' ? 'failed' : outcome.status,
                    changed: 0, changedUids: [], conflicts: outcome.conflicts || [], book: owned.book,
                };
            }
            await this.reportWriteOutcome({ ...outcome, book: owned.book }, { success: '排序已保存', none: '排序没有变化' });
            return { ...outcome, ok: outcome.status === 'ok' || outcome.status === 'none' || outcome.status === 'partial', book: owned.book };
        }
        const target = this.verifiedEntryTarget('sort-modal-save', token);
        if (!target) {
            this.rejectEntryWrite('sort-modal-save');
            return false;
        }
        const before = structuredClone(target.entries);
        let changed = false;
        const after = before.map(entry => {
            const next = typeof orders?.get === 'function' ? orders.get(entry.uid) : orders?.[entry.uid];
            if (typeof next === 'number' && entry.order !== next) {
                changed = true;
                return { ...entry, order: next };
            }
            return entry;
        });
        if (!changed) return { ok: true, status: 'none', changed: 0, changedUids: [], conflicts: [], book: target.book };
        const outcome = await this.commitEntries(target, before, after, 'sort-modal-save');
        await this.reportWriteOutcome(outcome, { success: '排序已保存', none: '排序没有变化' });
        return outcome;
    },

    async batchSetExcludeRecursion(uids, value = true, token = null, targets = null) {
        if (useSessions) {
            const owned = token ? (EntryWrites.stillOwned(token) ? token : null) : EntryWrites.capture();
            if (!owned) {
                this.rejectEntryWrite('batch-exclude-recursion');
                throw new Error('这份列表已不是当前世界书的，未写入');
            }
            const frozen = Array.isArray(targets) && targets.length ? targets : this.captureStructureEvidence(uids, owned);
            const ticket = this.structureTicket('batch-exclude-recursion', owned);
            const outcome = await this.runStructureOperation(ticket, (disk, t, session) => {
                const items = [];
                for (const target of frozen) {
                    const evidence = this.resolveStructureEvidence(target, session);
                    if (!evidence) continue;
                    const entry = session?.viewEntry(evidence.uid)
                        || (owned.entries || []).find(item => Number(item?.uid) === Number(evidence.uid));
                    items.push({
                        uid: Number(evidence.uid),
                        evidence,
                        fields: { excludeRecursion: value },
                        origins: { excludeRecursion: entry ? entry.excludeRecursion : undefined },
                    });
                }
                const plan = planFieldChanges(disk, items);
                if (!plan.writes.size) {
                    return { conflicts: plan.conflicts, receipts: plan.receipts, nothingToWrite: true, disk };
                }
                return {
                    data: applySessionWrites(disk, plan.writes, plan.keys),
                    pending: { kind: 'field-changes', expected: { changes: plan.changes } },
                    changedUids: [...plan.writes.keys()],
                    conflicts: plan.conflicts,
                    receipts: plan.receipts,
                };
            });
            if (outcome.status === 'failed' || outcome.status === 'rejected' || outcome.status === 'cancelled'
                || outcome.status === 'unconfirmed' || outcome.status === 'posted-unverified') {
                if (outcome.status === 'rejected') throw new Error('这份列表已不是当前世界书的，未写入');
                return {
                    ok: false, status: outcome.status === 'unconfirmed' || outcome.status === 'posted-unverified' ? 'failed' : outcome.status,
                    changed: 0, changedUids: [], conflicts: outcome.conflicts || [], book: owned.book,
                };
            }
            await this.reportWriteOutcome({ ...outcome, book: owned.book }, { success: '已批量更新', none: '这些条目已经是目标状态' });
            UI.renderGlobalStats();
            uids.forEach(uid => UI.updateCardStatus(uid));
            return { ...outcome, ok: outcome.status === 'ok' || outcome.status === 'none' || outcome.status === 'partial', book: owned.book };
        }
        const target = this.verifiedEntryTarget('batch-exclude-recursion', token);
        if (!target) {
            this.rejectEntryWrite('batch-exclude-recursion');
            throw new Error('这份列表已不是当前世界书的，未写入');
        }
        const before = structuredClone(target.entries);
        let modified = false;
        // 同样在副本上改：失败时卡片不会先显示成「已启用」，重试也还能算出改动
        const after = before.map(entry => {
            if (uids.includes(entry.uid) && entry.excludeRecursion !== value) {
                modified = true;
                return { ...entry, excludeRecursion: value };
            }
            return entry;
        });
        if (!modified) return { ok: true, status: 'none', changed: 0, changedUids: [], conflicts: [], book: target.book };
        const outcome = await this.commitEntries(target, before, after, 'batch-exclude-recursion');
        await this.reportWriteOutcome(outcome, { success: '已批量更新', none: '这些条目已经是目标状态' });
        if (outcome.status === 'rejected') throw new Error('这份列表已不是当前世界书的，未写入');
        UI.renderGlobalStats();
        uids.forEach(uid => UI.updateCardStatus(uid));
        return outcome;
    },
    
    applyTheme(theme = resolveKelaodeTheme()) {
        applyKelaodeTheme(document.getElementById(CONFIG.id), theme);
        document.body.classList.toggle('kl-legacy-light', theme === 'light');
        document.body.classList.toggle('kl-legacy-dark', theme === 'dark');
        const icon = document.getElementById('btn-wb-menu-theme-toggle');
        icon?.classList.toggle('fa-sun', theme === 'light');
        icon?.classList.toggle('fa-moon', theme === 'dark');
    },

    switchTheme() {
        const theme = resolveKelaodeTheme() === 'light' ? 'dark' : 'light';
        localStorage.setItem(THEME_KEY, theme);
        this.applyTheme(theme);
    },

    async savePrimaryBinding(name, expectedAvatar) {
        try {
            await setCharBindings('primary', name, Boolean(name), expectedAvatar);
            toastr.success('主世界书绑定已确认');
        } catch (e) {
            toastr.error(e.message);
        } finally {
            await this.refreshAllContext();
            if (STATE.currentView === 'binding' && document.getElementById(CONFIG.id)) UI.renderBindingView();
        }
    },

    async saveBindings() {
        const view = document.getElementById('wb-view-binding');
        const charAddTags = view.querySelectorAll('.wb-ms-tag[data-bind-type="wb-bind-char-add"]');
        const charAdditional = Array.from(charAddTags).map(el => el.dataset.val);
        const globalTags = view.querySelectorAll('.wb-ms-tag[data-bind-type="wb-bind-global"]');
        const globalBooks = Array.from(globalTags).map(el => el.dataset.val);
        const chatBook = view.querySelector('#wb-bind-chat').value;

        try {
            // Get current global bindings to compute changes
            const currentGlobal = await API.getGlobalBindings();
            const toRemove = currentGlobal.filter(b => !globalBooks.includes(b));
            const toAdd = globalBooks.filter(b => !currentGlobal.includes(b));

            // Optimistically update local state and UI for immediate feedback
            STATE.bindings.char.additional = charAdditional;
            STATE.bindings.global = globalBooks;
            STATE.bindings.chat = chatBook || null;

            UI.renderBookSelector();
            UI.renderBindingView();

            // Build all async operations in parallel
            const promises = [];

            // Auxiliary binding (synchronous but triggers async save)
            const context = getContext();
            const charId = context.characterId;
            if (charId || charId === 0) {
                const charAvatar = context.characters[charId]?.avatar;
                const charFileName = getCharaFilename(null, { manualAvatarKey: charAvatar });
                charSetAuxWorlds(charFileName, charAdditional);
            }

            // Global bindings - execute in parallel
            toRemove.forEach(book => promises.push(setCharBindings('global', book, false)));
            toAdd.forEach(book => promises.push(setCharBindings('global', book, true)));

            // Chat binding
            promises.push(setCharBindings('chat', chatBook || '', !!chatBook));

            // Wait for all operations to settle
            await Promise.all(promises);
            requestRegexSync();

            // Do not force refresh here; rely on optimistic UI and eventual SETTINGS_UPDATED event
            toastr.success("绑定设置已保存");
        } catch (e) {
            toastr.error('保存失败: ' + e.message);
        }
    },

    /**
     * 同步计数，保留给外部调用。渲染路径已改用异步的 TokenStats：
     * OpenAI 兼容模式下这个调用会发同步 XHR，放在列表/页头里会卡主线程。
     */
    getTokenCount(text) {
        if (!text) return 0;
        try {
            return getContext().getTokenCount(text); 
        } catch (e) {
            return Math.ceil(text.length / 3);
        }
    },
    
    getExistingGroups() {
        const groups = new Set();
        Object.values(STATE.metadata).forEach(m => {
            if (m.group && m.group !== '未分组') groups.add(m.group);
        });
        return Array.from(groups).sort();
    },

    async reorderEntry(fromIndex, toIndex) {
        if (fromIndex === toIndex) return false;
        const target = this.verifiedEntryTarget('drag-reorder');
        if (!target) {
            this.rejectEntryWrite('drag-reorder');
            return false;
        }
        const entries = target.entries;
        if (fromIndex < 0 || fromIndex >= entries.length || toIndex < 0 || toIndex >= entries.length) return false;
        const before = structuredClone(entries);
        // 副本上换位：失败后列表还是磁盘那份顺序，重试同样的拖动仍然生效
        const after = structuredClone(entries);
        const [item] = after.splice(fromIndex, 1);
        after.splice(toIndex, 0, item);
        const outcome = await this.commitEntries(target, before, after, 'drag-reorder');
        if (outcome.status === 'partial' || outcome.status === 'conflict' || outcome.status === 'failed') {
            await this.reportWriteOutcome(outcome);
            return false;
        }
        if (outcome.status === 'ok' || outcome.status === 'none') await this.reloadCurrentBookQuietly(target.book);
        return true;
    },

    async updateMeta(bookName, updater) {
        if (!STATE.metadata[bookName]) { STATE.metadata[bookName] = { group: '', note: '' }; }
        updater(STATE.metadata[bookName]);
        await API.saveMetadata(STATE.metadata);
    },
    async setBookGroup(bookName, groupName) {
        await this.updateMeta(bookName, (meta) => { meta.group = groupName; });
        UI.renderManageView();
    },
    updateNote(bookName, note) { this.updateMeta(bookName, (meta) => { meta.note = note; }); },
    async togglePin(bookName) {
        await this.updateMeta(bookName, (meta) => { meta.pinned = !meta.pinned; });
        STATE.isManageDirty = true; // 强制完整重排以应用新的置顶顺序
        UI.renderManageView();
    },
    async addCustomTag(bookName, tagText) {
        await this.updateMeta(bookName, (meta) => {
            if (!meta.tags) meta.tags = [];
            if (meta.tags.length < 5 && !meta.tags.includes(tagText)) meta.tags.push(tagText);
        });
    },
    async removeCustomTag(bookName, index) {
        await this.updateMeta(bookName, (meta) => {
            if (meta.tags && meta.tags.length > index) meta.tags.splice(index, 1);
        });
    },

    /**
     * 书级删除屏障（管理页删除、编辑器删除、随角色删除共用）：
     * 预留只挡这一本的新写入 → 锁外等本书待写 → 锁内复核 → 删除 → 确认后才作废旧实例。
     * 明确失败解除预留并保稿；结果未知先只读核对，核对不了保留预留等下次核对。
     */
    /**
     * 书级操作锁内复查：同书有未确认的结构操作时先只读核对，已生效/明确未生效结清，证据不足拒绝。
     * 只在锁内调用；不释放预留（预留由各操作自己持有）。
     */
    async checkPendingStructureLocked(book) {
        const pending = unconfirmedStructure.get(book);
        if (!pending) return { ok: true };
        const check = await readBookFromDiskResult(book, { syncCache: false });
        if (check.status === 'ok') {
            const verdict = checkStructurePostcondition(pending.pending, check.data);
            if (verdict === 'applied' || verdict === 'not-applied') {
                settleUnconfirmedStructure(book);
                return { ok: true, verdict, data: check.data };
            }
            return { ok: false, stage: 'unconfirmed' };
        }
        if (check.status === 'missing') {
            settleUnconfirmedStructure(book);
            return { ok: true, verdict: 'missing' };
        }
        return { ok: false, stage: 'unconfirmed' };
    },

    async deleteBookWithBarrier(book, { guard = null } = {}) {
        if (!book) return { ok: false, stage: 'input', error: '没有指定世界书' };
        // 上次删除结果未知：先只读核对，不重放删除。已生效结清一次，明确未生效允许重新发起。
        if (pendingDeletes.has(book)) {
            const check = await readBookFromDiskResult(book, { syncCache: false });
            if (check.status === 'missing') {
                pendingDeletes.delete(book);
                this.markBookDeleted(book);
                EntryWrites.releaseBook(book);
                return { ok: true, confirmedMissing: true };
            }
            if (check.status !== 'ok') {
                toastr.warning('上一次删除结果仍未确认，请刷新核对后再试');
                return { ok: false, stage: 'unknown' };
            }
            // 权威读确认书还在：上次删除未生效，清除待核对，允许重新发起
            pendingDeletes.delete(book);
            EntryWrites.releaseBook(book);
        }
        if (EntryWrites.isReserved(book)) {
            toastr.warning('这本书正在删除或等待核对，请稍后再试');
            return { ok: false, stage: 'reserved' };
        }
        EntryWrites.reserveBook(book);
        try {
            // 确认时的目标版本：等待期间外部改动需重新确认（自己的待写字段不算外部改动）
            const beforeRead = await readBookFromDiskResult(book, { syncCache: false });
            if (beforeRead.status === 'error') {
                EntryWrites.releaseBook(book);
                toastr.error('无法确认世界书状态，删除已取消');
                return { ok: false, stage: 'read', error: beforeRead.error };
            }
            if (beforeRead.status === 'missing') {
                this.markBookDeleted(book);
                return { ok: true, confirmedMissing: true };
            }
            // 基线读失败时不能拿「没有基线」当「没有变化」：只有读到 ok 才继续。
            // 两种引擎都必须先冻结确认时的版本，旧路径也不能跳过最终复核。
            const confirmBaseline = beforeRead.data;
            const ownChanges = this.collectOwnPendingChanges(book);
            // 锁外：只等这本书自己的待写
            try {
                if (useSessions) await this.flushBookSession(book, { waitForInflight: true });
                else await this.flushPendingSave({ waitForInflight: true });
            } catch {
                EntryWrites.releaseBook(book);
                toastr.error('条目尚未保存，删除已取消');
                return { ok: false, stage: 'flush' };
            }
            if (useSessions) {
                const session = this.sessionFor(book);
                if (session.state === 'unverified') {
                    EntryWrites.releaseBook(book);
                    toastr.warning('上一笔保存结果未确认，请刷新核对后再删除');
                    return { ok: false, stage: 'unverified' };
                }
                if (session.intentCount() > 0 || session.state === 'failed' || session.state === 'orphan' || session.batch) {
                    EntryWrites.releaseBook(book);
                    toastr.error('条目尚未保存，删除已取消');
                    return { ok: false, stage: 'dirty' };
                }
            }
            const result = await withWorldbookWriteLock(async () => {
                if (!EntryWrites.isReserved(book)) return { ok: false, stage: 'reserved' };
                if (deletedBooks.has(book)) return { ok: false, stage: 'deleted' };
                if (useSessions) {
                    const session = sessions.get(book);
                    if (session && (session.state === 'unverified' || session.state === 'orphan'
                        || session.intentCount() > 0 || session.batch)) {
                        return { ok: false, stage: 'dirty' };
                    }
                }
                // 同书未确认的结构操作：锁内只读核对，证据不足不删书
                const pendingCheck = await this.checkPendingStructureLocked(book);
                if (!pendingCheck.ok) return { ok: false, stage: 'unconfirmed' };
                const nowRead = await readBookFromDiskResult(book, { syncCache: false });
                if (nowRead.status === 'error') return { ok: false, stage: 'read', error: nowRead.error };
                if (nowRead.status === 'missing') return { ok: true, confirmedMissing: true };
                if (externalChangeBetween(confirmBaseline, nowRead.data, ownChanges)) {
                    return { ok: false, stage: 'changed' };
                }
                // 最后一个 await 之后、真正发送删除之前重新核对发起页与写权；过期零写。
                if (guard && !guard()) return { ok: false, stage: 'changed' };
                let removed;
                try {
                    removed = await API.deleteWorldbook(book);
                } catch (error) {
                    const message = String(error?.message || error);
                    // 明确 HTTP 失败：书还在，解除预留，可以重试
                    if (/HTTP\s+\d{3}/.test(message)) return { ok: false, stage: 'delete', error: message };
                    // 断线/超时：只读核对
                    const check = await readBookFromDiskResult(book, { syncCache: false });
                    if (check.status === 'missing') return { ok: true, confirmedMissing: true };
                    if (check.status === 'ok') return { ok: false, stage: 'delete', error: message };
                    pendingDeletes.set(book, { at: Date.now(), error: message });
                    return { ok: false, stage: 'unknown', error: message };
                }
                if (removed === false) return { ok: false, stage: 'delete', error: '世界书不存在' };
                return { ok: true };
            });
            if (result.ok) {
                this.markBookDeleted(book);
                EntryWrites.releaseBook(book);
                pendingDeletes.delete(book);
                if (STATE.currentBookName === book && STATE.debouncer) {
                    clearTimeout(STATE.debouncer);
                    STATE.debouncer = null;
                }
                return result;
            }
            if (result.stage !== 'unknown') {
                EntryWrites.releaseBook(book);
                if (result.stage === 'changed') toastr.warning('世界书在等待期间被改动，删除取消，请重新确认');
                else if (result.stage === 'unconfirmed') toastr.warning('上一次操作结果仍未确认，请刷新核对后再试');
                else if (result.stage === 'read') toastr.error('无法确认世界书状态，删除已取消' + (result.error ? '：' + result.error : ''));
                else if (result.stage === 'delete' && result.error) toastr.error('删除失败: ' + result.error);
            } else {
                // 结果未知：保留预留（挡这本书的新写入与旧凭据），直到权威读核对
                EntryWrites.reserveBook(book);
                toastr.warning('删除结果未确认，已保留核对信息；请刷新核对后再试');
            }
            return result;
        } catch (error) {
            EntryWrites.releaseBook(book);
            return { ok: false, stage: 'delete', error: String(error?.message || error) };
        }
    },

    async deleteBookDirectly(bookName) {
        if (!confirm(`确定要永久删除世界书 "${bookName}" 吗？`)) return;
        if (bookOperation) return toastr.warning('上一个世界书操作还没完成');
        bookOperation = 'delete';
        try {
            const result = await this.deleteBookWithBarrier(bookName);
            if (!result.ok) {
                if (result.stage !== 'unknown') toastr.error('删除失败: ' + (result.error || '世界书不存在'));
                return;
            }
            // 删除对应的元数据条目
            if (STATE.metadata[bookName]) {
                delete STATE.metadata[bookName];
                await API.saveMetadata(STATE.metadata);
            }
            await this.refreshAllContext();
            STATE.isManageDirty = true;
            UI.renderManageView();
        } finally {
            bookOperation = null;
        }
    },

    async jumpToEditor(bookName) {
        await this.loadBook(bookName);
        this.switchView('editor');
    },

    async toggleBindState(bookName, targetCharName, isUnbind) {
        const context = getContext();
        const currentChar = context.characters[context.characterId]?.name;

        if (isUnbind) {
            if (!confirm(`确定要解除世界书 "${bookName}" 与角色 "${targetCharName}" 的绑定吗？`)) return;
            try {
                if (currentChar === targetCharName) await setCharBindings('primary', bookName, false);
                await this.refreshAllContext();
                STATE.isManageDirty = true;
                UI.renderManageView();
            } catch (e) { toastr.error("解绑失败: " + e.message); }
        } else {
            if (!currentChar) return toastr.warning("当前没有加载任何角色，无法绑定。");
            if (!confirm(`确定要将世界书 "${bookName}" 绑定为当前角色 "${currentChar}" 的主要世界书吗？`)) return;
            try {
                await setCharBindings('primary', bookName, true);
                await this.refreshAllContext();
                STATE.isManageDirty = true;
                if (bookName) await this.loadBook(bookName);
                UI.renderManageView();
            } catch (e) { toastr.error("绑定失败: " + e.message); }
        }
    },

    actionImport(target) {
        const input = document.getElementById('wb-import-file');
        if (target) input.dataset.updateBook = target;
        else delete input.dataset.updateBook;
        input.click();
    },

    async actionUpdate() {
        try {
            const names = await API.getAllBookNames();
            pickUpdateBook(names, API.getMetadata() || {}, name => this.actionImport(name));
        } catch (error) { toastr.error('无法选择世界书: ' + error.message); }
    },

    async actionHandleImport(file, target) {
        if (!file) return;
        // 上下文与最初的导入意图在任何 await（读文件、确认弹窗、等待写入）之前冻结
        const contextTicket = capturePageTicket();
        const contextCurrent = () => pageTicketCurrent(contextTicket);
        try {
            // 先校验文件和 UID
            const content = importWorldbook(JSON.parse(await file.text()));
            if (!contextCurrent()) {
                toastr.warning('上下文已切换，导入取消');
                return;
            }
            const name = target ?? prompt('请输入导入后的世界书名称:', file.name.replace(/\.(json|wb)$/i, ''));
            if (!name) return;
            if (!contextCurrent()) {
                toastr.warning('上下文已切换，导入取消');
                return;
            }
            // 确认前先做一次权威读取：新建/覆盖意图和覆盖基线都在这里冻结，不看可能过期的书名缓存。
            // 读取失败既不是「存在」也不是「不存在」，不能据此猜一个分支继续。
            const preflight = await readBookFromDiskResult(name, { syncCache: false });
            if (!contextCurrent()) {
                toastr.warning('上下文已切换，导入取消');
                return;
            }
            if (preflight.status === 'error') {
                toastr.error('无法确认世界书是否存在，导入已取消：' + (preflight.error || '读取失败'));
                return;
            }
            const existsInitially = preflight.status === 'ok';
            if (target && !existsInitially) {
                toastr.warning('要更新的世界书已不存在，导入取消；请重新选择');
                return;
            }
            const mode = existsInitially ? 'overwrite' : 'new';
            const confirmBaseline = existsInitially ? preflight.data : null;
            let ownChanges = null;
            let updateRegex = false;
            if (mode === 'overwrite') {
                // 覆盖确认前冻结目标版本与本页自己的待写值：等待期间自己的落盘不算外部改动
                ownChanges = this.collectOwnPendingChanges(name);
                const confirmFn = this.confirmBookUpdate ?? confirmBookUpdate;
                const answer = await confirmFn(name, file.name, Object.hasOwn(content.extensions || {}, BUNDLE_KEY));
                if (!answer?.confirmed) return;
                updateRegex = !!answer.updateRegex;
                if (!contextCurrent()) {
                    toastr.warning('上下文已切换，导入取消');
                    return;
                }
            }
            // 进入的条目逐一换全新唯一标记，不信导入旧标；旧顶层表只透传
            const entries = rekeyEntries(content.entries);
            // 同书上一次操作结果未知：先只读核对，绝不重放。已生效结清一次，明确未生效允许重新发起。
            if (unconfirmedStructure.has(name)) {
                const check = await readBookFromDiskResult(name, { syncCache: false });
                if (check.status === 'ok') {
                    const verdict = checkStructurePostcondition(unconfirmedStructure.get(name).pending, check.data);
                    if (verdict === 'applied' || verdict === 'not-applied') {
                        settleUnconfirmedStructure(name);
                    } else {
                        toastr.warning('上一次操作结果仍未确认，请刷新核对后再继续');
                        return;
                    }
                } else if (check.status === 'error') {
                    toastr.warning('上一次操作结果仍未确认，请刷新核对后再继续');
                    return;
                } else {
                    settleUnconfirmedStructure(name);
                }
            }
            if (!contextCurrent()) {
                toastr.warning('上下文已切换，导入取消');
                return;
            }
            // 预留这本书：等待与导入期间挡住这本书的新写入与旧凭据，别的书不受影响
            if (EntryWrites.isReserved(name)) {
                toastr.warning('这本书正在删除或等待核对，请稍后再试');
                return;
            }
            EntryWrites.reserveBook(name);
            const ticket = {
                opId: ++structureOpSeq,
                kind: mode === 'overwrite' ? 'import-overwrite' : 'import-new',
                book: name,
                epoch: contextTicket.epoch,
                intentId: contextTicket.loadIntentId,
                charId: contextTicket.charId,
                groupId: contextTicket.groupId,
                chatId: contextTicket.chatId,
            };
            let result = { ok: false, stage: 'aborted' };
            try {
                // 锁外：只等这本书自己已经在途的写入结束。未发出的旧草稿不 flush——
                // 覆盖导入是同一名字的新实例，旧草稿要原样进冲突箱（orphan），不能写进新书。
                try {
                    if (useSessions) {
                        const session = sessions.get(name);
                        const flight = session ? flightFor(session) : null;
                        if (flight) await flight.promise;
                    } else {
                        await this.flushPendingSave({ waitForInflight: true });
                    }
                } catch {
                    // 在途那笔已按原书结算；结果未知留给旧会话的核对，不挡新实例
                }
                result = await withWorldbookWriteLock(async () => {
                    if (!EntryWrites.isReserved(name)) return { ok: false, stage: 'aborted' };
                    if (!contextCurrent()) return { ok: false, stage: 'context-changed' };
                    if (useSessions) {
                        const current = sessions.get(name);
                        if (current && (current.state === 'unverified' || current.state === 'orphan')) {
                            return { ok: false, stage: 'dirty' };
                        }
                    }
                    // 锁内复查：同书有未确认的结构操作且证据不足/仍有待处理 → 取消，不覆盖
                    const pendingLocked = await this.checkPendingStructureLocked(name);
                    if (!pendingLocked.ok) return { ok: false, stage: 'unconfirmed' };
                    const read = await readBookFromDiskResult(name, { syncCache: false });
                    // 权威读的最后一个 await 返回后、任何 POST 之前重新核对页面/上下文与预留。
                    if (!contextCurrent()) return { ok: false, stage: 'context-changed' };
                    if (!EntryWrites.isReserved(name)) return { ok: false, stage: 'aborted' };
                    if (read.status === 'error') return { ok: false, stage: 'read', error: read.error };
                    if (mode === 'new') {
                        // 最初按新建执行：等待期间同名书出现就取消，让用户重新发起并明确确认覆盖
                        if (read.status === 'ok') {
                            return { ok: false, stage: 'appeared', error: '同名世界书已出现，请重新发起导入并确认是否覆盖' };
                        }
                    } else {
                        // 最初按覆盖执行：目标消失或不再是确认时那一份，都不能沿用旧确认，也不降级为新建
                        if (read.status === 'missing') {
                            return { ok: false, stage: 'missing', error: '要覆盖的世界书已不存在，请重新选择' };
                        }
                        if (externalChangeBetween(confirmBaseline, read.data, ownChanges)) {
                            return { ok: false, stage: 'changed', error: '世界书在确认期间被修改或替换，请重新确认' };
                        }
                    }
                    if (mode === 'overwrite') {
                        const existing = read.data;
                        const updated = { ...existing, entries };
                        const next = updateRegex ? writeBundle(updated, readBundle(content)) : updated;
                        const pending = {
                            kind: 'import-overwrite',
                            expected: {
                                entriesStable: stableStringify(next.entries),
                                extensionsStable: stableStringify(next.extensions || {}),
                            },
                            baselineStable: stableStringify(existing),
                        };
                        const posted = await postBook(name, next);
                        if (posted.status === 'sent') {
                            const back = await readBookFromDiskResult(name, { syncCache: false });
                            if (back.status === 'ok' && stableStringify(back.data) === stableStringify(next)) {
                                return { ok: true, data: back.data };
                            }
                            importReservations.add(name);
                            unconfirmedStructure.set(name, { opId: ticket.opId, kind: 'import-overwrite', pending });
                            return { ok: false, stage: 'unconfirmed' };
                        }
                        if (posted.status === 'failed') return { ok: false, stage: 'post', error: `HTTP ${posted.httpStatus}` };
                        if (posted.status === 'not-sent') return { ok: false, stage: 'post', error: posted.error };
                        const back = await readBookFromDiskResult(name, { syncCache: false });
                        if (back.status === 'ok' && stableStringify(back.data) === stableStringify(next)) {
                            return { ok: true, data: back.data };
                        }
                        if (back.status === 'ok' && checkStructurePostcondition(pending, back.data) === 'not-applied') {
                            return { ok: false, stage: 'post', error: '写入未生效' };
                        }
                        importReservations.add(name);
                        unconfirmedStructure.set(name, { opId: ticket.opId, kind: 'import-overwrite', pending });
                        return { ok: false, stage: 'unconfirmed' };
                    }
                    // 新书导入：写前不存在，按新建处理
                    const pending = { kind: 'import-new', expected: { entriesStable: stableStringify(entries) } };
                    const data = { ...content, entries };
                    const posted = await postBook(name, data);
                    if (posted.status === 'sent') {
                        const back = await readBookFromDiskResult(name, { syncCache: false });
                        if (back.status === 'ok' && stableStringify(back.data) === stableStringify(data)) {
                            return { ok: true, data: back.data, isNew: true };
                        }
                        importReservations.add(name);
                        unconfirmedStructure.set(name, { opId: ticket.opId, kind: 'import-new', pending });
                        return { ok: false, stage: 'unconfirmed' };
                    }
                    if (posted.status === 'failed') return { ok: false, stage: 'post', error: `HTTP ${posted.httpStatus}` };
                    if (posted.status === 'not-sent') return { ok: false, stage: 'post', error: posted.error };
                    const back = await readBookFromDiskResult(name, { syncCache: false });
                    if (back.status === 'ok' && stableStringify(back.data) === stableStringify(data)) {
                        return { ok: true, data: back.data, isNew: true };
                    }
                    importReservations.add(name);
                    unconfirmedStructure.set(name, { opId: ticket.opId, kind: 'import-new', pending });
                    return { ok: false, stage: 'unconfirmed' };
                });
                if (!result.ok) {
                    if (result.stage === 'unconfirmed') toastr.warning('导入结果未确认，已保留核对信息；请刷新核对后再继续');
                    else if (result.stage === 'context-changed') toastr.warning('上下文已切换，导入取消');
                    else if (result.stage === 'appeared') toastr.warning(result.error || '同名世界书已出现，请重新确认');
                    else if (result.stage === 'missing') toastr.warning(result.error || '目标世界书已不存在，导入取消');
                    else if (result.stage === 'changed') toastr.warning(result.error || '目标世界书已变化，导入取消，请重新确认');
                    else if (result.stage !== 'aborted') toastr.error(`${target ? '更新' : '导入'}失败: ${result.error || '写入未确认'}`);
                    return;
                }
                // 确认成功后才换代：一次 revive，旧会话进冲突箱，新实例从 1 开始
                const followPage = contextCurrent();
                this.reviveBook(name);
                acceptBookSnapshot(name, result.data);
                notifyBookUpdated(name, result.data, {
                    incarnation: incarnationOf(name),
                    instanceId: sessions.get(name)?.instanceId ?? 0,
                    batchId: 'import-' + ticket.opId,
                }).catch(() => {});
                if (result.isNew) {
                    try { await getContext().updateWorldInfoList(); } catch {}
                    requestRegexSync();
                }
                toastr.success(`${target ? '更新' : '导入'}成功: ${name}`);
                STATE.isManageDirty = true;
                await this.refreshAllContext();
                // POST 已发后按原实例结算，不重放；只有发起页面仍有效才载入，刷新期间切页也不抢回。
                if (followPage && contextCurrent()) await this.loadBook(name);
            } finally {
                if (result.stage !== 'unconfirmed') EntryWrites.releaseBook(name);
                else importReservations.add(name);
            }
        } catch (error) { toastr.error(`${target ? '更新' : '导入'}失败: ${error.message}`); }
    },

    async actionExport(includeRegex = false) {
        if (!STATE.currentBookName) return toastr.warning("请先选择一本世界书");
        try {
            await this.flushPendingSave({ waitForInflight: true });
            // 导出用权威读取：刚确认完落盘，要导出的就是磁盘上的那一份
            const exportData = structuredClone(await readBookFromDisk(STATE.currentBookName));
            if (!exportData) throw new Error('世界书不存在');
            if (!includeRegex && exportData.extensions) delete exportData.extensions[BUNDLE_KEY];
            const blob = new Blob([JSON.stringify(exportData, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `${STATE.currentBookName}${includeRegex ? '-含正则' : ''}.json`;
            a.click();
            URL.revokeObjectURL(url);
        } catch (e) { toastr.error("导出失败: " + e.message); }
    },

    async actionExportTxt() {
        if (!STATE.currentBookName) return toastr.warning("请先选择一本世界书");

        const overlay = document.createElement('div');
        overlay.className = 'wb-sort-modal-overlay';
        overlay.style.zIndex = '25000';
        overlay.innerHTML = `
            <div class="wb-export-card">
                <div class="wb-export-header"><div class="wb-export-title">导出世界书为 TXT</div><div class="wb-export-close">×</div></div>
                <div class="wb-export-section"><div class="wb-export-label">导出所有条目</div><div class="wb-export-grid"><button class="wb-export-btn" data-type="all-title">含标题</button><button class="wb-export-btn" data-type="all-no-title">不含标题</button></div></div>
                <div class="wb-export-section"><div class="wb-export-label">仅导出已启用条目</div><div class="wb-export-grid"><button class="wb-export-btn" data-type="enabled-title">含标题</button><button class="wb-export-btn" data-type="enabled-no-title">不含标题</button></div></div>
            </div>`;
        document.body.appendChild(overlay);

        const processExport = (type) => {
            try {
                let targetEntries = [...STATE.entries];
                if (type.startsWith('enabled')) targetEntries = targetEntries.filter(e => !e.disable);
                targetEntries.sort((a, b) => {
                    const scoreA = this.getEntrySortScore(a);
                    const scoreB = this.getEntrySortScore(b);
                    if (scoreA !== scoreB) return scoreB - scoreA;
                    return (a.order ?? 0) - (b.order ?? 0) || a.uid - b.uid;
                });

                if (targetEntries.length === 0) return toastr.warning("没有符合条件的条目可导出");
                const includeTitle = !type.includes('no-title');
                let txtContent = "";
                targetEntries.forEach(entry => {
                    const title = entry.comment || '无标题条目';
                    const content = entry.content || '';
                    if (includeTitle) txtContent += `#### ${title}\n${content}\n\n`;
                    else txtContent += `${content}\n\n`;
                });

                const scopeName = type.startsWith('enabled') ? '仅启用' : '所有';
                const formatName = includeTitle ? '含标题' : '无标题';
                const fileName = `${STATE.currentBookName}_${scopeName}_${formatName}.txt`;
                const blob = new Blob([txtContent], { type: 'text/plain' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = fileName;
                a.click();
                URL.revokeObjectURL(url);
                toastr.success(`导出成功: ${fileName}`);
                overlay.remove();
            } catch (e) { toastr.error("导出失败: " + e.message); }
        };

        overlay.querySelector('.wb-export-close').onclick = () => overlay.remove();
        overlay.querySelectorAll('.wb-export-btn').forEach(btn => { btn.onclick = () => processExport(btn.dataset.type); });
        overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
    },

    async actionCreateNew() {
        const name = prompt("请输入新世界书名称:");
        if (!name) return;
        if (bookOperation) return toastr.warning('上一个世界书操作还没完成');
        // 页面与上下文在恢复 await 之前冻结；恢复期间切到别的书后，旧请求不得继续写或导航。
        const contextTicket = capturePageTicket();
        const contextCurrent = () => pageTicketCurrent(contextTicket);
        if (pendingCreates.has(name)) {
            const settled = await this.reconcilePendingCreate(name);
            if (!contextCurrent()) {
                toastr.warning('页面已切换，新建取消');
                return;
            }
            if (pendingCreates.has(name)) {
                toastr.warning('该名称的新建结果仍未确认，请刷新核对后再试');
                return;
            }
            if (settled?.created) {
                toastr.warning('该名称已存在');
                await this.refreshAllContext();
                return;
            }
        }
        if (!contextCurrent()) {
            toastr.warning('页面已切换，新建取消');
            return;
        }
        if (STATE.allBookNames.includes(name)) return toastr.warning("该名称已存在");
        const batchId = 'create-' + (++structureOpSeq);
        bookOperation = 'create';
        try {
            // 锁内只做查重、发送与只读核对；缓存与通知在锁外按已核对结果发布。
            const result = await withWorldbookWriteLock(async () => {
                if (!contextCurrent()) return { ok: false, stage: 'context-changed' };
                const read = await readBookFromDiskResult(name, { syncCache: false });
                if (read.status === 'ok') throw new Error('该名称已存在');
                if (read.status === 'error') throw new Error('无法确认名称是否可用：' + read.error);
                // 权威读返回后、创建请求发送前复核原页面；过期零写。
                if (!contextCurrent()) return { ok: false, stage: 'context-changed' };
                if (EntryWrites.isReserved(name)) return { ok: false, stage: 'reserved' };
                return API.createWorldbook(name);
            });
            if (result?.stage === 'context-changed') {
                toastr.warning('上下文已切换，新建取消');
                return;
            }
            if (result?.stage === 'reserved') {
                toastr.warning('这本书正在删除或等待核对，请稍后再试');
                return;
            }
            const legacySuccess = result === true;
            if (!legacySuccess && result?.ok !== true) {
                if (result?.pending || result?.created === null) {
                    pendingCreates.set(name, { at: Date.now(), batchId });
                    EntryWrites.reserveBook(name);
                    toastr.warning('新建结果未确认，已保留核对信息；请刷新核对后再试');
                    return;
                }
                throw new Error(result?.error || '新建未确认');
            }
            const followPage = contextCurrent();
            const data = legacySuccess ? null : (result?.data || null);
            this.reviveBook(name);
            if (data) {
                acceptBookSnapshot(name, data);
                await notifyBookUpdated(name, data, {
                    incarnation: incarnationOf(name),
                    instanceId: sessions.get(name)?.instanceId ?? 0,
                    batchId,
                }).catch(() => {});
            }
            if (result?.listRefreshError) {
                toastr.warning(`世界书 "${name}" 已创建，但刷新世界书列表待处理：${result.listRefreshError}`);
            }
            await this.refreshAllContext();
            if (followPage && contextCurrent()) await this.loadBook(name);
        } catch (e) { toastr.error("创建失败: " + e.message); }
        finally { bookOperation = null; }
    },

    async actionDelete() {
        if (!STATE.currentBookName) return;
        // 确认前就锁定目标：确认框和挂起的 flush 期间书可能已经被换掉
        const target = this.verifiedEntryTarget('delete-book');
        if (!target) {
            toastr.warning('世界书正在加载，完成后才能删除');
            return;
        }
        if (bookOperation) return toastr.warning('上一个世界书操作还没完成');
        const book = target.book;
        if (!confirm(`确定要永久删除世界书 "${book}" 吗？`)) return;
        const contextTicket = capturePageTicket();
        const contextCurrent = () => pageTicketCurrent(contextTicket)
            && STATE.currentBookName === book
            && EntryWrites.stillOwned(target, { ignoreReservation: true });
        bookOperation = 'delete';
        try {
            const result = await this.deleteBookWithBarrier(book, { guard: contextCurrent });
            if (!result.ok) {
                if (result.stage === 'flush' || result.stage === 'dirty') toastr.error('条目尚未保存，删除已取消');
                else if (result.stage === 'unverified') toastr.warning('上一笔保存结果未确认，请刷新核对后再删除');
                else if (result.stage === 'delete' && result.error) toastr.error('删除失败: ' + result.error);
                return;
            }
            await this.refreshAllContext();
        } finally {
            bookOperation = null;
        }
    },

    async actionRename() {
        const pageAtStart = capturePageTicket();
        const startingBook = STATE.currentBookName;
        if (startingBook && pendingRenames.has(startingBook)) {
            await this.reconcilePendingRename(startingBook);
            if (STATE.currentBookName !== startingBook) {
                if (STATE.currentBookName) toastr.warning('页面已切换，重命名取消');
                return;
            }
            if (!pageTicketCurrent(pageAtStart)) {
                toastr.warning('页面已切换，重命名取消');
                return;
            }
            if (pendingRenames.has(startingBook)) {
                toastr.warning('上一次重命名结果仍未确认，请刷新核对后再试');
                return;
            }
        }
        if (!STATE.currentBookName) return;
        // 目标在确认前就锁死：之后即便切了书，也只改这一本
        const target = this.verifiedEntryTarget('rename-book');
        if (!target) {
            toastr.warning('世界书正在加载，完成后才能重命名');
            return;
        }
        if (bookOperation) return toastr.warning('上一个世界书操作还没完成');
        const book = target.book;
        const newName = prompt("重命名世界书为:", book);
        if (!newName || newName === book) return;
        if (STATE.allBookNames.includes(newName)) return toastr.warning("目标名称已存在");
        const contextTicket = capturePageTicket();
        const contextCurrent = () => pageTicketCurrent(contextTicket)
            && EntryWrites.stillOwned(target, { ignoreReservation: true });
        const renameBatchId = 'rename-' + (++structureOpSeq);

        bookOperation = 'rename';
        let reserved = false;
        try {
            // 预留这本书：等待与改名期间挡住这本书的新写入与旧凭据
            if (EntryWrites.isReserved(book)) {
                toastr.warning('这本书正在删除或等待核对，请稍后再试');
                return;
            }
            EntryWrites.reserveBook(book);
            reserved = true;
            // 确认时的目标版本：等待期间外部改动需重新确认。两种引擎都要先拿到可靠基线。
            const beforeRead = await readBookFromDiskResult(book, { syncCache: false });
            if (beforeRead.status === 'error') {
                toastr.error('无法确认世界书状态，重命名已取消');
                return;
            }
            if (beforeRead.status === 'missing') {
                this.markBookDeleted(book);
                reserved = false;
                toastr.warning('世界书已不存在，重命名取消');
                return;
            }
            const confirmBaseline = beforeRead.data;
            const ownChanges = this.collectOwnPendingChanges(book);
            // 锁外：只等这本书自己的待写
            try {
                if (useSessions) await this.flushBookSession(book, { waitForInflight: true });
                else await this.flushPendingSave({ waitForInflight: true });
            } catch {
                toastr.error('条目尚未保存，重命名已取消');
                return;
            }
            // 预留期间 stillOwned 会把预留算作不可用，这里只核凭据本身没被换掉
            if (!contextCurrent()) {
                toastr.warning('世界书已切换，重命名取消');
                return;
            }
            // 锁内：目标名权威查重 → 确认时的旧书版本对照 → 改名的读写删一体结果
            const result = await withWorldbookWriteLock(async () => {
                if (!EntryWrites.isReserved(book)) return { ok: false, stage: 'reserved' };
                const check = await readBookFromDiskResult(newName, { syncCache: false });
                if (check.status === 'ok') return { ok: false, stage: 'target-exists' };
                if (check.status === 'error') return { ok: false, stage: 'target-check', error: check.error };
                // 同书未确认的结构操作：锁内只读核对，证据不足不改名
                const pendingCheck = await this.checkPendingStructureLocked(book);
                if (!pendingCheck.ok) return { ok: false, stage: 'unconfirmed' };
                const nowRead = await readBookFromDiskResult(book, { syncCache: false });
                if (nowRead.status === 'missing') return { ok: false, stage: 'missing', error: '世界书已不存在' };
                if (nowRead.status === 'error') return { ok: false, stage: 'read', error: nowRead.error };
                if (externalChangeBetween(confirmBaseline, nowRead.data, ownChanges)) {
                    return { ok: false, stage: 'changed' };
                }
                // 最后一个 await 返回后、改名请求发送前，复核原页面与写权；过期零写。
                if (!contextCurrent()) return { ok: false, stage: 'changed' };
                try {
                    const renamed = await API.renameWorldbook(book, newName, {
                        baseline: nowRead.data,
                        valid: contextCurrent,
                    });
                    if (renamed === true) return { ok: true };
                    if (renamed === false) return { ok: false, stage: 'read-old', error: '世界书不存在' };
                    return renamed;
                } catch (error) {
                    return { ok: false, stage: 'rename', error: String(error?.message || error) };
                }
            });
            if (result?.stage === 'missing') {
                this.markBookDeleted(book);
                reserved = false;
                toastr.warning('世界书已不存在，重命名取消');
                return;
            }
            const writePending = result?.newExists === null
                && result?.stages?.writeNew === 'unknown'
                && (result?.stage === 'verify-new' || result?.stage === 'write-new')
                && !!result?.expectedData;
            if (writePending) {
                // 尚未发删旧：独立保存新副本待核对状态，旧书不预留、不迁移绑定。
                pendingNewCopies.set(newName, {
                    oldName: book,
                    newName,
                    data: result.expectedData,
                    batchId: renameBatchId,
                    at: Date.now(),
                });
                toastr.warning(`新书 "${newName}" 的写入结果待核对（旧名 "${book}" 仍保留）；不会删除旧书，请刷新核对后再确认`);
                return;
            }
            const unknown = result?.unknown === true || result?.stage === 'delete-old-unknown';
            if (unknown) {
                // 旧名删除结果读不清：保留预留与待核对信息，旧页写权继续被封住，禁止自动重放。
                pendingRenames.set(book, {
                    newName,
                    data: result?.data ?? null,
                    at: Date.now(),
                    batchId: renameBatchId,
                    complete: typeof result?.complete === 'function' ? result.complete : null,
                });
                toastr.warning('重命名结果未确认，已保留核对信息；旧书暂不可写，请刷新核对后再试');
                return;
            }
            const okResult = result === true || result?.ok === true;
            const legacySuccess = okResult && result?.oldDeleted === undefined && result?.newOwned === undefined;
            const newOwned = legacySuccess || result?.newOwned === true;
            const oldDeleted = legacySuccess || result?.oldDeleted === true;
            const publishData = newOwned && result?.data ? result.data : null;
            const settledToNew = newOwned && oldDeleted;
            const followPage = contextCurrent();
            if (newOwned) this.reviveBook(newName);
            if (result?.oldReplaced === true) {
                // 旧名还在，但内容已不是本操作前的原书：作废旧实例与旧凭据，保留重建出的新书。
                this.reviveBook(book);
                EntryWrites.releaseBook(book);
                importReservations.delete(book);
                reserved = false;
            }
            if (oldDeleted) {
                this.markBookDeleted(book);
                EntryWrites.releaseBook(book);
                importReservations.delete(book);
                reserved = false;
            }
            // 旧名已删时当前书可能已被清空；先冻结结算后的页面票据，再发布通知，监听器切页也不能被抢回。
            const afterSettleTicket = capturePageTicket();
            if (publishData) {
                acceptBookSnapshot(newName, publishData);
                await notifyBookUpdated(newName, publishData, {
                    incarnation: incarnationOf(newName),
                    instanceId: sessions.get(newName)?.instanceId ?? 0,
                    batchId: renameBatchId,
                }).catch(() => {});
            }
            if (settledToNew) {
                await this.refreshAllContext();
                if (followPage && pageTicketCurrent(afterSettleTicket)) await this.loadBook(newName);
            }
            if (!okResult) {
                if (result?.stage === 'target-exists') toastr.warning('目标名称已存在');
                else if (result?.stage === 'changed' || result?.stage === 'old-changed') toastr.warning('世界书或页面已变化，重命名取消，请重新确认');
                else if (result?.stage === 'target-check') toastr.error('无法确认目标名称是否可用，重命名取消');
                else if (result?.stage === 'reserved') toastr.warning('这本书正在删除或等待核对，请稍后再试');
                else if (result?.stage === 'unconfirmed') toastr.warning('上一次操作结果仍未确认，请刷新核对后再试');
                else if (result?.stage === 'read') toastr.error('无法确认世界书状态，重命名已取消' + (result.error ? '：' + result.error : ''));
                else if (result?.oldReplaced === true) toastr.warning('旧名已被删除并由其他内容重建，旧实例已作废；新副本保留');
                else if (result?.stage === 'binding' || result?.stage === 'list-refresh') {
                    const what = result.stage === 'binding' ? '绑定或关联迁移' : '刷新世界书列表';
                    toastr.error(`世界书文件已重命名为 "${newName}"，但${what}待处理（旧名 "${book}"、新名 "${newName}"）：${result.error || '未知错误'}`);
                }
                else if (result?.newExists === null || result?.oldExists === null || result?.unknown === true) {
                    toastr.warning('重命名结果待核对，请稍后刷新确认（未生成/不存在状态未知）'
                        + (result?.error ? '：' + result.error : ''));
                }
                else toastr.error('重命名失败: ' + (result?.error || '未知错误')
                    + (typeof result?.oldExists === 'boolean' || typeof result?.newExists === 'boolean'
                        ? `（旧名${result.oldExists ? '仍在' : '已不存在'}，新名${result.newExists ? '已生成' : '未生成'}）` : ''));
            } else if ((result?.pending || []).includes('layout') || result?.stages?.layout === 'uncertain') {
                toastr.warning(`世界书已重命名为 "${newName}"，但布局关联待处理（旧名 "${book}"、新名 "${newName}"）`);
            }
        } catch (e) { toastr.error("重命名失败: " + e.message); }
        finally {
            if (reserved && !pendingRenames.has(book)) EntryWrites.releaseBook(book);
            bookOperation = null;
        }
    },

    getGlobalConfig() {
        const allMeta = API.getMetadata() || {};
        const config = allMeta['__GLOBAL_CONFIG__'] || {};
        if (config.deleteWbWithChar === undefined) config.deleteWbWithChar = true;
        if (config.showLogButton === undefined) config.showLogButton = false;
        return config;
    },
    
    async saveGlobalConfig(newConfig) {
        const allMeta = API.getMetadata() || {};
        allMeta['__GLOBAL_CONFIG__'] = { ...allMeta['__GLOBAL_CONFIG__'], ...newConfig };
        await API.saveMetadata(allMeta);
    },
    
    registerCharDeleteListener() {
        const es = eventSource;
        const et = event_types;
        if (!es) return;

        es.on(et.CHARACTER_DELETED, async (data) => {
             const config = this.getGlobalConfig();
             if (!config.deleteWbWithChar) return;

             const charName = data.character?.name || data.name;
             if (!charName) return;

             let bookName = data.character?.data?.extensions?.world || data.character?.data?.character_book?.name || null;
             const map = bookName ? {} : (STATE.boundBooksCache?.data || {});
             // 适配新版 getAllBoundBookNames 返回结构：{ wbName: { primary: [], aux: [], global: false, chat: [] } }
             for (const [wb, bindInfo] of Object.entries(map)) {
                 // 只检查 primary 绑定：角色作为该世界书的主要绑定者
                 if (bindInfo.primary && bindInfo.primary.includes(charName)) {
                     bookName = wb;
                     break;
                 }
             }

             if (bookName) {
                 UI.showDeleteWbConfirmModal(bookName, async () => {
                     const result = await this.deleteBookWithBarrier(bookName);
                     if (result?.ok) {
                         await this.refreshAllContext();
                     } else if (result?.stage === 'delete' && result.error) {
                         toastr.error('删除失败: ' + result.error);
                     }
                     return result?.ok === true;
                 }, async () => {
                     await this.saveGlobalConfig({ deleteWbWithChar: false });
                     if (STATE.currentView === 'manage') UI.renderManageView();
                 });
             }
        });
    },

    async removeTagFromWorldbook(bookName, tagToRemove) {
        const meta = STATE.metadata[bookName] || {};
        const tags = meta.tags || [];
        const newTags = tags.filter(tag => tag !== tagToRemove);
        await this.updateMeta(bookName, (meta) => { meta.tags = newTags; });
        STATE.isManageDirty = true;
        const searchInput = document.getElementById('wb-manage-search');
        if (searchInput) {
            UI.renderManageView(searchInput.value);
        } else {
            UI.renderManageView();
        }
    }
};

// 扩展模块只通过 worldbook-shared-write.js 调回这一套实现，不持有第二把锁。
installSharedWriteHooks({
    captureBookDialog: (kind, name, options) => Actions.captureBookDialog(kind, name, options),
    prepareBookForEdit: ticket => Actions.prepareBookForEdit(ticket),
    bookTicketCurrent: ticket => Actions.bookTicketCurrent(ticket),
    updateExtensionBook: (name, update, options) => Actions.updateExtensionBook(name, update, options),
});
