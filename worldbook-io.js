// worldbook-io.js
// 世界书写盘的唯一出口：权威读取（绕开宿主客户端缓存）+ 受检写入（看响应状态）+ 落盘核对。
// 宿主原生 saveWorldInfo(name, data, false) 只是排队给它的全局防抖，
// 不同书之间会互相覆盖，也不会检查非 2xx；这里直接走 /api/worldinfo/edit 并等它真的落盘。

import { getContext } from '../../../extensions.js';
import { event_types, eventSource } from '../../../../script.js';
import { worldInfoCache } from '../../../world-info.js';
import { logger } from './logger.js';

const IO_TIMEOUT = 15000;

// 目标宿主（SillyTavern 1.19.1 及其本地修改版）对不存在的书名并不返回 404：
// readWorldInfoFile(..., true) 会回 HTTP 200 + {"entries":{}}，与一本真实空书的文件内容完全相同。
// 只在拿到这种「与缺书占位完全一致的空壳」时，才实时向 /api/worldinfo/names 核验文件名；
// 普通非空书不增加任何请求，明确 404 的宿主仍走原路径。
const HOST_FILE_MAX_BYTES = 255;
const HOST_ILLEGAL_RE = /[\/\?<>\\:\*\|"]/g;
const HOST_CONTROL_RE = /[\x00-\x1f\x80-\x9f]/g;
const HOST_RESERVED_RE = /^\.+$/;
const HOST_WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const HOST_WINDOWS_TRAILING_RE = /[\. ]+$/;

function utf8ByteLength(segment) {
    let bytes = 0;
    for (let i = 0; i < segment.length; i += 1) {
        const code = segment.charCodeAt(i);
        if (code <= 0x7f) bytes += 1;
        else if (code <= 0x7ff) bytes += 2;
        else if (code >= 0xd800 && code <= 0xdbff && i + 1 < segment.length) {
            const next = segment.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                bytes += 4;
                i += 1;
            } else {
                bytes += 3;
            }
        } else {
            bytes += 3;
        }
    }
    return bytes;
}

// 与 truncate-utf8-bytes 相同：按 UTF-8 字节截到上限，不切断代理对。
function truncateUtf8Bytes(text, maxBytes) {
    let used = 0;
    for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        let segment = text[i];
        if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
            const next = text.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) {
                i += 1;
                segment += text[i];
            }
        }
        const size = utf8ByteLength(segment);
        if (used + size > maxBytes) return text.slice(0, i + 1 - segment.length);
        used += size;
        if (used === maxBytes) return text.slice(0, i + 1);
    }
    return text;
}

/**
 * 宿主 write/read/get 实际使用的文件名：sanitize-filename(`${name}.json`)。
 * 与服务端同名规则保持一致，才能发现清洗、截断后撞到已有文件的名字。
 */
export function hostBookFileName(name) {
    const raw = `${name}.json`;
    const cleaned = raw
        .replace(HOST_ILLEGAL_RE, '')
        .replace(HOST_CONTROL_RE, '')
        .replace(HOST_RESERVED_RE, '')
        .replace(HOST_WINDOWS_RESERVED_RE, '')
        .replace(HOST_WINDOWS_TRAILING_RE, '');
    return truncateUtf8Bytes(cleaned, HOST_FILE_MAX_BYTES);
}

// Node path.parse(base) 的 basename 部分：返回去扩展名后的 stem 与 ext。
function hostBaseParts(base) {
    let startDot = -1;
    let end = -1;
    let preDotState = 0;
    for (let i = base.length - 1; i >= 0; i -= 1) {
        const code = base.charCodeAt(i);
        if (end === -1) end = i + 1;
        if (code === 0x2e) {
            if (startDot === -1) startDot = i;
            else if (preDotState !== 1) preDotState = 1;
        } else if (startDot !== -1) {
            preDotState = -1;
        }
    }
    let ext = '';
    if (startDot !== -1 && end !== -1 && preDotState !== 0
        && !(preDotState === 1 && startDot === end - 1 && startDot === 1)) {
        ext = base.slice(startDot, end);
    }
    return { stem: base.slice(0, base.length - ext.length), ext };
}

/** /api/worldinfo/names 返回的名字（path.parse(file.name).name）里，输入 name 会对应哪一项。 */
export function hostBookStem(name) {
    return hostBaseParts(hostBookFileName(name)).stem;
}

