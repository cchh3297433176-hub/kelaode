// worldbook-session.js
// R9 阶段 A 的状态机：按书的会话、字段级编辑意图、逐字段确认、回执四态、冲突草稿与回收。
//
// 分层的目的是把「用户改了什么」和「磁盘是什么」彻底分开：
//   observed  最近一次权威读到的内容（只用于展示与"是否已一致"判断）
//   origin    编辑起点：本轮编辑开始时用户实际看到的最新已接受值
//   intents   字段级意图，每条带单调递增的 seq
//   confirmed 已确认写入但磁盘读取可能还滞后的字段值（视图派生的第二层）
//   conflicts 冲突草稿，独立于会话与卡片（全库唯一 ID，不随书本回收消失）
//
// 不变量：
//   1. origin 只由用户动作建立；外部刷新不写它；
//   2. 一轮编辑结清之后，下一轮编辑必须从用户此刻看到的最新已接受值重新建立起点，
//      不沿用已经结清的历史起点（否则会把外部已完成的修改当成第三值，或静默覆盖它）；
//   3. intents 只增不改，只在「回执 seq 匹配」或「用户显式丢弃」时删除；
//   4. observed 只由带令牌的权威读替换，过期令牌一律丢弃；
//   5. confirmed 是唯一能推进 origin 的依据。

import {
    ENTRY_TAG,
    RESERVED_FIELDS,
    captureEntry,
    captureTarget,
    cloneValue,
    indexBook,
    normField,
    parseUid,
    uidOf as identityUidOf,
} from './worldbook-identity.js';

export { normField } from './worldbook-identity.js';

// 面板行内控件能展示、也因此需要同步的字段。观测遍历用它判断「这一条有没有变」，
// 只有真的变过的那几条才需要更新界面，避免每次保存再整表扫一遍。
export const PANEL_FIELDS = ['comment', 'order', 'depth', 'disable', 'constant', 'selective', 'position'];

// 这些拒绝说明目标身份已经不可确定：本批之后的新输入也不能继续自动重试。
const IDENTITY_REJECTIONS = new Set([
    'stale-target', 'ambiguous', 'needs-relocate', 'missing-target', 'missing-origin',
    'tag-missing', 'missing-after-write', 'missing-expectation',
]);

function cloneEntry(entry) {
    if (!entry) return null;
    const next = { ...entry };
    // 数组按值复制：起点是「用户当时看到的那份」，不能跟着面板数组一起被改
    if (Array.isArray(next.key)) next.key = next.key.map(item => cloneValue(item));
    return next;
}

function sameValue(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * 把整本书的原始数据（entries 表 + 书级标记）摊成条目列表。
 * 观测、只读展示、比较起点共用同一套口径，避免同一份数据在不同路径上被解释成不同条目。
 */
export function entriesFromBookData(data) {
    const out = [];
    for (const [key, raw] of Object.entries(data?.entries || {})) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
        const row = parseUid(raw, key);
        if (row.invalidUid || row.keyMismatch) continue;
        const entry = { ...raw, uid: row.uid };
        // 只认条目自身标记。顶层 kelaodeEntryIds 只做诊断，读入不回填、不新建、不更新。
        out.push(entry);
    }
    return out;
}

/**
 * 冲突草稿箱：不挂在会话或卡片上，条目被删、书被换、会话被回收也还能取出来。
 * 标识是全库单调递增的，所以「按 ID 取草稿」不会取到别的书那一份。
 * 超过软上限时不丢弃任何已有草稿，只标记一次溢出，由上层提示导出。
 */
export class ConflictStore {
    constructor({ max = 200 } = {}) {
        this.items = [];
        this.seq = 0;
        this.max = max;
        this.overflowed = false;
        this.announced = false;
    }

    add(item) {
        const record = { id: ++this.seq, at: Date.now(), ...item };
        this.items.push(record);
        if (this.items.length > this.max) this.overflowed = true;
        return record;
    }

    /** 溢出的提示只给一次；草稿本身一条都不丢。 */
    takeOverflowNotice() {
        if (!this.overflowed || this.announced) return 0;
        this.announced = true;
        return this.items.length;
    }

    list(book = null) {
        const source = book ? this.items.filter(item => item.book === book) : this.items;
        // 非破坏性可序列化副本：导出两次不删草稿，JSON 往返也不会丢字段。
        return structuredClone(source);
    }

    countFor(book = null) {
        if (!book) return this.items.length;
        return this.items.reduce((total, item) => total + (item.book === book ? 1 : 0), 0);
    }

    take(id) {
        const index = this.items.findIndex(item => item.id === id);
        if (index < 0) return null;
        return this.items.splice(index, 1)[0];
    }

    clear(book = null) {
        if (!book) { this.items.length = 0; return; }
        this.items = this.items.filter(item => item.book !== book);
    }

    size() {
        return this.items.length;
    }
}

/**
 * 一本书的会话。生命周期从第一次加载开始，到被回收（干净且过期）或标 orphan 为止。
 */
// 会话实例号：会话被回收后同名重建是另一个实例，批次号也会从头数，
// 通知去重不能只看书的实例代号和批次号。
let sessionInstanceSeq = 0;

