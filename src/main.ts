import type { App, DataAdapter } from 'obsidian'
import { Modal, normalizePath, Notice, Platform, Plugin, PluginSettingTab, requestUrl, Setting, TFile } from 'obsidian'
import type { Account, Seen, Send } from './nextcloud.ts'
import { beginLogin, endLogin, Nextcloud, pollLogin } from './nextcloud.ts'
import type { Act, LocalFile, Plan } from './plan.ts'
import { deletions, ignored, key } from './plan.ts'
import type { Local, Result, State } from './sync.ts'
import { look, sync } from './sync.ts'

interface Data { base: string, user: string, login: string, pass: string, folder: string, device: string, auto: boolean, ready: boolean, log: string[] }
const FIRST: Data = { base: '', user: '', login: '', pass: '', folder: '', device: '', auto: true, ready: false, log: [] }
const LARGEST = 90 * 1024 * 1024 // Cloudflare lets 100 MB through at a time
const SECRET = 'quest-notes-password'

const send: Send = async (method, url, headers, body) => {
  const type = headers['Content-Type'], { 'Content-Type': _, ...rest } = headers
  const r = await requestUrl({ url, method, headers: rest, contentType: type, body, throw: false })
  return { status: r.status, headers: Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k.toLowerCase(), v])), body: r.arrayBuffer }
}

/** The vault, through Obsidian itself, so an open note shows the change and your trash setting counts. */
class Vault implements Local {
  private app: App; private disk: DataAdapter
  constructor(app: App) { this.app = app; this.disk = app.vault.adapter }
  async list(): Promise<LocalFile[]> { return this.app.vault.getFiles().filter(f => !ignored(f.path)).map(f => ({ path: key(f.path), size: f.stat.size, mtime: Math.floor(f.stat.mtime) })) }
  private at(path: string) { return this.app.vault.getAbstractFileByPath(normalizePath(path)) ?? this.app.vault.getAbstractFileByPath(path.normalize('NFD')) }
  async stat(path: string) { const s = await this.disk.stat(this.at(path)?.path ?? normalizePath(path)); return s?.type === 'file' ? { size: s.size, mtime: Math.floor(s.mtime) } : null }
  async read(path: string) { return this.disk.readBinary(this.at(path)?.path ?? normalizePath(path)) }
  async write(path: string, data: ArrayBuffer, mtime: number) {
    const f = this.at(path), o = mtime > 0 ? { mtime } : {}
    if (f instanceof TFile) return this.app.vault.modifyBinary(f, data, o)
    const dir = path.slice(0, Math.max(0, path.lastIndexOf('/')))
    if (dir && !this.at(dir)) await this.app.vault.createFolder(normalizePath(dir)).catch(async x => { if (!await this.disk.exists(normalizePath(dir))) throw x })
    await this.app.vault.createBinary(normalizePath(path), data, o)
  }
  async trash(path: string) {
    const f = this.at(path)
    if (!f) return
    if (typeof this.app.fileManager.trashFile === 'function') await this.app.fileManager.trashFile(f); else await this.app.vault.trash(f, false)
    if (await this.stat(path)) throw new Error('It could not be moved to the trash')
  }
}

const some = (n: number, one: string, many = one + 's') => `${n} ${n === 1 ? one : many}`
const WORDS: Record<Act['do'], string> = { upload: 'Send to Nextcloud', download: 'Get from Nextcloud', compare: 'On both sides: compare, and keep both if they differ', 'trash-here': 'Move to the trash here', 'trash-there': 'Move to the trash on Nextcloud', forget: '' }