/**
 * 输入名是否与宿主实际读写的书名一致：清洗、截断后仍叫 `${name}.json`，stem 仍等于 name。
 * 半角冒号等非法字符会被清掉、超长名会被 255 字节截断、Windows 保留名会被清空；
 * 这类名字若继续操作，覆盖确认、绑定、缓存看到的会是另一个名字，入口应尽早提示改名。
 */
export function isHostBookNameFaithful(name) {
    if (typeof name !== 'string' || !name) return false;
    const { stem, ext } = hostBaseParts(hostBookFileName(name));
    return ext === '.json' && stem === name;
}

/** 是否与宿主 readWorldInfoFile(..., true) 的缺书占位完全相同：仅一个空的 entries 对象。 */
export function isMissingPlaceholder(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    const keys = Object.keys(data);
    if (keys.length !== 1 || keys[0] !== 'entries') return false;
    const entries = data.entries;
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return false;
    return Object.keys(entries).length === 0;
}

async function readHostBookNames() {
    let response;
    try {
        response = await fetch('/api/worldinfo/names', {
            method: 'POST',
            headers: getContext().getRequestHeaders(),
            body: JSON.stringify({}),
            cache: 'no-cache',
            signal: AbortSignal.timeout(IO_TIMEOUT),
        });
    } catch (error) {
        return { status: 'error', names: null, error: `names-unavailable: ${String(error?.message || error)}` };
    }
    if (!response.ok) return { status: 'error', names: null, error: `names-http-${response.status}` };
    let list;
    try {
        list = await response.json();
    } catch (error) {
        return { status: 'error', names: null, error: `names-bad-json: ${String(error?.message || error)}` };
    }
    if (!Array.isArray(list)) return { status: 'error', names: null, error: 'names-bad-payload' };
    const names = new Set();
    for (const item of list) {
        if (typeof item !== 'string' || !item) {
            return { status: 'error', names: null, error: 'names-bad-entry' };
        }
        // 目录项（去扩展名）不可能含路径分隔符或 NUL；出现即视为名单损坏，不能当缺书依据。
        if (item.includes('/') || item.includes('\0')) {
            return { status: 'error', names: null, error: 'names-bad-entry' };
        }
        if (names.has(item)) return { status: 'error', names: null, error: 'names-duplicate' };
        names.add(item);
    }
    return { status: 'ok', names, error: null };
}

async function fetchBookPayload(name) {
    let response;
    try {
        response = await fetch('/api/worldinfo/get', {
            method: 'POST',
            headers: getContext().getRequestHeaders(),
            body: JSON.stringify({ name }),
            cache: 'no-cache',
            signal: AbortSignal.timeout(IO_TIMEOUT),
        });
    } catch (error) {
        // 超时、断线、代理异常都不能当成「书被删了」
        return { kind: 'error', error: String(error?.message || error) };
    }
    // 只有权威读明确返回 404 才算缺失；其它非 2xx 是读取失败
    if (response.status === 404) return { kind: 'missing' };
    if (!response.ok) return { kind: 'error', error: `HTTP ${response.status}` };
    let data;
    try {
        data = await response.json();
    } catch (error) {
        return { kind: 'error', error: `bad-json: ${String(error?.message || error)}` };
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return { kind: 'error', error: 'bad-payload' };
    }
    return { kind: 'payload', data };
}

// 自己发起的写也会发 WORLDINFO_UPDATED；面板不需要为这一条再整本重载。
// 用集合而不是单个变量：两本书的确认写可能前后脚发通知，互不吞掉。
const selfWrites = new Set();

export function isSelfWrite(name) {
    return !!name && selfWrites.has(name);
}

// 兼容通知按「书实例 + 批次」结算：同一批写入无论经过核对、恢复还是重读，都只通知一次。
// 只保留最近一小段，避免一次会话里无限增长。
const notifiedBatches = new Map();
const NOTIFIED_KEEP = 64;

/**
 * 写入成功后的兼容通知：参数保持原生格式 (name, data)，来源信息只做本模块内部标记。
 * 调用方必须在写入锁之外调用，且一次写入只发一次，避免监听器重入写队列。
 *
 * 传了 batchId 时按 (书实例, 批次, 书) 去重：恢复路径与正常核对共用同一个出口，
 * 重复触发不会发第二条；data 必须是「最新已接受快照」，不是某次迟到的旧回包。
 */
