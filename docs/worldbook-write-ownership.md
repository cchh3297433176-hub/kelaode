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

1. **权威读取**：`readBookFromDisk(name)` 直接 `POST /api/worldinfo/get`（`cache: 'no-cache'`），读服务器上的文件，不吃 `loadWorldInfo` 的客户端缓存；读到后顺手把宿主缓存对齐。另一页面已经保存过的内容在这里一定看得到。目标云酒馆对缺书返回 HTTP 200 + `{"entries":{}}`（与真实空书同形），只有这种空壳才额外实时核验 `/api/worldinfo/names`，见下文 R9-B 兼容一节。
2. **三方字段合并 + 身份核对**：`API.saveEntryDiff(name, before, after)` 用「加载时看到的」「磁盘当前的」「面板里的」三份内容按 UID 判一次身份，再逐字段比：只有自己改过、磁盘没动过的字段才写；两边都改过的保留磁盘版本并计入 `conflicts`；磁盘上已经没有的条目计入 `deleted` 冲突，不复活。身份只有 `same`（同标且各自唯一）和 `compatible`（双无标且整条持久数据一致）允许合并；`stale-target` / `ambiguous` / `needs-relocate` 一律拒整 UID，避免 uid 被复用后正文、关键词、`order`、`depth`、`position` 被写进别人的条目。
3. **受检写入**：`writeBookChecked(name, data)` 直接 `POST /api/worldinfo/edit`，等原生接口真的返回、检查状态码、对齐缓存、发 `WORLDINFO_UPDATED`（带「自己写的」标记，面板不必再整本重载），最后回读核对——磁盘内容和写进去的不一致就抛错，不当成保存成功。

这样处理后：

- 这期间新增的条目（本插件或外部写入）不会被旧列表抹掉；
- 这期间删除的条目不会被旧列表复活，本页改过的条目会报「已在别处被修改或删除」；
- 已被删掉的书不会被空书兜底重建（`saveBookEntries` 默认 `allowCreate: false`）；
- 宿主全局防抖不再参与：A 的保存不会被随后 B 的保存顶掉，4xx/5xx 也不会被当成成功。

插件自己的世界书写入都排在 `worldbook-write-queue.js` 的同一把串行写队列上，不会和自己打架。条目会话、增删复制、排序批量、书级操作和扩展写入共用这一把队列。扩展写入口（快照、随机组、配套正则）统一经 `worldbook-shared-write.js` 调回 `Actions.updateExtensionBook`：锁内新读、核对、写入与只读回读，锁外按仍然有效的书实例发布会话/宿主缓存、通知和正则同步。

## 待写状态：只剩按书会话一条生产路径（R9-B3 收口）

旧 `pendingWrites` 记录、`flushPendingSave` 旧整表分支和 `localStorage` 引擎开关已经删除；`Actions.engineName()` 恒为 `session`，生产入口不存在旧路径回退或运行时切换。字段意图、起点、确认值、在途批次、失败退避、未确认冻结与冲突草稿见下文「会话引擎」与「R9-B3」。

## 会话引擎（R9 阶段 A 引入，R9-B3 起为唯一生产路径）

条目编辑的写入真源是**按书的会话 + 字段级编辑意图**。旧 `pendingWrites` 路径和引擎开关已在 B3 收口时删除；运行中不再存在路径切换、回退开关或自动降级。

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
- 本插件确认删除或覆盖导入一本书时，该书的会话立即作废（未结草稿转成孤立草稿）、实例代号递增、迟到回执作废；同名新建是另一个实例，不继承旧意图与旧起点。书实例、导入换代与共用结构屏障见下文 R9-B2；弹窗/扩展入口的目标复核见 R9-B3。

## R9-B2：书实例先于 UID、共用结构屏障、书级操作

**书实例（incarnation）**：每本书有实例代次 `incarnationOf(book)`，`sessionFor(book)` 按它建会话；`beginLoad/finishLoad` 与所有票据都带它。`sessionFlights` 存 `{ session, promise }`，旧实例的 Promise 不得阻塞或清掉同名新实例的 flight。`markBookDeleted(book)` 只作废这一本：旧会话标 orphan（草稿留冲突箱，reason `book-deleted`）、代次 +1、`EntryWrites.invalidateBook(book)`、摘宿主缓存、清该书的加载意图；`reviveBook(book)` 作废旧会话并换代、清未确认票据。同名重建/导入覆盖是另一个实例，旧意图、旧起点、迟到回执都不继承。

**有效权威读区分缺书/失败**：`readBookFromDiskResult(name)` 返回 `{status:'ok'|'missing'|'error', data, error}`；权威读明确 404 才是 missing，超时/坏 JSON/非 2xx 都是 error；目标云酒馆的 HTTP 200 空壳由实时 `/api/worldinfo/names` 核验（R9-B 兼容，见下），名单失败或矛盾也是 error。load 时 missing → `markBookDeleted`；error → 不观测、不写缓存、不授写权，旧会话与待写保留，缓存只配临时只读展示；ok 时先做疑似整体替换判定（`isSuspectedReplacement`：旧书有非空标记集合而新书没有任何旧标记、身份结构明显换了才换代；单条变化/丢标/表丢失/普通重载不算），疑似替换只换一次代后重读观测。

**共用结构屏障**：新建/复制/删除/排序/批量/整表重排都走 `runStructureOperation(ticket, planner)`：
1. 同书有未确认结构操作 → 先只读核对，已生效结清一次、明确未生效允许重新发起、证据不足继续阻止；绝不重放。
2. 锁外只等本书自己的待写（`flushBookSession` / legacy `flushPendingSave`），别的书在途不挡。
3. 锁内复核票据（token、书、incarnation、上下文版本、加载意图、当前会话实例）→ 权威读 → 计划（`planCreateEntry/planCopyEntry/planDeleteEntries/planFieldChanges/planSortGroups`）→ **紧贴 POST 前再读一次权威盘面**，整书必须仍是计划所用的那份，否则取消 → `postBook` → 回读核对。
4. 锁内不调 notify/acceptBookSnapshot/loadBook/UI；锁外按结果发布会话、缓存、面板，并补一次按 opId 去重的兼容通知。
5. 结果未知（断线/超时）或 2xx 后核对不到 → 保留原 opId、目标与后置条件在 `unconfirmedStructure`，后续操作先只读核对；刷新/load 的权威读核实后结清或允许重新发起，不因 TTL/关面板/只有缓存解除。

**目标证据**：`captureStructureEvidence(uids, token)` 冻结每行的 uid、实际键、标记及唯一性、整条持久内容快照（`entrySnapshot`，含非展示字段）；删除/复制要求身份与完整快照都匹配，旧 UID 只换非展示字段也取消。`captureSortGroups(token)` 在弹窗打开时冻结各组成员、分组键（位置 + @D 深度）与原 order；保存按组为原子单位，同组任一成员身份/成员集合/order 冲突则整组不写，独立组照写，跨组按组报部分。批量不可递归逐项回执，部分成功按项报告，冲突进草稿箱。

**书级操作**：`deleteBookWithBarrier(book)`（管理页删除、编辑器删除、随角色删除共用）先预留这本书 → 等本书待写 → 锁内确认时版本对照（等待期间外部改动需重新确认；自己的待写不算外部改动）→ 删除 → 确认后才作废旧实例；明确失败解除预留并保稿；结果未知先只读核对，核对不了保留预留。新建/改名目标名在锁内权威查重；`renameWorldbook` 返回 `{ok, stage, error, oldExists, newExists}`（写新并读回核对后才删旧；删前复核旧书；部分成功保留可用副本并如实报告两名状态，不自动删副本/重跑）。导入先校验文件与 UID，再冻结目标与 updateRegex 选择；覆盖导入只换代一次，进入的条目逐一换全新标记，旧顶层表只透传；旧草稿留冲突箱，不写进新书。

