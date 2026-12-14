# 条目写入所有权：入口清单与验证边界

本页枚举本插件面板里所有会改写世界书的入口，写明每个入口从哪拿书名、过哪道校验、最后落到哪个原生调用。目的是让「同一份列表只能写回它自己那本书」这件事可核对，而不是靠逐个按钮打补丁。

校验只有一处：`worldbook-write-guard.js`。它记录当前已验证的 `{书名, 列表引用, 版本号}`：

- `beginLoad(book)`：`loadBook` 在第一个 await 之前调用，旧列表立即失去写权。
- `finishLoad(book, entries)`：读回条目、复核意图、重排完成之后调用，这一份列表才获得写权。
- `abandonLoad()`：意图过期、面板关闭、加载失败、删书时调用，写权保持为空。
- `capture()` / `stillOwned(token)` / `ownsBook(book)`：写入方取凭据与复核。

`Actions.verifiedEntryTarget(origin, token)` 是唯一的取凭据点：凭据必须对应同一版本、`STATE.entries` 仍是那份数组、`canEditEntries()` 仍成立、目标书没被删；`Actions.commitEntries()` / `flushPendingSave()` 在真正落盘前再核一次。

## 落盘方式：权威读取 + 三方字段合并 + 受检写入

条目写入不改用整表覆盖，也不经过宿主那条全局防抖。一次落盘分三步，全部在 `worldbook-io.js` 里：

1. **权威读取**：`readBookFromDisk(name)` 直接 `POST /api/worldinfo/get`（`cache: 'no-cache'`），读服务器上的文件，不吃 `loadWorldInfo` 的客户端缓存；读到后顺手把宿主缓存对齐。另一页面已经保存过的内容在这里一定看得到。
2. **三方字段合并 + 身份核对**：`API.saveEntryDiff(name, before, after)` 用「加载时看到的」「磁盘当前的」「面板里的」三份内容按字段比：只有自己改过、磁盘没动过的字段才写；两边都改过的保留磁盘版本并计入 `conflicts`；磁盘上已经没有的条目计入 `deleted` 冲突，不复活。条目身份分三档：代次相同（或代次都缺、正文三元组一致）算同一条，正常合并；代次不同算换了条目，**任何字段都不写**（`staleIdentity`），避免 uid 被复用后正文、关键词、`order`、`depth`、`position` 被写进别人的条目；代次都缺而三元组又变了算无法确认，仍只放行非开关字段，保留「同一条被外部改了正文、本页改 order」这种正常合并。
3. **受检写入**：`writeBookChecked(name, data)` 直接 `POST /api/worldinfo/edit`，等原生接口真的返回、检查状态码、对齐缓存、发 `WORLDINFO_UPDATED`（带「自己写的」标记，面板不必再整本重载），最后回读核对——磁盘内容和写进去的不一致就抛错，不当成保存成功。

这样处理后：

- 这期间新增的条目（本插件或外部写入）不会被旧列表抹掉；
- 这期间删除的条目不会被旧列表复活，本页改过的条目会报「已在别处被修改或删除」；
- 已被删掉的书不会被空书兜底重建（`saveBookEntries` 默认 `allowCreate: false`）；
- 宿主全局防抖不再参与：A 的保存不会被随后 B 的保存顶掉，4xx/5xx 也不会被当成成功。

插件自己的世界书写入都排在 `worldbook-regex.js` 的 `queueWrite` 串行队列上，不会和自己打架。快照、随机组、配套正则、迁移与导入更新都走 `updateBook()` / `saveBookChecked`：**锁内权威读取**之后只改自己那块扩展数据，不用这一页的旧缓存当整书基准。

## 待写状态：按书记录，成功后推进基线，失败不摘除

防抖里的编辑不再是一个全局变量，而是 `pendingWrites` 里按书各一条记录：`{ book, before, entries, status, revision }`。

- `before` 是**已经确认落盘**的基线，不是「第一次点进来时的样子」。一轮写成功之后，只有实际写出去的字段会推进到新值：下一轮从「已确认的内容」往前算，不会把刚写成功的 B 当成外部冲突，也不会因为改回原值就判成「没有变化」而静默丢掉；被冲突拒掉的字段仍留在旧基线，等用户处理。
- 失败时 `before` 保持不动，后续编辑与重试仍从这条基线算起——首笔失败的那笔不会因为后面保存成功而被当成已经写进去。
- 同一时刻只跑一轮写入；在途期间的新编辑留在同一条记录里，写完后发现 `revision` 变了就补一轮（`schedulePendingRetry`），不会留到下次换书。
- 只有「确认落盘且没有更新的编辑」才删除记录；`pendingSaveState()` 暴露每本书的状态供排查。

