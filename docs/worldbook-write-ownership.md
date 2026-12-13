# 条目写入所有权：入口清单与验证边界

本页枚举本插件面板里所有会改写世界书的入口，写明每个入口从哪拿书名、过哪道校验、最后落到哪个原生调用。目的是让「同一份列表只能写回它自己那本书」这件事可核对，而不是靠逐个按钮打补丁。

校验只有一处：`worldbook-write-guard.js`。它记录当前已验证的 `{书名, 列表引用, 版本号}`：

- `beginLoad(book)`：`loadBook` 在第一个 await 之前调用，旧列表立即失去写权。
- `finishLoad(book, entries)`：读回条目、复核意图、重排完成之后调用，这一份列表才获得写权。
- `abandonLoad()`：意图过期、面板关闭、加载失败、删书时调用，写权保持为空。
- `capture()` / `stillOwned(token)` / `ownsBook(book)`：写入方取凭据与复核。

`Actions.verifiedEntryTarget(origin, token)` 是唯一的取凭据点：凭据必须对应同一版本、`STATE.entries` 仍是那份数组、`canEditEntries()` 仍成立、目标书没被删；`Actions.commitEntries()` / `flushPendingSave()` 在真正落盘前再核一次。

## 落盘方式：只合并改动字段

条目写入不改用整表覆盖。每次编辑先拍一份「改前快照」，落盘时 `API.saveEntryDiff()` 读磁盘当前内容，只把和快照不同的字段合并到**仍然存在**的同 uid 条目上：

- 这期间新增的条目（本插件或外部写入）不会被旧列表抹掉；
- 这期间删除的条目不会被旧列表复活；
- 已被删掉的书不会被空书兜底重建（`saveBookEntries` 默认 `allowCreate: false`）。

插件自己的条目写入都排在 `worldbook-regex.js` 的 `queueWrite` 串行队列上，不会和自己打架。

## 条目级写入（从当前列表派生）

| 入口 | 代码 | 目标书来源 | 校验 | 落盘 |
| --- | --- | --- | --- | --- |
| 卡片编辑（评论/深度/顺序/位置/开关/蓝绿灯） | `Actions.updateEntry` | 取凭据时登记的书 | `verifiedEntryTarget('entry-edit')` | 1.5 秒防抖后按改前快照做字段合并 |
| 未落盘的编辑被切走 | `Actions.flushPendingSave` | 已登记的书与快照 | 先摘下待写、失败放回可重试 | 立即 `saveEntryDiff` |
| 正文弹窗保存 | `Actions.applyEntryDraft` | 打开弹窗时的书 | 打开时取凭据，提交时一次校验正文与关键词 | 字段合并；失效时弹窗保持打开、草稿不丢 |
| 页头「按上下文逻辑重排」 | `Actions.sortByPriority` | 取凭据时登记的书 | 取凭据 + 落盘前复核 | 改前快照 + 字段合并 |
| 分组排序弹窗「保存」 | `Actions.saveEntryOrder(token, orders)` | 打开弹窗时的书 | 打开时 `capture()`，保存时 `stillOwned(token)` | 拖动只改弹窗私有副本，确认时才应用一次 |
| 列表拖拽重排 | `Actions.reorderEntry` | 取凭据时登记的书 | 取凭据 + 落盘前复核 | 字段合并 |
| 新建条目 | `Actions.addNewEntry` | 取凭据时登记的书 | 先落盘待保存编辑，再复核 | `API.createEntry` 后仅在仍持有写权时重读 |
| 删除条目 | `Actions.deleteEntry(uid)` | 同上 | 同上 | `API.deleteEntries` 后同样条件重载 |
| 复制条目 | `Actions.duplicateEntry(uid)` | 同上 | 同上 | `API.createEntry` 后同样条件重载 |
| 批量「一键启用不可递归」 | `Actions.batchSetExcludeRecursion(uids, true, token)` | 打开警告弹窗时的书 | 打开时 `capture()`，提交时 `stillOwned(token)` | 字段合并 |

失败表现统一为：不落盘、不排队保存，弹出「世界书正在加载，完成后再操作」或「这份列表已不是当前世界书的，未写入磁盘」，并在插件日志里记一条带 `origin` 的 warn。卡片输入框的拒绝是静默的，避免打字时反复弹提示。防抖保存失败时保留改前快照与待写列表，可以再次 `flushPendingSave()` 重试，不会静默丢编辑。

## 书级操作与上下文

| 入口 | 代码 | 目标书 | 校验 | 落盘 |
| --- | --- | --- | --- | --- |
| 编辑页菜单「重命名世界书」 | `Actions.actionRename` | 确认前锁定的书 | 确认前取凭据；flush 期间被换书即取消；书级操作单飞 | `API.renameWorldbook` |
| 编辑页菜单「删除世界书」 | `Actions.actionDelete` | 同上 | 同上 | `API.deleteWorldbook` |
| 管理页直接删书 | `Actions.deleteBookDirectly(book)` | 列表项上的书名 | `markBookDeleted()` 撤销挂起加载与写权 | `API.deleteWorldbook` |
| 换角色 / 群 / 聊天 | `Actions.handleContextSwitch` | 当前书 | `contextEpoch` 递增，撤销旧写权与统计，再按新身份重读 | 不直接写；编辑需重新验证后才启用 |
| 导入新书 / 更新已有书 | `Actions.actionHandleImport` | 用户选定的书名 | 先 flush；确认框 | `saveBookChecked` / `updateBook` |
| 条目快照保存与恢复 | `worldbook-snapshots.js` | 打开面板时的书名 | `updateBook` 内按磁盘内容读改写 | `saveBookChecked` |
| 随机组保存 | `worldbook-random.js` | 打开弹窗时的书名 | 同上 | `saveBookChecked` |
| 配套正则编辑/联动 | `worldbook-regex.js` | 显式书名 | 同上 | `saveBookChecked` |

这些链路按书名直写，不经过 `STATE.entries`，因此不会把 A 的内容写进 B；它们和条目写入共用 `queueWrite` 串行队列，避免同一条链上的读改写互相覆盖。

## 不在本插件范围内的写入

- SillyTavern 原生世界书编辑器及其 `saveWorldInfo` 调用：本插件不拦截、不接管。
- 其他扩展或脚本直接改世界书：同上。
- 布局、注入预测、统计等只读路径：不写世界书。

## 测试与未验边界

合成回归（`node --experimental-vm-modules --test tests/*.test.mjs`）里与本页相关：

- `tests/worldbook-write-guard.test.mjs`（14 项，内存宿主 + 可挂起读取）：A/B 延迟加载下的重排、批量、拖拽、增删、复制拒绝；正文弹窗跨书提交被拒；改名等待保存后切书不改到另一本；删书后迟到读回不授权、不复活；防抖旧列表不覆盖新增/删除/外部更新；排序弹窗取消不污染；换聊天撤销写权；保存失败保留可重试；加载中切模型读回重建统计。
- `tests/load-book-intent.test.mjs`（6 项）：ABA、慢 flush、关面板、换角色、过期列表、异步渲染被覆盖。
- `tests/worldbook-tokens.test.mjs`（28 项）：正常排队不算不可用；单条超时不算不可用；三槽全悬挂报不可用且晚 settle 恢复；跨代次占满预算时通知当前代。

未验：真实面板 DOM、原生保存与磁盘回读由独立复验完成；本机没有合成 SillyTavern 1.19.1 与 Chromium，拖拽、弹窗按钮、输入框事件只到接线层证据。原生调用无法中止时的槽位占用仍是已知限制。
