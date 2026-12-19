# 条目写入所有权：入口清单与验证边界

本页枚举本插件面板里所有会改写世界书的入口，写明每个入口从哪拿书名、过哪道校验、最后落到哪个原生调用。目的是让「同一份列表只能写回它自己那本书」这件事可核对，而不是靠逐个按钮打补丁。

校验只有一处：`worldbook-write-guard.js`。它记录当前已验证的 `{书名, 列表引用, 版本号, 书实例代次}`：

- `beginLoad(book, { incarnation })`：`loadBook` 在第一个 await 之前调用，旧列表立即失去写权；凭据带上实例代次。
- `finishLoad(book, entries, { incarnation })`：读回条目、复核意图、重排完成之后调用，这一份列表才获得写权。
- `abandonLoad()` / `invalidate()`：意图过期、面板关闭、加载失败、删书时调用，写权保持为空。
- `invalidateBook(book)`：只作废指定书（管理页删乙书不撤销甲书的凭据）；`reserveBook/releaseBook/isReserved` 是书级操作（删除/改名/覆盖导入）的预留，预留期间拿不到这本书的新凭据，别的书不受影响。
- `capture()` / `stillOwned(token)` / `ownsBook(book)`：写入方取凭据与复核。

`Actions.verifiedEntryTarget(origin, token)` 是条目写入唯一的取凭据点：凭据必须对应同一版本、`STATE.entries` 仍是那份数组、`canEditEntries()` 仍成立、目标书没被删；`Actions.commitEntries()` / `flushPendingSave()` 在真正落盘前再核一次。

## 落盘方式：权威读取 + 三方字段合并 + 受检写入

条目写入不改用整表覆盖，也不经过宿主那条全局防抖。一次落盘分三步，全部在 `worldbook-io.js` 里：

1. **权威读取**：`readBookFromDisk(name)` 直接 `POST /api/worldinfo/get`（`cache: 'no-cache'`），读服务器上的文件，不吃 `loadWorldInfo` 的客户端缓存；读到后顺手把宿主缓存对齐。另一页面已经保存过的内容在这里一定看得到。
2. **三方字段合并 + 身份核对**：`API.saveEntryDiff(name, before, after)` 用「加载时看到的」「磁盘当前的」「面板里的」三份内容按 UID 判一次身份，再逐字段比：只有自己改过、磁盘没动过的字段才写；两边都改过的保留磁盘版本并计入 `conflicts`；磁盘上已经没有的条目计入 `deleted` 冲突，不复活。身份只有 `same`（同标且各自唯一）和 `compatible`（双无标且整条持久数据一致）允许合并；`stale-target` / `ambiguous` / `needs-relocate` 一律拒整 UID，避免 uid 被复用后正文、关键词、`order`、`depth`、`position` 被写进别人的条目。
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

## 会话引擎（R9 阶段 A，默认启用）

条目编辑的写入真源从「一份可变列表 + 待写记录」换成**按书的会话 + 字段级编辑意图**。旧路径（`pendingWrites`）保留作回退，两条路径在 `init()` 里二选一，运行中不切换、失败也不自动降级。

`worldbook-session.js` 把四层状态分开：

| 层 | 含义 | 谁写 |
| --- | --- | --- |
| `observed` | 最近一次权威读到的内容 | 只有带令牌的读结果 |
| `origin` | 编辑起点（比较基准） | 这个字段第一次编辑时，控件**实际展示**的那份值（连同条目身份）；同一轮内确认后按字段推进 |
| `intents` | 字段级意图 `{seq, field, value, originValue}` | 用户动作；只在回执序号匹配或用户丢弃时删除 |
| `confirmed` | 已确认写入、磁盘读取可能还滞后的字段值 | 写入确认后 |

面板列表是**派生物**：`observed` 之上叠 `confirmed` 再叠 `intents`。所以重载、切书往返、外部更新事件都不会把草稿冲掉，也不会把磁盘里的旧值当成新编辑。

**起点按「书实例, UID, 字段」取展示值**（R9-A2）：`updateEntry` 把 `before`（面板里这份条目，和控件同一口径）作为展示快照传给 `setIntent`，起点取 `before[field]`，不是后台 `observed`。所以另一页已经把这条改成 X、本面板还显示 A 时，用户改 C 得到的是「X 是第三方值」→ 保盘 X、草稿 C（origin A）、零新 POST；等面板真的显示 X 之后，同样的操作才正常写 C。同一条目的 order 在途，不会替 comment 选起点。

