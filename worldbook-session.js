// worldbook-session.js
// R9 阶段 A 的状态机：按书的会话、字段级编辑意图、逐字段确认、回执四态、冲突草稿与回收。
//
// 分层的目的是把「用户改了什么」和「磁盘是什么」彻底分开：
//   observed  最近一次权威读到的内容（只用于展示与"是否已一致"判断）
//   origin    编辑起点：用户开始改这条时看到的比较基准，外部刷新不得修改
//   intents   字段级意图，每条带单调递增的 seq
//   confirmed 已确认写入但磁盘读取可能还滞后的字段值（视图派生的第二层）
//   conflicts 冲突草稿，独立于列表与卡片，原条目被删也能取
//
// 不变量：
//   1. origin 只由用户动作建立，外部刷新不写它；
//   2. intents 只增不改，只在「回执 seq 匹配」或「用户显式丢弃」时删除；
//   3. observed 只由带令牌的权威读替换，过期令牌一律丢弃；
//   4. confirmed 是唯一能推进 origin 的依据。

const DEFAULT_FIELDS = {
    content: '',
    comment: '',
    key: [],
    disable: false,
    constant: false,
    order: 0,
    position: 1,
    depth: 4,
};

// 归一化比较口径：缺省字段按同一套默认值解释，未知字段缺省为 null。
export function normField(field, value) {
    if (value === undefined) {
        if (Object.hasOwn(DEFAULT_FIELDS, field)) return cloneValue(DEFAULT_FIELDS[field]);
        return null;
    }
    return value;
}

function cloneValue(value) {
    if (Array.isArray(value)) return value.slice();
    return value;
}

function cloneEntry(entry) {
    return entry ? { ...entry } : null;
}

function uidOf(raw, fallbackKey) {
    const value = Number(raw?.uid);
    if (Number.isFinite(value)) return value;
    const key = Number(fallbackKey);
    return Number.isFinite(key) ? key : 0;
}

/**
 * 冲突草稿箱：不挂在会话或卡片上，条目被删、书被换也还能取出来。
 */
export class ConflictStore {
    constructor({ max = 50 } = {}) {
        this.items = [];
        this.seq = 0;
        this.max = max;
    }

    add(item) {
        const record = { id: ++this.seq, at: Date.now(), ...item };
        this.items.push(record);
        if (this.items.length > this.max) this.items.shift();
        return record;
    }

    list() {
        return this.items.map(item => ({ ...item }));
    }

    take(id) {
        const index = this.items.findIndex(item => item.id === id);
        if (index < 0) return null;
        return this.items.splice(index, 1)[0];
    }

    clear() {
        this.items.length = 0;
    }

    size() {
        return this.items.length;
    }
}

/**
 * 一本书的会话。生命周期从第一次加载开始，到被回收（干净且过期）或标 orphan 为止。
 */