**R9-B2.1 定向修复**：删除与改名在预留后都先做权威读取，`error` 立即终止并释放预留、保留草稿，`missing` 明确作废旧实例；最终复核再次区分 `ok/missing/error`，`error` 零破坏性调用并释放预留，`missing` 不调用删除/改名，删除按已不存在结清、改名作废旧实例。两种引擎都冻结确认基线与本页待写值（会话意图/在途批次或 legacy `pendingWrites`），自己的正常修改落盘后不算外部改动；版本对照同时覆盖条目与顶层非 entries 字段。导入在第一个 `await` 之前冻结上下文票据（epoch、加载意图、当前书、角色/群/聊天），确认前用权威读取判定 `new`/`overwrite` 并冻结覆盖基线、本页待写与 `updateRegex` 选择；新建等待期间出现同名书立即取消并提示重新发起；覆盖确认或等待期间目标被改、缺失或同名重建时取消，旧确认不复用、不自动降级新建；导入结果未知被后续权威读结清时释放导入预留。原记录的未验边界仍保留：宿主无 CAS，最终读取到 POST 之间的并发窗口无法由客户端封死；外部删除后以完全相同内容同名重建无法与原文区分；legacy 无行证据时补标放行只依据本页确实写过该条目。

**R9-B2.2 定向修复**：改名由 `Actions.actionRename` 把最终复核通过的旧书快照作为确认版本传给 `API.renameWorldbook`，API 自己的重读只作复核，不能把替换后的旧书当成新基线；动态导入提前完成，写新前紧贴发送复核目标名仍缺失、旧书仍匹配且发起页仍有效，任一失败不写不删。写新后先核对新副本，再在删旧前复核旧书和新副本仍与写入值一致；部分成功保留可用副本并如实报告 `oldExists/newExists`，不自动清理或重放。删除、改名、导入和空白新建在最终权威读的 await 返回后、API 发送前复核发起页的上下文（epoch、加载意图、当前书、角色/群/聊天）与可用写权，过期零写并保稿、释放预留；导入的 `postBook` 已发后仍按原目标实例结算一次，不重放。POST 后若已切书或换聊天，只刷新列表和结算原实例，不再 `loadBook` 抢回页面；列表刷新期间切页也在刷新结束后再次核对才决定是否载入。管理页删除非当前书与随角色删除共用 `deleteBookWithBarrier` 但不传编辑页的发起页守卫，保留各自合法操作。版本对照除已索引条目与顶层非 entries 字段外，同时比较原始 entries 键和被索引排除的非法 UID、键/uid 错位、重复 UID、坏条目行；异常行任何原始变化都算外部改动，本页已证实写入的合法行仍按提交值放行。`refreshAllContext` 清理孤儿书元数据时保留 `__GLOBAL_CONFIG__`，不再把联级删除询问等全局偏好复位。剩余边界：宿主没有条件写入，最后一次复核到无条件 POST 之间仍有并发窗口；真实双页/原生 HTTP/独立磁盘验收留给 DOGG，B3/C 未开始。

**R9-B2.3 定向修复**：改名把文件写入/核对、旧名删除、书单刷新、绑定迁移拆开记录；`API.renameWorldbook` 返回结构化的 `ok/stage/oldExists/newExists/oldDeleted/oldReplaced/newOwned/data/stages/pending`。写新后的缓存对齐与兼容通知改由 `Actions` 在锁外按已核对结果发布（`writeBookChecked`/`saveBookChecked` 支持 `publish:false`），新建和改名不再在锁内等待保存监听器，导入继续在锁外通知；`pendingCreates` 保留待核对新书的预留与批次号，`pendingRenames` 保留待核对改名的旧名占用，后续权威读只结清或确认未发生，不自动重放。删除回包丢失时只读复核新旧两个名字：旧名已缺且新副本匹配才作废旧实例并结算新实例一次；旧名原样仍在则保留旧实例并释放占用；旧名已删后由别页同名重建（内容不同）则作废旧凭据与旧会话但保留重建的新书；读失败保留待核对与预留并阻止旧写。新建落盘后回包丢失以权威读核对文件，核对读失败进入待核对、不通知不重试；请求未落盘且读不到文件则明确失败可重试；书单刷新失败单独上报，不把已创建文件说成创建失败。`entries` 缺失、数组或原始值等非普通映射容器纳入版本对照的原始形态/原值比较，`indexBook` 记录 `bad-container` 异常，不再把数组当空书放行覆盖/删除/改名。剩余边界不变：宿主无 CAS 的最后复核到无条件 POST 窗口、同内容同名重建不可辨、原生双页/真实 HTTP/独立磁盘待 DOGG，B3/C 未开始。

**R9-B2.4 定向修复**：`writeBookChecked` 的失败异常携带 `postBook` 的 `status/httpStatus/posted`；改名写新明确 `failed/not-sent` 时只读上报 `newExists`，绝不把同内容的他人副本认领为 `newOwned`、不删旧也不迁移；只有 `unknown`（断线/回包丢失）才允许按内容匹配以只读方式认领。写新后读回失败返回 `newExists:null`，Actions 显示“待核对/未生成状态未知”，不再转成“未生成”。待核对恢复按具体操作复用在途核对 Promise，提交前确认仍是同一笔 pending，先同步删 pending/换代/发布快照再在锁外宿主刷新、绑定迁移与通知；旧名确认缺失立即作废旧实例并拒旧写，但保留新名待结清记录，后续恢复只读核对两个名字、不重放写删。`loadBook` 在恢复 await 前登记请求序号，`actionCreateNew`/`actionRename` 在等待前冻结页面与上下文，等待期间切到别的书后旧请求不得继续导航/发新写；已发送操作仍按原实例结算。恢复完成后调用宿主 `updateWorldInfoList` 同步真实书单，并复用正常改名的全局/聊天/角色绑定与布局迁移；只迁移仍指旧名的原绑定，不改已切换的聊天或用户的新选择，失败时分别上报待处理项目及旧新两个名字。新增 `tests/r9b23-review.test.mjs` 与 `tests/r9b24-followups.test.mjs` 覆盖这些路径；原生验收与剩余无 CAS 边界仍归后续/DOGG。

**R9-B2.5 定向修复**：`actions.js` 的 `worldbook-identity.js` 命名导入补回 `entrySnapshot` 与 `entryFingerprint`，真实 ESM 作用域下会话引擎的复制/删除、分组排序、批量不可递归和旧引擎复制/删除不再抛 `ReferenceError`；新增真实 `SourceTextModule` 加载 `actions.js` 的 `tests/r9b24-review.test.mjs` 保留，不靠全局补变量掩盖漏导入。改名恢复的绑定迁移在宿主书单刷新、角色绑定迁移等 await 之后重新 `getContext()`：旧 `scope` 只作原身份限制，聊天迁移必须同时满足实时聊天 ID、原元数据对象引用和仍指旧名；等待期间切聊天或换元数据时保留当前选择，不修改旧聊天对象、不触发 `saveMetadataDebounced`，记为 `chat-binding` 待核对；合法的全局绑定仍迁移并单独保存。写新已落盘但首次读回失败且尚未发删旧时，用独立 `pendingNewCopies` 记录待核对副本；旧书不预留、仍可加载编辑，恢复只读复核新名（再失败保留记录；确认缺失解除；内容不符不认领），确认匹配后才换代/发布/通知一次并同步真实书单；绝不续删旧名、重发 edit 或迁移旧书绑定。新增 `tests/r9b25-followups.test.mjs` 覆盖复核再失败、确认未落盘、内容已变和旧书始终可写。

## R9-B3：共用扩展保存链、打开基准与目标复核

**生产只剩按书会话一条写路径（B3 收口）**：`pendingWrites`、`flushPendingSave` 的旧整表分支、`settleBeforeStructureChange`、`localStorage` 的 `wb_save_engine_v9` 开关和 `Actions.setEngine()` 均已删除；`Actions.engineName()` 恒为 `session`。旧 `tests/actions-harness.mjs` 一并移除，原先依赖它的 R6 结构等待切书、R7 保存失败重试/排序批量、R8 在途续写与回读、加载意图、写入所有权和 R9-B2 旧引擎用例全部迁到 `tests/session-harness.mjs` 的会话路径并保留原场景断言；`r9b24-review` 的旧引擎复制/删除用例改为纯比较器对照。`compareEntry` / `planEntryDiff` 以及 R6/R7/R8/R9-B2 里直接走 `API.saveEntryDiff`、`saveBookEntries`、`createEntry`、`deleteEntry/copyEntry` 的回归仍保留作隔离参照，不再被生产 UI 调用，也不能作为生产回退开关。冲突差异/重新定位/确认应用 UI 仍留给阶段 C。

