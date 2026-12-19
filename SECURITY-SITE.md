# Site security review (pages-release)

Scope: `index.html`, `assets/*`, built JS/CSS and matching sources in `../final/src` (`music.ts`, `telemetry.ts`, `pages.ts`, `style.css`). No commits, pushes, secrets, `.github/`, or Spotify scripts touched.

## Findings and changes

### 1. XSS / URL audit

- **Escaping:** `esc()` escapes `&`, `<`, `>`, `"` and every dynamic text/attribute is double-quoted, so titles/artists/`data-fb`/`aria-label` cannot break out. Numeric indices/classes are internal. No injection found in the escaping itself.
- **Real hole — URLs from Spotify data:** `t.url`, `lp.url`, `t.art` were only HTML-escaped, so a `javascript:` URL or arbitrary image host in `music.json` would pass through (`href="javascript:..."`, `src="http://evil/..."`).
  - Added `safeUrl()` requiring `https:` and exact host (`open.spotify.com` for links, `i.scdn.co` for art); invalid art falls back to the existing initials cover, invalid links render plain text.
  - Source: `src/music.ts:8,30,59,69,100-102` (plus `trackRow`/`shelfItem`). Built: `assets/music-FI_Pjne2.js` (helper `__u`, cover/trackRow/shelfItem/last-played blocks).
- **Real hole — PR URL from GitHub API:** `row.href = p.url` accepted any scheme/host from `item.html_url` (source dev path), and `publicPulls()` passed `html_url` through unvalidated.
  - Added `httpsUrl`/`githubUrl` requiring `https://github.com`; invalid URLs skip the row/PR.
  - Sources: `src/telemetry.ts:6,82`, `src/pages.ts:2,24`. Built: `assets/index-dL9-Szfe.js` (`publicPulls`, validates `html_url`; production static branch only writes counts, PR text uses `textContent`/`setText`).
- **No other sinks:** only `innerHTML` in the site is the music panel, now fed only escaped text + validated URLs. Telemetry PR titles use `setText` (`textContent`).

### 2. CSP (`index.html:5`)

- Removed `'unsafe-inline'` from `style-src` (now `style-src 'self'`). Moved the 8 tracecut `style="--w:..."` attributes into CSS `:nth-child` width rules (`index.html:71,73`; `assets/style-CZ3fPU_8.css`, source `src/style.css:202`). Moved music equaliser `--h`/`--d` inline styles into CSS `:nth-child` rules and dropped the unused `--i` shelf style (`src/music.ts:54,66`; built `assets/music-FI_Pjne2.js`; CSS in built/source). JS CSSOM style sets are allowed without `'unsafe-inline'` (verified: no violations).
- Removed unused `data:`/`blob:` from `img-src` (now `'self' https://i.scdn.co`), removed unused `blob:` from `worker-src`/`media-src` (now `'self'`; the AudioWorklet loads a same-origin URL), and tightened `base-uri` to `'none'`.
- Kept `script-src 'self' 'sha256-Du+OJKJSbdUgz5nrHeWWINvez6XKDDU/tyj/5c2uvwo='`; recomputed sha256 of the unchanged inline script and it matches.
- **Not added:** `require-trusted-types-for 'script'` — the music module assigns a template string to `panel.innerHTML`, so Trusted Types would break the music cards without a larger DOM refactor.

### 3. Links

- All `target="_blank"` links already had `rel="noopener"`; added `noreferrer` (`index.html:25` three profile links; generated Spotify links in `src/music.ts` and built `music-FI_Pjne2.js`).
- All external anchors are `https:`; only non-http href is the expected `mailto:aarushvnk@gmail.com`. No `http:` or `javascript:` anchors rendered.

### 4. Extras

- Added `.well-known/security.txt`: contact `mailto:aarushvnk@gmail.com`, `Expires: 2027-12-19T00:00:00.000Z`, `Preferred-Languages: en`.
- **Not added:** Permissions-Policy via meta — browsers do not honor `http-equiv="Permissions-Policy"`; it requires an HTTP header, which GitHub Pages cannot set. No working meta equivalent exists.

## Test

Served repo root with `python3 -m http.server 5493 --bind 127.0.0.1`; puppeteer-core (Chrome) desktop run, scrolled through sections, waited for music, clicked a slewbox key:

- Console messages: **0**; CSP violations: **0**; page errors: **0**; failed requests: **0**
- `#merged` = `55`, `#pr-projects` = `10`
- Images: 18 checked, **0 broken**; music covers: **18** (0 fallbacks)
- Canvases: **2** (`.dawn.is-canvas`, `.globe.is-canvas`)
- Tracecut computed widths preserved (`38/12/20/30%` before, `18/42/14/26%` after); eq bar heights `5/11/7/13px`
- All `target=_blank` links `rel="noopener noreferrer"`; 0 `http:`/`javascript:` links; `/.well-known/security.txt` -> 200 `text/plain`

Injected malicious `music.json` (interception): `<img onerror>`/`<svg onload>` rendered as text, `javascript:` links dropped, `http://`/evil-host art fell back, `window.__xss` stayed `null`, 0 scripts injected, 0 page errors.
