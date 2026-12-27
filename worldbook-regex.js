import { getContext, extension_settings } from '../../../extensions.js';
import { eventSource, event_types, updateMessageBlock } from '../../../../script.js';
import { worldInfoCache, world_names } from '../../../world-info.js';
import { power_user } from '../../../power-user.js';
import { SCRIPT_TYPES, getScriptsByType, saveScriptsByType, getCurrentPresetAPI, getCurrentPresetName } from '../../regex/engine.js';
import { API } from './api.js';
import { readBookFromDiskResult, writeBookChecked } from './worldbook-io.js';
import { STATE } from './state.js';
import { regexWorldbookNames } from './worldbook-chat.js';
import { OWNER_KEY, readBundle, writeBundle, normalizeRegex, parseRegexImport, isManaged, runtimeCopies, replaceManaged, createRegexId } from './worldbook-regex-core.js';
import { withWorldbookWriteLock } from './worldbook-write-queue.js';
import { captureBookDialog, prepareBookForEdit, bookTicketCurrent, updateBook as updateSharedBook } from './worldbook-shared-write.js';

let revision = 0;
let timer;
const ENABLED_KEY = 'kelaode_worldbook_regex_enabled';
let initialized = false;
let appliedChatId;
let appliedMetadata;
let groups = new Map();
let observer;
let renderPending = false;
let nativeSignature = '';
let appliedSignature = '';
let chatNeedsRender = true;
const expandedBooks = new Set();

function report(error) {
    console.error('[世界书正则]', error);
    toastr.error(error.message, '世界书正则');
}

function ruleView(rule) {
    return { id: rule.id, snapshot: JSON.stringify(rule) };
}

function matchedRule(rules, target, label = '这条正则') {
    const matches = rules.filter(rule => rule?.id === target?.id);
    if (matches.length !== 1 || JSON.stringify(matches[0]) !== target.snapshot) {
        throw new Error(`${label}已在别处被修改或删除，请重新打开`);
    }
    return matches[0];
}

function matchedNeighbor(rules, ruleTarget, neighborTarget) {
    const current = matchedRule(rules, ruleTarget);
    const neighbor = matchedRule(rules, neighborTarget, '相邻正则');
    if (rules.indexOf(current) !== rules.indexOf(neighbor) + 1) {
        throw new Error('相邻正则已变化，请重新打开');
    }
    return [current, neighbor];
}

function newRuleTarget(rule) {
    return { id: rule.id, snapshot: JSON.stringify(rule) };
}

function assertNewRulesAbsent(rules, targets) {
    const existing = new Set(rules.map(rule => rule.id));
    if (targets.some(target => existing.has(target.id))) {
        throw new Error('正则 ID 已存在，请重新打开');
    }
}

export async function getBoundWorldbooks() {
    const [global, character, chat] = await Promise.all([API.getGlobalBindings(), API.getCharBindings(), API.getChatBinding()]);
    return [...new Set([...global, character.primary, ...character.additional, chat, power_user.persona_description_lorebook].filter(Boolean))];
}

function clearCopies() {
    extension_settings.regex = replaceManaged(extension_settings.regex || [], []);
    groups = new Map();
    queuePanel();
}

export function getWorldbookRegexStatus(name) {
    if (extension_settings[ENABLED_KEY] === false) return 'off';
    const rules = groups.get(name);
    if (!rules?.length) return 'none';
    return rules.some(rule => !rule.disabled) ? 'on' : 'off';
}

