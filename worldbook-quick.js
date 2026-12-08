import { getContext, extension_settings } from '../../../extensions.js';
import { eventSource, event_types } from '../../../../script.js';
import { API } from './api.js';
import { effectiveWorldbookNames, writeBookControl } from './worldbook-chat.js';
import { getBoundWorldbooks, getWorldbookRegexStatus } from './worldbook-regex.js';
import { openWorldbookSnapshots } from './worldbook-snapshots.js';
import { mountWorldbookBall } from './worldbook-ball.js';
import { STATE } from './state.js';

const icon = (path, extra = '') => `<svg ${extra} aria-hidden="true" focusable="false" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
const icons = {
    book: icon('M12 7c-3-2.7-6-3-9-2v14c3-1 6-.7 9 2 3-2.7 6-3 9-2V5c-3-1-6-.7-9 2Zm0 0v14', 'data-ball-default'),
    snapshots: icon('m3 9 9-5 9 5-9 5-9-5Zm0 4 9 5 9-5M3 17l9 5 9-5'),
    layout: icon('M4 5h16M4 12h16M4 19h16M8 3v4m8 3v4m-6 3v4'),
    settings: icon('M4 7h16M4 17h16M8 4v6m8 4v6'),
    close: icon('m6 6 12 12M18 6 6 18'),
};
const regexLabel = { on: '正则运行中', off: '配套正则已停用', none: '无运行中的配套正则' };

const SETTINGS_KEY = 'kelaode_worldbook_quick';
const IMAGE_STORE = 'images';
let widget;
let refreshBallPosition;
let asset;
let imageUrl;
let imageRevision = 0;
let menuRevision = 0;
let redrawMenu;

function settings() {
    const saved = extension_settings[SETTINGS_KEY];
    return {
        visible: saved?.visible !== false,
        size: Number.isFinite(saved?.size) ? Math.min(80, Math.max(44, saved.size)) : 52,
        pins: Array.isArray(saved?.pins) ? [...new Set(saved.pins.filter(name => typeof name === 'string'))] : [],
    };
}

function updateSettings(patch) {
    extension_settings[SETTINGS_KEY] = { ...settings(), ...patch };
    getContext().saveSettingsDebounced();
    refreshAppearance();
}

export function worldbookQuickSummary() {
    const { visible, size } = settings();
    return visible ? `开启 · ${size} px` : '关闭';
}

async function imageTransaction(mode, operation) {
    const database = await new Promise((resolve, reject) => {
        const open = indexedDB.open('kelaode-worldbook-quick', 1);
        open.onupgradeneeded = () => open.result.createObjectStore(IMAGE_STORE);
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
    });
    try {
        return await new Promise((resolve, reject) => {
            const transaction = database.transaction(IMAGE_STORE, mode);
            const request = operation(transaction.objectStore(IMAGE_STORE));
            transaction.oncomplete = () => resolve(request.result);
            transaction.onabort = transaction.onerror = () => reject(transaction.error || request.error);
        });
    } finally {
        database.close();
    }
}

function setImage(next) {
    const previous = imageUrl;
    asset = next;
    imageUrl = asset?.blob ? URL.createObjectURL(asset.blob) : undefined;
    refreshAppearance();
    if (previous) URL.revokeObjectURL(previous);
}

function refreshAppearance() {
    const { visible, size } = settings();
    if (widget) {
        widget.hidden = !visible || !getContext().chatId;
        if (widget.hidden) closeMenu();
        widget.style.setProperty('--wb-quick-size', `${size}px`);
        refreshBallPosition?.();
    }
    const summary = document.getElementById('wb-quick-settings-state');
    if (summary) summary.textContent = worldbookQuickSummary();
    const dialog = document.querySelector('.wb-quick-settings[open]');
    if (dialog) {
        dialog.style.setProperty('--wb-quick-size', `${size}px`);
        dialog.querySelector('[data-size-value]').textContent = `${size} px`;
        dialog.querySelector('[data-image-name]').textContent = asset?.name || 'PNG、GIF、JPG、WebP 等';
        dialog.querySelector('[data-reset-image]').hidden = !asset;
    }
    for (const surface of [widget, dialog]) {
        if (!surface) continue;
        const image = surface.querySelector('[data-ball-image]');
        image.hidden = !imageUrl;
        if (imageUrl && image.getAttribute('src') !== imageUrl) image.src = imageUrl;
        if (!imageUrl) image.removeAttribute('src');
        surface.querySelector('[data-ball-default]').hidden = Boolean(imageUrl);
    }
}

function closeMenu() {
    if (!widget) return;
    menuRevision++;
    redrawMenu = undefined;
    widget.querySelector('[data-quick-menu]').hidden = true;
    widget.querySelector('[data-ball]').setAttribute('aria-expanded', 'false');
}

function createSwitch(label, checked, onChange) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'wb-quick-switch';
    button.setAttribute('role', 'switch');
    button.setAttribute('aria-label', label);
    button.innerHTML = '<span class="wb-quick-switch-track" aria-hidden="true"><span class="wb-quick-switch-thumb"></span><span class="wb-quick-switch-state"></span></span>';
    const state = button.querySelector('.wb-quick-switch-state');
    const paint = () => {
        button.setAttribute('aria-checked', String(checked));
        state.textContent = checked ? '开' : '关';
    };
    paint();
    button.onclick = () => {
        if (onChange(!checked) === false) return;
        checked = !checked;
        paint();
    };
    return button;
}

function createBookFilters(onChange) {
    const element = document.createElement('div');
    element.className = 'wb-quick-filters';
    element.innerHTML = `
        <select aria-label="按标签筛选"></select>
        <button type="button" aria-pressed="false">显示主书</button>`;
    const [select, primaryButton] = element.children;
    let tag = '';
    let showPrimary = false;
    let books = [];

    select.onchange = () => {
        tag = select.value;
        onChange();
    };
    primaryButton.onclick = () => {
        showPrimary = !showPrimary;
        primaryButton.setAttribute('aria-pressed', String(showPrimary));
        onChange();
    };

    return {
        element,
        reset() {
            tag = select.value = '';
            showPrimary = false;
            primaryButton.setAttribute('aria-pressed', 'false');
        },
        update(names, bindings, currentPrimary) {
            const metadata = API.getMetadata();
            books = names.map(name => ({
                name,
                tags: Array.isArray(metadata[name]?.tags) ? metadata[name].tags.filter(value => typeof value === 'string' && value) : [],
                primary: name === currentPrimary || Boolean(bindings[name]?.primary?.length),
            }));
            const tags = [...new Set(books.flatMap(book => book.tags))].sort((a, b) => a.localeCompare(b));
            if (!tags.includes(tag)) tag = '';
            select.replaceChildren(new Option('全部标签', ''), ...tags.map(value => new Option(value, value)));
            select.value = tag;
            select.hidden = !tags.length;
            primaryButton.hidden = !books.some(book => book.primary);
            element.hidden = select.hidden && primaryButton.hidden;
        },
        visibleNames() {
            return books.filter(book => (showPrimary || !book.primary) && (!tag || book.tags.includes(tag)))
                .map(book => book.name);
        },
    };
}

async function renderMenu(filters) {
    const menu = widget.querySelector('[data-quick-menu]');
    if (menu.hidden) return;
    const revision = ++menuRevision;
    const { chatId } = getContext();
    const pinned = settings().pins;
    const [bound, available, character] = await Promise.all([
        getBoundWorldbooks(), API.getAllBookNames(), API.getCharBindings(),
    ]);
    const context = getContext();
    if (revision !== menuRevision || chatId !== context.chatId) return;
    const effective = new Set(effectiveWorldbookNames(bound, context.chatMetadata, available));
    const names = [...new Set([...pinned, ...bound, ...effective])].filter(name => available.includes(name));
    // The editor's management page may already have the full binding index.
    // Never start a whole character-card scan solely because the ball opened.
    const bindings = STATE.boundBooksCache?.data ?? Object.fromEntries(
        (context.characters || []).map(card => card.data?.extensions?.world ?? card.data?.character_book_name)
            .filter(Boolean).map(name => [name, { primary: [true] }]),
    );
    filters.update(names, bindings, character.primary);
    const list = menu.querySelector('[data-quick-list]');
    redrawMenu = () => renderBookRows(list, filters.visibleNames(), names.length, effective, chatId, context.chatMetadata);
    redrawMenu();
}

function renderBookRows(list, names, bookCount, effective, chatId, metadata) {
    list.replaceChildren();
    if (!names.length) {
        const empty = document.createElement('p');
        empty.className = 'wb-quick-empty';
        empty.textContent = bookCount ? '没有符合筛选条件的世界书' : '还没有绑定或收藏的世界书';
        list.append(empty);
        return;
    }
    for (const name of names) {
        const row = document.createElement('div');
        row.className = 'wb-quick-row';
        const title = document.createElement('span');
        title.className = 'wb-quick-name';
        title.textContent = name;
        const details = document.createElement('div');
        details.className = 'wb-quick-details';
        const status = document.createElement('small');
        const regex = getWorldbookRegexStatus(name);
        status.dataset.regex = regex;
        status.textContent = regexLabel[regex];
        details.append(title, status);
        const toggle = createSwitch(`${name} · 条目注入`, effective.has(name), enabled => {
            try {
                const current = getContext();
                if (current.chatMetadata !== metadata) throw new Error('聊天已切换，请重新打开');
                writeBookControl(current, chatId, name, { injectionEnabled: enabled });
            } catch (error) {
                toastr.error(error.message, '世界书');
                return false;
            }
            if (enabled) effective.add(name);
            else effective.delete(name);
        });
        const snapshots = document.createElement('button');
        snapshots.type = 'button';
        snapshots.className = 'wb-quick-icon';
        snapshots.setAttribute('aria-label', `${name}的条目快照`);
        snapshots.title = '条目快照';
        snapshots.innerHTML = icons.snapshots;
        snapshots.onclick = () => {
            closeMenu();
            openWorldbookSnapshots(name).catch(error => toastr.error(error.message, '条目快照'));
        };
        row.append(details, toggle, snapshots);
        list.append(row);
    }
}

export function initWorldbookQuick() {
    const shell = document.getElementById('sheld');
    const composer = document.getElementById('form_sheld');
    if (widget || !shell || !composer) return;
    widget = document.createElement('div');
    widget.className = 'wb-quick-widget kl-themed';
    widget.innerHTML = `
        <div id="wb-quick-menu" class="wb-quick-popover" data-quick-menu hidden>
            <div class="wb-quick-head">
                <div><strong>世界书</strong><small>只暂停条目注入，不变更绑定或正则</small></div>
                <span class="wb-quick-head-actions">
                    <button type="button" class="wb-quick-icon" data-settings aria-label="悬浮球设置" title="悬浮球设置">${icons.settings}</button>
                    <button type="button" class="wb-quick-icon" data-close-menu aria-label="关闭快捷面板" title="关闭">${icons.close}</button>
                </span>
            </div>
            <div class="wb-quick-list" data-quick-list aria-live="polite"></div>
            <div class="wb-quick-tools">
                <button type="button" data-layout>${icons.layout}<span>注入布局</span></button>
                <button type="button" data-layout-snapshots>${icons.snapshots}<span>布局快照</span></button>
            </div>
        </div>
        <button type="button" class="wb-quick-ball" data-ball aria-label="世界书悬浮球" aria-controls="wb-quick-menu" aria-expanded="false">
            ${icons.book}
            <img alt="" draggable="false" data-ball-image hidden>
        </button>`;
    const ball = widget.querySelector('[data-ball]');
    const menu = widget.querySelector('[data-quick-menu]');
    const filters = createBookFilters(() => redrawMenu?.());
    menu.querySelector('[data-quick-list]').before(filters.element);
    const refreshMenu = () => {
        if (menu.hidden) return;
        const request = menuRevision + 1;
        return renderMenu(filters).catch(() => {
            if (menu.hidden || request !== menuRevision) return;
            const list = menu.querySelector('[data-quick-list]');
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'wb-quick-retry';
            retry.textContent = '无法读取世界书 · 重试';
            retry.onclick = refreshMenu;
            list.replaceChildren(retry);
        });
    };
    ball.onclick = () => {
        if (!menu.hidden) return closeMenu();
        filters.reset();
        filters.element.hidden = true;
        menu.querySelector('[data-quick-list]').textContent = '正在读取…';
        menu.hidden = false;
        ball.setAttribute('aria-expanded', 'true');
        refreshMenu();
    };
    widget.querySelector('[data-settings]').onclick = () => {
        closeMenu();
        openWorldbookQuickSettings().catch(error => toastr.error(error.message, '悬浮球设置'));
    };
    widget.querySelector('[data-close-menu]').onclick = () => { closeMenu(); ball.focus(); };
    const openLayout = view => {
        closeMenu();
        document.dispatchEvent(new CustomEvent('kelaode:open-layout', { detail: { view } }));
    };
    widget.querySelector('[data-layout]').onclick = () => openLayout('editor');
    widget.querySelector('[data-layout-snapshots]').onclick = () => openLayout('snapshots');
    shell.append(widget);
    refreshBallPosition = mountWorldbookBall({ widget, ball, menu, shell, composer, closeMenu });
    document.addEventListener('pointerdown', event => { if (!widget.contains(event.target)) closeMenu(); });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !menu.hidden) {
            closeMenu();
            ball.focus();
        }
    });
    for (const name of ['CHAT_CHANGED', 'CHARACTER_SELECTED']) {
        if (event_types[name]) eventSource.on(event_types[name], () => { closeMenu(); refreshAppearance(); });
    }
    if (event_types.WORLDINFO_SETTINGS_UPDATED) eventSource.on(event_types.WORLDINFO_SETTINGS_UPDATED, refreshMenu);
    refreshAppearance();
    const revision = imageRevision;
    imageTransaction('readonly', store => store.get('ball')).then(next => {
        if (next?.blob && revision === imageRevision) setImage(next);
    }).catch(error => console.warn('[世界书管理器] 无法读取悬浮球图片', error));
}

export async function openWorldbookQuickSettings() {
    if (document.querySelector('.wb-quick-settings[open]')) return;
    const [names, bindings, character] = await Promise.all([
        API.getAllBookNames(), API.getAllBoundBookNames(), API.getCharBindings(),
    ]);
    if (document.querySelector('.wb-quick-settings[open]')) return;
    const dialog = document.createElement('dialog');
    dialog.className = 'wbr-dialog wbr-picker wb-feature-dialog wb-quick-settings kl-themed';
    dialog.setAttribute('aria-labelledby', 'wb-quick-settings-title');
    dialog.innerHTML = `
        <div class="wbr-toolbar">
            <strong id="wb-quick-settings-title">悬浮球设置</strong>
            <button type="button" class="menu_button" data-close>完成</button>
        </div>
        <div class="wb-feature-line" data-visible>显示悬浮球</div>
        <div class="wb-quick-image">
            <span class="wb-quick-ball" aria-hidden="true">${icons.book}<img alt="" data-ball-image hidden></span>
            <div>
                <button type="button" class="menu_button" data-choose>导入图片</button>
                <small data-image-name></small>
                <button type="button" class="menu_button" data-reset-image hidden>恢复默认图标</button>
            </div>
            <input type="file" accept="image/*,.apng,.avif,.ico" data-file hidden>
        </div>
        <p class="wb-feature-status" data-image-error role="alert" hidden></p>
        <label class="wb-feature-line" for="wb-quick-size">悬浮球大小<output data-size-value for="wb-quick-size"></output></label>
        <input type="range" id="wb-quick-size" min="44" max="80" step="2" data-size>
        <strong>快捷世界书</strong>
        <input type="search" data-search aria-label="搜索世界书" placeholder="搜索世界书">
        <div class="wbr-picker-list wb-feature-list" data-pins></div>`;
    const find = key => dialog.querySelector(`[data-${key}]`);
    const visible = find('visible');
    const size = find('size');
    const file = find('file');
    const choose = find('choose');
    const reset = find('reset-image');
    const error = find('image-error');
    const close = find('close');
    const search = find('search');
    const pins = find('pins');
    let busy = false;
    const current = settings();
    visible.append(createSwitch('显示悬浮球', current.visible, value => updateSettings({ visible: value })));
    size.value = String(current.size);
    size.oninput = () => updateSettings({ size: size.valueAsNumber });
    choose.onclick = () => file.click();
    async function changeImage(next) {
        if (busy) return;
        busy = choose.disabled = reset.disabled = close.disabled = true;
        error.hidden = true;
        try {
            if (next) {
                const previewUrl = URL.createObjectURL(next.blob);
                try {
                    const preview = new Image();
                    preview.src = previewUrl;
                    await preview.decode();
                } catch {
                    throw new Error('浏览器无法读取这张图片，可试试 PNG 或 GIF');
                } finally {
                    URL.revokeObjectURL(previewUrl);
                }
            }
            await imageTransaction('readwrite', store => next ? store.put(next, 'ball') : store.delete('ball'));
            imageRevision++;
            setImage(next);
        } catch (failure) {
            error.textContent = failure.message || '无法保存图片';
            error.hidden = false;
        } finally {
            busy = choose.disabled = reset.disabled = close.disabled = false;
        }
    }
    file.onchange = () => {
        const image = file.files[0];
        if (image) void changeImage({ blob: image, name: image.name });
        file.value = '';
    };
    reset.onclick = () => void changeImage(undefined);
    const sorted = [...names].sort((left, right) => Number(current.pins.includes(right)) - Number(current.pins.includes(left)));
    const filters = createBookFilters(renderPins);
    filters.update(sorted, bindings, character.primary);
    pins.before(filters.element);
    function renderPins() {
        const term = search.value.trim().toLocaleLowerCase();
        const pinned = new Set(settings().pins);
        pins.replaceChildren();
        for (const name of filters.visibleNames()) {
            if (term && !name.toLocaleLowerCase().includes(term)) continue;
            const row = document.createElement('div');
            row.className = 'wbr-check wb-feature-row';
            const toggle = createSwitch(name, pinned.has(name), enabled => {
                const next = new Set(settings().pins);
                if (enabled) next.add(name);
                else next.delete(name);
                updateSettings({ pins: [...next] });
            });
            const title = document.createElement('span');
            title.className = 'wb-quick-name';
            title.textContent = name;
            row.append(title, toggle);
            pins.append(row);
        }
        if (!pins.childElementCount) pins.textContent = '没有匹配的世界书';
    }
    search.oninput = renderPins;
    close.onclick = () => dialog.close();
    dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    renderPins();
    document.body.append(dialog);
    dialog.showModal();
    refreshAppearance();
}