**已接受的值差量同步到面板**（R9-A2）：核对通过后，不在本批意图里、当前也没有被聚焦的字段，由 `UI.applyEntryFields()` 直接改控件再镜像回 `STATE`（不整表重绘）；正在输入、有本地意图、或弹窗里的正文/关键词保持原显示与原起点。面板和控件因此不会分叉——「界面看到的」就是写入层拿来比较的基准。

写入流程：`beginBatch()` 冻结书实例、条目起点、字段原值与发送值 → 全局写队列内复核 → 权威读 → `buildSessionPatch` 按「身份先于值比较」算补丁 → 整书写 → 确认读 → 逐字段回执。回执只清**序号不大于本批**的意图；更新的输入保留，并把比较起点推进到本次确认值。

**自动补写按会话调度**（R9-A1）：一轮写完后只要还有未结意图，就按「这本书」排下一轮，不再看 legacy `pendingWrites`；在途期间的新输入一定会在本轮结束后自动补上。失败按书退避（首次 3.5 秒、之后翻倍、最多 5 次自动尝试），用户新输入立即清掉退避；`unverified` 不参与自动重放。

回执分四态，结构操作遇到后两种不重放：

| 状态 | 含义 | 后续 |
| --- | --- | --- |
| `posted-verified` | 2xx 且回读核对通过 | 推进基线、清意图；锁外发一次兼容的 `WORLDINFO_UPDATED` |
| `posted-unverified` | 2xx 但回读失败/不一致 | 保留原发送批次，会话标 `unverified`，草稿保留 |
| `unknown` | 请求抛错/超时（可能已提交） | 同上，**不自动重放**新建/复制/删除 |
| `not-sent` / `failed` | 本地没过校验 / 服务端明确非 2xx | 草稿保留、按书退避重试 |

**未确认的出口**（R9-A2）：`unverified` 不是死状态，但只有**成功的权威读**能结清它。切回这本书时先跳过快跑的 flush 核对，由加载自己的直读兼做核对（同一次切换只发一次 GET），磁盘等于发送值 → 确认并退出、补发一次按批次去重的兼容通知；等于原值 → 保留意图、下一轮正常重写；是第三方值 → 进冲突箱、磁盘优先、不发成功通知；读失败 → 保持 `unverified`。宿主 `loadWorldInfo` 的缓存（503 时照样返回旧内容）只配临时只读展示：不 `observe`、不核销、不写宿主缓存、不授写权、不发事件。核对本身不发写请求，结构操作在核对完成前仍然禁入。

**按冻结回执结算**（R9-A3）：`markUnverified` 冻结的是整批回执，恢复时不再重新遍历意图重新猜。原计划里 `write` 的字段才按盘值分「发送值 / 原值 / 第三方值」，原 `conflict`/`reject` 直接保留当时的磁盘证据进草稿箱、退出自动写队列，`already` 不算这一批写入、也不参与成功通知。所以「一条冲突 + 一条写成功」的混合批次恢复后：盘上是别人的值 + 自己的 42，草稿仍是 `local C / disk X / origin A`，总 edit 1、通知 1，冲突字段不会再被自动写出去；没发出去的字段更不能凭据它发成功通知。冻结批次里缺回执的意图一律保守留着，不猜。

**already 不是已确认写入**（R9-A4）：`already` 只说明「计划时盘上恰好相等」，这一笔从没写出去。回执只结清本批意图，不写 `confirmed`、不推进起点——否则之后更晚读到的 X 会被这份旧值盖住，手动重载也救不回来。发送之后又改过的输入保持它自己的真实起点，下一轮按最新盘值重新判定（冲突就保盘留稿）。回执影响视图时把 UID 加进 `panelSync`，由差量同步按需比对，不靠刷新或多发 GET。

**恢复通知不挡发布**（R9-A3）：有效直读一被接受，就在同一个同步段把宿主缓存对齐（`acceptBookSnapshot`），之后才做核对与通知。通知的 `await` 期间别的页面再写、本页再加载，都不会被这份旧快照回填；加载恢复后还要重新核对加载意图与最新读，过期的那次不再碰界面。

**弹窗只交改过的字段**（R9-A3）：`worldbook-popup.js` 用「打开时的正文文本 + 关键词原文 + 原始数组」做差分，只有真的改过的字段才进补丁；关键词没动或改回原样时完全不解析、不写回。带逗号的关键词（`/foo{1,3}/`）不会再被 join/split 拆形，凭据失效时弹窗保持打开、草稿不丢。