export async function synchronize() {
    const token = ++revision;
    const context = getContext();
    const { chatId, chatMetadata } = context;
    if (chatId !== appliedChatId || chatMetadata !== appliedMetadata) clearCopies();
    const names = extension_settings[ENABLED_KEY] === false ? []
        : regexWorldbookNames(await getBoundWorldbooks(), chatMetadata, world_names);
    if (token !== revision) return;
    const allowed = new Set(names);
    // Retain existing filters for books that still apply while refreshing them.
    // Drop deselected owners immediately, including on a later fetch failure.
    extension_settings.regex = extension_settings.regex?.filter(script => !isManaged(script)
        || allowed.has(script?.[OWNER_KEY]?.book)) ?? [];
    groups = new Map([...groups].filter(([name]) => allowed.has(name)));
    queuePanel();
    const next = new Map();
    const copies = [];
    let unavailable = 0;
    for (const name of names) {
        try {
            const book = await context.loadWorldInfo(name);
            if (token !== revision) return;
            if (!book) throw new Error('missing book');
            const scripts = readBundle(book);
            if (scripts.length) {
                next.set(name, scripts);
                copies.push(...runtimeCopies(name, scripts));
            }
        } catch {
            if (token !== revision) return;
            unavailable++;
            // A single failing book must not suppress already-applied filters or
            // prevent healthy books after it from installing their send filters.
            if (groups.has(name)) next.set(name, groups.get(name));
            copies.push(...extension_settings.regex.filter(rule => isManaged(rule)
                && rule?.[OWNER_KEY]?.book === name));
        }
    }
    const current = getContext();
    if (token !== revision || current.chatId !== chatId || current.chatMetadata !== chatMetadata) return;
    appliedChatId = chatId;
    appliedMetadata = chatMetadata;
    // Preserve edits by other plugins that occurred while the books were loading.
    extension_settings.regex = replaceManaged(extension_settings.regex || [], copies);
    groups = next;
    queuePanel();
    const signature = JSON.stringify(copies);
    if (chatNeedsRender || signature !== appliedSignature) {
        chatNeedsRender = false;
        appliedSignature = signature;
        const chat = getContext().chat || [];
        // Reformat visible messages without reloading the chat or changing saved text.
        for (const row of document.querySelectorAll('#chat .mes[mesid]')) {
            const index = Number(row.getAttribute('mesid'));
            if (chat[index] && !row.querySelector('.edit_textarea')) updateMessageBlock(index, chat[index]);
        }
    }
    if (unavailable) throw new Error(`无法读取 ${unavailable} 本世界书的配套正则`);
}

export function requestRegexSync() {
    ++revision;
    const context = getContext();
    if (context.chatId !== appliedChatId || context.chatMetadata !== appliedMetadata
        || extension_settings[ENABLED_KEY] === false) clearCopies();
    clearTimeout(timer);
    timer = setTimeout(() => synchronize().catch(report), 60);
}

function element(tag, text, cls) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (cls) node.className = cls;
    return node;
}
function button(text, action) {
    const node = element('button', text, 'menu_button');
    node.type = 'button';
    node.onclick = () => Promise.resolve().then(action).catch(report);
    return node;
}

function queuePanel() {
    if (renderPending) return;
    renderPending = true;
    queueMicrotask(() => { renderPending = false; renderNativePanel(); });
}

function renderNativePanel() {
    const container = document.getElementById('regex_container');
    if (!container) return;
    const drawer = container.querySelector('.regex_settings > .inline-drawer > .inline-drawer-content')
        || document.getElementById('saved_regex_scripts')?.closest('.inline-drawer-content');
    if (!drawer) return;
    // Keep original rows in place so native sortable indexes are not changed.
    const saved = document.getElementById('saved_regex_scripts');
    if (saved) for (const row of saved.children) {
        if (row.id?.startsWith('kelaode-wbr:')) row.classList.add('wbr-managed-row');
    }
    let panel = document.getElementById('wbr-native-panel');
    const signature = JSON.stringify([extension_settings[ENABLED_KEY] !== false, [...groups]]);
    if (panel && panel.parentElement !== drawer) drawer.append(panel);
    if (panel && signature === nativeSignature) return;
    nativeSignature = signature;
    if (!panel) {
        panel = element('details', undefined, 'wbr-native');
        panel.id = 'wbr-native-panel';
        drawer.append(panel);
    }
    panel.replaceChildren(element('summary', '世界书正则'));
    const enabledLabel = element('label', undefined, 'wbr-check');
    const enabled = element('input');
    enabled.type = 'checkbox'; enabled.checked = extension_settings[ENABLED_KEY] !== false;
    enabled.onchange = async () => {
        enabled.disabled = true;
        extension_settings[ENABLED_KEY] = enabled.checked;
        try { await synchronize(); getContext().saveSettingsDebounced(); }
        catch (error) { report(error); }
        finally { enabled.disabled = false; }
    };
    enabledLabel.append(enabled, document.createTextNode('启用联动'));
    panel.append(enabledLabel);
    if (!groups.size) panel.append(element('div', '当前没有启用的配套正则', 'wbr-empty'));
    for (const [name, scripts] of groups) {
        const group = element('details', undefined, 'wbr-book-group');
        group.open = expandedBooks.has(name);
        group.ontoggle = () => { if (group.isConnected) { if (group.open) expandedBooks.add(name); else expandedBooks.delete(name); } };
        const summary = element('summary', `${name} · ${scripts.length}`);
        group.append(summary);
        for (const script of scripts) {
            const row = element('div', undefined, 'wbr-rule');
            const label = element('label');
            const toggle = element('input');
            toggle.type = 'checkbox';
            toggle.checked = !script.disabled;
            toggle.onchange = async () => {
                toggle.disabled = true;
                const target = ruleView(script);
                try {
                    const ticket = captureBookDialog('regex-toggle', name, { requireCurrentBook: false });
                    await mutateBook(name, rules => {
                        const current = matchedRule(rules, target);
                        return rules.map(rule => rule === current ? { ...rule, disabled: !toggle.checked } : rule);
                    }, { ticket });
                } catch (error) { toggle.checked = !toggle.checked; report(error); }
                finally { toggle.disabled = false; }
            };
            label.append(toggle, document.createTextNode(script.scriptName));
            row.append(label, button('编辑', () => openManager(name, script.id)));
            group.append(row);
        }
        panel.append(group);
    }
}