/** Shows what would happen, and waits for your answer. */
class Ask extends Modal {
  private p: Plan; private why: 'first' | 'many' | 'look'; private done: (yes: boolean) => void; private yes = false
  constructor(app: App, p: Plan, why: 'first' | 'many' | 'look', done: (yes: boolean) => void) { super(app); this.p = p; this.why = why; this.done = done }
  onOpen() {
    const c = this.contentEl, gone = deletions(this.p).length
    this.titleEl.setText(this.why === 'first' ? 'The first sync on this device' : this.why === 'many' ? `${some(gone, 'file')} would be deleted` : 'What a sync would do now')
    c.createEl('p', { text: this.why === 'first' ? 'Nothing has been changed yet. A first sync never deletes anything. Do you have a copy of your notes?' : this.why === 'many' ? 'That is a lot at once. If you did not delete them yourself, choose No: then nothing changes.' : 'Nothing has been changed.' })
    let any = false
    for (const [k, title] of Object.entries(WORDS)) {
      const l = this.p.acts.filter(a => a.do === k)
      if (!title || !l.length) continue
      any = true
      const d = c.createEl('details'); d.open = l.length <= 8
      d.createEl('summary', { text: `${title}: ${l.length}` })
      const ul = d.createEl('ul'); for (const a of l.slice(0, 200)) ul.createEl('li', { text: a.path })
      if (l.length > 200) ul.createEl('li', { text: `and ${l.length - 200} more` })
    }
    if (this.p.skips.length) { const d = c.createEl('details'); d.open = true; d.createEl('summary', { text: `Left alone: ${this.p.skips.length}` }); const ul = d.createEl('ul'); for (const s of this.p.skips.slice(0, 100)) ul.createEl('li', { text: `${s.path}: ${s.why}` }) }
    if (!any) c.createEl('p', { text: 'Everything is the same on both sides.' })
    const s = new Setting(c)
    if (this.why === 'look') s.addButton(b => b.setButtonText('Close').onClick(() => this.close()))
    else s.addButton(b => { b.setButtonText(this.why === 'first' ? 'Start' : 'Yes, delete them').onClick(() => { this.yes = true; this.close() }); this.why === 'first' ? b.setCta() : b.setWarning() }).addButton(b => b.setButtonText(this.why === 'first' ? 'Not now' : 'No').onClick(() => this.close()))
  }
  onClose() { this.contentEl.empty(); this.done(this.yes) }
}

export default class QuestNotes extends Plugin {
  data!: Data; private state: State = { files: {} }; private seen: Seen = {}; private busy = false; private stopped = false; private wait = 0; private bar?: HTMLElement; private held = false; private failing = ''
  onChange: () => void = () => {}

  async onload() {
    this.data = { ...FIRST, ...await this.loadData() }
    if (!this.data.device) this.data.device = Platform.isIosApp ? 'iPhone' : Platform.isAndroidApp ? 'Android' : Platform.isMacOS ? 'Mac' : Platform.isWin ? 'Windows' : 'Linux'
    if (!this.data.folder) this.data.folder = this.app.vault.getName()
    this.data.pass = this.secret() || this.data.pass
    try { const x = JSON.parse(await this.app.vault.adapter.read(this.stateFile)); if (x.for === this.place) { this.state = { files: x.files }; this.seen = x.seen || {} } } catch {}
    if (!Platform.isMobile) this.bar = this.addStatusBarItem()
    this.tell('')
    this.addRibbonIcon('refresh-cw', 'Sync notes', () => this.go(true))
    this.addCommand({ id: 'sync', name: 'Sync now', callback: () => this.go(true) })
    this.addCommand({ id: 'look', name: 'Show what a sync would do', callback: () => this.preview() })
    this.addSettingTab(new Tab(this.app, this))
    this.app.workspace.onLayoutReady(() => {
      window.setTimeout(() => this.auto(), 4000)
      const later = () => { window.clearTimeout(this.wait); this.wait = window.setTimeout(() => this.auto(), 15000) } // not while you type
      for (const e of ['create', 'modify', 'delete', 'rename'] as const) this.registerEvent(this.app.vault.on(e as 'modify', f => { if (!ignored(f.path) && !this.busy) later() }))
    })
    this.registerInterval(window.setInterval(() => this.auto(), 5 * 60000))
    this.registerDomEvent(document, 'visibilitychange', () => { this.auto() }) // back in Obsidian, or leaving it on a phone
  }
  onunload() { this.stopped = true; window.clearTimeout(this.wait) }