**弹窗的比较起点是控件实际值**（R9-A4）：控件先建成空壳，再用 `.value` 赋原始正文与关键词，拿赋值后的控件值当起点。HTML 解析会把 CRLF 归一成 LF、还会吃掉紧跟 `<textarea>` 的第一个换行，直接拿原始字符串比会把「没动过」误判成修改（旧数据条目无操作保存也会写一次）。只改关键词时正文逐字符不变，真改正文才发写请求。

**面板同步只碰变过的条目**（R9-A3）：`observe()` 在原有遍历里比对影响行内控件的字段，把变过的 uid 记进 `panelSync`；`syncSessionPanel` 只处理这些 uid，单字段保存不再整表展开/扫描。聚焦中的控件、有本地意图的字段这一轮跳过并留着下次同步；整表重绘（重载、冲突刷新）后直接清空这份记录。

**列表生成时顺带建索引**（R9-A4）：`indexPanelEntries()` 在 `loadBook` / `applySessionView` 生成列表时建一次 uid→条目索引，保存阶段只按变化 UID 查表，不再遍历 `STATE.entries`。索引跟着那一份数组的引用走，列表一换即失效，不按书名长期复用。

其他要点：

- 切书不等在途、不因别的书失败而取消；本书未结算的意图留在会话里，回来时按草稿恢复。切角色/聊天也不等待在途保存（后台继续写），页面先进新上下文。
- 迟到读按「读序号 + 会话代号 + 写入代次」三重校验丢弃，不写 `observed`、不写宿主缓存、不渲染（`readBookFromDisk(name, { syncCache: false })` 把读与缓存写回拆开，接受后才 `acceptBookSnapshot`）。读令牌在请求发出**之前**取；加载时若被更晚的读或写核对抢先，会重读（最多 3 次），而不是取消这次加载。
- 写后核对分两件事（R9-A2）：本批字段用**任意**新于 POST 的快照结算；整本书的观测、宿主缓存与通知负载只认**仍然有效**的那份（否则改用会话已接纳的更新快照）。核对回包被挂住期间另一页写入并重载，放行后不会把旧值倒灌回缓存、观测或事件。
- 兼容通知按「书 + 实例 + 会话实例 + 批次」去重，锁外发一次，负载取最新已接受快照；纯读取、未确认、没写过的批次不发。
- 没有补丁（`already-equal` 或纯冲突）时也接受那份权威 disk，界面与宿主缓存不会停在旧值；只有本批新增的冲突才提示和重绘，历史冲突不重复警告。
- 冲突草稿进**全局** `ConflictStore`，ID 全库唯一，不随会话 LRU/TTL 消失，`Actions.conflictsState()` / `dropSessionConflict(id)` 可取；超过软上限只提示不丢弃。
- 会话回收：干净会话按 TTL（30 分钟）+ LRU（8 本）淘汰；当前面板正在编辑的那本书被钉住不回收，万一会话仍丢了，会用面板实际显示的列表恢复观测。脏/失败/未确认/有批次的一律不静默淘汰。
- 本插件确认删除或覆盖导入一本书时，该书的会话立即作废（未结草稿转成孤立草稿）、实例代号递增、迟到回执作废；同名新建是另一个实例，不继承旧意图与旧起点。完整实例识别仍留给阶段 B。

## R9-B2：书实例先于 UID、共用结构屏障、书级操作

**书实例（incarnation）**：每本书有实例代次 `incarnationOf(book)`，`sessionFor(book)` 按它建会话；`beginLoad/finishLoad` 与所有票据都带它。`sessionFlights` 存 `{ session, promise }`，旧实例的 Promise 不得阻塞或清掉同名新实例的 flight。`markBookDeleted(book)` 只作废这一本：旧会话标 orphan（草稿留冲突箱，reason `book-deleted`）、代次 +1、`EntryWrites.invalidateBook(book)`、摘宿主缓存、清该书的加载意图；`reviveBook(book)` 作废旧会话并换代、清未确认票据。同名重建/导入覆盖是另一个实例，旧意图、旧起点、迟到回执都不继承。

**有效权威读区分缺书/失败**：`readBookFromDiskResult(name)` 返回 `{status:'ok'|'missing'|'error', data, error}`；只有权威读明确 404 才是 missing，超时/坏 JSON/非 2xx 都是 error。load 时 missing → `markBookDeleted`；error → 不观测、不写缓存、不授写权，旧会话与待写保留，缓存只配临时只读展示；ok 时先做疑似整体替换判定（`isSuspectedReplacement`：旧书有非空标记集合而新书没有任何旧标记、身份结构明显换了才换代；单条变化/丢标/表丢失/普通重载不算），疑似替换只换一次代后重读观测。