export { withWorldbookWriteLock };

export async function saveBookChecked(name, data, options = {}) {
    // 与世界书条目写入共用同一条受检出口：等原生接口返回、看状态、对齐缓存、回读核对
    return writeBookChecked(name, data, options);
}

// 快照、随机组、配套正则都走 Actions 的同一把队列与实例核对；
// 本模块只保留正则自己的规则/邻项校验与锁外同步，不再包第二把锁。
export function updateBook(name, update, options = {}) {
    return updateSharedBook(name, update, options);
}

function newOperationId() {
    return `regex-op-${createRegexId()}`;
}
// 同一次“生成新 ID 并绑定到世界书”的待核对记录：输入与目标相同则沿用原 ID，成功后移除。
const pendingBinds = new Map();

async function mutateBook(name, update, options = {}) {
    const updated = await updateBook(name, book => {
        const rules = readBundle(book);
        if (typeof options.validate === 'function') options.validate(rules, book);
        return writeBundle(book, update(rules, book));
    }, options);
    if (options.sync !== false) await synchronize().catch(report);
    return updated;
}

function dialog(title) {
    const node = element('dialog', undefined, 'wbr-dialog');
    const header = element('div', undefined, 'wbr-toolbar');
    header.append(element('strong', title), button('关闭', () => node.close()));
    node.append(header);
    document.body.append(node);
    node.addEventListener('close', () => node.remove(), { once: true });
    node.showModal();
    return node;
}

