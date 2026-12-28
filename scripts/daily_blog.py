#!/usr/bin/env python3
"""Daily blog orchestrator.

One-shot pipeline:
  1. Pick first ready idea from data/post-ideas.md, OR generate one from recent commits when empty.
  2. Pick voice (rotation: prefer voices not used in last len(voices)-1 days).
  3. Draft post with `claude -p` (the signed-in Claude subscription) using the voice persona as system prompt + brief + last 3 posts as tone reference.
  4. Generate the image prompt, then the image: Higgsfield in the browser (herdos#4480), then OpenAI, then OpenRouter.
  5. Validate. On fail, write failure report and exit 1.
  6. On pass: stage, commit, push. Mark idea consumed. Update voice rotation.

No Anthropic API key is used anywhere: every word is written by `claude -p`, which needs the
Claude CLI signed in on this Mac. Run from launchd by scripts/daily-blog-run.sh.

ENV required:
  OPENAI_API_KEY and OPENROUTER_API_KEY (featured image only, after Higgsfield: OpenAI, then OpenRouter). Standard library only: no pip packages.
ENV optional:
  REPO_ROOT (default: cwd)
  DRY_RUN=1 (write files but skip git commit/push)

Exit codes:
  0 success
  1 hard failure (validator failed, API failed, etc.)
  2 nothing-to-do (e.g., post already exists for today)
"""
from __future__ import annotations

import base64
import json
import os
import re
import subprocess
import sys
import tempfile
from datetime import date, datetime, timedelta
from pathlib import Path

import urllib.error
import urllib.request

REPO_ROOT = Path(os.environ.get("REPO_ROOT", ".")).resolve()
POSTS_DIR = REPO_ROOT / "_posts"
IMAGES_DIR = REPO_ROOT / "blog" / "images"
DATA_DIR = REPO_ROOT / "data"
VOICES_DIR = REPO_ROOT / "scripts" / "voices"
IMAGES_JSON = REPO_ROOT / "images.json"
IDEAS_FILE = DATA_DIR / "post-ideas.md"
VOICES_FILE = DATA_DIR / "voices.json"
FAILURES_DIR = DATA_DIR / "failures"
VALIDATOR = REPO_ROOT / "scripts" / "validate_post.py"

DRY_RUN = os.environ.get("DRY_RUN") == "1"

CLAUDE_BIN = os.environ.get("CLAUDE_BIN", str(Path.home() / ".local" / "bin" / "claude"))
CLAUDE_MODEL = "claude-opus-5-5"
CLAUDE_TIMEOUT_S = 600
# herdos#4731: the signed-in Claude accounts the job may write with, in order, as CLAUDE_CONFIG_DIRs separated by
# spaces ("default" is the Mac's own login, with no CLAUDE_CONFIG_DIR). The run picks the first one that answers a
# one-word check, and moves to the next if one hits its limit mid-run. ops/daily-blog-run.sh sets the list.
CLAUDE_ACCOUNTS = os.environ.get("DAILY_BLOG_CLAUDE_ACCOUNTS", "default").split()
# Both wordings the CLI has used for an exhausted account (herdos's ops/mi-box/janitor.sh matches the same two).
LIMIT_RE = re.compile(r"hit your .{0,20}limit|usage limit reached", re.I)
ACCOUNTS: list[str] = []  # the accounts left to use; ACCOUNTS[0] writes every claude -p call

# The house style every generated word is written under. A missing file stops the run
# (fail visibly); there is no bare-prompt fallback. The per-post voice file
# (scripts/voices/<voice>.md) is added on top for the draft.
BRAND_RULES = Path(os.environ.get(
    "BRAND_RULES", str(Path.home() / "projects" / "herdos" / "docs" / "brand" / "write-for-a-human.md")))
SITE_STRATEGY = REPO_ROOT / "llms.txt"  # who Seth helps, the plans and prices, the key pages
IMAGE_MODEL = "gpt-image-2"  # gpt-image-1 now answers "model does not exist"
# When OpenAI fails (#347: its credit ran out), the same run makes the image here through OpenRouter.
# In order; the second only when the first answers with no image (media-3, #349).
FALLBACK_IMAGE_MODELS = ("google/gemini-nano-banana-2.1", "google/gemini-3.1-flash-image")
# First of all: Higgsfield's unlimited browser models, asked of the swu-browser pane by herdos's verified daily-blog
# request (herdos#4480), which waits 12 minutes before this job falls through. Its prompt must pass herdos's narrowing
# (letters, digits, space and . , ; : ' " ( ) - ! ? & only), so the style suffix below keeps to those.
HIGGSFIELD_REQUEST = Path.home() / "projects" / "herdos" / "ops" / "watchers" / "daily-blog-image-request.sh"
HIGGSFIELD_TIMEOUT_S = 900  # the request's own 720 s wait, plus its send and checks
IMAGE_MAX_WIDTH = 1536

# The fixed style suffix that gives every featured image the same pen-and-ink
# editorial illustration look — established in skills-as-sops, whats-on-the-desk,
# and the-recipe-that-wrote-itself. Only the conceptual subject varies per post.
IMAGE_STYLE_SUFFIX = (
    "Pen-and-ink editorial illustration, hand-drawn in the register of a vintage "
    "book illustration or a New Yorker spot drawing. Fine ink line work with "
    "crosshatched shading. Warm cream or sepia paper background, sometimes set "
    "within a softly crosshatched interior environment with a pool of warm light. "
    "Monochromatic palette: sepia ink, charcoal shadows, cream highlights. No "
    "saturated color. Literary, domestic, contemplative register. Single subject "
    "or small still-life, centered, simple composition. No humans, no text, no "
    "logos, no labels. The object carries the metaphor by itself."
)