**共用队列与扩展保存链**：全局写队列拆到 `worldbook-write-queue.js`；`worldbook-regex.js` 的 `withWorldbookWriteLock` 只是转出，不再持第二把锁。`worldbook-shared-write.js` 仅做薄桥，唯一的实现在 `Actions`：

- **书票据**：从编辑页工具条打开的弹窗在第一个 `await` 前同步捕获 `{book, incarnation, sessionId/instanceId, epoch, charId, groupId, chatId, chatMetadata}`，按来源可带 `requireCurrentBook` + `loadIntentId`；独立入口（快捷快照、原生正则面板/独立编辑）按显式书名取票，不与编辑页当前书的 `EntryWrites` 凭据混用。书实例、会话实例、上下文任一变化或整书覆盖换代，票据即失效。
- **打开基准** `Actions.prepareBookForEdit(ticket)`：只等这本书自己的 `flushBookSession`，不等待别的书；`unverified` / 失败 / 未结草稿直接拒绝打开。随后做**一次** `readBookFromDiskResult(name, {syncCache:false})` 权威读，再核票据并 `session.observe`；接受后才 `acceptBookSnapshot`，不用宿主缓存兜底。打开时不发写请求。
- **共用保存** `Actions.updateExtensionBook`（对外 `worldbook-regex.js` 的 `updateBook` 已改为调用它）：同步票据 → 锁外只等本书待写 → 锁内 `checkPendingStructureLocked` → 权威新读 → 在回调用最新盘面计算整本 `next` → 生成仅覆盖本次改动顶层字段/条目字段的后置条件 → 写前再读确保整本盘面未被替换 → `postBook` → 只读回读核对。成功后先在锁内返回，**锁外**对同一书实例接纳会话视图、写宿主缓存，并按每次实际保存独立的写操作号通知一次；配套正则的 `synchronize()` 也在锁外执行。
- **失败与未确认**：明确 HTTP 失败/请求未发出抛错、不写缓存不发通知，弹窗保留名称、选择和草稿；`sent` 但回读失败、或断线 `unknown` 且只读核对不能证明已生效时，把 `{opId, kind:'book-update', pending}` 留在 `unconfirmedStructure`，零通知、不发布、不自动重放。后续任何该书的扩展/结构/书级操作先经 `checkPendingStructureLocked` 只读核对：读取仍失败或证据不足继续阻止；`checkStructurePostcondition` 判 `applied` / `not-applied` 才结清，已生效不补发成功通知、不重复写。后置条件只比对本次改动的顶层字段和条目字段，外页随后新增无关条目不会被误判成未生效。

**真实入口**：`ui.js` 的 `openSnapshotsFromToolbar` / `openRandomGroupFromToolbar` / `renderRegexEditor` 分别覆盖面板 `ui.js:272–305,576`；`worldbook-quick.js:251` 悬浮球快照直开仍走 `openWorldbookSnapshots(name)`，显式操作该行显示的书（可以为非编辑页当前书），并先落盘那本书自己的待写；`worldbook-regex.js:192,443` 原生面板编辑与独立管理器走 `openManager`，编辑页管理器走 `mountRegexManager`。原有 DOM 结构、按钮与文案未改。

**随机组**（`worldbook-random.js`）：打开时一次性保存每个条目的身份证据与依赖状态；点击保存时冻结 `initial ∪ selected`（含新增/保留/移出成员）、`count`、`label`、`rotation`、原成员集合与原设置，排队回调不再读实时控件/Set。锁内先核当前组成员集合、设置与抽取数未变，再逐目标判身份与依赖（会被覆盖的 `group/disable/constant/vectorized/groupOverride/groupWeight/useGroupScoring`、入组限制、权重、简单组资格）。可靠同标只改了依赖外字段时保留对方内容；同 UID 换对象、移出/待选对象被换、组成员或设置被改、无标整条有变都整次拒绝、零写、弹窗保留选择。只有实际改了条目字段且起点为无标整条一致的成员同笔补标，仅改组设置不补标、不改写成员；运行时抽取/轮换算法未动。

**条目快照**（`worldbook-chat.js` / `worldbook-snapshots.js`）：`captureSnapshotTargets` 在打开基准上为条目建立仅内存的身份/完整快照证据，`validateSnapshotDraft` 在保存前核对。全快照核对打开时纳入的全部原条目，分组快照只核对所选成员；目标删除、换标、复用、重复/坏标，或保存所依赖的旧快照散列字段变化时整体拒绝。可靠同标且非依赖字段变化时保留对方内容，按当前条目重算存储指纹并保留仍匹配的草稿开关；打开后外页纯新增的条目由 `storeSnapshot` 沿用当前盘值，不套旧草稿。保存扩展本身不补写条目标记，不改历史快照格式、不迁移旧快照。选择/应用分组到聊天前另核聊天 ID、元数据引用与票据，切换聊天或换代后不把旧分组写入新聊天；只有核对成功后弹窗自己的 `book` 才换成本次保存结果。

**配套正则**（`worldbook-regex.js`）：`ruleView` / `matchedRule` / `matchedNeighbor` 按打开或点击时的规则 `id`、规范化内容与相邻关系核对；编辑/启停/移除/上移按当前规则块的位置处理，不套用旧 index，普通新增保留并发无关规则。编辑弹窗入口会建立权威打开基准，失败保留表单内容与选择；新增规则先核 ID 不存在。`moveExisting` 保留迁移源位置与内容校验，先经共用链把新 id 规则追加到目标，源位置保存失败时只在目标书实例、页面上下文仍有效时重新读盘并按本次 `addedIds` 过滤补偿，不覆盖同期无关规则；目标写入结果未知或目标已换代时绝不补偿新实例，也不删源或自动重试。

**B3 测试**：新增真实 ESM 入口回归 `tests/r9b3-r6-2.test.mjs`（10 项）、`tests/r9b3-extension-chain.test.mjs`（7 项）、`tests/r9b3-entry-ui.test.mjs`（6 项）；三个文件都通过 `vm.SourceTextModule` 加载原始生产模块，只替换宿主、DOM 最小桩与 HTTP 端点，没有剥离 import 的全局兜底。覆盖 R6-2 三轮正例（乙先改再开、弹窗已开改可靠同标非依赖字段/纯新增）、快照同 UID 同旧散列换对象、分组仅核所选、随机组移出/待选被换、设置变化、补标边界、正则规则/邻项变化、迁移成功/失败补偿/换代不补偿/未知不重放、打开基准权威读、只等本书、500 保留重试、断线已写/未写、回读失败与只恢复不重放、通知锁外重入，以及面板工具条、悬浮球直开其他书、编辑器/独立/原生面板入口。

**未验与边界**：B3 仍为隔离 Node/最小 DOM 合成回归，未做真实 SillyTavern、真实 Chromium 双页、390×844 触控和原生磁盘读回；完整 B 候选交序白复审后由 DOGG 独立原生验收。宿主机无 CAS 的读写间隙、完全不可观测的同名同内容恢复、历史快照格式与整页刷新丢失内存草稿仍为既有边界；冲突差异/重新定位 UI、缺省语义统一、优先级纯显示与性能对照留到阶段 C。

### R9-B3.1 定向修复（独立复审四项）

基线 `d5dfdc7` 上序白的独立回归 `tests/r9b31-review.test.mjs`（13 项）为 4 过 9 败；以下四项修复后 13/13 通过，原 485 项与 B3 入口测试保持通过。只动四类问题的实现与测试，不改外观/入口/习惯、不重做阶段 C。

