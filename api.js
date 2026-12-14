// api.js

import { getContext } from '../../../extensions.js';
import { getCharaFilename } from '../../../utils.js';
import { world_info, world_names, selected_world_info } from '../../../world-info.js';
import { CONFIG, STATE } from './state.js';
import { logger } from './logger.js';
import { forgetBook, readBookFromDisk, stableStringify, writeBookChecked } from './worldbook-io.js';

/**
 * [兼容性 Polyfill] 更新角色主要世界书
 */
// 条目身份：正文 / 关键词 / 名称这三样决定「这是哪一条」。
// UID 会被原生编辑器和其他插件重新分配，单独用 uid 认条目会把别人的新条目当成旧的。
// order、depth、开关这类字段会被别处正常调整，不参与身份判断，否则正常编辑会被过度拦截。
export function entryIdentity(entry) {
    if (!entry || typeof entry !== 'object') return '';
    return stableStringify({
        key: entry.key ?? [],
        comment: entry.comment ?? '',
        content: entry.content ?? '',
    });
}

// 条目代次：本插件创建/复制条目时登记在**世界书顶层扩展块**里的 uid → 代次映射。
// 为什么要放顶层而不是条目字段：原生编辑器或其他插件整条覆盖某个条目时，
// 条目里的附加字段会被一起冲掉，而顶层扩展块是整对象写回，不会被这种写法定点清除。
// 于是「这条被删掉后重建了另一条」能在代次上留下痕迹：同代次=同一条被编辑，
// 代次不同=换了条目。读入时把代次挂到条目上，供指纹与合并判断使用。
export const ENTRY_TAGS_KEY = 'kelaodeEntryIds';

// 兼容旧调用：条目上如果被其它链路写过同名标记，也认。
export const ENTRY_TAG = 'kelaodeEntryId';

export function entryTagOf(entry) {
    const tag = entry?.[ENTRY_TAG];
    return typeof tag === 'string' && tag ? tag : '';
}

