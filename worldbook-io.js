// worldbook-io.js
// 世界书写盘的唯一出口：权威读取（绕开宿主客户端缓存）+ 受检写入（看响应状态）+ 落盘核对。
// 宿主原生 saveWorldInfo(name, data, false) 只是排队给它的全局防抖，
// 不同书之间会互相覆盖，也不会检查非 2xx；这里直接走 /api/worldinfo/edit 并等它真的落盘。

import { getContext } from '../../../extensions.js';
import { event_types, eventSource } from '../../../../script.js';
import { worldInfoCache } from '../../../world-info.js';
import { logger } from './logger.js';

const IO_TIMEOUT = 15000;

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
        return { status: 'error', data: null, error: String(error?.message || error) };
    }
    // 只有权威读明确返回 404 才算缺失；其它非 2xx 是读取失败
    if (response.status === 404) return { status: 'missing', data: null, error: null };
    if (!response.ok) return { status: 'error', data: null, error: `HTTP ${response.status}` };
    let data;
    try {
        data = await response.json();
    } catch (error) {
        return { status: 'error', data: null, error: `bad-json: ${String(error?.message || error)}` };
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
        return { status: 'error', data: null, error: 'bad-payload' };
    }
    // 顺手把宿主缓存对齐到磁盘：原生编辑器和其他读取方看到的是刚读到的这份
    if (syncCache) acceptBookSnapshot(name, data);
    return { status: 'ok', data, error: null };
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