async function editRule(name, original, options = {}) {
    const rule = original || normalizeRegex({ scriptName: '新建正则', findRegex: '/待匹配内容/g', placement: [2], markdownOnly: true });
    const ticket = options.ticket || captureBookDialog('regex-edit', name, { requireCurrentBook: false });
    const existing = original ? ruleView(original) : null;
    const fresh = original ? null : newRuleTarget(rule);
    // 同一个弹窗里，同一份规范化提交内容共用一个逻辑操作号：内容没变的重试只读结清；
    // 改了稿就换新操作号重新保存，由回调把本窗上一稿替换成新稿（绝不覆盖别处的第三版）。
    let operationId = null;
    let lastAttempt = null;
    const ownDrafts = new Set();
    const modal = dialog(rule.scriptName);
    const form = element('form', undefined, 'wbr-form');
    const fields = {};
    for (const [key, label, multiline] of [['scriptName', '名称'], ['findRegex', '查找表达式'], ['replaceString', '替换内容', true]]) {
        const wrap = element('label', label);
        const input = element(multiline ? 'textarea' : 'input');
        input.value = rule[key];
        if (multiline) input.rows = 7;
        input.required = key !== 'replaceString';
        fields[key] = input;
        wrap.append(input);
        form.append(wrap);
    }
    const locations = element('fieldset');
    locations.append(element('legend', '作用位置'));
    const placement = [];
    for (const [value, title] of [[1, '用户输入'], [2, 'AI 输出'], [3, '快捷命令'], [5, '世界书'], [6, '推理']]) {
        const label = element('label', undefined, 'wbr-check');
        const input = element('input'); input.type = 'checkbox'; input.checked = rule.placement.includes(value);
        placement.push([value, input]); label.append(input, document.createTextNode(title)); locations.append(label);
    }
    form.append(locations);
    for (const [key, label] of [['markdownOnly', '显示时处理'], ['promptOnly', '发送时处理'], ['runOnEdit', '编辑后运行'], ['disabled', '停用']]) {
        const wrap = element('label', undefined, 'wbr-check');
        const input = element('input'); input.type = 'checkbox'; input.checked = !!rule[key]; fields[key] = input;
        wrap.append(input, document.createTextNode(label)); form.append(wrap);
    }
    const advanced = element('details'); advanced.append(element('summary', '高级设置'));
    const json = element('textarea'); json.rows = 7;
    json.value = JSON.stringify({ trimStrings: rule.trimStrings, substituteRegex: rule.substituteRegex, minDepth: rule.minDepth, maxDepth: rule.maxDepth }, null, 2);
    json.setAttribute('aria-label', '高级正则设置 JSON'); advanced.append(json); form.append(advanced);
    const save = element('button', '保存', 'menu_button'); save.type = 'submit'; form.append(save);
    let savedBook = null;
    form.onsubmit = async event => {
        event.preventDefault(); save.disabled = true;
        try {
            const extra = JSON.parse(json.value);
            const updated = normalizeRegex({ ...rule, trimStrings: extra.trimStrings, substituteRegex: extra.substituteRegex,
                minDepth: extra.minDepth, maxDepth: extra.maxDepth,
                ...Object.fromEntries(Object.entries(fields).map(([key, input]) => [key, input.type === 'checkbox' ? input.checked : input.value])),
                placement: placement.filter(([, input]) => input.checked).map(([value]) => value) });
            // 弹窗里提交过的稿子：按规范化后的完整规则内容比对（与盘面读到的规则同一口径）。
            const signature = JSON.stringify(normalizeRegex(updated));
            if (!lastAttempt || lastAttempt.signature !== signature) operationId = newOperationId();
            lastAttempt = { signature };
            ownDrafts.add(signature);
            // 本窗已提交过的稿子才允许被本窗后续稿替换；只在保存成功后留在 ownDrafts 里。
            const earlierDrafts = new Set(ownDrafts);
            earlierDrafts.delete(signature);
            savedBook = await mutateBook(name, rules => {
                const id = existing ? existing.id : fresh.id;
                const matches = rules.filter(item => item.id === id);
                const current = matches.length === 1 ? matches[0] : null;
                // 盘面这条规则就是本窗此前提交过的某一稿（已落盘但回读没读到、或本窗后续稿没写成功）
                const ourDraft = !!current && earlierDrafts.has(JSON.stringify(current));
                // 盘面已经就是这次要保存的内容（例如上一稿已落盘、本窗改回同一稿）：直接视为已保存，不再写。
                if (current && JSON.stringify(current) === signature) return rules;
                if (existing) {
                    if (matches.length === 1 && (JSON.stringify(current) === existing.snapshot || ourDraft)) {
                        return rules.map(item => item === current ? updated : item);
                    }
                    throw new Error('这条正则已在别处被修改或删除，请重新打开');
                }
                if (!matches.length) return [...rules, updated];
                if (ourDraft) return rules.map(item => item === current ? updated : item);
                throw new Error('正则 ID 已存在，请重新打开');
            }, { ticket, operationId });
            modal.close();
        } catch (error) { report(error); }
        finally { save.disabled = false; }
    };
    modal.append(form);
    return new Promise(resolve => modal.addEventListener('close', () => resolve({ savedBook }), { once: true }));
}

function picker(title) {
    const modal = dialog(title);
    modal.classList.add('wbr-picker');
    return modal;
}

function pickerFooter(action) {
    const footer = element('div', undefined, 'wbr-picker-footer');
    footer.append(action);
    return footer;
}

function sourceKey(type) {
    if (type === SCRIPT_TYPES.PRESET) return JSON.stringify([getCurrentPresetAPI(), getCurrentPresetName()]);
    if (type === SCRIPT_TYPES.SCOPED) {
        const { characters, characterId } = getContext();
        return characters?.[characterId]?.avatar;
    }
    return type;
}