function randomEntryTag() {
    const uuid = globalThis.crypto?.randomUUID;
    if (typeof uuid === 'function') return uuid.call(globalThis.crypto);
    return `ke-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function readEntryTags(data) {
    const tags = data?.[ENTRY_TAGS_KEY];
    return tags && typeof tags === 'object' && !Array.isArray(tags) ? tags : {};
}

/**
 * 完整指纹：代次 + 正文三元组。删除、复制这类破坏性操作按它核对来源。
 */
export function entryFingerprint(entry) {
    if (!entry || typeof entry !== 'object') return '';
    return stableStringify({
        tag: entryTagOf(entry),
        key: entry.key ?? [],
        comment: entry.comment ?? '',
        content: entry.content ?? '',
    });
}

/**
 * 磁盘上这条，和「我改前看到的那条」是不是同一条：
 *   same        同一条（两边代次相同，或都没有代次且三元组一致）
 *   different   换了条目（代次不同，或只有一边有代次）—— 任何字段都不能落过去
 *   unconfirmed 都没有代次、三元组又变了：分不清是同一格被外部编辑，还是换了条目
 * 只有 same 允许随便合并；unconfirmed 仍然只放行非开关字段（保留正常的跨页不同字段合并）。
 */
export function compareEntry(diskEntry, baseEntry, diskTag) {
    const baseTag = entryTagOf(baseEntry);
    const currentTag = diskTag || '';
    if (currentTag && baseTag) return currentTag === baseTag ? 'same' : 'different';
    if (currentTag || baseTag) return 'different';
    return entryIdentity(diskEntry) === entryIdentity(baseEntry) ? 'same' : 'unconfirmed';
}

// 开关类字段：写错条目代价最直接（把别人的条目关掉），身份对不上时一律拒绝。
export const FLAG_FIELDS = new Set([
    'disable', 'constant', 'selective', 'excludeRecursion', 'preventRecursion',
    'delayUntilRecursion', 'useProbability', 'vectorized', 'addMemo',
    'caseSensitive', 'matchWholeWords', 'useGroupScoring',
]);

let boundScan = null;
const primaryWrites = new Set();
const selectedAvatar = () => {
    const context = getContext();
    return context.characters[context.characterId]?.avatar;
};

export async function charUpdatePrimaryWorld(name, expectedAvatar = selectedAvatar()) {
    if (!expectedAvatar || selectedAvatar() !== expectedAvatar) throw new Error('角色已切换，请重新选择');
    if (primaryWrites.has(expectedAvatar)) throw new Error('上一笔主世界书绑定还在保存');
    primaryWrites.add(expectedAvatar);
    let stage = 'write';
    const started = performance.now();
    try {
        const headers = getContext().getRequestHeaders();
        const signal = AbortSignal.timeout(12000);
        const response = await fetch('/api/characters/merge-attributes', {
            method: 'POST', headers, signal,
            body: JSON.stringify({ avatars: [expectedAvatar], data: { data: { extensions: { world: name } } } }),
        });
        if (!response.ok) throw new Error('HTTP ' + response.status);
        const report = await response.json();
        if (!Array.isArray(report.updated) || !report.updated.includes(expectedAvatar)) throw new Error('write not acknowledged');
        stage = 'verify';
        const saved = await fetch('/api/characters/get', {
            method: 'POST', headers, signal, cache: 'no-store',
            body: JSON.stringify({ avatar_url: expectedAvatar }),
        });
        if (!saved.ok) throw new Error('HTTP ' + saved.status);
        const card = await saved.json();
        if (card?.avatar !== expectedAvatar || (card?.data?.extensions?.world ?? '') !== name) {
            throw new Error('readback mismatch');
        }
        const context = getContext();
        const current = context.characters.find(item => item?.avatar === expectedAvatar);
        if (current?.data) {
            current.data.extensions ??= {};
            current.data.extensions.world = name;
        }
        if (selectedAvatar() === expectedAvatar) {
            const selector = document.getElementById('character_world');
            if (selector) selector.value = name;
            document.getElementById('set_character_world')?.classList.toggle('world_set', Boolean(name));
        }
        logger.info('主世界书绑定已读回确认', { ms: Math.round(performance.now() - started) });
    } catch {
        logger.warn('主世界书绑定未确认', { stage, ms: Math.round(performance.now() - started) });
        throw new Error('未能确认主世界书已保存，请重新打开角色核对后再试');
    } finally {
        primaryWrites.delete(expectedAvatar);
    }
}

/**
 * [兼容性 Polyfill] 设置角色辅助世界书列表
 */
export function charSetAuxWorlds(fileName, books) {
    const context = getContext();

    if (!world_info.charLore) world_info.charLore = [];

    const idx = world_info.charLore.findIndex(e => e.name === fileName);

    if (books.length === 0) {
        if (idx !== -1) world_info.charLore.splice(idx, 1);
    } else if (idx === -1) {
        world_info.charLore.push({ name: fileName, extraBooks: books });
    } else {
        world_info.charLore[idx].extraBooks = books;
    }

    if (context.saveSettingsDebounced) {
        context.saveSettingsDebounced();
    }
}

/**
 * 处理不同类型的世界书绑定
 */
export async function setCharBindings(type, worldName, isEnabled, expectedAvatar) {
    const context = getContext();

    // Common character info
    let charId = context.characterId;
    let character = null;
    if (charId !== undefined && charId !== null) {
        character = context.characters[charId];
    }
    const charName = character?.name || 'Unknown';

    if (type === 'primary') {
        if (!character) throw new Error('当前没有角色');
        const oldPrimary = character.data?.extensions?.world || null;
        const targetName = isEnabled ? worldName : '';
        await charUpdatePrimaryWorld(targetName, expectedAvatar ?? character.avatar);
        // Remove from old primary if different
        if (oldPrimary && oldPrimary !== targetName) {
            updateBoundBooksCacheEntry(oldPrimary, {
                primary: { add: [], remove: [charName] }
            });
        }
        // Add to new primary if any
        if (targetName) {
            updateBoundBooksCacheEntry(targetName, {
                primary: { add: [charName], remove: [] }
            });
        }
        return;
    }

    if (type === 'auxiliary') {
        if (!character) return;
        const charAvatar = character.avatar;
        const charFileName = getCharaFilename(null, { manualAvatarKey: charAvatar });

        const charLoreEntry = world_info.charLore?.find(e => e.name === charFileName);
        let currentBooks = charLoreEntry ? [...charLoreEntry.extraBooks] : [];

        if (isEnabled) {
            if (!currentBooks.includes(worldName)) currentBooks.push(worldName);
        } else {
            currentBooks = currentBooks.filter(name => name !== worldName);
        }

        charSetAuxWorlds(charFileName, currentBooks);

        // Only the target worldbook's aux changes
        updateBoundBooksCacheEntry(worldName, {
            aux: { add: isEnabled ? [charName] : [], remove: isEnabled ? [] : [charName] }
        });
        return;
    }

    if (type === 'chat') {
        if (!character) return;
        const chatName = context.chatId?.replace('.jsonl', '') || '';
        // For single character mode, entity is always the character
        const entityName = charName;
        const oldChatWb = context.chatMetadata?.world_info || null;

        if (isEnabled) {
            context.chatMetadata['world_info'] = worldName;
            // Remove from old chat binding if any and different
            if (oldChatWb && oldChatWb !== worldName) {
                updateBoundBooksCacheEntry(oldChatWb, {
                    chat: { add: [], remove: [{ charName: entityName, chatName }] }
                });
            }
            // Add to new chat binding
            updateBoundBooksCacheEntry(worldName, {
                chat: { add: [{ charName: entityName, chatName }], remove: [] }
            });
        } else {
            if (oldChatWb === worldName) {
                delete context.chatMetadata['world_info'];
                updateBoundBooksCacheEntry(worldName, {
                    chat: { add: [], remove: [{ charName: entityName, chatName }] }
                });
            }
        }
        context.saveMetadataDebounced();
        return;
    }

    if (type === 'global') {
        const command = isEnabled
            ? `/world silent=true "${worldName}"`
            : `/world state=off silent=true "${worldName}"`;
        await context.executeSlashCommands(command);
        updateBoundBooksCacheEntry(worldName, { global: isEnabled });
        return;
    }

    logger.warn(`Unknown binding type: ${type}`);
}

function invalidateBoundBooksCache() {
    STATE.boundBooksCacheVersion++;
    STATE.boundBooksCache = null;
}

function updateBoundBooksCacheEntry(bookName, delta) {
    if (!bookName) return;
    if (!STATE.boundBooksCache || STATE.boundBooksCache.version !== STATE.boundBooksCacheVersion) {
        return; // Cache invalid – skip incremental update, will rebuild later.
    }
    const cacheData = STATE.boundBooksCache.data;
    if (!cacheData[bookName]) {
        cacheData[bookName] = { primary: [], aux: [], global: false, chat: [] };
    }
    const entry = cacheData[bookName];

    // Primary updates
    if (delta.primary) {
        if (Array.isArray(delta.primary.add)) {
            for (const name of delta.primary.add) {
                if (!entry.primary.includes(name)) entry.primary.push(name);
            }
        }
        if (Array.isArray(delta.primary.remove)) {
            entry.primary = entry.primary.filter(name => !delta.primary.remove.includes(name));
        }
    }

    // Auxiliary updates
    if (delta.aux) {
        if (Array.isArray(delta.aux.add)) {
            for (const name of delta.aux.add) {
                if (!entry.aux.includes(name)) entry.aux.push(name);
            }
        }
        if (Array.isArray(delta.aux.remove)) {
            entry.aux = entry.aux.filter(name => !delta.aux.remove.includes(name));
        }
    }

    // Global flag update
    if (typeof delta.global === 'boolean') {
        entry.global = delta.global;
    }

    // Chat binding updates
    if (delta.chat) {
        if (Array.isArray(delta.chat.add)) {
            for (const item of delta.chat.add) {
                if (!item || typeof item !== 'object') continue;
                const exists = entry.chat.some(c => c.charName === item.charName && c.chatName === item.chatName);
                if (!exists) entry.chat.push(item);
            }
        }
        if (Array.isArray(delta.chat.remove)) {
            entry.chat = entry.chat.filter(c => !delta.chat.remove.some(r => r && c.charName === r.charName && c.chatName === r.chatName));
        }
    }
}

export const API = {
    async getAllBookNames() {
        return [...(world_names || [])].sort((a, b) => a.localeCompare(b));
    },

    async getCharBindings() {
        const context = getContext();
        const charId = context.characterId;
        if (charId === undefined || charId === null) return { primary: null, additional: [] };

        const character = context.characters[charId];
        if (!character) return { primary: null, additional: [] };

        const primary = character.data?.extensions?.world || null;

        let additional = [];
        const charFileName = getCharaFilename(null, { manualAvatarKey: character.avatar });

        const charLore = world_info.charLore || [];
        const entry = charLore.find(e => e.name === charFileName);
        if (entry && Array.isArray(entry.extraBooks)) {
            additional = [...entry.extraBooks];
        }

        return { primary, additional };
    },

    async getGlobalBindings() {
        return [...(selected_world_info || [])];
    },

    async getChatBinding() {
        const context = getContext();
        return context.chatMetadata?.world_info || null;
    },

    /**
     * 读入时统一类型与默认值：旧数据里 uid 可能是字符串，缺字段的条目也要有稳定口径。
     */
    normalizeEntry(raw, fallbackUid) {
        const entry = { ...(raw || {}) };
        const uid = Number(entry.uid);
        entry.uid = Number.isFinite(uid) ? uid : Number(fallbackUid);
        if (!Number.isFinite(entry.uid)) entry.uid = 0;
        entry.content = typeof entry.content === 'string' ? entry.content : '';
        entry.comment = typeof entry.comment === 'string' ? entry.comment : '';
        entry.key = Array.isArray(entry.key) ? entry.key.map(k => String(k)) : [];
        entry.disable = entry.disable === true;
        entry.constant = entry.constant === true;
        const order = Number(entry.order);
        entry.order = Number.isFinite(order) ? order : 0;
        const position = Number(entry.position);
        entry.position = Number.isFinite(position) ? position : 1;
        const depth = Number(entry.depth);
        entry.depth = Number.isFinite(depth) ? depth : 4;
        return entry;
    },

    async loadBook(name) {
        let data = null;
        try {
            // 权威读取：换书时看到的是磁盘上的当前内容，而不是这一页可能过期的缓存
            data = await readBookFromDisk(name);
        } catch (error) {
            logger.warn('权威读取失败，退回宿主缓存', { book: name, error: String(error?.message || error) });
        }
        if (!data) data = await getContext().loadWorldInfo(name);
        if (!data) throw new Error(`Worldbook ${name} not found`);

        const safeEntries = data.entries ? structuredClone(data.entries) : {};
        const entryTags = readEntryTags(data);
        const entries = Object.entries(safeEntries).map(([key, raw]) => {
            const entry = this.normalizeEntry(raw, key);
            // 代次挂在书级表上，读入时贴到条目上：后续指纹与三方合并都按它认身份
            const tag = entryTags[String(entry.uid)] ?? entryTags[key];
            if (typeof tag === 'string' && tag) entry[ENTRY_TAG] = tag;
            return entry;
        });
        return entries.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    },

    /**
     * 整表保存。默认不允许把已经删掉的书重新建出来：
     * 迟到的旧列表不能凭一次保存凭空复活一本书。
     * 基准取磁盘上的当前内容，不再用客户端缓存里的旧快照。
     */
    async saveBookEntries(name, entriesArray, { allowCreate = false } = {}) {
        if (!name || !Array.isArray(entriesArray)) {
            logger.warn("Save aborted: Invalid name or entries.");
            return false;
        }

        const diskData = await readBookFromDisk(name);
        if (!diskData && !allowCreate) {
            logger.warn(`Save aborted: "${name}" 已不存在，不重建`);
            return false;
        }
        const base = diskData || { entries: {} };
        const newEntriesObj = { ...(base.entries || {}) };

        entriesArray.forEach(entry => {
            const uid = Number(entry.uid);
            if (!Number.isFinite(uid)) return;
            const oldEntry = newEntriesObj[uid] || {};
            const safeEntry = structuredClone(entry);
            newEntriesObj[uid] = { ...oldEntry, ...safeEntry };
        });

        await writeBookChecked(name, { ...base, entries: newEntriesObj });
        return true;
    },

    /**
     * 只把「改动过的字段」三方合并回磁盘上的当前内容：
     * 改前快照 = 加载时看到的样子，磁盘 = 权威当前内容，改后 = 面板里的样子。
     * 只有自己改过、磁盘没动过的字段才写；两边都改过的保留磁盘版本并报冲突。
     * 磁盘上那条的身份（正文/关键词/名称）变了、而这次要动的是开关字段时，
     * 说明 uid 很可能被复用过，一律拒绝这一格，避免把别人的条目关掉。
     * 返回 { ok, changed, changedUids, conflicts }：目标书没了 ok=false。
     */
    async saveEntryDiff(name, before, after) {
        if (!name || !Array.isArray(after)) return { ok: false, changed: 0, changedUids: [], conflicts: [] };
        const data = await readBookFromDisk(name);
        if (!data) {
            logger.warn(`Save aborted: "${name}" 已不存在`);
            return { ok: false, changed: 0, changedUids: [], conflicts: [] };
        }
        const beforeByUid = new Map((before || []).map(item => [Number(item.uid), item]));
        const diskEntries = { ...(data.entries || {}) };
        const entryTags = readEntryTags(data);
        let touched = 0;
        const changedUids = [];
        const conflicts = [];

        for (const entry of after) {
            const uid = Number(entry.uid);
            const disk = diskEntries[uid];
            const prev = beforeByUid.get(uid) || {};
            // 磁盘上已经没有这条：这一格在本页改过，就报「已在别处删除」，不偷偷丢掉
            if (!disk) {
                const changedByMe = Object.entries(entry)
                    .some(([field, value]) => field !== 'uid' && JSON.stringify(value) !== JSON.stringify(prev[field]));
                if (changedByMe) conflicts.push({ uid, fields: [], deleted: true });
                continue;
            }
            const relation = beforeByUid.has(uid)
                ? compareEntry(disk, beforeByUid.get(uid), entryTags[String(uid)] || entryTags[String(disk.uid)] || '')
                : 'same';
            const patch = {};
            const conflicted = [];
            const blockedFlags = [];
            for (const [field, value] of Object.entries(entry)) {
                if (field === 'uid') continue;
                const mine = JSON.stringify(value);
                const base = JSON.stringify(prev[field]);
                const theirs = JSON.stringify(disk[field]);
                if (mine === base) continue;                  // 这次没改这个字段
                if (theirs === mine) continue;                // 两边改成一样
                if (relation === 'different') {
                    // uid 现在是另一条：正文、关键词、order、depth、position 一样会被写坏
                    blockedFlags.push(field);
                    continue;
                }
                if (theirs === base) {
                    // 身份没确认时动开关，会关掉别人的条目：拒这一格；其余字段照常合并
                    if (relation === 'unconfirmed' && FLAG_FIELDS.has(field)) { blockedFlags.push(field); continue; }
                    patch[field] = value;
                    continue;                                 // 只有我改了
                }
                conflicted.push(field);                       // 两边都改了，保留磁盘版本
            }
            // 代次只由创建/复制写入；普通编辑不补，否则基线推进要跟着重建，
            // 而且会把「用户改一个字段」变成「顺手改了别人的元数据」
            const fields = Object.keys(patch).filter(field => field !== ENTRY_TAG);
            if (fields.length) {
                diskEntries[uid] = { ...disk, ...structuredClone(patch) };
                touched += 1;
                changedUids.push(uid);
            }
            if (conflicted.length || blockedFlags.length) {
                conflicts.push({
                    uid,
                    fields: [...conflicted, ...blockedFlags],
                    ...(blockedFlags.length ? { staleIdentity: true } : {}),
                });
            }
        }

        if (!touched) return { ok: true, changed: 0, changedUids, conflicts };
        await writeBookChecked(name, { ...data, entries: diskEntries });
        return { ok: true, changed: touched, changedUids, conflicts };
    },

    /**
     * 新增条目：uid 按磁盘上的当前最大值往下排，不再按面板里那份旧列表算。
     * 返回真正写入的条目数组，失败返回 false。
     */
    async createEntry(name, newEntriesArray) {
        const diskData = await readBookFromDisk(name);
        if (!diskData) {
            logger.warn(`Create aborted: "${name}" 已不存在`);
            return false;
        }
        const entries = { ...(diskData.entries || {}) };
        let maxUid = -1;
        for (const [key, raw] of Object.entries(entries)) {
            const value = Number(raw?.uid);
            maxUid = Math.max(maxUid, Number.isFinite(value) ? value : Number(key) || 0);
        }
        const added = [];
        const entryTags = { ...readEntryTags(diskData) };
        for (const raw of newEntriesArray) {
            maxUid += 1;
            const entry = structuredClone(raw);
            entry.uid = maxUid;
            // 新条目登记自己的代次：别的页面里对旧 uid 的编辑不能落到它身上
            entryTags[String(maxUid)] = randomEntryTag();
            entries[maxUid] = entry;
            added.push({ ...structuredClone(entry), [ENTRY_TAG]: entryTags[String(maxUid)] });
        }
        if (!added.length) return false;
        await writeBookChecked(name, { ...diskData, entries, [ENTRY_TAGS_KEY]: entryTags });
        return added;
    },

    /**
     * 删除条目：同样以磁盘为基准，另一页面新增的条目不会被带着丢掉。
     * 每个目标都带「原条目身份」：UID 可能被原生编辑器或其他插件重新分配，
     * 身份对不上就拒绝删除，而不是按 uid 删掉现在那一条。
     * 目标可以是裸 uid（兼容旧调用），也可以是 { uid, identity }。
     * 返回 { ok, removed, missing, stale }。
     */
    async deleteEntries(name, uidsToDelete) {
        const diskData = await readBookFromDisk(name);
        if (!diskData) {
            logger.warn(`Delete aborted: "${name}" 已不存在`);
            return { ok: false, removed: 0, missing: [], stale: [] };
        }
        const entries = { ...(diskData.entries || {}) };
        const entryTags = { ...readEntryTags(diskData) };
        let removed = 0;
        const missing = [];
        const stale = [];
        for (const target of uidsToDelete || []) {
            const uid = Number(typeof target === 'object' && target !== null ? target.uid : target);
            const expected = typeof target === 'object' && target !== null ? target.identity : null;
            const key = String(uid);
            if (!Object.prototype.hasOwnProperty.call(entries, key)) { missing.push(uid); continue; }
            // 指纹按「代次 + 三元组」算，代次从书级表补上
            const candidate = entryTags[key] ? { ...entries[key], [ENTRY_TAG]: entryTags[key] } : entries[key];
            if (expected && entryFingerprint(candidate) !== expected) { stale.push(uid); continue; }
            delete entries[key];
            delete entryTags[key];
            removed += 1;
        }
        if (!removed) return { ok: true, removed: 0, missing, stale };
        await writeBookChecked(name, { ...diskData, entries, [ENTRY_TAGS_KEY]: entryTags });
        return { ok: true, removed, missing, stale };
    },

    /**
     * 复制条目：必须先确认磁盘上那一条还是用户看到的同一条。
     * UID 被复用后，旧列表里的正文会把别人的新条目复制出来——这里直接拒绝并说明原因。
     * 返回 { ok, added } 或 { ok:false, reason: 'book-missing'|'deleted'|'stale' }。
     */
    async copyEntry(name, sourceUid, expectedIdentity) {
        const diskData = await readBookFromDisk(name);
        if (!diskData) {
            logger.warn(`Copy aborted: "${name}" 已不存在`);
            return { ok: false, reason: 'book-missing' };
        }
        const entries = { ...(diskData.entries || {}) };
        const entryTags = { ...readEntryTags(diskData) };
        const source = entries[String(sourceUid)];
        if (!source) return { ok: false, reason: 'deleted' };
        const sourceWithTag = entryTags[String(sourceUid)] ? { ...source, [ENTRY_TAG]: entryTags[String(sourceUid)] } : source;
        if (expectedIdentity && entryFingerprint(sourceWithTag) !== expectedIdentity) return { ok: false, reason: 'stale' };

        let maxUid = -1;
        for (const [key, raw] of Object.entries(entries)) {
            const value = Number(raw?.uid);
            maxUid = Math.max(maxUid, Number.isFinite(value) ? value : Number(key) || 0);
        }
        maxUid += 1;
        const copy = structuredClone(source);
        copy.uid = maxUid;
        copy.comment = `${source.comment || '条目'} (副本)`;
        // 副本是另一条：换新代次，旧列表对来源的编辑不会落到副本上
        entryTags[String(maxUid)] = randomEntryTag();
        entries[maxUid] = copy;
        await writeBookChecked(name, { ...diskData, entries, [ENTRY_TAGS_KEY]: entryTags });
        return { ok: true, added: { ...structuredClone(copy), [ENTRY_TAG]: entryTags[String(maxUid)] } };
    },

    async getAllBoundBookNames(forceRefresh = false) {
        if (boundScan && !forceRefresh) return boundScan;
        const scan = this.scanBoundBooks(forceRefresh);
        boundScan = scan;
        try { return await scan; }
        finally { if (boundScan === scan) boundScan = null; }
    },

    async scanBoundBooks(forceRefresh = false) {
        // Return cached result if valid
        if (!forceRefresh && STATE.boundBooksCache && STATE.boundBooksCache.version === STATE.boundBooksCacheVersion) {
            return STATE.boundBooksCache.data;
        }

        const context = getContext();
        if (typeof context.getCharacters === 'function') {
            await context.getCharacters();
        }

        const characters = context.characters || [];
        const boundMap = {};

        const initBook = (name) => {
            if (name && !boundMap[name]) {
                boundMap[name] = { primary: [], aux: [], global: false, chat: [] };
            }
        };

        // 处理 Persona (用户画像) 绑定的世界书
        const pus = context.powerUserSettings || {};
        if (pus.persona_descriptions) {
            Object.keys(pus.persona_descriptions).forEach(avatarId => {
                const pData = pus.persona_descriptions[avatarId];
                if (pData && pData.lorebook) {
                    initBook(pData.lorebook);
                    const niceName = (pus.personas && pus.personas[avatarId]) ? pus.personas[avatarId] : avatarId;
                    const displayName = `👤用户: ${niceName}`;
                    if (!boundMap[pData.lorebook].primary.includes(displayName)) {
                        boundMap[pData.lorebook].primary.push(displayName);
                    }
                }
            });
        }

        // 恢复角色的分批获取逻辑，只获取角色卡信息，彻底抛弃导致严重卡顿的"历史聊天获取"
        const batchSize = 8;
        for (let i = 0; i < characters.length; i += batchSize) {
            const chunk = characters.slice(i, i + batchSize);
            await Promise.all(chunk.map(async (charItem) => {
                if (!charItem || !charItem.avatar) return;

                let charData = charItem;
                // 浅层对象里已经带了主世界书/角色书的名字，就不必再拉整张卡（省下每张卡一次 /api/characters/get）
                // 只有两处都没有时，才回退去取完整卡数据
                const shallowData = charItem && charItem.data;
                const shallowExts = shallowData && shallowData.extensions;
                const hasPrimaryShallow = !!(shallowExts && shallowExts.world);
                const hasBookShallow = !!(shallowData && shallowData.character_book_name)
                    || !!(shallowData && shallowData.character_book && (shallowData.character_book.name || typeof shallowData.character_book === 'string'));
                const hasShallowBinding = hasPrimaryShallow || hasBookShallow;
                // 如果内存中只是浅层对象，则请求完整数据以获取绑定的世界书
                if (!hasShallowBinding && (charItem.shallow || !charItem.data)) {
                    try {
                        const res = await fetch('/api/characters/get', {
                            method: 'POST',
                            headers: context.getRequestHeaders(),
                            body: JSON.stringify({ avatar_url: charItem.avatar })
                        });
                        if (res.ok) charData = await res.json();
                    } catch (e) {
                        logger.debug("角色卡绑定索引读取失败");
                    }
                }

                const dataFields = charData.data || charData;
                const curCharName = charData.name || charItem.name || '未知角色';

                if (dataFields) {
                    const primaryWb = dataFields.extensions?.world || dataFields.world || dataFields.world_info || dataFields.lorebook || dataFields.character_book_name || dataFields.character_book?.name || (typeof dataFields.character_book === 'string' ? dataFields.character_book : null);
                    if (primaryWb && typeof primaryWb === 'string') {
                        initBook(primaryWb);
                        if (!boundMap[primaryWb].primary.includes(curCharName)) {
                            boundMap[primaryWb].primary.push(curCharName);
                        }
                    }
                }
            }));
        }

        // 缓存结果
        STATE.boundBooksCache = { data: boundMap, version: STATE.boundBooksCacheVersion };
        return boundMap;
    },

    getMetadata() {
        const context = getContext();
        return context.extensionSettings[CONFIG.settingsKey] || {};
    },
    async saveMetadata(data) {
        const context = getContext();
        context.extensionSettings[CONFIG.settingsKey] = data;
        context.saveSettingsDebounced();
    },

    async createWorldbook(name) {
        await writeBookChecked(name, { entries: {} }, { verify: false });
        await getContext().updateWorldInfoList();
    },
    async deleteWorldbook(name) {
        const response = await fetch('/api/worldinfo/delete', {
            method: 'POST',
            headers: getContext().getRequestHeaders(),
            body: JSON.stringify({ name }),
        });
        if (!response.ok) throw new Error('删除世界书失败（HTTP ' + response.status + '）');
        forgetBook(name);
        await getContext().updateWorldInfoList();
        invalidateBoundBooksCache();
    },
    async renameWorldbook(oldName, newName) {
        if (!newName || world_names.includes(newName)) throw new Error('新书名为空或已存在');
        const originalContext = getContext();
        const originalAvatar = originalContext.characters[originalContext.characterId]?.avatar;
        const originalChat = originalContext.chatId;
        const data = await readBookFromDisk(oldName);
        if (data) {
            // Show loading overlay
            const loader = document.createElement('div');
            loader.className = 'wb-sort-modal-overlay';
            loader.style.zIndex = '25000';
            loader.innerHTML = `
                <div class="wb-export-card" style="width:320px;text-align:center;padding:24px 16px;">
                    <div style="font-size:2em;color:var(--SmartThemeAccentColor);margin-bottom:12px;"><i class="fa-solid fa-circle-notch fa-spin"></i></div>
                    <div style="font-weight:600">正在重命名世界书并同步绑定信息中，请稍候...</div>
                </div>`;
            document.body.appendChild(loader);

            try {
                const { saveBookChecked } = await import('./worldbook-regex.js');
                await saveBookChecked(newName, data);
                const context = getContext();
                const verification = await readBookFromDisk(newName);
                if (!verification || stableStringify(verification) !== stableStringify(data)) {
                    throw new Error('新书未通过读回核对，已保留原书');
                }

                // Do not rebind a different card if the user switched while copying.
                if (originalAvatar && originalContext.characters[originalContext.characterId]?.data?.extensions?.world === oldName) {
                    await charUpdatePrimaryWorld(newName, originalAvatar);
                }

                // Migrate auxiliary bindings globally (all characters)
                const charLore = world_info.charLore || [];
                let auxModified = false;
                for (const entry of charLore) {
                    if (Array.isArray(entry.extraBooks)) {
                        const idx = entry.extraBooks.indexOf(oldName);
                        if (idx !== -1) {
                            entry.extraBooks[idx] = newName;
                            auxModified = true;
                        }
                    }
                }
                if (auxModified) {
                    world_info.charLore = charLore;
                    context.saveSettingsDebounced();
                }

                // Migrate global bindings
                const globalBindings = selected_world_info || [];
                const gIdx = globalBindings.indexOf(oldName);
                if (gIdx !== -1) {
                    globalBindings[gIdx] = newName;
                    world_info.globalSelect = globalBindings;
                    context.saveSettingsDebounced();
                }

                // Migrate chat binding
                if (context.chatId === originalChat && context.chatMetadata === originalContext.chatMetadata && context.chatMetadata?.world_info === oldName) {
                    context.chatMetadata.world_info = newName;
                    context.saveMetadataDebounced();
                }

                // Migrate cache entry to new name before deletion, if present
                if (STATE.boundBooksCache && STATE.boundBooksCache.data[oldName]) {
                    STATE.boundBooksCache.data[newName] = STATE.boundBooksCache.data[oldName];
                    delete STATE.boundBooksCache.data[oldName];
                }
                await this.deleteWorldbook(oldName);
                invalidateBoundBooksCache();
                try {
                    const [{ relinkLayoutBook }, { persistLayoutRelink }] = await Promise.all([
                        import('./layout-store.js'), import('./layout-runtime.js'),
                    ]);
                    await persistLayoutRelink(settings => relinkLayoutBook(settings, oldName, newName, data));
                } catch {
                    logger.warn('世界书已重命名，但布局身份重新关联未确认');
                }
            } catch (e) {
                logger.error("Rename failed:", e);
                toastr.error("重命名过程中出现错误: " + e.message);
            } finally {
                loader.remove();
            }
        }
    }
};