- **正则迁移删源前复核与同操作重试**（`worldbook-regex.js`、`actions.js`）：每次弹窗内的迁移以「来源位置 + 选中项 ID 与打开时完整内容」为逻辑操作号，首次为本次新增生成的目标 ID 与完整内容只生成一次（并尽量避开目标已有 ID）；每次点击都经共用保存链，锁内先按同一操作号只读核对上笔后置条件——已生效且原样只结清不再追加，被外页改过或证据不足则抛错、留源、留选择，确认未生效才进入回调用同一组 ID 追加。写后删源前再用权威读核对目标实例/上下文仍有效且本次新增规则唯一、完整内容一致；读失败、缺书、实例/上下文变化或内容被外改都留源留选择并提示。源保存失败时补偿前也先只读核对并只撤销本次确实新增且未被外改的同 ID 规则（回调内再逐条比对当前盘面），外改过或无法确认则不补偿；换代/切聊天不向新实例补偿。`editRule` 新建、管理器导入与 `bindGeneratedRegexes` 同样按逻辑操作号保存未确认后置条件：导入按不含临时 ID 的文件内容签名、绑定按目标名与输入签名沿用同一组目标 ID，已落盘只结清、不追加第二份。通知仍在锁外；跨存储无原子事务的竞态保留说明。
- **迟到弹窗读与写后回读的令牌**（`actions.js`）：`prepareBookForEdit` 在请求发出前就为该书建立/取得会话并 `beginRead()`，回包后按会话同一性、书实例、票据与 `acceptRead(token)` 判定是否仍有效；过期结果（包括 missing、error）不 `observe`、不清书、不授权打开、不写宿主缓存，抛「请重新打开」。`updateExtensionBook` 与 `runStructureOperation` 的写后只读回读同样在请求前取令牌，锁外发布时仅当令牌仍有效才 `observe` 并 `acceptBookSnapshot`；已被更晚的读/确认写取代则用会话已接纳的更新快照，没有更新的已接纳快照就不发布、不把旧回包回填观测或缓存。慢书只占自己的等待，不阻塞别书打开。
- **快照草稿与对象身份绑定**（`worldbook-chat.js`、`worldbook-snapshots.js`）：`captureSnapshotState(entry, disabled, draftFor)` 在原有 `{fingerprint, disabled}` 之外增加仅内存的 `draftFor`（`captureTarget` 的 uid/标记/唯一性/完整快照证据），旧调用两参兼容。`validateSnapshotDraft` 除核对打开目标与依赖散列外，还要求每笔被用到的草稿 `judgeTarget(draftFor, index)` 仍为同一或兼容对象；未选成员的草稿不因一次分组保存被重签，替换后切回全快照再存被拒绝并保留名称/选择。同对象草稿保留；分组保存只给确认后新出现在盘面、从未签发草稿的条目按当前盘值补一笔；全快照保存成功仍按确认盘面重建草稿。历史快照存储格式未变。
- **随机组写后身份与依赖目标**（`worldbook-structure.js`、`worldbook-random.js`、`actions.js`）：`createBookUpdatePostcondition(baseline, next, { dependencies })` 对 `changed` 条目记录变更前后标记/键/歧义/无标快照，`checkStructurePostcondition` 的 `book-update` 要求字段与身份同时落在同一边（已写入侧或未写入侧），换标、丢标、歧义、缺失均判 `blocked`；`updateExtensionBook` 接受 `options.dependencies`，随机组保存把「打开时初始成员 ∪ 所选」的身份证据与依赖散列一并传入并冻结进后置条件，只改顶层设置（无 `changed` 条目）时也逐条核验当前盘面这些 UID 仍是原对象（无标条目还比完整快照），缺失/换标/歧义均 `blocked`。正常回读与后续未确认核对共用同一后置条件：换标/缺失/歧义不认成功、零通知、保留控件、不自动重放；同标只改非依赖字段（正文/顺序/标题）仍判成功并保留对方改动。
- **B3.1 测试与证据**：`tests/r9b31-review.test.mjs`（13 项，序白原样，UTF-8 LF 单尾换行，SHA-256 `6c94228e…dd47`）基线 4/13，修复后 13/13。新增 `tests/r9b31-followups.test.mjs`（20 项）：基线 `d5dfdc7` 上 7 过 13 败，修复后 20/20；覆盖迁移未生效重试沿用同一 ID、通知期间外改本次新增不删源不补偿、源保存失败且同 ID 被外改不撤销、源失败正常补偿保留并发规则并可重试、源失败前切聊天不补偿、外页并发新增保留；`bindGeneratedRegexes` 与导入在回读失败后重试只结清不追加；过期 missing 读（普通编辑、扩展写、更晚的读三例）不清书、不发布、不授权旧弹窗；慢书不阻塞别书打开；快照分组后被替换对象再存全快照被拒但重新分组仍成功、外页新增条目按当前盘值纳入、目标删除时全快照拒绝而分组仅存仍在成员成功；随机组回读失败（HTTP 成功与断线两例）后外页换标使核对受阻且不重放；仅改设置时依赖目标换标/缺失/歧义均未确认，同标改非依赖字段正常成功。全量 `tests/*.test.mjs` 518 项（基线原 485 项含 B3 原入口回归 + B3.1 独立复审 13 项 + 补充 20 项）；真实 SillyTavern、真实 Chromium 双页、390×844 触控、原生磁盘读回仍未验，留 DOGG；跨存储无原子事务的竞态（最后一次核对到无条件 POST 之间、删源前核对后到删源之间）不可消除，保留说明。

### R9-B3.2 定向修复（两处重试回归）

基线 `6902d05` 上序白的独立回归 `tests/r9b32-review.test.mjs`（9 项）为 5 过 4 败（编辑/新建改稿重试 changed 各一例、随机组无标未落盘手动重试、旧书未落盘后重载同书保存快照）；修复后 9/9 通过，父版能通过的四条（编辑/新建同内容重试、有标随机组重试）与 B3.1 全部回归保持通过。只改两处，不动入口、外观、数据格式与全局协议。

- **正则新建/编辑同窗改稿重试不再静默丢弃**（`worldbook-regex.js` `editRule`）：弹窗按规范化后的完整提交规则内容生成签名；同一份内容的重试沿用同一逻辑操作号（由共用链锁内只读核对，已落盘且原样只结清、不再写，首笔未落盘仍可保存），换了稿就换新逻辑操作号重新提交。弹窗只记本窗自己提交过的稿子签名（`ownDrafts`），保存回调锁内对同一目标 ID 的盘面当前规则核对：盘面已是本次要保存的内容 → 直接视为已保存；盘面仍是打开时原样或本窗此前提交过的某一稿 → 替换为新稿；其余（被外页改成第三版、被删除、新建 ID 被外页占用）一律抛错，留窗保稿并提示，不覆盖第三方内容。新建规则始终沿用弹窗生成的原 ID；换稿不换 ID、盘面仍只有一条规则。不改共用链、`actions.js` 或全局协议。
- **随机组首次补标未落盘后允许手动重试**（`worldbook-structure.js` `checkStructurePostcondition` 的 `book-update`）：`changed` 条目已带变更前后身份与全部变更字段并做同侧判定，`identity` 里同一 UID 不再重复套用只适合写后身份的前置判断（`changedUids` 跳过）；只改顶层设置时没有 `changed` 条目，未变成员的 `identity` 依赖保护照旧生效。于是原盘逐项未变（补标未落盘）时可达 `not-applied`，同一弹窗手动重试或关窗重开后重新保存可成功；已落盘（`applied`）仍只读结清、不重发不补发通知；只写一半的混合盘面、换标、丢标、歧义、缺失仍判 `blocked`。不自动重放：每次重发都由用户再次点击触发。
- **B3.2 测试与证据**：`tests/r9b32-review.test.mjs`（9 项，序白原样，UTF-8 LF 单尾换行，SHA-256 `f5a45d8a…7760fb`）基线 5/9，修复后 9/9。新增 `tests/r9b32-followups.test.mjs`（15 项）：基线 `6902d05` 上 9 过 6 败，修复后 15/15；覆盖新建 v1 落盘回读失败后同窗重试 v3 成功且沿用原 ID、v1 落盘后 v2 明确失败再改 v3 成功盘面仍一条、外页把已落盘稿改成第三版时本窗改稿被拒留窗保稿且第三版保留（新建/编辑各一例）、编辑落盘后同窗再改稿成功、新建 ID 被外页占用不覆盖外来规则、随机组有标/无标未落盘原盘未变手动重试成功、只写一半的混合盘面受阻不重发（有标/无标各一例）、外页仅新增无关条目仍可手动重试且保留外页条目（有标/无标各一例）、补标未落盘关窗重开同书重试成功且已有标记不变、仅改设置未落盘后同标无关字段外改仍可重试、补标已落盘回读失败后同窗重试只读结清不重发不补发通知且旧控件重算提示包含组已变化并留窗。全量 `tests/*.test.mjs` 542 项（B3.1 全量 518 + B3.2 独立复审 9 + 补充 15）；真实 SillyTavern、真实 Chromium 双页、390×844 触控、原生磁盘读回仍未验，留 DOGG；无 CAS 的读写间隙与整页刷新丢内存草稿等既有边界不变。

