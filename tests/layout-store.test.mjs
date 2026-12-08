import test from 'node:test';
import assert from 'node:assert/strict';
import { createLayoutRow } from '../layout-core.js';
import {
    LAYOUT_KEY, applyLayoutEntries, chooseLayoutSnapshot, createLayoutSnapshot, entriesOf, layoutBookIds, layoutScope,
    newLayoutDraft, nextLayoutState, relinkLayoutBook, relinkLayoutChat, snapshotChoices, updateLayoutSnapshot,
    validateLayoutState,
} from '../layout-store.js';
import { createPermanentWriter, layoutBookDigest } from '../layout-permanent.js';

const original = (content = 'entry body', uid = 3) => ({ uid, key:['key'], keysecondary:[], content, position:4, depth:5, order:30, role:0, disable:false });
const rawBook = (entry = original()) => ({ entries: { [entry.uid]:entry }, extensions: { custom: 'keep' } });
function context(chatId = 'fixtureA', avatar = 'card.png', extensionSettings = {}, integrity = 'fixture-integrity') {
    return { chatId, chatMetadata: { integrity }, characterId: 0, characters: [{ avatar }], extensionSettings };
}

function fixture(ctx = context(), name = 'source', book = rawBook()) {
    const available = [name], catalog = new Map([[name,entriesOf(book)]]);
    const rows = entriesOf(book).map(([uid, e])=>createLayoutRow(name,uid,e));
    const session = { scope:layoutScope(ctx), rows, sourceDigests:new Map([[name,layoutBookDigest(book)]]) };
    return { available, catalog, rows, session };
}

function inspect(ctx, name = 'source', source = original(), available = [name]) {
    const bucket = { ...source, world:name };
    const buckets = [[bucket]];
    applyLayoutEntries(buckets,ctx,available);
    return buckets[0][0];
}

test('chat scope isolates copied integrity names, separate cards, and same names in groups',()=>{
    const a = layoutScope(context());
    const b = layoutScope(context('fixtureB'));
    const c = layoutScope(context('fixtureA','other.png'));
    const d = layoutScope({ ...context(), groupId:'999' });
    assert.notEqual(a.chat,b.chat); assert.notEqual(a.chat,c.chat); assert.notEqual(a.chat,d.chat);
    assert.equal(a.character,b.character);assert.equal(d.character,null);
});

test('global then character then chat; draft only overrides changed fields',()=>{
    const c=context(), f=fixture(c), state=nextLayoutState(c.extensionSettings);
    const snap=createLayoutSnapshot(state,f.session,{ name:'全局',scope:'global',rows:[{...f.rows[0],depth:10,order:99}] },f.catalog,f.available);
    chooseLayoutSnapshot(state,f.session,snap.id,'global');
    newLayoutDraft(state,f.session,[{...f.rows[0],depth:42}],'character',f.catalog,f.available);
    newLayoutDraft(state,f.session,[{...f.rows[0],disabled:true}],'chat',f.catalog,f.available);
    c.extensionSettings[LAYOUT_KEY]=validateLayoutState(state);
    assert.deepEqual([inspect(c).depth,inspect(c).order,inspect(c).disable],[42,99,true]);
    const b=context('fixtureB','card.png',c.extensionSettings);
    const other=context('fixtureA','other.png',c.extensionSettings);
    assert.deepEqual([inspect(b).depth,inspect(b).disable],[42,false]);
    assert.equal(inspect(other).depth,10);
    assert.equal(original().depth,5);
    chooseLayoutSnapshot(state,f.session,null,'chat');
    assert.equal(inspect(c).disable,false);
});

test('lexical records distinguish reused UIDs, preserve old snapshot when lower entry is current again',()=>{
    const c=context(), first=fixture(c), state=nextLayoutState(c.extensionSettings);
    const snap=createLayoutSnapshot(state,first.session,{name:'旧',scope:'global',rows:[{...first.rows[0],order:99}]},first.catalog,first.available);
    chooseLayoutSnapshot(state,first.session,snap.id,'global');
    const second=fixture(c,'source',rawBook(original('new text')));
    const chat=createLayoutSnapshot(state,second.session,{name:'新',scope:'chat',rows:[{...second.rows[0],depth:7}]},second.catalog,second.available);
    chooseLayoutSnapshot(state,second.session,chat.id,'chat');
    c.extensionSettings[LAYOUT_KEY]=state;
    assert.equal(inspect(c).order,99);
    assert.deepEqual([inspect(c,'source',original('new text')).order,inspect(c,'source',original('new text')).depth],[30,7]);
    assert.equal(inspect(c,'source',original('third text')).depth,5);
});

test('renamed worlds reconnect only to exact unique identity or explicit verified rename',()=>{
    const c=context(), f=fixture(c), state=nextLayoutState(c.extensionSettings);
    const snap=createLayoutSnapshot(state,f.session,{ name:'全局',scope:'global',rows:[{...f.rows[0],depth:88}] },f.catalog,f.available);
    chooseLayoutSnapshot(state,f.session,snap.id,'global'); c.extensionSettings[LAYOUT_KEY]=state;
    assert.equal(inspect(c,'renamed').depth,88);
    assert.equal(inspect(c,'renamed',original(),['source','renamed']).depth,5);
    const duplicate = new Map([['renamed',entriesOf(rawBook())],['copy',entriesOf(rawBook())]]);
    assert.equal(layoutBookIds(state,duplicate,['renamed','copy']).size,0);
    const added = { entries: { ...rawBook().entries, '11': original('added',11) } };
    c.extensionSettings[LAYOUT_KEY]=relinkLayoutBook(c.extensionSettings,'source','renamed',added);
    assert.equal(inspect(c,'renamed').depth,88);
    assert.equal(inspect(c,'renamed',added.entries['11']).depth,5);
});