**共用结构屏障**：新建/复制/删除/排序/批量/整表重排都走 `runStructureOperation(ticket, planner)`：
1. 同书有未确认结构操作 → 先只读核对，已生效结清一次、明确未生效允许重新发起、证据不足继续阻止；绝不重放。
2. 锁外只等本书自己的待写（`flushBookSession` / legacy `flushPendingSave`），别的书在途不挡。
3. 锁内复核票据（token、书、incarnation、上下文版本、加载意图、当前会话实例）→ 权威读 → 计划（`planCreateEntry/planCopyEntry/planDeleteEntries/planFieldChanges/planSortGroups`）→ **紧贴 POST 前再读一次权威盘面**，整书必须仍是计划所用的那份，否则取消 → `postBook` → 回读核对。
4. 锁内不调 notify/acceptBookSnapshot/loadBook/UI；锁外按结果发布会话、缓存、面板，并补一次按 opId 去重的兼容通知。
5. 结果未知（断线/超时）或 2xx 后核对不到 → 保留原 opId、目标与后置条件在 `unconfirmedStructure`，后续操作先只读核对；刷新/load 的权威读核实后结清或允许重新发起，不因 TTL/关面板/只有缓存解除。

**目标证据**：`captureStructureEvidence(uids, token)` 冻结每行的 uid、实际键、标记及唯一性、整条持久内容快照（`entrySnapshot`，含非展示字段）；删除/复制要求身份与完整快照都匹配，旧 UID 只换非展示字段也取消。`captureSortGroups(token)` 在弹窗打开时冻结各组成员、分组键（位置 + @D 深度）与原 order；保存按组为原子单位，同组任一成员身份/成员集合/order 冲突则整组不写，独立组照写，跨组按组报部分。批量不可递归逐项回执，部分成功按项报告，冲突进草稿箱。

**书级操作**：`deleteBookWithBarrier(book)`（管理页删除、编辑器删除、随角色删除共用）先预留这本书 → 等本书待写 → 锁内确认时版本对照（等待期间外部改动需重新确认；自己的待写不算外部改动）→ 删除 → 确认后才作废旧实例；明确失败解除预留并保稿；结果未知先只读核对，核对不了保留预留。新建/改名目标名在锁内权威查重；`renameWorldbook` 返回 `{ok, stage, error, oldExists, newExists}`（写新并读回核对后才删旧；删前复核旧书；部分成功保留可用副本并如实报告两名状态，不自动删副本/重跑）。导入先校验文件与 UID，再冻结目标与 updateRegex 选择；覆盖导入只换代一次，进入的条目逐一换全新标记，旧顶层表只透传；旧草稿留冲突箱，不写进新书。

**R9-B2.1 定向修复**：删除与改名在预留后都先做权威读取，`error` 立即终止并释放预留、保留草稿，`missing` 明确作废旧实例；最终复核再次区分 `ok/missing/error`，`error` 零破坏性调用并释放预留，`missing` 不调用删除/改名，删除按已不存在结清、改名作废旧实例。两种引擎都冻结确认基线与本页待写值（会话意图/在途批次或 legacy `pendingWrites`），自己的正常修改落盘后不算外部改动；版本对照同时覆盖条目与顶层非 entries 字段。导入在第一个 `await` 之前冻结上下文票据（epoch、加载意图、当前书、角色/群/聊天），确认前用权威读取判定 `new`/`overwrite` 并冻结覆盖基线、本页待写与 `updateRegex` 选择；新建等待期间出现同名书立即取消并提示重新发起；覆盖确认或等待期间目标被改、缺失或同名重建时取消，旧确认不复用、不自动降级新建；导入结果未知被后续权威读结清时释放导入预留。原记录的未验边界仍保留：宿主无 CAS，最终读取到 POST 之间的并发窗口无法由客户端封死；外部删除后以完全相同内容同名重建无法与原文区分；legacy 无行证据时补标放行只依据本页确实写过该条目。

**未接通（留给 B3）**：弹窗打开基准与 B3 目标复核、随机组/快照/配套正则的操作目标核对、冲突差异 UI。旧引擎只留隔离对照。

## 写入结果：区分全成、部分、冲突、失败、未写入

`Actions.commitEntries()` 返回 `{ ok, status, changed, changedUids, conflicts }`，`status` 为 `ok`（全成）/ `partial`（部分成功）/ `conflict`（有冲突但没写进去）/ `none`（没有变化）/ `failed`（请求失败）/ `rejected`（凭据失效）。