### R9-B 目标云酒馆缺书识别兼容（200 空壳 + 实时 names）

基线 `bedd87d` 上序白的独立回归 `tests/host-get-review.test.mjs`（12 项，序白原样，UTF-8 LF，SHA-256 `47fd69a8…5e1ee5`）为 9 过 3 败：`dummy / create`、`dummy / rename`、`dummy / import`。目标 SillyTavern 1.19.1 对缺书的 `/api/worldinfo/get` 返回 HTTP 200 + `{"entries":{}}`，与真实空书文件同形，原先把空 `entries` 当缺书会导致新建/改名误判重名（0 写）、导入新名误走覆盖确认。本实例另有 `POST /api/worldinfo/names` 返回目录内 `.json` 文件去扩展名的字符串数组（`path.parse(file.name).name`）。修复后 12/12 通过，原 542 项与全量保持通过；只做缺书识别兼容，不改入口、外观、数据格式与写保护，不改正式宿主，不合并、不部署、不进入 C，未提交历史未跟踪文件 `hub-7794653719.txt`。

- **唯一判断入口（`worldbook-io.js`）**：`readBookFromDiskResult(name, {syncCache})` 先 `POST /api/worldinfo/get`；只有 HTTP 404 直接是 `missing`，网络异常/超时/坏 JSON/非 2xx/非对象是 `error`。`isMissingPlaceholder(data)` 只在顶层恰为 `{entries:{}}`（单个 `entries` 键、普通空对象，非数组/null）时为真；普通非空书或带额外顶层字段的书直接返回 `ok`，不增加任何请求。真实 404 路径不变。
- **200 空壳的实时核验**：仅在空壳时请求一次 `POST /api/worldinfo/names`（`cache:'no-cache'`，15s 超时，携带宿主请求头）。名单非 2xx、网络异常、坏 JSON、非数组、含非字符串/空串/路径分隔符或 NUL、重复项，一律 `status:'error'`，错误码 `names-unavailable` / `names-http-<status>` / `names-bad-json` / `names-bad-payload` / `names-bad-entry` / `names-duplicate`；不当作缺书，不写缓存、不授写权、不释放待核对/预留。绝不使用内存 `world_names` 或 `API.getAllBookNames`。
- **文件名对齐**：`hostBookFileName(name)` 按宿主 `sanitize-filename(\`${name}.json\`)` 的规则清洗（非法字符、控制字符、纯点、Windows 保留名、尾部点/空格）并按 UTF-8 字节截到 255、不切代理对；`hostBookStem(name)` 按 Node `path.parse` 取 stem。名单里用清洗/截断后的 stem 匹配，例如 `a/b` 命中 `ab.json`、超长名截断后命中已有 250 字节名。截断把 `.json` 扩展名切掉（stem 不完整）或清洗后文件名为空时无法用名单核实，直接 `error: names-unverifiable-name` 安全拒写；不拿原始输入当别名。
- **名单后重读与矛盾**：取名单后再 `GET` 一次。重读为 404：名单列出该名则 `error: names-conflict`，未列出则 `missing`。重读有真实内容：名单列出则返回新内容；未列出则 `error: names-conflict`（名单过期，不能当缺书）。重读仍是空壳且名单未列出：在认定 `missing` 前再取一次实时名单，复核名单失败或列出该名则 `error`，两次都未列出才 `missing`。重读仍是空壳且名单列出：返回 `status:'ok', data, emptyShell:true`，不把空壳写进宿主缓存（`syncCache` 也不写）。
- **消费方（`actions.js` / `api.js` / `layout-runtime.js`）**：`readBookFromDisk` 只做 `ok→data / missing→null / 其余 throw` 的兼容包装，全部调用方共用同一判断。`actionCreateNew`/`actionRename` 锁内查重遇到 `ok`（含 `emptyShell`）即拒绝，`error` 安全取消并保留草稿/预留；`api.renameWorldbook` 写前复核旧书与目标、写新读回、删旧前复核都走 `readBookFromDisk`（R9-B.1 起写新异常的核对读改用 `readBookFromDiskResult` 保留 `emptyShell`，见下），因此空壳目标按已存在拒绝、空壳新副本按名单结果核对。`actionHandleImport` 预检得到 `ok + emptyShell` 时仍按「已存在」走覆盖确认（不当作空闲新名），但用户确认后也不覆盖，提示「只读到与缺书占位相同的空壳……为保护已有空书，导入已取消」，避免拿空壳覆盖真实空书。`loadFreshBook`（`layout-runtime.js`）改走 `readBookFromDiskResult`，名单失败按读取失败拒写。`reconcilePendingCreate` 在 `read.emptyShell` 且本页没有拿到明确 `posted:'sent'`（新建回包为 2xx 但读回失败）时不认领旧空壳、保留待核对与预留；`reconcilePendingNewCopy` 对空书待核对副本只读到空壳时同样不认领、不删旧书、不通知；`actionCreateNew` 记录 `posted` 状态供此判断。
- **测试与证据**：`tests/host-get-review.test.mjs`（12 项，序白原样，UTF-8 LF，SHA-256 `47fd69a8…5e1ee5`）基线 9/12，修复后 12/12。新增 `tests/host-get-followups.test.mjs`（真实 ESM + 最小 DOM + 内存盘；GET 缺书按 200 空壳、names 返回真实文件名列表），R9-B 时 24 项、经 R9-B.1 补充后 32 项：名单失败矩阵 8 种（HTTP 500、网络异常、坏 JSON、非数组、非字符串项、空串项、路径分隔符项、重复项）下新建/改名/导入新名零写入、原书保留且仍可编辑；缺书复核时名单再失败或矛盾、名单列出但重读 404、名单未列但重读有内容均拒写；读取等待期间目标被非空书或真实空书抢占时新建/改名零写、目标保留；真实空书占名时新建/改名拒绝，导入取消与确认覆盖都拒写且内容不变；真实空书在名单正常时可加载、新增条目落盘、显式删除，名单失败时加载只读、更新不落盘、删除/改名取消且不标记删除、不释放真实书；非法名/截断名/保留名在入口即被提示改名拒绝且 io 层仍按清洗/截断后的文件名核对；新建/改名/导入写后未落盘时明确失败或保留未确认，不认领、不通知、不删旧、不自动重放；旧空壳不被认领为新建成果或空书改名副本；真实空书正常改名可完成；普通非空书加载/保存与真实 404 宿主不请求 names，GET 500 不请求 names。全量 `tests/*.test.mjs` 578 项（原 554 + 新增 24）通过；`tests/layout-runtime.test.mjs` 5 项通过。
- **已知边界**：真实空书与「名单确认存在但 GET 只返回旧空壳」在接口上不可区分，统一按存在处理（`ok + emptyShell`）；因此真实空书不能通过导入覆盖来改写（可正常加载、编辑条目、显式删除），旧空壳也不会被写路径当作新内容认领。`names` 若持续返回空数组或过期名单（不包含实际存在但 GET 只返回空壳的书），会判 `missing`——单次实时名单无法证明过期，只能依赖名单与 GET 的一致性复核。`api.createWorldbook` 自身没有写前预检，新建依赖 `actionCreateNew` 锁内查重；`renameWorldbook` 写前复核与 POST 之间、names 与 POST 之间仍无 CAS（既有边界）。`writeBookChecked` 写空书（如删除最后一条）的读回核对在空壳路径下仍可能把旧空壳当成功（与真实空书同形）。`names` 为宿主本地修改新增的接口，原版 SillyTavern 无此端点时会 `names-http-404` 安全拒写空壳路径（普通非空书不受影响）。本轮未做真实酒馆/云端写入，仅隔离 Node 合成回归；线上真实原生验收留 DOGG。

