import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

const moduleSource = name => readFile(new URL('../' + name, import.meta.url), 'utf8');
const actual = ['layout-runtime.js','layout-core.js','layout-store.js','layout-permanent.js','worldbook-chat.js','worldbook-random.js','worldbook-identity.js'];

async function fixture() {
    const source={ uid: 4,key:[],keysecondary:[],comment:'Fixture title',content:'No shared source body',constant:true,position:4,depth:5,order:6,role:1,disable:false };
    const fixtureBook = { entries: { '4':source } };
    const settings = {};
    const makeContext = chatId => ({chatId,characterId:0,chars:[],characters:[{avatar:'fixture.png'}],chatMetadata:{},extensionSettings:settings,
        loadWorldInfo:async () => structuredClone(fixtureBook), getRequestHeaders:()=>({}),
    });
    let context = makeContext('a'), durable = {}, failSave = false, reads = 0, sends = 0, waitBook;
    const sessionStorage = new Map();
    const sandbox = vm.createContext({
        console, crypto, TextEncoder, AbortSignal, structuredClone,
        sessionStorage: { getItem: k=>sessionStorage.get(k), setItem:(k,v)=>sessionStorage.set(k,v), removeItem:k=>sessionStorage.delete(k) },
        fetch: async path=>{
            if(path==='/api/settings/get') { reads++; return { ok:true,json:async()=>({settings:JSON.stringify({extension_settings:durable})}) }; }
            throw new Error('Unexpected endpoint ' + path);
        },
    });
    const modules = new Map();
    const stub=(spec,entries)=>modules.set(spec,new vm.SyntheticModule(Object.keys(entries),function(){
        for(const [name,value] of Object.entries(entries)) this.setExport(name,value);
    },{context:sandbox,identifier:spec}));
    stub('../../../extensions.js',{getContext:()=>context,extension_settings:settings});
    stub('../../../world-info.js',{world_names:['fixture']});
    stub('../../../../script.js',{saveSettings:async()=>{sends++;if(!failSave)durable=structuredClone(settings);}});
    stub('./worldbook-shared-write.js',{
        captureBookDialog:()=>({}),
        prepareBookForEdit:async()=>{},
        bookTicketCurrent:()=>true,
        updateBook:()=>{},
    });
    stub('./worldbook-io.js',{
        readBookFromDiskResult:async name=>{
            const data=await context.loadWorldInfo(name);
            return data?{status:'ok',data,error:null}:{status:'missing',data:null,error:null};
        },
    });
    stub('./worldbook-regex.js',{
        getBoundWorldbooks:async()=>['fixture'],
        withWorldbookWriteLock:fn=>fn(),
        saveBookChecked:async()=>{throw new Error('Unexpected permanent write');},
        updateBook:()=>{},
    });
    for(const k of actual) modules.set('./'+k,new vm.SourceTextModule(await moduleSource(k),{context:sandbox,identifier:k}));
    const linker=spec=>{if(!modules.has(spec))throw Error('Missing fixture module '+spec);return modules.get(spec);};
    for (const file of ['./layout-runtime.js','./worldbook-random.js']) {
        await modules.get(file).link(linker);await modules.get(file).evaluate();
    }
    return {source,fixtureBook,settings,module:modules.get('./layout-runtime.js').namespace,
        random:modules.get('./worldbook-random.js').namespace, store:modules.get('./layout-store.js').namespace,
        chat:modules.get('./worldbook-chat.js').namespace,
        context:()=>context, switchChat:chatId=>{context=makeContext(chatId);},
        setFail: v=>failSave=v, counts:()=>[sends,reads],
        wait:()=>{context.loadWorldInfo=()=>new Promise(resolve=>{waitBook=resolve;});},
        release:()=>waitBook?.(structuredClone(fixtureBook)),
    };
}
const millis=()=>new Promise(r=>setImmediate(r));

test('loaded editor ignores old reads and verifies explicit settings save',async()=>{
    const f=await fixture();const api=f.module.layoutAdapter;
    f.wait();const inflight=api.load();
    await millis();f.switchChat('b');f.release();
    await assert.rejects(inflight,/切换/);
    const init=await api.load();assert.equal(init.rows[0].depth,5);
    await api.saveDraft(init,[{...init.rows[0],depth:10}]);
    const after=await api.load();assert.equal(after.rows[0].depth,10);
    assert.deepEqual(f.counts(),[1,1]);
    f.setFail(true);
    await assert.rejects(api.saveDraft(after,[{...after.rows[0],depth:11}]),/未能确认/);
    assert.equal((await api.load()).rows[0].depth,10);
    f.switchChat('other');assert.equal((await api.load()).rows[0].depth,5);
});