test('duplicate UIDs never receive a stored override',()=>{
    const c=context(), f=fixture(c), state=nextLayoutState(c.extensionSettings);
    const snap=createLayoutSnapshot(state,f.session,{ name:'全局',scope:'global',rows:[{...f.rows[0],depth:88}] },f.catalog,f.available);
    chooseLayoutSnapshot(state,f.session,snap.id,'global'); c.extensionSettings[LAYOUT_KEY]=state;
    const bucket = [{ ...original(),world:'source' },{ ...original(),world:'source' }];
    applyLayoutEntries([bucket],c,['source']);
    assert.deepEqual(bucket.map(x=>x.depth),[5,5]);
});

test('snapshot rename/duplicate/delete and explicit chat file rename are scoped',()=>{
    const c=context(), f=fixture(c), state=nextLayoutState(c.extensionSettings);
    const snap=createLayoutSnapshot(state,f.session,{ name:'旧',scope:'chat',rows:f.rows },f.catalog,f.available);
    chooseLayoutSnapshot(state,f.session,snap.id,'chat');
    const rename=updateLayoutSnapshot(state,f.session,snap.id,'rename','新');
    const copy=updateLayoutSnapshot(state,f.session,snap.id,'duplicate','副本');
    assert.equal(rename.name,'新');assert.notEqual(copy.id,rename.id);
    assert.throws(()=>chooseLayoutSnapshot(state,f.session,copy.id,'global'));
    updateLayoutSnapshot(state,f.session,snap.id,'delete');
    assert.equal(snapshotChoices(state,f.session.scope).chat,null);
    chooseLayoutSnapshot(state,f.session,copy.id,'chat'); c.extensionSettings[LAYOUT_KEY]=state;
    const renamed = relinkLayoutChat(c.extensionSettings,{avatarId:'card.png',oldFileName:'fixtureA.jsonl',newFileName:'fixture-new.jsonl'});
    assert.equal(snapshotChoices(renamed,layoutScope(context('fixture-new'))).chat,copy.id);
    assert.equal(snapshotChoices(renamed,layoutScope(context('fixtureA'))).chat,null);
});

function permanentFixture(failure) {
    const ctx=context(), first=fixture(ctx,'first'), second=fixture(ctx,'second'), originals=new Map([['first',rawBook()],['second',rawBook()]]);
    const persisted=structuredClone(originals);
    const session = { rows:[...first.rows,...second.rows], scope:layoutScope(ctx),
        sourceDigests:new Map([...originals].map(([name,book])=>[name,layoutBookDigest(book)])) };
    const rows=session.rows.map(row=>({...row,position:6,depth:8}));
    let journal;
    const writes=[];
    const writer=createPermanentWriter({
        loadBook:async name=>structuredClone(persisted.get(name)),
        saveBook:async (name,book)=>{ writes.push(name); if(failure==='second'&&name==='second') throw Error('offline'); persisted.set(name,structuredClone(book)); },
        getJournal:()=>journal,
        setJournal:value=>journal=value,
    });
    return { persisted, originals, session, rows, writer, writes, journal:()=>journal };
}

test('permanent apply is readback-verified; restore preserves unrelated new data', async()=>{
    const f=permanentFixture();
    assert.deepEqual(await f.writer.apply(f.session,f.rows),{books:2,entries:2});
    assert.deepEqual(f.writes,['first','second']);
    assert.ok(!JSON.stringify(f.journal()).includes('entry body'));
    f.persisted.get('first').extensions.test='later change';
    assert.deepEqual(await f.writer.restore(f.session),{books:2,entries:2});
    assert.deepEqual(f.persisted.get('first'),{...f.originals.get('first'),extensions:{custom:'keep',test:'later change'}});
    assert.equal(f.journal(),null);
});

test('permanent second-book failure restores first and leaves normal settings alone', async()=>{
    const f=permanentFixture('second');
    await assert.rejects(f.writer.apply(f.session,f.rows),/回退/);
    assert.deepEqual(f.persisted,f.originals);
    assert.deepEqual(f.writes,['first','second','first']);
});

test('permanent source conflicts detected before any write and conflicting recovery refuses overwrite', async()=>{
    const f=permanentFixture();
    f.persisted.get('second').entries['3'].order=777;
    await assert.rejects(f.writer.apply(f.session,f.rows),/未写入/);
    assert.deepEqual(f.writes,[]);
    f.persisted.set('second',structuredClone(f.originals.get('second')));
    await f.writer.apply(f.session,f.rows);
    f.persisted.get('second').entries['3'].depth=600;
    await assert.rejects(f.writer.restore(f.session),/没有写入/);
    assert.equal(f.persisted.get('second').entries['3'].depth,600);
    assert.equal(f.persisted.get('first').entries['3'].depth,8);
});