export class BookSession {
    constructor(book, { incarnation = 0 } = {}) {
        this.book = book;
        this.incarnation = incarnation;
        this.epoch = 1;

        this.observed = new Map();      // uid -> 条目（最近一次权威读）
        this.origin = new Map();        // uid -> 条目（比较起点）
        this.intents = new Map();       // uid -> Map<field, {seq, uid, field, value, originValue}>
        this.confirmed = new Map();     // uid -> Map<field, {value, seq}>

        this.state = 'clean';           // clean | dirty | inflight | failed | unverified | orphan
        this.lastError = null;
        this.unverifiedReason = null;

        this.seq = 0;                   // 意图序号，单调递增
        this.readSeq = 0;               // 读序号
        this.writeGen = 0;              // 确认写入代次
        this.batch = null;
        this.batchSeq = 0;
        this.lastTouchedAt = Date.now();
        this.conflicts = new ConflictStore();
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
     */
    observe(data, token) {
        if (!this.acceptRead(token)) return false;
        const next = new Map();
        const tags = data?.kelaodeEntryIds && typeof data.kelaodeEntryIds === 'object' ? data.kelaodeEntryIds : {};
        for (const [key, raw] of Object.entries(data?.entries || {})) {
            if (!raw || typeof raw !== 'object') continue;
            const uid = uidOf(raw, key);
            const entry = { ...raw, uid };
            // 与加载路径同口径：书级表只是旁证，读入时贴到条目上，阶段 A 沿用 R8 的判定
            const tag = tags[String(uid)] ?? tags[key];
            if (!entry.kelaodeEntryId && typeof tag === 'string' && tag) entry.kelaodeEntryId = tag;
            next.set(uid, entry);
        }
        this.observed = next;
        this.reconcileConfirmed();
        this.lastTouchedAt = Date.now();
        this.refreshState();
        return true;
    }

    // observed 已经追上已确认值之后，就不再需要 confirmed 这一层
    reconcileConfirmed() {
        for (const [uid, fields] of [...this.confirmed]) {
            const entry = this.observed.get(uid);
            if (!entry) { this.confirmed.delete(uid); continue; }
            for (const [field, record] of [...fields]) {
                if (JSON.stringify(normField(field, entry[field])) === JSON.stringify(normField(field, record.value))) {
                    fields.delete(field);
                }
            }
            if (!fields.size) this.confirmed.delete(uid);
        }
    }

    observedOf(uid) {
        return this.observed.get(Number(uid)) || null;
    }

    // ---------- 编辑意图 ----------

    ensureOrigin(uid) {
        if (this.origin.has(uid)) return this.origin.get(uid);
        const entry = this.observed.get(uid);
        if (!entry) return null;
        const created = cloneEntry(entry);
        this.origin.set(uid, created);
        return created;
    }

    originOf(uid) {
        return this.origin.get(Number(uid)) || null;
    }

    originValueFor(uid, field) {
        const base = this.origin.get(uid) || this.observed.get(uid);
        if (base && Object.hasOwn(base, field)) return cloneValue(base[field]);
        return cloneValue(normField(field, undefined));
    }

    setOriginField(uid, field, value) {
        const base = this.origin.get(uid) || this.ensureOrigin(uid);
        if (!base) return;
        base[field] = cloneValue(value);
    }

    /**
     * 记录一次字段编辑。同一 (uid, field) 只有一条意图：更新值与序号，保留最初的比较起点。
     */
    setIntent(uid, field, value) {
        uid = Number(uid);
        this.ensureOrigin(uid);
        const fields = this.intents.get(uid) || new Map();
        const existing = fields.get(field);
        this.seq += 1;
        fields.set(field, {
            seq: this.seq,
            uid,
            field,
            value: cloneValue(value),
            originValue: existing ? existing.originValue : this.originValueFor(uid, field),
        });
        this.intents.set(uid, fields);
        this.lastTouchedAt = Date.now();
        this.refreshState();
        return this.seq;
    }

    getIntent(uid, field) {
        const fields = this.intents.get(Number(uid));
        return fields ? (fields.get(field) || null) : null;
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
     * 冻结一次写入：书实例、条目起点、字段原值、发送值与版本。
     * 期间用户可以继续输入，那些意图的 seq 会大于 toSeq。
     */
    beginBatch() {
        const origin = new Map();
        const intents = [];
        let maxSeq = 0;
        for (const [uid, fields] of this.intents) {
            const base = cloneEntry(this.origin.get(uid) || this.observed.get(uid));
            if (base) origin.set(uid, base);
            for (const intent of fields.values()) {
                intents.push({ ...intent, value: cloneValue(intent.value) });
                maxSeq = Math.max(maxSeq, intent.seq);
            }
        }
        const batch = {
            id: ++this.batchSeq,
            epoch: this.epoch,
            incarnation: this.incarnation,
            toSeq: maxSeq,
            origin,
            intents,
        };
        this.batch = batch;
        if (intents.length) this.state = 'inflight';
        this.lastTouchedAt = Date.now();
        return batch;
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
     */
    applyReceipts(batch, receipts) {
        this.writeGen += 1;
        if (this.batch === batch) this.batch = null;
        if (this.state === 'failed' || this.state === 'unverified') {
            this.lastError = null;
            this.unverifiedReason = null;
        }
        for (const receipt of receipts || []) {
            const uid = Number(receipt.uid);
            if (receipt.kind === 'confirmed' || receipt.kind === 'already') {
                const intent = this.getIntent(uid, receipt.field);
                this.setOriginField(uid, receipt.field, receipt.value);
                this.setConfirmed(uid, receipt.field, receipt.value, intent ? intent.seq : batch.toSeq);
                if (!intent) continue;
                if (intent.seq <= batch.toSeq) this.deleteIntent(uid, receipt.field);
                else intent.originValue = cloneValue(receipt.value);
            } else if (receipt.kind === 'conflict') {
                const intent = this.getIntent(uid, receipt.field);
                this.conflicts.add({
                    book: this.book,
                    incarnation: this.incarnation,
                    uid,
                    field: receipt.field,
                    local: intent ? cloneValue(intent.value) : cloneValue(receipt.value),
                    disk: receipt.diskValue ?? null,
                    origin: intent ? cloneValue(intent.originValue) : null,
                    reason: 'conflict',
                });
                this.deleteIntent(uid, receipt.field);
            } else if (receipt.kind === 'reject') {
                const fields = this.intents.get(uid);
                if (fields) {
                    for (const [field, intent] of [...fields]) {
                        this.conflicts.add({
                            book: this.book,
                            incarnation: this.incarnation,
                            uid,
                            field,
                            local: cloneValue(intent.value),
                            disk: receipt.diskValue ?? null,
                            origin: cloneValue(intent.originValue),
                            reason: receipt.reason || 'rejected',
                        });
                    }
                    this.intents.delete(uid);
                }
            }
        }
        this.lastTouchedAt = Date.now();
        this.refreshState();
        return this.intentCount() > 0;
    }

    markUnverified(batch, reason) {
        if (this.batch === batch) this.batch = null;
        this.state = 'unverified';
        this.unverifiedReason = reason || 'unknown-outcome';
        this.lastTouchedAt = Date.now();
    }

    failBatch(batch, reason) {
        if (this.batch === batch) this.batch = null;
        this.state = 'failed';
        this.lastError = reason || 'write-failed';
        this.lastTouchedAt = Date.now();
    }

    resolveUnverified() {
        if (this.state !== 'unverified') return;
        this.unverifiedReason = null;
        this.refreshState();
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
            && !this.batch;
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
            conflicts: this.conflicts.size(),
        };
    }
}

/**
 * 会话仓库：按书索引，干净会话按 TTL + LRU 回收，脏会话不静默淘汰。
 */
export class SessionStore {
    constructor({ ttl = 30 * 60 * 1000, max = 8 } = {}) {
        this.ttl = ttl;
        this.max = max;
        this.map = new Map();
    }

    ensure(book, { incarnation = 0 } = {}) {
        // 先按 TTL 清理旧会话，再创建本次要返回的那个：否则刚建的干净会话会被自己的回收立刻删掉
        this.evict();
        let session = this.map.get(book);
        if (!session) {
            session = new BookSession(book, { incarnation });
            this.map.set(book, session);
            this.enforceMax(session);
        } else if (Number.isFinite(incarnation) && incarnation !== session.incarnation) {
            session.incarnation = incarnation;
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

    drop(book) {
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

    /**
     * 回收：先按 TTL 清干净会话，再按上限淘汰最久没碰过的干净会话。
     * 脏/失败/未确认/有批次的会话一律不淘汰。
     */
    evict(now = Date.now()) {
        for (const [book, session] of [...this.map]) {
            if (!session.isEvictable()) continue;
            if (now - session.lastTouchedAt >= this.ttl) this.map.delete(book);
        }
        while (this.map.size > this.max) {
            const candidates = [...this.map.values()]
                .filter(session => session.isEvictable())
                .sort((a, b) => a.lastTouchedAt - b.lastTouchedAt);
            if (!candidates.length) break;
            this.map.delete(candidates[0].book);
        }
    }
}