  /** Newer versions of Obsidian have a safer place for a password than this plugin's settings file. */
  private get vaultOfSecrets() { return (this.app as any).secretStorage as { getSecret(k: string): string | null, setSecret(k: string, v: string): void } | undefined }
  private secret() { try { return this.vaultOfSecrets?.getSecret(SECRET) || '' } catch { return '' } }
  async keep() {
    let pass = this.data.pass
    try { if (this.vaultOfSecrets) { this.vaultOfSecrets.setSecret(SECRET, pass); if (this.secret() === pass) pass = '' } } catch {}
    await this.saveData({ ...this.data, pass })
    this.onChange()
  }
  /** What was synced belongs to one folder of one account. Another one starts from nothing, so nothing is taken for deleted. */
  private get place() { return `${this.data.base}|${this.data.user}|${this.data.folder}` }
  private get stateFile() { return `${this.manifest.dir}/synced.json` }
  private async saveState() { await this.app.vault.adapter.write(this.stateFile, JSON.stringify({ for: this.place, files: this.state.files, seen: this.seen })) }
  async forget() { this.state = { files: {} }; this.seen = {}; this.held = false; this.data.ready = false; await this.saveState() }

  private account(): Account { return { base: this.data.base, user: this.data.user, login: this.data.login, pass: this.data.pass } }
  get connected() { return !!(this.data.base && this.data.pass) }
  private tell(s: string) { this.bar?.setText(s || (this.connected ? 'Notes in sync' : 'Notes not connected')) }
  private note(s: string) { const d = new Date(), two = (n: number) => String(n).padStart(2, '0'); this.data.log = [`${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}  ${s}`, ...this.data.log].slice(0, 60) }
  private ask(p: Plan, why: 'first' | 'many' | 'look') { return new Promise<boolean>(done => new Ask(this.app, p, why, done).open()) }

  auto() { if (this.data.auto && this.data.ready && this.connected && !this.held && navigator.onLine) return this.go(false) }
  async preview() {
    if (!this.connected) return void new Notice('Connect your Nextcloud in the settings of Quest Notes first.')
    if (this.busy) return void new Notice('A sync is busy.')
    this.busy = true
    try { const n = new Nextcloud(send, this.account(), this.data.folder, this.seen); await n.start(); this.ask((await look(new Vault(this.app), n, JSON.parse(JSON.stringify(this.state)), { largest: LARGEST })).plan, 'look') }
    catch (x: any) { new Notice(x.message) }
    finally { this.busy = false }
  }
  async go(asked: boolean) {
    if (!this.connected) { if (asked) new Notice('Connect your Nextcloud in the settings of Quest Notes first.'); return }
    if (this.busy) { if (asked) new Notice('A sync is busy already.'); return }
    this.busy = true; this.tell('Syncing notes…')
    let r: Result | null = null, no = ''
    try {
      const n = new Nextcloud(send, this.account(), this.data.folder, this.seen)
      if (!this.data.ready) await n.start() // later a folder that is gone is a reason to stop, not to make a new one
      r = await sync(new Vault(this.app), n, this.state, {
        device: this.data.device, limits: { largest: LARGEST },
        save: async s => { this.state = s; this.seen = n.seen; await this.saveState() },
        ask: (p, why) => { if (why === 'many' && !asked) { this.held = true; new Notice(`Quest Notes stopped: ${some(deletions(p).length, 'file')} would be deleted. Press Sync notes to look at them.`, 0); return Promise.resolve(false) } return this.ask(p, why) },
        progress: (d, all) => { if (all > 5) this.tell(`Syncing notes, ${d} of ${all}`) }, stop: () => this.stopped,
      })
      if (r) { this.held = false; if (!this.data.ready) this.data.ready = true }
      this.failing = ''
    }
    catch (x: any) { no = String(x?.message || x); if (asked || (no !== this.failing && /sign-in|not on Nextcloud|full/.test(no))) new Notice(`Quest Notes: ${no}`, 10000); if (no !== this.failing) this.note(no); this.failing = no }
    finally { this.busy = false }
    if (r) {
      const did = [r.up && `${some(r.up, 'file')} sent`, r.down && `${some(r.down, 'file')} received`, r.gone && `${r.gone} to the trash`, r.copies.length && `${some(r.copies.length, 'copy', 'copies')} made`, r.errors.length && `${r.errors.length} failed`].filter(Boolean).join(', ')
      if (did) this.note(did + (r.errors.length ? `: ${r.errors.slice(0, 3).map(e => `${e.path} (${e.why})`).join('; ')}` : ''))
      if (r.copies.length) new Notice(`Edited on two devices, so both are kept:\n${r.copies.join('\n')}`, 0)
      if (asked) new Notice(did ? `Notes synced: ${did}.` : r.later ? 'Some notes were being changed. They follow in the next sync.' : 'Everything is up to date.')
      if (did) await this.keep()
      if (r.later) { window.clearTimeout(this.wait); this.wait = window.setTimeout(() => this.auto(), 20000) }
    }
    else if (no) await this.keep()
    this.tell(no ? 'Notes not synced' : this.held ? 'Notes: your answer is needed' : r ? '' : 'Notes not synced yet')
  }
  async connect(typed: string, say: (s: string) => void) {
    const l = await beginLogin(send, typed)
    window.open(l.open); say('Sign in in the browser that just opened, press Grant access, and come back here.')
    for (let i = 0; i < 200 && !this.stopped; i++) {
      await new Promise(r => window.setTimeout(r, 3000))
      const a = await pollLogin(send, l.base, l.token).catch(() => null)
      if (a) { await this.forget(); Object.assign(this.data, a); await this.keep(); this.tell('Notes not synced yet'); return }
    }
    throw new Error('That took too long. Start again.')
  }
  async disconnect() { await endLogin(send, this.account()).catch(() => {}); Object.assign(this.data, { base: '', user: '', login: '', pass: '' }); await this.forget(); await this.keep(); this.tell('') }
}

