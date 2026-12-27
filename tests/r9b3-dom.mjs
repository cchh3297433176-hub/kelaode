// Minimal DOM for real-ESM entry tests. Only implements the small surface used by the plugin dialogs/panels.
// It is not a browser replacement; real SillyTavern / Chromium acceptance remains with DOGG.
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

function decodeText(value) {
    return String(value)
        .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&nbsp;/g, ' ');
}

function parseAttributes(source) {
    const attrs = {};
    const re = /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
    let match;
    while ((match = re.exec(source))) {
        const name = match[1].toLowerCase();
        const value = match[2] ?? match[3] ?? match[4] ?? '';
        attrs[name] = decodeText(value);
    }
    return attrs;
}

function parseHTML(html, doc) {
    const root = new Element('fragment', doc);
    const stack = [root];
    const tokens = String(html || '').match(/<!--[\s\S]*?-->|<[^>]+>|[^<]+/g) || [];
    for (const token of tokens) {
        const parent = stack[stack.length - 1];
        if (token.startsWith('<!--')) continue;
        if (token.startsWith('</')) {
            const name = token.slice(2, -1).trim().toLowerCase();
            for (let i = stack.length - 1; i > 0; i -= 1) {
                if (stack[i].tagName === name) { stack.length = i; break; }
            }
            continue;
        }
        if (token.startsWith('<')) {
            const selfClosing = /\/\s*>$/.test(token);
            const body = token.slice(1, selfClosing ? token.lastIndexOf('/') : -1).trim();
            const nameMatch = body.match(/^([^\s/>]+)/);
            if (!nameMatch) { parent.append(doc.createTextNode(decodeText(token))); continue; }
            const tag = nameMatch[1].toLowerCase();
            const node = new Element(tag, doc);
            const attrs = parseAttributes(body.slice(nameMatch[0].length));
            for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
            parent.append(node);
            if (!selfClosing && !VOID.has(tag)) stack.push(node);
            continue;
        }
        parent.append(doc.createTextNode(decodeText(token)));
    }
    return root;
}

function selectorParts(selector) {
    return String(selector).split(',').map(part => part.trim()).filter(Boolean)
        .map(part => part.replace(/\s*>\s*/g, ' ').split(/\s+/).filter(Boolean));
}

