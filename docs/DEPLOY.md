# Deploying standalone games off this site

arcade epic #41: several typing/arcade games live as single pages (or small
asset sets) inside this Jekyll repo, under `sethshoultes.com/<path>`. Each one
is being moved to its own subdomain on `hetzner-sites` — `<slug>.adventurebuildr.com`
— as a plain static site, off Jekyll and off this domain.

This covers the repo-side half only: build config and the shared deploy
script. The box side (nginx vhost, DNS, cert, first sync) is the arcade
lead's, per game.

## Shared deploy script

**One script for every game here**: `scripts/deploy-game.sh <slug> <source-path>`.
Do not write a second near-identical script for the next game — extend this
one's build step if a future game needs something this one doesn't (e.g. a
directory of assets instead of a single file).

```bash
scripts/deploy-game.sh typerunner typing-games/typerunner.html
```

- `slug` — short name. Becomes `build/<slug>/` locally and, by default, the
  CloudPanel domain, with the site user being the slug without its hyphens:
  `/home/<slug minus hyphens>/htdocs/<slug>.adventurebuildr.com` (e.g.
  `/home/aitypingstar/htdocs/ai-typing-star.adventurebuildr.com`). Override with
  `GAME_DEPLOY_PATH` for a game that differs. After the upload the script hands
  the webroot back to the owner of its `htdocs/` (the site user).
- `source-path` — path (relative to repo root) to the game's file or
  directory.

**Build step**: no Jekyll processing. A source file becomes
`build/<slug>/index.html`; a source directory is copied whole into
`build/<slug>/` (and must already contain its own `index.html`). `build/` is
gitignored — it's regenerated from `source-path` every run, never committed.

This dev has no ssh access and doesn't run this script itself; the arcade
lead does, after the box side (nginx vhost, DNS, cert, first sync) is ready.
Reads `$HOME/.config/dev-secrets/arcade/secrets.env` if present, same as
every other arcade game's deploy script.

## Per-game notes

### Typewrunner (arcade#44)

Source: `typing-games/typerunner.html`, one self-contained HTML file — inline
`<style>`, one inline `<script>` (game logic + WASD movement + Canvas
rendering), no `<link>`/`<img>`/external `src=` of any kind, no CDN. Confirmed
by grepping the file for `src=`, `href=`, `url(`, `fetch(`, `import` — zero
matches outside the one inline `<script>` tag itself. Game state (high
scores, settings) is `localStorage`, client-side only — nothing server-side
to replicate.

**No Jekyll front matter** — the file starts directly with `<!DOCTYPE html>`,
no `---` block, so Jekyll would have copied it byte-for-byte anyway; this
confirms it's safe to lift out and serve standalone with zero translation.

Build:

```bash
scripts/deploy-game.sh typerunner typing-games/typerunner.html
```

produces `build/typerunner/index.html`, and `build/typerunner/share.jpg` from
`typing-games/typerunner.share.jpg`: the picture a texted link shows
(arcade#421). A one-file game keeps that picture beside its page as
`<page>.share.jpg`; the script ships it as `share.jpg` when it is there.

Every deploy also writes `version.txt`, the commit it was made from, so each game's
live `/version.txt` says what is deployed. The script refuses, before it builds,
when anything under the game's source is uncommitted.

Target: `/home/typerunner/htdocs/typerunner.adventurebuildr.com` (CloudPanel
layout, given directly for arcade#44 — matches this script's default for
slug `typerunner`, no override needed).

### Typing Invaders (arcade#46)

Source: `typing-games/typinginvaders.html`, one self-contained HTML file —
inline `<style>`, one inline `<script>` (game logic + Canvas rendering).
Grepping the file for `src=`, `href=`, `url(`, `fetch(`, `import`, `cdn.`,
`https?://` returns **zero matches** — no external assets or CDN calls of
any kind, not even the file's own `<style>`/`<script>` tag attributes.
Two `localStorage` reads/writes for high-score state, client-side only.

**No Jekyll front matter** — confirmed via `od -c` on the first bytes: the
file starts directly with `<!DOCTYPE html>`, no `---` block.

Fixed: the source file was missing `<meta charset="UTF-8">` in `<head>`,
which rendered the HUD's "♥" lives indicator as "â™¥" mojibake. Added the
tag directly to `typing-games/typinginvaders.html` (typo-class, visible to
players) and re-verified.

Build — no script changes needed, same single-file path as Typewrunner:

```bash
scripts/deploy-game.sh typinginvaders typing-games/typinginvaders.html
```

produces `build/typinginvaders/index.html` — the whole servable root, one
file.

Local verification: served `build/typinginvaders/` from a local static
server and loaded it with headless Playwright (chromium) — zero console
errors, zero page errors. HUD (Score/Lives/Level/Active) rendered correctly,
including the fixed "♥♥♥" lives indicator (was "â™¥â™¥â™¥" before the charset
fix above; re-checked post-fix and confirmed clean).

Target: `/home/typinginvaders/htdocs/typing-invaders.adventurebuildr.com`.
Site-user `typinginvaders` has no hyphen but the domain
`typing-invaders.adventurebuildr.com` does. The script's default now drops the
hyphens for the site user, so the slug `typing-invaders` reaches it; the
explicit override below works too:

```bash
GAME_DEPLOY_PATH=/home/typinginvaders/htdocs/typing-invaders.adventurebuildr.com \
  scripts/deploy-game.sh typinginvaders typing-games/typinginvaders.html
```

### Word Runner (arcade#55)

Source: `typing-games/typing-game.html`, one self-contained HTML file —
inline `<style>`, one inline `<script>` (WASD player movement, timed word
spawns, DOM-rendered — no Canvas). Grepping the file for `src=`, `href=`,
`url(`, `fetch(`, `import`, `cdn.`, `https?://` finds exactly one match:
`<script src="https://cdn.tailwindcss.com"></script>` — a CDN dependency,
not a sibling-path one, so it's safe to lift out and serve standalone (the
CDN script keeps loading fine off any domain). No `localStorage` reads or
writes — no client-side state to replicate.

