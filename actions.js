// actions.js

import { getContext } from '../../../extensions.js';
import { event_types, eventSource } from '../../../../script.js';
import { getCharaFilename } from '../../../utils.js';
import { CONFIG, STATE, THEME_KEY } from './state.js';
import { API, setCharBindings, charSetAuxWorlds } from './api.js';
import { UI } from './ui.js';
import { logger } from './logger.js';
import { EntryWrites } from './worldbook-write-guard.js';
import { TokenStats } from './worldbook-tokens.js';
import { BUNDLE_KEY, importWorldbook, readBundle, writeBundle } from './worldbook-regex-core.js';
import { confirmBookUpdate, pickUpdateBook, requestRegexSync, saveBookChecked, updateBook } from './worldbook-regex.js';

import { applyKelaodeTheme, resolveKelaodeTheme } from './worldbook-theme.js';

// 加载意图序号：每次 loadBook 在第一个 await 之前就登记，晚到的回包据此丢弃。
let loadIntentSeq = 0;

// 已合法发出、还在防抖里的那一次保存：登记当时的书和列表，切书也照写回去。
let pendingEntryWrite = null;

export const Actions = {
    async flushPendingSave() {
        if (!STATE.debouncer) return;
        clearTimeout(STATE.debouncer);
        STATE.debouncer = null;
        const pending = pendingEntryWrite;
        pendingEntryWrite = null;
        // 存到条目实际所属的那本书，不受此刻正在加载的新书影响
        const targetBook = pending?.book || STATE.entriesBookName || STATE.currentBookName;
        const targetEntries = pending?.entries || STATE.entries;
        if (targetBook && Array.isArray(targetEntries)) {
            await API.saveBookEntries(targetBook, targetEntries);
        }
    },

    /**
     * 写入凭据：必须是当前已验证的列表，且这次加载意图没有被覆盖。
     * token 传入时还要复核「同一个版本」——弹窗排队期间书被换掉就作废。
     */
    verifiedEntryTarget(origin, token = null) {
        const owned = token ? (EntryWrites.stillOwned(token) ? token : null) : EntryWrites.capture();
        const valid = !!owned && owned.entries === STATE.entries && this.canEditEntries();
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
     * 落盘前再核一次所有权：排序、批量这类稍后才写盘的入口都在这里收口。
     */
    async saveEntriesSnapshot(target, origin) {
        if (!EntryWrites.stillOwned(target) || target.entries !== STATE.entries) {
            this.rejectEntryWrite(origin);
            return false;
        }
        await API.saveBookEntries(target.book, target.entries);
        return true;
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
            if (STATE.editLock) {
                // 编辑锁开启中：先记下有更新待应用，暂不刷新/重排，避免打断正在编辑的输入框
                STATE.pendingReload = true;
                return;
            }
            this.loadBook(name);
        });
        es.on(et.CHAT_CHANGED, () => {
            if (document.getElementById(CONFIG.id)) {
                // 换聊天：身份变了就作废旧代次的统计
                TokenStats.beginLoad(this.tokenIdentity());
                this.refreshAllContext();
            }
        });
        es.on(et.CHARACTER_SELECTED, () => {
            setTimeout(() => {
                if (document.getElementById(CONFIG.id)) {
                    TokenStats.beginLoad(this.tokenIdentity());
                    this.refreshAllContext();
                }
            }, 100);
        });
        es.on(et.CHARACTER_EDITED, () => { if (document.getElementById(CONFIG.id)) this.refreshAllContext(); });

        STATE.isInitialized = true;
        await this.refreshAllContext();
        logger.info("Initialization complete.");
    },

    /**
     * 在第一个 await 之前登记加载意图：谁要加载哪本书、属于哪个角色/群/聊天、哪个面板。
     */
    beginLoadIntent(name) {
        const context = getContext();
        loadIntentSeq += 1;
        const intent = {
            id: loadIntentSeq,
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
     * 这次意图还算不算数：序号没被覆盖、面板还活着、角色/群/聊天没换。
     */
    intentIsCurrent(intent) {
        if (!intent || intent.id !== STATE.loadIntentId) return false;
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
        // 第一个 await 之前先登记意图：之后每次回包都要复核自己还算不算数
        const intent = this.beginLoadIntent(name);
        // 换书即收回旧列表的写权：加载期间的编辑、排序、批量都落不到新书上
        EntryWrites.beginLoad(name);
        await this.flushPendingSave();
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
            const loadedEntries = await API.loadBook(name);
            // 回包后复核：ABA、换角色、关面板都会让这次意图失效
            if (!this.intentIsCurrent(intent)) {
                this.dropLoadIntent(intent);
                return;
            }

            STATE.entries = loadedEntries;
            STATE.entriesBookName = name;
            STATE.entriesIntentId = intent.id;
            STATE.entries.sort((a, b) => {
                const scoreA = this.getEntrySortScore(a);
                const scoreB = this.getEntrySortScore(b);
                if (scoreA !== scoreB) return scoreB - scoreA;
                return (a.order ?? 0) - (b.order ?? 0) || a.uid - b.uid;
            });

            // 加载期间换过模型/分词器的话，代次已经被作废；这里按读回的列表补一代，
            // 不让统计停在空的 0/12
            if (!TokenStats.activeLoad()) {
                TokenStats.beginLoad(this.tokenIdentity(intent), { force: true });
            }

            // 读回的这个列表现在才获得写权：其余入口都拿不到这份凭据
            EntryWrites.finishLoad(name, STATE.entries);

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

    updateEntry(uid, updater) {
        // 过期列表不能成为编辑来源：它可能已经被更新的加载覆盖
        const target = this.verifiedEntryTarget('entry-edit');
        if (!target) {
            // 输入框里可能已经打上新字，但这份列表不是当前书的：静默拒绝，不排保存
            this.rejectEntryWrite('entry-edit', { silent: true });
            return false;
        }
        const entry = target.entries.find(e => e.uid === uid);
        if (!entry) return false;

        updater(entry);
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

        if (STATE.debouncer) clearTimeout(STATE.debouncer);
        // 记下这次编辑所属的书和列表：之后切书也照这份写回去，不跟着新书走
        pendingEntryWrite = { book: target.book, entries: target.entries };

        STATE.debouncer = setTimeout(() => {
            STATE.debouncer = null;
            const write = pendingEntryWrite;
            pendingEntryWrite = null;
            if (write?.book && Array.isArray(write.entries)) {
                API.saveBookEntries(write.book, write.entries);
            }
        }, 1500); // 延长防抖以减少 I/O
        return true;
    },

    async addNewEntry() {
        const target = this.verifiedEntryTarget('create-entry');
        if (!target) {
            this.rejectEntryWrite('create-entry');
            return false;
        }
        const entries = target.entries;
        const maxUid = entries.reduce((max, e) => Math.max(max, Number(e.uid) || 0), -1);
        const newUid = maxUid + 1;

        const newEntry = {
            uid: newUid,
            comment: '新建条目', disable: false, content: '',
            constant: true, key: [], order: 0, position: 0, depth: 4, probability: 100, selective: true
        };
        await API.createEntry(target.book, [newEntry]);
        // 写入期间被换书的话，不把用户拽回原来的书
        if (EntryWrites.stillOwned(target)) await this.loadBook(target.book);
        return true;
    },

    async deleteEntry(uid) {
        if (!confirm("确定要删除此条目吗？")) return false;
        const target = this.verifiedEntryTarget('delete-entry');
        if (!target) {
            this.rejectEntryWrite('delete-entry');
            return false;
        }
        await API.deleteEntries(target.book, [uid]);
        if (EntryWrites.stillOwned(target)) await this.loadBook(target.book);
        return true;
    },

    async duplicateEntry(uid) {
        const target = this.verifiedEntryTarget('duplicate-entry');
        if (!target) {
            this.rejectEntryWrite('duplicate-entry');
            return false;
        }
        const original = target.entries.find(e => e.uid === uid);
        if (!original) return false;

        const maxUid = target.entries.reduce((max, e) => Math.max(max, Number(e.uid) || 0), -1);
        const newUid = maxUid + 1;

        const copy = structuredClone(original);
        copy.uid = newUid;
        copy.comment = `${original.comment || '条目'} (副本)`;

        await API.createEntry(target.book, [copy]);
        if (EntryWrites.stillOwned(target)) {
            await this.loadBook(target.book);
            toastr.success("已复制条目");
        }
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
        this.sortEntries(target.entries);
        UI.renderList();
        const saved = await this.saveEntriesSnapshot(target, 'sort-by-priority');
        if (saved) toastr.success(`已重新按上下文逻辑重排`);
        return saved;
    },

    /**
     * 分组排序弹窗的保存：order 已经在拖拽时改好，这里只做一次重排后的落盘。
     * token 是打开弹窗时取到的凭据，书被换掉就作废。
     */
    async saveEntryOrder(token) {
        const target = this.verifiedEntryTarget('sort-modal-save', token);
        if (!target) {
            this.rejectEntryWrite('sort-modal-save');
            return false;
        }
        this.sortEntries(target.entries);
        UI.renderList();
        return this.saveEntriesSnapshot(target, 'sort-modal-save');
    },

    async batchSetExcludeRecursion(uids, value = true, token = null) {
        const target = this.verifiedEntryTarget('batch-exclude-recursion', token);
        if (!target) {
            this.rejectEntryWrite('batch-exclude-recursion');
            throw new Error('这份列表已不是当前世界书的，未写入');
        }
        let modified = false;
        target.entries.forEach(entry => {
            if (uids.includes(entry.uid) && entry.excludeRecursion !== value) {
                entry.excludeRecursion = value;
                modified = true;
            }
        });
        if (!modified) return false;
        const saved = await this.saveEntriesSnapshot(target, 'batch-exclude-recursion');
        if (!saved) throw new Error('这份列表已不是当前世界书的，未写入');
        UI.renderGlobalStats();
        uids.forEach(uid => UI.updateCardStatus(uid));
        return true;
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
        const [item] = entries.splice(fromIndex, 1);
        entries.splice(toIndex, 0, item);
        UI.renderList();
        return this.saveEntriesSnapshot(target, 'drag-reorder');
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

    async deleteBookDirectly(bookName) {
        if (!confirm(`确定要永久删除世界书 "${bookName}" 吗？`)) return;
        try {
            if (STATE.currentBookName === bookName && STATE.debouncer) {
                clearTimeout(STATE.debouncer);
                STATE.debouncer = null;
            }
            await API.deleteWorldbook(bookName);
            // 删除对应的元数据条目
            if (STATE.metadata[bookName]) {
                delete STATE.metadata[bookName];
                await API.saveMetadata(STATE.metadata);
            }
            if (STATE.currentBookName === bookName) {
                STATE.currentBookName = null;
                STATE.entries = [];
                STATE.entriesBookName = null;
                STATE.entriesIntentId = null;
                pendingEntryWrite = null;
                EntryWrites.invalidate();
                TokenStats.cancelLoad();
            }
            await this.refreshAllContext();
            STATE.isManageDirty = true;
            UI.renderManageView();
        } catch (e) { toastr.error("删除失败: " + e.message); }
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
        try {
            const content = importWorldbook(JSON.parse(await file.text()));
            const name = target ?? prompt('请输入导入后的世界书名称:', file.name.replace(/\.(json|wb)$/i, ''));
            if (!name) return;
            if (target || (await API.getAllBookNames()).includes(name)) {
                const { confirmed, updateRegex } = await confirmBookUpdate(
                    name, file.name, Object.hasOwn(content.extensions || {}, BUNDLE_KEY));
                if (!confirmed) return;
                await this.flushPendingSave();
                await updateBook(name, existing => {
                    const updated = { ...existing, entries: content.entries };
                    return updateRegex ? writeBundle(updated, readBundle(content)) : updated;
                });
            } else {
                await this.flushPendingSave();
                await saveBookChecked(name, content);
                await getContext().updateWorldInfoList();
                requestRegexSync();
            }
            toastr.success(`${target ? '更新' : '导入'}成功: ${name}`);
            STATE.isManageDirty = true;
            await this.refreshAllContext();
            await this.loadBook(name);
        } catch (error) { toastr.error(`${target ? '更新' : '导入'}失败: ${error.message}`); }
    },

    async actionExport(includeRegex = false) {
        if (!STATE.currentBookName) return toastr.warning("请先选择一本世界书");
        try {
            await this.flushPendingSave();
            const exportData = structuredClone(await getContext().loadWorldInfo(STATE.currentBookName));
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
        if (STATE.allBookNames.includes(name)) return toastr.warning("该名称已存在");
        try {
            await API.createWorldbook(name);
            await this.refreshAllContext();
            await this.loadBook(name);
        } catch (e) { toastr.error("创建失败: " + e.message); }
    },

    async actionDelete() {
        if (!STATE.currentBookName) return;
        // 加载中按书级按钮删的是「刚选中的那本」，面板上还是上一本：先拒绝
        if (!EntryWrites.ownsBook(STATE.currentBookName)) {
            toastr.warning('世界书正在加载，完成后才能删除');
            return;
        }
        if (!confirm(`确定要永久删除世界书 "${STATE.currentBookName}" 吗？`)) return;
        try {
            if (STATE.debouncer) { clearTimeout(STATE.debouncer); STATE.debouncer = null; }
            pendingEntryWrite = null;
            EntryWrites.invalidate();
            await API.deleteWorldbook(STATE.currentBookName);
            STATE.currentBookName = null;
            STATE.entries = [];
            STATE.entriesBookName = null;
            STATE.entriesIntentId = null;
            TokenStats.cancelLoad();
            await this.refreshAllContext();
            await this.init();
        } catch (e) { toastr.error("删除失败: " + e.message); }
    },

    async actionRename() {
        if (!STATE.currentBookName) return;
        if (!EntryWrites.ownsBook(STATE.currentBookName)) {
            toastr.warning('世界书正在加载，完成后才能重命名');
            return;
        }
        const newName = prompt("重命名世界书为:", STATE.currentBookName);
        if (!newName || newName === STATE.currentBookName) return;
        if (STATE.allBookNames.includes(newName)) return toastr.warning("目标名称已存在");

        try {
            await this.flushPendingSave();
            await API.renameWorldbook(STATE.currentBookName, newName);
            EntryWrites.invalidate();
            await this.refreshAllContext();
            await this.loadBook(newName);
        } catch (e) { toastr.error("重命名失败: " + e.message); }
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
                     await API.deleteWorldbook(bookName);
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