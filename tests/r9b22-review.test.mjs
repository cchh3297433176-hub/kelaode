// R9-B2.2 序白独立回归。放 tests/，从仓库根运行
// node --experimental-vm-modules --test --test-isolation=none tests/r9b22-review.test.mjs
// efc745f。仅合成数据。沿用 session-harness 的 Actions/队列，接回 API、IO 与保存通知。
// 后续若重构了依赖或通知出口，按新接口接回真代码，保留用户场景与断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
// harness 的 Object.assign 会把 lockDepth getter 固定成初值，内存中另导出实时读数与通知钩子。
import { pathToFileURL } from 'node:url';
const url=pathToFileURL(process.cwd()+'/tests/session-harness.mjs');
const harness=readFileSync(url,'utf8')
    .replaceAll("from '../", "from '"+new URL('../',url).href)
    .replace('import.meta.url', JSON.stringify(url.href))
    .replace('h.Actions.setEngine(', 'h.depthNow = () => lockDepth; h.onNotify=fn=>eventSource.on("worldinfo-updated",fn); h.Actions.setEngine(');
const {createSessionHarness,entry,tick}=await import('data:text/javascript;base64,'+Buffer.from(harness).toString('base64'));
import * as identity from '../worldbook-identity.js';

const source = path => readFileSync(path, 'utf8').replace(/\r/g,'');
const strip = s => s.replace(/^import .+;\n/gm,'').replace(/^export /gm,'');
async function setup(mode='normal') {
    const h = createSessionHarness();
    h.state.bindings = {};
    h.seed('A',[entry(1,'old',{kelaodeEntryId:'TA'})]);
    h.seed('B',[entry(1,'other',{kelaodeEntryId:'TB'})]);
    await h.loadNow('A');
    h.trace = [];
    h.events = [];
    const onNotify=async name=>{
        if(name!=='X')return;
        h.events.push({name,depth:h.depthNow()});
        if(h.listener) await h.listener(name);
    };
    h.onNotify(onNotify);
    const context = { ...h.context, characters: [], getRequestHeaders:()=>({}),
        saveSettingsDebounced(){}, saveMetadataDebounced(){},
        async updateWorldInfoList(){
            if (mode==='refresh-error') throw Error('list unavailable');
        } };
    if (mode==='binding-error') context.characters = [{avatar:'a.png',data:{extensions:{world:'A'}}}];
    const env = {
        ...identity, structuredClone, AbortSignal, performance, console, getContext:()=>({...context}),
        worldInfoCache:h.cache, world_info:{charLore:[]}, world_names:['A','B'], selected_world_info:[],
        STATE:h.state, CONFIG:{}, getCharaFilename:()=> 'a.png',
        logger:{info(){},warn(){},error(){},debug(){}}, toastr:{warning(){},error(){},success(){}},
        document:{ getElementById:()=>null,createElement:()=>({style:{},classList:{toggle(){}},remove(){}}),body:{appendChild(){}} },
        event_types:{WORLDINFO_UPDATED:'updated'}, eventSource:{on(){},emit:(type,name)=>onNotify(name)},
        async fetch(url,options){
            const {name,data}=JSON.parse(options.body);
            const response=(status,obj)=>({ok:status===200,status,json:async()=>structuredClone(obj)});
            h.trace.push(url.split('/').pop()+' '+name);
            if(url==='/api/worldinfo/get') return h.disk.has(name)?response(200,h.disk.get(name)):response(404);
            if(url==='/api/worldinfo/edit') {
                if(mode==='edit-fail')return response(500);
                h.disk.set(name,data);
                if(mode==='edit-lost')throw Error('edit reply lost');
                return response(200);
            }
            if(url==='/api/worldinfo/delete') {
                if(mode==='delete-fail')return response(500);
                h.disk.delete(name);
                if(mode==='delete-lost')throw Error('delete reply lost');
                return response(200);
            }
            if(url==='/api/characters/merge-attributes') return response(500);
            throw Error('Unexpected '+url);
        }
    };
    const api = strip(source('api.js'))
        .replace("const { saveBookChecked } = await import('./worldbook-regex.js');",'')
        .replace(/const \[\{ relinkLayoutBook \}, \{ persistLayoutRelink \}\] = await Promise\.all\(\[\s*import\('\.\/layout-store\.js'\), import\('\.\/layout-runtime\.js'\),\s*\]\);/,
            "const relinkLayoutBook = s => s; const persistLayoutRelink = async () => {};");
    const save = strip(source('worldbook-regex.js').match(/export async function saveBookChecked[\s\S]*?\n}/)[0]);
    vm.runInNewContext([strip(source('worldbook-io.js')),save,api,'globalThis.real = API;'].join('\n'),env);
    h.API.createWorldbook = name=>env.real.createWorldbook(name);
    h.API.renameWorldbook = async (...args)=> h.report=await env.real.renameWorldbook(...args);
    h.traceState=()=>JSON.stringify({trace:h.trace,events:h.events,entryPosts:h.posts.map(p=>p.name),report:h.report,books:[...h.disk.keys()],errors:h.errors,owner:h.EntryWrites.capture()?.book});
    return h;
}
for(const mode of ['normal','edit-fail','delete-fail','delete-lost','refresh-error','binding-error']){
    test('rename-'+mode,async()=>{
        const h=await setup(mode);
        await h.Actions.actionRename();
        const old=h.disk.has('A'), next=h.disk.has('X');
        assert.equal(next,mode!=='edit-fail',h.traceState());
        assert.equal(old,['edit-fail','delete-fail'].includes(mode),h.traceState());
        assert.equal(h.trace.filter(t=>t==='edit X').length,1);
        assert.equal(h.trace.filter(t=>t==='delete A').length,mode==='edit-fail'?0:1);
        assert.equal(h.report.oldExists,old,h.traceState());
        assert.equal(h.report.newExists,next,h.traceState());
        if(['edit-fail','delete-fail','binding-error'].includes(mode))assert.equal(h.report.ok,false,h.traceState());
        if(mode==='normal')assert.equal(h.report.ok,true);
        if(!old){
            assert.equal(h.Actions.isBookAlive('A'),false,h.traceState());
            assert.notEqual(h.EntryWrites.capture()?.book,'A',h.traceState());
        }
    });
}
for(const op of ['actionCreateNew','actionRename','actionHandleImport'])test(op+'-listener',async()=>{
    const h=await setup();
    let blocked=false, saved=false, listenerError;
    h.listener=async name=>{
        if(name!=='X')return;
        try{
            await h.loadNow('B');
            h.type(1,'content','from listener');
            const write=h.Actions.flushBookSession('B',{waitForInflight:true}).then(()=>{saved=true});
            // 超时只为主动解开测试中的相互等待，避免污染后续用例。
            await Promise.race([write,tick(300)]);
            blocked=!saved;
        }catch(e){ listenerError=e; }
    };

    if(op==='actionHandleImport'){
        h.allowPostCreate=true;
        await h.Actions.actionHandleImport({name:'x.json',async text(){return JSON.stringify({entries:{1:entry(1,'sample')}})}});
    }else await h.Actions[op]();
    for(let i=0;i<100&&!saved;i++)await tick(5);
    if(listenerError) throw listenerError;
    assert.equal(h.events.length,1,h.traceState());
    assert.equal(h.byUid('B',1).content,'from listener',h.traceState());
    assert.equal(h.posts.filter(p=>p.name==='B').length,1);
    assert.equal(h.state.currentBookName,'B');
    assert.deepEqual([h.events[0].depth,blocked],[0,false],h.traceState());
});
for(const mode of ['normal','delete-lost','refresh-error','binding-error']) test('recreate-'+mode,async()=>{
    const h=await setup(mode);
    const copy=structuredClone(h.disk.get('A'));
    const old=h.EntryWrites.capture();
    await h.Actions.actionRename();
    assert.equal(h.disk.has('A'),false,h.traceState());
    assert.ok(h.disk.has('X'));
    // 另页从原书副本重建，保留 UID 和标记，但改了 comment。旧页不能再写正文。
    copy.entries[1].comment='different book';
    h.nativeWrite('A',copy);
    h.Actions.updateEntry(1,e=>{e.content='late edit'},old);
    await h.Actions.flushBookSession('A',{waitForInflight:true});
    assert.equal(h.byUid('A',1).content,'old',h.traceState());
    assert.equal(h.posts.filter(p=>p.name==='A').length,0);
});
for (const mode of ['normal','edit-lost','refresh-error']) test('create-'+mode,async()=>{
    const h=await setup(mode);
    await h.Actions.actionCreateNew();
    assert.ok(h.disk.has('X'),h.traceState());
    assert.equal(h.trace.filter(t=>t==='edit X').length,1);
    assert.equal(h.errors.some(x=>x.includes('创建失败')),false,h.traceState());
    assert.ok(h.trace.includes('get X')||h.gets.some(g=>g.name==='X'&&g.snapshot),h.traceState());
});
for (const shape of ['array','badRow','valid']) test('overwrite-'+shape,async()=>{
    const h=await setup();
    h.seed('A',[]);
    await h.loadNow('A');
    h.Actions.confirmBookUpdate=async()=>{
        const ext=entry(1,'EXTERNAL');
        h.disk.get('A').entries=shape==='array'?[entry(0,'EXTERNAL')]:shape==='badRow'?{'1':null}:{'1':ext};
        return {confirmed:true,updateRegex:false};
    };
    await h.Actions.actionHandleImport({name:'incoming.json',async text(){
        return JSON.stringify({entries:{1:entry(1,'imported')}});
    }},'A');
    assert.equal(h.posts.length,0,JSON.stringify(h.disk.get('A')));
});
for(const op of ['actionDelete','actionRename']) test(op+'-array',async()=>{
    const h=await setup();
    h.seed('A',[]);
    await h.loadNow('A');
    let n=0;
    h.beforeGet=async name=>{
        if(name==='A'&&++n===1)h.disk.get('A').entries=[entry(0,'EXTERNAL')];
    };
    await h.Actions[op]();
    assert.ok(n>=2);
    assert.equal(h.disk.get('A')?.entries?.[0]?.content,'EXTERNAL',h.traceState());
    assert.equal(h.disk.has('X'),false);
});
