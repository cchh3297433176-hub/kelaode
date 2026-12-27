// worldbook-shared-write.js
// 扩展写入口（快照、随机组、配套正则）与 Actions 之间的薄桥。
// 真正的实例/上下文票据、等本书待写、队列、未确认核对与发布都由 Actions 实现；
// 这里不另建队列或第二套保存逻辑。Actions 加载完成后注册唯一的实现。
let hooks = null;

export function installSharedWriteHooks(next) {
    hooks = next;
}

function required() {
    if (!hooks) throw new Error('世界书保存服务尚未就绪');
    return hooks;
}

export function captureBookDialog(kind, name, options = {}) {
    return required().captureBookDialog(kind, name, options);
}

export async function prepareBookForEdit(ticket) {
    return required().prepareBookForEdit(ticket);
}

export function bookTicketCurrent(ticket) {
    return required().bookTicketCurrent(ticket);
}

export function updateBook(name, update, options = {}) {
    return required().updateExtensionBook(name, update, options);
}
