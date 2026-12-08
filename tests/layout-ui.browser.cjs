const { chromium } = require(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES ? process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES + '/playwright' : 'playwright');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname,'..');
const output=process.env.KLU_SCREENSHOTS;
const fixture = String.raw`
import {createLayoutRow} from '/layout-core.js';
import {openLayoutEditor} from '/layout-ui.js';
const mk=(book,id,title,pos,dep,order,role,content,rest={})=>createLayoutRow(book,id,{comment:title,position:pos,depth:dep,order,role,content,disable:rest.disabled},{random:rest.random});
const seed=[
 mk('灯塔档案',0,'雾夜航线',0,4,100,0,'灯塔三闪后，港口夜航船先沿旧轨道缓行。'),
 mk('机械港手册',1,'维修员的夜间职责',4,8,45,2,'维修员在换班前确认广播台与主控屏同步。'.repeat(6)),
 mk('机械港手册',2,'紧急广播格式',4,8,45,2,'广播用短句与作业代码。'),
 mk('灯塔档案',3,'航向与时间锚点',4,8,65,2,'港口的灯笼是确认方向用的。'),
 mk('夜港人物集',4,'码头的三种天气（随机组）',4,8,45,2,'细雨、浓雾或西北风。',{random:true}),
 mk('机械港手册',5,'船坞交接时间',4,5,20,1,'交接时间记入纸质工单。'),
 mk('灯塔档案',6,'正午标旗',4,5,30,1,'这一条只在指定班次启用。',{disabled:true}),
 mk('一本名称非常长的世界书'.repeat(8),7,'一条名称非常长的角色注释'.repeat(8),1,0,10,0,'长内容'.repeat(180)),
];
const extra=Array.from({length:120},(_,i)=>mk('额外压力测试',100+i,'背景细节 '+i,4,2,100+i,0,'压力测试内容 '+i));
const base=structuredClone(seed);
let active=structuredClone(base),saved=[], snapId=0, selected={}, chat=1;
window.fixture={
 reject:false, rejectLoad:false, reads:0, writes:0, selected, setChat:()=>{chat++; document.dispatchEvent(new Event('kelaode:layout-context-changed'));},
 addBulk:()=>active.push(...extra), reset:()=>{active=structuredClone(base); saved=[]; selected={};},
 adapter:{
  isCurrent:s=>s.chat===chat,
  load:async()=>{window.fixture.reads++;if(window.fixture.rejectLoad)throw new Error('加载失败 · 测试');return {rows:structuredClone(active),snapshots:structuredClone(saved),selected:{...selected},scope:{global:'global',character:'char',chat:'chat'+chat},chat,recoverable:false};},
  recent:()=>({status:'activated',at:Date.now(),finalAvailable:false,budget:{limit:140,overflowed:true},outgoing:{count:2,messages:[{index:0,role:'system',match:{title:'码头的三种天气（随机组）',book:'夜港人物集'}},{index:1,role:'user'}]},entries:[{title:'码头的三种天气（随机组）',book:'夜港人物集',position:4,depth:8,order:45,role:2}]}),
  saveDraft:async(s,rows,{scope})=>{ if(window.fixture.reject) throw new Error('保存失败 · 测试');window.fixture.writes++;active=structuredClone(rows);selected[scope]='@custom'; },
  createSnapshot:async(s,{name,scope,rows})=>{ saved.push({id:String(++snapId),name,scope,rows:structuredClone(rows),updatedAt:Date.now()});},
  selectSnapshot:async(s,id,scope)=>{const e=saved.find(x=>x.id===id);active=structuredClone(e.rows);selected[scope]=id;},
  renameSnapshot:async(s,id,name)=>{saved.find(x=>x.id===id).name=name;},
  duplicateSnapshot:async(s,id,name)=>{saved.push({...structuredClone(saved.find(x=>x.id===id)),id:String(++snapId),name});},
  deleteSnapshot:async(s,id)=>{saved=saved.filter(x=>x.id!==id);},
  restoreBase:async(s,scope)=>{delete selected[scope];active=structuredClone(base);},
 },
 open:(view)=>openLayoutEditor({view,adapter:window.fixture.adapter}),
};
document.querySelector('#open').onclick=()=>window.fixture.open();
`;
(async()=>{
 const browser=await chromium.launch({headless:true,executablePath:process.env.WBR_BROWSER_PATH || undefined,args:['--no-sandbox','--disable-dev-shm-usage']});
 try {
 const page=await browser.newPage({viewport:{width:390,height:844},deviceScaleFactor:1,isMobile:true,hasTouch:true,colorScheme:'light'});
 page.setDefaultTimeout(6000);
 const errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 page.on('dialog',d=>d.accept());
 await page.route('http://layout.test/**',async route=>{
    const p=new URL(route.request().url()).pathname;
    if(p==='/') return route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/layout-ui.css"><style>body{background:#f3f2ee;font-family:system-ui;color:#28282c;margin:4vw}</style><button id="open">打开注入布局</button><script type="module" src="/fixture.js"></script></html>'});
    if(p==='/fixture.js') return route.fulfill({contentType:'text/javascript',body:fixture});
    const name=p.slice(1);
    if(!/^layout-(core\.js|ui\.js|ui\.css)$/.test(name)) return route.fulfill({status:404});
    return route.fulfill({contentType:name.endsWith('.css')?'text/css':'text/javascript',body:fs.readFileSync(path.join(root,name))});
 });
 const jab=label=>page.getByRole('button',{name:label,exact:true});
 const shoot=async name=>{if(output){fs.mkdirSync(output,{recursive:true});await page.screenshot({path:path.join(output,name+'.png')});}};
 await page.goto('http://layout.test/');
 await page.waitForFunction(()=>window.fixture);
 await page.locator('#open').tap();
 await page.getByText('8 条潜在条目').waitFor();
 await shoot('layout-mobile-light');
 for (const width of [320,390]) {
    await page.setViewportSize({width,height:760});
    assert.ok(await page.locator('.klu-scroll').evaluate(x=>x.scrollWidth<=x.clientWidth+1));
 }
 await page.setViewportSize({width:390,height:844});
 await jab('筛选').tap();
 await page.getByLabel('深度',{exact:true}).selectOption('5');
 assert.equal(await page.locator('.klu-row').count(),2);
 await page.getByLabel('筛选', {exact:true}).count();
 await page.getByLabel('深度',{exact:true}).selectOption('');
 await jab('筛选').tap();
 const search=page.getByLabel('搜索布局条目');
 await search.fill('港口的灯笼');
 assert.equal(await page.locator('.klu-row').count(),1);
 await search.clear();
 const maint=page.locator('.klu-row').filter({hasText:'维修员的夜间职责'});
 await maint.locator('.klu-row-title').tap();
 assert.match(await maint.locator('pre').textContent(),/维修员在换班前/);
 await maint.getByLabel('Order',{exact:true}).fill('40');
 await maint.getByRole('button',{name:'写入草稿'}).tap();
 assert.match(await maint.locator('.klu-row-meta').textContent(),/Order 40/);
 assert.equal(await page.evaluate(()=>fixture.writes),0);
 await jab('撤销').tap();assert.match(await maint.locator('.klu-row-meta').textContent(),/Order 45/);
 await jab('重做').tap();assert.match(await maint.locator('.klu-row-meta').textContent(),/Order 40/);
 await maint.locator('.klu-row-title').tap();
 await jab('本轮激活').tap();
 assert.match(await page.locator('.klu-recent-row').first().textContent(),/随机组/);
 assert.match(await page.locator('.klu-notice').first().textContent(),/最终请求不可核实/);
 assert.match(await page.locator('.klu-budget').textContent(),/达到世界书预算上限（140 token）/);
 await page.getByText('发送钩子捕捉到 2 条消息').tap();
 assert.equal(await page.getByText('没有唯一的整段匹配').count(),1);
 await jab('布局').tap();
 await jab('锁定 维修员的夜间职责').tap();
 assert.equal(await jab('移动 维修员的夜间职责').isDisabled(),true);
 await jab('解锁 维修员的夜间职责').tap();
 const first=maint.locator('.klu-grip');
 const target=page.locator('.klu-row').filter({hasText:'航向与时间锚点'});
 await page.locator('.klu-scroll').evaluate(x=>x.scrollTop=130);
 const a=await first.boundingBox(), b=await target.locator('.klu-row-title').boundingBox();
 assert.ok(a&&b&&b.y<795);
 const cdp=await page.context().newCDPSession(page);
 const dispatch=(type,points)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:points.map(([x,y])=>({x,y,id:1}))});
 await dispatch('touchStart',[[a.x+a.width/2,a.y+a.height/2]]);
 await page.waitForTimeout(420);
 await page.locator('.klu-ghost').waitFor({state:'visible'});
 await dispatch('touchMove',[[b.x+b.width/2,b.y+b.height*.75]]);
 await page.waitForTimeout(80);
 await dispatch('touchEnd',[]);
 await page.locator('.klu-ghost').waitFor({state:'detached'});
 const laneRows=await maint.locator('..').locator('.klu-title-text').allTextContents();
 assert.ok(laneRows.indexOf('维修员的夜间职责')>laneRows.indexOf('航向与时间锚点'));
 await jab('选择 维修员的夜间职责').count();
 await page.getByRole('checkbox',{name:'选择 维修员的夜间职责'}).check();
 await page.getByRole('checkbox',{name:'选择 紧急广播格式'}).check();
 await jab('移动 2 项').tap();
 const sheet=page.getByRole('dialog',{name:'移动与编辑条目'});
 await sheet.getByLabel('修改位置').selectOption('4');
 await sheet.getByLabel('深度').fill('6');
 await sheet.getByRole('button',{name:'写入草稿'}).tap();
 await sheet.waitFor({state:'detached'});
 assert.match(await maint.locator('..').locator('.klu-lane-head').textContent(),/深度 6/);
 await page.evaluate(()=>fixture.reject=true);
 await jab('保存布局').tap();
 await page.getByText('保存失败 · 测试').waitFor();
 assert.equal(await page.evaluate(()=>fixture.writes),0);
 assert.match(await maint.locator('..').locator('.klu-lane-head').textContent(),/深度 6/);
 await page.evaluate(()=>fixture.reject=false);
 await jab('保存布局').tap();
 await page.getByText('布局已保存，原书未修改').waitFor();
 assert.equal(await page.evaluate(()=>fixture.writes),1);
 await jab('快照').tap();await jab('新建快照').tap();await page.getByLabel('快照名称').fill('夜间布局');
 await jab('保存快照').tap();await page.getByText('快照已保存').waitFor();
 await jab('应用').tap();await jab('应用快照').tap();await page.getByText('快照已应用，原书未修改').waitFor();
 await page.getByText('夜间布局').first().waitFor();
 await jab('复制').tap();await jab('保存快照').tap();await page.getByText('夜间布局 · 副本').waitFor();
 await jab('检测').tap();await jab('预览整理').tap();await page.getByText('整理预览').waitFor();
 assert.equal(await page.evaluate(()=>fixture.writes),1);
 await page.evaluate(()=>fixture.setChat());
 await page.getByText('聊天或角色已切换。重新加载后才能继续编辑。').waitFor();
 await jab('重新加载').tap();
 await jab('布局').tap();
 await page.evaluate(()=>fixture.addBulk());
 await jab('重新加载').tap();await page.getByText('128 条潜在条目').waitFor();
 assert.equal(await page.locator('.klu-row').count(),80);
 await page.getByRole('button',{name:/查看更多/}).tap();
 assert.equal(await page.locator('.klu-row').count(),128);
 await jab('关闭注入布局').tap();
 await page.locator('.klu-dialog').waitFor({state:'detached'});
 await page.emulateMedia({ colorScheme:'dark',reducedMotion:'reduce' });
 await page.setViewportSize({width:1120,height:900});
 await page.evaluate(()=>{fixture.reset();fixture.open();});
 await page.getByText('8 条潜在条目').waitFor();
 await shoot('layout-desktop-dark');
 await jab('检测').tap();await shoot('layout-diagnostics-dark');
 await page.setViewportSize({width:320,height:710});
 assert.ok(await page.locator('.klu-scroll').evaluate(x=>x.scrollWidth<=x.clientWidth+1));
 await jab('关闭注入布局').tap();
 await page.locator('.klu-dialog').waitFor({state:'detached'});
 await page.evaluate(()=>{fixture.rejectLoad=true;fixture.open();});
 await page.getByText('无法加载布局').waitFor();
 await page.evaluate(()=>fixture.rejectLoad=false);
 await jab('重试').tap();
 await page.getByText('8 条潜在条目').waitFor();
 assert.deepEqual(errors,[]);
 console.log('PASS: browser layout (390/320/1120px, real touch long-press drag, bulk edit, undo/redo, lock, filters, activation disclosure, save/load failure, context switch, snapshots, 128 rows, reduced motion)');
 } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exit(1);});