export class BookSession {
    constructor(book, { incarnation = 0, conflicts = null } = {}) {
        this.book = book;
        this.incarnation = incarnation;
        this.instanceId = ++sessionInstanceSeq;
        this.epoch = 1;

        this.observed = new Map();      // uid -> 条目（最近一次权威读）
        this.origin = new Map();        // uid -> 条目（本轮编辑起点）
        this.originIdentity = new Map();// uid -> 起点身份证据（captureTarget/captureEntry）
        this.identityIndex = null;      // 最近一次权威快照的索引
        this.displayedEvidence = new Map(); // uid -> 真正安装到面板那一行时的不可变身份证据
        this.intents = new Map();       // uid -> Map<field, {seq, uid, field, value, originValue}>
        this.confirmed = new Map();     // uid -> Map<field, {value, seq}>

        this.state = 'clean';           // clean | dirty | inflight | failed | unverified | orphan
        this.lastError = null;
        this.unverifiedReason = null;
        this.unverifiedBatch = null;    // 结果未知时冻结的原发送批次（不可变）
        this.panelSync = new Set();     // 观测/确认变化后还需要同步到面板的那几条 uid
        this.orphanReason = null;

        this.seq = 0;                   // 意图序号，单调递增
        this.rowVersion = 0;            // 面板行身份证据的本地版本，安装与确认补标时推进
        this.readSeq = 0;               // 读序号
        this.writeGen = 0;              // 确认写入代次
        this.accepted = null;           // {data, readSeq}：最近一次真正被接纳的权威快照
        this.batch = null;
        this.batchSeq = 0;
        this.failures = 0;              // 连续失败次数（退避用）
        this.retryAt = 0;               // 自动补写的最早时刻
        this.lastTouchedAt = Date.now();
        // 冲突草稿默认挂在会话上（独立模块测试），会话仓库会注入全库共享的那个
        this.conflicts = conflicts || new ConflictStore();
    }

    // ---------- 观测 ----------

    beginRead() {
        this.readSeq += 1;
        return { readSeq: this.readSeq, epoch: this.epoch, writeGen: this.writeGen };
    }

    /**
     * 一份读算不算数。strict=true 用于「更新观测」：任何更新的读都会让它作废；
     * strict=false 用于「核对刚写进去的东西」：只要求书实例与写入代次没变——
     * 那份读是写之后发起的，比任何更早的读都新，不该被别处的读序号挡掉。
     */
    acceptRead(token, { strict = true } = {}) {
        if (!token) return false;
        if (token.epoch !== this.epoch) return false;
        if (token.writeGen !== this.writeGen) return false;
        if (strict && token.readSeq !== this.readSeq) return false;
        return true;
    }

    /**
     * 接受一份权威读。返回是否真的采用（令牌过期/落后就丢弃，不碰面板也不碰宿主缓存）。
     * 观测值可以变，编辑起点与草稿不因为刷新而改变。
     */
    observe(data, token) {
        if (!this.acceptRead(token)) return false;
        const index = indexBook(data);
        const next = new Map();
        for (const target of index.entries.values()) {
            const entry = { ...target.raw, uid: target.uid };
            next.set(target.uid, entry);
            const previous = this.observed.get(target.uid);
            if (!previous || this.panelEntryDiffers(previous, entry)) this.panelSync.add(target.uid);
        }
        this.observed = next;
        this.identityIndex = index;
        // 只留引用：调用方每次读都会拿到新的克隆，这里不复制整本，避免千条级会话按书存两份
        this.accepted = { data, readSeq: token.readSeq };
        this.reconcileConfirmed();
        this.lastTouchedAt = Date.now();
        this.refreshState();
        return true;
    }

    /** 最近一次被接纳的权威快照（写后核对、兼容通知都以它为准）。 */
    lastAcceptedData() {
        return this.accepted ? this.accepted.data : null;
    }

    /** 这一次观测里，面板上可能和已接受值不一致的条目。同步完就清掉。 */
    pendingPanelSync() {
        return [...this.panelSync];
    }

    keepPanelSync(uid) {
        this.panelSync.add(Number(uid));
    }

    clearPanelSync(uid) {
        this.panelSync.delete(Number(uid));
    }

    /** 整表重绘之后，面板本来就等于派生视图，不需要再逐条同步。 */
    clearAllPanelSync() {
        this.panelSync.clear();
    }

    /**
     * 列表真正安装到面板时，为每一行绑定不可变身份证据：uid、实际键、当时自有标记及唯一性、
     * 无标原始快照。observe 只更新观测索引，绝不把最新 tag 灌回旧行；只有本批已核实的补标
     * 可以沿同一行推进（confirmDisplayedTag）。会话被回收后用面板列表 seed 时没有这份证据，
     * 起点退回单条本地证据，保持 A 的展示起点语义。
     */
    installPanelRows(entries, index = this.identityIndex) {
        if (!Array.isArray(entries)) return;
        const next = new Map();
        for (const entry of entries) {
            if (!entry || !Number.isFinite(Number(entry.uid))) continue;
            const uid = Number(entry.uid);
            const local = captureEntry(entry);
            if (!local.present) continue;
            const current = index ? captureTarget(index, uid) : null;
            const tag = local.tag;
            const tagCount = tag ? (current && current.tag === tag ? current.tagCount : 1) : 0;
            const ambiguous = !!(local.ambiguous || (current && current.ambiguous) || tagCount > 1);
            const identity = {
                ...(current && current.present ? current : {}),
                uid,
                present: true,
                key: current?.key ?? local.key,
                tag,
                tagCount,
                ambiguous,
                snapshot: local.snapshot,
            };
            next.set(uid, {
                uid,
                key: identity.key,
                tag,
                tagCount,
                ambiguous,
                snapshot: local.snapshot,
                identity,
                version: ++this.rowVersion,
                tagProof: null,
            });
        }
        this.displayedEvidence = next;
    }

    /**
     * 差量同步真的把新值写进了这一行的控件：这一行现在展示的内容就是新快照。
     * 只更新展示内容，不把 observed 的标记灌进行身份；标记仍只由安装或本批确认推进。
     */
    noteDisplayedEntry(uid, entry) {
        const key = Number(uid);
        const row = this.displayedEvidence.get(key);
        if (!row || !entry) return;
        const local = captureEntry(entry);
        if (!local.present) return;
        row.snapshot = local.snapshot;
        if (row.identity) row.identity.snapshot = local.snapshot;
    }

