import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile(new URL('../layout-core.js', import.meta.url), 'utf8');
const mod = new vm.SourceTextModule(source);
await mod.link(() => { throw Error('Layout core must stay dependency-free'); });
await mod.evaluate();
const { createLayoutRow, createLayoutDraft, fingerprintEntry, sortLayoutRows, detectLayoutIssues, layoutFields } = mod.namespace;
const names = rows => Array.from(rows, row => row.title);
const plain = value => JSON.parse(JSON.stringify(value));
const entry = (title, fields = {}) => ({ comment: title, content: title, uid: title, position: 4, order: 100, depth: 5, ...fields });
const row = (title, fields, options, book = 'A') => createLayoutRow(book, title, entry(title, fields), options);

test('book stable ID survives renames; UID identity guards content and triggers', () => {
    const a = row('a', { key: ['cat'] }, { bookId: 'same' });
    const alias = row('a', { key: ['cat'], comment: 'Title updated', order: 400, disable: true }, { bookId: 'same' }, 'Renamed');
    assert.equal(a.id, alias.id);
    assert.equal(a.fingerprint, alias.fingerprint);
    assert.notEqual(a.id, row('a', {}, { bookId: 'different' }).id);
    assert.notEqual(a.fingerprint, row('a', { key: ['dog'] }, { bookId: 'same' }).fingerprint);
    assert.notEqual(a.fingerprint, row('a', { key: ['cat'], content: 'replacement' }, { bookId: 'same' }).fingerprint);
    assert.equal(fingerprintEntry({}), fingerprintEntry({ key: [], keysecondary: [], content: '' }));
});

test('default normalizations mirror native fields and exclude editor identity from serialization', () => {
    const r = createLayoutRow('Book', 0, { uid: 0 });
    assert.equal(r.uid, '0');
    assert.deepEqual(plain(layoutFields(r)), { position: 0, depth: 4, order: 100, role: 0, disabled: false, outletName: '' });
});

test('native display lanes order depth oldest first, role A/U/S, and ascending orders except outlets', () => {
    const rows = [
        row('high', { order: 90 }), row('low', { order: 2 }),
        row('user', { role: 1 }), row('assistant', { role: 2 }),
        row('deeper', { depth: 9 }), row('near', { depth: 0 }),
        row('outlet low', { position: 7, outletName: 'x', order: 1 }),
        row('outlet high', { position: 7, outletName: 'x', order: 4 }),
        row('equal first', { position: 2, order: 5 }), row('equal later', { position: 2, order: 5 }),
    ];
    assert.deepEqual(names(sortLayoutRows(rows)),
        ['equal first', 'equal later', 'deeper', 'assistant', 'user', 'low', 'high', 'near', 'outlet high', 'outlet low']);
});

test('editable rows are copied, safe batch nonnumeric values rejected before any mutation; one undo/redo per batch', () => {
    const a = row('a'), b = row('b');
    const d = createLayoutDraft([a, b]);
    assert.throws(() => d.edit([a.id, b.id], { depth: ' ', disabled: true }), /整数/);
    assert.equal(d.dirty, false);
    assert.equal(d.edit([a.id, b.id], { depth: '8', disabled: true }), true);
    assert.equal(a.depth, 5);
    assert.equal(d.rows.every(r => r.depth === 8 && r.disabled), true);
    assert.equal(d.changes().length, 2);
    assert.equal(d.undo(), true);
    assert.equal(d.dirty, false);
    assert.equal(d.canRedo, true);
    assert.equal(d.redo(), true);
    assert.equal(d.rows.every(r => r.depth === 8), true);
    d.reset();
    assert.equal(d.dirty, false);
});

test('locks block direct edits and moves, can be unlocked and serialized', () => {
    const a = row('a', {}, {locked:true});
    const d = createLayoutDraft([a]);
    assert.throws(() => d.edit(a.id, { position: 0 }), /锁定/);
    assert.throws(() => d.move([a.id], { depth: 8 }), /锁定/);
    d.setLocked(a.id, false);
    assert.equal(d.changes()[0].locked, false);
    d.undo();
    assert.equal(d.rows[0].locked, true);
});

test('move uses a free order gap without changing neighbors; cross-depth/role placement is undoable', () => {
    const anchor = row('anchor', { depth: 8, role: 1, order: 17 }, {}, 'Second');
    const before = row('before', { depth: 8, role: 1, order: 12 });
    const moving = row('moving', { depth: 0, order: 2 });
    const unrelated = row('unrelated', { depth: 8, role: 0 });
    const d = createLayoutDraft([anchor, moving, before, unrelated]);
    d.move(moving.id, { beforeId: anchor.id });
    const change = d.changes()[0];
    assert.equal(d.changes().length, 1);
    assert.equal(change.depth, 8);
    assert.equal(change.role, 1);
    assert(change.order > 12 && change.order < 17);
    assert.deepEqual(names(d.rows), ['before', 'moving', 'anchor', 'unrelated']);
    d.undo();
    assert.equal(d.dirty, false);
});

