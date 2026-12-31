import type { LocalFile, RemoteFile } from '../src/plan.ts'
import type { Local, Outcome, Remote } from '../src/sync.ts'
export const bytes = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer
export const text = (b: ArrayBuffer) => new TextDecoder().decode(b)
export class Clock { t = 1e12; tick() { return this.t += 1000 } }
/** A device. `during` runs before each step, to change things while a sync is busy. */
export class Disk implements Local {
  files = new Map<string, { data: string, mtime: number }>(); bin: string[] = []; clock: Clock; during: () => void = () => {}
  constructor(c: Clock) { this.clock = c }
  edit(p: string, s: string) { this.files.set(p, { data: s, mtime: this.clock.tick() }) }
  async list(): Promise<LocalFile[]> { return [...this.files].map(([path, f]) => ({ path, size: bytes(f.data).byteLength, mtime: f.mtime })) }
  async stat(p: string) { this.during(); const f = this.files.get(p); return f ? { size: bytes(f.data).byteLength, mtime: f.mtime } : null }
  async read(p: string) { this.during(); const f = this.files.get(p); if (!f) throw new Error('gone'); return bytes(f.data) }
  async write(p: string, d: ArrayBuffer, mtime: number) { this.files.set(p, { data: text(d), mtime }) }
  async trash(p: string) { const f = this.files.get(p)!; this.bin.push(f.data); this.files.delete(p) }
}
export class Server {
  files = new Map<string, { data: string, etag: string, mtime: number }>(); bin: string[] = []; n = 0
}
/** `fail` decides whether a request breaks, before or after the server has done it. */
export class Link implements Remote {
  s: Server; fail: () => '' | 'before' | 'after' = () => ''
  constructor(s: Server) { this.s = s }
  private async go<T>(f: () => T): Promise<T> { const x = this.fail(); if (x === 'before') throw new Error('no connection'); const r = f(); if (x === 'after') throw new Error('no answer'); return r }
  list(): Promise<RemoteFile[]> { return this.go(() => [...this.s.files].map(([path, f]) => ({ path, size: bytes(f.data).byteLength, mtime: f.mtime, etag: f.etag }))) }
  get(p: string, e: string) { return this.go((): Outcome<ArrayBuffer> => { const f = this.s.files.get(p); return f && f.etag === e ? { ok: true, value: bytes(f.data) } : { ok: false, why: 'changed' } }) }
  put(p: string, d: ArrayBuffer, e: string, mtime: number) { return this.go((): Outcome<string> => { const f = this.s.files.get(p); if ((f?.etag || '') !== e) return { ok: false, why: 'changed' }; const etag = `e${++this.s.n}`; this.s.files.set(p, { data: text(d), etag, mtime }); return { ok: true, value: etag } }) }
  remove(p: string, e: string) { return this.go((): Outcome<true> => { const f = this.s.files.get(p); if (!f) return { ok: true, value: true }; if (f.etag !== e) return { ok: false, why: 'changed' }; this.s.bin.push(f.data); this.s.files.delete(p); return { ok: true, value: true } }) }
}