    // 只比对会影响行内控件的字段；标量走 === 快路径，数组/对象才退到序列化比较
    panelEntryDiffers(previous, next) {
        for (const field of PANEL_FIELDS) {
            const before = previous[field];
            const after = next[field];
            if (before === after) continue;
            if (sameValue(normField(field, before), normField(field, after))) continue;
            return true;
        }
        return false;
    }

    /**
     * 有没有比 token 更晚被接纳的权威快照。写后核对的旧回包不能发布，
     * 但可以用这份更新的快照来结算本批字段。
     */
    acceptedSince(token) {
        if (!this.accepted || !this.accepted.data || !token) return null;
        return this.accepted.readSeq >= token.readSeq ? this.accepted.data : null;
    }

    /**
     * 会话被回收后用面板里实际显示的那份列表重建观测。
     * 这样「同一本书闲置到 TTL 之后第一次编辑」仍有正确起点，不会拿空观测去比磁盘。
     */
    seedObserved(entries) {
        if (!Array.isArray(entries) || !entries.length) return false;
        const next = new Map(this.observed);
        for (const entry of entries) {
            if (!entry || entry.uid === undefined || entry.uid === null) continue;
            const uid = identityUidOf(entry);
            if (uid === null) continue;
            next.set(uid, { ...entry, uid });
        }
        if (!next.size) return false;
        this.observed = next;
        this.lastTouchedAt = Date.now();
        return true;
    }

    // observed 已经追上已确认值之后，就不再需要 confirmed 这一层
    reconcileConfirmed() {
        for (const [uid, fields] of [...this.confirmed]) {
            const entry = this.observed.get(uid);
            if (!entry) { this.confirmed.delete(uid); continue; }
            for (const [field, record] of [...fields]) {
                if (sameValue(normField(field, entry[field]), normField(field, record.value))) {
                    fields.delete(field);
                }
            }
            if (!fields.size) this.confirmed.delete(uid);
        }
    }

    observedOf(uid) {
        return this.observed.get(Number(uid)) || null;
    }

    /** 面板上这一条现在显示的样子：观测叠加已确认写入（磁盘读可能还滞后）。 */
    viewEntry(uid) {
        const key = Number(uid);
        const entry = this.observed.get(key);
        if (!entry) return null;
        const next = { ...entry };
        const confirmedFields = this.confirmed.get(key);
        if (confirmedFields) {
            for (const [field, record] of confirmedFields) next[field] = cloneValue(record.value);
        }
        return next;
    }

    viewValue(uid, field) {
        const entry = this.viewEntry(uid);
        if (entry && Object.hasOwn(entry, field)) return cloneValue(entry[field]);
        return cloneValue(normField(field, undefined));
    }

    // ---------- 编辑意图 ----------

    /**
     * 新一轮编辑的起点：只有这个 uid 没有未结意图时才重建，取用户此刻看到的
     * 最新已接受值。同一轮里在途续写不重算，B 在途时输入的 C 仍以本轮起点比较。
     */
    prepareOrigin(uid, originEntry = null, targetEvidence = null) {
        const key = Number(uid);
        const pending = this.intents.get(key);
        if (pending && pending.size) return this.origin.get(key) || null;
        let entry = null;
        if (originEntry && typeof originEntry === 'object') {
            entry = cloneEntry(originEntry);
            this.origin.set(key, entry);
        } else {
            const view = this.viewEntry(key);
            if (!view) return this.origin.get(key) || null;
            entry = view;
            this.origin.set(key, view);
        }
        // 身份证据在用户动手这一刻冻结：标记与当时唯一性取「面板真正安装这一行时」的证据，
        // 不从最新 observed 借标；字段起点仍取用户实际看到的这一行。
        this.originIdentity.set(key, targetEvidence
            ? {
                ...targetEvidence,
                uid: key,
                present: true,
                ambiguous: !!targetEvidence.ambiguous,
                snapshot: targetEvidence.snapshot ?? captureEntry(entry).snapshot,
            }
            : this.identityForOrigin(key, entry));
        return entry;
    }

    identityForOrigin(uid, entry) {
        const local = captureEntry(entry);
        const row = this.displayedEvidence.get(Number(uid));
        if (!row) return local;
        return {
            ...(row.identity || {}),
            uid: Number(uid),
            present: true,
            tag: row.tag,
            tagCount: row.tagCount,
            ambiguous: !!(row.ambiguous || local.ambiguous),
            snapshot: row.snapshot,
            key: row.key,
        };
    }

    originOf(uid) {
        return this.origin.get(Number(uid)) || null;
    }

    originValueFor(uid, field) {
        const base = this.origin.get(Number(uid));
        if (base) return Object.hasOwn(base, field) ? cloneValue(base[field]) : undefined;
        return this.viewValue(uid, field);
    }

    setOriginField(uid, field, value) {
        const key = Number(uid);
        let base = this.origin.get(key);
        if (!base) {
            base = this.viewEntry(key);
            if (!base) return;
            this.origin.set(key, base);
        }
        base[field] = cloneValue(value);
    }

