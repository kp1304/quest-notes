// Against a real Nextcloud: NC=http://127.0.0.1:9000 NCUSER=… NCPASS=… node … test/nextcloud.test.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Send } from '../src/nextcloud.ts'
import { Nextcloud } from '../src/nextcloud.ts'
import type { State } from '../src/sync.ts'
import { sync } from '../src/sync.ts'
import { bytes, Clock, Disk, text } from './fakes.ts'
const { NC, NCUSER = '', NCPASS = '' } = process.env
let count = 0
const send: Send = async (method, url, headers, body) => { count++; const r = await fetch(url, { method, headers, body }); return { status: r.status, headers: Object.fromEntries(r.headers as any), body: await r.arrayBuffer() } }
const acc = { base: NC || '', user: NCUSER, login: NCUSER, pass: NCPASS }, dir = `Uji/Obsidian Vault ${process.pid}`
const opts = (device: string) => ({ device, limits: { largest: 1e8 }, save: async () => {}, ask: async () => true })
test('a real Nextcloud', { skip: !NC }, async () => {
  const c = new Clock(), mk = (n: string) => ({ n, d: new Disk(c), s: { files: {} } as State, r: new Nextcloud(send, acc, dir) }), a = mk('a'), b = mk('b'), go = async (x: typeof a) => { const r = await sync(x.d, x.r, x.s, opts(x.n)); assert.deepEqual(r!.errors, []); return r! }
  await assert.rejects(() => a.r.list(), /not on Nextcloud/)
  await a.r.start()
  const names = ['Catatan é & "x".md', 'Proyek/Rencana #1 100%.md', 'Proyek/dalam/lagi/a+b;c.md', "it's.md", 'kosong.md', '日本.md']
  for (const n of names) a.d.edit(n.normalize('NFC').replace(/"/g, "'"), n === 'kosong.md' ? '' : 'isi ' + n)
  assert.equal((await go(a)).up, 6); assert.equal((await go(b)).down, 6); assert.deepEqual([...b.d.files].map(([k, f]) => [k, f.data]).sort(), [...a.d.files].map(([k, f]) => [k, f.data]).sort())
  await go(a); count = 0; const q = await go(a); assert.equal(q.up + q.down + q.gone, 0); assert.equal(count, 1, 'an idle look costs one request')
  a.d.edit("it's.md", 'dari a'); b.d.edit("it's.md", 'dari b'); await go(a); assert.equal((await go(b)).copies.length, 1); await go(a); assert.equal(a.d.files.size, 7)
  a.d.files.delete('kosong.md'); a.d.edit('Proyek/dalam/lagi/a+b;c.md', 'baru'); await go(a); await go(b); assert.ok(!b.d.files.has('kosong.md')); assert.equal(b.d.bin.length, 1); assert.equal(b.d.files.get('Proyek/dalam/lagi/a+b;c.md')!.data, 'baru')
  // same length, same second: the other device still has to see it, so the etag has to be a new one
  const t = 1700000000123; let e = await a.r.put('cepat.md', bytes('aaa'), '', t); for (const x of ['bbb', 'ccc', 'ddd', 'eee']) { const was = (e as any).value; e = await a.r.put('cepat.md', bytes(x), was, t); assert.ok(e.ok); assert.notEqual(e.value, was) }
  await go(a); await go(b); assert.equal(b.d.files.get('cepat.md')!.data, 'eee')
  // what was remembered of the folders is wrong: one round waits, the next one is right again
  a.d.edit('cepat.md', 'fffff'); await go(a); await b.r.list(); for (const d of Object.values(b.r.seen)) for (const f of d.files) if (f.path === 'cepat.md') f.etag = 'lama'
  const root = b.r.seen['']; (b.r as any).open = async function (p: string) { delete (this as any).open; return p === '' ? root : Object.getPrototypeOf(this).open.call(this, p) }
  assert.equal((await go(b)).later, 1); assert.equal((await go(b)).down, 1); assert.equal(b.d.files.get('cepat.md')!.data, 'fffff'); await go(a)
  // an old etag is refused, both ways
  const f = (await a.r.list()).find(x => x.path === "it's.md")!; assert.equal((await a.r.put(f.path, bytes('x'), 'zzz', 1)).ok, false); assert.equal((await a.r.put(f.path, bytes('x'), '', 1)).ok, false); assert.equal((await a.r.remove(f.path, 'zzz')).ok, false); assert.equal((await a.r.get(f.path, 'zzz')).ok, false); const g = await a.r.get(f.path, f.etag); assert.ok(g.ok && text(g.value).startsWith('dari'))
  assert.ok(Math.abs(f.mtime / 1000 - Math.floor(f.mtime / 1000)) < 1)
  // the folder is taken away on the server: nothing may be deleted here
  const h = { Authorization: 'Basic ' + Buffer.from(`${NCUSER}:${NCPASS}`).toString('base64') }; await fetch(`${NC}/remote.php/dav/files/${NCUSER}/Uji`, { method: 'DELETE', headers: h })
  const n = b.d.files.size; await assert.rejects(() => go(b), /not on Nextcloud/); assert.equal(b.d.files.size, n)
  const wrong = new Nextcloud(send, { ...acc, pass: 'salah' }, dir); await assert.rejects(() => wrong.list(), /sign-in/)
})
