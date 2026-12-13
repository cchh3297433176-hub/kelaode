// worldbook-tokens.js
// 世界书条目 Token 统计：异步取原生 tokenizer、按内容缓存、按加载代次取消。
// 只服务显示。生成注入、预算、原生 Token 语义与配套正则都不经过这里。

import { getContext } from '../../../extensions.js';

export const TOKEN_PENDING_TEXT = '待计算';
export const TOKEN_ERROR_TEXT = '统计失败';
export const TOKEN_UNSUPPORTED_TEXT = '不可用';

const GLOBAL_CONCURRENCY = 3;
const REQUEST_TIMEOUT_MS = 12000;
const CACHE_LIMIT = 1500;

// 合成测试可覆盖的两项；生产保持上面的默认值。
let requestTimeoutMs = REQUEST_TIMEOUT_MS;
let concurrencyLimit = GLOBAL_CONCURRENCY;

// 合成测试注入点；生产不设置。
let injectedCounter = null;

let generation = 0;
let current = null;
/** @type {Set<Function>} 当前代次的订阅者 */
let lastSignature = null;
let inFlight = 0;
let zombies = 0;
let tokenizerBroken = false;

/** @type {Map<string, {value: number, approximate: boolean}>} 有界跨书缓存 */
const cache = new Map();

function safeContext() {
    try {
        return getContext() || null;
    } catch (e) {
        return null;
    }
}

function hashString(str) {
    let hash = 5381;
    for (let i = 0; i < str.length; i += 1) hash = ((hash << 5) + hash + str.charCodeAt(i)) | 0;
    return (hash >>> 0).toString(36);
}

/**
 * 分词器/模型的指纹。切换模型、分词器或文本补全后端后旧结果都不再适用。
 */
export function currentSignature() {
    const context = safeContext();
    if (!context) return '';
    const tokenizer = context.powerUserSettings?.tokenizer ?? context.power_user?.tokenizer ?? '';
    let model = '';
    if (typeof context.getTokenizerModel === 'function') {
        try {
            const value = context.getTokenizerModel();
            model = value === undefined || value === null ? '' : String(value);
        } catch (e) {
            model = '';
        }
    }
    let backend = '';
    try {
        backend = JSON.stringify(context.textCompletionSettings || {});
    } catch (e) {
        backend = '';
    }
    return `${context.mainApi ?? ''}|${tokenizer}|${model}|${hashString(backend)}`;
}

/**
 * 非 OpenAI 兼容后端由原生分词器决定，可能是估算值；标记出来，不冒充精确值。
 */
export function isApproximateBackend() {
    const context = safeContext();
    return (context?.mainApi ?? 'openai') !== 'openai';
}

function cacheKey(signature, text) {
    return `${signature}\u0000${text}`;
}

function remember(key, entry) {
    if (cache.size >= CACHE_LIMIT) {
        let drop = Math.ceil(CACHE_LIMIT / 4);
        for (const oldKey of cache.keys()) {
            cache.delete(oldKey);
            if (--drop <= 0) break;
        }
    }
    cache.set(key, entry);
}

function identityId(identity = {}) {
    return [
        identity.book ?? '',
        identity.charId ?? '',
        identity.groupId ?? '',
        identity.chatId ?? '',
    ].join('|');
}

function notify(load, extra) {
    if (!load) return;
    for (const fn of load.subscribers) {
        try {
            fn(load, extra);
        } catch (e) {
            // 单个订阅者的异常不该打断统计
        }
    }
}

/**
 * 开始一代统计。force=true 表示这是一次真正的重新加载（同名也算新代）。
 */
export function beginLoad(identity = {}, { force = false } = {}) {
    const signature = currentSignature();
    if (signature !== lastSignature) {
        cache.clear();
        lastSignature = signature;
        tokenizerBroken = false;
    }
    const identityKey = identityId(identity);
    if (!force && current && current.identityKey === identityKey && current.signature === signature) {
        return current;
    }
    if (current) {
        const previous = current;
        previous.queue.length = 0;
        previous.stop = 'cancelled';
        current = null;
        notify(previous, { cancelled: true });
    }
    generation += 1;
    current = {
        id: generation,
        identityKey,
        signature,
        approximate: isApproximateBackend(),
        results: new Map(),
        failed: new Map(),
        queue: [],
        queued: new Set(),
        subscribers: new Set(),
        // null | 'timeout' | 'no-tokenizer'：停派发的原因，正常排队不算停
        stop: null,
        done: 0,
        total: 0,
    };
    return current;
}