    /**
     * 记录一次字段编辑。同一 (uid, field) 只有一条意图：更新值与序号。
     * 起点只在「这次是这个字段的第一笔」时确定：同一字段续写沿用本轮起点。
     */
    setIntent(uid, field, value, { originValue = undefined, originPresent = false, originEntry = null, targetEvidence = null } = {}) {
        uid = Number(uid);
        // uid 与身份标记是凭据，不是用户字段：混在普通 patch 里也一律不接。
        if (RESERVED_FIELDS.has(field)) return 0;
        const fields = this.intents.get(uid) || new Map();
        const existing = fields.get(field);
        if (!existing) {
            this.prepareOrigin(uid, originEntry, targetEvidence);
            // 起点取「这个字段第一次编辑时控件实际展示的值」：面板可能还没来得及把
            // 外部已落盘的 X 显示出来，那时 observed 已经是 X，但用户看到的是 A。
            // 缺失字段保持缺失，不把默认值实体化进 origin；起点存在性由字段是否在 origin 上体现。
            if (originPresent) this.setOriginField(uid, field, originValue);
        }
        this.seq += 1;
        fields.set(field, {
            seq: this.seq,
            uid,
            field,
            value: cloneValue(value),
            originValue: existing ? existing.originValue : this.originValueFor(uid, field),
        });
        this.intents.set(uid, fields);
        // 用户又输入了：失败退避与「结果未知」的冻结不再挡这一轮
        this.failures = 0;
        this.retryAt = 0;
        this.lastTouchedAt = Date.now();
        this.refreshState();
        return this.seq;
    }

    getIntent(uid, field) {
        const fields = this.intents.get(Number(uid));
        return fields ? (fields.get(field) || null) : null;
    }

    hasIntent(uid, field) {
        const fields = this.intents.get(Number(uid));
        return !!fields && fields.has(field);
    }

    deleteIntent(uid, field) {
        const key = Number(uid);
        const fields = this.intents.get(key);
        if (!fields) return;
        fields.delete(field);
        if (!fields.size) this.intents.delete(key);
    }

    intentCount() {
        let total = 0;
        for (const fields of this.intents.values()) total += fields.size;
        return total;
    }

    touchedUids() {
        return [...this.intents.keys()];
    }

    lastSeq() {
        return this.seq;
    }

    // ---------- 批次与回执 ----------

    /**
     * 冻结一次写入：书实例、条目起点、字段原值与发送值、本批最大序号。
     * 期间用户可以继续输入，那些意图的 seq 会大于 toSeq。
     */
    beginBatch() {
        const origin = new Map();
        const originIdentity = new Map();
        const intents = [];
        let maxSeq = 0;
        for (const [uid, fields] of this.intents) {
            const base = cloneEntry(this.origin.get(uid) || this.viewEntry(uid));
            if (base) {
                origin.set(uid, base);
                originIdentity.set(uid, this.originIdentity.get(uid)
                    || this.identityForOrigin(uid, base));
            }
            for (const intent of fields.values()) {
                intents.push({
                    ...intent,
                    value: cloneValue(intent.value),
                    originValue: cloneValue(intent.originValue),
                });
                maxSeq = Math.max(maxSeq, intent.seq);
            }
        }
        const batch = {
            id: ++this.batchSeq,
            epoch: this.epoch,
            incarnation: this.incarnation,
            toSeq: maxSeq,
            origin,
            originIdentity,
            intents,
            expectedByUid: null,
        };
        this.batch = batch;
        if (intents.length && this.state !== 'unverified') this.state = 'inflight';
        this.lastTouchedAt = Date.now();
        return batch;
    }

    /**
     * 冻结本批计划里的身份预期（写入层分配的新标记）。核对与未确认恢复共用它，
     * 不从最新 observed、面板或表倒推。
     */
    noteBatchPlan(batch, expectedByUid) {
        if (!batch) return;
        batch.expectedByUid = expectedByUid instanceof Map
            ? new Map(expectedByUid)
            : new Map(Object.entries(expectedByUid || {}));
    }

    endBatch(batch) {
        if (this.batch === batch) this.batch = null;
    }

    setConfirmed(uid, field, value, seq) {
        const key = Number(uid);
        const fields = this.confirmed.get(key) || new Map();
        fields.set(field, { value: cloneValue(value), seq });
        this.confirmed.set(key, fields);
    }

    /**
     * 应用一批回执。confirmed/already 只清「序号不大于本批」的意图；
     * 更新的输入保留，并把它的比较起点推进到本次确认值。
     * 冲突/拒绝也只结算本批的意图：发送之后又改的那一笔留到下一轮按新磁盘值判断。
     */
    applyReceipts(batch, receipts, { data = null } = {}) {
        if (this.state === 'orphan') return { pending: 0 };
        this.writeGen += 1;
        if (this.batch === batch) this.batch = null;
        this.failures = 0;
        this.retryAt = 0;
        const diskIndex = data ? indexBook(data) : null;
        // 身份拒绝先按 UID 汇总：同一 UID 的所有旧目标意图（包括发送之后才输入的更高 seq）
        // 一次隔离进草稿，避免「旧字段已被较新输入替换」时漏掉隔离、下一轮又自动重发。
        this.isolateIdentityRejections(batch, receipts || [], diskIndex);
        for (const receipt of receipts || []) {
            const uid = Number(receipt.uid);
            const current = this.getIntent(uid, receipt.field);
            if (!receipt.field) continue;
            if (receipt.kind === 'confirmed') {
                this.setOriginField(uid, receipt.field, receipt.value);
                // 本批验证通过的补标只推进到同一行，不冒充用户意图或 UI 字段。
                // 即使发送之后又输入了更新的 C，这一行的身份标记也已经确认，必须一起前进。
                const expectation = batch.expectedByUid?.get(uid);
                if (expectation?.tagged && expectation.tag) this.confirmDisplayedTag(uid, expectation.tag);
                if (current && current.seq > batch.toSeq) {
                    // 发送之后又改过：保留更新的草稿，只把起点推进到已确认值
                    current.originValue = cloneValue(receipt.value);
                    continue;
                }
                this.setConfirmed(uid, receipt.field, receipt.value, batch.toSeq);
                if (current) this.deleteIntent(uid, receipt.field);
                // 视图可能变了（意图撤掉、观测更新）：交给面板同步按需比对，没有变化就自动清掉
                this.panelSync.add(uid);
            } else if (receipt.kind === 'already') {
                // already 只说明「写之前盘上恰好相等」，这一笔从来没写出去。
                // 结清本批意图就够了，不能把这份旧值发布成 confirmed 去盖住之后更晚的观测；
                // 发送之后又改过的输入保持它自己的真实起点，下一轮按最新盘值重新判定。
                if (current && current.seq <= batch.toSeq) this.deleteIntent(uid, receipt.field);
                this.panelSync.add(uid);
            } else if (receipt.kind === 'conflict') {
                if (current && current.seq > batch.toSeq) {
                    // 更新的输入还没发出去：下一轮按磁盘新值重新判定，旧发送值不记草稿
                    continue;
                }
                this.conflicts.add({
                    book: this.book,
                    incarnation: this.incarnation,
                    uid,
                    field: receipt.field,
                    seq: current?.seq ?? null,
                    local: current ? cloneValue(current.value) : cloneValue(receipt.value),
                    ...this.draftEvidence(batch, diskIndex, uid, receipt.field, receipt),
                    reason: 'conflict',
                });
                if (current) this.deleteIntent(uid, receipt.field);
            } else if (receipt.kind === 'not-written') {
                // 核对确认磁盘还是原值：这一笔没落盘，意图留着，下一轮照原起点重写
                continue;
            } else if (receipt.kind === 'reject') {
                const fields = this.intents.get(uid);
                if (!fields) continue;
                const intent = fields.get(receipt.field);
                if (!intent || intent.seq > batch.toSeq) continue;   // 更新的输入不受这批拒绝影响
                this.conflicts.add({
                    book: this.book,
                    incarnation: this.incarnation,
                    uid,
                    field: receipt.field,
                    seq: intent.seq,
                    local: cloneValue(intent.value),
                    ...this.draftEvidence(batch, diskIndex, uid, receipt.field, receipt),
                    reason: receipt.reason || 'rejected',
                });
                fields.delete(receipt.field);
                if (!fields.size) this.intents.delete(uid);
            }
        }
        if (this.state === 'failed') {
            this.state = 'dirty';
            this.lastError = null;
        }
        // 观测已经追平确认值的字段不再需要第二层，避免下一轮把它当成第三个值
        this.reconcileConfirmed();
        this.lastTouchedAt = Date.now();
        this.refreshState();
        return { pending: this.intentCount() };
    }