### AI Typing Star Game (arcade#56)

Not a duplicate of Word Runner (arcade#55), despite the filename pairing
(`typing-game-1.html` beside `typing-game.html`, the shape of a saved
variant elsewhere in this repo, e.g. `flappybird-1.html`/`flappybird.html`).
Read both files side by side: Canvas rendering here vs. Word Runner's DOM
overlay; player is a drawn star that moves directly in canvas coordinates
vs. Word Runner's floating circle positioned in the DOM; words are
`FloatingWord` instances that drift with their own physics and trigger by
proximity collision vs. Word Runner's fixed word list spawned on a random
timer; word theme is AI/ML terms (`GPT`, `BERT`, `LLM`, model/company
names) vs. Word Runner's general programming terms; scoring formula and
scale also differ. Genuinely a separate game — hosted as its own game, not
folded into Word Runner's manifest.

Source: `typing-games/typing-game-1.html`, one self-contained HTML file —
inline `<style>`, one inline `<script>` (Canvas rendering, WASD movement,
proximity-based word collision). Grepping the file for `src=`, `href=`,
`url(`, `fetch(`, `import`, `cdn.`, `https?://` finds exactly one match,
the same CDN dependency as Word Runner:
`<script src="https://cdn.tailwindcss.com"></script>` — not a sibling-path
dependency, safe to serve standalone. No `localStorage` reads or writes.

**No Jekyll front matter** — confirmed via `od -c` on the first bytes: the
file starts directly with `<!DOCTYPE html>`, no `---` block.

**Live in a second place**: this same game is also served at
`adventurebuildr.com/arcade/typing-game.html`, inside the WordPress site's
own `/arcade/` mini-game hub (`docs/INVENTORY.md` in the arcade repo records
that hub as an unrelated name collision with the arcade dashboard project).
That site is out of scope here (`CLAUDE.md`: "The WordPress site at
adventurebuildr.com stays as is") — noted for the arcade lead to decide
whether the WordPress copy is left alone, redirected, or removed once this
copy is live.

Build — no script changes needed, same single-file path as Typewrunner and
Typing Invaders:

```bash
scripts/deploy-game.sh word-runner typing-games/typing-game.html
```

produces `build/word-runner/index.html` — the whole servable root, one file.
Verified by replicating the script's build step directly (`build/` output
non-empty, 5009 bytes).

Local verification: served `build/word-runner/` from a local static server
and loaded it with headless Playwright (chromium) — zero console errors,
zero page errors.

Target: `/home/wordrunner/htdocs/word-runner.adventurebuildr.com` (the
nginx root; the site user has no hyphen), which the script's default gives
for slug `word-runner`.

Build — no script changes needed, same single-file path as the others:

```bash
scripts/deploy-game.sh ai-typing-star typing-games/typing-game-1.html
```

produces `build/ai-typing-star/index.html` — the whole servable root, one
file. Verified by replicating the script's build step directly (`build/`
output non-empty, 6952 bytes).

Local verification: served `build/ai-typing-star/` from a local static
server and loaded it with headless Playwright (chromium) — zero console
errors, zero page errors.

Target: `/home/aitypingstar/htdocs/ai-typing-star.adventurebuildr.com` (the
nginx root; the site user has no hyphen), which the script's default gives
for slug `ai-typing-star`.

### Banana Sling (arcade#288)

Seth's game (2026-11-11): one canvas shooting gallery. Source: `html5/banana-sling.html`, his file byte for byte (32,241
bytes), beside `html5/`'s Joust 1980. No Jekyll front matter (it starts with `<!doctype html>`), so Jekyll copies it as is.

What it loads and keeps:
- Its only external request is the Google Fonts stylesheet (Bagel Fat One, DM Sans).
- `localStorage` holds the best score and the chosen scene. Nothing is server-side.
- One `window.claude.hot` call is guarded (`window.claude&&…`) and does nothing outside claude.ai.

Build: no script changes needed, the same single-file path as the others.

```bash
GAME_DEPLOY_PATH=/home/bananasling/htdocs/banana-sling.adventurebuildr.com \
  scripts/deploy-game.sh banana-sling html5/banana-sling.html
```

This produces `build/banana-sling/index.html`. I replicated the build step, served it locally, and loaded it with
headless Playwright (Chromium, muted): HTTP 200, a 1280×800 canvas, the title card, and zero console or page errors.

Target: `/home/bananasling/htdocs/banana-sling.adventurebuildr.com`. The CloudPanel site user is `bananasling`, with no
hyphen; the script's default now gives that for the slug `banana-sling`, and the override above is the same path. Live at https://banana-sling.adventurebuildr.com (the lead's box setup, 2026-11-11).