export function cancelLoad() {
    if (current) {
        const previous = current;
        previous.queue.length = 0;
        previous.stop = 'cancelled';
        current = null;
        notify(previous, { cancelled: true });
    }
}

export function activeLoad() {
    return current;
}

/**
 * 订阅当前代次的进度。关闭面板/弹窗时调用返回的函数解绑。
 */
export function subscribe(fn) {
    const load = current;
    if (!load || typeof fn !== 'function') return () => {};
    load.subscribers.add(fn);
    // 只解绑订阅时所属的那一代，不碰之后新建代次的同名回调
    return () => { load.subscribers.delete(fn); };
}

/**
 * 幂等地补齐条目计数。同一段内容只发一次请求，命中跨书缓存直接算完成。
 */
export function ensure(entries, options = {}) {
    const load = current;
    if (!load) return null;
    if (typeof options.onProgress === 'function') load.subscribers.add(options.onProgress);

    const items = [];
    let hits = 0;
    for (const entry of entries || []) {
        const text = typeof entry === 'string' ? entry : entry?.content;
        if (typeof text !== 'string' || text.length === 0) continue;
        const key = cacheKey(load.signature, text);
        if (load.results.has(key) || load.failed.has(key) || load.queued.has(key)) continue;
        if (cache.has(key)) {
            load.results.set(key, cache.get(key));
            hits += 1;
            continue;
        }
        load.queued.add(key);
        items.push({ key, text });
    }
    if (hits > 0) notify(load);
    if (items.length > 0) {
        load.queue.push(...items);
        load.total += items.length;
        // 之前因超时停过，但真实在途已经降下来：新条目照常走下去（pump 里复核预算）
        pump(load);
    }
    return load;
}

/**
 * 异步分词器突然没了：这一代明确报不可用，不留转圈的行。
 */
function stopForMissingCounter(load) {
    if (load !== current) return;
    load.stop = 'no-tokenizer';
    for (const pending of load.queue) {
        load.failed.set(pending.key, 'async tokenizer unavailable');
        load.done += 1;
    }
    load.queue.length = 0;
    notify(load);
}

function pump(load) {
    if (load !== current) return;
    // 超时停派发：真实槽位没还回来之前不发新请求，队列和角标保持明确状态
    if (load.stop === 'timeout') {
        if (inFlight >= concurrencyLimit) return;
        // 晚 settle 让预算空出来了：安全恢复，队列继续走
        load.stop = null;
    }
    const counter = resolveCounter();
    if (!counter) {
        stopForMissingCounter(load);
        return;
    }
    if (load.stop === 'no-tokenizer') load.stop = null;
    while (inFlight < concurrencyLimit && load.queue.length > 0) {
        const item = load.queue.shift();
        inFlight += 1;
        void runItem(load, item, counter);
    }
}

function resolveCounter() {
    if (typeof injectedCounter === 'function') return injectedCounter;
    const context = safeContext();
    if (!context || typeof context.getTokenCountAsync !== 'function') return null;
    return text => context.getTokenCountAsync(text);
}

/** 真实在途槽位：只有底层 settle 才归还，超时不归还。 */
function releaseSlot(owner) {
    inFlight = Math.max(0, inFlight - 1);
    // 归还后照常复核：超时停掉的队列在这里安全恢复，不留永久待计算
    if (current) pump(current);
    slotStateChanged(owner);
}

/**
 * 全局槽位状态变了（超时、晚 settle、跨代次归还）也要让当前代的订阅者重算：
 * 否则别的代次占满预算时，这一代的页头会一直停在「待计算」。
 */
function slotStateChanged(owner) {
    if (current && current !== owner) notify(current);
}