## 写入结果：区分全成、部分、冲突、失败、未写入

`Actions.commitEntries()` 返回 `{ ok, status, changed, changedUids, conflicts }`，`status` 为 `ok`（全成）/ `partial`（部分成功）/ `conflict`（有冲突但没写进去）/ `none`（没有变化）/ `failed`（请求失败）/ `rejected`（凭据失效）。

`Actions.reportWriteOutcome()` 按真实落盘结果提示：部分成功说「N 项已保存、M 项已有外部修改」，并**按磁盘重载面板**；排序弹窗、页头重排、拖拽重排、批量「一键启用不可递归」都走这一条，不再无条件提示成功。界面显示以落盘后的权威读取为准。

## 条目身份：代次认条目，三元组兜底

- `API.entryIdentity(entry)`：正文、关键词、名称，键序无关，用于粗判「还是不是那条」。
- `API.entryFingerprint(entry)`：代次 + 三元组，删除、复制按它核对来源。
- 代次表存在世界书顶层扩展块 `kelaodeEntryIds`（`uid → 代次`），不放进条目字段：原生编辑器整条覆盖某个条目时，条目里的附加字段会被一起冲掉，而顶层扩展块是整对象写回，不会被这种写法定点清除。`loadBook` 读入时把代次贴到条目上供合并判断使用。
- `createEntry` / `copyEntry` 登记新代次；`deleteEntries` 清掉对应登记。

据此：

- **删除**：`deleteEntries` 支持 `{ uid, identity }`，指纹对不上就跳过并报 `stale`，不按 uid 删掉现在那一条；书里已经没有的报 `missing`。
- **复制**：`copyEntry(name, uid, identity)` 在锁内核对来源指纹，不符返回 `stale`、来源没了返回 `deleted`，不会把过期正文复制成新条目。
- **合并**：见上面的三档判定。uid 被重新分配后，旧列表对它的所有字段写入一律被拒。
- 原生编辑器或其他插件重新分配 uid 后，旧列表的破坏性操作一律被拒；同一条的正常跨页合并仍按字段走，不误伤。

## 增删复制：先抓凭据，再等保存，切书就取消

`Actions.settleBeforeStructureChange()` 在**动手前**用 `EntryWrites.capture()` 拿到 `{书名, 列表引用, 版本号}`，然后才 `flushPendingSave()`；flush 回来后用 `verifiedEntryTarget(origin, token)` 复核同一份凭据。所以：

- 等待保存期间切了书 → 这次增删复制**取消**（提示「已切换到其他世界书，这次操作没有执行」），不会落到新选中的书；
- 已经发出的那笔编辑仍按原书落盘，不跟着取消；
- 真正写盘前，在队列回调里用 `stillOwned(target)` 再核一次（排队期间又换书也不写）；
- 新条目的 uid 由 `API.createEntry` 按**磁盘上当前最大 uid** 往下排，不和另一页面撞号；删除只按 uid 删磁盘上确实存在的那条。

## 宿主边界（需要事务支持才能彻底解决）

原生接口没有版本号、没有 CAS、没有事务：

- `POST /api/worldinfo/edit` 是整文件原子写，先读后写之间仍有几十毫秒的间隙。第三方恰好在这个间隙写同一本书时，后写覆盖前写——插件无法检测，只能缩小窗口（读之前不做别的事、读完立刻写）。
- 写后回读能发现「我们写完之后又被别人改过」（会报保存失败、保留待写快照、可重试），但发现不了「我们在别人之后写、把别人盖掉」。
- 要彻底消除，需要宿主提供条目级/书级版本号与条件写入（`If-Match` 语义）或事务接口；本插件不拦截原生编辑器，也不全局劫持宿主的保存函数。

## 条目级写入（从当前列表派生）

