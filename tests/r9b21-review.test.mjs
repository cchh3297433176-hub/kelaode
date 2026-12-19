/**
 * 世界书管理器 R9-B2.1 独立复审与 B2.2 修复交接 · 序白
 * cchh3297433176-hub/kelaode  whale/worldbook-async-token-20261212
 * fed5308918cea0b3529f61fbe2f8914877d1735a  对照 6d56d99
 * 在仓库根目录运行，文件放在 tests/ 内。仅内存宿主，无线上请求。
 * node --experimental-vm-modules --test --test-isolation=none tests/r9b21-review.test.mjs
 *
 * 原 353 项全过。此文件另测 27 项，当前 21 项失败、6 项对照通过。
 * A 为已打开的原书，B 为用户切去的书，X 为新名。beforeGet 在快照取得后、交还调用方前触发。
 *
 * 一、先保住 A 和 X。actions.js actionRename 与 api.js renameWorldbook 要共用用户确认的
 * 旧书版本，不能在 API 内用下一次 GET 重新定基线。动态导入提前完成，写新前尽量贴近
 * 发送复核新名确实缺失、旧名仍匹配、操作仍有效。外部创建 X 或替换 A 时取消，保留双方；
 * 写新后发现异常，保留已生成的副本，报告真实状态。宿主没有条件写入时，记录剩余竞争窗口。
 *
 * 二、在 actionHandleImport、actionCreateNew、actionDelete 和 actionRename 挂起最终 GET，
 * 切书或切聊天。发送前最后一个 await 返回后复核原操作及页面，过期零写、保稿、释放预留。
 * 发送后切页只核实并结算原操作，不重发、不替用户选书。尤其检查 refreshAllContext 后
 * 的 loadBook。区分编辑页、管理页和角色删除回调，不能用当前编辑书名限制所有管理操作。
 *
 * 三、externalChangeBetween 对照原始 entries 的键及未能唯一索引的行，不能因 indexBook
 * 跳过异常行而漏掉外改。保留正常行本页已证实写入的例外，别一律禁写。
 * 四、原有独立问题。refreshAllContext 清理孤儿书元数据时应保留 __GLOBAL_CONFIG__。
 * 复测关闭联级删除提示后导入、刷新和重载。这里只测设置，未触发角色删除。
 *
 * 复测时保留原套件，另补正常路径、失败可重试、旧草稿、重复点击及晚到回包。
 * 若实现调整读序或依赖注入，同步调整挂起点与模拟宿主，维持场景和结果断言。
 * 原生双页、真实 HTTP 与独立磁盘尚未验收。本文件不执行部署。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHarness, entry, tick } from './session-harness.mjs';
import { ENTRY_TAG } from '../worldbook-identity.js';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import {entryFingerprint, freshTag, parseUid, planEntryDiff} from '../worldbook-identity.js';
const tagged = (uid, content, tag, extra = {}) => entry(uid, content, { kelaodeEntryId: tag, ...extra });
const waitFor = async (fn, timeout = 2000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
        if (fn()) return true;
        await tick(10);
    }
    return false;
};
const fileOf = (content = 'imported', extra = {}) => ({
    name: 'x.json',
    async text() {
        return JSON.stringify({
            entries: { 1: { uid: 1, content, kelaodeEntryId: 'TOLD', comment: content, key: [], order: 0, position: 1 } },
            ...extra,
        });
    },
});
const spyDelete = h => {
    const original = h.API.deleteWorldbook;
    const calls = [];
    h.API.deleteWorldbook = async name => {
        calls.push(name);
        return original(name);
    };
    return calls;
};
const spyRename = h => {
    const original = h.API.renameWorldbook;
    const calls = [];
    h.API.renameWorldbook = async (from, to) => {
        calls.push([from, to]);
        return original(from, to);
    };
    return calls;
};

// 沿用 tests/r9b2-api-rename.test.mjs 的 API 沙箱。使用真实改名过程，替换宿主读写和布局模块。
function loadApi(disk, hooks = {}) {
    const source = readFileSync('api.js', 'utf8')
        .replace(/^import .+;\r?\n/gm, '')
        .replace(/^export /gm, '')
        // 沙箱里没有动态 import：写新书的受检写入改走沙箱桩，布局联动 no-op
        .replace("const { saveBookChecked } = await import('./worldbook-regex.js');",
            'const saveBookChecked = async (n, d) => writeBookChecked(n, d);')
        .replace(/const \[\{ relinkLayoutBook \}, \{ persistLayoutRelink \}\] = await Promise\.all\(\[\s*import\('\.\/layout-store\.js'\), import\('\.\/layout-runtime\.js'\),\s*\]\);/,
            "const relinkLayoutBook = s => s; const persistLayoutRelink = async () => {};");
    const sample = {
        console, structuredClone: v => structuredClone(v),
        ENTRY_TAG, entryFingerprint, freshTag, parseUid, planEntryDiff,
        getContext: () => ({
            getRequestHeaders: () => ({}), loadWorldInfo: async () => null,
            characters: [], characterId: 0, chatId: 'chat-1', chatMetadata: {},
            saveSettingsDebounced() {}, saveMetadataDebounced() {}, updateWorldInfoList: async () => {},
        }),
        getCharaFilename: () => 'a.png', world_info: { charLore: [] }, world_names: Object.keys(disk), selected_world_info: [],
        CONFIG: {}, STATE: {}, logger: { info() {}, warn() {}, error() {}, debug() {} },
        readBookFromDisk: async name => (name in disk ? JSON.parse(JSON.stringify(disk[name])) : null),
        writeBookChecked: async (name, data) => {
            if (hooks.write) return hooks.write(name, data, disk);
            disk[name] = JSON.parse(JSON.stringify(data));
            return true;
        },
        stableStringify: value => JSON.stringify(value), forgetBook: () => {},
        event_types: {}, eventSource: { on() {} }, AbortSignal, performance,
        fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
        document: { getElementById: () => null, createElement: () => ({ style: {}, classList: { toggle() {} }, remove() {} }), body: { appendChild() {} } },
        toastr: { error() {}, warning() {}, success() {} },
    };
    vm.createContext(sample);
    vm.runInContext(`${source}\n;globalThis.__api = API;`, sample);
    // saveBookChecked 是 renameWorldbook 动态 import 的；沙箱里改成走 hooks 的写桩
    sample.saveBookChecked = sample.writeBookChecked;
    return sample;
}
async function setup(){
  const h=createSessionHarness();
  h.state.bindings={};
  h.seed('A',[tagged(1,'old','TOLD')]); h.seed('B',[tagged(1,'other','TB')]);
  h.allowPostCreate=true;
  await h.loadNow('A');
  h.Actions.confirmBookUpdate=async()=>({confirmed:true,updateRegex:false});
  return h;
}
for (const phase of ['finalGET','afterPOST']) for (const name of ['A','X']) for (const change of ['chat','book']){
  test([phase,name,change].join('-'), async()=>{
    const h=await setup();
    const gate=h.deferred(); let n=0,entered=false;
    const block=async()=>{entered=true;await gate.promise};
    if(phase==='finalGET')h.beforeGet=async b=>{if(b===name&&++n===2)await block()};
    else h.afterPost=async b=>{if(b===name)await block()};
    const op=h.Actions.actionHandleImport(fileOf(),name==='A'?'A':undefined);
    assert.ok(await waitFor(()=>entered));
    if(change==='chat')h.context.chatId='chat-2';else await h.loadNow('B');
    const snap=h.state.loadIntentId;
    gate.resolve(); await op;
    assert.deepEqual(h.errors,[]);
    assert.equal(h.EntryWrites.isReserved(name),false);
    assert.equal(h.posts.length,phase==='finalGET'?0:1);
    assert.equal(h.byUid(name,1)?.content,phase==="afterPOST"?"imported":name==="A"?"old":undefined);
    assert.equal(h.state.loadIntentId,snap);
    assert.equal(h.state.currentBookName,change==='book'?'B':'A')
  });
}
for (const which of ['badUID','keyMismatch','knownGood','validAdded']){
 test('external-'+which, async()=>{
   const h=await setup();
   h.Actions.confirmBookUpdate=async()=>{
     const data=h.disk.get('A');
     if(which==='badUID')data.entries[2]={uid:'abc',content:'EXTERNAL'};
     if(which==='keyMismatch')data.entries[2]=tagged(3,'EXTERNAL','T3');
     if(which==='validAdded')data.entries[2]=tagged(2,'EXTERNAL','T2');
     if(which==='knownGood')data.entries[1].content='EXTERNAL';
     return {confirmed:true,updateRegex:false};
   };
   await h.Actions.actionHandleImport(fileOf(),'A');
   assert.equal(h.posts.length,0)
 })
}
for(const op of ['delete','rename']) for(const change of ['book','chat','anomaly','external']) {
 test(op+'-'+change, async()=>{
    const h=await setup(); const calls=op==='delete'?spyDelete(h):spyRename(h);
    let num=0;const gate=h.deferred();let entered=false;
    h.beforeGet=async b=>{
      if(b!=='A')return;
      num++;
      if(num===1&&change==='anomaly')h.disk.get('A').entries[2]=tagged(3,'external','T3');
      if(num===1&&change==='external')h.setDiskEntry('A',1,{content:'external'});
      if(num===2){entered=true;await gate.promise;}
    };
    const running=op==='delete'?h.Actions.actionDelete():h.Actions.actionRename();
    assert.ok(await waitFor(()=>entered));
    if(change==='book')await h.loadNow('B');
    if(change==='chat')h.context.chatId='chat-2';
    gate.resolve();await running;
    assert.equal(calls.length,0);
    assert.equal(h.disk.has("A"),true);
    assert.equal(h.EntryWrites.isReserved("A"),false);
 })
}
for(const change of ['newTarget','oldReplaced','clean'])test('rename-API-'+change,async()=>{
   const h=await setup();
   const sample=loadApi(Object.fromEntries(h.disk));
   sample.__api.deleteWorldbook=h.API.deleteWorldbook;
   const writes=[];
   const ref=tagged(1,'external','T1');
   sample.readBookFromDisk=async name=>structuredClone(h.disk.get(name)??null);
   sample.writeBookChecked=async(name,d)=>{writes.push(name);h.disk.set(name,structuredClone(d));return true};
   h.API.renameWorldbook=(...args)=>sample.__api.renameWorldbook(...args);
   let count=0;
   h.beforeGet=async name=>{
      if(name!=='A'||++count!==2)return;
      if(change==='newTarget')h.seed('X',[ref]);
      if(change==='oldReplaced')h.seed('A',[ref]);
   };
   await h.Actions.actionRename();
   assert.deepEqual(h.errors,[]);
   assert.equal(writes.length,change==='clean'?1:0);
   assert.equal(h.disk.has('A'),change!=='clean');
});
for (const change of ['book','chat','clean'])test('create-'+change,async()=>{
    const h=await setup();
    const gate=h.deferred(); let entered=false;
    h.beforeGet=async name=>{if(name==='X'){entered=true;await gate.promise;}};
    const running=h.Actions.actionCreateNew();
    assert.ok(await waitFor(()=>entered));
    if(change==='book')await h.loadNow('B');
    if(change==='chat')h.context.chatId='chat-2';
    gate.resolve();await running;
    assert.deepEqual(h.errors,[]);
    assert.equal(h.disk.has('X'),change==='clean');
    assert.equal(h.state.currentBookName,change==='book'?'B':change==='chat'?'A':'X');
});
test('导入后仍保留关闭联级删除提示的偏好',async()=>{
    const h=await setup();
    let metadata={A:{tags:['ok']}};
    h.API.getMetadata=()=>metadata;
    h.API.saveMetadata=async m=>{metadata=structuredClone(m);};
    await h.Actions.saveGlobalConfig({deleteWbWithChar:false});
    assert.equal(h.Actions.getGlobalConfig().deleteWbWithChar,false);
    await h.Actions.actionHandleImport(fileOf(),'A');
    assert.equal(h.byUid('A',1).content,'imported');
    assert.deepEqual(h.errors,[]);
    assert.equal(h.Actions.getGlobalConfig().deleteWbWithChar,false);
});