async function moveExisting(name, options = {}) {
    const ticket = options.ticket || captureBookDialog('regex-move', name, { requireCurrentBook: false });
    const modal = picker('移动已有正则');
    const list = element('div', undefined, 'wbr-picker-list');
    const groups = [];
    for (const [title, type] of [['全局', SCRIPT_TYPES.GLOBAL], ['预设', SCRIPT_TYPES.PRESET], ['角色卡', SCRIPT_TYPES.SCOPED]]) {
        const details = element('details');
        const scripts = getScriptsByType(type, { allowedOnly: false }).filter(rule => !isManaged(rule));
        details.open = type === SCRIPT_TYPES.GLOBAL;
        details.append(element('summary', `${title}（${scripts.length}）`));
        const items = scripts.map(rule => {
            const label = element('label', undefined, 'wbr-check');
            const input = element('input');
            input.type = 'checkbox';
            label.append(input, document.createTextNode(rule.scriptName));
            details.append(label);
            return { input, id: rule.id, snapshot: JSON.stringify(rule) };
        });
        groups.push({ type, key: sourceKey(type), items });
        list.append(details);
    }

    const close = modal.querySelector('.wbr-toolbar button');
    const hasSelection = () => groups.some(group => group.items.some(({ input }) => input.checked));
    let movedBook = null;
    const operations = new Map();
    const move = button('移到世界书', async () => {
        move.disabled = close.disabled = list.inert = true;
        try {
            let wroteTarget = false;
            for (const { type, key, items } of groups) {
                const chosen = items.filter(({ input }) => input.checked);
                if (!chosen.length) continue;
                const ids = new Set(chosen.map(({ id }) => id));
                // 同一逻辑迁移 = 同一个来源位置 + 同一批选中项（ID 与打开时的完整内容）。
                const opKey = type + '\u0000' + chosen.map(({ id, snapshot }) => id + '\u0000' + snapshot).join('\u0001');
                let operation = operations.get(opKey) || null;
                const getSource = () => {
                    const current = getScriptsByType(type, { allowedOnly: false });
                    if (sourceKey(type) !== key || chosen.some(({ id, snapshot }) => {
                        const matches = current.filter(rule => rule.id === id);
                        return matches.length !== 1 || JSON.stringify(matches[0]) !== snapshot;
                    })) throw new Error('原位置的正则已变化，请重新打开弹窗');
                    return current;
                };
                getSource();
                // 同一逻辑迁移的源证据、目标 ID 与完整内容只生成一次：重试先只读核对，
                // 已写入就不再追加，证据不足时阻止重复并保留源与选择。
                if (!operation) {
                    // 新 ID 尽量避开目标盘面已有的规则（读取失败时仍由锁内 assertNewRulesAbsent 兜底）。
                    let usedIds = new Set();
                    try {
                        const preview = await readBookFromDiskResult(name, { syncCache: false });
                        if (preview.status === 'ok') usedIds = new Set(readBundle(preview.data).map(item => item.id));
                    } catch { /* 仅用于降低碰撞，不改变校验路径 */ }
                    const added = chosen.map(({ snapshot }) => {
                        let rule;
                        do { rule = normalizeRegex({ ...JSON.parse(snapshot), id: createRegexId() }); }
                        while (usedIds.has(rule.id));
                        usedIds.add(rule.id);
                        return rule;
                    });
                    operation = { id: newOperationId(), added, addedIds: new Set(added.map(item => item.id)) };
                    operations.set(opKey, operation);
                }
                const { added, addedIds } = operation;
                // 删源之前必须重新核对目标：锁内权威读确认本次新增的每条规则仍在，
                // 且 ID 与完整内容就是本次写入的那一份（含无本地换代的外页修改/覆盖）。
                // 无锁的快速 GET 只能作为辅助；证明不了就留源、留选择并提示。
                let verified;
                let updated;
                if (operation.written) {
                    // 上一笔目标写入已经返回，只是写后复核没读到：恢复后先只读核对，原样才继续删源；
                    // 已被外页改过或读不到则阻止，不重新生成 ID、不追加第二份。
                    verified = await readBookFromDiskResult(name, { syncCache: false });
                } else {
                    // 目标写入走共用链：锁内先按同一逻辑操作号只读核对上一笔——
                    // 已写入且内容未变只结清、不再追加；被外页改过或证据不足则阻止并留源；
                    // 确认未写入才进入回调，用同一组 ID 与内容追加（保留其他页并发新增的无关规则）。
                    updated = await mutateBook(name, rules => {
                        assertNewRulesAbsent(rules, added.map(newRuleTarget));
                        return [...rules, ...added];
                    }, { ticket, sync: false, operationId: operation.id });
                    operation.written = true;
                    verified = await readBookFromDiskResult(name, { syncCache: false });
                }
                if (!bookTicketCurrent(ticket)) {
                    throw new Error('目标世界书实例或页面已变化，已保留源规则与选择；请核对后再继续');
                }
                if (verified.status === 'error') {
                    throw new Error('目标世界书写入后核对失败，已保留源规则与选择；请刷新核对后再继续');
                }
                if (verified.status === 'missing') {
                    throw new Error('目标世界书已不存在，已保留源规则与选择');
                }
                const currentRules = readBundle(verified.data);
                const intact = added.every(rule => {
                    const matches = currentRules.filter(item => item.id === rule.id);
                    return matches.length === 1 && JSON.stringify(matches[0]) === JSON.stringify(rule);
                });
                if (!intact) {
                    throw new Error('目标世界书本次新增的规则已被外部修改或移除，已保留源规则与选择；请核对后再继续');
                }
                wroteTarget = true;
                movedBook = updated;
                try {
                    const remaining = getSource().filter(rule => !ids.has(rule.id) && !isManaged(rule));
                    await saveScriptsByType(remaining, type);
                } catch (error) {
                    // 补偿只撤销这一次新增的 id，并且只在目标还是原实例时执行；
                    // 目标换代或写入结果未知（上一步已抛错、不会走到这里）绝不向新实例补偿。
                    if (!wroteTarget || !bookTicketCurrent(ticket)) {
                        throw new Error(`迁移源保存失败，目标世界书实例或页面已变化，未执行补偿：${error.message}`);
                    }
                    // 补偿前同样只读核对：只撤销本次确实新增且未被外页改动的同 ID 规则；
                    // 目标已被外页改过或无法确认时保留盘面，不执行补偿。
                    let compensationRules = null;
                    try {
                        const check = await readBookFromDiskResult(name, { syncCache: false });
                        if (check.status === 'ok') compensationRules = readBundle(check.data);
                    } catch { /* 未确认 */ }
                    if (!compensationRules || !bookTicketCurrent(ticket)) {
                        throw new Error(`迁移源保存失败，且无法确认目标世界书本次新增的规则未被改动，未执行补偿：${error.message}`);
                    }
                    const addedById = new Map(added.map(rule => [rule.id, JSON.stringify(rule)]));
                    const touched = compensationRules.some(rule =>
                        addedById.has(rule.id) && addedById.get(rule.id) !== JSON.stringify(rule));
                    if (touched) {
                        throw new Error(`迁移源保存失败，目标世界书本次新增的规则已被外部修改，未执行补偿：${error.message}`);
                    }
                    // 补偿的取消只在锁内、对当时盘面逐条比对：只删仍是本次原样新增的规则，
                    // 外页在核对与补偿之间改过的同 ID 规则保留。
                    const beforeCompensation = added.map(rule => JSON.stringify(rule));
                    try {
                        movedBook = await mutateBook(name, rules => rules.filter(rule => {
                            const at = added.findIndex(item => item.id === rule.id);
                            return !(at >= 0 && JSON.stringify(rule) === beforeCompensation[at]);
                        }),
                            { ticket, sync: false, operationId: operation.id + '-compensation' });
                    } catch (compensationError) {
                        throw new Error(`迁移源保存失败，且目标世界书补偿未完成：${compensationError.message}`);
                    }
                    // 补偿成功：目标已恢复原样，源仍在；同一操作下次重试应重新写入同一组 ID。
                    operation.written = false;
                    throw error;
                }
                for (const { input } of chosen) {
                    input.checked = false;
                    input.disabled = true;
                }
                operations.delete(opKey);
            }
            if (movedBook) await synchronize().catch(report);
            modal.close();
        } finally {
            close.disabled = list.inert = false;
            move.disabled = !hasSelection();
            requestRegexSync();
        }
    });
    move.disabled = true;
    list.onchange = () => { move.disabled = !hasSelection(); };
    modal.addEventListener('cancel', event => { if (list.inert) event.preventDefault(); });
    modal.append(list, pickerFooter(move));
    return new Promise(resolve => modal.addEventListener('close', () => resolve({ movedBook }), { once: true }));
}

