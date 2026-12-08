
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
const apiSrc=readFileSync('api.js','utf8').replace(/^import .+;\n/gm,'').replace(/^export /gm,'');
const act=readFileSync('actions.js','utf8');
function fixture(options={}) {
 const a={avatar:'a.png',data:{extensions:{world:'before',unrelated:1}}}, b={avatar:'b.png',data:{extensions:{world:'other'}}};
 const ctx={characterId:0,characters:[a,b],getRequestHeaders:()=>({})}, selector={value:'before'}, logs=[], calls=[], pending=[];
 const state={boundBooksCacheVersion:0,boundBooksCache:null};
 const s={STATE:state,getContext:()=>ctx,performance,AbortSignal,document:{getElementById:(id)=>id==='character_world'?selector:null},logger:{info(...a){logs.push(a);},warn(...a){logs.push(a);}},
 fetch:async (url,params)=>{const body=JSON.parse(params.body);calls.push([url,body]);if(options.hold && calls.length===1) await new Promise(r=>pending.push(r));
 if(options.fail==='network') throw Error('offline');
 if(url.endsWith('merge-attributes')) return {ok:options.fail!=='http',status:500,json:async()=>({updated:options.fail==='notAck'?[]:['a.png']})};
 return {ok:options.fail!=='verifyHttp',status:502,json:async()=>({avatar:options.fail==='wrongCard'?'b.png':'a.png',data:{extensions:{world:options.fail==='mismatch'?'before':options.name??'new'}}})};}
 };
 vm.createContext(s);vm.runInContext(apiSrc+'\nvar run=charUpdatePrimaryWorld; var api=API;',s);
 return {s,a,b,ctx,selector,logs,calls,pending,state};
}
test('write only the targeted field and verify persisted value before changing UI',async()=>{
 const f=fixture(); await f.s.run('new','a.png');
 assert.deepEqual(f.calls.map(x=>x[1]),[{avatars:['a.png'],data:{data:{extensions:{world:'new'}}}},{avatar_url:'a.png'}]);
 assert.equal(f.selector.value,'new');assert.equal(f.a.data.extensions.unrelated,1);
});
for(const fail of ['network','http','notAck','verifyHttp','wrongCard','mismatch']) test('no false success on '+fail,async()=>{
 const f=fixture({fail}); await assert.rejects(f.s.run('new','a.png'),/未能确认/);
 assert.equal(f.a.data.extensions.world,'before');assert.equal(f.selector.value,'before');
 assert.ok(!JSON.stringify(f.logs).includes('a.png'));
});
test('explicit unbind still works',async()=>{const f=fixture({name:''});await f.s.run('','a.png');assert.equal(f.a.data.extensions.world,'');});
test('stale control after switch sends nothing',async()=>{const f=fixture(); f.ctx.characterId=1;await assert.rejects(f.s.run('new','a.png'),/角色已切换/);assert.equal(f.calls.length,0);});
test('switch during write does not touch second card; concurrent write same card rejected',async()=>{
 const f=fixture({hold:true});const write=f.s.run('new','a.png'); await assert.rejects(f.s.run('new','a.png'),/上一笔/);
 f.ctx.characterId=1;f.selector.value='other';f.pending[0]();await write;
 assert.equal(f.selector.value,'other');assert.equal(f.b.data.extensions.world,'other');assert.equal(f.a.data.extensions.world,'new');
});
test('simultaneous index requests share one in-flight scan',async()=>{
 const f=fixture();let count=0, resolve;
 f.s.api.scanBoundBooks=()=>{count++;return new Promise(r=>{resolve=r;});};
 const one=f.s.api.getAllBoundBookNames(), two=f.s.api.getAllBoundBookNames();
 assert.equal(count,1);const map={};resolve(map);assert.equal(await one,map);assert.equal(await two,map);
});
test('refresh starts expensive index only inside an open Manage view',async()=>{
 const start=act.indexOf('    async refreshAllContext()'),end=act.indexOf('    async refreshManageBindings()',start); 
 const state={currentView:'editor',bindings:{}};
 let scan=0; const s={STATE:state,CONFIG:{id:'panel'},document:{getElementById:()=>({})},API:{getAllBookNames:async()=>[],getCharBindings:async()=>({}),getGlobalBindings:async()=>[],getChatBinding:async()=>null,getMetadata:()=>({})},UI:{renderBookSelector:()=>{}},requestRegexSync:()=>{},logger:{error(...args){throw args[1];}}};
 vm.createContext(s);vm.runInContext('var a={'+act.slice(start,end)+' refreshManageBindings(){tick();}};',Object.assign(s,{tick:()=>scan++}));
 await s.a.refreshAllContext();assert.equal(scan,0);state.currentView='manage';await s.a.refreshAllContext();assert.equal(scan,1);
});
