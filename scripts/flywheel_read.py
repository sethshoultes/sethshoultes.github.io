#!/usr/bin/env python3
"""The content flywheel's weekly "what worked" read (sethshoultes/ai-with-me-dev#383).

Once a week, before Tuesday's post:
  1. Read each blog post's page loads and visits for the last 7 days (and the 7 before) from Cloudflare Web Analytics,
     plus where readers came from. The query is Foo's (superintelligentfoo report/sources/cfwa.py,
     rumPageloadEventsAdaptiveGroups by site tag), grouped by path.
  2. Write one note to the brain: <BRAIN_DIR>/flywheel/<date>.md, the week's numbers per post.
  3. For the week's top posts that have no follow-up yet, ask `claude -p` (the daily blog's own account picker and
     ask_claude, no API key) for one follow-up idea each, and add it to the post warehouse as `status: idea` with
     `source: flywheel` and `predecessor: <post>`. The daily blog takes the newest warehouse idea, so the next post
     comes from what readers did.

  4. Write the same week to AI With Me memory through ai-with-me-dev's bin/flywheel.py: `worked` for the top posts and
     `idea add` for each idea added in step 3. A memory failure is a [warn] and never changes the exit code.

ENV: CLOUDFLARE_ANALYTICS_API_TOKEN (read only here, never printed). BRAIN_DIR, REPO_ROOT as in daily_blog.py.
FLYWHEEL_TOP (default 2): how many follow-up ideas a week. DRY_RUN=1 writes nothing.
FLYWHEEL_MEMORY_POSTS (default 5): how many top posts go to memory. AIWM_REPO (default ~/projects/ai-with-me-dev): the
clone whose origin/main flywheel.py runs, unpacked fresh each time. FLYWHEEL_PY: a CLI to use instead (tests).
flywheel.py handles its own sign-in.
Exit 0 on success, 1 when the numbers could not be read (nothing is written then).
"""
from __future__ import annotations

import io
import json
import os
import re
import subprocess
import sys
import tarfile
import tempfile
import urllib.error
import urllib.request
from datetime import date, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import daily_blog as db  # noqa: E402  (the account picker, ask_claude, the warehouse and post helpers)

SITE_TAG = "168d560207814a86aaf3ad30f6cd2d61"  # sethshoultes.com's Cloudflare Web Analytics site tag (public)
GRAPHQL = "https://api.cloudflare.com/client/v4/graphql"
TOKEN_ENV = "CLOUDFLARE_ANALYTICS_API_TOKEN"
FLYWHEEL_DIR = db.BRAIN_DIR / "flywheel"
TOP = int(os.environ.get("FLYWHEEL_TOP", "2"))
DRY_RUN = os.environ.get("DRY_RUN") == "1"
MEMORY_POSTS = int(os.environ.get("FLYWHEEL_MEMORY_POSTS", "5"))
SITE_URL = "https://sethshoultes.com"
SLUG_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
QUERY = ("query($a:String!,$t:String!,$s:Time!,$e:Time!){viewer{accounts(filter:{accountTag:$a}){"
         "paths:rumPageloadEventsAdaptiveGroups(filter:{siteTag:$t,datetime_geq:$s,datetime_lt:$e},limit:200,"
         "orderBy:[count_DESC]){count sum{visits} dimensions{requestPath}} "
         "refs:rumPageloadEventsAdaptiveGroups(filter:{siteTag:$t,datetime_geq:$s,datetime_lt:$e},limit:8,"
         "orderBy:[count_DESC]){count dimensions{refererHost}}}}}")