function matchesCompound(el, compound) {
    if (!el || el.nodeType !== 1) return false;
    let rest = compound;
    const tag = rest.match(/^[a-zA-Z][\w-]*/);
    if (tag) {
        if (el.tagName !== tag[0].toLowerCase()) return false;
        rest = rest.slice(tag[0].length);
    }
    const token = /^(#[\w-]+|\.[\w-]+|\[[^\]]+\])/;
    while (rest) {
        const match = rest.match(token);
        if (!match) return false;
        const piece = match[1];
        rest = rest.slice(piece.length);
        if (piece.startsWith('#')) {
            if (el.id !== piece.slice(1)) return false;
        } else if (piece.startsWith('.')) {
            if (!el.classList.contains(piece.slice(1))) return false;
        } else {
            const inside = piece.slice(1, -1);
            const eq = inside.match(/^([^=~|^$*]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|(.*))$/);
            if (eq) {
                const attr = eq[1].trim();
                const value = eq[2] ?? eq[3] ?? eq[4] ?? '';
                if (el.getAttribute(attr) !== value) return false;
            } else if (inside.endsWith(']')) {
                if (!el.hasAttribute(inside)) return false;
            } else if (!el.hasAttribute(inside.trim())) return false;
        }
    }
    return true;
}

function matchesSelector(el, selector) {
    for (const parts of selectorParts(selector)) {
        if (!matchesCompound(el, parts[parts.length - 1])) continue;
        let current = el.parent;
        let index = parts.length - 2;
        while (index >= 0 && current) {
            if (matchesCompound(current, parts[index])) index -= 1;
            current = current.parent;
        }
        if (index < 0) return true;
    }
    return false;
}

function descendants(root) {
    const out = [];
    const walk = node => {
        for (const child of node.childNodes || []) {
            out.push(child);
            if (child.nodeType === 1) walk(child);
        }
    };
    walk(root);
    return out;
}

export class Element {
    constructor(tag, doc) {
        this.nodeType = 1;
        this.tagName = String(tag).toLowerCase();
        this.ownerDocument = doc;
        this.parent = null;
        this.childNodes = [];
        this._attrs = {};
        this._listeners = new Map();
        this.style = {
            setProperty(name, value) { this[name] = value; },
            removeProperty(name) { delete this[name]; },
        };
        this._value = undefined;
        this.checked = false;
        this.disabled = false;
        this.hidden = false;
        this.inert = false;
        this.type = this.tagName === 'input' ? 'text' : '';
        this.returnValue = '';
        this.onclick = null;
        this.onchange = null;
        this.oninput = null;
        this.onsubmit = null;
        this.onkeydown = null;
        this.ontoggle = null;
        this.onclose = null;
        this.files = [];
        this.isConnectedOverride = undefined;
        const el = this;
        this.dataset = new Proxy({}, {
            get(_target, prop) {
                if (typeof prop !== 'string') return undefined;
                const name = 'data-' + prop.replace(/[A-Z]/g, m => '-' + m.toLowerCase());
                return el.getAttribute(name);
            },
            set(_target, prop, value) {
                const name = 'data-' + String(prop).replace(/[A-Z]/g, m => '-' + m.toLowerCase());
                el.setAttribute(name, String(value));
                return true;
            },
        });
        this.classList = {
            add(...names) { const set = new Set(el.className.split(/\s+/).filter(Boolean)); names.forEach(n => set.add(n)); el.className = [...set].join(' '); },
            remove(...names) { const set = new Set(el.className.split(/\s+/).filter(Boolean)); names.forEach(n => set.delete(n)); el.className = [...set].join(' '); },
            toggle(name, force) {
                const has = el.classList.contains(name);
                const next = force === undefined ? !has : !!force;
                if (next) el.classList.add(name); else el.classList.remove(name);
                return next;
            },
            contains(name) { return el.className.split(/\s+/).includes(name); },
        };
    }

    get nodeName() { return this.tagName.toUpperCase(); }
    get children() { return this.childNodes.filter(node => node.nodeType === 1); }
    get childElementCount() { return this.children.length; }
    get firstElementChild() { return this.children[0] || null; }
    get parentElement() { return this.parent && this.parent.nodeType === 1 ? this.parent : null; }
    get isConnected() {
        if (this.isConnectedOverride !== undefined) return this.isConnectedOverride;
        let node = this;
        while (node) {
            if (node === this.ownerDocument?.body) return true;
            if (node._connected) return true;
            node = node.parent;
        }
        return false;
    }
    get id() { return this.getAttribute('id') || ''; }
    set id(value) { this.setAttribute('id', value); }
    get className() { return this.getAttribute('class') || ''; }
    set className(value) { this.setAttribute('class', value); }
    get value() {
        if (this._value !== undefined) return this._value;
        if (this.tagName === 'option') return this.getAttribute('value') ?? this.textContent;
        return this.getAttribute('value') ?? '';
    }
    set value(next) { this._value = String(next ?? ''); this.setAttribute('value', this._value); }
    get valueAsNumber() { const n = Number(this.value); return Number.isFinite(n) ? n : NaN; }
    get checked() { return this._checked ?? this.hasAttribute('checked'); }
    set checked(next) { this._checked = !!next; if (this._checked) this.setAttribute('checked', ''); else this.removeAttribute('checked'); }
    get disabled() { return this._disabled ?? this.hasAttribute('disabled'); }
    set disabled(next) { this._disabled = !!next; if (this._disabled) this.setAttribute('disabled', ''); else this.removeAttribute('disabled'); }
    get hidden() { return this._hidden ?? this.hasAttribute('hidden'); }
    set hidden(next) { this._hidden = !!next; if (this._hidden) this.setAttribute('hidden', ''); else this.removeAttribute('hidden'); }
    get inert() { return this._inert ?? this.hasAttribute('inert'); }
    set inert(next) { this._inert = !!next; if (this._inert) this.setAttribute('inert', ''); else this.removeAttribute('inert'); }
    get open() { return this._open ?? this.hasAttribute('open'); }
    set open(next) { this._open = !!next; if (this._open) this.setAttribute('open', ''); else this.removeAttribute('open'); }
    get type() { return this._type ?? this.getAttribute('type') ?? ''; }
    set type(next) { this._type = String(next); this.setAttribute('type', this._type); }
    get textContent() { return this.childNodes.map(node => node.nodeType === 3 ? node.data : node.textContent).join(''); }
    set textContent(next) {
        this.childNodes.forEach(child => { child.parent = null; });
        this.childNodes = [];
        if (next !== null && next !== undefined && String(next)) this.append(this.ownerDocument.createTextNode(String(next)));
        if (this.tagName === 'textarea') this._value = String(next ?? '');
    }
    get innerHTML() { return this.childNodes.map(node => node.nodeType === 3 ? node.data : `<${node.tagName}>${node.innerHTML}</${node.tagName}>`).join(''); }
    set innerHTML(html) {
        this.childNodes.forEach(child => { child.parent = null; });
        this.childNodes = [];
        const parsed = parseHTML(html, this.ownerDocument);
        for (const child of [...parsed.childNodes]) this.append(child);
    }
    getAttribute(name) {
        const key = String(name).toLowerCase();
        if (key === 'class') return this._attrs.class ?? '';
        if (key === 'id') return this._attrs.id ?? '';
        return Object.hasOwn(this._attrs, key) ? this._attrs[key] : null;
    }
    setAttribute(name, value) {
        const key = String(name).toLowerCase();
        this._attrs[key] = String(value);
        if (key === 'type') this._type = this._attrs[key];
        if (key === 'value') {
            if (this.tagName === 'select') this._value = this._attrs[key];
            else if (this.tagName !== 'option') this._value = this._attrs[key];
        }
        if (key === 'checked') this._checked = true;
        if (key === 'disabled') this._disabled = true;
        if (key === 'hidden') this._hidden = true;
        if (key === 'inert') this._inert = true;
        if (key === 'open') this._open = true;
    }
    removeAttribute(name) {
        const key = String(name).toLowerCase();
        delete this._attrs[key];
        if (key === 'checked') this._checked = false;
        if (key === 'disabled') this._disabled = false;
        if (key === 'hidden') this._hidden = false;
        if (key === 'inert') this._inert = false;
        if (key === 'open') this._open = false;
    }
    hasAttribute(name) { return Object.hasOwn(this._attrs, String(name).toLowerCase()); }
    append(...nodes) {
        for (const node of nodes) {
            const child = typeof node === 'string' ? this.ownerDocument.createTextNode(node) : node;
            if (!child) continue;
            if (child.parent) child.parent._removeChild(child);
            if (child.nodeType === 11) { this.append(...child.childNodes); continue; }
            child.parent = this;
            this.childNodes.push(child);
            if (this.tagName === 'select' && child.tagName === 'option' && this._value === undefined) {
                this._value = child.value;
            }
        }
        return this;
    }
    appendChild(node) { this.append(node); return node; }
    prepend(...nodes) {
        for (const node of nodes.reverse()) {
            const child = typeof node === 'string' ? this.ownerDocument.createTextNode(node) : node;
            if (child.parent) child.parent._removeChild(child);
            child.parent = this;
            this.childNodes.unshift(child);
        }
    }
    _removeChild(child) {
        const index = this.childNodes.indexOf(child);
        if (index >= 0) this.childNodes.splice(index, 1);
        child.parent = null;
    }
    removeChild(child) { this._removeChild(child); return child; }
    replaceChildren(...nodes) {
        this.childNodes.forEach(child => { child.parent = null; });
        this.childNodes = [];
        this.append(...nodes);
    }
    add(member) {
        if (this.tagName === 'select' && member?.tagName === 'option') {
            this.append(member);
            if (this._value === undefined || this._value === '') this._value = member.value;
        }
        return member;
    }
    remove() { if (this.parent) this.parent._removeChild(this); }
    before(...nodes) {
        if (!this.parent) return;
        const index = this.parent.childNodes.indexOf(this);
        for (const node of nodes) {
            const child = typeof node === 'string' ? this.ownerDocument.createTextNode(node) : node;
            if (!child) continue;
            if (child.parent) child.parent._removeChild(child);
            child.parent = this.parent;
            this.parent.childNodes.splice(index, 0, child);
        }
    }
    after(...nodes) {
        if (!this.parent) return;
        let index = this.parent.childNodes.indexOf(this) + 1;
        for (const node of nodes) {
            const child = typeof node === 'string' ? this.ownerDocument.createTextNode(node) : node;
            if (!child) continue;
            if (child.parent) child.parent._removeChild(child);
            child.parent = this.parent;
            this.parent.childNodes.splice(index, 0, child);
            index += 1;
        }
    }
    contains(node) {
        let current = node;
        while (current) {
            if (current === this) return true;
            current = current.parent;
        }
        return false;
    }
    querySelector(selector) {
        for (const node of descendants(this)) {
            if (node.nodeType === 1 && matchesSelector(node, selector)) return node;
        }
        return null;
    }
    querySelectorAll(selector) {
        return descendants(this).filter(node => node.nodeType === 1 && matchesSelector(node, selector));
    }
    matches(selector) { return matchesSelector(this, selector); }
    closest(selector) {
        let node = this;
        while (node) {
            if (node.nodeType === 1 && matchesSelector(node, selector)) return node;
            node = node.parent;
        }
        return null;
    }
    addEventListener(type, fn, options = {}) {
        const list = this._listeners.get(type) || [];
        list.push({ fn, once: typeof options === 'object' && !!options.once });
        this._listeners.set(type, list);
    }
    removeEventListener(type, fn) {
        const list = this._listeners.get(type) || [];
        this._listeners.set(type, list.filter(item => item.fn !== fn));
    }
    dispatchEvent(event) {
        const e = typeof event === 'string' ? { type: event } : event;
        e.target = e.target || this;
        e.currentTarget = this;
        if (typeof e.preventDefault !== 'function') e.preventDefault = () => { e.defaultPrevented = true; };
        for (const item of [...(this._listeners.get(e.type) || [])]) {
            if (item.once) this.removeEventListener(e.type, item.fn);
            item.fn.call(this, e);
        }
        const handler = this['on' + e.type];
        if (typeof handler === 'function') handler.call(this, e);
        return !e.defaultPrevented;
    }
    click() {
        if (this.disabled) return;
        if (this.tagName === 'button' && (!this.type || this.type === 'submit')) {
            const form = this.closest('form');
            if (form?.onsubmit) {
                form.onsubmit({ preventDefault() {}, target: form });
                return;
            }
        }
        this.dispatchEvent({ type: 'click' });
    }
    focus() { this.ownerDocument.activeElement = this; }
    showModal() { this.open = true; }
    close(result = '') {
        if (!this.open) return;
        this.returnValue = result;
        this.open = false;
        this.dispatchEvent({ type: 'close' });
    }
}

export function createMiniDom() {
    const listeners = new Map();
    const document = {
        activeElement: null,
        createElement(tag) { return new Element(tag, document); },
        createTextNode(text) { return { nodeType: 3, data: String(text ?? ''), textContent: String(text ?? ''), parent: null }; },
        createDocumentFragment() { return new Element('fragment', document); },
        addEventListener(type, fn, options = {}) {
            const list = listeners.get(type) || [];
            list.push({ fn, once: !!options.once });
            listeners.set(type, list);
        },
        removeEventListener(type, fn) {
            listeners.set(type, (listeners.get(type) || []).filter(item => item.fn !== fn));
        },
        dispatchEvent(event) {
            const e = typeof event === 'string' ? { type: event } : event;
            for (const item of [...(listeners.get(e.type) || [])]) {
                if (item.once) document.removeEventListener(e.type, item.fn);
                item.fn.call(document, e);
            }
        },
        querySelector(selector) { return document.body.querySelector(selector); },
        querySelectorAll(selector) { return document.body.querySelectorAll(selector); },
        getElementById(id) { return document.body.querySelector('#' + id); },
    };
    document.body = new Element('body', document);
    document.body.isConnectedOverride = true;
    return document;
}