export function pickUpdateBook(names, metadata, onSelect) {
    const modal = picker('更新已有世界书');
    const search = element('input');
    search.type = 'search';
    search.placeholder = '搜索书名或标签';
    search.setAttribute('aria-label', search.placeholder);
    const list = element('div', undefined, 'wbr-picker-list');
    let selected;
    const choose = button('选择新版文件', () => { modal.close(); onSelect(selected); });
    function render() {
        const query = search.value.trim().toLowerCase();
        selected = undefined;
        choose.disabled = true;
        list.replaceChildren();
        for (const name of names) {
            const tags = metadata[name]?.tags || [];
            if (![name, ...tags].some(value => String(value).toLowerCase().includes(query))) continue;
            const label = element('label', undefined, 'wbr-check');
            const input = element('input');
            input.type = 'radio';
            input.name = 'wbr-update-book';
            input.onchange = () => { selected = name; choose.disabled = false; };
            label.append(input, document.createTextNode([name, ...tags].join(' · ')));
            list.append(label);
        }
        if (!list.children.length) list.append(element('p', '没有匹配的世界书'));
    }
    search.oninput = render;
    render();
    modal.append(search, list, pickerFooter(choose));
}

export function confirmBookUpdate(name, filename, hasRegex) {
    const modal = dialog('更新世界书');
    modal.append(element('p', `用「${filename}」替换「${name}」的条目？`));
    const input = element('input');
    input.type = 'checkbox';
    if (hasRegex) {
        const label = element('label', undefined, 'wbr-check');
        label.append(input, document.createTextNode('同时替换绑定正则'));
        modal.append(label);
    }
    modal.append(pickerFooter(button('确认更新', () => modal.close('update'))));
    return new Promise(resolve => modal.addEventListener('close', () => resolve({
        confirmed: modal.returnValue === 'update',
        updateRegex: input.checked,
    }), { once: true }));
}

