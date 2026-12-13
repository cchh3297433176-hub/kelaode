# 条目写入所有权：入口清单与验证边界

本页枚举本插件面板里所有会改写世界书的入口，写明每个入口从哪拿书名、过哪道校验、最后落到哪个原生调用。目的是让「同一份列表只能写回它自己那本书」这件事可核对，而不是靠逐个按钮打补丁。

校验只有一处：`worldbook-write-guard.js`。它记录当前已验证的 `{书名, 列表引用, 版本号}`：

- `beginLoad(book)`：`loadBook` 在第一个 await 之前调用，旧列表立即失去写权。
- `finishLoad(book, entries)`：读回条目、复核意图、重排完成之后调用，这一份列表才获得写权。
- `abandonLoad()`：意图过期、面板关闭、加载失败、删书时调用，写权保持为空。
- `capture()` / `stillOwned(token)` / `ownsBook(book)`：写入方取凭据与复核。

`Actions.verifiedEntryTarget(origin, token)` 是唯一的取凭据点：凭据必须对应同一版本、`STATE.entries` 仍是那份数组、`canEditEntries()` 仍成立；`Actions.saveEntriesSnapshot()` 在真正落盘前再核一次。

## 条目级写入（从当前列表派生）

| 入口 | 代码 | 目标书来源 | 校验 | 落盘 |
| --- | --- | --- | --- | --- |
| 卡片编辑（评论/深度/顺序/位置/开关/蓝绿灯） | `Actions.updateEntry` | 取凭据时登记的书 | `verifiedEntryTarget('entry-edit')` | 1.5 秒防抖后 `API.saveBookEntries(登记的 book, 登记的 entries)` |
| 未落盘的编辑被切走 | `Actions.flushPendingSave` | 已登记的书与列表 | 只写已合法发出的那一次 | 立即 `saveBookEntries` |
| 页头「按上下文逻辑重排」 | `Actions.sortByPriority` | 取凭据时登记的书 | 取凭据 + 落盘前复核 | `saveEntriesSnapshot` |
| 分组排序弹窗「保存」 | `Actions.saveEntryOrder(token)` | 打开弹窗时的书 | 打开时 `capture()`，保存时 `stillOwned(token)` | 重排后一次落盘 |
| 列表拖拽重排 | `Actions.reorderEntry(from, to)` | 取凭据时登记的书 | 取凭据 + 落盘前复核 | `saveEntriesSnapshot` |
| 新建条目 | `Actions.addNewEntry` | 取凭据时登记的书 | 取凭据 | `API.createEntry` 后仅在仍持有写权时重新读回 |
| 删除条目 | `Actions.deleteEntry(uid)` | 同上 | 取凭据 | `API.deleteEntries` 后同样条件重载 |
| 复制条目 | `Actions.duplicateEntry(uid)` | 同上 | 取凭据 | `API.createEntry` 后同样条件重载 |
| 批量「一键启用不可递归」 | `Actions.batchSetExcludeRecursion(uids, true, token)` | 打开警告弹窗时的书 | 打开时 `capture()`，提交时 `stillOwned(token)` | `saveEntriesSnapshot` |

失败表现统一为：不落盘、不排队保存，弹出「世界书正在加载，完成后再操作」或「这份列表已不是当前世界书的，未写入磁盘」，并在插件日志里记一条带 `origin` 的 warn。卡片输入框的拒绝是静默的，避免打字时反复弹提示。

## 书级操作（显式书名，不走列表）

| 入口 | 代码 | 目标书 | 校验 | 落盘 |
| --- | --- | --- | --- | --- |
| 编辑页菜单「重命名世界书」 | `Actions.actionRename` | `STATE.currentBookName` | `ownsBook()` 通过才继续；先 flush 已发编辑 | `API.renameWorldbook` |
| 编辑页菜单「删除世界书」 | `Actions.actionDelete` | 同上 | `ownsBook()` 通过才继续 | `API.deleteWorldbook` |
| 管理页直接删书 | `Actions.deleteBookDirectly(book)` | 列表项上的书名 | 确认框；点到当前书时清空写权与统计 | `API.deleteWorldbook` |
| 导入新书 / 更新已有书 | `Actions.actionHandleImport` | 用户选定的书名 | 先 flush 已发编辑；确认框 | `saveBookChecked` / `updateBook` |
| 条目快照保存与恢复 | `worldbook-snapshots.js` | 打开面板时的书名 | `updateBook` 内按磁盘内容读改写 | `saveBookChecked` |
| 随机组保存 | `worldbook-random.js` | 打开弹窗时的书名 | 同上 | `saveBookChecked` |
| 配套正则编辑/联动 | `worldbook-regex.js` | 显式书名 | 同上 | `saveBookChecked` |

这些链路按书名直写，不经过 `STATE.entries`，因此不会把 A 的内容写进 B；它们共用 `worldbook-regex.js` 的 `queueWrite` 串行队列，避免同一条链上的读改写互相覆盖。

## 不在本插件范围内的写入

- SillyTavern 原生世界书编辑器及其 `saveWorldInfo` 调用：本插件不拦截、不接管。
- 其他扩展或脚本直接改世界书：同上。
- 布局、注入预测、统计等只读路径：不写世界书。

## 测试与未验边界

合成回归（`node --experimental-vm-modules --test tests/*.test.mjs`）里与本页相关的用例：

- `tests/worldbook-write-guard.test.mjs`：A 列表还在、B 读回挂起时的重排/批量/拖拽/增删/复制全部拒绝；已合法发出的编辑仍写回 A；排序弹窗凭据在换书和同名重载后作废；排序语义（位置分数 → order → uid）；加载中切模型后读回重建统计代次。
- `tests/load-book-intent.test.mjs`：ABA、慢 flush、关面板、换角色、异步渲染期间被覆盖，过期列表不能编辑。
- `tests/worldbook-tokens.test.mjs`：正常排队不算不可用；三槽悬挂时的明确不可用；晚 settle 后恢复派发。

未验：真实面板 DOM 与原生保存/磁盘回读由独立复验完成；本机没有合成 SillyTavern 1.19.1 与 Chromium，浏览器侧入口（拖拽、弹窗按钮、输入框事件）只到接线层证据，不等于面板实测。原生调用无法中止时的槽位占用仍是已知限制。
