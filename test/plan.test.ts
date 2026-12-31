import assert from 'node:assert/strict'
import { test } from 'node:test'
import { alarming, badName, copyName, ignored, plan } from '../src/plan.ts'
const l = (path: string, size = 1) => ({ path, size, mtime: 1 }), r = (path: string, etag = 'a', size = 1) => ({ path, size, mtime: 1, etag }), b = (etag = 'a') => ({ hash: 'h', size: 1, mtime: 1, etag })
const go = (L: any[], ch: string[], R: any[], B: any = {}) => plan(L, new Set(ch), R, B, { largest: 100 })
const acts = (...a: Parameters<typeof go>) => go(...a).acts.map(x => `${x.do} ${x.path}`)
test('without a base nothing is ever deleted', () => { assert.deepEqual(acts([l('a')], ['a'], [r('b')]), ['download b', 'upload a']); assert.deepEqual(acts([l('a')], ['a'], [r('a')]), ['compare a']) })
test('every case with a base', () => {
  const B = { x: b() }
  assert.deepEqual(acts([l('x')], [], [r('x')], B), []); assert.deepEqual(acts([l('x')], ['x'], [r('x')], B), ['upload x']); assert.deepEqual(acts([l('x')], [], [r('x', 'z')], B), ['download x']); assert.deepEqual(acts([l('x')], ['x'], [r('x', 'z')], B), ['compare x'])
  assert.deepEqual(acts([], [], [r('x')], B), ['trash-there x']); assert.deepEqual(acts([], [], [r('x', 'z')], B), ['download x']); assert.deepEqual(acts([l('x')], [], [], B), ['trash-here x']); assert.deepEqual(acts([l('x')], ['x'], [], B), ['upload x']); assert.deepEqual(acts([], [], [], B), ['forget x'])
})
test('capitals', () => { const p = go([l('Todo.md'), l('todo.md')], ['Todo.md', 'todo.md'], []); assert.equal(p.acts.length, 0); assert.equal(p.skips.length, 2); assert.deepEqual(acts([l('todo.md')], ['todo.md'], [r('Todo.md')], { 'Todo.md': b() }), ['upload todo.md', 'trash-there Todo.md']) })
test('names and sizes', () => { for (const n of ['a:b.md', 'q?.md', 'x/aux.md', 'dot./a', 'a ']) assert.ok(badName(n), n); for (const n of ['Catatan é (1).md', 'auxiliary.md', 'a.b.c']) assert.equal(badName(n), '', n); assert.equal(go([l('big', 101)], ['big'], []).skips.length, 1); assert.equal(go([], [], [r('x:y')], { 'x:y': b() }).acts.length, 0) })
test('left out', () => { for (const n of ['.obsidian/app.json', '.trash/a.md', 'a/.git/x', 'Thumbs.db', 'x.tmp']) assert.ok(ignored(n), n); assert.ok(!ignored('a/b.md')) })
test('many deletions', () => { const p = go([], [], Array.from({ length: 10 }, (_, i) => r('f' + i)), Object.fromEntries(Array.from({ length: 10 }, (_, i) => ['f' + i, b()]))); assert.ok(alarming(p, 10)); assert.ok(!alarming(p, 1000)) })
test('copy names', () => { const d = new Date(2026, 11, 31, 23, 6); assert.equal(copyName('a/b.md', 'infy', d, () => false), 'a/b (infy, 2026-12-31 23.06).md'); assert.equal(copyName('b', 'x/y:z', d, p => !p.includes(', 2)')), 'b (x y z, 2026-12-31 23.06, 2)') })
