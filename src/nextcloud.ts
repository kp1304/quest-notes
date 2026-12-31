// The one folder in your Nextcloud, over WebDAV. Nothing outside that folder is ever asked for or changed.
import type { RemoteFile } from './plan.ts'
import { key } from './plan.ts'
import type { Outcome, Remote } from './sync.ts'

export interface Answer { status: number, headers: Record<string, string>, body: ArrayBuffer }
export type Send = (method: string, url: string, headers: Record<string, string>, body?: ArrayBuffer | string) => Promise<Answer>
export interface Account { base: string, user: string, login: string, pass: string }
/** What a folder held when it had this etag. Nextcloud gives a folder a new one when anything inside it changes. */
export type Seen = Record<string, { etag: string, files: RemoteFile[], dirs: { path: string, etag: string }[] }>

const enc = (p: string) => p.split('/').filter(Boolean).map(encodeURIComponent).join('/')
const ASK = '<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/><d:getlastmodified/><d:getcontentlength/><d:getetag/></d:prop></d:propfind>'
const plain = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&')
const tagOf = (s = '') => s.replace(/^W\//, '').replace(/"/g, '').replace(/-gzip$/, '')
const b64 = (s: string) => { let t = ''; for (const b of new TextEncoder().encode(s)) t += String.fromCharCode(b); return btoa(t) }

export const words = (status: number) => status === 401 ? 'Nextcloud no longer accepts this sign-in. Connect again in the settings' : status === 403 ? 'Nextcloud does not allow that' : status === 423 ? 'Nextcloud is busy with that file' : status === 507 ? 'Nextcloud is full' : status === 413 ? 'That file is too large for your server' : `Nextcloud answered ${status}`

export class Nextcloud implements Remote {
  private send: Send; private a: Account; private root: string; seen: Seen
  constructor(send: Send, a: Account, folder: string, seen: Seen = {}) { this.send = send; this.a = a; this.root = `${a.base}/remote.php/dav/files/${encodeURIComponent(a.user)}/${enc(folder)}`; this.seen = seen; if (!enc(folder)) throw new Error('Choose a folder first') }
  private go(method: string, path: string, headers: Record<string, string> = {}, body?: ArrayBuffer | string, query = '') { return this.send(method, this.root + (path ? '/' + enc(path) : '') + query, { Authorization: 'Basic ' + b64(`${this.a.login}:${this.a.pass}`), ...headers }, body) }

  /** What is directly in a folder, or null when it is not there. */
  private async open(path: string) {
    const r = await this.go('PROPFIND', path, { Depth: '1', 'Content-Type': 'application/xml' }, ASK)
    if (r.status === 404) return null
    if (r.status !== 207) throw new Error(words(r.status))
    const xml = new TextDecoder().decode(r.body), here = decodeURIComponent(new URL(this.root).pathname) + (path ? '/' + path : '')
    if (!/<\/(\w+:)?multistatus>\s*$/.test(xml)) throw new Error('The list of files came in only half')
    let etag = '', found = false
    const files: RemoteFile[] = [], dirs: { path: string, etag: string }[] = []
    for (const x of xml.split(/<(?:\w+:)?response[\s>]/).slice(1)) {
      const get = (t: string) => plain(new RegExp(`<(?:\\w+:)?${t}(?:\\s[^>]*)?>([^<]*)</`).exec(x)?.[1] || '')
      const at = decodeURIComponent(get('href').replace(/^https?:\/\/[^/]+/, '')).replace(/\/+$/, '')
      if (key(at) === key(here)) { etag = tagOf(get('getetag')); found = true; continue }
      const name = at.slice(at.lastIndexOf('/') + 1), full = key(path ? `${path}/${name}` : name)
      if (/<(?:\w+:)?collection\b/.test(x)) dirs.push({ path: full, etag: tagOf(get('getetag')) })
      else files.push({ path: full, size: +get('getcontentlength') || 0, mtime: Date.parse(get('getlastmodified')) || 0, etag: tagOf(get('getetag')) })
    }
    if (!found) throw new Error('The list of files was not understood')
    return { etag, files, dirs }
  }
  private sizes = new Map<string, number>()
  async list() {
    const out: RemoteFile[] = [], next: Seen = {}
    const walk = async (path: string, etag: string) => {
      const old = this.seen[path]
      let d = old && etag && old.etag === etag ? old : null
      if (!d) {
        const o = await this.open(path)
        // Deleted while we were looking. Its files must not look deleted by accident, so look again later.
        if (!o) throw new Error(path ? 'Something changed while looking. Trying again soon' : 'The folder for your notes is not on Nextcloud')
        d = o
      }
      next[path] = d; out.push(...d.files)
      for (const s of d.dirs) if (!s.path.split('/').pop()!.startsWith('.')) await walk(s.path, s.etag)
    }
    await walk('', '')
    this.seen = next; this.sizes = new Map(out.map(f => [f.path, f.size]))
    return out
  }
  async get(path: string, etag: string): Promise<Outcome<ArrayBuffer>> {
    // Obsidian keeps downloads in a cache and would hand back the old note. The etag in the address makes every version
    // an address of its own, also on phones, where the header alone may not be enough.
    const r = await this.go('GET', path, { 'Cache-Control': 'no-cache', Pragma: 'no-cache' }, undefined, `?v=${encodeURIComponent(etag)}`)
    if (r.status === 404 || (r.status === 200 && tagOf(r.headers.etag) !== etag)) return this.stale()
    if (r.status !== 200) throw new Error(words(r.status))
    const want = this.sizes.get(path)
    if (want !== undefined && r.body.byteLength !== want) throw new Error('It came in only half')
    return { ok: true, value: r.body }
  }
  /** The server has another version than it listed. What was remembered of the folders is not trusted either, so the next round asks for everything. */
  private stale(): { ok: false, why: 'changed' } { this.seen = {}; return { ok: false, why: 'changed' } }
  private made = new Set<string>()
  async makeFolder(path = '') {
    const parts = path.split('/').filter(Boolean)
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join('/')
      if (this.made.has(p)) continue
      const r = await this.go('MKCOL', p)
      if (![201, 405].includes(r.status)) throw new Error(words(r.status))
      this.made.add(p)
    }
  }
  async put(path: string, data: ArrayBuffer, etag: string, mtime: number): Promise<Outcome<string>> {
    const h: Record<string, string> = { 'Content-Type': 'application/octet-stream', 'X-OC-Mtime': String(Math.floor(mtime / 1000)), ...(etag ? { 'If-Match': `"${etag}"` } : { 'If-None-Match': '*' }) }
    let r = await this.go('PUT', path, h, data)
    if ((r.status === 404 || r.status === 409) && path.includes('/')) { this.made.clear(); await this.makeFolder(path.slice(0, path.lastIndexOf('/'))); r = await this.go('PUT', path, h, data) }
    if (r.status === 412) return this.stale()
    if (![200, 201, 204].includes(r.status)) throw new Error(words(r.status))
    const now = tagOf(r.headers['oc-etag'] || r.headers.etag)
    // Nextcloud can make an etag out of the size and the date in whole seconds. Two edits of the same length within
    // one second would then look like no change to your other devices, so it is stored again, a second later.
    if (now && now === etag) return this.put(path, data, etag, mtime + 1000)
    if (!now) throw new Error('Nextcloud did not say how it stored the file')
    return { ok: true, value: now }
  }
  async remove(path: string, etag: string): Promise<Outcome<true>> {
    const r = await this.go('DELETE', path, { 'If-Match': `"${etag}"` })
    if (r.status === 412) return this.stale()
    if (![200, 204, 404].includes(r.status)) throw new Error(words(r.status))
    return { ok: true, value: true }
  }
  /** Makes the folder for your notes, also when it is a few deep. */
  async start() {
    const up = this.root.slice(`${this.a.base}/remote.php/dav/files/${encodeURIComponent(this.a.user)}/`.length).split('/'), top = this.root.slice(0, -up.join('/').length - 1)
    for (let i = 1; i <= up.length; i++) {
      const r = await this.send('MKCOL', `${top}/${up.slice(0, i).join('/')}`, { Authorization: 'Basic ' + b64(`${this.a.login}:${this.a.pass}`) })
      if (![201, 405].includes(r.status)) throw new Error(words(r.status))
    }
  }
}