def _call(url: str, token: str, payload: dict | None = None) -> dict:
    req = urllib.request.Request(url, data=json.dumps(payload).encode() if payload else None,
                                 method="POST" if payload else "GET",
                                 headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json",
                                          "User-Agent": "sethshoultes-flywheel/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"Cloudflare HTTP {e.code}") from e  # never the header or the token


def read_week(token: str, start: date, end: date) -> dict:
    """{path: (loads, visits)} and the top referrer hosts for [start, end), from the account that holds the tag."""
    accounts = [a["id"] for a in _call("https://api.cloudflare.com/client/v4/accounts?per_page=50", token).get("result", [])]
    for account in accounts:
        r = _call(GRAPHQL, token, {"query": QUERY, "variables": {
            "a": account, "t": SITE_TAG, "s": f"{start}T00:00:00Z", "e": f"{end}T00:00:00Z"}})
        if r.get("errors"):
            continue
        acc = (r.get("data") or {}).get("viewer", {}).get("accounts") or []
        if acc and acc[0]["paths"]:
            paths = {row["dimensions"]["requestPath"]: (row["count"], row["sum"]["visits"]) for row in acc[0]["paths"]}
            refs = [(row["dimensions"]["refererHost"] or "(direct)", row["count"]) for row in acc[0]["refs"]]
            return {"paths": paths, "refs": refs}
    raise RuntimeError("no Cloudflare account this token can read holds sethshoultes.com's analytics for that week")


def post_for(path: str) -> Path | None:
    m = re.fullmatch(r"/blog/([a-z0-9-]+)/?", path)
    if not m:
        return None
    hits = sorted(db.POSTS_DIR.glob(f"*-{m.group(1)}.html"))
    return hits[-1] if hits else None


def followed_up() -> set[str]:
    """Posts that already have a flywheel follow-up in the warehouse, as `predecessor`."""
    done = set()
    for f in db.WAREHOUSE_DIR.glob("*.md"):
        fm = db._parse_frontmatter(f.read_text(encoding="utf-8"))
        if fm.get("source") == "flywheel" and fm.get("predecessor"):
            done.add(fm["predecessor"])
    return done


def idea_for(post: Path, loads: int, visits: int) -> dict:
    """One follow-up idea from the post's own text, as JSON: slug, title, claim, material, angles."""
    text = post.read_text(encoding="utf-8")[:6000]
    out = db.ask_claude(
        "This post was one of the most read on the site this week "
        f"({visits} visits, {loads} page loads). Propose ONE follow-up post: the question a reader who finished it "
        "would ask next. Use only what the post itself says as material: no fact, number or name from memory. "
        "Reply with only this JSON: {\"slug\": \"kebab-case, 6 words or fewer\", \"title\": \"a sentence a person "
        "would say\", \"claim\": \"one sentence the follow-up argues\", \"material\": [\"facts from the post, "
        "one per item\"], \"angles\": [\"two ways to structure it\"]}\n\n--- the post ---\n" + text)
    m = re.search(r"\{.*\}", out, re.S)
    idea = json.loads(m.group(0)) if m else {}
    if not (isinstance(idea.get("slug"), str) and SLUG_RE.match(idea["slug"]) and len(idea["slug"]) <= 80
            and isinstance(idea.get("claim"), str) and idea["claim"].strip()):
        raise RuntimeError(f"claude -p gave no usable idea for {post.name}")
    return idea


def warehouse_file(idea: dict, predecessor: str, today: date) -> str:
    bullets = lambda xs: "\n".join(f"- {x}" for x in xs if isinstance(x, str) and x.strip()) or "-"
    angles = "\n".join(f"{i}. {a}" for i, a in enumerate((x for x in idea.get("angles") or [] if isinstance(x, str)), 1))
    return (f"---\nslug: {idea['slug']}\nstatus: idea\ndate_added: {today}\nvoice_candidates: [seth]\n"
            f"source: flywheel\npredecessor: {predecessor}\nrelated_posts: [{predecessor}]\n---\n\n"
            f"# {idea.get('title') or idea['slug']}\n\n## Claim\n\n{idea['claim'].strip()}\n\n"
            f"## Why this is post material\n\nA follow-up to /blog/{predecessor}, one of the most read posts the week of "
            f"{today} (ai-with-me-dev#383).\n\n## Material\n\n{bullets(idea.get('material') or [])}\n\n"
            f"## Possible angles / structures\n\n{angles or '1. Answer the question the first post leaves open.'}\n")


def merged_cli(tmp: Path) -> Path | None:
    """ai-with-me-dev's flywheel.py and aiwm_client.py as merged on its origin/main, unpacked into `tmp`, so the run uses
    what is merged without touching the clone's checkout (Seth's clone sits on whatever it was last on). A failed fetch
    falls back to the origin/main already fetched. None, with a [warn], when there is no such clone or file."""
    repo = Path(os.environ.get("AIWM_REPO", "~/projects/ai-with-me-dev")).expanduser()
    try:
        subprocess.run(["git", "-C", str(repo), "fetch", "-q", "origin", "main"], capture_output=True, timeout=60)
        r = subprocess.run(["git", "-C", str(repo), "archive", "origin/main", "bin/flywheel.py", "bin/aiwm_client.py"],
                           capture_output=True, timeout=60)
        if r.returncode != 0:
            raise RuntimeError((r.stderr.decode("utf-8", "replace").strip().splitlines() or [f"exit {r.returncode}"])[0])
        with tarfile.open(fileobj=io.BytesIO(r.stdout)) as tar:
            tar.extractall(tmp, filter="data")
    except (OSError, subprocess.TimeoutExpired, tarfile.TarError, RuntimeError, TypeError) as e:  # TypeError: a Python before 3.12 has no extraction filter
        print(f"[warn] flywheel: no flywheel.py from {repo} origin/main ({e}); memory skipped")
        return None
    return tmp / "bin" / "flywheel.py"


def write_memory(rows: list, ideas: list, today: date) -> tuple[int, int]:
    """Write the week to AI With Me memory through flywheel.py: (saved, queued); never raises. A call counts as saved only
    when flywheel.py says exactly "saved"; "queued, not saved yet" (the service holds it for Seth's computer) is counted
    apart and warned about, since recall won't find it until it lands. Values go as --name=value and the idea after
    "--", so text that starts with a dash is never read as an option. A rerun the same week saves each post's note again;
    the job runs once a Tuesday."""
    with tempfile.TemporaryDirectory() as tmp:
        cli = Path(os.environ["FLYWHEEL_PY"]).expanduser() if os.environ.get("FLYWHEEL_PY") else merged_cli(Path(tmp))
        if cli is None:
            return 0, 0
        if not cli.is_file():
            print(f"[warn] flywheel: no {cli}; memory skipped")
            return 0, 0
        calls = []
        for visits, _loads, _prev, _slug, post, path in rows[:MEMORY_POSTS]:
            calls.append(["worked", SITE_URL + path, f"--title={db._post_meta(post)['title']}", f"--views={visits}"])
        for slug, idea in ideas:
            calls.append(["idea", "add", f"--why=a follow-up to /blog/{slug}, one of the most read posts the week of {today}",
                          f"--from={SITE_URL}/blog/{slug}/", "--", idea.get("title") or idea["slug"]])
        saved = queued = 0
        for args in calls:
            what = " ".join(args[:2]) if args[0] == "idea" else args[0]
            try:
                r = subprocess.run([sys.executable, str(cli), *args], capture_output=True, text=True, timeout=60)
            except (subprocess.TimeoutExpired, OSError) as e:
                print(f"[warn] flywheel: memory {what}: {type(e).__name__}")
                continue
            if r.returncode != 0:
                print(f"[warn] flywheel: memory {what}: {(r.stderr.strip().splitlines() or [f'exit {r.returncode}'])[0]}")
                continue
            said = r.stdout.strip().splitlines()
            if said == ["saved"]:
                saved += 1
            elif said and said[0].startswith("queued"):
                queued += 1
                print(f"[warn] flywheel: memory {what}: {said[0]}")
            else:
                print(f"[warn] flywheel: memory {what}: unexpected answer {said[:1]}")
        return saved, queued


def main() -> int:
    token = os.environ.get(TOKEN_ENV)
    if not token:
        print(f"[fail] flywheel: no {TOKEN_ENV}", file=sys.stderr)
        return 1
    today = date.today()
    try:
        week = read_week(token, today - timedelta(days=7), today)
    except Exception as e:  # nothing is written when the numbers can't be read
        print(f"[fail] flywheel: {e}", file=sys.stderr)
        return 1
    try:
        before = read_week(token, today - timedelta(days=14), today - timedelta(days=7))
    except Exception:  # a quiet week before is shown as 0, never a reason to stop
        before = {"paths": {}, "refs": []}

    rows = []
    for path, (loads, visits) in week["paths"].items():
        post = post_for(path)
        if post:
            prev = before["paths"].get(path, (0, 0))[1]
            rows.append((visits, loads, prev, db._post_meta(post)["slug"], post, path))
    rows.sort(key=lambda r: (-r[0], -r[1]))
    total = sum(r[0] for r in rows)

    ideas, done = [], followed_up()
    for visits, loads, _, slug, post, _path in rows:
        if len(ideas) >= TOP:
            break
        if slug in done:
            continue
        try:
            idea = idea_for(post, loads, visits)
        except Exception as e:
            print(f"[warn] flywheel: no idea for {slug}: {e}", file=sys.stderr)
            continue
        if (db.WAREHOUSE_DIR / f"{idea['slug']}.md").exists() or list(db.POSTS_DIR.glob(f"*-{idea['slug']}.html")):
            print(f"[warn] flywheel: idea slug {idea['slug']} is taken; skipped")
            continue
        ideas.append((slug, idea))

    lines = [f"# What worked: the week to {today}", "", f"sethshoultes.com, Cloudflare Web Analytics, {today - timedelta(days=7)} to {today}.",
             f"Blog visits this week: {total}. Posts read: {len(rows)}.", "", "| Post | Visits | Page loads | Visits the week before |",
             "|---|---:|---:|---:|"]
    lines += [f"| /blog/{slug} | {v} | {l} | {p} |" for v, l, p, slug, _, _path in rows[:15]]
    lines += ["", "Where readers came from (page loads): " + ", ".join(f"{h} {c}" for h, c in week["refs"]), "",
              "Follow-up ideas added to the post warehouse:"]
    lines += [f"- {idea['slug']} (after /blog/{slug}): {idea['claim'].strip()}" for slug, idea in ideas] or ["- none"]
    note = "\n".join(lines) + "\n"
    print(note)
    if DRY_RUN:
        return 0
    FLYWHEEL_DIR.mkdir(parents=True, exist_ok=True)
    (FLYWHEEL_DIR / f"{today}.md").write_text(note, encoding="utf-8")
    for slug, idea in ideas:
        (db.WAREHOUSE_DIR / f"{idea['slug']}.md").write_text(warehouse_file(idea, slug, today), encoding="utf-8")
    print(f"[done] flywheel: note {FLYWHEEL_DIR / f'{today}.md'}, {len(ideas)} idea(s) added")
    saved, queued = write_memory(rows, ideas, today)
    print(f"[done] flywheel: memory {saved} saved, {queued} queued (not saved yet)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
