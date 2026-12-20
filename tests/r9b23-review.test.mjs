// R9-B2.3 序白独立复审。放 tests/，仓库根运行
// node --experimental-vm-modules --test --test-isolation=none tests/r9b23-review.test.mjs
// 复用本轮 followups 的 setup，只替换宿主的书单缓存、挂起点及参数，不改业务分支。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const base=pathToFileURL(process.cwd()+'/');
const code=readFileSync('tests/r9b23-followups.test.mjs','utf8').replace(/\r/g,'').split("\ntest(")[0]
    .replace("import * as identity from '../worldbook-identity.js';",
             "import * as identity from '"+new URL('worldbook-identity.js',base).href+"';")
    .replace('if (h.editMode === \'fail\')', 'if(h.beforeApiEdit)await h.beforeApiEdit(name,data);if (h.editMode === \'fail\')')
    .replace('    return h;',String.raw`
    h.names=env.world_names;
    h.globals=env.selected_world_info;
    h.globals.push('A');
    h.context.chatMetadata.world_info='A';
    h.listRefreshes=0;
    h.context.updateWorldInfoList=context.updateWorldInfoList=async()=>{
        h.listRefreshes++;
        h.names.splice(0,h.names.length,...h.disk.keys());
    };
    h.API.getAllBookNames=()=>env.real.getAllBookNames();
    h.diagnostic=()=>JSON.stringify({trace:h.trace,page:h.state.currentBookName,events:h.events.length,
        names:h.names,bindings:[h.globals,h.context.chatMetadata.world_info],disk:[...h.disk.keys()],
        refreshes:h.listRefreshes,errors:h.errors,warnings:h.warnings});
    return h;`);
const {setup}=await import('data:text/javascript;base64,'+Buffer.from(code+'\nexport {setup};').toString('base64'));

