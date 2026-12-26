"""Offline only. Read an uncompressed, frozen mongodump. No database connections."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import tempfile
from bson import decode_file_iter, json_util

ROOT = Path(__file__).resolve().parents[1]
FIELDS = ("starts", "requests", "approved", "failed", "unresolved")


def digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def quote(s):
    return "'" + s.replace("'", "''") + "'"


def rows(folder, name):
    p = folder / (name + ".bson")
    if p.exists():
        with p.open("rb") as f:
            yield from decode_file_iter(f)


def number(x):
    if isinstance(x, bool) or not isinstance(x, int) or not 0 <= x < 2**63:
        raise ValueError("Invalid counter or numeric ID")
    return x


def ids(row):
    if row.get("registered") is True:
        n = number(row["_id"])
        if not n:
            raise ValueError("Invalid registered ID")
        yield str(n)
    else:
        for k in ("_id", "id"):
            for word in str(row.get(k, "")).split(","):
                if re.fullmatch("[0-9]{1,19}", word.strip()) and 0 < int(word) < 2**63:
                    yield str(int(word))


def settings(records, blocked):
    result = {}
    legacy = records.get("start_message", {})
    if legacy.get("split"):
        legacy = {}
    caption = records.get("start_caption")
    if caption is None and legacy:
        key = "text" if legacy.get("content_type") == "text" else "caption"
        if legacy.get(key) is not None:
            caption = {"text": legacy[key], "entities": legacy.get("entities" if key == "text" else "caption_entities")}
    if caption:
        result["caption"] = {"text": caption["text"], "entities": caption.get("entities") or []}
    if "about_enabled" in records:
        result["about"] = bool(records["about_enabled"].get("enabled", True))
    buttons = records.get("start_buttons", {}).get("buttons")
    if buttons is None:
        buttons = [dict(b, enabled=True) for row in (legacy.get("reply_markup") or {}).get("inline_keyboard", [])
                   for b in row if b.get("url")]
    for i, b in enumerate(buttons[:4], 1):
        if b and b.get("enabled") and b.get("url") and b.get("text"):
            result["b" + str(i)] = {k: b[k] for k in ("text", "url", "style", "icon_custom_emoji_id") if k in b}
    for key, source in [("join", records.get("join_message")), ("media", records.get("start_media", legacy))]:
        if not source or (key == "join" and not source.get("enabled")):
            continue
        obj = {}
        kind = source["content_type"]
        if kind != "text":
            obj.update(kind=kind, file=source.get("telegram_file_id"),
                       has_spoiler=source.get("has_media_spoiler", False),
                       show_caption_above_media=source.get("show_caption_above_media", False))
            if not obj["file"]:
                blocked.add("missing file ID for " + key)
        if key == "join":
            obj.update(text=source.get("text" if kind == "text" else "caption"),
                       entities=source.get("entities" if kind == "text" else "caption_entities") or [],
                       reply_markup=source.get("reply_markup"))
        if obj:
            result[key] = obj
    return result


def gridfs(src, dst, db):
    db.execute("CREATE TABLE chunks(id TEXT,n INTEGER,data BLOB,PRIMARY KEY(id,n))")
    for row in rows(src, "joinbot_media.chunks"):
        db.execute("INSERT INTO chunks VALUES(?,?,?)", (json_util.dumps(row["files_id"]), row["n"], row["data"]))
    for i, file in enumerate(rows(src, "joinbot_media.files")):
        key = json_util.dumps(file["_id"])
        path = dst / f"grid-{i}.bin"
        with path.open("xb") as f:
            for index, (n, data) in enumerate(db.execute("SELECT n,data FROM chunks WHERE id=? ORDER BY n", (key,))):
                if n != index or len(data) != min(file["chunkSize"], file["length"] - f.tell()):
                    raise ValueError("Broken GridFS sequence")
                f.write(data)
        if path.stat().st_size != file["length"]:
            raise ValueError("GridFS length mismatch")
        path.with_suffix(".json").write_text(json_util.dumps(file, json_options=json_util.CANONICAL_JSON_OPTIONS))
        db.execute("DELETE FROM chunks WHERE id=?", (key,))
    if db.execute("SELECT count(*) FROM chunks").fetchone()[0]:
        raise ValueError("Orphaned GridFS chunks")


def convert(src, dst, bot):
    if not (src / "users.bson").is_file() or not (src / "settings.bson").is_file():
        raise ValueError("Expected frozen users.bson and settings.bson")
    dst.mkdir(mode=0o700, parents=True, exist_ok=False)
    archive = dst / "archive"
    archive.mkdir()
    counts, blocked = {}, set()
    for f in sorted(src.iterdir()):
        if f.is_symlink() or not f.is_file() or not f.name.endswith((".bson", ".metadata.json")):
            raise ValueError("Unexpected dump entry")
        target = archive / f.name
        shutil.copyfile(f, target)
        if digest(f) != digest(target):
            raise ValueError("Source changed during copy")
        if f.suffix == ".bson":
            counts[f.stem] = sum(1 for _ in rows(archive, f.stem))
    for name, field, done in [
            ("broadcasts", "state", {"cancelled", "done"}),
            ("join_updates", "phase", {"done"}),
            ("receipts", "state", {"done", "completed", "cancelled"})]:
        for row in rows(archive, name):
            if row.get(field) not in done or row.get("notice") or row.get("flight"):
                blocked.add("drain or reconcile " + name)
    if counts.get("cooldowns") or counts.get("broadcast_reviews"):
        blocked.add("resolve deadlines and reviews before staging")
    stats = next((v for v in rows(archive, "stats") if v["_id"] == "global"), {})
    if stats.get("counting"):
        blocked.add("unfinished accounting")
    config = {v["_id"]: v for v in rows(archive, "settings")}
    doc = settings(config, blocked)
    text = json.dumps(doc, ensure_ascii=False, separators=(",", ":"))
    if len(text.encode()) > 80000:
        blocked.add("oversize settings")
    # Historical bundled asset identifier; no local image is required for migration.
    asset = f"default_photo:{bot}:3ed050a4975c8503940e222a1587cd01f12d9d09eb01d7c578224ec4e7462260"
    (dst / "bootstrap.json").write_text(json.dumps({"bot": bot, "photo": config.get(asset, {}).get("file_id"),
        "former": [str(i) for i in config.get("owner_menus", {}).get("ids", [])]}))
    with tempfile.TemporaryDirectory(dir=dst) as tmp:
        db = sqlite3.connect(str(Path(tmp) / "check.db"))
        gridfs(archive, dst, db)
        db.execute("CREATE TABLE source(uid TEXT PRIMARY KEY)")
        db.executemany("INSERT OR IGNORE INTO source VALUES(?)", ((u,) for r in rows(archive, "users") for u in ids(r)))
        total = db.execute("SELECT count(*) FROM source").fetchone()[0]
        values = [number(stats.get(k, 0)) for k in FIELDS]
        if sum(values[2:]) != values[1]:
            blocked.add("inconsistent join counters")
        if not blocked:
            path = dst / "stage.sql"
            with path.open("x") as f:
                f.write("UPDATE config SET rev=1, doc=" + quote(text) + " WHERE id=1 AND rev=0;\n")
                f.write("UPDATE stats SET " + ",".join(f"{k}={v}" for k, v in zip(FIELDS, values)) +
                        " WHERE id=1 AND starts=0 AND requests=0;\n")
                for uid, in db.execute("SELECT uid FROM source ORDER BY length(uid),uid"):
                    f.write("INSERT OR IGNORE INTO users(uid) VALUES('" + uid + "');\n")
            db.executescript((ROOT / "migrations/0001.sql").read_text())
            for _ in range(2):
                with path.open() as f:
                    for line in f:
                        db.execute(line)
                if (db.execute("SELECT count(*) FROM users").fetchone()[0] != total or
                    db.execute("SELECT uid FROM source EXCEPT SELECT uid FROM users").fetchone() or
                    db.execute("SELECT doc FROM config").fetchone()[0] != text or
                    list(db.execute("SELECT * FROM stats").fetchone()[1:]) != values):
                    raise ValueError("Round trip mismatch")
        db.close()
    result = {"counts": counts, "unique_users": total, "blocked": sorted(blocked),
              "sha256": {str(f.relative_to(dst)): digest(f) for f in sorted(dst.rglob("*")) if f.is_file()}}
    (dst / "manifest.json").write_text(json.dumps(result, indent=2))
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("dump", type=Path)
    parser.add_argument("private_output", type=Path)
    parser.add_argument("--bot-id", required=True, type=int)
    args = parser.parse_args()
    os.umask(0o077)
    report = convert(args.dump, args.private_output, number(args.bot_id))
    print(report["unique_users"], "unique users. Blockers:", report["blocked"])
    raise SystemExit(bool(report["blocked"]))

