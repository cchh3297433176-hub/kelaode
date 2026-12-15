// worldbook-popup.js
// 正文弹窗的字段差分：按「打开时」的文本与原始数组判定用户到底改了哪个字段。
//
// 关键词是一个数组，弹窗里显示成逗号连接的文本框。打开时 join、关闭时 split 会把
// 带逗号的单个关键词（例如 /foo{1,3}/）拆成两段——只要用户没动那个框，就一个字节都不该重写。
// 所以这里只做「和打开时不一样才提交」，解析只在真的改过时发生。

/** 把关键词数组显示成弹窗文本；只影响展示，不改数组本身。 */
export function keyText(key) {
    const list = Array.isArray(key) ? key : [];
    return list.map(item => String(item).replace(/，/g, ',')).join(',');
}

/** 把文本框解析回关键词数组（中文逗号按英文逗号处理）。只有确实改过时才调用。 */
export function keyListFromText(text) {
    return String(text ?? '')
        .replace(/，/g, ',')
        .split(',')
        .map(item => item.trim())
        .filter(Boolean);
}

/**
 * 生成补丁。original = {content, keyText} 打开时的快照；current = 控件里的当前文本。
 * 返回只含真正改过的字段；什么都没改就返回空对象，调用方据此直接关闭、不发写请求。
 */
export function contentPopupPatch(original, current) {
    const patch = {};
    if (!original || !current) return patch;
    const contentBefore = String(original.content ?? '');
    const contentNow = String(current.content ?? '');
    if (contentNow !== contentBefore) patch.content = contentNow;
    const keysBefore = String(original.keyText ?? '');
    const keysNow = String(current.keyText ?? '');
    // 改回原样也算没动过：不解析、不提交
    if (keysNow !== keysBefore) patch.key = keyListFromText(keysNow);
    return patch;
}
