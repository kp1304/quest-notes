// Decides what has to happen to each file. Nothing is done here, so every rule can be tested by itself.
//
// Three things are compared: the file here, the file on the server, and what both were after the last sync
// (the base). Only the base can tell "deleted there" from "new here", so without a base nothing is ever deleted.

export interface LocalFile { path: string, size: number, mtime: number }
export interface RemoteFile { path: string, size: number, mtime: number, etag: string }
/** What a file was when both sides were last the same. */
export interface Base { hash: string, size: number, mtime: number, etag: string }

export type Act =
  | { do: 'upload', path: string, etag: string }   // etag '' means: it must not exist there yet
  | { do: 'download', path: string, etag: string } // replaces the file here, which has not changed
  | { do: 'compare', path: string, etag: string }  // changed on both sides: look whether they are really different
  | { do: 'trash-here', path: string }
  | { do: 'trash-there', path: string, etag: string }
  | { do: 'forget', path: string }                 // gone on both sides
export interface Skip { path: string, why: string }
export interface Plan { acts: Act[], skips: Skip[] }

/** One spelling for a name. A Mac can write é as two signs, and other systems as one. */
export const key = (p: string) => p.normalize('NFC')
const fold = (p: string) => key(p).toLowerCase()

/** Names that some device cannot store. They stay where they are, and are shown to you. */
export const badName = (p: string): string => {
  for (const part of p.split('/')) {
    if (/[<>:"|?*\\\u0000-\u001f]/.test(part)) return 'Windows and Android cannot store this name'
    if (/[. ]$/.test(part)) return 'Windows cannot store a name that ends with a dot or a space'
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)) return 'Windows keeps this name for itself'
  }
  return ''
}
/** Settings, caches and trash of a device are its own. */
export const ignored = (p: string) => p.split('/').some(x => x.startsWith('.') || x === 'Thumbs.db' || x === 'desktop.ini') || /\.(tmp|part|crswap)$/i.test(p)

export interface Limits { largest: number }

export const plan = (local: LocalFile[], changed: Set<string>, remote: RemoteFile[], base: Record<string, Base>, limits: Limits): Plan => {
  const L = new Map(local.map(f => [f.path, f])), R = new Map(remote.map(f => [f.path, f]))
  const acts: Act[] = [], skips: Skip[] = []
  // Two names that differ only in capitals are one file on Windows and Mac. Neither is touched.
  const names = new Map<string, Set<string>>()
  for (const p of [...L.keys(), ...R.keys()]) { const f = fold(p); names.set(f, (names.get(f) || new Set()).add(p)) }
  for (const path of [...new Set([...L.keys(), ...R.keys(), ...Object.keys(base)])].sort()) {
    const l = L.get(path), r = R.get(path), b = base[path] as Base | undefined
    if (!l && !r) { acts.push({ do: 'forget', path }); continue }
    const hereSame = !!l && !!b && !changed.has(path), thereSame = !!r && !!b && r.etag === b.etag
    if (hereSame && thereSame) continue
    // A renamed capital, such as "Todo" to "todo", is a deletion and a new file: that is safe when one side has only one of them.
    const twins = [...names.get(fold(path)) || []]
    if (twins.length > 1 && (twins.filter(p => L.has(p)).length > 1 || twins.filter(p => R.has(p)).length > 1)) { skips.push({ path, why: 'Another file has the same name with other capitals. Rename one of them' }); continue }
    const bad = badName(path)
    if (bad) { skips.push({ path, why: bad }); continue }
    const size = Math.max(l && !hereSame ? l.size : 0, r && !thereSame ? r.size : 0)
    if (size > limits.largest) { skips.push({ path, why: `Larger than ${Math.round(limits.largest / 1e6)} MB` }); continue }

    if (l && r) {
      if (hereSame) acts.push({ do: 'download', path, etag: r.etag })
      else if (thereSame) acts.push({ do: 'upload', path, etag: r.etag })
      else acts.push({ do: 'compare', path, etag: r.etag })
    }
    else if (l) acts.push(b && hereSame ? { do: 'trash-here', path } : { do: 'upload', path, etag: '' }) // changed here, deleted there: the change wins
    else if (r) acts.push(b && thereSame ? { do: 'trash-there', path, etag: r.etag } : { do: 'download', path, etag: r.etag }) // deleted here, changed there: the change wins
  }
  // First everything that adds, then what takes away. If it stops halfway, there is too much and never too little.
  const order = { download: 0, upload: 1, compare: 2, forget: 3, 'trash-here': 4, 'trash-there': 5 }
  return { acts: acts.sort((a, b) => order[a.do] - order[b.do]), skips }
}

export const deletions = (p: Plan) => p.acts.filter(a => a.do === 'trash-here' || a.do === 'trash-there')
/** So many deletions at once are more often an accident than a wish. */
export const alarming = (p: Plan, known: number) => { const n = deletions(p).length; return n > 5 && (n > 30 || n > known * .2) }

/** "Shopping (infy, 2026-12-31 23.16).md": next to the other one, and never a name that is taken. */
export const copyName = (path: string, device: string, now: Date, taken: (p: string) => boolean) => {
  const cut = path.lastIndexOf('/') + 1, name = path.slice(cut), dot = name.lastIndexOf('.'), stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : ''
  const two = (n: number) => String(n).padStart(2, '0'), at = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())} ${two(now.getHours())}.${two(now.getMinutes())}`
  const who = device.replace(/[<>:"|?*\\/().]+/g, ' ').trim() || 'other device'
  for (let n = 1; ; n++) { const p = `${path.slice(0, cut)}${stem} (${who}, ${at}${n > 1 ? `, ${n}` : ''})${ext}`; if (!taken(p)) return p }
}
