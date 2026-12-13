// worldbook-io.js
// 世界书写盘的唯一出口：权威读取（绕开宿主客户端缓存）+ 受检写入（看响应状态）+ 落盘核对。
// 宿主原生 saveWorldInfo(name, data, false) 只是排队给它的全局防抖，
// 不同书之间会互相覆盖，也不会检查非 2xx；这里直接走 /api/worldinfo/edit 并等它真的落盘。

import { getContext } from '../../../extensions.js';
import { event_types, eventSource } from '../../../../script.js';
import { worldInfoCache } from '../../../world-info.js';
import { logger } from './logger.js';

const IO_TIMEOUT = 15000;

// 自己发起的写也会发 WORLDINFO_UPDATED；面板不需要为这一条再整本重载
let selfWrite = null;

export function isSelfWrite(name) {
    return !!selfWrite && !!name && selfWrite === name;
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
 */
export async function readBookFromDisk(name) {
    if (!name) return null;
    const response = await fetch('/api/worldinfo/get', {
        method: 'POST',
        headers: getContext().getRequestHeaders(),
        body: JSON.stringify({ name }),
        cache: 'no-cache',
        signal: AbortSignal.timeout(IO_TIMEOUT),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`读取世界书失败（HTTP ${response.status}）`);
    const data = await response.json();
    if (!data || typeof data !== 'object') return null;
    // 顺手把宿主缓存对齐到磁盘：原生编辑器和其他读取方看到的是刚读到的这份
    worldInfoCache.set(name, data);
    return data;
}

/**
 * 受检写入：等原生接口真的返回，检查状态码，再把宿主缓存对齐，最后回读核对。
 * 失败一律抛错，调用方据此保留待写快照与提示。
 */
export async function writeBookChecked(name, data, { verify = true } = {}) {
    if (!name || !data || typeof data !== 'object') throw new Error('写入参数无效');
    let response;
    try {
        response = await fetch('/api/worldinfo/edit', {
            method: 'POST',
            headers: getContext().getRequestHeaders(),
            body: JSON.stringify({ name, data }),
            signal: AbortSignal.timeout(IO_TIMEOUT),
        });
    } catch (error) {
        throw new Error(`世界书保存请求失败：${error?.message || error}`);
    }
    if (!response.ok) throw new Error(`保存世界书失败（HTTP ${response.status}）`);

    worldInfoCache.set(name, data);

    selfWrite = name;
    try {
        await eventSource.emit(event_types.WORLDINFO_UPDATED, name, data);
    } catch (error) {
        logger.warn('世界书已保存，更新通知失败', { error: String(error?.message || error) });
    } finally {
        selfWrite = null;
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