    /** 草稿的最小取证：原值存在性、磁盘存在性、原身份标记，缺失与 null 分开记录。 */
    draftEvidence(batch, diskIndex, uid, field, receipt = null) {
        const originEntry = batch.origin?.get(Number(uid)) || null;
        const originPresent = !!(originEntry && Object.hasOwn(originEntry, field));
        const expectedTag = batch.originIdentity?.get(Number(uid))?.tag || '';
        const target = diskIndex?.entries?.get(Number(uid)) || null;
        const raw = target?.raw || null;
        let diskPresent = false;
        let diskValue = null;
        const useReceiptEvidence = !!(receipt
            && (receipt.kind === 'conflict' || receipt.verified === true)
            && Object.hasOwn(receipt, 'diskPresent'));
        if (useReceiptEvidence) {
            // 已核对的回执与 A3 冻结 conflict 自带当时证据，不能被恢复时读到的新盘面盖掉。
            // 计划期 reject 没有 verified 标记：恢复时以最新盘面为准（可能已经不是那条）。
            diskPresent = !!receipt.diskPresent;
            diskValue = diskPresent ? (receipt.diskValue ?? null) : null;
        } else if (raw) {
            diskPresent = Object.hasOwn(raw, field);
            diskValue = diskPresent ? raw[field] : null;
        } else if (receipt && Object.hasOwn(receipt, 'diskValue')) {
            // 手工构造的旧回执只有 diskValue：按存在处理，缺失与 null 无法再区分。
            diskPresent = true;
            diskValue = receipt.diskValue ?? null;
        }
        return {
            disk: cloneValue(diskValue),
            diskPresent,
            origin: originPresent ? cloneValue(originEntry[field]) : null,
            originPresent,
            expectedTag,
        };
    }

    /**
     * 本批验证通过的补标：只允许沿着同一 uid 的已验证行推进。
     * 起点证据、索引与面板行标记同步前进，下一笔仍认这个新标，不会误判 stale。
     */
    confirmDisplayedTag(uid, tag) {
        if (!tag) return;
        const key = Number(uid);
        const row = this.displayedEvidence.get(key) || {
            uid: key,
            key: String(key),
            tag: '',
            tagCount: 0,
            ambiguous: false,
            snapshot: null,
        };
        const target = this.identityIndex?.entries?.get(key);
        // 只沿同一行推进：已有别的标记说明这一行已经被换过，不覆盖它。
        if (row.tag && row.tag !== tag) return;
        if (target && target.tag && target.tag !== tag) return;
        if (row.tag === tag) return;
        const fromVersion = row.version || 0;
        const fromTag = row.tag || '';
        row.tag = tag;
        row.tagCount = 1;
        row.ambiguous = false;
        // 本行版本推进，并记下「这一行从无标到 T」的已验证关系：
        // 弹窗打开时冻结的旧证据只有能对上这条关系，才允许沿用本页补的标记。
        row.version = ++this.rowVersion;
        row.tagProof = {
            uid: key,
            key: row.key,
            fromVersion,
            fromTag,
            toVersion: row.version,
            toTag: tag,
        };
        if (row.identity) {
            row.identity.tag = tag;
            row.identity.tagCount = 1;
            row.identity.ambiguous = false;
        }
        this.displayedEvidence.set(key, row);
        if (target) {
            target.tag = tag;
            target.badTag = false;
            this.identityIndex.byTag.set(tag, new Set([key]));
        }
        const evidence = this.originIdentity.get(key);
        if (evidence) {
            evidence.tag = tag;
            evidence.tagCount = 1;
            evidence.badTag = false;
        }
    }