### R9-B.1 定向修复（首轮复审两项）

基线 `f0bd878` 上序白的独立回归 `tests/r9b-host-review.test.mjs`（9 项，序白原样，UTF-8 LF，SHA-256 `6cbf134a…c8edc`）为 3 过 / 6 败：合法全角冒号的 create/rename/import 3 条正常对照通过；半角冒号改写文件名（create/rename/import）3 条、导入覆盖确认显示另一书名 1 条、请求未送达且另一页建同名空书后立即读回成功（create/rename）2 条失败。修复后 9/9；只修这两类问题，不改入口、外观、数据格式与宿主，不合并、不部署、不进入 C。

- **输入名会被宿主改写时入口尽早拒绝（`actions.js`、`worldbook-io.js`）**：宿主 `get/edit/delete` 都按 `sanitize-filename(\`${name}.json\`)` 读写，`/api/worldinfo/names` 返回其 stem。原先把未清洗的输入名一路用于新建/改名/导入：如「夜市:一楼」（半角冒号）实际读写「夜市一楼」——覆盖确认显示带冒号的书名却替换了另一本非空书；空闲目标改名时旧书被删，磁盘只剩「夜市一楼」，而当前书、聊天绑定与通知仍是「夜市:一楼」。新增 `isHostBookNameFaithful(name)`（`hostBookFileName` 清洗/255 字节截断后仍为 `${name}.json` 且 stem 等于 name）。`actionCreateNew`、`actionRename`、`actionHandleImport` 在拿到输入名后、任何请求/预留/确认之前检查：不忠实即 `toastr.warning` 说明会被清理或截断成什么名字、请用户改名，然后直接停止；零读零写零删、不动绑定、不弹覆盖确认、不静默替用户更名。普通中文、全角冒号「：」、空格、emoji、带 `.json` 后缀等不被改写的名称照常通过。`worldbook-io.js` 里按清洗/截断后 stem 核对名单的防线保留（`a/b` 命中 `ab` 空壳的 `emptyShell`、`con` 或扩展名被截掉报 `names-unverifiable-name`）。
- **未知写入 + 只读到空壳时不认领（`api.js`、`actions.js`）**：`API.createWorldbook` 与 `API.renameWorldbook` 的异常/核对分支改用 `readBookFromDiskResult` 保留 `emptyShell`。`createWorldbook`：写后读回 `error` 仍返回 `pending:true`（保留待核对）；读回缺失原样报失败；`posted.status !== 'sent'` 且读回 `emptyShell` 时返回 `ok:false, stage:'verify', created:null, pending:true`，不认领、不通知，由 `actionCreateNew` 保留 `pendingCreates` 与预留，不自动重发；明确 `sent` 的普通空书新建照常成功。`renameWorldbook` 写新异常后：读回 `emptyShell` 不再当作 `verified-after-unknown`，置 `stages.writeNew:'unknown'`，返回 `ok:false, stage:'write-new', newOwned:false, oldDeleted:false, newExists:true`，不删旧、不迁移绑定/聊天、不发通知、不重放；明确失败仍不认领他人副本，非空书回包丢失且读回内容匹配仍按原逻辑认领，明确成功的普通空书改名仍可完成。`actionHandleImport` 新名分支在「结果未知 + 导入内容本身是空书 `{entries:{}}` + 读回 emptyShell」时同样不认领，走原有未确认提示并保留预留。`tests/session-harness.mjs` 测试桩同步注入等价的 `hostBookFileName` / `hostBookStem` / `isHostBookNameFaithful`（仅测试夹具）；`tests/r9b2-api-rename.test.mjs` 沙箱补 `readBookFromDiskResult` 读桩，其余既有断言未改（上一轮 `host-get-followups` 中针对旧拦截提示的别名断言按入口守卫改写）。
- **测试与证据**：`tests/r9b-host-review.test.mjs`（9 项，序白原样，UTF-8 LF，SHA-256 `6cbf134a…c8edc`）基线 3/9，修复后 9/9。`tests/host-get-followups.test.mjs` 32 项（新增 8 项）：入口拒绝 `a/b`、超长截断名、`con` 时零请求零写入且目标不变；直接调 io 验证 `a/b` 命中 `ab` 空壳、截断名命中、`con` 报 `names-unverifiable-name`；中文/全角冒号/空格/emoji/`.json` 后缀名称正常新建；首次核对即读到空壳（不注入 GET 失败）时新建保留待核对、手动重试与重载都不认领不重发，空书改名不认领、不删旧、不改绑、不通知，API 层直接核对的新建/改名返回未认领结果；非空书回包未知但已落盘仍可认领并只删旧一次、通知一次；空书导入结果未知且另一页已建同名空书时不认领不通知。全量 `tests/*.test.mjs` 595 项通过（原 578 + 复审 9 + 补充 8）。
- **剩余边界**：输入名不忠实只能在入口提示后由用户改名，系统不自动更名；直接绕过动作入口调用 `API.createWorldbook`/`API.renameWorldbook` 不经该校验（生产调用方只有已加守卫的 `actionCreateNew`/`actionRename`）。空书新建/改名若回包未知且核对只读到空壳，无法区分「本页写入的空书」与「别页先建的空书」，一律保持未认领/待核对，不自动恢复为已创建。其余边界（真实空书与旧空壳不可分、过期名单、无 CAS、写空书核对、原版无 names 宿主安全拒写、仅隔离 Node 回归）同 R9-B。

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
| 未落盘的编辑被切走 | `Actions.flushPendingSave` | 按书会话 | `flushBookSession` 单飞；失败按书退避、`unverified` 只读核对不重放 | 会话读改写并逐字段回执；`posted-verified` 才通知 |
| 正文弹窗保存 | `Actions.applyEntryDraft` | 打开弹窗时的书 | 打开时取凭据与行证据，提交时一次校验正文、关键词与目标身份 | 进入字段意图/会话批次；失效时弹窗保持打开、草稿不丢 |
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
| 编辑页菜单「重命名世界书」 | `Actions.actionRename` | 确认前锁定的书 | 确认前取凭据；等本书待写；锁内目标名查重 + 确认时版本对照；把确认版本传给 API，写新前/删旧前再复核且发前核对原页面；`API.renameWorldbook` 返回 `{ok, stage, oldExists, newExists}` | 写新并核对后才删旧；部分成功保留副本并报告两名状态；成功旧名失效、新名独立 |
| 编辑页菜单「删除世界书」 | `Actions.actionDelete` | 同上 | 走 `deleteBookWithBarrier` | `API.deleteWorldbook` |
| 管理页直接删书 | `Actions.deleteBookDirectly(book)` | 列表项上的书名 | 走 `deleteBookWithBarrier` | 同上 |
| 随角色删除世界书 | `registerCharDeleteListener` | 角色绑定/主书 | 走 `deleteBookWithBarrier`；弹窗等结果再关闭 | 同上 |
| 换角色 / 群 / 聊天 | `Actions.handleContextSwitch` | 当前书 | `contextEpoch` 递增，撤销旧写权与统计，再按新身份重读 | 不直接写；编辑需重新验证后才启用 |
| 新建世界书 | `Actions.actionCreateNew` | 用户输入的书名 | 锁内权威读确认名称不存在 | `API.createWorldbook` |
| 导入新书 / 更新已有书 | `Actions.actionHandleImport` | 用户选定的书名 | 入口冻结上下文；确认前权威读判定新建/覆盖并冻结基线、本页待写与 updateRegex；锁外等本书在途；锁内复核目标版本/存在性与上下文，最终读返回后再核页面，导入旧标全部换新；不降级、结果未知先隔离 | `postBook` + 回读核对；发前过期零写，发后按原实例结算且不清空新页面；确认成功后一次 `reviveBook` |
| 条目快照保存与恢复 | `worldbook-snapshots.js` | 打开弹窗时的书名（快捷入口可为非当前书） | 打开时捕获票据/聊天元数据/逐条证据与草稿；`validateSnapshotDraft` 全快照核全部原对象、分组只核所选，目标缺失/换标/重复或依赖散列变化整体拒绝 | 共用 `updateExtensionBook`：锁内新读、只改自己的扩展块、写前复核与只读回读；确认后才替换弹窗本地 `book` |
| 随机组保存 | `worldbook-random.js` | 打开弹窗时的书名 | 点击时冻结初始∪所选、设置、原成员、资格与覆盖字段；锁内逐目标核身份/依赖、组设置与计数 | 共用保存链；只给实际改动且兼容的无标成员补标，仅改设置不补标 |
| 配套正则编辑/联动 | `worldbook-regex.js` | 显式书名 | 规则 ID/内容/邻项与新增 ID 核对；打开基准与票据来自共用链 | 共用保存链；锁外 `synchronize()` |
| 正则迁移 + 失败补偿 | `worldbook-regex.js` `moveExisting` | 显式书名 | 迁出源规则/位置校验；目标换代、上下文变化或写入结果未知时不补偿；补偿只按本次 `addedIds` 过滤 | 共用保存链写目标；补偿也只经共用链并保留并发无关规则 |