function requestWithTimeout(counter, text, owner) {
    let native;
    try {
        native = Promise.resolve(counter(text));
    } catch (e) {
        releaseSlot(owner);
        return Promise.reject(e);
    }
    return new Promise((resolve, reject) => {
        let settled = false;
        let timedOut = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            timedOut = true;
            // 原生调用可能永远不返回，也无法中止：槽位继续占着，等它真正落定再归还，
            // 这样跨代次也不会叠出更多真实在途。
            zombies += 1;
            slotStateChanged(owner);
            reject(new Error('tokenizer timeout'));
        }, requestTimeoutMs);
        native.then(
            value => {
                if (timedOut) zombies = Math.max(0, zombies - 1);
                releaseSlot(owner);
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(value);
            },
            error => {
                if (timedOut) zombies = Math.max(0, zombies - 1);
                releaseSlot(owner);
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                reject(error);
            },
        );
    });
}

async function runItem(load, item, counter) {
    try {
        const value = await requestWithTimeout(counter, item.text, load);
        // 只按代次丢弃；同一代即使已经停下，已经成功的项也要有终态
        if (load !== current) return;
        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
            throw new Error('invalid token count');
        }
        const record = { value, approximate: load.approximate };
        load.results.set(item.key, record);
        remember(item.key, record);
        load.done += 1;
        notify(load);
    } catch (error) {
        if (load !== current) return;
        load.failed.set(item.key, String(error?.message || error));
        load.done += 1;
        if (/timeout/i.test(String(error?.message || ''))) {
            // 有限失败：这一代不再继续派发，已经在队列里的标失败；真实在途仍占预算，
            // 等它们真正落定、预算空出来后由 releaseSlot 恢复（新编辑不会永远待计算）
            load.stop = 'timeout';
            for (const pending of load.queue) {
                load.failed.set(pending.key, 'tokenizer timeout');
                load.done += 1;
            }
            load.queue.length = 0;
        }
        notify(load);
    }
}

/**
 * 分词器/模型变了就作废旧缓存与在途批次，返回是否真的变了。
 */
export function refreshSignature() {
    const live = currentSignature();
    if (live === lastSignature) return false;
    cache.clear();
    lastSignature = live;
    tokenizerBroken = false;
    if (current) {
        const previous = current;
        previous.queue.length = 0;
        previous.stop = 'cancelled';
        current = null;
        notify(previous, { cancelled: true });
    }
    return true;
}

export function signatureChanged() {
    return currentSignature() !== lastSignature;
}

/**
 * 已缓存的计数；没算过返回 null，空内容按原生语义就是 0。
 */
export function peek(text) {
    if (typeof text !== 'string') return null;
    if (text.length === 0) return 0;
    const load = current;
    const signature = load ? load.signature : (lastSignature ?? currentSignature());
    const key = cacheKey(signature, text);
    if (load && load.results.has(key)) return load.results.get(key).value;
    if (cache.has(key)) return cache.get(key).value;
    return null;
}

export function hasFailed(text) {
    if (typeof text !== 'string' || text.length === 0) return false;
    if (!current) return false;
    return current.failed.has(cacheKey(current.signature, text));
}

/**
 * 真实在途与不可用状态。
 * 正常排队（槽位满、后面在等）不算不可用；单条或部分请求超时也不算。
 * 只有「预算被已经超时又没落定的原生调用占满」（含上一代留下的悬挂槽），
 * 或者原生分词接口根本不在，才是明确的统计不可用。
 */
export function status() {
    const load = current;
    const busy = inFlight >= concurrencyLimit;
    // 占着预算的调用全都超时过、还没落定：这是「全部悬挂」，不是正常排队，也不是部分变慢
    const allHung = busy && zombies > 0 && zombies >= inFlight;
    return {
        inFlight,
        zombies,
        // 有槽位卡住但预算没全废：部分阻塞，角标仍按待计算，不升级成不可用
        partial: zombies > 0 && !allHung,
        stalled: allHung,
        unavailable: !!load && (load.stop === 'no-tokenizer' || allHung),
    };
}

export function isUnavailable() {
    return status().unavailable;
}

/**
 * 这个计数是不是估算值（非 OpenAI 兼容后端）。
 */
export function isApproximate(text) {
    if (!current || typeof text !== 'string' || text.length === 0) return false;
    return current.results.get(cacheKey(current.signature, text))?.approximate === true;
}

