// worldbook-tokens.js
// 世界书条目 Token 统计：异步取原生 tokenizer、按内容缓存、可取消。
// 只服务显示。生成注入、预算、原生 Token 语义与配套正则都不经过这里。

import { getContext } from '../../../extensions.js';

export const TOKEN_PENDING_TEXT = '待计算';
export const TOKEN_ERROR_TEXT = '统计失败';

const DEFAULT_CONCURRENCY = 3;
const YIELD_EVERY = 4;
// 键是原文，按条目正文量级估，1500 条已覆盖常见书；超出按批丢弃最旧的。
const CACHE_LIMIT = 1500;

// 合成测试注入点；生产不设置。
let injectedCounter = null;

let epoch = 0;
let activeScope = null;
let lastSignature = null;

/** @type {Map<string, number>} `${signature}\0${text}` -> count */
const cache = new Map();

function safeContext() {
    try {
        return getContext() || null;
    } catch (e) {
        return null;
    }
}

/**
 * 分词器/模型的指纹。切换模型或分词器后旧缓存与在途结果都不再适用。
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
    return `${context.mainApi ?? ''}|${tokenizer}|${model}`;
}

function cacheKey(text, signature) {
    return `${signature}\u0000${text}`;
}

/**
 * 渲染路径用的签名：优先取当前作用域，避免每张卡都重新组装一次 context。
 */
function activeSignature() {
    if (activeScope) return activeScope.signature;
    if (lastSignature === null) lastSignature = currentSignature();
    return lastSignature;
}

/**
 * 分词器/模型变了就作废旧缓存与在途批次，返回是否真的变了。
 */
export function refreshSignature() {
    const live = currentSignature();
    if (live === lastSignature) return false;
    cache.clear();
    lastSignature = live;
    epoch += 1;
    activeScope = null;
    return true;
}

export function signatureChanged() {
    return currentSignature() !== activeSignature();
}

function remember(key, value) {
    if (cache.size >= CACHE_LIMIT) {
        // 简单丢弃最旧的一批，避免长会话里无限增长。
        let drop = Math.ceil(CACHE_LIMIT / 4);
        for (const oldKey of cache.keys()) {
            cache.delete(oldKey);
            if (--drop <= 0) break;
        }
    }
    cache.set(key, value);
}

function isScopeActive(scope) {
    return !!scope && activeScope === scope && scope.epoch === epoch;
}

function beginScope(bookName, signature) {
    epoch += 1;
    activeScope = {
        epoch,
        bookName: bookName ?? null,
        signature,
        queue: [],
        queued: new Set(),
        failed: new Set(),
        done: 0,
        total: 0,
        workers: 0,
    };
    return activeScope;
}

function yieldToEventLoop() {
    return new Promise(resolve => {
        if (typeof setTimeout === 'function') setTimeout(resolve, 0);
        else resolve();
    });
}

function resolveCounter() {
    if (typeof injectedCounter === 'function') return injectedCounter;
    const context = safeContext();
    if (!context || typeof context.getTokenCountAsync !== 'function') return null;
    return text => context.getTokenCountAsync(text);
}

async function countText(text) {
    const counter = resolveCounter();
    if (!counter) throw new Error('async tokenizer unavailable');
    const value = await counter(text);
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new Error('invalid token count');
    }
    return value;
}

function notify(scope, options) {
    if (typeof options.onProgress === 'function') {
        try {
            options.onProgress(scope);
        } catch (e) {
            // 渲染回调的异常不该打断统计。
        }
    }
}

async function worker(scope, options) {
    try {
        let sinceYield = 0;
        while (isScopeActive(scope) && scope.queue.length > 0) {
            const text = scope.queue.shift();
            const key = cacheKey(text, scope.signature);
            if (cache.has(key) || scope.failed.has(key)) continue;
            try {
                const value = await countText(text);
                // 结果回来时书已经换了：丢弃，不写进任何显示。
                if (!isScopeActive(scope)) return;
                remember(key, value);
            } catch (e) {
                if (!isScopeActive(scope)) return;
                scope.failed.add(key);
            }
            scope.done += 1;
            if (!isScopeActive(scope)) return;
            notify(scope, options);
            sinceYield += 1;
            if (sinceYield >= YIELD_EVERY) {
                sinceYield = 0;
                await yieldToEventLoop();
            }
        }
    } finally {
        scope.workers -= 1;
        if (isScopeActive(scope) && scope.queue.length > 0) pump(scope, options);
    }
}

function pump(scope, options) {
    const concurrency = Math.max(1, Number(options.concurrency) || DEFAULT_CONCURRENCY);
    while (isScopeActive(scope) && scope.workers < concurrency && scope.queue.length > 0) {
        scope.workers += 1;
        void worker(scope, options);
    }
}

/**
 * 为一本书建立统计作用域；旧书的在途批次立即作废。
 */
export function beginBook(bookName) {
    const signature = currentSignature();
    if (signature !== lastSignature) {
        cache.clear();
        lastSignature = signature;
    }
    if (activeScope && activeScope.bookName === (bookName ?? null) && activeScope.signature === signature) {
        // 重新打开同一本：允许先前失败的条目再试一次，已在途的不重复发。
        for (const key of activeScope.failed) activeScope.queued.delete(key);
        activeScope.failed.clear();
        return activeScope;
    }
    return beginScope(bookName, signature);
}