这些链路按书名直写，不经过 `STATE.entries`，因此不会把 A 的内容写进 B；它们和条目写入共用 `worldbook-write-queue.js` 的同一把串行写队列。独立入口按显式书名使用自己的票据，不强套编辑页当前书的凭据。

## 不在本插件范围内的写入

- SillyTavern 原生世界书编辑器及其 `saveWorldInfo` 调用：本插件不拦截、不接管。
- 其他扩展或脚本直接改世界书：同上。
- 布局、注入预测、统计等只读路径：不写世界书。

## 测试与未验边界

合成回归（`node --experimental-vm-modules --test --test-isolation=none tests/*.test.mjs`；截至 R9-B.1 共 595 项通过）：

- `tests/worldbook-write-guard.test.mjs`（14 项，已迁到会话 harness；内存宿主 + 可挂起读取）：A/B 延迟加载下的重排、批量、拖拽、增删、复制拒绝；正文弹窗跨书提交被拒；改名等待保存后切书不改到另一本；删书后迟到读回不授权、不复活；防抖旧列表不覆盖新增/删除/外部更新；排序弹窗取消不污染；换聊天撤销写权；保存失败保留可重试；加载中切模型读回重建统计。
- `tests/worldbook-io.test.mjs`（6 项）：权威读取绕开缓存、受检写入等响应并回读核对、非 2xx 抛错、回读不一致报错、`stableStringify` 与键序无关、删书后缓存摘除。
- `tests/r6-write-chain.test.mjs`（8 项）：跨页面另一页改过的字段与新增条目都保住；两边同改一个字段或双无标整条变化时拒整 UID 并保留磁盘版本；别处已删报删除冲突且不复活；键错位/别名键在真实 `saveEntryDiff` 里 0 写且原始 JSON 不变；新增按磁盘最大 uid；删除不带走外部新增；整表保存以磁盘为基准合并；书没了不写。
- `tests/r6-structure-capture.test.mjs`（5 项，会话引擎迁移）：等本书保存时切书 → 新建/删除/复制全部取消、编辑仍写回原书、B 完全不被碰；不切书时照常执行；保存失败时取消且待写快照保留。
- `tests/r7-save-chain.test.mjs`（9 项，前 6 项迁到会话路径、后 3 项纯 API 对照保留）：首笔失败后继续编辑、重试写回两笔；失败期间起点不被替换；失败状态保留到确认落盘；批量的 `partial`/`conflict` 结果与提示；双无标整条变化时 order/disable 一起拒，同标时照常合并；删除/复制按身份拒绝过期操作。
- `tests/r8-save-chain.test.mjs`（11 项，前 6 项迁到会话路径、后 5 项纯 API 对照保留）：在途编辑后按确认内容重放（A→B→C）、改回原值也要真的写一次（A→B→A）、成功后只推进实际写入的字段、失败时基线不动；排序弹窗与批量首笔失败后重试会重新发请求且不污染共享列表；API 层正文/关键词/order/depth/position 与删除/复制目标身份仍按旧对照断言。
- `tests/r9-session.test.mjs`（15 项）：字段意图只留最新值、比较起点保持第一次原值；B 在途时确认回执不吞 C 且起点推进到 B；already/conflict/unverified/失败四类回执；外部刷新不改编辑起点；迟到读按读序号/写入代次/会话代号三重拒绝；未知 UID 拒绝；纯结构操作不依赖意图；干净会话 TTL 回收、脏会话不被淘汰；缺省字段统一口径；冲突箱独立可取。
- `tests/r9-writer.test.mjs`（12 项）：同标 already 零写、双无标整条一致 compatible 同笔补标、双无标有变化 needs-relocate 拒整 UID（连外部值等于 mine 也拒）；同标第三值判 conflict；身份不同时六个字段全部拒绝；同标不同字段照常合并；目标缺失拒绝；旧数据缺 depth 不误报；只写被改字段并保留其他条目、扩展块与旧表；写后回读的 confirmed/conflict/missing/换标/缺标。
- `tests/load-book-intent.test.mjs`（6 项，会话引擎迁移）：ABA、A 保存在途切书不等待且旧 B 回包不覆盖后一次 B、关面板、换角色、过期列表、异步渲染被覆盖。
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
- `tests/r9b21-barrier.test.mjs`（17 项，R9-B2.1）：删除/改名首次与最终权威读 500、最终复核 404、自身待写落盘后正常删除；导入首次读 500、新建等待期同名出现、覆盖确认期外部修改/删除同名重建/目标删除、确认期切聊天/角色/世界书、取消后重试、结果未知后 loadBook 结清释放预留，以及新建/带正则选择覆盖正常路径；另含自身待写落盘后正常删除/改名（原旧引擎用例已迁到会话路径）。
- `tests/r9b21-review.test.mjs`（27 项，R9-B2.1 独立复审）：原基线 `fed5308918` 为 6 通过 / 21 失败，修复后 27 / 27 通过；覆盖改名 API 目标出现与旧书替换、导入 POST 前后切聊天/切书、删除与改名最终读切换和异常行、空白新建切换、全局偏好保留。
- `tests/r9b22-followups.test.mjs`（17 项，R9-B2.2 补充）：最终复核期间切书/换聊天后保稿重试、API 写入期间切页结算但不抢回页面、导入刷新列表期间切页保护新页面、新建重试只创建一次、API 写前目标复核时切页零写、异常行内容变化、`__GLOBAL_CONFIG__` 保留、管理页删除非当前书与角色删除共用入口、切走再切回的晚到回包取消、删旧前新副本消失保留旧书、导入取消保留未发草稿并可重试。
- `tests/r9b22-review.test.mjs`（21 项，R9-B2.2 独立复审）：`efc745f` 上 8 通过 / 13 失败，B2.3 修复后 21 / 21 通过；覆盖改名部分成功（删旧回包丢失、书单刷新失败、绑定迁移失败）、删旧后重建同名书的旧凭据失效、新建与改名锁外通知不相互等待、新建 edit 已落盘但回包丢失/书单刷新失败、异常 entries 数组容器。
- `tests/r9b23-followups.test.mjs`（6 项，R9-B2.3 补充）：改名删旧未知且复核读失败后旧写权封闭、B 仍可编辑、恢复结清且不重放；删旧未知后旧名被重建时旧凭据失效；旧名原样仍在时旧页可继续编辑；新建落盘待核对不重发，经再次新建或 loadBook 恢复只确认一次；请求未落盘可重试。
- `tests/r9b23-review.test.mjs`（18 项，R9-B2.3 独立复审）：`0359ae6` 上 6 通过 / 12 失败，B2.4 修复后 18 / 18 通过；覆盖写新明确失败不认领外部副本、写新读回失败待核对、待核对并发只结算一次、恢复等待期间切页不抢页/不重发、恢复后宿主书单与绑定同步、删旧未知读失败后仍可恢复等。
- `tests/r9b24-followups.test.mjs`（6 项，R9-B2.4 补充）：恢复时已切聊天/改选全局不被覆盖、同聊天新选择不被覆盖、书单刷新失败与主世界书绑定迁移失败分别上报旧新两个名字、待核对恢复等待期间 `actionRename` 不把 B 当新目标、新建恢复书单失败单报且实例/通知/请求各一次。
- `tests/r9b24-review.test.mjs`（11 项，R9-B2.4 独立复审）：`da31336` 上 2 通过 / 10 失败，B2.5 修复后原 12 项通过；B3 收口把旧引擎复制/删除两项换成 1 项纯比较器对照后为 11 项；真实 ESM 加载 `actions.js` 覆盖普通编辑、会话复制/删除、分组排序、批量不可递归；恢复书单刷新期间切聊天（不切/共享元数据/独立元数据）不覆盖新选择；写新首次读回失败后重开原书只读复核副本并同步书单。
- `tests/r9b25-followups.test.mjs`（3 项，R9-B2.5 补充）：写新待核对复核再失败保留记录且不封旧书、恢复只读核对并同步书单但不删旧/不改绑；确认 X 未落盘解除待核对；X 内容已变不认领、不通知、不删旧 A。
- `tests/r9b3-r6-2.test.mjs`（10 项，R9-B3 真实 ESM）：乙先改再开的三轮正例；弹窗已开改可靠同标非依赖字段/纯新增；快照同 UID 同名同旧散列换对象、分组仅核所选、依赖字段变化、聊天切换/整书换代拒绝、应用到聊天保护；随机组移出/待选被换、设置变化、依赖字段变化与补标边界；正则规则/邻项/换代拒绝且不误写其他规则。
- `tests/r9b3-extension-chain.test.mjs`（7 项，R9-B3 真实 ESM）：权威打开基准只读一次而非宿主缓存、先等本书且别书在途不挡；POST 500 保留名称/控件选择并可重试；断线已写只读确认一次；断线未写未确认后再次核对才可重发；回读失败保持未确认、读失败阻止重复、恢复后按后置条件结清且不自动重放；通知在锁外，监听器重入同一队列不死锁；生产无 legacy 开关且字段保存仍走会话。
- `tests/r9b3-entry-ui.test.mjs`（6 项，R9-B3 真实 ESM + 最小 DOM）：面板工具条快照/随机组入口等本书待写；快捷悬浮球为编辑页非当前书打开快照并保留当前页；ui.js 正则编辑器入口权威基准与独立编辑非当前书；原生正则面板编辑按钮；正则迁移成功/源失败按 addedIds 补偿且保留并发规则/换代不补偿；目标写入未知不删源不重试不补偿。
- `tests/r9b31-review.test.mjs`（13 项，R9-B3.1 独立复审）：正则迁移 normal/import/external/retry；弹窗延迟读 normal/field/extension/newer-read；先存分组再存全快照（替换未选对象 true/false）；随机组读回 same/swap/swap-unknown。基线 `d5dfdc7` 4 过 9 败，B3.1 修复后 13/13。
- `tests/r9b31-followups.test.mjs`（20 项，R9-B3.1 补充）：正则迁移失败恢复/同操作同 ID 重试/外改不补偿/并发保留；生成绑定与导入的重试结清；过期 missing 读三例；慢书不阻塞；快照分组后被替换对象再存被拒与重新分组、新增、删除；随机组回读失败后外页换标不重放；仅改设置时的依赖身份 swap/missing/ambiguous 与同标正例。基线 7 过 13 败，修复后 20/20。
- `tests/r9b32-review.test.mjs`（9 项，R9-B3.2 独立复审）：正则新建/编辑核对失败后重试 same/changed/unsent；随机组未落盘后手动重试有标/无标；旧书未落盘重载同书后可保存快照。基线 `6902d05` 5 过 4 败，B3.2 修复后 9/9。
- `tests/r9b32-followups.test.mjs`（15 项，R9-B3.2 补充）：正则同窗改稿重试/第三稿/连续改稿/ID 占用；随机组无标补标未落盘重试、混合盘面受阻、仅新增无关条目可重试、关窗重开同书重试、仅改设置同标外改可重试、已落盘只读结清不重发不补发通知。基线 9 过 6 败，修复后 15/15。
- `tests/host-get-review.test.mjs`（12 项，序白原样）：dummy（缺书 200 空壳）/404/empty（真实空书）/error（GET 500）× create/rename/import 对照。基线 9/12，修复后 12/12。
- `tests/r9b-host-review.test.mjs`（9 项，序白原样，R9-B.1 独立复审）：合法全角冒号的 create/rename/import 对照；半角冒号会改写文件名时 create/rename/import 均提示改名拒写；导入覆盖确认不得显示另一书名（不弹确认、原书 KEEP 保留）；请求未送达、另一页建同名空书、立即读回成功时 create/rename 不认领、不通知、不删旧、不改绑。基线 3/9，修复后 9/9。
- `tests/host-get-followups.test.mjs`（32 项，R9-B / R9-B.1 补充）：名单失败矩阵（8 种）下新建/改名/导入零写入；名单与重读矛盾、目标抢占（非空/真实空书）、真实空书占名（含确认覆盖拒写与显式删除）、非法名入口拒绝与 io 层清洗/截断对齐、合法名称不误伤、写后未落盘（新建/改名/导入）、旧空壳不被认领（新建/空书改名副本）、首次核对即读到空壳（不注入 GET 失败）的新建/改名/导入不认领不通知不删旧不改绑、非空书回包未知仍可认领、真实空书正常改名、普通非空书与真实 404/GET 500 不查名单。32/32 通过。