    /**
     * 弹窗提交时核对打开时冻结的行证据。
     * 仍持同一行版本 → 原样使用；本页首次补标已核实且能证明同一行同一起点 → 只把身份标记推进到 T。
     * 列表重绘、行被换掉或证据对不上 → null，调用方保稿拒写。
     */
    resolveEntryEvidence(uid, evidence) {
        if (!evidence || typeof evidence !== 'object') return null;
        const key = Number(uid);
        const row = this.displayedEvidence.get(key);
        if (!row) return null;
        if (Number(evidence.uid) !== key) return null;
        if (evidence.book != null && evidence.book !== this.book) return null;
        if (evidence.instanceId != null && evidence.instanceId !== this.instanceId) return null;
        if (evidence.key != null && String(evidence.key) !== String(row.key)) return null;
        if (evidence.version === row.version && (evidence.tag || '') === (row.tag || '')
            && !!evidence.ambiguous === !!row.ambiguous) {
            return { ...evidence };
        }
        const proof = row.tagProof;
        if (!proof || !row.tag) return null;
        if (evidence.version !== proof.fromVersion) return null;
        if ((evidence.tag || '') !== (proof.fromTag || '')) return null;
        if (proof.uid !== key || String(proof.key) !== String(row.key)) return null;
        if (proof.toVersion !== row.version || proof.toTag !== row.tag) return null;
        const identity = evidence.identity && typeof evidence.identity === 'object'
            ? { ...evidence.identity, tag: row.tag, tagCount: 1, ambiguous: false }
            : evidence.identity;
        return {
            ...evidence,
            tag: row.tag,
            tagCount: 1,
            ambiguous: false,
            ...(identity ? { identity } : {}),
        };
    }

    /**
     * 身份拒绝后按 UID 一次隔离：旧目标已不可信，本批字段与发送之后才输入的更高 seq
     * 都进草稿，停止自动重试。逐字段取证一次，避免同一字段重复入箱。
     */
    isolateIdentityRejections(batch, receipts, diskIndex) {
        const byUid = new Map();
        for (const receipt of receipts) {
            if (receipt.kind !== 'reject' || !IDENTITY_REJECTIONS.has(receipt.reason)) continue;
            const uid = Number(receipt.uid);
            let info = byUid.get(uid);
            if (!info) { info = { reason: receipt.reason, fields: new Map() }; byUid.set(uid, info); }
            if (!info.fields.has(receipt.field)) {
                info.fields.set(receipt.field, receipt);
            }
        }
        for (const [uid, info] of byUid) {
            const fields = this.intents.get(uid);
            if (!fields) continue;
            for (const [field, intent] of [...fields]) {
                // 冻结回执只对它当时包含的意图（seq <= toSeq）有效；发送之后才输入的续写
                // 没有当时的证据，恢复时必须按最新盘面取证，不能把旧值写成它的磁盘值。
                const frozen = intent.seq <= batch.toSeq ? (info.fields.get(field) || null) : null;
                const evidenceReceipt = frozen ? { ...frozen, verified: true } : null;
                this.conflicts.add({
                    book: this.book,
                    incarnation: this.incarnation,
                    uid,
                    field,
                    seq: intent.seq,
                    local: cloneValue(intent.value),
                    ...this.draftEvidence(batch, diskIndex, uid, field, evidenceReceipt),
                    reason: frozen?.reason || info.reason,
                });
                fields.delete(field);
            }
            if (!fields.size) this.intents.delete(uid);
        }
    }

    /**
     * 冻结结果未知的那一笔：意图不动、起点不动，并把原发送批次留成不可变证据，
     * 供后续「核对」按发送值/原值/第三方值分别结算。
     */
    markUnverified(batch, reason, { receipts = [], sent = null, posted = true } = {}) {
        if (this.batch === batch) this.batch = null;
        this.unverifiedBatch = {
            batch,
            toSeq: batch.toSeq,
            intents: batch.intents.map(intent => ({
                ...intent,
                value: cloneValue(intent.value),
                originValue: cloneValue(intent.originValue),
            })),
            origin: new Map(batch.origin),
            originIdentity: new Map(batch.originIdentity || []),
            expectedByUid: batch.expectedByUid instanceof Map
                ? new Map(batch.expectedByUid)
                : new Map(Object.entries(batch.expectedByUid || {})),
            receipts: (receipts || []).map(receipt => ({ ...receipt })),
            sent,
            posted,
        };
        this.state = 'unverified';
        this.unverifiedReason = reason || 'unknown-outcome';
        this.lastTouchedAt = Date.now();
    }

    failBatch(batch, reason) {
        if (this.batch === batch) this.batch = null;
        this.state = 'failed';
        this.lastError = reason || 'write-failed';
        this.failures = (this.failures || 0) + 1;
        // 失败退避：首次 3.5 秒，之后翻倍到 1 分钟；用户新输入会立刻清掉退避
        this.retryAt = Date.now() + Math.min(3500 * 2 ** (this.failures - 1), 60000);
        this.failedSeq = this.lastSeq();
        this.lastTouchedAt = Date.now();
    }