`Actions.reportWriteOutcome()` 按真实落盘结果提示：部分成功说「N 项已保存、M 项已有外部修改」，并**按磁盘重载面板**；排序弹窗、页头重排、拖拽重排、批量「一键启用不可递归」都走这一条，不再无条件提示成功。界面显示以落盘后的权威读取为准。

## 条目身份：条目自身标记是唯一凭据（R9-B1）

- 纯函数集中在 `worldbook-identity.js`：`indexBook` / `captureTarget` / `judgeTarget` / `freshTag` / `planEntryDiff`。`api.js`、会话、写入计划与测试工具都从这里取同一套判定，不再各写比较器。
- 只认条目自身的 `kelaodeEntryId`。顶层 `kelaodeEntryIds` 只做只读诊断：缺失、残留、与条目相反都不参与放行或否决，也不新建、不更新、不删键。`entriesFromBookData` 与 `loadBook` 都取消了表回填。
- 身份先按「同书实例、同 UID」定位，再按矩阵判：

| 起点 / 当前 | 结论 | 处理 |
| --- | --- | --- |
| 两边同标且各自唯一 | `same` | 进入阶段 A 的逐字段三方比较 |
| 换标、丢标、缺条、移到别的 UID | `stale-target` | 拒整 UID，不按标记追到别的 UID |
| 任一侧重复、坏标、键/uid 冲突 | `ambiguous` | 拒受影响 UID；无关 UID 仍结算 |
| 双无标且整条持久数据一致 | `compatible` | 允许真正改动，同一 POST 补一个新标记 |
| 双无标但任一持久字段变化 | `needs-relocate` | 拒整 UID，本地草稿留冲突箱 |

整条比较以原始持久字段为准：对象键序稳定、数组保序，未知扩展原样保留，缺失与 `null` 保持区别；仅对宿主/面板共有的缺省字段按同一套默认值解释。身份标记是凭据，`updateEntry` / `setIntent` / 通用 patch / `saveEntryDiff` 都不接受修改。

- **合并**：`same` 走 write/already/conflict；`compatible` 只在真有业务写入时同笔补标。纯 already、纯冲突、拒绝、只读、未触碰 UID 一律不补标、不发 POST。混合批只写合法 UID。
- **删除 / 复制**（结构入口，B2 继续接）：仍支持 `{ uid, identity }` 与指纹核对，不符报 `stale`，不按 uid 动现在那一条；B1 未改这两条链路，旧表登记暂按原样保留，B2 再统一切换。
- **核对与恢复**：写后回读先验证同 UID、唯一性、本批预期标记，再比字段。身份失效时即使磁盘值碰巧相等也不能确认，不发成功通知；同一可信旧标下按发送值 / 原值 / 第三值分别判 `confirmed` / `not-written` / `conflict`。`not-written` 的首次补标例外只适用于本批新增标记且整条仍是起点原值；原来有标却丢标、预期证据丢失时不能凭相等值确认。核对读失败继续保持 `unverified`，结构操作不重放。

**行身份与弹窗（B1.1）**：列表真正安装（加载、冲突刷新）时，会话为每一行冻结 `{uid, 实际键, 当时自有标记及唯一性, 无标原始快照}`。`observe` 只更新观测索引，不把最新标记灌回旧行；只有本批已核实的补标能沿同一行推进。差量同步把新值写进控件时同步更新该行展示快照。弹窗打开时另外捕获目标证据，提交时带回；旧行/旧弹窗与当前目标不一致就拒写保稿，主动重开最新目标后仍可编辑。

**严格目标与写入键（B1.1）**：宿主条目的键只接受规范十进制；显式非法 uid、键/uid 错位、别名键（如 `01`）都闭锁为不可写目标，不能再退回键值或静默折到另一条。异常行丢弃前先收集它占用的标记与 uid，重复标记不会被漏检；受影响的干净目标也按 `ambiguous` 处理。写入计划带回每个 UID 的实际键，`applySessionWrites` / `saveEntryDiff` 落盘前再断言键上那条的 uid 仍是身份判定对象，不一致就不写。