| 入口 | 代码 | 目标书来源 | 校验 | 落盘 |
| --- | --- | --- | --- | --- |
| 卡片编辑（评论/深度/顺序/位置/开关/蓝绿灯） | `Actions.updateEntry` | 取凭据时登记的书 | `verifiedEntryTarget('entry-edit')` | 1.5 秒防抖后按改前快照做字段合并 |
| 未落盘的编辑被切走 | `Actions.flushPendingSave` | 已登记的书与快照 | 先摘下待写、失败放回可重试 | 立即 `saveEntryDiff` |
| 正文弹窗保存 | `Actions.applyEntryDraft` | 打开弹窗时的书 | 打开时取凭据，提交时一次校验正文与关键词 | 字段合并；失效时弹窗保持打开、草稿不丢 |
| 页头「按上下文逻辑重排」 | `Actions.sortByPriority` | 取凭据时登记的书 | 取凭据 + 落盘前复核 | 改前快照 + 字段合并 |
| 分组排序弹窗「保存」 | `Actions.saveEntryOrder(token, orders)` | 打开弹窗时的书 | 打开时 `capture()`，保存时 `stillOwned(token)` | 拖动只改弹窗私有副本；确认时从已确认基线算出新列表再落盘，共享列表在成功后才按磁盘重载 |
| 列表拖拽重排 | `Actions.reorderEntry` | 取凭据时登记的书 | 取凭据 + 落盘前复核 | 同上，副本上换位后再合并 |
| 新建条目 | `Actions.addNewEntry` | 动手前抓的凭据 | flush 后复核；写盘前队列里再核 `stillOwned` | `API.createEntry`（uid 取磁盘最大 +1），仅在仍持有写权时重读 |
| 删除条目 | `Actions.deleteEntry(uid)` | 同上 | 同上 + 条目身份核对 | `API.deleteEntries` 带身份删除，身份不符拒写并提示 |
| 复制条目 | `Actions.duplicateEntry(uid)` | 同上 | 同上 + 条目身份核对 | `API.copyEntry`（uid 取磁盘最大 +1），来源过期拒写 |
| 批量「一键启用不可递归」 | `Actions.batchSetExcludeRecursion(uids, true, token)` | 打开警告弹窗时的书 | 打开时 `capture()`，提交时 `stillOwned(token)` | 副本上算改动再合并；失败不污染共享列表，弹窗保留可重试 |

失败表现统一为：不落盘、不排队保存，弹出「世界书正在加载，完成后再操作」或「这份列表已不是当前世界书的，未写入磁盘」，并在插件日志里记一条带 `origin` 的 warn。卡片输入框的拒绝是静默的，避免打字时反复弹提示。防抖保存失败时保留改前快照与待写列表，可以再次 `flushPendingSave()` 重试，不会静默丢编辑。

## 书级操作与上下文

| 入口 | 代码 | 目标书 | 校验 | 落盘 |
| --- | --- | --- | --- | --- |
| 编辑页菜单「重命名世界书」 | `Actions.actionRename` | 确认前锁定的书 | 确认前取凭据；flush 期间被换书即取消；书级操作单飞 | `API.renameWorldbook` |
| 编辑页菜单「删除世界书」 | `Actions.actionDelete` | 同上 | 同上 | `API.deleteWorldbook` |
| 管理页直接删书 | `Actions.deleteBookDirectly(book)` | 列表项上的书名 | `markBookDeleted()` 撤销挂起加载与写权 | `API.deleteWorldbook` |
| 换角色 / 群 / 聊天 | `Actions.handleContextSwitch` | 当前书 | `contextEpoch` 递增，撤销旧写权与统计，再按新身份重读 | 不直接写；编辑需重新验证后才启用 |
| 导入新书 / 更新已有书 | `Actions.actionHandleImport` | 用户选定的书名 | 先 flush；确认框 | `saveBookChecked` / `updateBook`（锁内权威读） |
| 条目快照保存与恢复 | `worldbook-snapshots.js` | 对话打开时的书名 | `updateBook` 锁内权威读取，只改自己的扩展块 | `saveBookChecked` |
| 随机组保存 | `worldbook-random.js` | 打开弹窗时的书名 | 同上（组成员变化会拒绝并要求重开） | `saveBookChecked` |
| 配套正则编辑/联动 | `worldbook-regex.js` | 显式书名 | 同上 | `saveBookChecked` |
| 正则迁移 + 失败补偿 | `worldbook-regex.js` `moveExisting` | 显式书名 | 锁内权威读；补偿只按本次新增的 id 撤销 | `saveBookChecked` |