    /**
     * 用一份真实权威读核对上一笔未确认的写入。只读、不重放：
     *   磁盘 == 发送值   → confirmed（已经写进去了，清本批意图、推进起点）
     *   磁盘 == 原值     → not-written（没写进去，意图留着，下一轮正常重写）
     *   磁盘 == 第三方值 → conflict（外部改动，进冲突箱，磁盘优先）
     * 发送之后用户又输入的新意图（seq 更大）一律保留。
     */
    reconcileUnverified(diskData) {
        const pending = this.unverifiedBatch;
        if (this.state !== 'unverified' || !pending) return { resolved: false, addedConflicts: 0, receipts: [] };
        const index = indexBook(diskData || {});
        // 按冻结批次当时的回执结算，不重新遍历意图：那一批里已经是 conflict/reject/already
        // 的字段，现在盘上是什么都不能再变成「写进去了」。
        const receipts = [];
        const frozen = new Map((pending.intents || []).map(intent => [`${Number(intent.uid)}|${intent.field}`, intent]));
        for (const receipt of pending.receipts || []) {
            const intent = frozen.get(`${Number(receipt.uid)}|${receipt.field}`) || null;
            // 没写过的回执（already/conflict/reject）原样保留当时证据，退出自动写队列
            if (receipt.kind !== 'write') {
                receipts.push({ ...receipt });
                continue;
            }
            const uid = Number(receipt.uid);
            const current = captureTarget(index, uid);
            const sent = intent ? intent.value : receipt.value;
            const sentNorm = normField(receipt.field, sent);
            const base = { uid, field: receipt.field };
            if (!current.present) {
                receipts.push({ ...base, kind: 'reject', reason: 'missing-target' });
                continue;
            }
            const rawEntry = index.entries.get(uid).raw;
            const diskValue = Object.hasOwn(rawEntry, receipt.field) ? rawEntry[receipt.field] : null;
            if (current.ambiguous) {
                receipts.push({ ...base, kind: 'reject', reason: 'ambiguous', diskValue });
                continue;
            }
            const expectation = pending.expectedByUid?.get(uid) || null;
            const expectedTag = expectation ? (expectation.tag || expectation.originTag || '') : '';
            const actual = normField(receipt.field, rawEntry[receipt.field]);
            if (!expectation) {
                // 写回执缺少预期身份证据（异常批次）：不能凭字段相等确认，保稿拒绝。
                receipts.push({
                    ...base, kind: 'reject', reason: 'missing-expectation', diskValue,
                    diskPresent: Object.hasOwn(rawEntry, receipt.field),
                });
                continue;
            }
            if (expectedTag && current.tag !== expectedTag) {
                // 发送值在、标记却缺失/异标/重复：不能确认旧目标，保稿拒绝，不自动重发。
                // 首次补标批次的例外：本批预期的新标没出现，且整条仍是起点原值且没有该标，
                // 才允许判 not-written 交给 A 的重试。原来有标却丢标不能享受这个例外。
                const firstTagging = !!(expectation?.tagged && !expectation.originTag);
                const originEntry = pending.origin?.get(uid);
                const originSnapshot = originEntry ? captureEntry(originEntry).snapshot : null;
                const untouched = firstTagging && !current.tag && originSnapshot
                    && current.snapshot === originSnapshot && !sameValue(actual, sentNorm);
                receipts.push(untouched
                    ? { ...base, kind: 'not-written', value: sent }
                    : { ...base, kind: 'reject', reason: current.tag ? 'stale-target' : 'tag-missing', diskValue });
                continue;
            }
            if (!expectedTag) {
                // 有证据但标记为空的旧批次（兼容补标）：整条原值才判未写，
                // 出现发送值却缺标一律拒绝，不能凭字段相等确认。
                const originEntry = pending.origin?.get(uid);
                const originSnapshot = originEntry ? captureEntry(originEntry).snapshot : null;
                const untouched = !current.tag && originSnapshot && current.snapshot === originSnapshot;
                if (untouched && !sameValue(actual, sentNorm)) {
                    receipts.push({ ...base, kind: 'not-written', value: sent });
                } else if (sameValue(actual, sentNorm)) {
                    receipts.push({ ...base, kind: 'confirmed', value: sent });
                } else {
                    receipts.push({ ...base, kind: 'conflict', value: sent, diskValue });
                }
                continue;
            }
            if (sameValue(actual, sentNorm)) {
                receipts.push({ ...base, kind: 'confirmed', value: sent });
            } else if (!expectation?.tagged && intent
                && sameValue(actual, normField(receipt.field, intent.originValue))) {
                // 同一可信旧标下磁盘仍是原值：这一笔确实没落盘，交给 A 的重试。
                receipts.push({ ...base, kind: 'not-written', value: sent });
            } else {
                receipts.push({ ...base, kind: 'conflict', value: sent, diskValue });
            }
        }
        const beforeConflicts = this.conflicts.size();
        this.applyReceipts(pending.batch, receipts, { data: diskData });
        const addedConflicts = this.conflicts.size() - beforeConflicts;
        this.unverifiedBatch = null;
        this.unverifiedReason = null;
        this.lastError = null;
        this.state = 'clean';
        this.refreshState();
        return { resolved: true, addedConflicts, receipts };
    }

    /**
     * 作废这个会话：写入资格立即消失，未结草稿转进全局冲突箱（标孤立），
     * 观测/起点/确认层全部丢掉。同名重建是另一个实例，不继承任何东西。
     */
    invalidate(reason = 'orphan', { draftReason = null } = {}) {
        if (this.state === 'orphan') return;
        for (const [uid, fields] of this.intents) {
            const originEntry = this.origin.get(uid) || null;
            const expectedTag = this.originIdentity.get(uid)?.tag || '';
            for (const [field, intent] of fields) {
                const originPresent = !!(originEntry && Object.hasOwn(originEntry, field));
                this.conflicts.add({
                    book: this.book,
                    incarnation: this.incarnation,
                    uid,
                    field,
                    seq: intent.seq,
                    local: cloneValue(intent.value),
                    disk: null,
                    diskPresent: false,
                    origin: originPresent ? cloneValue(originEntry[field]) : null,
                    originPresent,
                    expectedTag,
                    reason: draftReason || 'orphan',
                });
            }
        }
        this.intents.clear();
        this.origin.clear();
        this.originIdentity.clear();
        this.identityIndex = null;
        this.displayedEvidence.clear();
        this.confirmed.clear();
        this.observed.clear();
        this.accepted = null;
        this.panelSync.clear();
        this.batch = null;
        this.unverifiedBatch = null;
        this.unverifiedReason = null;
        this.state = 'orphan';
        this.orphanReason = reason;
        this.lastTouchedAt = Date.now();
    }