export async function notifyBookUpdated(name, data, { incarnation = 0, instanceId = 0, batchId = null } = {}) {
    if (!name) return;
    if (batchId !== null && batchId !== undefined) {
        // 在 await 之前登记：监听器重入时看到的是「已经通知过」
        // 会话回收后同名重建会从批次 1 重新数，所以键里带会话实例号
        const key = `${name}\u0000${incarnation}\u0000${instanceId}\u0000${batchId}`;
        if (notifiedBatches.has(key)) return;
        notifiedBatches.set(key, true);
        while (notifiedBatches.size > NOTIFIED_KEEP) {
            notifiedBatches.delete(notifiedBatches.keys().next().value);
        }
    }
    selfWrites.add(name);
    try {
        await eventSource.emit(event_types.WORLDINFO_UPDATED, name, data);
    } catch (error) {
        logger.warn('世界书已保存，更新通知失败', { error: String(error?.message || error) });
    } finally {
        selfWrites.delete(name);
    }
}

/**
 * 键序无关的序列化：只用来比对「写进去的」和「读回来的」是不是同一份内容。
 */
export function stableStringify(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(item => stableStringify(item)).join(',')}]`;
    const keys = Object.keys(value).sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

/**
 * 权威读取：直接读服务器上的文件，不吃 loadWorldInfo 的客户端缓存。
 * 另一页面已经保存过的内容在这里一定看得到。
 *
 * syncCache 默认 true，维持原有调用方的语义；会话路径传 false，
 * 由它在确认「这份读仍然算数」之后再调 acceptBookSnapshot——
 * 否则一份迟到的读会把宿主持久缓存也写脏。
 */
export async function readBookFromDiskResult(name, { syncCache = true } = {}) {
    if (!name) return { status: 'error', data: null, error: 'missing-name' };
    const first = await fetchBookPayload(name);
    if (first.kind === 'missing') return { status: 'missing', data: null, error: null };
    if (first.kind === 'error') return { status: 'error', data: null, error: first.error };
    // 普通非空书（或带额外顶层字段的书）：直接返回，不增加请求
    if (!isMissingPlaceholder(first.data)) {
        if (syncCache) acceptBookSnapshot(name, first.data);
        return { status: 'ok', data: first.data, error: null };
    }
    // 200 空壳：可能与真实空书同形，必须实时核验；名字还要按宿主 sanitize/截断后的文件名来对。
    const fileName = hostBookFileName(name);
    const { stem, ext } = hostBaseParts(fileName);
    // 截断把 .json 扩展名切掉时，/names 的过滤器看不到这个文件；此时名单不含不能证明缺书，只能安全拒写。
    if (ext.toLowerCase() !== '.json') {
        return { status: 'error', data: null, error: 'names-unverifiable-name' };
    }
    const live = await readHostBookNames();
    if (live.status !== 'ok') return { status: 'error', data: null, error: live.error };
    // 只按服务端实际会读写的文件名（sanitize/截断后的 stem）核对，不拿原始输入当别名。
    const listed = live.names.has(stem);
    // 名单是在首次 GET 之后取的：首次空壳可能是旧占位，不能直接当作「刚出现的新文件」的内容。
    // 在名单之后重读一次：有真实内容就以新读为准；仍为空壳才按名单判断存在/缺失。
    const second = await fetchBookPayload(name);
    if (second.kind === 'missing') {
        return listed
            ? { status: 'error', data: null, error: 'names-conflict' }
            : { status: 'missing', data: null, error: null };
    }
    if (second.kind === 'error') return { status: 'error', data: null, error: second.error };
    const fresh = second.data;
    if (!isMissingPlaceholder(fresh)) {
        // 名单过期（说不存在）却读到了真实内容：这是矛盾，不能当缺书/空闲放行。
        if (!listed) return { status: 'error', data: null, error: 'names-conflict' };
        if (syncCache) acceptBookSnapshot(name, fresh);
        return { status: 'ok', data: fresh, error: null };
    }
    if (!listed) {
        // 名单说没有、重读仍是空壳：在认定为缺书前再取一次实时名单。
        // 若两次名单之间正好出现了同名文件（哪怕是空书），也不能把这份占位当作新内容或空闲名放行。
        const again = await readHostBookNames();
        if (again.status !== 'ok') return { status: 'error', data: null, error: again.error };
        if (again.names.has(stem)) return { status: 'error', data: null, error: 'names-conflict' };
        return { status: 'missing', data: null, error: null };
    }
    // 名单确认存在、且名单之后重读仍只有空壳：可能是真实空书，也可能是读不到内容的旧空壳。
    // 按「存在」返回给同名保护/覆盖确认；emptyShell 标记提醒写路径不要把它当作已核实的真实内容。
    // 不把这种空壳写进宿主缓存，避免把占位当成刚读到的文件内容发布出去。
    return { status: 'ok', data: fresh, error: null, emptyShell: true };
}

/**
 * 兼容旧调用方的读取：成功返回数据，权威 404 返回 null，其它失败抛错。
 * 需要区分「缺失」与「读取失败」的调用方用 readBookFromDiskResult。
 */
export async function readBookFromDisk(name, options = {}) {
    const result = await readBookFromDiskResult(name, options);
    if (result.status === 'ok') return result.data;
    if (result.status === 'missing') return null;
    throw new Error(`读取世界书失败：${result.error || 'unknown'}`);
}

/**
 * 把一份已经被接受的快照同步进宿主缓存。只有确认「这份读仍然有效」的调用方可以调。
 */
export function acceptBookSnapshot(name, data) {
    if (!name || !data) return;
    try { worldInfoCache.set(name, data); } catch { /* 缓存不是我们管理的 */ }
}

/**
 * 只发写入：不碰缓存、不发事件、不回读。状态分开是因为后续处理完全不同——
 *   sent     服务端返回 2xx
 *   failed   服务端明确返回非 2xx
 *   unknown  请求抛错/超时：可能已经写进服务端，绝不能自动重放结构性操作
 *   not-sent 本地校验没过，请求根本没发出
 */
export async function postBook(name, data) {
    if (!name || !data || typeof data !== 'object') return { status: 'not-sent', error: 'invalid-payload' };
    let response;
    try {
        response = await fetch('/api/worldinfo/edit', {
            method: 'POST',
            headers: getContext().getRequestHeaders(),
            body: JSON.stringify({ name, data }),
            signal: AbortSignal.timeout(IO_TIMEOUT),
        });
    } catch (error) {
        // 连接中断、超时、代理异常都可能发生在服务端已经接收之后，一律按「结果未知」处理
        return { status: 'unknown', error: String(error?.message || error) };
    }
    if (!response.ok) return { status: 'failed', httpStatus: response.status };
    return { status: 'sent', httpStatus: response.status };
}

/**
 * 受检写入：等原生接口真的返回，检查状态码，再把宿主缓存对齐，最后回读核对。
 * 失败一律抛错，调用方据此保留待写快照与提示。会话路径不走这里，改用 postBook。
 */
export async function writeBookChecked(name, data, { verify = true, publish = true, batchId = null } = {}) {
    const posted = await postBook(name, data);
    const failure = message => {
        const error = new Error(message);
        error.status = posted.status;
        error.httpStatus = posted.httpStatus;
        error.posted = posted;
        return error;
    };
    if (posted.status === 'not-sent') throw failure('写入参数无效');
    if (posted.status === 'unknown') throw failure(`世界书保存请求失败：${posted.error || '结果未知'}`);
    if (posted.status === 'failed') throw failure(`保存世界书失败（HTTP ${posted.httpStatus}）`);

    if (publish) {
        acceptBookSnapshot(name, data);
        await notifyBookUpdated(name, data, { batchId });
    }

    if (verify) {
        const disk = await readBookFromDisk(name);
        if (!disk) throw new Error('落盘核对失败：保存后读不到文件');
        if (stableStringify(disk) !== stableStringify(data)) {
            throw new Error('落盘核对失败：磁盘内容与写入不一致');
        }
    }
    return true;
}

/**
 * 删书/改名后把宿主缓存里那一份也摘掉，避免下一位读者拿到已不存在的书。
 */
export function forgetBook(name) {
    if (!name) return;
    try {
        worldInfoCache.delete(name);
    } catch {
        // 缓存不是我们管理的，删不掉也不影响后续权威读取
    }
}