**身份拒绝与草稿（B1.1）**：一个 UID 被判身份失效后，不再依赖「该字段恰好仍有一个同 seq 旧意图」；`applyReceipts` 先按 UID 汇总身份拒绝，一次隔离该 UID 的全部旧目标意图（含发送之后才输入的更高 seq），逐字段去重取证后停止自动重试。冻结回执只对当时包含的意图有效，更高 seq 续写按恢复时的最新盘面取证。冲突草稿最小携带 `seq`、原值存在性/值、磁盘存在性/值、预期标记；缺失与 `null` 用存在性字段区分，导出两次与 JSON 往返不丢。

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
| 分组排序弹窗「保存」 | `Actions.saveEntryOrder(token, orders, groups)` | 打开弹窗时的书 | 打开时 `capture()` 并 `captureSortGroups(token)` 冻结各组成员/位置深度/原 order；锁内复核票据与组 | 按组原子计划（同组任一成员冲突整组不写），独立组照写，跨组报部分 |
| 列表拖拽重排 | `Actions.reorderEntry` | 取凭据时登记的书 | 取凭据 + 结构屏障 | 字段差异计划，副本上换位后再合并 |
| 新建条目 | `Actions.addNewEntry` | 动手前抓的凭据 | 结构屏障（等本书 flush → 锁内复核 → 权威读 → POST 前复核） | `planCreateEntry`：uid 取锁内磁盘最大 +1、全新标记，写后核对 UID+标记+内容 |
| 删除条目 | `Actions.deleteEntry(uid)` | 同上 | 同上 + `captureStructureEvidence` 冻结身份与整条持久快照 | `planDeleteEntries`：身份或快照不符拒写，只删目标、旧表原样 |
| 复制条目 | `Actions.duplicateEntry(uid)` | 同上 | 同上 + 冻结来源证据 | `planCopyEntry`：新 UID + 全新标记，来源过期拒写 |
| 批量「一键启用不可递归」 | `Actions.batchSetExcludeRecursion(uids, true, token, targets)` | 打开警告弹窗时的书 | 打开时 `capture()` 并冻结每个目标证据；提交时复核票据 | 逐项回执（`planFieldChanges`），部分成功按项报告，冲突进草稿箱，弹窗保留可重试 |

失败表现统一为：不落盘、不排队保存，弹出「世界书正在加载，完成后再操作」或「这份列表已不是当前世界书的，未写入磁盘」，并在插件日志里记一条带 `origin` 的 warn。卡片输入框的拒绝是静默的，避免打字时反复弹提示。防抖保存失败时保留改前快照与待写列表，可以再次 `flushPendingSave()` 重试，不会静默丢编辑。

## 书级操作与上下文

| 入口 | 代码 | 目标书 | 校验 | 落盘 |
| --- | --- | --- | --- | --- |
| 编辑页菜单「重命名世界书」 | `Actions.actionRename` | 确认前锁定的书 | 确认前取凭据；等本书待写；锁内目标名查重 + 确认时版本对照；`API.renameWorldbook` 返回 `{ok, stage, oldExists, newExists}` | 写新并核对后才删旧；成功旧名失效、新名独立 |
| 编辑页菜单「删除世界书」 | `Actions.actionDelete` | 同上 | 走 `deleteBookWithBarrier` | `API.deleteWorldbook` |
| 管理页直接删书 | `Actions.deleteBookDirectly(book)` | 列表项上的书名 | 走 `deleteBookWithBarrier` | 同上 |
| 随角色删除世界书 | `registerCharDeleteListener` | 角色绑定/主书 | 走 `deleteBookWithBarrier`；弹窗等结果再关闭 | 同上 |
| 换角色 / 群 / 聊天 | `Actions.handleContextSwitch` | 当前书 | `contextEpoch` 递增，撤销旧写权与统计，再按新身份重读 | 不直接写；编辑需重新验证后才启用 |
| 新建世界书 | `Actions.actionCreateNew` | 用户输入的书名 | 锁内权威读确认名称不存在 | `API.createWorldbook` |
| 导入新书 / 更新已有书 | `Actions.actionHandleImport` | 用户选定的书名 | 入口冻结上下文；确认前权威读判定新建/覆盖并冻结基线、本页待写与 updateRegex；锁外等本书在途；锁内复核目标版本/存在性与上下文，导入旧标全部换新；不降级、结果未知先隔离 | `postBook` + 回读核对；确认成功后一次 `reviveBook` |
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

合成回归（`node --experimental-vm-modules` 逐个文件跑，共 283 项通过；R9-B1.1 后）：

