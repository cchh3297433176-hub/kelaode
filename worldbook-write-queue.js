// worldbook-write-queue.js
// 一把全局写队列。条目会话、结构操作、书级操作和扩展保存都排在这里；
// 任何调用方都不得在队列回调里再次入队。
let writes = Promise.resolve();

export function withWorldbookWriteLock(operation) {
    const work = writes.catch(() => {}).then(operation);
    writes = work;
    return work;
}