test('model-produced equal orders renumber only the target lane when no integer gap', () => {
    const a = row('a', { order: 5 }), b = row('b', { order: 5 });
    const m = row('m', { depth: 8, order: 5 });
    const x = row('x', { depth: 0, order: 5 });
    const d = createLayoutDraft([a, b, m, x]);
    d.move(m.id, { beforeId: b.id });
    assert.deepEqual(names(d.rows), ['a', 'm', 'b', 'x']);
    assert.equal(new Set(d.rows.slice(0, 3).map(r => r.order)).size, 3);
    assert.equal(d.rows.find(r => r.id === x.id).order, 5);
    d.undo();
    assert.deepEqual(names(d.rows), ['m', 'a', 'b', 'x']);
});

test('an exact collision between locked neighbors refuses to silently reorder either', () => {
    const a = row('a', { order: 5 }, { locked: true }), b = row('b', { order: 5 }, { locked: true });
    const m = row('m', { depth: 8 });
    const d = createLayoutDraft([a, b, m]);
    assert.throws(() => d.move(m.id, { beforeId: b.id }), /锁定/);
    assert.equal(d.dirty, false);
});

test('move and organize handle descending outlets and require an outlet name', () => {
    const a = row('a', { position: 7, outletName: 'world', order: 200 });
    const b = row('b', { position: 7, outletName: 'world', order: 120 });
    const moving = row('moving');
    const d = createLayoutDraft([b,a,moving]);
    assert.throws(() => d.move(moving.id, { position: 7 }), /出口/);
    d.move(moving.id, { beforeId: b.id });
    assert.deepEqual(names(d.rows), ['a', 'moving', 'b']);
    d.organize([a.id,b.id,moving.id], { step: 7 });
    assert.deepEqual(names(d.rows), ['a', 'moving', 'b']);
    assert.deepEqual(Array.from(d.rows, r => r.order), [0,-7,-14]);
    d.undo();
    assert.equal(d.changes().length, 1);
});

test('full detection separates depth clustering, exact collisions, duplicate text and concentration', () => {
    const a = row('a', { content: 'same' }), b = row('b', { content: 'same' }, {}, 'Other');
    const c = row('c', { order: 95 }), x = row('x', { depth: 7 });
    const otherRole = row('role', { role: 1, depth: 5 });
    const inactive = row('inactive', { content: 'same', disable: true });
    const random = row('random', { content: 'same' }, {random:true});
    const r = detectLayoutIssues([a,b,c,x,otherRole,inactive,random], { estimateTokens: (_, row) => row.title === 'a' ? 640 : 30 });
    assert.deepEqual(names(r.depthClusters[0].rows), ['a','b','c','role']);
    assert.deepEqual(names(r.collisions[0].rows), ['a','b']);
    assert.deepEqual(names(r.duplicates[0].rows), ['a','b']);
    assert.deepEqual(names(r.concentration[0].rows), ['a','b','c']);
    assert.equal(r.concentration[0].tokens, 700);
    assert.equal(r.concentration[0].estimated, false);
    assert.deepEqual(names(detectLayoutIssues([a,b,random],{includeRandom:true}).duplicates[0].rows), ['a','b','random']);
});

test('dropping on the row already next in its lane does not unnecessarily renumber', () => {
    const a = row('a', { order: 8 }), b = row('b', { order: 31 });
    const d = createLayoutDraft([a,b]);
    assert.equal(d.move(a.id, { beforeId:b.id }), false);
    assert.equal(d.dirty, false);
});

test('title is a last-resort UID-reuse guard for empty entries', () => {
    assert.notEqual(fingerprintEntry({ comment: 'Blank A' }), fingerprintEntry({ comment: 'Blank B' }));
});

test('default automatic order cleanup leaves managed random entries untouched', () => {
    const random = row('random', { order: 50 }, { random: true });
    const x = row('x', { order: 50 }), y = row('y', { order: 50 });
    const draft = createLayoutDraft([random, x, y]);
    draft.organize();
    assert.equal(draft.rows.find(r => r.id === random.id).order, 50);
    assert.deepEqual(names(draft.changes()), ['x', 'y']);
});

test('moving outside depth and outlet lanes preserves inactive raw preferences', () => {
    const a = row('a', { position:4, depth:11, role:2, outletName:'kept' });
    const b = row('b', { position:0, depth:2, role:0, outletName:'unrelated' });
    const d = createLayoutDraft([a,b]);
    d.move(a.id,{ beforeId:b.id, position:b.position, depth:b.depth, role:b.role, outletName:b.outletName });
    assert.deepEqual(plain(layoutFields(d.changes()[0])),{position:0, depth:11, role:2, order:90, disabled:false, outletName:'kept'});
});
