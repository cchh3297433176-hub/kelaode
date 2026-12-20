// R9-B2.4 独立复审。仓库根执行 node --experimental-vm-modules --test --test-isolation=none tests/r9b24-review.test.mjs
// 保留 actions.js 的原始 ESM 导入。复用 session-harness 的宿主、磁盘、状态和 UI 桩，
// 不把导入函数挂到全局，避免掩盖漏 import。没有线上请求或实际用户数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const root=pathToFileURL(process.cwd()+'/');
const read=p=>readFileSync(p,'utf8').replace(/\r/g,'');
const helper=read('tests/session-harness.mjs')
    .replaceAll("from '../","from '"+root.href)
    .replace('import.meta.url',JSON.stringify(new URL('tests/session-harness.mjs',root).href))
    .replace(/    vm\.createContext\(sandbox\);[\s\S]*?(?=    Object\.assign\(h,)/,'    h.fixture=sandbox;\n')
    .replace("h.Actions.setEngine('session');",'');
const {createSessionHarness,entry}=await import('data:text/javascript;base64,'+Buffer.from(helper).toString('base64'));
async function open(engine='session'){
    const h=createSessionHarness(), f=h.fixture;
    const fields=['document','localStorage','toastr','confirm','prompt','setTimeout','clearTimeout','structuredClone','console'];
    const context=vm.createContext({...Object.fromEntries(fields.map(k=>[k,f[k]])),Map,Set,Date,performance});
    const src=read('actions.js');
    const actions=new vm.SourceTextModule(src,{context,identifier:'actions.js'});
    await actions.link(async spec=>{
        // 纯模块使用项目原有实现。宿主相关模块按原始 import 列表提供桩。
        const actual=['./worldbook-identity.js','./worldbook-write-guard.js','./worldbook-session.js',
            './worldbook-session-writer.js','./worldbook-structure.js','./worldbook-regex-core.js'].includes(spec);
        const mod=actual?await import(new URL(spec,root)):f;
        const names=actual?Object.keys(mod):[...src.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)]
            .filter(m=>m[2]===spec).flatMap(m=>m[1].split(',').map(s=>s.trim().split(/\s+/)[0]).filter(Boolean));
        return new vm.SyntheticModule(names,function(){for(const n of names)this.setExport(n,mod[n]);},{context,identifier:spec});
    });
    await actions.evaluate();
    h.Actions=actions.namespace.Actions;
    h.Actions.setEngine(engine);
    h.seed('A',[entry(1,'first',{kelaodeEntryId:'T1',order:1}),entry(2,'second',{kelaodeEntryId:'T2',order:2})]);
    h.API.loadBook=async name=>h.diskEntries(name);
    await h.loadNow('A');
    assert.equal(h.EntryWrites.capture()?.book,'A',JSON.stringify(h.errors));
    assert.equal(h.state.entries.length,2);
    return h;
}
test('ESM 普通编辑对照',async()=>{
    const h=await open();
    h.type(1,'content','edited');
    await h.Actions.flushBookSession('A',{waitForInflight:true});
    assert.equal(h.byUid('A',1).content,'edited');
    assert.equal(h.posts.length,1);
});
for(const op of ['duplicateEntry','deleteEntry'])test('ESM session '+op,async()=>{
    const h=await open();
    assert.equal(await h.Actions[op](1),true);
    assert.equal(h.diskEntries('A').length,op==='duplicateEntry'?3:1);
    assert.equal(h.posts.length,1);
});
test('ESM 分组排序',async()=>{
    const h=await open(), token=h.EntryWrites.capture();
    const groups=h.Actions.captureSortGroups(token);
    await h.Actions.saveEntryOrder(token,new Map([[1,11],[2,12]]),groups);
    assert.equal(h.byUid('A',1).order,11);
    assert.equal(h.posts.length,1);
});
test('ESM 批量不可递归',async()=>{
    const h=await open(), token=h.EntryWrites.capture();
    const targets=h.Actions.captureStructureEvidence([1,2],token);
    await h.Actions.batchSetExcludeRecursion([1,2],true,token,targets);
    assert.equal(h.byUid('A',1).excludeRecursion,true);
    assert.equal(h.posts.length,1);
});
for(const op of ['duplicateEntry','deleteEntry'])test('ESM legacy '+op+' 到达 API 并带身份',async()=>{
    const h=await open('legacy');
    const calls=[];
    h.API.copyEntry=async (book,uid,identity)=>{calls.push([book,uid,identity]);return {ok:true}};
    h.API.deleteEntries=async (book,[target])=>{calls.push([book,target.uid,target.identity]);return {ok:true,removed:1,stale:[]}};
    await h.Actions[op](1);
    assert.equal(calls.length,1);
    assert.deepEqual(calls[0].slice(0,2),['A',1]);
    assert.ok(calls[0][2]);
});

// 接回 B2.4 书单与绑定宿主，记录调用保存时实际处于哪个聊天。
const prelude=read('tests/r9b24-followups.test.mjs').split('\ntest(')[0];
const {setup,pendingRename}=await import('data:text/javascript;base64,'+
    Buffer.from(prelude+'\n export {setup,pendingRename};').toString('base64'));
for(const change of ['none','shared','separate'])test('恢复刷新书单期间切聊天 '+change,async()=>{
    const h=await pendingRename();
    const saved=[];
    const refresh=h.envContext.updateWorldInfoList;
    h.envContext.saveMetadataDebounced=()=>saved.push(h.envContext.chatId);
    h.envContext.updateWorldInfoList=h.context.updateWorldInfoList=async()=>{
        if(change!=='none'){
            h.envContext.chatId=h.context.chatId='chat-2';
            if(change==='separate')h.envContext.chatMetadata=h.context.chatMetadata={world_info:'B'};
        }
        await refresh();
    };
    await h.loadNow('A');
    assert.equal(h.events.length,1);
    assert.deepEqual([...h.globals],['X']);
    assert.equal(h.context.chatMetadata.world_info,change==='none'?'X':change==='shared'?'A':'B');
    assert.deepEqual(saved,change==='none'?['chat-1']:[]);
});
for(const mode of ['ok','lost'])test('新副本已落盘、首次读回失败后重新打开 A '+mode,async()=>{
    const h=await setup();
    h.editMode=mode;
    h.apiFailGet=n=>n==='X'&&h.disk.has('X');
    await h.Actions.actionRename();
    assert.equal(h.report.newExists,null);
    assert.equal(h.events.length,0);
    h.apiFailGet=null;
    const count=()=>h.trace.filter(t=>t==='get X').length+h.gets.filter(t=>t.name==='X').length;
    const before=count();
    await h.Actions.refreshAllContext();
    await h.loadNow('A');
    assert.equal(h.trace.filter(t=>t==='edit X').length,1);
    assert.equal(h.trace.includes('delete A'),false);
    assert.deepEqual([...h.globals],['A']);
    assert.equal(h.disk.has('A')&&h.disk.has('X'),true);
    assert.ok(count()>before,'提示待核对后，重开原书没有对 X 发起只读复核');
    assert.ok(h.state.allBookNames.includes('X'),'副本 X 应出现在书单中');
});