- `tests/worldbook-write-guard.test.mjs`（14 项，内存宿主 + 可挂起读取）：A/B 延迟加载下的重排、批量、拖拽、增删、复制拒绝；正文弹窗跨书提交被拒；改名等待保存后切书不改到另一本；删书后迟到读回不授权、不复活；防抖旧列表不覆盖新增/删除/外部更新；排序弹窗取消不污染；换聊天撤销写权；保存失败保留可重试；加载中切模型读回重建统计。
- `tests/worldbook-io.test.mjs`（6 项）：权威读取绕开缓存、受检写入等响应并回读核对、非 2xx 抛错、回读不一致报错、`stableStringify` 与键序无关、删书后缓存摘除。
- `tests/r6-write-chain.test.mjs`（8 项）：跨页面另一页改过的字段与新增条目都保住；两边同改一个字段或双无标整条变化时拒整 UID 并保留磁盘版本；别处已删报删除冲突且不复活；键错位/别名键在真实 `saveEntryDiff` 里 0 写且原始 JSON 不变；新增按磁盘最大 uid；删除不带走外部新增；整表保存以磁盘为基准合并；书没了不写。
- `tests/r6-structure-capture.test.mjs`（5 项）：等待保存时切书 → 新建/删除/复制全部取消、编辑仍写回原书、B 完全不被碰；不切书时照常执行；保存失败时取消且待写快照保留。
- `tests/r7-save-chain.test.mjs`（9 项）：首笔失败后继续编辑、重试一次写回两笔；失败期间基线不被替换；失败状态保留到确认落盘；排序/批量的 `partial`/`conflict` 结果与提示；双无标整条变化时 order/disable 一起拒，同标时照常合并；删除/复制按身份拒绝过期操作。
- `tests/r8-save-chain.test.mjs`（11 项）：在途编辑后按确认内容重放（A→B→C）、改回原值也要真的写一次（A→B→A）、成功后只推进实际写入的字段与补上的标记、失败时基线不动；排序弹窗与批量首笔失败后重试会重新发请求且不污染共享列表；正文/关键词/order/depth/position 五条写入路径都拒绝写进复用 uid 的新条目，同标被外部改正文时非重叠字段仍合并；双无标整条变化单独验拒；新建/复制登记代次、删除清登记；指纹不一致的删除被拒。
- `tests/r9-session.test.mjs`（15 项）：字段意图只留最新值、比较起点保持第一次原值；B 在途时确认回执不吞 C 且起点推进到 B；already/conflict/unverified/失败四类回执；外部刷新不改编辑起点；迟到读按读序号/写入代次/会话代号三重拒绝；未知 UID 拒绝；纯结构操作不依赖意图；干净会话 TTL 回收、脏会话不被淘汰；缺省字段统一口径；冲突箱独立可取。
- `tests/r9-writer.test.mjs`（12 项）：同标 already 零写、双无标整条一致 compatible 同笔补标、双无标有变化 needs-relocate 拒整 UID（连外部值等于 mine 也拒）；同标第三值判 conflict；身份不同时六个字段全部拒绝；同标不同字段照常合并；目标缺失拒绝；旧数据缺 depth 不误报；只写被改字段并保留其他条目、扩展块与旧表；写后回读的 confirmed/conflict/missing/换标/缺标。
- `tests/load-book-intent.test.mjs`（6 项）：ABA、慢 flush、关面板、换角色、过期列表、异步渲染被覆盖。
- `tests/worldbook-tokens.test.mjs`（28 项）：正常排队不算不可用；单条超时不算不可用；三槽全悬挂报不可用且晚 settle 恢复；跨代次占满预算时通知当前代。
- `tests/r9a-session-chain.test.mjs`（16 项，R9-A1）：真实 `actions.js` + 会话 + writer 的集成链；自然挂起首笔后继续输入、切书往返、丢响应恢复、冲突草稿跨书、删书重建隔离。
- `tests/r9a2-guide.test.mjs`（6 项，R9-A2）：序白执行单的受控内存 IO 用例——面板仍显示 A 时保盘 X 与 C 草稿、迟到核对不回灌、缓存不解除 `unverified`、恢复只发一次读、通知按批次一次。
- `tests/r9a2-chain.test.mjs`（11 项，R9-A2/B1）：控件层起点（正在编辑的字段不换、安全字段同步）、order 在途不替 comment 选起点、看到 X 后乙再改 B 保留三值、旧弹窗只改正文遇外部改关键词时按 B1 拒写保稿、正常保存 2 GET + 1 edit + 1 通知、POST 后回读失败两种缓存、持续断网往返、恢复读第三方值、恢复与后续编辑各通知一次。
- `tests/r9a3-review.test.mjs`（3 项，R9-A3/B1）：混合回执（conflict + write）恢复后不再自动写、带标记同口径；双无标时受影响 UID 拒写而无关 UID 仍结算；恢复通知停在慢监听器时新缓存不被旧值回填。
- `tests/r9a3-chain.test.mjs`（10 项，R9-A3/B1）：冲突字段退出自动写队列、同标同 UID 两字段分开结算、双无标同 UID 两字段整 UID 拒绝、POST 成功但核对读失败、未发送字段不发成功通知、单字段保存不整表扫描、弹窗只改正文/只改关键词/凭据失效/空补丁。
- `tests/r9a4-review.test.mjs`（3 项，R9-A4/B1）：同标 already + write 的两种时序恢复后控件、视图、观测、缓存都跟最新盘值；双无标整 UID 拒绝且 already 不能单独确认。
- `tests/r9a4-chain.test.mjs`（3 项，R9-A4）：already 之后用户续写 C、外部已改 X 时保盘留稿；弹窗 CRLF 归一化与首字符换行按控件值比较。
- `tests/r9b-identity.test.mjs`（13 项，R9-B1/B1.1）：索引重复 uid / 别名键 / 坏标 / 键与 uid 不一致；顶层旧表只诊断；判定矩阵 same / stale-target / ambiguous / compatible / needs-relocate；整条持久比较的键序、数组保序、缺失与 null、嵌套扩展；freshTag 唯一；saveEntryDiff 计划的正反对照与 reserved 字段拦截。
- `tests/r9b-session-chain.test.mjs`（15 项，R9-B1）：A4 五行反例（同标外部改正文仍写 order；双无标/仅旧表换正文 0 edit 保 42 草稿；换标/丢标/重复三种均拒；纯旧条目首次写同 POST 补标；POST 后换标或丢响应再重载不确认、保稿、不追加 edit），以及同标第三值、同批成功+拒绝+未触碰、双无标混合批、重复解除后重试、跨书同标、conflictsState 导出。
- `tests/r9b1-fixes.test.mjs`（22 项，R9-B1.1）：旧行/旧弹窗无标或已补标后被换成 X 均拒写保稿、重复解除后旧行仍 ambiguous、重开后可写；身份拒绝后同字段更高 seq / 不同字段 / 缺条 / 锁内预读四条路径不再自动重发，混合合法 UID 仍可写；键错位、跳过行重复标记、非法 uid 全部闭锁且原始 JSON 不变；唯一旧标断线未落盘判 not-written 并重试，丢标不能确认；updater 改 uid 不污染 live 行，保留字段被写入层过滤；草稿带 seq/原值存在性/磁盘存在性/预期标记，缺失与 null 可辨。
- `tests/r9b21-barrier.test.mjs`（17 项，R9-B2.1）：删除/改名首次与最终权威读 500、最终复核 404、自身待写落盘后正常删除；导入首次读 500、新建等待期同名出现、覆盖确认期外部修改/删除同名重建/目标删除、确认期切聊天/角色/世界书、取消后重试、结果未知后 loadBook 结清释放预留，以及新建/带正则选择覆盖正常路径；另含旧引擎自己待写落盘后正常删除/改名。