test('native outgoing records only role/index and unique whole-message hints, never content',async()=>{
    const f=await fixture(), m=f.module;
    const ctx=f.context();
    m.beginLayoutGeneration(ctx,'normal',{},true);
    m.recordLayoutActivation([{...f.source,world:'fixture'}],ctx);
    assert.equal(m.readRecentLayoutActivation(ctx).status,'none');
    m.beginLayoutGeneration(ctx,'normal',{},false);
    m.recordLayoutActivation([{...f.source,world:'fixture'}],ctx);
    m.recordLayoutOutgoing({messages:[{role:'system',content:f.source.content},{role:'assistant',content:'Private output'}]},ctx);
    const started=m.readRecentLayoutActivation(ctx);
    assert.equal(started.entries[0].title,'Fixture title');
    assert.equal(started.outgoing.messages[0].match.uid,'4');
    assert.equal(started.outgoing.messages[1].match,undefined);
    assert.equal(started.finalAvailable,false);
    assert.ok(!JSON.stringify(started).includes(f.source.content));
    assert.ok(!JSON.stringify(started).includes('Private output'));
    m.recordLayoutOutgoing({messages:[{role:'system',content:f.source.content},{role:'user',content:f.source.content}]},ctx);
    assert.ok(m.readRecentLayoutActivation(ctx).outgoing.messages.every(x=>!x.match));
    m.finishLayoutGeneration(ctx);
    f.switchChat('other');
    assert.equal(m.readRecentLayoutActivation(f.context()).status,'none');
});

test('native empty or overlapping scans report unknown, not zero or stale',async()=>{
    const f=await fixture(), m=f.module, ctx=f.context();
    m.beginLayoutGeneration(ctx,'normal',{},false);
    m.finishLayoutGeneration(ctx);
    assert.equal(m.readRecentLayoutActivation(ctx).status,'unknown');
    m.beginLayoutGeneration(ctx,'normal',{},false);
    m.beginLayoutGeneration(ctx,'normal',{},false);
    m.recordLayoutActivation([{...f.source,world:'fixture'}],ctx);
    assert.equal(m.readRecentLayoutActivation(ctx).status,'unknown');
});

test('runtime uses shared context, does not modify original raw book, and aborts stale preparations',async()=>{
    const f=await fixture(), { layoutAdapter:api }=f.module;
    const session=await api.load();
    await api.saveDraft(session,[{...session.rows[0],depth:10,disabled:true}]);
    const metadata=f.context().chatMetadata;
    // Existing group and entry snapshots have priority for fields they specify.
    const legacyModule = f.random;
    const noControl={globalLore:[{...f.source,world:'fixture'}],chatLore:[]};
    await legacyModule.applyWorldbookRuntime(noControl,f.context(),['fixture'],Math.random,f.store.applyLayoutEntries,f.context);
    assert.equal(noControl.globalLore[0].disable,true);
    assert.equal(noControl.globalLore[0].depth,10);
    assert.equal(f.source.disable,false);
    metadata.kelaode_worldbook_controls=[{name:'fixture',groupStates:{4:{fingerprint:f.chat.entryFingerprint(f.source),disabled:false}}}];
    const withGroupState={globalLore:[{...f.source,world:'fixture'}],chatLore:[]};
    await legacyModule.applyWorldbookRuntime(withGroupState,f.context(),['fixture'],Math.random,f.store.applyLayoutEntries,f.context);
    assert.equal(withGroupState.globalLore[0].disable,false);
    assert.equal(withGroupState.globalLore[0].depth,10);
    assert.equal((await api.load()).rows[0].disabled,false);
    f.wait();
    const stale={globalLore:[{...f.source,world:'fixture',group:'fixture-group'}],chatLore:[]};
    const pending=legacyModule.applyWorldbookRuntime(stale,f.context(),['fixture'],Math.random,f.store.applyLayoutEntries,f.context);
    await millis(); f.switchChat('other'); f.release(); await pending;
    assert.equal(stale.globalLore[0].depth,5);
    assert.equal(stale.globalLore[0].disable,false);
    assert.notEqual(f.context().chatMetadata,metadata);
});

test('native budget correlates by real entry references and is not exposed for dry/uncertain scans',async()=>{
    const f=await fixture(), m=f.module, ctx=f.context();
    m.beginLayoutGeneration(ctx,'normal',{},false);
    const entry={...f.source,world:'fixture'};
    m.recordLayoutScan({activated:{entries:new Map([['fixture.4',entry]])},budget:{current:120,overflowed:true}},ctx);
    assert.equal(m.readRecentLayoutActivation(ctx).budget,null);
    m.recordLayoutActivation([{...entry}],ctx);
    assert.equal(m.readRecentLayoutActivation(ctx).budget,null);
    m.recordLayoutActivation([entry],ctx);
    assert.equal(m.readRecentLayoutActivation(ctx).budget.limit,120);
    assert.equal(m.readRecentLayoutActivation(ctx).budget.overflowed,true);
});
