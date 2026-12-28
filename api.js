// api.js

import { getContext } from '../../../extensions.js';
import { getCharaFilename } from '../../../utils.js';
import { world_info, world_names, selected_world_info } from '../../../world-info.js';
import { CONFIG, STATE } from './state.js';
import { logger } from './logger.js';
import { forgetBook, postBook, readBookFromDisk, readBookFromDiskResult, stableStringify, writeBookChecked } from './worldbook-io.js';
import { ENTRY_TAG, entryFingerprint, freshTag, parseUid, planEntryDiff } from './worldbook-identity.js';

// 条目自身的真实标记（空串/非字符串视为没有）。结构入口只用它做老数据的兜底判断。
function ownTagOf(entry) {
    const tag = entry?.[ENTRY_TAG];
    return typeof tag === 'string' && tag ? tag : '';
}

/**
 * [兼容性 Polyfill] 更新角色主要世界书
 */
// 条目身份与标记的纯函数统一放在 worldbook-identity.js；
// api.js 只消费它们把磁盘数据落到写盘路径，外向导出集中在纯函数模块。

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
        const entries = Object.entries(safeEntries).map(([key, raw]) => {
            const entry = this.normalizeEntry(raw, key);
            // 只认条目自身标记。顶层 kelaodeEntryIds 只做诊断，读入不回填。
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
        const diskEntries = { ...(data.entries || {}) };
        // 与会话写入共用同一套身份规则：按 UID 判一次身份，compatible 首次实际写入时同笔补标。
        const plan = planEntryDiff(before || [], after, data);
        const appliedUids = [];
        for (const [uid, patch] of plan.patches) {
            const key = plan.keys.get(uid) ?? String(uid);
            const target = diskEntries[key];
            // 实际键上的条目必须仍是身份判定的那个 uid，绝不写到键错位后的另一个对象。
            const row = target ? parseUid(target, key) : null;
            if (!target || row.invalidUid || row.keyMismatch || row.uid !== Number(uid)) {
                // 计划与磁盘实际目标对不上时不能静默跳过再报成功：明确记一条拒绝。
                plan.conflicts.push({
                    uid,
                    fields: Object.keys(patch),
                    staleIdentity: true,
                    reason: 'missing-target',
                });
                continue;
            }
            diskEntries[key] = { ...target, ...structuredClone(patch) };
            appliedUids.push(uid);
        }
        // 本笔实际补上的标记单独带回：旧路径的基线要跟着推进，下一轮才认得出同一目标
        const tags = {};
        for (const uid of appliedUids) {
            const patch = plan.patches.get(uid);
            if (patch?.[ENTRY_TAG]) tags[uid] = patch[ENTRY_TAG];
        }
        if (!appliedUids.length) {
            return { ok: true, changed: 0, changedUids: [], conflicts: plan.conflicts };
        }
        await writeBookChecked(name, { ...data, entries: diskEntries });
        return {
            ok: true,
            changed: appliedUids.length,
            changedUids: appliedUids,
            conflicts: plan.conflicts,
            tags,
        };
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
        // 只认条目自身标记；旧顶层表只透传，不更新、不删除
        const used = new Set();
        for (const raw of Object.values(entries)) {
            const own = ownTagOf(raw);
            if (own) used.add(own);
        }
        for (const raw of newEntriesArray) {
            maxUid += 1;
            const entry = structuredClone(raw);
            entry.uid = maxUid;
            // 新条目带自己的全新标记：别的页面里对旧 uid 的编辑不能落到它身上
            const tag = freshTag(used);
            used.add(tag);
            entry[ENTRY_TAG] = tag;
            entries[maxUid] = entry;
            added.push(structuredClone(entry));
        }
        if (!added.length) return false;
        await writeBookChecked(name, { ...diskData, entries });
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
        let removed = 0;
        const missing = [];
        const stale = [];
        for (const target of uidsToDelete || []) {
            const uid = Number(typeof target === 'object' && target !== null ? target.uid : target);
            const expected = typeof target === 'object' && target !== null ? target.identity : null;
            const key = String(uid);
            if (!Object.prototype.hasOwnProperty.call(entries, key)) { missing.push(uid); continue; }
            // 指纹按「条目自身标记 + 三元组」算；旧顶层表不参与放行或兜底
            if (expected && entryFingerprint(entries[key]) !== expected) { stale.push(uid); continue; }
            delete entries[key];
            removed += 1;
        }
        if (!removed) return { ok: true, removed: 0, missing, stale };
        await writeBookChecked(name, { ...diskData, entries });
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
        const source = entries[String(sourceUid)];
        if (!source) return { ok: false, reason: 'deleted' };
        // 只认条目自身标记；旧顶层表不参与放行或兜底
        if (expectedIdentity && entryFingerprint(source) !== expectedIdentity) return { ok: false, reason: 'stale' };

        let maxUid = -1;
        for (const [key, raw] of Object.entries(entries)) {
            const value = Number(raw?.uid);
            maxUid = Math.max(maxUid, Number.isFinite(value) ? value : Number(key) || 0);
        }
        maxUid += 1;
        const copy = structuredClone(source);
        copy.uid = maxUid;
        copy.comment = `${source.comment || '条目'} (副本)`;
        // 副本是另一条：换全新标记，旧列表对来源的编辑不会落到副本上
        const used = new Set();
        for (const raw of Object.values(entries)) {
            const own = ownTagOf(raw);
            if (own) used.add(own);
        }
        const copyTag = freshTag(used);
        copy[ENTRY_TAG] = copyTag;
        entries[maxUid] = copy;
        await writeBookChecked(name, { ...diskData, entries });
        return { ok: true, added: structuredClone(copy) };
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
        const data = { entries: {} };
        let posted;
        try {
            posted = await postBook(name, data);
        } catch (error) {
            posted = { status: 'unknown', error: String(error?.message || error) };
        }
        if (posted.status === 'not-sent') {
            return { ok: false, stage: 'create', created: false, error: posted.error || '写入参数无效' };
        }
        if (posted.status === 'failed') {
            return { ok: false, stage: 'create', created: false, httpStatus: posted.httpStatus, error: `HTTP ${posted.httpStatus}` };
        }
        // 文件结果单独核对：edit 明确成功或回包丢失，都以权威读回的文件内容为准，不能只看请求状态。
        // 用结构化结果保留 emptyShell：名单确认存在但只读到空壳时，无法证明这份空书是本次新建写入的。
        let read;
        try {
            read = await readBookFromDiskResult(name, { syncCache: false });
        } catch (error) {
            read = { status: 'error', data: null, error: String(error?.message || error) };
        }
        if (read.status === 'error') {
            return {
                ok: false, stage: 'verify', created: null, pending: true, posted: posted.status,
                error: '无法核对新建结果：' + (read.error || '读取失败'),
            };
        }
        if (read.status === 'missing') {
            return {
                ok: false, stage: 'create', created: false,
                error: posted.status === 'unknown'
                    ? `新建请求结果未知且文件不存在：${posted.error || '未知错误'}`
                    : '写入后读不到新世界书',
            };
        }
        // 写入没有拿到明确成功、读回又只是空壳：不能认领这份空书（可能另页刚建同名空书），保留待核对、不自动重发。
        if (read.emptyShell === true && posted.status !== 'sent') {
            return {
                ok: false, stage: 'verify', created: null, pending: true, posted: posted.status,
                error: '新建请求结果未知，且只读到与缺书占位相同的空壳，无法确认是本次写入的新书',
            };
        }
        const book = read.data;
        if (stableStringify(book) !== stableStringify(data)) {
            return {
                ok: false, stage: 'verify', created: false, newExists: true,
                error: '新世界书内容与写入不一致，未认领',
            };
        }
        let listRefreshError = null;
        try {
            await getContext().updateWorldInfoList();
        } catch (error) {
            // 文件已确认创建；书单刷新失败单独上报，不把已落盘的新书说成创建失败。
            listRefreshError = String(error?.message || error);
        }
        return { ok: true, stage: 'created', created: true, data: book, listRefreshError };
    },
    async deleteWorldbook(name, options = {}) {
        const structured = !!(options && options.structured);
        let response;
        try {
            response = await fetch('/api/worldinfo/delete', {
                method: 'POST',
                headers: getContext().getRequestHeaders(),
                body: JSON.stringify({ name }),
            });
        } catch (error) {
            if (structured) return { ok: false, stage: 'request', unknown: true, error: String(error?.message || error) };
            throw error;
        }
        if (!response.ok) {
            const error = new Error('删除世界书失败（HTTP ' + response.status + '）');
            if (structured) return { ok: false, stage: 'request', httpStatus: response.status, error: error.message };
            throw error;
        }
        // 文件删除已确认后，缓存清理和书单刷新分开记录；刷新失败不改写删除已成功的事实。
        forgetBook(name);
        invalidateBoundBooksCache();
        let listRefreshError = null;
        try {
            await getContext().updateWorldInfoList();
        } catch (error) {
            listRefreshError = String(error?.message || error);
            if (!structured) throw error;
        }
        if (structured) {
            return {
                ok: !listRefreshError, stage: listRefreshError ? 'list-refresh' : 'deleted',
                fileDeleted: true, oldExists: false, listRefreshError,
            };
        }
        return true;
    },
    /**
     * 改名：锁内只做检查、发送与只读核对；文件删除、书单刷新、绑定迁移分开记录。
     * 缓存与通知交给调用方在锁外按确认结果发布；写新失败不删旧，删旧失败保留副本并报告真实状态。
     */
    async renameWorldbook(oldName, newName, options = {}) {
        const stages = {
            writeNew: 'not-attempted',
            deleteOld: 'not-attempted',
            listRefresh: 'not-attempted',
            binding: 'not-attempted',
            layout: 'not-attempted',
        };
        const report = (stage, error, oldExists, newExists, extra = {}) => ({
            ok: false,
            stage,
            error: String(error?.message || error || ''),
            oldExists: oldExists === null ? null : !!oldExists,
            newExists: newExists === null ? null : !!newExists,
            oldDeleted: extra.oldDeleted === true,
            oldReplaced: extra.oldReplaced === true,
            newOwned: extra.newOwned === true,
            data: extra.newOwned ? (extra.data ?? null) : null,
            expectedData: extra.expectedData ?? null,
            listRefreshFailed: extra.listRefreshFailed === true,
            bindingFailed: extra.bindingFailed === true,
            unknown: extra.unknown === true,
            complete: typeof extra.complete === 'function' ? extra.complete : null,
            stages: { ...stages, ...(extra.stages || {}) },
            pending: extra.pending || [],
        });
        const success = (data, extra = {}) => ({
            ok: true,
            stage: 'renamed',
            error: '',
            oldExists: false,
            newExists: true,
            oldDeleted: true,
            oldReplaced: false,
            newOwned: true,
            data,
            expectedData: null,
            listRefreshFailed: extra.listRefreshFailed === true,
            bindingFailed: false,
            unknown: false,
            complete: null,
            stages: { ...stages, ...(extra.stages || {}) },
            pending: extra.pending || [],
        });
        if (!oldName || !newName) return report('read-old', '世界书名不能为空', false, false);
        if (oldName === newName) return report('read-old', '新旧名称相同', true, true);
        const originalContext = getContext();
        const originalAvatar = originalContext.characters?.[originalContext.characterId]?.avatar;
        const originalChat = originalContext.chatId;
        const originalChatMetadata = originalContext.chatMetadata;
        const opts = options && typeof options === 'object' ? options : {};
        const hasConfirmed = Object.hasOwn(opts, 'baseline');
        const valid = typeof opts.valid === 'function' ? opts.valid : null;
        // 正常完成与待核对恢复共用同一套绑定/布局迁移：只改仍指旧名的原绑定，不覆盖用户的新选择。
        const finishBindingsAndLayout = async (scope = null) => {
            let bindingError = null;
            try {
                const scoped = (key, fallback) => (scope && Object.hasOwn(scope, key) ? scope[key] : fallback);
                const scopeChatEligible = !scope
                    || (scope.chatId === originalChat && scope.chatMetadata === originalChatMetadata);
                const context = getContext();
                const currentAvatar = scoped('avatar', originalContext.characters?.[originalContext.characterId]?.avatar);
                const originalPrimary = originalContext.characters?.[originalContext.characterId]?.data?.extensions?.world;
                if (originalAvatar && currentAvatar === originalAvatar && originalPrimary === oldName) {
                    await charUpdatePrimaryWorld(newName, originalAvatar);
                }

                // 角色绑定迁移可能等待；之后的所有修改与保存都用实时上下文重新判定，不拿旧 scope 覆盖新聊天。
                let liveContext = getContext();
                // Migrate auxiliary bindings globally (all characters), only entries still pointing to oldName.
                const charLore = world_info.charLore || [];
                let auxModified = false;
                for (const entry of charLore) {
                    if (!Array.isArray(entry.extraBooks)) continue;
                    const next = entry.extraBooks.map(name => (name === oldName ? newName : name));
                    if (next.some((name, index) => name !== entry.extraBooks[index])) {
                        entry.extraBooks = next;
                        auxModified = true;
                    }
                }
                if (auxModified) {
                    world_info.charLore = charLore;
                    liveContext = getContext();
                    liveContext.saveSettingsDebounced();
                }

                // Migrate global bindings only where the user still selected oldName; new choices stay untouched.
                const globalBindings = selected_world_info || [];
                let globalModified = false;
                for (let index = 0; index < globalBindings.length; index += 1) {
                    if (globalBindings[index] === oldName) {
                        globalBindings[index] = newName;
                        globalModified = true;
                    }
                }
                if (globalModified) {
                    world_info.globalSelect = globalBindings;
                    liveContext = getContext();
                    liveContext.saveSettingsDebounced();
                }

                // 只迁移仍属于原聊天、原元数据对象且仍指旧名的绑定；等待期间切换后保留当前选择。
                liveContext = getContext();
                if (scopeChatEligible && liveContext.chatId === originalChat
                    && liveContext.chatMetadata === originalChatMetadata
                    && liveContext.chatMetadata?.world_info === oldName) {
                    liveContext.chatMetadata.world_info = newName;
                    liveContext.saveMetadataDebounced();
                    stages.chat = 'migrated';
                } else if (scopeChatEligible && originalChatMetadata?.world_info === oldName) {
                    stages.chat = 'pending';
                } else {
                    stages.chat = 'left-as-changed';
                }

                // Migrate cache entry to new name, if present
                if (STATE.boundBooksCache && STATE.boundBooksCache.data?.[oldName]) {
                    STATE.boundBooksCache.data[newName] = STATE.boundBooksCache.data[oldName];
                    delete STATE.boundBooksCache.data[oldName];
                }
                stages.binding = 'ok';
                try {
                    const [{ relinkLayoutBook }, { persistLayoutRelink }] = await Promise.all([
                        import('./layout-store.js'), import('./layout-runtime.js'),
                    ]);
                    await persistLayoutRelink(settings => relinkLayoutBook(settings, oldName, newName, data));
                    stages.layout = 'ok';
                } catch {
                    stages.layout = 'uncertain';
                    logger.warn('世界书已重命名，但布局身份重新关联未确认');
                }
            } catch (error) {
                bindingError = String(error?.message || error);
                stages.binding = 'failed';
                logger.error('Rename failed at binding:', error);
            }
            return { bindingError, chatPending: stages.chat === 'pending' };
        };
        const completeRecovery = async (scope = null) => {
            let listRefreshError = null;
            try {
                await getContext().updateWorldInfoList();
                stages.listRefresh = 'ok';
            } catch (error) {
                listRefreshError = String(error?.message || error);
                stages.listRefresh = 'failed';
            }
            const binding = await finishBindingsAndLayout(scope);
            const bindingError = binding.bindingError;
            const pending = [];
            if (listRefreshError) pending.push('list-refresh');
            if (bindingError) pending.push('binding');
            if (stages.layout === 'uncertain') pending.push('layout');
            if (binding.chatPending) pending.push('chat-binding');
            return {
                ok: !listRefreshError && !bindingError,
                listRefreshError, bindingError,
                listRefreshFailed: !!listRefreshError,
                bindingFailed: !!bindingError,
                chatBindingPending: binding.chatPending,
                stages: { ...stages },
                pending,
            };
        };
        // 动态导入提前完成，避免写前最后一次复核与首次写入之间再插一段模块加载。
        const { saveBookChecked } = await import('./worldbook-regex.js');
        let data;
        try {
            if (hasConfirmed) {
                if (!opts.baseline || typeof opts.baseline !== 'object' || Array.isArray(opts.baseline)) {
                    return report('read-old', '确认的旧书版本无效', true, false);
                }
                // 调用方确认过的版本是唯一基线；API 自己的读取只做复核，不能拿替换后的旧书当新基线。
                data = opts.baseline;
            } else {
                data = await readBookFromDisk(oldName, { syncCache: false });
            }
        } catch (error) {
            return report('read-old', error, true, false);
        }
        if (!data) return report('read-old', '旧世界书不存在', false, false);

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
            // 紧贴写新前复核：旧书仍是已确认版本、目标名仍明确缺失、发起页仍有效；任一失败都不写不删。
            let oldBeforeWrite = null;
            try {
                oldBeforeWrite = await readBookFromDisk(oldName, { syncCache: false });
            } catch (error) {
                return report('read-old', '写前复核旧书失败：' + String(error?.message || error), true, false);
            }
            if (!oldBeforeWrite) return report('read-old', '旧世界书不存在', false, false);
            if (stableStringify(oldBeforeWrite) !== stableStringify(data)) {
                return report('old-changed', '旧世界书在写入前被修改或替换，未写入新书', true, false);
            }
            let targetBeforeWrite = null;
            try {
                targetBeforeWrite = await readBookFromDisk(newName, { syncCache: false });
            } catch (error) {
                return report('target-check', '写前复核目标名称失败：' + String(error?.message || error), true, false);
            }
            if (targetBeforeWrite) return report('target-exists', '目标名称已存在', true, true);
            if (valid && !valid()) return report('changed', '页面或上下文已切换，重命名取消', true, false);
            let verification = null;
            try {
                // 锁内只写文件与核对；发布缓存/通知由 Actions 在锁外完成。
                await saveBookChecked(newName, data, { verify: false, publish: false });
            } catch (error) {
                logger.error('Rename failed at write-new:', error);
                // 明确失败（HTTP 非 2xx / 本地未发送）不得认领，即使别的页面恰好复制了同内容的新名。
                // 只有真正结果未知（断线/超时/回包丢失）才只读复核，内容匹配才认领为本操作生成的新副本。
                const failureStatus = error?.status;
                const explicitFailure = failureStatus === 'failed' || failureStatus === 'not-sent'
                    || (failureStatus == null && (/HTTP\s+\d{3}/.test(String(error?.message || error))
                        || /写入参数无效/.test(String(error?.message || error))));
                let observedExists = null;
                let unclaimedShell = false;
                try {
                    // 结构化读回保留 emptyShell：名单确认存在但 GET 只回空壳时，无法证明这份空书是本操作写入的副本
                    // （另一页可能刚好先建了同名空书），不能当 verified-after-unknown，更不能据此删旧、迁移绑定或通知成功。
                    const observed = await readBookFromDiskResult(newName, { syncCache: false });
                    if (observed.status === 'ok') {
                        observedExists = true;
                        if (observed.emptyShell === true) {
                            stages.writeNew = 'unknown';
                            if (!explicitFailure) unclaimedShell = true;
                        } else if (!explicitFailure && stableStringify(observed.data) === stableStringify(data)) {
                            verification = observed.data;
                            stages.writeNew = 'verified-after-unknown';
                        }
                    } else if (observed.status === 'missing') {
                        observedExists = false;
                    } else {
                        stages.writeNew = 'unknown';
                    }
                } catch {
                    stages.writeNew = 'unknown';
                }
                if (!verification) {
                    stages.writeNew = explicitFailure
                        ? 'failed'
                        : (stages.writeNew === 'unknown' ? 'unknown' : 'failed');
                    return report('write-new', unclaimedShell
                        ? '写新结果未知，且新名只读到与缺书占位相同的空壳，无法确认是本次写入，未认领'
                        : error, true, observedExists, {
                        stages: { writeNew: stages.writeNew },
                        expectedData: data,
                    });
                }
            }
            // 写新并读回核对：不一致就保留旧书，不能把未核对数据当成新实例发布
            if (!verification) {
                try {
                    verification = await readBookFromDisk(newName, { syncCache: false });
                } catch (error) {
                    stages.writeNew = 'unknown';
                    return report('verify-new', error, true, null, { stages: { writeNew: 'unknown' }, expectedData: data });
                }
                if (!verification) {
                    stages.writeNew = 'failed';
                    return report('verify-new', '新书写入后读取不到，已保留原书', true, false, { stages: { writeNew: 'failed' } });
                }
                if (stableStringify(verification) !== stableStringify(data)) {
                    stages.writeNew = 'mismatch';
                    return report('verify-new', '新书未通过读回核对，已保留原书', true, true, { stages: { writeNew: 'mismatch' } });
                }
                stages.writeNew = 'ok';
            }
            data = verification;
            const newOwned = true;
            // 删旧前复核旧书：旧书已被外部改过或不存在就不删，保留两份并报告
            let oldCheck = null;
            try {
                oldCheck = await readBookFromDisk(oldName, { syncCache: false });
            } catch (error) {
                return report('delete-old', '删旧前复核失败：' + String(error?.message || error), true, true, {
                    newOwned, data, stages: { writeNew: stages.writeNew },
                });
            }
            if (!oldCheck) {
                return report('delete-old', '旧书已不存在，未删除', false, true, {
                    newOwned, data, oldDeleted: true, stages: { writeNew: stages.writeNew, deleteOld: 'missing' },
                });
            }
            if (stableStringify(oldCheck) !== stableStringify(data)) {
                return report('delete-old', '旧书在重命名期间被修改，未删除', true, true, {
                    newOwned, data, stages: { writeNew: stages.writeNew },
                });
            }
            // 旧书复核之后、真正删旧之前再确认新副本仍在且仍是写入的那份，失败保留旧书与副本。
            let newBeforeDelete = null;
            try {
                newBeforeDelete = await readBookFromDisk(newName, { syncCache: false });
            } catch (error) {
                return report('delete-old', '删旧前复核新书失败：' + String(error?.message || error), true, true, {
                    newOwned, data, stages: { writeNew: stages.writeNew },
                });
            }
            if (!newBeforeDelete || stableStringify(newBeforeDelete) !== stableStringify(data)) {
                return report('delete-old', '新书在删旧前被修改或删除，未删除旧书', true, !!newBeforeDelete, {
                    stages: { writeNew: stages.writeNew },
                });
            }
            let deleteOutcome = null;
            let deleteThrown = null;
            try {
                deleteOutcome = await this.deleteWorldbook(oldName, { structured: true });
            } catch (error) {
                deleteThrown = error;
            }
            let fileDeleted = false;
            let unknownDelete = false;
            let deleteError = null;
            let listRefreshError = null;
            if (deleteThrown) {
                deleteError = String(deleteThrown?.message || deleteThrown);
                if (/HTTP\s+\d{3}/.test(deleteError)) {
                    stages.deleteOld = 'failed';
                    return report('delete-old', deleteError, true, true, {
                        newOwned, data, stages: { writeNew: stages.writeNew, deleteOld: 'failed' }, pending: ['delete-old'],
                    });
                }
                unknownDelete = true;
            } else if (deleteOutcome && typeof deleteOutcome === 'object') {
                if (deleteOutcome.fileDeleted === true) {
                    fileDeleted = true;
                    listRefreshError = deleteOutcome.listRefreshError || null;
                } else if (deleteOutcome.ok === true) {
                    fileDeleted = true;
                } else if (deleteOutcome.unknown === true || (deleteOutcome.stage === 'request' && deleteOutcome.httpStatus == null)) {
                    unknownDelete = true;
                    deleteError = String(deleteOutcome.error || '删除结果未确认');
                } else {
                    stages.deleteOld = 'failed';
                    deleteError = String(deleteOutcome.error || '删除旧书失败');
                    return report('delete-old', deleteError, true, true, {
                        newOwned, data, stages: { writeNew: stages.writeNew, deleteOld: 'failed' }, pending: ['delete-old'],
                    });
                }
            } else if (deleteOutcome === false) {
                unknownDelete = true;
                deleteError = '删除结果未确认';
            } else {
                // 兼容旧调用桩只返回 true/undefined 的成功语义。
                fileDeleted = true;
            }
            if (unknownDelete) {
                let oldState = null;
                let newState = null;
                try {
                    const value = await readBookFromDisk(oldName, { syncCache: false });
                    oldState = { status: value ? 'ok' : 'missing', data: value };
                } catch (error) {
                    oldState = { status: 'error', error: String(error?.message || error) };
                }
                try {
                    const value = await readBookFromDisk(newName, { syncCache: false });
                    newState = { status: value ? 'ok' : 'missing', data: value };
                } catch (error) {
                    newState = { status: 'error', error: String(error?.message || error) };
                }
                if (oldState.status === 'error' || newState.status === 'error') {
                    stages.deleteOld = 'unknown';
                    return report('delete-old-unknown', deleteError || '删除结果未确认，且复核读取失败', null, null, {
                        newOwned, data, unknown: true,
                        complete: completeRecovery,
                        stages: { writeNew: stages.writeNew, deleteOld: 'unknown', listRefresh: 'pending' },
                        pending: ['delete-old'],
                    });
                }
                if (oldState.status === 'ok') {
                    // 旧名仍在：只有内容仍是本操作前的原书，才算删除未生效；
                    // 若已被删后重建（内容不同），必须作废旧实例，不能让旧凭据写进重建的同名书。
                    const oldStillOriginal = stableStringify(oldState.data) === stableStringify(data);
                    const newStillOurs = newState.status === 'ok' && stableStringify(newState.data) === stableStringify(data);
                    stages.deleteOld = oldStillOriginal ? 'not-deleted' : 'replaced';
                    return report('delete-old', oldStillOriginal ? (deleteError || '旧书仍在，未删除') : '旧名已被删除并由其他内容重建，旧实例作废', true, newState.status === 'ok', {
                        newOwned: newStillOurs, data, oldDeleted: false, oldReplaced: !oldStillOriginal,
                        stages: { writeNew: stages.writeNew, deleteOld: stages.deleteOld },
                        pending: oldStillOriginal ? ['delete-old'] : [],
                    });
                }
                fileDeleted = true;
                const newStillOurs = newState.status === 'ok' && stableStringify(newState.data) === stableStringify(data);
                if (!newStillOurs) {
                    stages.deleteOld = 'deleted';
                    return report('delete-old', '旧书已删除，但新书副本缺失或内容已变化', false, newState.status === 'ok', {
                        oldDeleted: true, stages: { writeNew: stages.writeNew, deleteOld: 'deleted' }, pending: ['new-copy'],
                    });
                }
                // 读到旧名明确缺失且新副本仍匹配：补做回包丢失跳过的缓存清理与书单刷新。
                forgetBook(oldName);
                invalidateBoundBooksCache();
                try {
                    await getContext().updateWorldInfoList();
                    stages.listRefresh = 'ok';
                } catch (error) {
                    listRefreshError = String(error?.message || error);
                    stages.listRefresh = 'failed';
                }
            }
            if (fileDeleted) {
                stages.deleteOld = 'deleted';
                if (!listRefreshError && stages.listRefresh === 'not-attempted') stages.listRefresh = 'ok';
                if (listRefreshError) stages.listRefresh = 'failed';
            }

            // 绑定迁移与布局联动：与文件删除/书单刷新分开记录，失败不否认已确认的文件结果。
            const binding = await finishBindingsAndLayout();
            const bindingError = binding.bindingError;
            const pending = [];
            if (listRefreshError) pending.push('list-refresh');
            if (bindingError) pending.push('binding');
            if (binding.chatPending) pending.push('chat-binding');
            if (bindingError || listRefreshError || binding.chatPending) {
                const message = bindingError || (binding.chatPending ? '聊天绑定在等待期间已切换，待核对' : '') || listRefreshError;
                return report(bindingError || binding.chatPending ? 'binding' : 'list-refresh', message, false, true, {
                    newOwned: true, data, oldDeleted: true,
                    listRefreshFailed: !!listRefreshError, bindingFailed: !!bindingError || binding.chatPending,
                    stages, pending,
                });
            }
            if (stages.layout === 'uncertain') pending.push('layout');
            return success(data, { listRefreshFailed: false, stages, pending });
        } finally {
            loader.remove();
        }
    }
};
