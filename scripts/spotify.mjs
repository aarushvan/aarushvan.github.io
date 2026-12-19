// Refreshes music.json from Spotify. Runs hourly in GitHub Actions; no dependencies.
// The Spotify refresh token lives in spotify-token.enc, encrypted with AES-256-GCM.
// Only the key is a repo secret (SPOTIFY_TOKEN_KEY), so the public file is unreadable.
// Spotify rotates the token on refresh, so the new one is re-encrypted and committed.
import {readFile, writeFile} from 'node:fs/promises'
import {createCipheriv, createDecipheriv, createHash, randomBytes} from 'node:crypto'

const CLIENT_ID = 'd6c908f4fb74478fbdbe7c8a57d6659f'
const TOKEN_FILE = 'spotify-token.enc'
// sha256 of lowercased titles that must never appear on the page.
const HIDDEN = new Set([
 '9256d4b06eb947692e56442c42e6b46789723f5a4714a70b19eb707d8ce12802',
 'c7dfe7870710457dd3d8795ba02a487b92b5e3066ce21652c673c2c8b5cf5f01',
])

const key = Buffer.from(process.env.SPOTIFY_TOKEN_KEY || '', 'base64')
if (key.length !== 32) throw new Error('SPOTIFY_TOKEN_KEY missing or wrong length')

export function seal(text) {
 const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv)
 const body = Buffer.concat([c.update(text, 'utf8'), c.final()])
 return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64') + '\n'
}
function open(blob) {
 const raw = Buffer.from(blob.trim(), 'base64')
 const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
 d.setAuthTag(raw.subarray(12, 28))
 return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8')
}

const hidden = t => HIDDEN.has(createHash('sha256').update((t.title || '').trim().toLowerCase()).digest('hex'))
const art = imgs => {
 const pick = (imgs || []).filter(i => /^https:\/\/i\.scdn\.co\/image\/[a-f0-9]+$/.test(i.url))
  .sort((a, b) => Math.abs((a.width || 300) - 300) - Math.abs((b.width || 300) - 300))[0]
 return pick ? pick.url : null
}
const track = t => ({
 title: t.name,
 artist: t.artists.map(a => a.name).join(', '),
 album: t.album?.name,
 art: art(t.album?.images),
 url: /^https:\/\/open\.spotify\.com\/track\/\w+$/.test(t.external_urls?.spotify || '') ? t.external_urls.spotify : null,
})

async function main() {
 const refresh = open(await readFile(TOKEN_FILE, 'utf8'))
 const res = await fetch('https://accounts.spotify.com/api/token', {
  method: 'POST',
  headers: {'content-type': 'application/x-www-form-urlencoded'},
  body: new URLSearchParams({grant_type: 'refresh_token', refresh_token: refresh, client_id: CLIENT_ID}),
 })
 if (!res.ok) throw new Error('Spotify token refresh failed: HTTP ' + res.status)
 const tok = await res.json()
 // Save a rotated token before anything else can fail.
 if (tok.refresh_token && tok.refresh_token !== refresh) await writeFile(TOKEN_FILE, seal(tok.refresh_token))

 const get = async path => {
  for (let tries = 1; ; tries++) {
   const r = await fetch('https://api.spotify.com/v1/' + path, {headers: {authorization: 'Bearer ' + tok.access_token}})
   if (r.ok) return r.json()
   if (tries >= 4 || !(r.status === 429 || r.status >= 500)) throw new Error(path.split('?')[0] + ': HTTP ' + r.status)
   await new Promise(ok => setTimeout(ok, Math.min(30, Number(r.headers.get('retry-after')) || 5 * tries) * 1000))
  }
 }
 const [recent, short, medium, long] = await Promise.all([
  get('me/player/recently-played?limit=10'),
  get('me/top/tracks?time_range=short_term&limit=20'),
  get('me/top/tracks?time_range=medium_term&limit=20'),
  get('me/top/tracks?time_range=long_term&limit=20'),
 ].map(p => p))
 const last = recent.items.find(i => !hidden({title: i.track.name}))
 const list = d => d.items.map(track).filter(t => !hidden(t))
 const data = {
  lastPlayed: last ? {...track(last.track), playedAt: last.played_at} : null,
  topByRange: {short: list(short), medium: list(medium), long: list(long)},
 }
 const next = JSON.stringify(data)
 const prev = await readFile('music.json', 'utf8').catch(() => '')
 if (next !== prev) await writeFile('music.json', next)
 console.log('music.json', next === prev ? 'unchanged' : 'updated')
}

if (process.argv[2] !== '--seal') await main()