这些链路按书名直写，不经过 `STATE.entries`，因此不会把 A 的内容写进 B；它们和条目写入共用 `queueWrite` 串行队列，避免同一条链上的读改写互相覆盖。

## 不在本插件范围内的写入

- SillyTavern 原生世界书编辑器及其 `saveWorldInfo` 调用：本插件不拦截、不接管。
- 其他扩展或脚本直接改世界书：同上。
- 布局、注入预测、统计等只读路径：不写世界书。

## 测试与未验边界

合成回归（`node --experimental-vm-modules` 逐个文件跑，共 151 项通过）：

- `tests/worldbook-write-guard.test.mjs`（14 项，内存宿主 + 可挂起读取）：A/B 延迟加载下的重排、批量、拖拽、增删、复制拒绝；正文弹窗跨书提交被拒；改名等待保存后切书不改到另一本；删书后迟到读回不授权、不复活；防抖旧列表不覆盖新增/删除/外部更新；排序弹窗取消不污染；换聊天撤销写权；保存失败保留可重试；加载中切模型读回重建统计。
- `tests/worldbook-io.test.mjs`（6 项）：权威读取绕开缓存、受检写入等响应并回读核对、非 2xx 抛错、回读不一致报错、`stableStringify` 与键序无关、删书后缓存摘除。
- `tests/r6-write-chain.test.mjs`（7 项）：跨页面另一页改过的字段与新增条目都保住；两边同改一个字段报冲突并保留磁盘版本；别处已删报删除冲突且不复活；新增按磁盘最大 uid；删除不带走外部新增；整表保存以磁盘为基准合并；书没了不写。
- `tests/r6-structure-capture.test.mjs`（5 项）：等待保存时切书 → 新建/删除/复制全部取消、编辑仍写回原书、B 完全不被碰；不切书时照常执行；保存失败时取消且待写快照保留。
- `tests/r7-save-chain.test.mjs`（8 项）：首笔失败后继续编辑、重试一次写回两笔；失败期间基线不被替换；失败状态保留到确认落盘；排序/批量的 `partial`/`conflict` 结果与提示；uid 复用后开关字段被拒而普通字段照常合并；删除/复制按身份拒绝过期操作。
- `tests/r8-save-chain.test.mjs`（10 项）：在途编辑后按确认内容重放（A→B→C）、改回原值也要真的写一次（A→B→A）、成功后只推进实际写入的字段、失败时基线不动；排序弹窗与批量首笔失败后重试会重新发请求且不污染共享列表；书级代次下正文/关键词/order/depth/position 五条写入路径都拒绝写进复用 uid 的新条目，同一条被外部改正文时非重叠字段仍合并；新建/复制登记代次、删除清登记；指纹不一致的删除被拒。
- `tests/load-book-intent.test.mjs`（6 项）：ABA、慢 flush、关面板、换角色、过期列表、异步渲染被覆盖。
- `tests/worldbook-tokens.test.mjs`（28 项）：正常排队不算不可用；单条超时不算不可用；三槽全悬挂报不可用且晚 settle 恢复；跨代次占满预算时通知当前代。

本机 st-lab 原生回归（真实面板 + 原生接口 + 磁盘哈希回读，baseline / cloud 两种模式）：`st-lab/tools/dogg-p0-repro.mjs` 的 `r7-1..r7-4` 覆盖首笔失败、快照/随机组/正则覆盖、uid 复用、排序与批量部分冲突；`r8-1..r8-3` 覆盖同一条目连续编辑三组、uid 复用后五个字段与控制组、排序与批量在原弹窗重试；`r1..r5` 覆盖等待保存后切书、跨书快速保存、双页面并发、保存失败与连续操作、旧数据兼容；另有 390px 触屏编辑。

未验：宿主机无 CAS 时的读写间隙竞态（见上一节，需要宿主事务支持）；真实第三方插件同书并写；双重正则与切卡撤销；移动端拖拽手势；外部以「删除后重建」方式复用 uid 且新条目也从未经本插件创建时的身份判定（没有代次可依，只能按三元组，维持原有合并语义）。