# ----- idea selection -----------------------------------------------------------

IDEA_BLOCK_RE = re.compile(
    r"^##\s*Idea:\s*([a-z0-9-]+)\s*\n((?:[ \t]*\w+:\s*.*\n)+)",
    re.MULTILINE,
)


def parse_ideas(text: str) -> list[dict]:
    ideas = []
    for m in IDEA_BLOCK_RE.finditer(text):
        slug = m.group(1).strip()
        fields = {}
        for line in m.group(2).splitlines():
            if ":" in line:
                k, v = line.split(":", 1)
                fields[k.strip()] = v.strip()
        fields["slug"] = slug
        fields["_match_start"] = m.start()
        fields["_match_end"] = m.end()
        ideas.append(fields)
    return ideas


def pick_ready_idea(text: str) -> dict | None:
    for idea in parse_ideas(text):
        if idea.get("status") == "ready":
            return idea
    return None


def mark_idea_consumed(text: str, slug: str) -> str:
    pattern = re.compile(
        rf"(##\s*Idea:\s*{re.escape(slug)}\s*\n(?:[ \t]*\w+:\s*.*\n)+)",
        re.MULTILINE,
    )

    def replace(m: re.Match) -> str:
        block = m.group(1)
        return re.sub(r"status:\s*ready", "status: consumed", block, count=1)

    return pattern.sub(replace, text, count=1)


# ----- brain warehouse (the curated idea source) --------------------------------

# Read from the local ~/brain clone (BRAIN_DIR overrides it). The post-warehouse holds curated
# candidate ideas, each a markdown file with YAML frontmatter (slug, status,
# voice_candidates) and a `## Claim` thesis. The pipeline reads this in
# preference to generating a topic from commits — generation was the source of
# the "catalog loop": with an empty backlog it seeded on its own `Publish '...'`
# commits and proposed the same noun every day.
BRAIN_DIR = Path(os.environ.get("BRAIN_DIR", str(Path.home() / "brain"))).expanduser()
WAREHOUSE_DIR = BRAIN_DIR / "post-warehouse"


def _parse_frontmatter(text: str) -> dict:
    """Parse a leading `---` YAML-ish frontmatter block. Flat key: value only."""
    if not text.startswith("---"):
        return {}
    end = text.find("\n---", 3)
    if end == -1:
        return {}
    fields = {}
    for line in text[3:end].splitlines():
        if ":" in line and not line.lstrip().startswith("-"):
            k, v = line.split(":", 1)
            fields[k.strip()] = v.strip()
    return fields


def _section(text: str, heading: str) -> str:
    """Return the body of a `## <heading>` section, up to the next `##`."""
    m = re.search(rf"^##\s*{re.escape(heading)}\s*\n(.*?)(?=^##\s|\Z)",
                  text, re.MULTILINE | re.DOTALL)
    return m.group(1).strip() if m else ""


def pick_warehouse_idea() -> dict | None:
    """Pick the newest unposted `status: idea` candidate from the brain warehouse.

    "Unposted" is derived from _posts/ — if a post with the candidate's slug
    already exists, it's been used. This is idempotent and needs no write-back
    to the (read-only-from-CI) private brain repo: once published, the post file
    exists and the next run advances to the next candidate.
    """
    if not WAREHOUSE_DIR.is_dir():
        print(f"[info] no warehouse at {WAREHOUSE_DIR}")
        return None
    candidates = []
    for path in WAREHOUSE_DIR.glob("*.md"):
        try:
            text = path.read_text(encoding="utf-8")
        except Exception:
            continue
        fm = _parse_frontmatter(text)
        slug = fm.get("slug")
        if not slug or fm.get("status") != "idea":
            continue
        if list(POSTS_DIR.glob(f"*-{slug}.html")):
            continue  # already published
        claim = _section(text, "Claim")
        if not claim:
            continue
        notes_parts = [_section(text, "Material"), _section(text, "Possible angles / structures")]
        notes = "\n\n".join(p for p in notes_parts if p).strip()
        candidates.append({
            "slug": slug,
            "claim": claim,
            "notes": notes,
            "status": "warehouse",
            "_date": fm.get("date_added", ""),
        })
    if not candidates:
        return None
    # MANIFEST is sorted newest-first; honor that via date_added desc.
    candidates.sort(key=lambda c: c["_date"], reverse=True)
    return candidates[0]


# ----- voice rotation -----------------------------------------------------------

def pick_voice(voices_state: dict) -> str:
    voices = voices_state["voices"]
    history = voices_state.get("history", [])
    cooldown = max(1, len(voices) - 1)
    recent = {h["voice"] for h in history[-cooldown:]}
    candidates = [v for v in voices if v not in recent]
    if not candidates:
        candidates = voices
    return candidates[0]


def record_voice_use(voices_state: dict, voice: str, slug: str) -> dict:
    voices_state.setdefault("history", []).append({
        "voice": voice,
        "slug": slug,
        "date": date.today().isoformat(),
    })
    voices_state["history"] = voices_state["history"][-50:]
    return voices_state


# ----- claude -p / openai -------------------------------------------------------