export async function openManager(name = STATE.currentBookName, ruleId) {
    if (!name) return toastr.warning('请先选择一本世界书');
    const ticket = captureBookDialog('regex-manager', name, { requireCurrentBook: false });
    let book;
    try { book = await prepareBookForEdit(ticket); }
    catch (error) { report(error); return; }
    if (!bookTicketCurrent(ticket)) { report(new Error('世界书或页面已变化，请重新打开')); return; }
    if (ruleId) {
        const rule = readBundle(book).find(item => item.id === ruleId);
        if (rule) await editRule(name, rule, { ticket });
        return;
    }
    const modal = dialog(`${name} · 配套正则`);
    await mountRegexManager(modal, name, true, { ticket, baseline: book });
}

const mountedEditors = new WeakMap();
export async function mountRegexManager(host, name, keepHeader = false, options = {}) {
    const token = Symbol(name);
    mountedEditors.set(host, token);
    if (!keepHeader) host.replaceChildren();
    if (!name) { host.append(element('p', '请先选择一本世界书')); return; }
    // 在第一个 await 之前取票据/打开基准（openManager 已准备的直接复用，不重复 GET）。
    const ticket = options.ticket || captureBookDialog('regex-editor', name, {
        requireCurrentBook: options.requireCurrentBook === true,
    });
    let displayedBook = options.baseline || null;
    if (!displayedBook) {
        try { displayedBook = await prepareBookForEdit(ticket); }
        catch (error) {
            if (!host.isConnected || mountedEditors.get(host) !== token) return;
            host.replaceChildren();
            host.append(element('p', error.message));
            return;
        }
    }
    if (!host.isConnected || mountedEditors.get(host) !== token) return;
    if (!bookTicketCurrent(ticket)) {
        host.replaceChildren();
        host.append(element('p', '世界书或页面已变化，请重新打开'));
        return;
    }
    const toolbar = element('div', undefined, 'wbr-toolbar');
    const list = element('div');
    function render() {
        if (!host.isConnected || mountedEditors.get(host) !== token) return;
        const rules = readBundle(displayedBook);
        list.replaceChildren();
        if (!rules.length) list.append(element('p', '暂无配套正则'));
        rules.forEach((rule, index) => {
            const row = element('div', undefined, 'wbr-rule');
            const label = element('label');
            const toggle = element('input'); toggle.type = 'checkbox'; toggle.checked = !rule.disabled;
            const target = ruleView(rule);
            toggle.onchange = () => {
                const enabled = toggle.checked;
                mutateBook(name, items => {
                    const current = matchedRule(items, target);
                    return items.map(item => item === current ? { ...item, disabled: !enabled } : item);
                }, { ticket }).then(updated => {
                    displayedBook = updated;
                    render();
                }).catch(error => { toggle.checked = !toggle.checked; report(error); });
            };
            label.append(toggle, document.createTextNode(rule.scriptName));
            const neighbor = index > 0 ? ruleView(rules[index - 1]) : null;
            row.append(label,
                button('编辑', async () => {
                    const result = await editRule(name, rule, { ticket });
                    if (result?.savedBook) { displayedBook = result.savedBook; render(); }
                }),
                button('↑', async () => {
                    if (!neighbor) return;
                    const updated = await mutateBook(name, items => {
                        const [current, previous] = matchedNeighbor(items, target, neighbor);
                        const at = items.indexOf(current);
                        const before = items.indexOf(previous);
                        [items[before], items[at]] = [items[at], items[before]];
                        return items;
                    }, { ticket });
                    displayedBook = updated;
                    render();
                }),
                button('移除', async () => {
                    if (!confirm(`移除配套正则「${rule.scriptName}」？`)) return;
                    const updated = await mutateBook(name, items => {
                        const current = matchedRule(items, target);
                        return items.filter(item => item.id !== current.id);
                    }, { ticket });
                    displayedBook = updated;
                    render();
                }));
            list.append(row);
        });
    }
    const file = element('input'); file.type = 'file'; file.accept = '.json'; file.multiple = true; file.hidden = true;
    let importOperation = null;
    file.onchange = async () => {
        try {
            const parsed = [];
            for (const input of file.files) parsed.push(...parseRegexImport(JSON.parse(await input.text())));
            if (!parsed.length) return;
            // 签名不含每次解析都会重新生成的临时 id：同一批文件内容的重试才沿用同一组目标 ID。
            const signature = JSON.stringify(parsed.map(({ id: _generated, ...rest }) => rest));
            if (!importOperation || importOperation.signature !== signature) {
                const rules = parsed.map(rule => ({ ...rule, id: createRegexId() }));
                importOperation = { id: newOperationId(), rules, targets: rules.map(newRuleTarget), signature };
            }
            const { rules, targets } = importOperation;
            let updated;
            try {
                updated = await mutateBook(name, items => {
                    assertNewRulesAbsent(items, targets);
                    return [...items, ...rules];
                }, { ticket, operationId: importOperation.id });
            } catch (error) {
                // 明确失败或未确认都保留同一批规则 ID 与内容供只读核对；成功后才换下一批。
                if (error?.code === 'stale-ticket' || error?.code === 'flush' || error?.code === 'dirty') importOperation = null;
                throw error;
            }
            importOperation = null;
            displayedBook = updated;
            render();
        } catch (error) { report(error); }
        finally { file.value = ''; }
    };
    toolbar.append(button('新建', async () => {
        const result = await editRule(name, null, { ticket });
        if (result?.savedBook) { displayedBook = result.savedBook; render(); }
    }), button('导入', () => file.click()),
        button('移动已有', async () => {
            const result = await moveExisting(name, { ticket });
            if (result?.movedBook) { displayedBook = result.movedBook; render(); }
        }));
    host.append(toolbar, file, list);
    render();
}