/**
 * 单条显示的文本：数字、待计算或统计失败，不拿长度估算冒充结果。
 */
export function entryLabel(text) {
    const value = peek(text);
    if (typeof value === 'number') {
        if (value === 0) return '0';
        return isApproximate(text) ? `≈${value}` : String(value);
    }
    if (hasFailed(text)) return TOKEN_ERROR_TEXT;
    if (isUnavailable()) return TOKEN_UNSUPPORTED_TEXT;
    return TOKEN_PENDING_TEXT;
}

/**
 * 汇总当前条目的计数状态。
 * @param {Array<{content?: string, constant?: boolean, disable?: boolean}>|string[]} entries
 * @param {{onlyEnabled?: boolean}} [options] 仅已启用条目参与合计（页头口径）
 */
export function summarize(entries, options = {}) {
    const list = entries || [];
    const onlyEnabled = options.onlyEnabled === true;
    let blue = 0;
    let green = 0;
    let pending = 0;
    let failed = 0;
    let considered = 0;
    let approximate = false;

    for (const entry of list) {
        if (onlyEnabled && typeof entry !== 'string' && entry?.disable === true) continue;
        const text = typeof entry === 'string' ? entry : (entry?.content || '');
        considered += 1;
        if (typeof text !== 'string' || text.length === 0) continue;
        const value = peek(text);
        if (typeof value === 'number') {
            if (typeof entry !== 'string' && entry?.constant === true) blue += value;
            else green += value;
            if (isApproximate(text)) approximate = true;
            continue;
        }
        if (hasFailed(text)) failed += 1;
        else pending += 1;
    }

    return {
        count: list.length,
        considered,
        blue,
        green,
        pending,
        failed,
        approximate,
        complete: pending === 0 && failed === 0,
    };
}

/**
 * 统计栏文案。未完成时明确写待计算，不显示残缺数值冒充总数。
 */
export function formatSummary(summary) {
    const count = summary?.count ?? 0;
    const considered = summary?.considered ?? count;
    const blue = summary?.blue ?? 0;
    const green = summary?.green ?? 0;
    const pending = summary?.pending ?? 0;
    const failed = summary?.failed ?? 0;
    const approximate = summary?.approximate === true;
    const settled = considered - pending;
    const mark = approximate ? '≈' : '';

    let text;
    if (pending > 0) {
        text = `${count} 条目 | ${TOKEN_PENDING_TEXT} (${settled}/${considered})`;
        if (failed > 0) text += `，${failed} 条${TOKEN_ERROR_TEXT}`;
    } else if (failed > 0) {
        text = `${count} 条目 | ${failed} 条${TOKEN_ERROR_TEXT}，其余 ${mark}${blue + green} Tokens`;
    } else {
        text = `${count} 条目 | ${mark}${blue + green} Tokens`;
    }

    const detail = summary?.complete
        ? `<span style="font-size:0.9em; color:#6b7280">( <span class="wb-text-blue" title="蓝灯">${blue}</span> + <span class="wb-text-green" title="绿灯">${green}</span> )</span>`
        : '';
    return { text, html: `<span style="margin-right:5px">${text}</span>${detail}` };
}

export function reset() {
    cache.clear();
    lastSignature = null;
    current = null;
    inFlight = 0;
    zombies = 0;
    tokenizerBroken = false;
    generation += 1;
}

export const TokenStats = {
    currentSignature,
    isApproximateBackend,
    beginLoad,
    cancelLoad,
    activeLoad,
    subscribe,
    ensure,
    refreshSignature,
    signatureChanged,
    peek,
    hasFailed,
    isApproximate,
    entryLabel,
    summarize,
    formatSummary,
    status,
    isUnavailable,
    reset,
    constants: { TOKEN_PENDING_TEXT, TOKEN_ERROR_TEXT, TOKEN_UNSUPPORTED_TEXT },
    /**
     * 合成测试专用：注入计数器并重置全部状态。
     */
    __configureForTests({ counter = null, timeoutMs = REQUEST_TIMEOUT_MS, concurrency = GLOBAL_CONCURRENCY } = {}) {
        injectedCounter = counter;
        requestTimeoutMs = timeoutMs;
        concurrencyLimit = Math.max(1, concurrency);
        reset();
    },
};