class Tab extends PluginSettingTab {
  private p: QuestNotes; private url = ''; private say = ''
  constructor(app: App, p: QuestNotes) { super(app, p); this.p = p; p.onChange = () => { if (this.containerEl.isShown()) this.display() } }
  display() {
    const c = this.containerEl, d = this.p.data
    c.empty()
    if (!this.p.connected) {
      new Setting(c).setName('Your Nextcloud').setDesc('You sign in at Nextcloud itself. This device then gets a password of its own, which you can take back there.').addText(t => t.setPlaceholder('cloud.example.com').setValue(this.url).onChange(v => { this.url = v })).addButton(b => b.setButtonText('Connect').setCta().onClick(async () => {
        if (!this.url.trim()) return void new Notice('Fill in the address first.')
        try { await this.p.connect(this.url, s => { this.say = s; this.display() }); this.say = ''; new Notice('Nextcloud is connected.') } catch (x: any) { this.say = x.message } this.display()
      }))
      if (this.say) c.createEl('p', { text: this.say })
    }
    else {
      new Setting(c).setName('Connected').setDesc(`${d.base.replace(/^https?:\/\//, '')} as ${d.user}`).addButton(b => b.setButtonText('Disconnect').onClick(async () => { await this.p.disconnect(); this.display() }))
      new Setting(c).setName('Sync').setDesc(d.ready ? 'Changes also follow by themselves.' : 'Nothing happens before you have seen the list and pressed Start.').addButton(b => b.setButtonText('Show what it would do').onClick(() => this.p.preview())).addButton(b => b.setButtonText(d.ready ? 'Sync now' : 'First sync').setCta().onClick(() => this.p.go(true)))
    }
    new Setting(c).setName('Folder on Nextcloud').setDesc('The same on every device. Changing it starts over, without deleting anything.').addText(t => { t.setValue(d.folder); t.inputEl.addEventListener('change', async () => { const v = t.getValue().split('/').map(x => x.trim()).filter(x => x && x !== '.' && x !== '..').join('/'); if (!v || v === d.folder) return void t.setValue(d.folder); d.folder = v; await this.p.forget(); await this.p.keep() }) })
    new Setting(c).setName('Name of this device').setDesc('Used in the name of a copy, when a note was edited on two devices.').addText(t => { t.setValue(d.device); t.inputEl.addEventListener('change', () => { d.device = t.getValue().trim() || 'this device'; this.p.keep() }) })
    new Setting(c).setName('Sync by itself').setDesc('When you open Obsidian, a little after you stop typing, and every 5 minutes.').addToggle(t => t.setValue(d.auto).onChange(async v => { d.auto = v; await this.p.keep() }))
    c.createEl('p', { text: 'Not synced: Obsidian\'s own settings and plugins, hidden files, and files over 90 MB. A sync is not a backup: keep a copy of your notes as well.', cls: 'setting-item-description' })
    if (d.log.length) { new Setting(c).setName('What it did').setHeading(); const l = c.createEl('div', { cls: 'setting-item-description' }); for (const x of d.log.slice(0, 15)) l.createEl('div', { text: x }) }
  }
}
