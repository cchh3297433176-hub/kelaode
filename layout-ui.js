import { POSITIONS, ROLES, createLayoutDraft, detectLayoutIssues, sortLayoutRows } from './layout-core.js';

const ICONS = {
    layout: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16m0-11h12"/>',
    close: '<path d="m6 6 12 12M18 6 6 18"/>',
    undo: '<path d="M9 14 4 9l5-5M4 9h10a5 5 0 0 1 0 10h-3"/>',
    redo: '<path d="m15 14 5-5-5-5m5 5H10a5 5 0 0 0 0 10h3"/>',
    filter: '<path d="M3 6h18M7 12h10m-7 6h4"/><circle cx="8" cy="6" r="2"/><circle cx="15" cy="12" r="2"/>',
    drag: '<path d="M9 5h.01M15 5h.01M9 12h.01M15 12h.01M9 19h.01M15 19h.01" stroke-width="3.5"/>',
    lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 1 1 8 0v3"/>',
    unlock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 7-2.6"/>',
    chevron: '<path d="m8 10 4 4 4-4"/>',
    search: '<circle cx="10" cy="10" r="5.5"/><path d="m14.4 14.4 4 4"/>',
    save: '<path d="m5 12 4 4L19 6"/>',
    more: '<path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="3.5"/>',
};
const SCOPES = [
    { value: 'chat', label: '当前存档' }, { value: 'character', label: '当前角色' }, { value: 'global', label: '全局' },
];
const TABS = [['layout','布局'], ['recent','本轮激活'], ['issues','检测'], ['snapshots','快照']];
const LAYOUT_FIELDS = ['position', 'depth', 'order', 'role', 'disabled', 'locked', 'outletName'];
const depthPosition = value => Number(value) === 4;
const outletPosition = value => Number(value) === 7;
const laneKey = row => [row.position, depthPosition(row.position) ? row.depth : '', depthPosition(row.position) ? row.role : '', outletPosition(row.position) ? row.outletName : ''].join('|');
const icon = name => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.8');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.innerHTML = ICONS[name];
    return svg;
};
function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
}
function btn(text, action, { glyph, only = false, cls = '', disabled = false } = {}) {
    const button = el('button', 'klu-btn ' + cls);
    button.type = 'button';
    button.disabled = disabled;
    if (glyph) button.append(icon(glyph));
    if (only) { button.setAttribute('aria-label', text); button.title = text; }
    else button.append(document.createTextNode(text));
    if (action) button.addEventListener('click', action);
    return button;
}
function select(options, value, label) {
    const node = el('select', 'klu-input');
    if (label) node.setAttribute('aria-label', label);
    for (const option of options) {
        const child = el('option', '', option.label);
        child.value = String(option.value);
        child.disabled = Boolean(option.disabled);
        node.append(child);
    }
    node.value = String(value ?? '');
    return node;
}
function inputOf(type, label, value = '') {
    const node = el('input', 'klu-input');
    node.type = type;
    node.setAttribute('aria-label', label);
    node.value = value;
    return node;
}
function field(label, control) {
    const node = el('label', 'klu-field');
    node.append(el('span', '', label), control);
    return node;
}
function caption(options, value) {
    return options.find(option => String(option.value) === String(value))?.label ?? '位置 ' + value;
}
const short = (value, max = 120) => String(value ?? '').slice(0, max);

let activeEditor;

