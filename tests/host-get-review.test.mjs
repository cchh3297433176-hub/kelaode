import test from 'node:test';
import assert from 'node:assert/strict';
import {createRealHarness,entry} from './r9b3-real-harness.mjs';
for (const mode of ['dummy','404','empty','error']) for (const op of ['create','rename','import']) {
    test(mode+' / '+op, async () => {
        const h=createRealHarness();
        await h.ready;
        h.seed('A',[entry(1,'old',{kelaodeEntryId:'TA1'})]);
        await h.loadNow('A');
        h.allowPostCreate=true;
        h.promptValue='X';
        if (mode==='empty') h.seed('X',[]);
        let confirmed=0;
        h.Actions.confirmBookUpdate=async()=>{ confirmed++; return {confirmed:false}; };
        const raw=h.fetch;
        const response=(status,data)=>({status,ok:status===200,json:async()=>data});
        h.fetch=async(url,opts)=>{
            if (url.endsWith('/worldinfo/names')) return response(200,[...h.disk.keys()]);
            const res=await raw(url,opts);
            if (url.endsWith('/worldinfo/get') && res.status===404) {
                if (mode==='dummy') return response(200,{entries:{}});
                if (mode==='error') return response(500,{});
            }
            return res;
        };
        if (op==='create') await h.Actions.actionCreateNew();
        if (op==='rename') await h.Actions.actionRename();
        if (op==='import') await h.Actions.actionHandleImport({name:'X.json',text:async()=>JSON.stringify({entries:{1:entry(1,'incoming')}})});
        const free=mode==='404'||mode==='dummy';
        assert.equal(confirmed, Number(mode==='empty'&&op==='import'));
        assert.equal(h.posts.length, Number(free));
        assert.equal(h.disk.has('A'), !(free&&op==='rename'));
        assert.equal(h.disk.has('X'), free||mode==='empty');
        if (mode==='empty'||(free&&op==='create')) assert.deepEqual(h.diskData('X'),{entries:{}});
        if (free&&op!=='create') assert.equal(h.byUid('X',1).content,op==='rename'?'old':'incoming');
    });
}
