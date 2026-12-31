// Does what the plan says, one file at a time. Before anything is replaced or removed, it looks again whether
// that file is still the one the plan was made for. If not, it is left for the next round.
import type { Act, Base, Limits, LocalFile, Plan, RemoteFile, Skip } from './plan.ts'
import { alarming, copyName, deletions, ignored, key, plan } from './plan.ts'

export interface Local {
  list(): Promise<LocalFile[]>
  stat(path: string): Promise<{ size: number, mtime: number } | null>
  read(path: string): Promise<ArrayBuffer>
  /** Makes folders when needed. */
  write(path: string, data: ArrayBuffer, mtime: number): Promise<void>
  trash(path: string): Promise<void>
}
/** 'changed' means: the file there is no longer the one with that etag. */
export type Outcome<T> = { ok: true, value: T } | { ok: false, why: 'changed' }
export interface Remote {
  /** Throws when the folder itself is not there, so that never looks like "everything was deleted". */
  list(): Promise<RemoteFile[]>
  get(path: string, etag: string): Promise<Outcome<ArrayBuffer>>
  put(path: string, data: ArrayBuffer, etag: string, mtime: number): Promise<Outcome<string>>
  remove(path: string, etag: string): Promise<Outcome<true>>
}
export interface State { files: Record<string, Base> }
export interface Result { up: number, down: number, gone: number, copies: string[], skips: Skip[], later: number, errors: Skip[] }
export interface Options {
  device: string, limits: Limits
  save(s: State): Promise<void>
  /** Shows the plan and asks. Called for the first sync, and when a lot would be deleted. */
  ask(p: Plan, why: 'first' | 'many'): Promise<boolean>
  progress?(done: number, all: number): void
  stop?(): boolean
  now?(): Date
}

export const hashOf = async (data: ArrayBuffer) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), b => b.toString(16).padStart(2, '0')).join('')

/** Which files changed here since the last sync. A new date alone is not a change, so those are read. */
const changedHere = async (local: Local, files: LocalFile[], state: State) => {
  const out = new Set<string>()
  for (const f of files) {
    const b = state.files[f.path]
    if (!b) { out.add(f.path); continue }
    if (f.size !== b.size) out.add(f.path)
    else if (f.mtime !== b.mtime) {
      if (await hashOf(await local.read(f.path)) === b.hash) b.mtime = f.mtime
      else out.add(f.path)
    }
  }
  return out
}

export const look = async (local: Local, remote: Remote, state: State, limits: Limits) => {
  // The server first: if it does not answer, nothing else is done.
  const there = (await remote.list()).filter(f => !ignored(f.path)), here = (await local.list()).filter(f => !ignored(f.path))
  return { plan: plan(here, await changedHere(local, here, state), there, state.files, limits), here, there }
}

export const sync = async (local: Local, remote: Remote, state: State, o: Options): Promise<Result | null> => {
  const { plan: p, here, there } = await look(local, remote, state, o.limits)
  const r: Result = { up: 0, down: 0, gone: 0, copies: [], skips: p.skips, later: 0, errors: [] }
  const known = Object.keys(state.files).length
  if (!known && p.acts.length && !await o.ask(p, 'first')) return null
  if (alarming(p, known) && !await o.ask(p, 'many')) return null

  const listed = new Map(here.map(f => [f.path, f])), names = new Set([...here, ...there].map(f => f.path.toLowerCase()))
  const same = async (path: string) => { const now = await local.stat(path), was = listed.get(path); return was ? !!now && now.size === was.size && now.mtime === was.mtime : !now }
  // The date is only believed when it was seen before and after reading. Right after writing, you may already be
  // typing in that file again, so then it is -1: next time the file is read once more.
  const keep = async (path: string, data: ArrayBuffer, etag: string, mtime = -1) => { state.files[path] = { hash: await hashOf(data), size: data.byteLength, mtime, etag } }
  const mtimeThere = new Map(there.map(f => [f.path, f.mtime]))

  const run = async (a: Act): Promise<boolean> => {
    switch (a.do) {
      case 'forget': delete state.files[a.path]; return true
      case 'upload': {
        const data = await local.read(a.path)
        if (!await same(a.path)) return false // being typed in right now
        const x = await remote.put(a.path, data, a.etag, listed.get(a.path)!.mtime)
        if (!x.ok) return false
        await keep(a.path, data, x.value, listed.get(a.path)!.mtime); r.up++; return true
      }
      case 'download': {
        const x = await remote.get(a.path, a.etag)
        if (!x.ok || !await same(a.path)) return false
        await local.write(a.path, x.value, mtimeThere.get(a.path)!)
        await keep(a.path, x.value, a.etag); r.down++; return true
      }
      case 'compare': {
        const mine = await local.read(a.path), x = await remote.get(a.path, a.etag)
        if (!x.ok || !await same(a.path)) return false
        if (await hashOf(mine) === await hashOf(x.value)) { await keep(a.path, mine, a.etag, listed.get(a.path)!.mtime); return true }
        // Really different. Yours goes into a copy with the name of this device, and is written before anything is replaced.
        const copy = copyName(a.path, o.device, o.now?.() ?? new Date(), q => names.has(q.toLowerCase()))
        names.add(copy.toLowerCase())
        await local.write(copy, mine, listed.get(a.path)!.mtime)
        if (await hashOf(await local.read(copy)) !== await hashOf(mine)) throw new Error('The copy could not be written')
        if (!await same(a.path)) { await local.trash(copy); return false }
        await local.write(a.path, x.value, mtimeThere.get(a.path)!)
        await keep(a.path, x.value, a.etag)
        r.copies.push(copy)
        const up = await remote.put(copy, mine, '', listed.get(a.path)!.mtime)
        if (up.ok) await keep(copy, mine, up.value)
        return true
      }
      case 'trash-here':
        if (!await same(a.path)) return false
        await local.trash(a.path); delete state.files[a.path]; r.gone++; return true
      case 'trash-there': {
        if (await local.stat(a.path)) return false // it is back
        const x = await remote.remove(a.path, a.etag)
        if (!x.ok) return false
        delete state.files[a.path]; r.gone++; return true
      }
    }
  }
  let n = 0, broken = 0
  try {
    for (const a of p.acts) {
      if (o.stop?.()) { r.later += p.acts.length - n; break }
      try { if (!await run(a)) r.later++; broken = 0 }
      catch (x: any) {
        r.errors.push({ path: a.path, why: String(x?.message || x).slice(0, 200) })
        if (++broken >= 3) { r.later += p.acts.length - n - 1; break } // the connection is probably gone
      }
      o.progress?.(++n, p.acts.length)
      if (n % 25 === 0) await o.save(state)
    }
  }
  finally { await o.save(state) }
  return r
}
export { deletions, key }