export async function listBindingTargets() {
    const [all, global, character] = await Promise.all([API.getAllBookNames(), API.getGlobalBindings(), API.getCharBindings()]);
    return { all, global, primary: character.primary };
}

export async function bindGeneratedRegexes(name, inputs) {
    if (!Array.isArray(inputs) || !inputs.length) throw new Error('没有可绑定的正则');
    const ticket = captureBookDialog('regex-bind', name, { requireCurrentBook: false });
    if (!(await API.getAllBookNames()).includes(name)) throw new Error('目标世界书已删除，请重新选择');
    // 同一目标、同一批输入的重试沿用同一组新 ID 与同一逻辑操作号：
    // 首次已写入但回读失败时，再次绑定只读核对并结清，不生成第二份。
    const signature = JSON.stringify(inputs.map(item => normalizeRegex({ ...item, id: 'sig' })));
    const key = name + '\n' + signature;
    let pending = pendingBinds.get(key);
    if (!pending) {
        const copies = inputs.map(item => normalizeRegex({ ...item, id: createRegexId() }));
        pending = { id: newOperationId(), copies, targets: copies.map(newRuleTarget) };
        pendingBinds.set(key, pending);
    }
    try {
        await mutateBook(name, rules => {
            assertNewRulesAbsent(rules, pending.targets);
            return [...rules, ...pending.copies];
        }, { ticket, operationId: pending.id });
    } catch (error) {
        if (error?.code === 'stale-ticket' || error?.code === 'flush' || error?.code === 'dirty') pendingBinds.delete(key);
        throw error;
    }
    pendingBinds.delete(key);
    return { book: name, count: pending.copies.length };
}

export async function initWorldbookRegex() {
    if (initialized) return;
    initialized = true;
    window.KelaodeWorldbookRegex = Object.freeze({ version: 1, listTargets: listBindingTargets, bind: bindGeneratedRegexes });
    // Saved runtime copies are never treated as source data.
    clearCopies();
    const names = ['CHAT_CHANGED', 'CHARACTER_SELECTED', 'CHARACTER_EDITED', 'WORLDINFO_SETTINGS_UPDATED',
        'WORLDINFO_UPDATED', 'SETTINGS_UPDATED', 'PRESET_CHANGED', 'PERSONA_CHANGED'];
    for (const name of names) if (event_types[name]) eventSource.on(event_types[name], () => {
        if (name === 'CHAT_CHANGED') chatNeedsRender = true;
        requestRegexSync();
    });
    if (event_types.GENERATION_AFTER_COMMANDS) eventSource.on(event_types.GENERATION_AFTER_COMMANDS, synchronize);
    observer = new MutationObserver(queuePanel);
    observer.observe(document.body, { childList: true, subtree: true });
    await synchronize();
}