async function pending(kind){
    const h=await setup();
    if(kind==='rename'){
        h.deleteMode='lost';
        h.apiFailGet=()=>h.deleteIssued;
        await h.Actions.actionRename();
        assert.equal(h.report.stage,'delete-old-unknown',h.diagnostic());
        assert.ok(h.EntryWrites.isReserved('A'));
    }else{
        h.editMode=kind==='absent'?'not-applied':'lost';
        h.apiFailGet=n=>n==='X';
        await h.Actions.actionCreateNew();
        assert.ok(h.EntryWrites.isReserved('X'));
    }
    h.apiFailGet=null;
    h.editMode=h.deleteMode='ok';
    assert.equal(h.events.length,0);
    return h;
}
function pause(h,book){
    const gate=h.deferred(), seen=h.deferred();
    let held=false;
    h.beforeGet=async name=>{
        if(held||name!==book)return;
        held=true; seen.resolve(); await gate.promise;
    };
    return { seen:seen.promise, release:()=>gate.resolve() };
}
function count(h,t){return h.trace.filter(x=>x===t).length}
for(const kind of ['create','rename']){
    test(kind+'-recover-single',async()=>{
        const h=await pending(kind);
        await h.loadNow('X');
        assert.equal(h.events.length,1,h.diagnostic());
        assert.equal(h.Actions.sessionFor('X').incarnation,1);
        assert.equal(count(h,'edit X'),1);
        assert.equal(count(h,'delete A'),kind==='rename'?1:0);
    });
    test(kind+'-recover-twice',async()=>{
        const h=await pending(kind);
        await Promise.all([h.loadNow('X'),h.loadNow('X')]);
        assert.deepEqual([count(h,'edit X'),h.events.length,h.Actions.sessionFor('X').incarnation],[1,1,1],h.diagnostic());
    });
    test(kind+'-recover-switch', {timeout:2500},async()=>{
        const h=await pending(kind);
        const p=pause(h,'X');
        const task=h.loadNow('X');
        await p.seen;
        await h.loadNow('B');
        const token=h.EntryWrites.capture();
        p.release();await task;
        assert.equal(h.state.currentBookName,'B',h.diagnostic());
        assert.ok(h.EntryWrites.stillOwned(token),h.diagnostic());
        assert.equal(count(h,'edit X'),1);
    });
    test(kind+'-recover-list',async()=>{
        const h=await pending(kind);
        if(kind==='rename')await h.loadNow('A');
        else await h.Actions.actionCreateNew();
        await h.Actions.refreshAllContext();
        assert.deepEqual([...h.state.allBookNames].sort(),[...h.disk.keys()].sort(),h.diagnostic());
        assert.equal(count(h,'edit X'),1);
    });
}
for(const mode of ['normal','recover'])test('rename-binding-'+mode,async()=>{
    const h=mode==='normal'?await setup():await pending('rename');
    const n=h.toasts.length;
    if(mode==='normal')await h.Actions.actionRename();
    else await h.loadNow('A');
    assert.equal(h.disk.has('A'),false);
    assert.equal(h.disk.has('X'),true);
    assert.equal(count(h,'delete A'),1);
    const rebound=h.globals[0]==='X'&&h.context.chatMetadata.world_info==='X';
    const reported=h.toasts.slice(n).some(t=>/绑定|关联/.test(t.message));
    assert.ok(rebound||reported,h.diagnostic());
});
test('create-retry-switch-no-stale-write',{timeout:2500},async()=>{
    const h=await pending('absent');
    const p=pause(h,'X');
    const task=h.Actions.actionCreateNew();
    await p.seen;
    await h.loadNow('B');
    p.release();await task;
    assert.equal(count(h,'edit X'),1,h.diagnostic());
    assert.equal(h.state.currentBookName,'B');
});
for(const copy of [false,true])test('rename-http-failure-copy-'+copy,async()=>{
    const h=await setup();
    h.editMode='fail';
    // 我方 edit X 明确返回 HTTP 500。另页可恰好复制同一份 A 到 X。
    if(copy)h.beforeApiEdit=async()=>h.nativeWrite('X',structuredClone(h.disk.get('A')));
    await h.Actions.actionRename();
    assert.equal(count(h,'edit X'),1);
    assert.equal(count(h,'delete A'),0,h.diagnostic());
    assert.ok(h.disk.has('A'));
    assert.equal(h.disk.has('X'),copy);
    assert.equal(h.events.length,0);
});
test('rename-recheck-still-offline-then-recover',async()=>{
    const h=await pending('rename');
    h.getStatus=name=>name==='X'?'error':null;
    await h.loadNow('A');
    assert.equal(h.events.length,0);
    h.getStatus=null;
    await h.loadNow('X');
    assert.equal(h.events.length,1,h.diagnostic());
    assert.equal(count(h,'edit X'),1);
    assert.equal(count(h,'delete A'),1);
});
for(const mode of ['ok','lost'])test('rename-verify-new-unreadable-'+mode,async()=>{
    const h=await setup();
    h.editMode=mode;
    h.apiFailGet=name=>name==='X'&&h.disk.has('X');
    await h.Actions.actionRename();
    assert.equal(count(h,'delete A'),0,h.diagnostic());
    assert.equal(h.events.length,0);
    assert.equal(h.disk.has('A')&&h.disk.has('X'),true);
    assert.equal(h.report.newExists,null);
    assert.equal(h.errors.some(t=>String(t).includes('新名未生成')),false,h.diagnostic());
});
for(const kind of ['create','rename'])test(kind+'-normal-list',async()=>{
    const h=await setup();
    if(kind==='create')await h.Actions.actionCreateNew();
    else await h.Actions.actionRename();
    await h.Actions.refreshAllContext();
    assert.deepEqual([...h.state.allBookNames].sort(),[...h.disk.keys()].sort(),h.diagnostic());
    assert.equal(h.events.length,1);
    assert.equal(count(h,'edit X'),1);
});