# Seth, 2026-12-28 (#402): a post named two colleagues and the help desk they work in. In every text prompt, and once more
# at the end of the draft's, because the notes and the tone reference it is given can hold such names.
NO_NAMES = (
    "NEVER write the real name of anyone who works with Seth, first name or last, and NEVER the product name of a tool "
    "used inside the company, such as a help desk, a chat or a CRM. This holds even when the notes, the commits or an "
    "earlier post name them, and for the title, the subtitle and links too. Write \"Employee 1\" and \"Employee 2\", and "
    "say what the tool is: \"our email support tool\". Seth himself, public figures, the company's own products and the "
    "AI tools a post teaches may be named."
)


def house_style() -> str:
    """The brand rules and the site's own positioning, as a system-prompt block."""
    parts = []
    for label, path in (("BRAND RULES: write for a human", BRAND_RULES),
                        ("SITE POSITIONING: who Seth helps and what he offers (llms.txt)", SITE_STRATEGY)):
        if not path.is_file():
            raise RuntimeError(f"house style file missing: {path}")
        parts.append(f"## {label}\n\n{path.read_text(encoding='utf-8').strip()}")
    return ("Everything you write is held to this house style. The voice below it sets who is "
            "speaking; these set how, and who the writing serves.\n\n" + "\n\n".join(parts)
            + "\n\n## NAMES\n\n" + NO_NAMES)


def account_name(account: str) -> str:
    """The account's name for the log: its config dir's folder name, never anything read from inside it."""
    return account if account == "default" else Path(account).name


def _claude(account: str, prompt: str, system: str | None) -> tuple[bool, str]:
    """One plain-text `claude -p` call on one account: (ok, the text or why it failed).
    Tools, settings and session files are off so the call is a plain text completion."""
    cmd = [CLAUDE_BIN, "-p", "--model", CLAUDE_MODEL, "--tools", "", "--no-session-persistence",
           "--setting-sources", "", "--output-format", "text"]
    if system:
        cmd += ["--system-prompt", system]
    # An ANTHROPIC_* credential in the environment (secrets.env still exports a dead one) would win
    # over the subscription login, so the child never sees one.
    env = {k: v for k, v in os.environ.items() if not k.startswith("ANTHROPIC_") and k != "CLAUDE_CONFIG_DIR"}
    if account != "default":
        env["CLAUDE_CONFIG_DIR"] = account
    try:
        res = subprocess.run(cmd, input=prompt, capture_output=True, text=True, timeout=CLAUDE_TIMEOUT_S,
                             cwd=Path.home(), env=env)
    except subprocess.TimeoutExpired:
        return False, f"claude -p timed out after {CLAUDE_TIMEOUT_S}s"
    out = res.stdout.strip()
    if res.returncode != 0 or not out:
        # Both streams: the CLI can print a sign-in warning on one and the limit line on the other.
        why = " ".join(part for part in (res.stderr.strip(), out) if part)
        return False, f"claude -p failed ({res.returncode}): {why[:500]}"
    return True, out


def use_account(candidates: list[str]) -> None:
    """Set ACCOUNTS to start at the first candidate that answers a one-word check. If none answers this
    raises, naming each account and its reason, so the run fails (and emails) before it writes anything."""
    tried = []
    for i, account in enumerate(candidates):
        ok, why = _claude(account, "Reply with the single word OK.", None)
        if ok:
            ACCOUNTS[:] = candidates[i:]
            print(f"[info] claude account: {account_name(account)}")
            return
        tried.append(f"{account_name(account)}: {' '.join(why.split())[:200]}")
    ACCOUNTS[:] = []
    raise RuntimeError("no signed-in Claude account can write: " + "; ".join(tried or ["the list is empty"]))


def ask_claude(prompt: str, system: str | None = None) -> str:
    """Write text with `claude -p` on the signed-in subscription. No API key, and never a fallback to one:
    an account that hits its limit mid-run hands over to the next one on the list. Any other failure,
    or no account left, raises and the run reports the failure."""
    if not ACCOUNTS:
        use_account(CLAUDE_ACCOUNTS)
    while True:
        ok, out = _claude(ACCOUNTS[0], prompt, system)
        if ok:
            return out
        if not LIMIT_RE.search(out) or len(ACCOUNTS) < 2:
            raise RuntimeError(out)
        print(f"[info] claude account {account_name(ACCOUNTS[0])} hit its limit; trying the next one")
        use_account(ACCOUNTS[1:])


