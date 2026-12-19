// Refreshes music.json from Spotify. Runs hourly in GitHub Actions; no dependencies.
// The Spotify refresh token lives in spotify-token.enc, encrypted with AES-256-GCM.
// Only the key is a repo secret (SPOTIFY_TOKEN_KEY), so the public file is unreadable.
// Spotify rotates the token on refresh, so the new one is re-encrypted and committed.
import {readFile, writeFile, rename} from 'node:fs/promises'
import {createCipheriv, createDecipheriv, createHash, randomBytes} from 'node:crypto'

const CLIENT_ID = 'd6c908f4fb74478fbdbe7c8a57d6659f'
const TOKEN_FILE = 'spotify-token.enc'
const MAX_JSON_BYTES = 100_000
const FETCH_TIMEOUT_MS = 20_000
const ART_URL = /^https:\/\/i\.scdn\.co\/image\/[a-f0-9]{20,64}$/
const TRACK_URL = /^https:\/\/open\.spotify\.com\/track\/[A-Za-z0-9]{22}$/
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/
// sha256 of lowercased artist names whose songs never appear on the page.
const HIDDEN_ARTISTS = new Set([
 'b9382317d8258488b32fe0f6ff837766aacfe1261e8a7993bcad5988b6b4ee83',
])
// Songs pinned to the front of the shelf whenever Spotify returns them.
const PINNED = ['mewtwo', 'toosie slide']
// sha256 of lowercased titles that must never appear on the page.
const HIDDEN = new Set([
 '9256d4b06eb947692e56442c42e6b46789723f5a4714a70b19eb707d8ce12802',
 'c7dfe7870710457dd3d8795ba02a487b92b5e3066ce21652c673c2c8b5cf5f01',
 '88d54943a8c863c8530f12ee1cd226b97fbeb19e3040064645d6ad9ab178d3ca',
 '676adeaa97a7448109acb2b0f4d3e607307fbd581ca6e3d34b34e8f98d368dfe',
])

const key = Buffer.from(process.env.SPOTIFY_TOKEN_KEY || '', 'base64')
if (key.length !== 32) throw new Error('SPOTIFY_TOKEN_KEY missing or wrong length')

export function seal(text) {
 if (typeof text !== 'string' || text.length === 0 || text.length > 4096) {
  throw new Error('Refusing to seal invalid token')
 }
 const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv)
 const body = Buffer.concat([c.update(text, 'utf8'), c.final()])
 return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64') + '\n'
}
function open(blob) {
 const raw = Buffer.from(String(blob).trim(), 'base64')
 if (raw.length < 28) throw new Error('Encrypted token file is malformed')
 const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
 d.setAuthTag(raw.subarray(12, 28))
 const plain = Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8')
 if (!plain || plain.length > 4096) throw new Error('Decrypted token is invalid')
 return plain
}

const cleanText = (v, max) => {
 if (typeof v !== 'string') return null
 const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max)
 return s || null
}
const sha = v => createHash('sha256').update(String(v || '').trim().toLowerCase()).digest('hex')
const hidden = t => HIDDEN.has(sha(t?.title)) || String(t?.artist || '').split(',').some(a => HIDDEN_ARTISTS.has(sha(a)))
const art = imgs => {
 const pick = (Array.isArray(imgs) ? imgs : [])
  .filter(i => i && typeof i.url === 'string' && ART_URL.test(i.url))
  .sort((a, b) => Math.abs((Number(a.width) || 300) - 300) - Math.abs((Number(b.width) || 300) - 300))[0]
 return pick ? pick.url : null
}
const track = t => {
 if (!t || typeof t !== 'object') return null
 const title = cleanText(t.name, 300)
 const artists = Array.isArray(t.artists)
  ? t.artists.map(a => cleanText(a?.name, 200)).filter(Boolean)
  : []
 if (!title || artists.length === 0) return null
 const url = typeof t.external_urls?.spotify === 'string' && TRACK_URL.test(t.external_urls.spotify)
  ? t.external_urls.spotify : null
 return {
  title,
  artist: artists.join(', ').slice(0, 300),
  album: cleanText(t.album?.name, 300),
  art: art(t.album?.images),
  url,
 }
}
const itemsOf = (d, max) => {
 if (!d || typeof d !== 'object' || !Array.isArray(d.items)) throw new Error('Malformed Spotify response')
 return d.items.slice(0, max)
}
const isoTimestamp = v => typeof v === 'string' && ISO_TS.test(v) && Number.isFinite(Date.parse(v)) ? v : null