/** Signing in happens at Nextcloud itself, in your browser. It gives a password that only this device has. */
export const beginLogin = async (send: Send, typed: string) => {
  const t = typed.trim().replace(/\/+$/, ''), url = /^https?:\/\//i.test(t) ? t : `https://${t}`
  let u: URL
  try { u = new URL(url) } catch { throw new Error('Write the address as cloud.example.com') }
  if (u.protocol !== 'https:' && !/^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(u.hostname)) throw new Error('The address has to start with https')
  const base = u.origin + u.pathname.replace(/\/(index\.php|apps|login|remote\.php)(\/.*)?$/, '').replace(/\/+$/, '')
  const r = await send('POST', `${base}/index.php/login/v2`, { 'Content-Type': 'application/x-www-form-urlencoded' }, '')
  let j: any
  try { j = JSON.parse(new TextDecoder().decode(r.body)) } catch {}
  const path = /\/login\/v2\/flow\/\w+$/.exec(j?.login || '')?.[0]
  if (r.status !== 200 || !path || typeof j?.poll?.token !== 'string') throw new Error('There is no Nextcloud at that address')
  return { base, open: `${base}/index.php${path}`, token: j.poll.token as string }
}
export const pollLogin = async (send: Send, base: string, token: string): Promise<Account | null> => {
  const r = await send('POST', `${base}/index.php/login/v2/poll`, { 'Content-Type': 'application/x-www-form-urlencoded' }, 'token=' + encodeURIComponent(token))
  if (r.status !== 200) return null
  const j = JSON.parse(new TextDecoder().decode(r.body)), login = String(j.loginName), pass = String(j.appPassword)
  // The name you sign in with can be a mail address. Files are kept under the real one.
  const me = await send('GET', `${base}/ocs/v2.php/cloud/user?format=json`, { 'OCS-APIRequest': 'true', Authorization: 'Basic ' + b64(`${login}:${pass}`) })
  let user = login
  try { user = JSON.parse(new TextDecoder().decode(me.body)).ocs.data.id || login } catch {}
  return { base, login, pass, user }
}
export const endLogin = (send: Send, a: Account) => send('DELETE', `${a.base}/ocs/v2.php/core/apppassword`, { 'OCS-APIRequest': 'true', Authorization: 'Basic ' + b64(`${a.login}:${a.pass}`) })