def post_json(url: str, key: str, payload: dict, timeout: int) -> dict:
    """POST JSON with a bearer key using only the standard library, so the Mac's Python needs no packages."""
    req = urllib.request.Request(
        url, data=json.dumps(payload).encode(), method="POST",
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json",
                 "User-Agent": "sethshoultes-daily-blog/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        # The status alone hides the cause: a 429 can be a rate limit or an empty credit
        # balance. The error code in the body says which (#347).
        try:
            err = json.loads(e.read()).get("error") or {}
        except (ValueError, AttributeError):
            err = {}
        raise RuntimeError(f"HTTP {e.code} {err.get('code') or err.get('type') or e.reason}: "
                           f"{(err.get('message') or '')[:300]}") from e


def recent_posts_context(n: int = 3) -> str:
    posts = sorted(POSTS_DIR.glob("*.html"))[-n:]
    chunks = []
    for p in posts:
        text = p.read_text(encoding="utf-8")[:2500]
        chunks.append(f"--- {p.name} ---\n{text}")
    return "\n\n".join(chunks)


def _post_meta(p: Path) -> dict | None:
    """Extract slug/title/subtitle for an existing post. None if filename invalid.

    `slug` here is the FILENAME slug — that's what Jekyll's `post.slug` resolves to
    for Liquid lookups like `where: "slug", rel.slug` in the related-reading layout.
    The frontmatter `slug:` field, if present, is a URL-permalink override only and
    does NOT change `post.slug`. Using the filename slug keeps related-reading
    references resolvable.
    """
    m = re.match(r"\d{4}-\d{2}-\d{2}-(.+)\.html$", p.name)
    if not m:
        return None
    text = p.read_text(encoding="utf-8")
    filename_slug = m.group(1)
    title_match = re.search(r'^title:\s*"?([^"\n]+?)"?\s*$', text, re.MULTILINE)
    sub_match = re.search(r'^subtitle:\s*"?([^"\n]+?)"?\s*$', text, re.MULTILINE)
    return {
        "slug": filename_slug,
        "title": title_match.group(1).strip() if title_match else filename_slug,
        "subtitle": sub_match.group(1).strip() if sub_match else "",
    }


def corpus_index(limit: int = 25) -> str:
    """Compact list of recent posts for the model to pick `related:` entries from.

    Format: `- <slug> | <title> — <subtitle>` per line.
    """
    posts = sorted(POSTS_DIR.glob("*.html"))[-limit:]
    lines = []
    for p in posts:
        meta = _post_meta(p)
        if not meta:
            continue
        line = f"- {meta['slug']} | {meta['title']}"
        if meta["subtitle"]:
            line += f" — {meta['subtitle']}"
        lines.append(line)
    return "\n".join(lines)


def publish_message(title: str, voice: str, image_by: str) -> str:
    """The publish commit's message. This repo is public and an idea's claim comes from private notes, so no word of it
    goes in here (#402)."""
    return f"Publish '{title}'\n\nVoice: {voice}\nImage: {image_by}\n"


def recent_commits(n: int = 15) -> str:
    """Recent commits, EXCLUDING the bot's own `Publish '...'` commits.

    Seeding idea-generation on publish commits is what created the "catalog
    loop": every published post became a commit, which became the seed for the
    next idea, which proposed the same noun. The fallback must look at
    engineering work, not its own publishing history — so pull a deeper window
    and drop the publish/auto-commit lines.
    """
    out = subprocess.run(
        ["git", "log", "-n80", "--pretty=format:%h %s"],
        cwd=REPO_ROOT, capture_output=True, text=True,
    )
    skip = re.compile(r"^\S+\s+(Publish '|Add Working Implementations|Add inline links|Add references)")
    kept = [ln for ln in out.stdout.strip().splitlines() if not skip.match(ln)]
    return "\n".join(kept[:n])


def recent_post_titles(n: int = 20) -> str:
    """Titles of the most recent posts — the diversity guard for idea-generation."""
    titles = []
    for p in sorted(POSTS_DIR.glob("*.html"))[-n:]:
        meta = _post_meta(p)
        if meta and meta.get("title"):
            titles.append(f"- {meta['title']}")
    return "\n".join(titles)


def generate_idea_from_repo() -> dict:
    """Last-resort idea generation when both the backlog and warehouse are empty.

    Seeds on real engineering commits (publish commits filtered out) and is
    given the recent post titles as an explicit do-not-repeat list, so it cannot
    re-enter the single-noun loop.
    """
    commits = recent_commits(20)
    avoid = recent_post_titles(20)
    text = ask_claude(
                "Recent engineering commits on this blog repo:\n\n"
                f"{commits}\n\n"
                "Recent post titles — do NOT propose a topic that overlaps with, restates, "
                "or is a variation on any of these. The new idea MUST introduce a distinct "
                "subject and a noun that does not already dominate this list:\n\n"
                f"{avoid}\n\n"
                "Propose ONE blog post idea grounded in this work. The blog is about AI "
                "agentic workflows, orchestration, prompting, hooks, memory — the small "
                "disciplines of working with machines that almost-understand. The idea "
                "must be specific, observed, and load-bearing — not a survey or a 'tips' piece. "
                "Reply in this exact format and nothing else:\n\n"
                "slug: <kebab-case-slug>\n"
                "claim: <one-sentence thesis the post must defend>\n"
                "notes: <2-3 sentences of context the writer needs>",
        system=house_style(),
    )
    fields = {}
    for line in text.splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            fields[k.strip()] = v.strip()
    if "slug" not in fields or "claim" not in fields:
        raise RuntimeError(f"idea generator returned malformed output:\n{text}")
    fields["status"] = "generated"
    return fields


def draft_post(idea: dict, voice: str, today: date) -> str:
    voice_path = VOICES_DIR / f"{voice}.md"
    if not voice_path.exists():
        raise RuntimeError(f"voice file not found: {voice_path}")
    system_prompt = voice_path.read_text(encoding="utf-8") + "\n\n" + house_style()

    tone_ref = recent_posts_context(3)
    available = corpus_index(25)

    user = (
        f"Today is {today.isoformat()}.\n\n"
        f"Slug: {idea['slug']}\n"
        f"Claim (the thesis the post must defend): {idea.get('claim', '')}\n"
        f"Notes: {idea.get('notes', '')}\n\n"
        "TONE REFERENCE — these are the three most recent posts on the blog. "
        "They establish the world the new post enters. Do not reference them by name "
        "unless your voice would naturally do so. They are here so you can match the "
        "register of the site.\n\n"
        f"{tone_ref}\n\n"
        "AVAILABLE POSTS for related-reading links — pick 2-3 that genuinely connect to your post's "
        "argument. Use the slug exactly as shown. Write a one-line note for each that names the "
        "actual connection — what the related post adds, contrasts with, or proves.\n\n"
        f"{available}\n\n"
        "Write the post now. Output ONLY the complete file contents, starting with the "
        "Jekyll frontmatter (---) and ending with the closing </p>. Use this exact frontmatter "
        "shape (fill in title, subtitle, and 2-3 related entries):\n\n"
        "---\n"
        f'title: "<your title>"\n'
        f'subtitle: "<one-sentence subtitle>"\n'
        f'date: {today.isoformat()}\n'
        "related:\n"
        '  - slug: <slug-from-list-above>\n'
        '    note: "<one-line description of the connection>"\n'
        '  - slug: <slug-from-list-above>\n'
        '    note: "<one-line description of the connection>"\n'
        "---\n\n"
        "Then a featured image tag in this exact form (the image will be generated to match):\n\n"
        f'<img src="/blog/images/{idea["slug"]}-featured.png" alt="<short alt text>" '
        'width="1536" height="1024" class="post-img post-img-lead" />\n\n'
        "Then your prose, every <p> opened and closed, every <h2> opened and closed.\n\n"
        "Then, AT THE END of the body — after the last paragraph of prose — add this closing block:\n\n"
        "<hr>\n\n"
        "[OPTIONAL references paragraph — INCLUDE IT if the post leans on any specific external "
        "resource (a public repo, a recipe page on this site, a brain learning, a runbook). "
        'Format: <p><em>References: ...</em></p> with hyperlinks. Examples:\n'
        '  • <p><em>References: the <a href=\\"/recipes/claude-code-brain-vault.html\\">brain '
        'vault recipe</a> and the example structure at '
        '<a href=\\"https://github.com/sethshoultes/building-with-ai-brain\\">building-with-ai-brain</a>.</em></p>\n'
        '  • <p><em>The brain learning behind this post is in the public skeleton at '
        '<a href=\\"https://github.com/sethshoultes/building-with-ai-brain/blob/main/learnings/'
        '<filename>.md\\"><filename>.md</a>.</em></p>\n'
        "If the post is purely conceptual and points at no specific external resource, omit "
        "this paragraph. Default to including it when in doubt — readers want the doorway.]\n\n"
        '<p class="post-bio"><em>{closing line}</em></p>\n\n'
        "The {closing line} is ONE of these two registers — pick whichever fits the post and your "
        "voice better, and vary across posts so the corpus does not flatten:\n\n"
        "REGISTER A — a brief literary aside about a writer or thinker whose work bears on the "
        "post's argument. One or two sentences. Specific. The figure should be real and the "
        "observation should land. Examples:\n"
        "  • \"Kurt Vonnegut wrote 14 novels and died before anyone told him the job was now to "
        "brief the machine. He would have found this funny and then noticed it wasn't.\"\n"
        "  • \"Orwell warned about words that do the thinking for us. The validator does no thinking. "
        "That is the whole point.\"\n\n"
        "REGISTER B — a short author bio with the standard link. Two sentences max:\n"
        "  • \"Seth Shoultes builds at <a href=\\\"https://garagedoorscience.com\\\">garagedoorscience.com</a> "
        "and writes here when the building produces something worth saying.\"\n\n"
        "Pick A or B based on what the post needs and your voice's instincts. Do not pick A and B together.\n\n"
        "CRITICAL: Every opening tag is exactly <tagname>. Never write <<tagname or <<tt or any "
        "doubled-prefix variant. The validator blocks the commit if you do.\n\n"
        f"NAMES: {NO_NAMES}\n\n"
        "Output the file. Nothing else."
    )

    return ask_claude(user, system=system_prompt)


# herdos#4480 (12-18): a subject that asked for "a tag reading OK" came back from two Google models with URGENT and
# OK lettered on the cubbies. The style suffix already says no text; the subject must never ask for any either.
NO_LETTERING_RULE = (
    "Never ask for lettering, words, numbers, labels, signs, tags or captions on anything, and never say what "
    "something reads or says: the image has no text. Paper, tags and screens stay blank; show meaning by shape, "
    "position and arrangement only."
)


def generate_image_prompt(idea: dict, post_text: str) -> str:
    """Ask Claude for a SUBJECT line; we append the fixed style suffix."""
    subject = ask_claude(
                "Read this blog post and propose a single physical-object SUBJECT for the "
                "featured image. The site's visual language is pen-and-ink editorial "
                "illustration — hand-drawn, crosshatched, sepia-on-cream, in the register of "
                "a vintage book illustration or a New Yorker spot drawing. The objects are "
                "domestic, writerly, craft-oriented: typewriters, desk lamps, notebooks, "
                "books, paper notes pinned to cork, hand tools, chess pieces, kitchen "
                "thermometers, gavels. Your job is ONLY to pick the metaphor object and "
                "describe its arrangement.\n\n"
                "Examples of past subjects (this site's actual house style):\n"
                "- 'A vintage typewriter on a desk with a sheet of paper rising out of it, "
                "the paper itself depicting a smaller typewriter — the recipe writing itself.'\n"
                "- 'A desk lamp casting a warm pool of light over an open notebook, with a "
                "few books and a chess piece scattered in the surrounding shadow.'\n"
                "- 'Two blank paper notes pinned to a softly crosshatched cork board, one "
                "curled at the corner, one folded in half, each held by a single brass pushpin.'\n\n"
                f"{NO_LETTERING_RULE}\n\n"
                f"Post claim: {idea.get('claim', '')}\n\n"
                f"Post text:\n\n{post_text[:3000]}\n\n"
                "Reply with ONE sentence describing the subject and arrangement. No preamble. "
                "No style words — those are added automatically."
    ).strip('"').strip("'")
    return f"{subject} {IMAGE_STYLE_SUFFIX}"


def _openai_image(prompt: str, out_path: Path) -> None:
    result = post_json(
        "https://api.openai.com/v1/images/generations", os.environ["OPENAI_API_KEY"],
        {"model": IMAGE_MODEL, "prompt": prompt, "size": "1536x1024", "quality": "high", "n": 1},
        timeout=300)
    out_path.write_bytes(base64.b64decode(result["data"][0]["b64_json"]))


def _openrouter_image(prompt: str, out_path: Path) -> str:
    """The same 3:2 frame through OpenRouter's chat endpoint, which returns the image as a data URL. A model that
    answers with no image hands over to the next one in FALLBACK_IMAGE_MODELS (media-3's design on #349).
    Returns the model that made it."""
    for model in FALLBACK_IMAGE_MODELS:
        result = post_json(
            "https://openrouter.ai/api/v1/chat/completions", os.environ["OPENROUTER_API_KEY"],
            {"model": model, "modalities": ["image", "text"], "image_config": {"aspect_ratio": "3:2"},
             "messages": [{"role": "user", "content": prompt}]},
            timeout=300)
        images = (result.get("choices") or [{}])[0].get("message", {}).get("images") or []
        if images:
            out_path.write_bytes(base64.b64decode(images[0]["image_url"]["url"].split(",", 1)[1]))
            return model
        print(f"[warn] OpenRouter {model} returned no image: {json.dumps(result)[:300]}")
    raise RuntimeError(f"no image in the reply from {', '.join(FALLBACK_IMAGE_MODELS)}")


def _shrink(src: Path, dst: Path) -> None:
    """Higgsfield returns 2496x1664 (6.7 MB); the post needs no more than OpenAI's 1536 wide."""
    subprocess.run(["sips", "-s", "format", "png", "--resampleWidth", str(IMAGE_MAX_WIDTH), str(src), "--out", str(dst)],
                   check=True, capture_output=True, timeout=120)
    if not dst.is_file() or dst.stat().st_size == 0:
        raise RuntimeError("the shrunk image is empty")


def _higgsfield_image(prompt: str, out_path: Path) -> None:
    """Ask the browser pane for one Higgsfield image through herdos's verified daily-blog request (herdos#4480): it
    sends the fixed template to swu-browser and waits up to 12 minutes. Exit 0 prints the image path; anything else
    raises with the exit code first (only that code goes into the public commit, the reason stays in the log)."""
    if not HIGGSFIELD_REQUEST.is_file():
        raise RuntimeError(f"exit 127: {HIGGSFIELD_REQUEST} not found")
    job = re.sub(r"[^A-Za-z0-9-]", "-", f"{out_path.stem[:40]}-{datetime.now().strftime('%H%M%S')}")[:64]
    with tempfile.NamedTemporaryFile("w", suffix=".txt", encoding="utf-8") as pf:
        pf.write(prompt + "\n"); pf.flush()
        res = subprocess.run(["/bin/bash", str(HIGGSFIELD_REQUEST), pf.name, job],
                             capture_output=True, text=True, timeout=HIGGSFIELD_TIMEOUT_S)
    if res.returncode != 0:
        why = (res.stderr.strip().splitlines() or ["no reason given"])[-1]
        raise RuntimeError(f"exit {res.returncode}: {why[:300]}")
    _shrink(Path(res.stdout.strip().splitlines()[-1]), out_path)


def generate_image(prompt: str, out_path: Path) -> str:
    """Seth's order (#349): Higgsfield's unlimited models in the browser first, then OpenAI, then OpenRouter. Each
    failure falls through to the next in the same run. Returns which provider made the image and why the ones before
    it did not; all failing raises with every reason. The returned string goes into the public publish commit, so it
    keeps only each failure's code (e.g. "exit 3", "HTTP 429 credit_balance_exhausted"); the full reasons stay in the
    local log."""
    def code(e: Exception) -> str:
        return str(e).split(":", 1)[0][:80]

    failed = []
    try:
        _higgsfield_image(prompt, out_path)
        return "Higgsfield (browser, unlimited)"
    except Exception as e:
        print(f"[warn] Higgsfield image failed ({e}); trying OpenAI")
        failed.append(("Higgsfield", e))
    try:
        _openai_image(prompt, out_path)
        by = f"OpenAI {IMAGE_MODEL}"
    except Exception as e:
        print(f"[warn] OpenAI image failed ({e}); trying OpenRouter")
        failed.append(("OpenAI", e))
        try:
            by = f"OpenRouter {_openrouter_image(prompt, out_path)}"
        except Exception as last:
            failed.append(("OpenRouter", last))
            raise RuntimeError(" | ".join(f"{name}: {err}" for name, err in failed)) from last
    return f"{by} ({', '.join(f'{name} failed: {code(err)}' for name, err in failed)})"


# ----- failure reporting --------------------------------------------------------

def report_failure(stage: str, summary: str, details: str = "") -> None:
    print(f"[fail] {stage}: {summary}\n{details}", file=sys.stderr)
    today_str = date.today().isoformat()
    FAILURES_DIR.mkdir(parents=True, exist_ok=True)
    failure_path = FAILURES_DIR / f"{today_str}.md"
    failure_path.write_text(
        f"# Daily blog failure — {today_str}\n\n"
        f"**Stage:** {stage}\n\n"
        f"**Summary:** {summary}\n\n"
        f"## Details\n\n```\n{details}\n```\n",
        encoding="utf-8",
    )

    # Open GitHub issue
    try:
        subprocess.run(
            ["gh", "issue", "create",
             "--title", f"Daily blog failed {today_str}: {summary[:60]}",
             "--body", failure_path.read_text(encoding="utf-8"),
             "--label", "daily-blog"],
            cwd=REPO_ROOT, check=False, capture_output=True, text=True,
        )
    except Exception as e:
        print(f"[warn] could not open gh issue: {e}", file=sys.stderr)

    # Send Resend email
    resend_key = os.environ.get("RESEND_API_KEY")
    notify_to = os.environ.get("NOTIFY_EMAIL", "seth@caseproof.com")
    notify_from = os.environ.get("NOTIFY_FROM", "noreply@sethshoultes.com")
    if resend_key:
        try:
            post_json(
                "https://api.resend.com/emails", resend_key,
                {
                    "from": notify_from,
                    "to": [notify_to],
                    "subject": f"Daily blog failed {today_str}",
                    "text": f"Stage: {stage}\n\nSummary: {summary}\n\nDetails:\n{details}",
                },
                timeout=15,
            )
        except Exception as e:
            print(f"[warn] could not send Resend email: {e}", file=sys.stderr)


# ----- main ---------------------------------------------------------------------

def main() -> int:
    force_date = os.environ.get("FORCE_DATE", "").strip()
    if force_date:
        today = date.fromisoformat(force_date)
        print(f"[info] FORCE_DATE={force_date} (overriding today)")
    else:
        today = date.today()

    force_publish = os.environ.get("FORCE_PUBLISH", "").strip().lower() in ("1", "true", "yes")
    if force_publish:
        print("[info] FORCE_PUBLISH=1 (bypassing safety checks)")

    # 0. Don't double-post (unless FORCE_PUBLISH overrides).
    if not force_publish:
        existing_today = list(POSTS_DIR.glob(f"{today.isoformat()}-*.html"))
        if existing_today:
            print(f"[skip] post for {today} already exists: {existing_today[0].name}. "
                  f"Set FORCE_PUBLISH=1 to override.")
            return 2

    # 0b. herdos#4731: pick a signed-in Claude account that can write, before any work.
    try:
        use_account(CLAUDE_ACCOUNTS)
    except Exception as e:
        report_failure("claude-account", "no signed-in Claude account can write", str(e))
        return 1

    # 1. Pick idea. Priority: curated in-repo backlog -> brain warehouse ->
    # last-resort generation. The warehouse is the primary source; generation
    # exists only so a totally-empty backlog can't wedge the pipeline, and it is
    # now guarded against the single-noun loop that produced the catalog posts.
    ideas_text = IDEAS_FILE.read_text(encoding="utf-8") if IDEAS_FILE.exists() else ""
    idea = pick_ready_idea(ideas_text) if ideas_text else None
    idea_was_generated = False
    if idea is None:
        idea = pick_warehouse_idea()
        if idea is not None:
            print(f"[info] idea from brain warehouse: {idea['slug']}")
    if idea is None:
        print("[info] backlog and warehouse empty, generating from recent commits")
        try:
            idea = generate_idea_from_repo()
            idea_was_generated = True
        except Exception as e:
            report_failure("idea-generation", "Could not generate idea from commits", str(e))
            return 1

    slug = idea["slug"]
    print(f"[info] idea: {slug}")

    # Guard against slug collision
    if list(POSTS_DIR.glob(f"*-{slug}.html")):
        report_failure("slug-collision", f"Slug '{slug}' already used in _posts/", "")
        return 1

    # 2. Pick voice
    voices_state = json.loads(VOICES_FILE.read_text(encoding="utf-8"))
    voice = pick_voice(voices_state)
    print(f"[info] voice: {voice}")

    # 3. Draft post
    try:
        post_text = draft_post(idea, voice, today)
    except Exception as e:
        report_failure("draft", "claude -p failed during draft", repr(e))
        return 1

    post_path = POSTS_DIR / f"{today.isoformat()}-{slug}.html"
    post_path.write_text(post_text, encoding="utf-8")
    print(f"[info] wrote {post_path.name}")

    # 4. Generate image prompt + image
    try:
        img_prompt = generate_image_prompt(idea, post_text)
    except Exception as e:
        report_failure("image-prompt", "claude -p failed during image prompt", repr(e))
        return 1
    print(f"[info] image prompt: {img_prompt[:120]}...")

    # The drafting model invented its own alt text based on what it imagined the
    # image would be. Replace it with one derived from the actual image subject so
    # alt and image agree. Subject is the first sentence of the prompt (before
    # IMAGE_STYLE_SUFFIX, which is suffix-appended verbatim).
    subject_alt = img_prompt
    if IMAGE_STYLE_SUFFIX in subject_alt:
        subject_alt = subject_alt.split(IMAGE_STYLE_SUFFIX, 1)[0].strip()
    # Strip trailing punctuation, escape quotes for HTML attribute
    subject_alt = subject_alt.rstrip(".").replace('"', "&quot;")
    new_post_text, n_subs = re.subn(
        rf'(<img[^>]+src="/blog/images/{re.escape(slug)}-featured\.png"[^>]*\salt=")[^"]*(")',
        rf'\g<1>{subject_alt}\g<2>',
        post_text,
        count=1,
    )
    if n_subs == 1:
        post_text = new_post_text
        post_path.write_text(post_text, encoding="utf-8")
        print("[info] alt text rewritten to match generated image")
    else:
        print("[warn] could not locate <img alt> for rewrite — leaving as drafted")

    image_path = IMAGES_DIR / f"{slug}-featured.png"
    try:
        image_by = generate_image(img_prompt, image_path)
    except Exception as e:
        report_failure("image-generate", "Image generation failed on OpenAI and the OpenRouter fallback", str(e))
        return 1
    print(f"[info] wrote {image_path.name} with {image_by}")
    # A WebP twin keeps the lead image light (the post layout serves it when it exists); best-effort, the PNG still works.
    try:
        subprocess.run(["cwebp", "-quiet", "-q", "80", "-resize", "1200", "0", str(image_path), "-o", str(image_path.with_suffix(".webp"))], check=True, timeout=60)
        wrapped = re.sub(
            rf'(<img[^>]+src="/blog/images/{re.escape(slug)}-featured\.png"[^>]*>)',
            rf'<picture><source srcset="/blog/images/{slug}-featured.webp" type="image/webp">\1</picture>',
            post_path.read_text(encoding="utf-8"), count=1,
        )
        post_path.write_text(wrapped, encoding="utf-8")
    except Exception as e:
        print(f"[warn] no WebP twin for {image_path.name}: {e}")

    # Update images.json
    try:
        images_arr = json.loads(IMAGES_JSON.read_text(encoding="utf-8")) if IMAGES_JSON.exists() else []
    except json.JSONDecodeError:
        images_arr = []
    if not any(item.get("slug") == slug for item in images_arr):
        images_arr.append({"slug": slug, "prompt": img_prompt})
        IMAGES_JSON.write_text(json.dumps(images_arr, indent=2) + "\n", encoding="utf-8")

    # 4b. Add inline contextual links from the reference catalog (best-effort).
    # If anything goes wrong here we log and continue — inline-linking is a
    # quality enhancement, not a publish-blocker.
    try:
        sub = subprocess.run(
            [sys.executable, str(REPO_ROOT / "scripts" / "add_inline_links.py"), slug],
            capture_output=True, text=True, timeout=120, cwd=REPO_ROOT,
        )
        if sub.returncode == 0:
            print(sub.stdout.strip())
        else:
            print(f"[warn] add_inline_links exited {sub.returncode}: {sub.stderr.strip()}")
    except Exception as e:
        print(f"[warn] add_inline_links failed: {e}")

    # Re-read post text since add_inline_links may have modified it
    post_text = post_path.read_text(encoding="utf-8")

    # 5. Validate
    res = subprocess.run(
        [sys.executable, str(VALIDATOR), str(post_path), "--repo-root", str(REPO_ROOT)],
        capture_output=True, text=True,
    )
    print(res.stdout)
    if res.returncode != 0:
        report_failure("validate", "Validator rejected the draft", res.stdout + "\n" + res.stderr)
        return 1

    # Update post-ideas.md (if we used a backlog idea)
    if not idea_was_generated and ideas_text:
        new_text = mark_idea_consumed(ideas_text, slug)
        IDEAS_FILE.write_text(new_text, encoding="utf-8")

    # Update voice rotation
    voices_state = record_voice_use(voices_state, voice, slug)
    VOICES_FILE.write_text(json.dumps(voices_state, indent=2) + "\n", encoding="utf-8")

    # 6. Commit + push
    if DRY_RUN:
        print("[dry-run] skipping git commit/push")
        return 0

    title = ""
    fm_match = re.search(r'^title:\s*"([^"]+)"', post_text, re.MULTILINE)
    if fm_match:
        title = fm_match.group(1)
    commit_msg = publish_message(title or slug, voice, image_by)

    paths = [str(post_path), str(image_path), str(IMAGES_JSON), str(VOICES_FILE)]
    webp_path = image_path.with_suffix(".webp")
    if webp_path.exists():
        paths.append(str(webp_path))
    if not idea_was_generated:
        paths.append(str(IDEAS_FILE))

    subprocess.run(["git", "add"] + paths, cwd=REPO_ROOT, check=True)

    git_user = os.environ.get("GIT_AUTHOR_NAME", "Seth")
    git_email = os.environ.get("GIT_AUTHOR_EMAIL", "seth@smartwebutah.com")
    env = {**os.environ,
           "GIT_AUTHOR_NAME": git_user, "GIT_AUTHOR_EMAIL": git_email,
           "GIT_COMMITTER_NAME": git_user, "GIT_COMMITTER_EMAIL": git_email}
    subprocess.run(["git", "commit", "-m", commit_msg], cwd=REPO_ROOT, check=True, env=env)
    subprocess.run(["git", "push", "origin", "HEAD:main"], cwd=REPO_ROOT, check=True, env=env)

    print(f"[done] published {post_path.name} in voice {voice}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        report_failure("uncaught", f"{type(e).__name__}: {e}", repr(e))
        raise