    refreshState() {
        if (this.state === 'unverified' || this.state === 'failed' || this.state === 'orphan') return;
        this.state = this.batch ? 'inflight' : (this.intentCount() ? 'dirty' : 'clean');
    }

    // ---------- 派生视图 ----------

    /**
     * 派生列表 = observed 叠加 confirmed，再叠加 intents。
     * 磁盘读回旧值也不会让界面回退，因为 confirmed 层在中间兜着。
     */
    materialize() {
        const out = [];
        for (const [uid, entry] of this.observed) {
            const next = { ...entry };
            const confirmedFields = this.confirmed.get(uid);
            if (confirmedFields) {
                for (const [field, record] of confirmedFields) next[field] = cloneValue(record.value);
            }
            const intentFields = this.intents.get(uid);
            if (intentFields) {
                for (const [field, intent] of intentFields) next[field] = cloneValue(intent.value);
            }
            out.push(next);
        }
        return out;
    }

    // ---------- 查询 ----------

    isEvictable() {
        return this.intentCount() === 0
            && this.state !== 'unverified'
            && this.state !== 'failed'
            && this.state !== 'orphan'
            && !this.batch
            && !this.unverifiedBatch;
    }

    canDoStructure() {
        if (this.state === 'unverified' || this.state === 'orphan') return false;
        if (this.batch) return false;
        return this.intentCount() === 0;
    }

    describe() {
        return {
            book: this.book,
            state: this.state,
            intents: this.intentCount(),
            touched: this.touchedUids(),
            error: this.lastError,
            unverified: this.unverifiedReason,
            unverifiedBatch: !!this.unverifiedBatch,
            failures: this.failures,
            retryIn: Math.max(0, (this.retryAt || 0) - Date.now()),
            conflicts: this.conflicts.countFor(this.book),
        };
    }
}

/**
 * 会话仓库：按书索引，干净会话按 TTL + LRU 回收。
 * 当前面板正在编辑的那本书由 isPinned 钉住，避免「活跃书闲置超时后起点消失」；
 * 万一会话仍被回收，seedEntries 会从面板显示的那份列表恢复观测。
 * 冲突草稿由仓库持有的全局箱子保管，不随会话回收。
 */
export class SessionStore {
    constructor({ ttl = 30 * 60 * 1000, max = 8, isPinned = null, seedEntries = null } = {}) {
        this.ttl = ttl;
        this.max = max;
        this.map = new Map();
        this.isPinned = isPinned;
        this.seedEntries = seedEntries;
        this.conflicts = new ConflictStore({ max: 200 });
    }

    ensure(book, { incarnation = null } = {}) {
        // 先按 TTL 清理旧会话，再创建本次要返回的那个：否则刚建的干净会话会被自己的回收立刻删掉
        this.evict();
        let session = this.map.get(book);
        if (session && Number.isFinite(incarnation) && session.incarnation !== incarnation) {
            // 同一个名字但已经是另一个实例：旧会话作废（草稿进冲突箱），不复活
            session.invalidate('replaced', { draftReason: 'book-replaced' });
            this.map.delete(book);
            session = null;
        }
        if (!session) {
            session = new BookSession(book, {
                incarnation: Number.isFinite(incarnation) ? incarnation : 0,
                conflicts: this.conflicts,
            });
            const seed = this.seedEntries ? this.seedEntries(book) : null;
            if (seed && seed.length) session.seedObserved(seed);
            this.map.set(book, session);
            this.enforceMax(session);
        }
        session.lastTouchedAt = Date.now();
        return session;
    }

    // 超上限时淘汰别的干净会话，本次 ensure 的会话本身不动
    enforceMax(keep) {
        while (this.map.size > this.max) {
            const candidates = [...this.map.values()]
                .filter(session => session !== keep && session.isEvictable())
                .sort((a, b) => a.lastTouchedAt - b.lastTouchedAt);
            if (!candidates.length) break;
            this.map.delete(candidates[0].book);
        }
    }

    get(book) {
        return this.map.get(book) || null;
    }

    /**
     * 主动丢弃一个会话。有未结草稿就先转进冲突箱，不静默丢。
     */
    drop(book, { draftReason = 'book-replaced' } = {}) {
        const session = this.map.get(book);
        if (session && session.state !== 'orphan' && (session.intentCount() > 0 || session.batch || session.unverifiedBatch)) {
            session.invalidate('orphan', { draftReason });
        }
        this.map.delete(book);
    }

    size() {
        return this.map.size;
    }

    names() {
        return [...this.map.keys()];
    }

    all() {
        return [...this.map.values()];
    }

    listConflicts(book = null) {
        return this.conflicts.list(book);
    }

    takeConflict(id) {
        return this.conflicts.take(id);
    }

    /**
     * 回收：先按 TTL 清干净会话，再按上限淘汰最久没碰过的干净会话。
     * 当前面板正在编辑的书（isPinned）不回收；脏/失败/未确认/有批次的会话一律不淘汰。
     */
    evict(now = Date.now()) {
        for (const [book, session] of [...this.map]) {
            if (!session.isEvictable()) continue;
            if (this.isPinned && this.isPinned(session)) continue;
            if (now - session.lastTouchedAt >= this.ttl) this.map.delete(book);
        }
        while (this.map.size > this.max) {
            const candidates = [...this.map.values()]
                .filter(session => session.isEvictable() && !(this.isPinned && this.isPinned(session)))
                .sort((a, b) => a.lastTouchedAt - b.lastTouchedAt);
            if (!candidates.length) break;
            this.map.delete(candidates[0].book);
        }
    }
}
