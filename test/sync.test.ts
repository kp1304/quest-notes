import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { State } from '../src/sync.ts'
import { sync } from '../src/sync.ts'
import { Clock, Disk, Link, Server } from './fakes.ts'

const opts = (device: string, yes = true) => ({ device, limits: { largest: 1e6 }, save: async () => {}, ask: async () => yes })
const random = (seed: number) => () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }

test('two devices, one note, both edited', async () => {
  const c = new Clock(), s = new Server(), a = new Disk(c), b = new Disk(c), A: State = { files: {} }, B: State = { files: {} }, L = new Link(s)
  a.edit('n.md', 'one'); await sync(a, L, A, opts('a')); await sync(b, L, B, opts('b')); assert.equal(b.files.get('n.md')!.data, 'one')
  a.edit('n.md', 'from a'); b.edit('n.md', 'from b'); await sync(a, L, A, opts('a')); const r = await sync(b, L, B, opts('b')); assert.equal(r!.copies.length, 1); await sync(a, L, A, opts('a'))
  for (const d of [a, b]) assert.deepEqual([...d.files.values()].map(f => f.data).sort(), ['from a', 'from b'])
})
test('saying no changes nothing', async () => { const c = new Clock(), a = new Disk(c), s = new Server(); a.edit('x', '1'); assert.equal(await sync(a, new Link(s), { files: {} }, opts('a', false)), null); assert.equal(s.files.size, 0) })
test('an emptied vault asks before it empties the server', async () => {
  const c = new Clock(), a = new Disk(c), s = new Server(), A: State = { files: {} }; for (let i = 0; i < 20; i++) a.edit('n' + i, 'x' + i)
  await sync(a, new Link(s), A, opts('a')); a.files.clear(); assert.equal(await sync(a, new Link(s), A, opts('a', false)), null); assert.equal(s.files.size, 20)
})
test('typing during a sync is never overwritten', async () => {
  const c = new Clock(), s = new Server(), a = new Disk(c), b = new Disk(c), A: State = { files: {} }, B: State = { files: {} }, L = new Link(s)
  a.edit('n', '1'); await sync(a, L, A, opts('a')); await sync(b, L, B, opts('b')); a.edit('n', '2'); await sync(a, L, A, opts('a'))
  let once = true; b.during = () => { if (once) { once = false; b.edit('n', 'typing') } }
  await sync(b, L, B, opts('b')); assert.equal(b.files.get('n')!.data, 'typing'); await sync(b, L, B, opts('b')); await sync(a, L, A, opts('a'))
  assert.deepEqual([...a.files.values()].map(f => f.data).sort(), ['2', 'typing'])
})

// Random life on three devices. Every text is unique, so it can be followed. A text may only be gone from
// everywhere when somebody replaced or deleted it on a device where it stood.
test('random life with broken connections', async () => {
  const runs = +(process.env.RUNS || 1500)
  for (let seed = 1; seed <= runs; seed++) {
    const rnd = random(seed), pick = <T>(l: T[]) => l[Math.floor(rnd() * l.length)], c = new Clock(), s = new Server()
    const names = ['a.md', 'b.md', 'dir/c.md', 'dir/d.md', 'A.md', 'é.md'], D = [0, 1, 2].map(i => ({ disk: new Disk(c), state: { files: {} } as State, name: 'dev' + i, link: new Link(s) }))
    const written = new Set<string>(), dropped = new Set<string>(); let n = 0
    const life = (d: typeof D[0]) => {
      const p = pick(names), f = d.disk.files.get(p), x = rnd()
      if (x < .6 || !f) { if (f) dropped.add(f.data); const t = `s${seed}t${++n}`; written.add(t); d.disk.edit(p, t) }
      else if (x < .8) { dropped.add(f.data); d.disk.files.delete(p) }
      else { const q = pick(names); const g = d.disk.files.get(q); if (q !== p) { if (g) dropped.add(g.data); d.disk.files.delete(p); d.disk.files.set(q, f) } }
    }
    const one = async (d: typeof D[0], rough: boolean) => {
      d.link.fail = () => rough && rnd() < .15 ? pick(['before', 'after']) : ''
      d.disk.during = () => { if (rough && rnd() < .05) life(d) }
      const saved = JSON.stringify(d.state)
      try { await sync(d.disk, d.link, d.state, { ...opts(d.name), stop: () => rough && rnd() < .05 }) } catch {}
      if (rough && rnd() < .1) d.state = JSON.parse(saved) // the app was closed before it could write down what it did
      d.disk.during = () => {}
    }
    for (let i = 0; i < 25; i++) { const d = pick(D); if (rnd() < .6) life(d); else await one(d, true) }
    for (let i = 0; i < 6; i++) for (const d of D) await one(d, false)
    const view = (d: typeof D[0]) => JSON.stringify([...d.disk.files].map(([k, f]) => [k, f.data]).sort())
    const twins = [...s.files.keys()].some(k => k === 'a.md') && [...s.files.keys()].some(k => k === 'A.md') || D.some(d => d.disk.files.has('a.md') && d.disk.files.has('A.md')) || D.some(d => d.disk.files.has('a.md')) && D.some(d => d.disk.files.has('A.md'))
    if (!twins) for (const d of D) assert.equal(view(d), JSON.stringify([...s.files].map(([k, f]) => [k, f.data]).sort()), `seed ${seed}: not the same everywhere`)
    const alive = new Set([...D.flatMap(d => [...[...d.disk.files.values()].map(f => f.data), ...d.disk.bin]), ...[...s.files.values()].map(f => f.data), ...s.bin])
    for (const t of written) assert.ok(alive.has(t) || dropped.has(t), `seed ${seed}: ${t} disappeared`)
  }
})