async function main() {
 const refresh = open(await readFile(TOKEN_FILE, 'utf8'))
 const res = await fetch('https://accounts.spotify.com/api/token', {
  method: 'POST',
  headers: {'content-type': 'application/x-www-form-urlencoded'},
  body: new URLSearchParams({grant_type: 'refresh_token', refresh_token: refresh, client_id: CLIENT_ID}),
  signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
 })
 if (!res.ok) throw new Error('Spotify token refresh failed: HTTP ' + res.status)
 let tok
 try { tok = await res.json() } catch { throw new Error('Spotify token refresh returned invalid JSON') }
 if (!tok || typeof tok !== 'object' || typeof tok.access_token !== 'string' || !tok.access_token || tok.access_token.length > 4096) {
  throw new Error('Spotify token refresh returned no access token')
 }
 // Save a rotated token before anything else can fail. Atomic replace so a crash cannot truncate it.
 if (typeof tok.refresh_token === 'string' && tok.refresh_token && tok.refresh_token !== refresh) {
  const tmp = TOKEN_FILE + '.tmp'
  await writeFile(tmp, seal(tok.refresh_token), {mode: 0o600})
  await rename(tmp, TOKEN_FILE)
 }

 const get = async path => {
  for (let tries = 1; ; tries++) {
   const r = await fetch('https://api.spotify.com/v1/' + path, {
    headers: {authorization: 'Bearer ' + tok.access_token},
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
   })
   if (r.ok) {
    try { return await r.json() } catch { throw new Error(path.split('?')[0] + ': invalid JSON') }
   }
   if (r.body) await r.body.cancel().catch(() => {})
   if (tries >= 4 || !(r.status === 429 || r.status >= 500)) throw new Error(path.split('?')[0] + ': HTTP ' + r.status)
   await new Promise(ok => setTimeout(ok, Math.min(30, Number(r.headers.get('retry-after')) || 5 * tries) * 1000))
  }
 }
 const [recent, short, medium, long] = await Promise.all([
  get('me/player/recently-played?limit=10'),
  get('me/top/tracks?time_range=short_term&limit=20'),
  get('me/top/tracks?time_range=medium_term&limit=20'),
  get('me/top/tracks?time_range=long_term&limit=20'),
 ])
 let last = null
 for (const i of itemsOf(recent, 10)) {
  const tr = track(i?.track)
  const playedAt = isoTimestamp(i?.played_at)
  if (tr && playedAt && !hidden(tr)) { last = {...tr, playedAt}; break }
 }
 const list = d => itemsOf(d, 20).map(track).filter(t => t && !hidden(t))
 const data = {
  lastPlayed: last,
  topByRange: {short: list(short), medium: list(medium), long: list(long)},
 }
 const all = [...data.topByRange.long, ...data.topByRange.medium, ...data.topByRange.short]
 const pins = PINNED.map(n => all.find(t => t.title.trim().toLowerCase() === n)).filter(Boolean)
 data.topByRange.long = [...pins, ...data.topByRange.long.filter(t => !pins.includes(t))]
 // On Repeat: pinned songs first, then at most one song per lead artist.
 const seenArtist = new Set()
 data.topByRange.short = [...pins, ...data.topByRange.short.filter(t => !PINNED.includes(t.title.trim().toLowerCase()))]
  .filter(t => { const a = t.artist.split(',')[0].trim().toLowerCase(); if (seenArtist.has(a)) return false; seenArtist.add(a); return true })
 const next = JSON.stringify(data)
 if (Buffer.byteLength(next) > MAX_JSON_BYTES) throw new Error('music.json exceeds size limit')
 const prev = await readFile('music.json', 'utf8').catch(() => '')
 if (next !== prev) await writeFile('music.json', next)
 console.log('music.json', next === prev ? 'unchanged' : 'updated')
}

if (process.argv[2] !== '--seal') await main()
