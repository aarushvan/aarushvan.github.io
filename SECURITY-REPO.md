# Security review: aarushvan/aarushvan.github.io

Read-only audit (no commits/pushes/workflows/settings changes; `spotify-token.enc` was not read and `scripts/spotify.mjs` was not executed).

## Findings (ranked)

### High
1. **Rotated token lost if the push fails.** Spotify can invalidate the old refresh token as soon as it rotates. The old workflow wrote the new encrypted token, then failed to push (e.g. a concurrent site commit or network error), stranding the only valid token on the ephemeral runner.
   - Fixed: retry push 5x with fetch/rebase (conflicts on generated files resolve to the freshly written token/data), and on final failure upload `spotify-token.enc` (ciphertext only) as a short-lived workflow artifact (`spotify.yml:37-60`).
   - Residual: if the artifact step itself fails the token is still lost; retrieve and commit the artifact promptly, then delete it. Long term, committing/pushing the token in its own step before fetching music is even safer.

### Medium
2. **Workflow-level `contents: write`.** Every step had write scope. Fixed: `permissions: {}` at workflow level, `contents: write` only on the `refresh` job (`spotify.yml:6,14-15`).
3. **`persist-credentials: true` left the token in `.git/config` for every later step.** Fixed: `persist-credentials: false`, push authenticates with a one-command `http.extraheader` built from `GITHUB_TOKEN` (never a token URL, never echoed, `spotify.yml:19,38-39`).
4. **`music.json` wrote unvalidated API data.** Titles/artists/albums had no type/length/control-char checks; malformed `artists`, `items`, `track`, or refresh responses crashed with unhelpful/raw errors; URLs were loosely matched.
   - Fixed (`spotify.mjs:12-14,42-75`): string/type checks, control-char stripping, length caps (title/artist/album 300, artist name 200), track URLs restricted to `https://open.spotify.com/track/<22 alnum>`, image URLs to `https://i.scdn.co/image/<20-64 lowercase hex>`, ISO timestamp validation, array length caps (10/20), 100 KB output cap, generic errors on malformed JSON/shapes (no response bodies logged).
5. **Non-atomic token write.** A crash/truncation could corrupt the only token. Fixed: write temp file (`0600`) then rename (`spotify.mjs:91-96`).
6. **No per-request timeout.** Hung fetches could hang until job timeout. Fixed: 20 s `AbortSignal.timeout` on both endpoints (`spotify.mjs:11,83,102`).

### Low / account & settings
7. **SHA pinning not enforced by repo settings** (`sha_pinning_required: false`), though both actions are pinned (`checkout` v4.2.2 and new `upload-artifact` v4.6.2, SHAs verified via `git ls-remote`).
8. **Secret scanning extras + Dependabot security updates disabled.**
9. **Custom domain `aarush.tech` not verified for GitHub Pages** (`protected_domain_state: null`, no TXT challenge record) — domain-takeover risk if the repo/account ever loses control of the domain config.
10. **No CAA record** for `aarush.tech` (cert is Let's Encrypt YR1; NS at Name.com).
11. **gh CLI token scopes broad:** `gist`, `read:org`, `repo`, `workflow` (classic OAuth token with write access to all repos and workflows).
12. **2FA/passkeys** cannot be verified via API; check manually.

## Crypto / logging review (no bugs found)
- AES-256-GCM with fresh random 12-byte IV per seal, 16-byte auth tag stored before ciphertext, key must be 32 bytes; added minimum blob length and decrypted-plaintext sanity checks (`spotify.mjs:24-40`). No IV reuse; auth tag verified by `decipher.final()`.
- Token/key/access-token never appear in logs or error messages; refresh token is only in the POST body (not URL); errors only include HTTP status or static messages.

## What changed
- `.github/workflows/spotify.yml`: job-scoped permissions, `persist-credentials: false`, env-passed `GITHUB_TOKEN`/`REPO`, `!cancelled()` commit step, robust push loop, artifact fallback; triggers remain schedule (`17 * * * *`) + manual `workflow_dispatch` (no inputs, write-access only — safe), concurrency group and 5-min timeout kept. No shell injection (no expression interpolation in `run`).
- `scripts/spotify.mjs`: validation, size caps, atomic token write, timeouts, safer error handling.
- Validated: `node --check scripts/spotify.mjs` OK; YAML parsed with Ruby Psych OK.

## Repo settings to change (run as coordinator; NOT run by reviewer)
Verified read-only: public repo, secret scanning + push protection enabled, Dependabot alerts enabled, Pages HTTPS enforced with approved cert, ruleset `protect main` active (blocks deletion + force-push, no bypass actors) — adequate. Actions allowed: GitHub-owned only, default workflow permissions read.

```sh
# 1. Require full SHA pinning for all actions
gh api -X PUT repos/aarushvan/aarushvan.github.io/actions/permissions \
  -F enabled=true -f allowed_actions=selected -F sha_pinning_required=true

# 2. Enable secret scanning non-provider patterns, validity checks, Dependabot security updates
gh api -X PATCH repos/aarushvan/aarushvan.github.io --input - <<'JSON'
{"security_and_analysis":{
  "secret_scanning_non_provider_patterns":{"status":"enabled"},
  "secret_scanning_validity_checks":{"status":"enabled"},
  "dependabot_security_updates":{"status":"enabled"}
}}
JSON

# 3. Enable Dependabot automated security fixes (GET showed enabled:false)
gh api -X PUT repos/aarushvan/aarushvan.github.io/automated-security-fixes

# 4. Optional: delete merged branches automatically
gh api -X PATCH repos/aarushvan/aarushvan.github.io -F delete_branch_on_merge=true
```

## Account-level actions for the owner
- **2FA/passkeys:** enable a passkey or security key plus TOTP and save recovery codes; review active sessions and SSH/GPG keys. (Not exposed via API — do in GitHub → Settings → Password and authentication.)
- **Verify `aarush.tech`:** GitHub → Settings → Pages → Verified domains → Add a domain → `aarush.tech`, then add the TXT record GitHub gives you at Name.com:
  `_github-pages-challenge-aarushvan.aarush.tech  TXT  <token-from-GitHub>`
  Verify with `dig +short TXT _github-pages-challenge-aarushvan.aarush.tech`; once verified, other accounts cannot claim the domain for Pages. Keep the repo's `CNAME`/Pages custom domain pointed at `aarush.tech`.
- **CAA DNS:** add at Name.com (issuer confirmed as Let's Encrypt):
  `aarush.tech.  CAA 0 issue "letsencrypt.org"`
  `aarush.tech.  CAA 0 issuewild "letsencrypt.org"`
  (optionally `0 iodef "mailto:<you>"`). Verify with `dig +short aarush.tech CAA`.
- **gh CLI token scope:** the local classical token (`gist`, `read:org`, `repo`, `workflow`) is far broader than needed. Prefer a fine-grained PAT scoped only to `aarushvan/aarushvan.github.io` (Metadata: read; Contents: read for auditing, or read/write only if pushing; Administration: write only when changing settings; Actions: read), or at minimum rotate it and drop `gist`/`workflow`. Revoke old sessions: GitHub → Settings → Applications → Authorized OAuth Apps.