/** Open the layout workspace. The adapter option is for isolated browser fixtures. */
export async function openLayoutEditor({ view = 'layout', adapter = null } = {}) {
    if (activeEditor) { activeEditor.setTab(view); return activeEditor.ready; }
    const previousFocus = document.activeElement;
    const dialog = el('dialog', 'klu-dialog kl-themed');
    dialog.setAttribute('aria-labelledby', 'klu-title');
    const chrome = el('div', 'klu-shell');
    const header = el('header', 'klu-header');
    const titleBlock = el('div', 'klu-title-block');
    const title = el('h1', '', '注入布局');
    title.id = 'klu-title';
    titleBlock.append(el('div', 'klu-overline', '世界书管理器'), title);
    const actions = el('div', 'klu-title-actions');
    const reloadButton = btn('重新加载', () => reload(true));
    const close = btn('关闭注入布局', () => requestClose(), { glyph:'close', only:true });
    actions.append(reloadButton, close);
    header.append(titleBlock, actions);

    const tabs = el('nav', 'klu-tabs');
    tabs.setAttribute('aria-label', '布局工作区');
    const tabButtons = new Map(TABS.map(([key, name]) => [key, btn(name, () => setTab(key), { cls:'klu-tab' })]));
    for (const button of tabButtons.values()) tabs.append(button);
    const scroll = el('main', 'klu-scroll');
    const footer = el('footer', 'klu-footer');
    const status = el('div', 'klu-status');
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    const footerActions = el('div','klu-footer-actions');
    const saveButton = btn('保存布局', () => saveDraft(), { glyph:'save', cls:'klu-primary' });
    const undo = btn('撤销', () => mutate(() => draft.undo()), { glyph:'undo', only:true });
    const redo = btn('重做', () => mutate(() => draft.redo()), { glyph:'redo', only:true });
    const saveScope = select(SCOPES, 'chat','布局保存范围');
    footerActions.append(undo, redo, saveScope, saveButton);
    footer.append(status,footerActions);
    chrome.append(header,tabs,scroll,footer);
    dialog.append(chrome);
    document.body.append(dialog);
    dialog.showModal();
    dialog.addEventListener('cancel', event => { event.preventDefault(); requestClose(); });
    dialog.addEventListener('close', () => {
        cancelDrag();
        activeEditor = null;
        dialog.remove();
        previousFocus?.focus?.();
    }, { once:true });

    let tab = TABS.some(([key]) => key === view) ? view : 'layout';
    let session, draft, busy = true, invalid = false, drag, issuePreview, editedIds = new Set(), highUntil = 0;
    let lastIssueDraft, issueResult;
    const selected = new Set();
    const controller = new AbortController();
    dialog.addEventListener('close', () => controller.abort(), { once:true });
    const opened = new Set();
    let search = '', filterBook = '', filterPos = '', filterDepth = '', filterState = '', shown = 80;
    let listRoot, countText, bulk, expandedFilters = false, snapshotInline = null;
    const searchCache=new WeakMap();
    const editor = { setTab, ready:null };
    activeEditor = editor;
    updateControls();
    editor.ready = (async () => {
        try {
            if (!adapter) {
                const theme = await import('./worldbook-theme.js');
                theme.applyKelaodeTheme(dialog);
                adapter = (await import('./layout-runtime.js')).layoutAdapter;
            }
            await reload(false);
        } catch (error) { fail(error); }
        return dialog;
    })();
    document.addEventListener('kelaode:layout-context-changed',contextEvent,{signal:controller.signal});
    return editor.ready;

    function message(text, type = '') { status.textContent = text; status.dataset.type = type; }
    function fail(error) {
        busy = false;
        message(error?.message || '操作失败，请重试。', 'error');
        if (!draft) {
            const empty = el('div', 'klu-empty');
            empty.append(el('h2','','无法加载布局'), btn('重试', () => reload(false)));
            scroll.replaceChildren(empty);
        }
        updateControls();
    }
    function confirmDiscard() {
        return !draft?.dirty || window.confirm('有未保存的布局草稿。确定放弃这些修改？');
    }
    function requestClose() {
        if ((!busy || !session) && confirmDiscard()) dialog.close();
    }
    function updateControls() {
        reloadButton.disabled = busy;
        close.disabled = busy && Boolean(session);
        undo.disabled = busy || invalid || !draft?.canUndo;
        redo.disabled = busy || invalid || !draft?.canRedo;
        saveButton.disabled = busy || invalid || !draft?.dirty;
        saveScope.disabled = busy || invalid || !draft;
        for (const [key, button] of tabButtons) {
            button.setAttribute('aria-current', key === tab ? 'page' : 'false');
        }
        dialog.setAttribute('aria-busy', String(busy));
    }
    function contextEvent() {
        if (!session) return;
        Promise.resolve(adapter?.isCurrent?.(session) ?? true).then(stillCurrent => {
            if (!dialog.isConnected || stillCurrent) return;
            invalid = true;
            message('聊天或角色已切换。重新加载后才能继续编辑。','error');
            updateControls();
        }).catch(() => {});
    }
    function draftText() {
        if (busy || invalid || !draft) return;
        message(draft.dirty ? '草稿未保存' : '原书不变 · 布局按范围覆盖', draft.dirty ? 'draft' : '');
    }
    function scopeOptions() {
        const value = session?.scope;
        return SCOPES.map(item => ({
            ...item,
            disabled: item.value === 'chat' ? !value?.chat : item.value === 'character' ? !value?.character : false,
        }));
    }
    function setScopes() {
        const previous = saveScope.value;
        const replacement = select(scopeOptions(), previous, '布局保存范围');
        saveScope.replaceChildren(...replacement.children);
        const options = scopeOptions();
        saveScope.value = options.some(x => x.value === previous && !x.disabled) ? previous : options.find(x => !x.disabled)?.value ?? 'global';
    }
    async function reload(checkDiscard = false) {
        if (!adapter || (checkDiscard && !confirmDiscard())) return;
        busy = true;
        updateControls();
        if (!draft) {
            const skeleton = el('div', 'klu-empty');
            skeleton.append(el('div','klu-loading'), el('p','','正在读取当前聊天使用的世界书'));
            scroll.replaceChildren(skeleton);
        }
        message('加载中…');
        try {
            const next = await adapter.load();
            if (!dialog.isConnected) return;
            session = next;
            draft = createLayoutDraft(next.rows || []);
            invalid = false;
            issuePreview = null;
            lastIssueDraft = null;
            editedIds.clear();
            selected.clear();
            setScopes();
            busy = false;
            renderTab();
            draftText();
        } catch(error) { fail(error); }
    }
    function setTab(key) {
        if (!TABS.some(([item]) => item === key)) key = 'layout';
        if (key === tab) return;
        tab = key;
        if (draft && !busy) renderTab();
        else updateControls();
    }
    function renderTab({ keepScroll = false } = {}) {
        if (!draft || !dialog.isConnected) return;
        const prior = keepScroll ? scroll.scrollTop : 0;
        cancelDrag();
        scroll.replaceChildren();
        if (tab === 'layout') renderLayout();
        if (tab === 'recent') void renderRecent();
        if (tab === 'issues') renderIssues();
        if (tab === 'snapshots') renderSnapshots();
        scroll.scrollTop = prior;
        updateControls();
    }
    function mutate(operation, { refresh = true } = {}) {
        if (busy || invalid || !draft) return false;
        try {
            const changed = operation();
            if (changed) {
                lastIssueDraft = null;
                issuePreview = null;
                if (refresh) renderTab({keepScroll:true});
                draftText();
            }
            updateControls();
            return changed;
        } catch(error) { fail(error); return false; }
    }
    async function work(operation, done, { refresh = true } = {}) {
        if (busy || invalid || !draft) return;
        busy = true;
        updateControls();
        try {
            await operation();
            if (refresh) {
                const next = await adapter.load();
                if (!dialog.isConnected) return;
                const priorRows = new Map(draft.rows.map(row => [row.id,row]));
                session = next;
                draft = createLayoutDraft(next.rows || []);
                lastIssueDraft = null;
                issuePreview = null;
                setScopes();
                editedIds = new Set(draft.rows.filter(row => LAYOUT_FIELDS.some(k => priorRows.get(row.id)?.[k] !== row[k])).map(row => row.id));
                highUntil = Date.now() + 900;
            }
            busy = false;
            renderTab({keepScroll:true});
            message(done, 'success');
        } catch(error) { fail(error); }
    }
    function saveDraft() {
        if (!draft?.dirty) return;
        return work(() => adapter.saveDraft(session, draft.rows, {scope:saveScope.value}), '布局已保存，原书未修改');
    }

    function renderLayout() {
        const panel = el('section','klu-list-view');
        const tools = el('div','klu-tools');
        const query = inputOf('search','搜索布局条目',search);
        query.placeholder = '搜索名称、正文或世界书';
        const searchBox = el('div','klu-search');
        searchBox.append(icon('search'),query);
        const filterButton = btn('筛选', () => {
            expandedFilters = !expandedFilters;
            filters.hidden = !expandedFilters;
            filterButton.setAttribute('aria-expanded',String(expandedFilters));
        }, {glyph:'filter'});
        filterButton.setAttribute('aria-expanded',String(expandedFilters));
        const topTools = el('div','klu-tool-line');
        topTools.append(searchBox,filterButton);
        const filters = el('div','klu-filters');
        filters.hidden = !expandedFilters;
        const books = [...new Set(draft.rows.map(row => row.book))].sort((a,b)=>a.localeCompare(b,'zh-CN'));
        function addFilter(label, values, value, changed) {
            const control = select([{value:'',label:'不限'},...values],value,label);
            control.addEventListener('change',()=>{ changed(control.value); shown=80; renderRows(); });
            filters.append(field(label,control));
        }
        addFilter('世界书', books.map(book=>({value:book,label:book})),filterBook,v=>filterBook=v);
        addFilter('插入位置',POSITIONS,filterPos,v=>filterPos=v);
        addFilter('深度',[...new Set(draft.rows.filter(row=>depthPosition(row.position)).map(row=>row.depth))].sort((a,b)=>a-b).map(value=>({value,label:String(value)})),filterDepth,v=>filterDepth=v);
        addFilter('启用状态',[{value:'on',label:'启用'},{value:'off',label:'停用'}],filterState,v=>filterState=v);
        countText=el('span','klu-count');
        bulk=el('div','klu-bulk');
        const summary=el('div','klu-summary');
        summary.append(countText,bulk);
        tools.append(topTools,filters,summary);
        listRoot = el('div','klu-list');
        const warnings=[];
        if(session.failures?.length) warnings.push('有 '+session.failures.length+' 本书没有加载成功，请重新加载后再编辑。');
        if(session.duplicateUids?.length) warnings.push('有 '+session.duplicateUids.length+' 本书含重用的条目编号，已跳过不安全的条目。');
        panel.append(tools);
        if(warnings.length)panel.append(el('p','klu-notice',warnings.join(' ')));
        panel.append(listRoot);
        scroll.append(panel);
        query.addEventListener('input',()=>{ search=query.value;shown=80;renderRows(); });
        renderRows();
    }

    function filteredRows() {
        const q=search.trim().toLocaleLowerCase();
        const matches = row => {
            if (!q) return true;
            if (!searchCache.has(row)) searchCache.set(row, [row.title,row.content,row.book].map(v=>String(v??'').toLocaleLowerCase()));
            return searchCache.get(row).some(value=>value.includes(q));
        };
        return draft.rows.filter(row =>
            (!filterBook || row.book === filterBook) && (!filterPos || String(row.position) === filterPos) &&
            (!filterDepth || (depthPosition(row.position) && String(row.depth)===filterDepth)) &&
            (!filterState || (filterState==='on')===!row.disabled) &&
            matches(row));
    }
    function renderBulk() {
        bulk.replaceChildren();
        if (!selected.size) return;
        bulk.append(btn('移动 ' + selected.size + ' 项', () => openBulkMove([...selected]), {cls:'klu-mini'}), btn('清除选择', () => {selected.clear();renderRows();}, {cls:'klu-mini klu-quiet'}));
    }
    function renderRows() {
        const rows=filteredRows();
        const lanes=new Map();
        const total=draft.rows.length;
        countText.textContent=rows.length===total ? rows.length + ' 条潜在条目' : rows.length + ' / ' + total + ' 条';
        countText.title='按照酒馆的插入区域排列；同 Order 的相对顺序取决于实际激活。';
        renderBulk();
        listRoot.replaceChildren();
        for(const row of rows.slice(0,shown)) {
            const key=laneKey(row);
            if (!lanes.has(key)) {
                const group=el('section','klu-lane');
                group.dataset.lane=key;
                const head=el('div','klu-lane-head');
                const subtitle=depthPosition(row.position) ? '深度 '+row.depth+' · '+caption(ROLES,row.role) : outletPosition(row.position) ? (row.outletName || '未命名出口') : '按酒馆位置排列';
                head.append(el('h2','',caption(POSITIONS,row.position)),el('span','',subtitle));
                group.append(head);
                lanes.set(key,group);
                listRoot.append(group);
            }
            lanes.get(key).append(renderRow(row));
        }
        if (!rows.length) {
            const empty=el('div','klu-empty');
            empty.append(el('h2','',draft.rows.length ? '没有匹配的条目' : '当前没有待编排的条目'),
                el('p','',draft.rows.length ? '试试名称、正文关键词或减少筛选。' : '请先绑定并开启需要参与注入的世界书。'));
            listRoot.append(empty);
        } else if(rows.length>shown) {
            listRoot.append(btn('查看更多 · 还有 '+(rows.length-shown)+' 条',()=>{shown+=80;renderRows();},{cls:'klu-more'}));
        }
    }
    function renderRow(row) {
        const item=el('article','klu-row');
        item.dataset.entry=row.id;
        if (row.disabled) item.dataset.disabled='true';
        if (editedIds.has(row.id) && Date.now()<highUntil) item.classList.add('klu-flash');
        const line=el('div','klu-row-line');
        const dragLabel='移动 '+short(row.title);
        const grip=btn(dragLabel,null,{glyph:'drag',only:true,cls:'klu-grip klu-quiet',disabled:row.locked});
        grip.addEventListener('pointerdown', event=>startDrag(event,row,grip,item));
        grip.addEventListener('click', () => { if (!grip.dataset.dragged) openBulkMove([row.id]); delete grip.dataset.dragged; });
        const choose=el('input','klu-select-row');
        choose.type='checkbox';
        choose.checked=selected.has(row.id);
        choose.setAttribute('aria-label','选择 '+short(row.title));
        choose.addEventListener('change',()=>{ choose.checked?selected.add(row.id):selected.delete(row.id);renderBulk(); });
        const title=btn('',()=>{
            opened.has(row.id)?opened.delete(row.id):opened.add(row.id);
            item.replaceWith(renderRow(row));
        },{cls:'klu-row-title klu-quiet'});
        title.setAttribute('aria-expanded',String(opened.has(row.id)));
        const label=el('span','klu-title-text',row.title);
        const details=el('span','klu-row-meta');
        const book=el('span','klu-row-book',row.book);
        book.title=row.book;
        details.append(book,el('span','','Order '+row.order),el('span','klu-state',row.disabled?'停用':'启用'));
        if(row.random) details.append(el('span','klu-random','随机组'));
        title.append(label,details,icon('chevron'));
        const lock=btn((row.locked?'解锁 ':'锁定 ')+short(row.title),
            ()=>mutate(()=>draft.setLocked([row.id],!row.locked)),{glyph:row.locked?'lock':'unlock',only:true,cls:'klu-lock klu-quiet'});
        lock.setAttribute('aria-pressed',String(row.locked));
        line.append(grip,choose,title,lock);
        item.append(line);
        if(opened.has(row.id)) {
            const body=el('div','klu-row-expand');
            const content=el('pre','klu-content',row.content || '此条目没有正文');
            content.tabIndex=0;
            content.setAttribute('aria-label','条目正文');
            body.append(content, editForm(row,patch=>mutate(()=>draft.edit([row.id],patch))));
            item.append(body);
        }
        return item;
    }
    function editForm(row, submit, { mixed=false }={}) {
        const form=el('form','klu-edit-form');
        const grid=el('div','klu-edit-fields');
        const options=mixed?[{value:'',label:'保持原值'}]:[];
        const position=select([...options,...POSITIONS],mixed?'':row.position,'修改位置');
        const role=select([...options,...ROLES],mixed?'':row.role,'消息角色');
        const depth=inputOf('number','深度',mixed?'':row.depth);
        depth.min='0';
        const order=inputOf('number','Order',mixed?'':row.order);
        const outlet=inputOf('text','出口名称',mixed?'':row.outletName || '');
        outlet.maxLength=80;
        const enabled=select([...options,{value:'on',label:'启用'},{value:'off',label:'停用'}],mixed?'':row.disabled?'off':'on','条目状态');
        const depthBox=field('深度',depth), roleBox=field('消息角色',role), outletBox=field('出口名称',outlet);
        function showFields() {
            const unchanged=mixed&&position.value==='';
            depthBox.hidden=roleBox.hidden=!(unchanged || depthPosition(position.value));
            outletBox.hidden=!(unchanged || outletPosition(position.value));
        }
        position.addEventListener('change',showFields);showFields();
        grid.append(field('位置',position),depthBox,roleBox,field('Order',order),field('状态',enabled),outletBox);
        const commit=btn('写入草稿',null,{cls:'klu-primary',disabled:row?.locked});
        commit.type='submit';form.append(grid,commit);
        form.addEventListener('submit',event=>{
            event.preventDefault();
            if(row?.locked) return;
            const patch={};
            if(position.value!=='') patch.position=Number(position.value);
            if(!depthBox.hidden&&depth.value!=='') patch.depth=Number(depth.value);
            if(!roleBox.hidden&&role.value!=='') patch.role=Number(role.value);
            if(order.value!=='') patch.order=Number(order.value);
            if(enabled.value!=='') patch.disabled=enabled.value==='off';
            if(!outletBox.hidden&&(!mixed||outlet.value)) patch.outletName=outlet.value;
            submit(patch);
        });
        return form;
    }
    function openBulkMove(ids) {
        if(busy||invalid||ids.some(id=>draft.rows.find(row=>row.id===id)?.locked)) {
            message('锁定条目不能移动。','error');return;
        }
        const sheet=el('dialog','klu-sheet kl-themed');
        sheet.setAttribute('aria-label','移动与编辑条目');
        const h=el('div','klu-sheet-head');
        h.append(el('h2','','移动与编辑 · '+ids.length+' 条'),btn('关闭批量编辑',()=>sheet.close(),{glyph:'close',only:true}));
        const hint=el('p','klu-subtle','留空的属性保持原值。改变位置、深度或角色仅写入草稿。');
        sheet.append(h,hint,editForm({},patch=>{
            if(mutate(()=>draft.edit(ids,patch))) sheet.close();
        },{mixed:true}));
        dialog.append(sheet);
        sheet.addEventListener('close',()=>sheet.remove(),{once:true});
        sheet.showModal();
    }

    function startDrag(event,row,handle,item) {
        if(busy||invalid||drag||row.locked||event.button!==0) return;
        const signal = new AbortController();
        const state = drag = {
            id:row.id, row, pointer:event.pointerId, x:event.clientX, y:event.clientY, x0:event.clientX,y0:event.clientY,
            handle,item,signal, active:false, before:null, ghost:null, frame:null, target:null,
        };
        const move=event=>{
            if(drag!==state || event.pointerId!==state.pointer) return;
            state.x=event.clientX;state.y=event.clientY;
            if(!state.active) {
                if(Math.hypot(state.x-state.x0,state.y-state.y0)>10) cancelDrag();
                return;
            }
            event.preventDefault();
            updateDrag();
        };
        const finish=event=>{
            if(drag!==state || event.pointerId!==state.pointer) return;
            const {active,target,before}=state;
            if(active) {
                handle.dataset.dragged='true';
                setTimeout(()=>{delete handle.dataset.dragged;},350);
            }
            cancelDrag();
            if(active&&target&&target.id!==row.id) {
                const existing=Object.fromEntries([...listRoot.querySelectorAll('[data-entry]')].map(node=>[node.dataset.entry,node.getBoundingClientRect().top]));
                const lane={position:target.position,depth:target.depth,role:target.role,outletName:target.outletName,...(before?{beforeId:before}:{})};
                if(mutate(()=>draft.move([row.id],lane))) {
                    message('已移动 · '+caption(POSITIONS,row.position)+' → '+caption(POSITIONS,target.position)+'（草稿）','draft');
                    if(!matchMedia('(prefers-reduced-motion: reduce)').matches) {
                        for(const node of listRoot.querySelectorAll('[data-entry]')) {
                            const from=existing[node.dataset.entry], to=node.getBoundingClientRect().top;
                            if(Number.isFinite(from)&&Math.abs(from-to)>2) node.animate([{transform:'translateY('+(from-to)+'px)'},{transform:'translateY(0)'}],{duration:170,easing:'cubic-bezier(.2,.7,.2,1)'});
                        }
                    }
                }
            }
        };
        state.timer=setTimeout(()=>{
            if(drag!==state) return;
            state.active=true;
            item.classList.add('klu-drag-source');
            state.ghost=el('div','klu-ghost',row.title);
            state.ghost.setAttribute('aria-hidden','true');
            dialog.append(state.ghost);
            handle.setPointerCapture?.(event.pointerId);
            updateDrag();
        },280);
        document.addEventListener('pointermove',move,{signal:signal.signal,passive:false});
        document.addEventListener('pointerup',finish,{signal:signal.signal});
        document.addEventListener('pointercancel',cancelDrag,{signal:signal.signal});
    }
    function updateDrag() {
        if(!drag?.active) return;
        const state=drag;
        if(state.frame!==null) cancelAnimationFrame(state.frame);
        state.frame=requestAnimationFrame(()=>{
            if(drag!==state) return;
            state.frame=null;
            state.ghost.style.left=Math.max(4,Math.min(innerWidth-4-state.ghost.offsetWidth,state.x+10))+'px';
            state.ghost.style.top=Math.min(innerHeight-40,state.y+15)+'px';
            state.marker?.classList.remove('klu-insert-before','klu-insert-after');
            const hit=document.elementFromPoint(state.x,state.y)?.closest('[data-entry]');
            state.target=null;state.before=null;state.marker=null;
            if(hit && listRoot.contains(hit) && hit.dataset.entry!==state.id) {
                state.target=draft.rows.find(row=>row.id===hit.dataset.entry);
                state.marker=hit;
                const rect=hit.getBoundingClientRect();
                const after=state.y>rect.top+rect.height/2;
                hit.classList.add(after?'klu-insert-after':'klu-insert-before');
                if (!after) state.before=state.target?.id;
                else if(state.target) {
                    const lane=sortLayoutRows(draft.rows).filter(row=>row.id!==state.id&&laneKey(row)===laneKey(state.target));
                    state.before=lane[lane.findIndex(row=>row.id===state.target.id)+1]?.id;
                }
            }
            const rect=scroll.getBoundingClientRect();
            if(state.y>rect.bottom-32 && state.y<rect.bottom+20 && scroll.scrollTop+scroll.clientHeight<scroll.scrollHeight-1) {
                scroll.scrollTop+=10;updateDrag();
            } else if(state.y<rect.top+32 && state.y>rect.top-20 && scroll.scrollTop>0) {
                scroll.scrollTop-=10;updateDrag();
            }
        });
    }
    function cancelDrag() {
        if(!drag) return;
        clearTimeout(drag.timer);
        if(drag.frame!==null) cancelAnimationFrame(drag.frame);
        drag.signal.abort();
        drag.ghost?.remove();
        drag.item?.classList.remove('klu-drag-source');
        drag.marker?.classList.remove('klu-insert-before','klu-insert-after');
        drag=null;
    }

    async function renderRecent() {
        const area=el('section','klu-report');
        const head=el('div','klu-section-head');
        head.append(el('div','',null),btn('读取最新结果',()=>renderTab()));
        head.firstChild.append(el('h2','','最近一次实际激活'),el('p','klu-subtle','只读酒馆原生事件，不会触发生成或随机抽取。'));
        area.append(head,el('p','klu-notice','最终请求不可核实：以下不是服务商收到的完整提示词，也不代表最终发送顺序。'));
        const body=el('div','klu-recent-body','正在读取…');
        area.append(body);scroll.append(area);
        try {
            const result=await (adapter.recent ? adapter.recent() : session.recent);
            if(!area.isConnected) return;
            body.replaceChildren();
            const entries=result?.entries ?? [];
            if(entries.length) {
                const stamp=result.at ? new Date(result.at).toLocaleTimeString() : '';
                body.append(el('p','klu-subtle',(result.totalEntries??entries.length)+' 条已激活'+(stamp?' · '+stamp:'')+((result.totalEntries??0)>entries.length?' · 显示前 '+entries.length+' 条':'')));
                entries.forEach((entry,i)=>{
                    const row=el('div','klu-recent-row');
                    const title=el('strong','',entry.title || '条目 #'+entry.uid);
                    const place=entry.position!=null?caption(POSITIONS,entry.position)+(depthPosition(entry.position)?' / 深度 '+entry.depth:''):'位置未记录';
                    row.append(el('span','klu-recent-index',String(i+1).padStart(2,'0')),title,el('small','',entry.book+' · '+place));
                    body.append(row);
                });
            } else {
                const state=result?.status;
                body.append(el('p','klu-empty',state==='pending'||state==='unknown'?'本轮没有可验证的激活事件。可能没有条目激活，或流程尚未完成。':'当前聊天还没有记录到实际激活。'));
            }
            if (result?.budget && Number.isSafeInteger(result.budget.limit)) {
                const budget = result.budget;
                body.append(el('p', budget.overflowed ? 'klu-budget klu-notice' : 'klu-budget klu-subtle',
                    budget.overflowed
                        ? '酒馆本轮扫描已达到世界书预算上限（' + budget.limit + ' token），有候选条目因预算未进入激活。'
                        : '本轮激活对应的原生世界书扫描未触发预算截断（预算 ' + budget.limit + ' token）。'));
            }
            if(result?.outgoing) {
                const outgoing=result.outgoing;
                const section=el('details','klu-report-group');
                section.append(el('summary','','发送钩子捕捉到 '+outgoing.count+' 条消息'),
                    el('p','klu-subtle','这是酒馆原生发送前钩子的消息顺序，后续仍可能变化。只有唯一的整段内容匹配才会标记世界书，不代表精确归因。'));
                const roleLabels={system:'系统',user:'用户',assistant:'助手',other:'其他'};
                for(const item of outgoing.messages||[]) {
                    const annotation=item.match ? item.match.title+' · '+item.match.book : '没有唯一的整段匹配';
                    const row=el('div','klu-recent-row');
                    row.append(el('span','klu-recent-index',String(item.index+1).padStart(2,'0')),el('strong','',roleLabels[item.role]??'其他'),el('small','',annotation));
                    section.append(row);
                }
                area.append(section);
            }
        } catch(error) { if(area.isConnected) body.textContent=error.message; }
    }

    function renderIssues() {
        const panel=el('section','klu-report');
        const head=el('div','klu-section-head');
        const intro=el('div');
        intro.append(el('h2','','布局检测'),el('p','klu-subtle','只检查启用的普通条目。共享深度不是错误，随机组不参与普通重叠检测。'));
        head.append(intro, btn('预览整理',()=>prepareOrganize(draft.rows.filter(r=>!r.disabled&&!r.random&&!r.locked).map(r=>r.id)),{disabled:busy||invalid}));
        panel.append(head);
        if(lastIssueDraft!==draft) {issueResult=detectLayoutIssues(draft.rows);lastIssueDraft=draft;}
        const reports=[
            ['深度聚集',issueResult.depthClusters,r=>'深度 '+r.depth+' · '+r.count+' 条'],
            ['位置、深度、角色和 Order 重合',issueResult.collisions,r=>caption(POSITIONS,r.position)+' / 深度 '+r.depth+' / '+caption(ROLES,r.role)+' / Order '+r.order],
            ['区域集中',issueResult.concentration,r=>caption(POSITIONS,r.position)+' · '+r.count+' 条 · 约 '+r.tokens+' token'],
            ['内容完全相同',issueResult.duplicates,r=>r.count+' 条内容完全相同'],
        ];
        if(issuePreview) {
            const box=el('section','klu-diff');
            const banner=el('div','klu-section-head');
            banner.append(el('h3','','整理预览'),btn('取消预览',()=>{issuePreview=null;renderTab({keepScroll:true});}));
            box.append(banner,el('p','klu-subtle','只改当前分区的 Order，不改深度、位置或角色。'));
            for(const item of issuePreview.rows.slice(0,30)) {
                const line=el('div','klu-diff-line');
                line.append(el('span','',item.title),el('b','',item.from+' → '+item.to));box.append(line);
            }
            if(issuePreview.rows.length>30) box.append(el('p','klu-subtle','另有 '+(issuePreview.rows.length-30)+' 条变化'));
            if(issuePreview.rows.length) box.append(btn('应用到草稿',()=>mutate(()=>draft.organize(issuePreview.ids)),{cls:'klu-primary'}));
            else box.append(el('p','klu-subtle','没有需要调整的顺序。'));
            panel.append(box);
        }
        for(const [title,groups,desc] of reports) {
            const section=el('details','klu-report-group');
            section.open=title===reports[1][0]&&groups.length>0;
            const summary=el('summary');
            summary.append(el('strong','',title),el('span','klu-count',groups.length+' 组'));
            section.append(summary);
            if(!groups.length) section.append(el('p','klu-subtle','未检测到'));
            for(const group of groups.slice(0,30)) {
                const block=el('div','klu-issue-item');
                block.append(el('strong','',desc(group)),el('p','klu-subtle',group.rows.slice(0,6).map(row=>row.title).join('、')+(group.rows.length>6?' 等':'')));
                if(title===reports[1][0]) {
                    const lane=laneKey(group.rows[0]);
                    block.append(btn('预览本区整理',()=>prepareOrganize(draft.rows.filter(row=>laneKey(row)===lane&&!row.disabled&&!row.random&&!row.locked).map(row=>row.id)),{cls:'klu-mini'}));
                }
                section.append(block);
            }
            if(groups.length>30) section.append(el('p','klu-subtle','另有 '+(groups.length-30)+' 组未展开；可在布局中筛选后逐项查看。'));
            panel.append(section);
        }
        panel.append(el('p','klu-notice','区域 Token 为估算。能核对到原生扫描时，预算结果显示在「本轮激活」；未触发不等于异常。'));
        scroll.append(panel);
    }
    function prepareOrganize(ids) {
        try {
            const model=createLayoutDraft(draft.rows);
            model.organize(ids);
            const byId=new Map(draft.rows.map(row=>[row.id,row]));
            const rows=model.changes().map(row=>({title:row.title,from:byId.get(row.id).order,to:row.order}));
            issuePreview={ids,rows};
            renderTab({keepScroll:true});
            scroll.querySelector('.klu-diff')?.scrollIntoView({block:'nearest'});
        } catch(error) {fail(error);}
    }

    function renderSnapshots() {
        const panel=el('section','klu-report');
        const intro=el('div','klu-section-head');
        const copy=el('div');
        copy.append(el('h2','','布局快照'),el('p','klu-subtle','存的是注入位置和启停布局，不是条目正文或配套正则。'));
        intro.append(copy,btn('新建快照',()=>showSnapshotForm('create'),{cls:'klu-primary',disabled:busy||invalid}));
        panel.append(intro);
        const names=new Map((session.snapshots??[]).map(item=>[item.id,item.name]));
        const bindings=el('div','klu-scope-grid');
        for(const scope of scopeOptions()) {
            const cell=el('div','klu-scope');
            const id=session.selected?.[scope.value];
            cell.append(el('small','',scope.label),el('strong','',scope.disabled?'不可用':id==='@custom'?'自定义布局':names.get(id)||'未覆盖'));
            if(id&&!scope.disabled) cell.append(btn('恢复本范围',()=>{if(confirmDiscard()&&confirm('撤销此范围的布局覆盖，继续使用下一层布局或原书？'))void work(()=>adapter.restoreBase(session,scope.value),'已恢复该范围');},{cls:'klu-mini klu-quiet'}));
            bindings.append(cell);
        }
        panel.append(bindings);
        if(snapshotInline) panel.append(snapshotForm());
        const list=el('div','klu-snapshot-list');
        for(const snap of session.snapshots??[]) {
            const item=el('article','klu-snapshot');
            const meta=el('div','klu-snapshot-meta');
            meta.append(el('strong','',snap.name),el('small','',caption(SCOPES,snap.scope)+' · '+(snap.updatedAt?new Date(snap.updatedAt).toLocaleDateString():'已保存')));
            const controls=el('div','klu-snapshot-actions');
            controls.append(btn('应用',()=>showSnapshotForm('apply',snap),{cls:'klu-mini'}),
                btn('重命名',()=>showSnapshotForm('rename',snap),{cls:'klu-mini klu-quiet'}),
                btn('复制',()=>showSnapshotForm('copy',snap),{cls:'klu-mini klu-quiet'}),
                btn('删除',()=>{
                    if(confirmDiscard()&&confirm('删除布局快照「'+snap.name+'」？不会删除世界书。'))
                        void work(()=>adapter.deleteSnapshot(session,snap.id),'快照已删除');
                },{cls:'klu-mini klu-quiet'}));
            item.append(meta,controls);
            list.append(item);
        }
        if(!list.childElementCount) list.append(el('p','klu-empty','还没有布局快照。'));
        panel.append(list);
        const danger=el('details','klu-report-group klu-permanent');
        danger.append(el('summary','','永久写入原书与恢复'));
        danger.append(el('p','klu-subtle','只有在这里明确选择，才会改变共享的原书；使用这些书的其他角色也会受影响。'));
        const row=el('div','klu-danger-controls');
        row.append(btn('永久写入原书',()=>permanent(false),{cls:'klu-danger',disabled:busy||invalid||!draft.rows.length}),
            btn('恢复上次永久写入',()=>permanent(true),{disabled:busy||invalid||!session.recoverable}));
        danger.append(row);
        panel.append(danger);
        scroll.append(panel);
    }
    function showSnapshotForm(mode,snap=null) {
        snapshotInline={mode,snap};
        renderTab({keepScroll:true});
        scroll.querySelector('.klu-inline-form input,.klu-inline-form select')?.focus();
    }
    function snapshotForm() {
        const {mode,snap}=snapshotInline;
        const form=el('form','klu-inline-form');
        const heading={create:'新建布局快照',apply:'应用「'+snap?.name+'」',rename:'重命名快照',copy:'复制布局快照'}[mode];
        form.append(el('h3','',heading));
        const name=inputOf('text','快照名称',mode==='rename'?snap.name:mode==='copy'?snap.name+' · 副本':'');
        name.maxLength=60;name.required=true;
        const allowed={chat:['chat'],character:['chat','character'],global:['chat','character','global']};
        const choices=scopeOptions().map(item=>({...item,disabled:item.disabled || (mode==='apply'&&!allowed[snap.scope]?.includes(item.value))}));
        const initial=mode==='apply'?snap.scope:saveScope.value;
        const range=select(choices,choices.some(x=>x.value===initial&&!x.disabled)?initial:choices.find(x=>!x.disabled)?.value,'快照应用范围');
        if(mode!=='apply') form.append(field('名称',name));
        if(mode==='apply'||mode==='create') form.append(field('范围',range));
        if(mode==='create'&&draft.dirty) form.append(el('small','klu-subtle','包含当前草稿，不会写入原书或改变当前覆盖。'));
        const buttons=el('div','klu-inline-actions');
        buttons.append(btn('取消',()=>{snapshotInline=null;renderTab({keepScroll:true});}));
        const submit=btn(mode==='apply'?'应用快照':'保存快照',null,{cls:'klu-primary'});
        submit.type='submit';buttons.append(submit);form.append(buttons);
        form.addEventListener('submit',event=>{
            event.preventDefault();
            const heading=name.value.trim();
            if(mode!=='apply'&&!heading){message('名称不能为空。','error');name.focus();return;}
            if(mode==='apply'&&!confirmDiscard())return;
            const operation={
                create:()=>adapter.createSnapshot(session,{name:heading,scope:range.value,rows:draft.rows}),
                apply:()=>adapter.selectSnapshot(session,snap.id,range.value),
                rename:()=>adapter.renameSnapshot(session,snap.id,heading),
                copy:()=>adapter.duplicateSnapshot(session,snap.id,heading),
            }[mode];
            void work(async()=>{
                await operation();
                snapshotInline=null;
                if(mode!=='apply') {
                    const next=await adapter.load();
                    session={...session,snapshots:next.snapshots,selected:next.selected,recoverable:next.recoverable};
                }
            },mode==='apply'?'快照已应用，原书未修改':'快照已保存',{refresh:mode==='apply'});
        });
        return form;
    }
    function permanent(restore) {
        const text=restore?'恢复上一次永久写入前的字段？之后被修改过的数据不会强制覆盖。':'确定将当前有效布局永久写入共享世界书？这也会影响使用同一世界书的其他角色。';
        if(!confirm(text)) return;
        const progress=({index,total,phase})=>message((phase==='rollback'?'回退中':'处理原书')+' '+index+' / '+total,'draft');
        void work(()=>restore?adapter.restorePermanent(session,{onProgress:progress}):adapter.applyPermanent(session,draft.rows,{onProgress:progress}),restore?'上次永久写入已恢复':'原书已写入并核对');
    }
}
