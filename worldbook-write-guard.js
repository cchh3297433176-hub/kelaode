// worldbook-write-guard.js
// 条目写入所有权：把「现在这份列表属于哪本书」记在一处。
// 加载一开始就作废旧列表的写权，读回并确认意图仍然有效之后才登记新列表。
// 只约束本插件面板发起的条目写入（编辑、排序、批量、增删、弹窗保存）；
// 原生编辑器、正则联动等其他写入链各走自己的链路，不在这里拦。

let owned = null;          // { book, entries, version }
let version = 0;
let loading = false;
let loadingBook = null;

function bump() {
    version += 1;
    return version;
}

/**
 * 一次加载开始：旧列表立即失去写权，任何派生写操作都过不了 capture()。
 */
export function beginLoad(book = null) {
    loading = true;
    loadingBook = book ?? null;
    owned = null;
    bump();
}

/**
 * 读回后登记：只有这一份列表能写回这一本书。
 */
export function finishLoad(book, entries) {
    loading = false;
    loadingBook = null;
    owned = { book, entries, version: bump() };
    return { book: owned.book, entries: owned.entries, version: owned.version };
}

/**
 * 加载作废（失败、意图过期、面板关掉）：不留所有权，写操作继续被拒。
 */
export function abandonLoad() {
    loading = false;
    loadingBook = null;
    owned = null;
    bump();
}

/**
 * 显式清空（删书、关面板）。
 */
export function invalidate() {
    abandonLoad();
}

/**
 * 取一份写入凭据。只有当前已验证的列表才有。
 */
export function capture() {
    return owned ? { book: owned.book, entries: owned.entries, version: owned.version } : null;
}

/**
 * 凭据是否仍然对应「同一本书的同一份列表」。弹窗排队期间书被换掉就返回 false。
 */
export function stillOwned(token) {
    return !!owned && !!token
        && token.version === owned.version
        && token.book === owned.book
        && token.entries === owned.entries;
}

export function ownsBook(book) {
    return !!owned && !!book && owned.book === book;
}

export function isLoading() {
    return loading;
}

export function loadingBookName() {
    return loadingBook;
}

export function describe() {
    return {
        owned: owned ? { book: owned.book, version: owned.version } : null,
        loading,
        loadingBook,
    };
}

export function reset() {
    owned = null;
    loading = false;
    loadingBook = null;
    version = 0;
}

export const EntryWrites = {
    beginLoad,
    finishLoad,
    abandonLoad,
    invalidate,
    capture,
    stillOwned,
    ownsBook,
    isLoading,
    loadingBookName,
    describe,
    reset,
};