本机 st-lab 原生回归（真实面板 + 原生接口 + 磁盘哈希回读，baseline / cloud 两种模式）：`st-lab/tools/dogg-p0-repro.mjs` 的 `r7-1..r7-4` 覆盖首笔失败、快照/随机组/正则覆盖、uid 复用、排序与批量部分冲突；`r8-1..r8-3` 覆盖同一条目连续编辑三组、uid 复用后五个字段与控制组、排序与批量在原弹窗重试；`r9-1..r9-12` 覆盖切书往返、在途续写、外部更新、冲突草稿、回读失败、慢请求、迟到读；`r9-a2-*` 覆盖本轮的展示起点、迟到核对与缓存回退；`r1..r5` 覆盖等待保存后切书、跨书快速保存、双页面并发、保存失败与连续操作、旧数据兼容；另有 390px 触屏编辑。

未验：宿主机无 CAS 时的读写间隙竞态（见上一节，需要宿主事务支持）；真实第三方插件同书并写；双重正则与切卡撤销；移动端拖拽手势；外部以「删除后重建」方式复用 uid 且两边都没有真实标记时，完全同名同内容重建在客户端无法证明连续性（单列为边界；一旦有任一持久字段变化或换标即拒写保稿）。B2 的屏障与书级操作已在合成测试覆盖（`tests/r9b2-structure.test.mjs`、`tests/r9b2-barrier.test.mjs`、`tests/r9b2-api-rename.test.mjs`），真实 Chromium 双页与原生接口回归待 DOGG 验收；B3（弹窗基准、随机组/快照/正则目标复核、冲突差异 UI）未接通。索引仍会为每条序列化整条内容，observe 与核对各自建一次索引；本轮不合并快照复用，性能对照留到 C。