本机 st-lab 原生回归（真实面板 + 原生接口 + 磁盘哈希回读，baseline / cloud 两种模式）：`st-lab/tools/dogg-p0-repro.mjs` 的 `r7-1..r7-4` 覆盖首笔失败、快照/随机组/正则覆盖、uid 复用、排序与批量部分冲突；`r8-1..r8-3` 覆盖同一条目连续编辑三组、uid 复用后五个字段与控制组、排序与批量在原弹窗重试；`r9-1..r9-12` 覆盖切书往返、在途续写、外部更新、冲突草稿、回读失败、慢请求、迟到读；`r9-a2-*` 覆盖本轮的展示起点、迟到核对与缓存回退；`r1..r5` 覆盖等待保存后切书、跨书快速保存、双页面并发、保存失败与连续操作、旧数据兼容；另有 390px 触屏编辑。

未验：宿主机无 CAS 时的读写间隙竞态（见上一节，需要宿主事务支持）；真实第三方插件同书并写；双重正则与切卡撤销；移动端拖拽手势；外部以「删除后重建」方式复用 uid 且两边都没有真实标记时，完全同名同内容重建在客户端无法证明连续性（单列为边界；一旦有任一持久字段变化或换标即拒写保稿）。B2 的屏障与书级操作、B3 的共用扩展链与三类入口、R9-B 的 200 空壳 + 实时 names 兼容已在隔离 Node/最小 DOM 合成测试覆盖；真实 SillyTavern、Chromium 双页、390×844 触控与原生磁盘读回（含云端真实 200 空壳 + names 组合）待 DOGG 验收。R9-B 已知边界见上节：真实空书与旧空壳不可区分、过期/空名单被判 missing、`api.createWorldbook` 无写前预检、names 与 POST 间无 CAS、`writeBookChecked` 写空书核对边界、原版无 `/api/worldinfo/names` 宿主的安全拒写。冲突差异/重新定位/确认应用 UI、缺省值统一、优先级纯显示与性能对照仍在阶段 C，未提前实施。索引仍会为每条序列化整条内容，observe 与核对各自建一次索引；本轮不合并快照复用，性能对照留到 C。