/**
 * 幂等地补齐这本书缺失的条目计数。同一段内容只发一次请求。
 * @param {string|null} bookName
 * @param {Array<{content?: string, constant?: boolean}>|string[]} entries
 * @param {{concurrency?: number, onProgress?: (scope: object) => void}} options
 */
export function ensure(bookName, entries, options = {}) {
    const signature = currentSignature();
    if (signature !== lastSignature) {
        cache.clear();
        lastSignature = signature;
    }
    let scope = activeScope;
    if (!scope || scope.bookName !== (bookName ?? null) || scope.signature !== signature) {
        if (scope && scope.bookName !== (bookName ?? null)) {
            // 换书：旧批次直接作废，残留结果在 worker 里被丢弃。
            scope.queue.length = 0;
        }
        scope = beginScope(bookName, signature);
    }

    const texts = [];
    for (const entry of entries || []) {
        const text = typeof entry === 'string' ? entry : entry?.content;
        if (typeof text !== 'string' || text.length === 0) continue;
        const key = cacheKey(text, signature);
        if (cache.has(key) || scope.failed.has(key) || scope.queued.has(key)) continue;
        scope.queued.add(key);
        texts.push(text);
    }

    if (texts.length > 0) {
        scope.queue.push(...texts);
        scope.total += texts.length;
        pump(scope, options);
    }
    return scope;
}

/**
 * 取消所有在途统计（关闭面板、换书、重置缓存）。
 */
export function cancel() {
    if (activeScope) activeScope.queue.length = 0;
    epoch += 1;
    activeScope = null;
}

export function reset() {
    cache.clear();
    lastSignature = null;
    epoch += 1;
    activeScope = null;
}

/**
 * 已缓存的计数；没算过返回 null，空内容按原生语义就是 0。
 */
export function peek(text) {
    if (typeof text !== 'string') return null;
    if (text.length === 0) return 0;
    const value = cache.get(cacheKey(text, activeSignature()));
    return typeof value === 'number' ? value : null;
}

export function hasFailed(text) {
    if (typeof text !== 'string' || text.length === 0) return false;
    if (!activeScope) return false;
    return activeScope.failed.has(cacheKey(text, activeScope.signature));
}

/**
 * 单条显示的文本：数字、待计算或统计失败，不拿长度估算冒充结果。
 */
export function entryLabel(text) {
    const value = peek(text);
    if (typeof value === 'number') return String(value);
    if (hasFailed(text)) return TOKEN_ERROR_TEXT;
    return TOKEN_PENDING_TEXT;
}

/**
 * 汇总当前条目的计数状态。
 * @param {Array<{content?: string, constant?: boolean, disable?: boolean}>|string[]} entries
 * @param {{onlyEnabled?: boolean}} [options] 仅已启用条目参与统计（顶栏总量沿用原生口径）
 */
export function summarize(entries, options = {}) {
    const list = entries || [];
    const signature = activeSignature();
    const onlyEnabled = options.onlyEnabled === true;
    let blue = 0;
    let green = 0;
    let pending = 0;
    let failed = 0;
    let considered = 0;

    for (const entry of list) {
        if (onlyEnabled && typeof entry !== 'string' && entry?.disable === true) continue;
        const text = typeof entry === 'string' ? entry : (entry?.content || '');
        if (typeof text !== 'string' || text.length === 0) {
            // 空内容按原生语义计 0，算已完成。
            considered += 1;
            continue;
        }
        const key = cacheKey(text, signature);
        const value = cache.get(key);
        if (typeof value === 'number') {
            if (typeof entry !== 'string' && entry?.constant === true) blue += value;
            else green += value;
            considered += 1;
            continue;
        }
        if (activeScope && activeScope.failed.has(key)) failed += 1;
        else pending += 1;
        considered += 1;
    }

    return {
        count: list.length,
        considered,
        blue,
        green,
        pending,
        failed,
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
    const settled = considered - pending;

    let text;
    if (pending > 0) {
        text = `${count} 条目 | ${TOKEN_PENDING_TEXT} (${settled}/${considered})`;
        if (failed > 0) text += `，${failed} 条${TOKEN_ERROR_TEXT}`;
    } else if (failed > 0) {
        text = `${count} 条目 | ${failed} 条${TOKEN_ERROR_TEXT}，其余 ${blue + green} Tokens`;
    } else {
        text = `${count} 条目 | ${blue + green} Tokens`;
    }

    const detail = summary?.complete
        ? `<span style="font-size:0.9em; color:#6b7280">( <span class="wb-text-blue" title="蓝灯">${blue}</span> + <span class="wb-text-green" title="绿灯">${green}</span> )</span>`
        : '';
    return { text, html: `<span style="margin-right:5px">${text}</span>${detail}` };
}

export const TokenStats = {
    currentSignature,
    activeSignature,
    refreshSignature,
    signatureChanged,
    beginBook,
    ensure,
    cancel,
    reset,
    peek,
    hasFailed,
    entryLabel,
    summarize,
    formatSummary,
    constants: { TOKEN_PENDING_TEXT, TOKEN_ERROR_TEXT },
    /**
     * 合成测试专用：注入计数器并重置全部状态。
     */
    __configureForTests({ counter = null } = {}) {
        injectedCounter = counter;
        reset();
    },
};
