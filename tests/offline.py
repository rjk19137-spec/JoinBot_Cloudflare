import tempfile
import unittest
import hashlib
import sqlite3
from pathlib import Path

from bson import BSON, Int64, ObjectId
from scripts.migrate import convert, ROOT


class Offline(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.src = Path(self.folder.name) / "dump"
        self.src.mkdir()
        self.dst = self.src.parent / "out"
        self.write("users", [{"_id": "42, 77,77,-3", "id": "88"}, {"_id": Int64(2**63-1), "registered": True}])
        self.write("settings", [{"_id": "start_message", "content_type": "photo",
                "telegram_file_id": "unchanged", "caption": "It's 🌍", "reply_markup": {"inline_keyboard": [[
                    {"text": "Ki", "style": "primary", "url": "https://example.org"}]]}},
                {"_id": "about_enabled", "enabled": False}, {"_id": "join_message", "enabled": True,
                "text": "{mention}", "content_type": "text"}])
        self.write("stats", [{"_id": "global", "requests": Int64(2**54), "approved": Int64(2**54)}])

    def write(self, name, rows):
        (self.src / (name + ".bson")).write_bytes(b"".join(BSON.encode(r) for r in rows))

    def test_sql_round_trip(self):
        r = convert(self.src, self.dst, 1)
        self.assertEqual(r["unique_users"], 4)
        db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        db.executescript((ROOT / "migrations/0001.sql").read_text())
        for _ in range(2):
            db.executescript((self.dst / "stage.sql").read_text())
        self.assertEqual(db.execute("select count(*) from users").fetchone()[0], 4)
        self.assertEqual(db.execute("select approved from stats").fetchone()[0], 2**54)
        self.assertEqual(db.execute("select json_extract(doc,'$.b1.style'),json_extract(doc,'$.media.file'),json_extract(doc,'$.about'),json_extract(doc,'$.caption.text') from config").fetchone(), ("primary","unchanged",0,"It's 🌍"))
        for f, sha in r["sha256"].items():
            self.assertEqual(hashlib.sha256((self.dst/f).read_bytes()).hexdigest(), sha)

    def test_gridfs_roundtrip(self):
        oid = ObjectId()
        self.write("joinbot_media.files", [{"_id":oid,"length":5,"chunkSize":3,"metadata":{"original":"file"}}])
        self.write("joinbot_media.chunks", [{"_id":ObjectId(),"files_id":oid,"n":1,"data":b"de"},
            {"_id":ObjectId(),"files_id":oid,"n":0,"data":b"abc"}])
        r=convert(self.src, self.dst, 1)
        self.assertEqual((self.dst/"grid-0.bin").read_bytes(),b"abcde")
        self.assertIn("original",(self.dst/"grid-0.json").read_text())
        self.assertEqual(r["counts"]["joinbot_media.chunks"],2)

    def test_missing_chunk(self):
        self.write("joinbot_media.files",[{"_id":ObjectId(),"length":3,"chunkSize":3}])
        with self.assertRaises(ValueError):
            convert(self.src,self.dst,1)

    def test_active_job_blocks_stage_and_archives_cancellation(self):
        self.write("broadcasts",[{"_id":11,"state":"active","copied":123},{"_id":22,"state":"cancelled"}])
        result=convert(self.src,self.dst,1)
        self.assertTrue(result["blocked"])
        self.assertFalse((self.dst/"stage.sql").exists())
        self.assertEqual((self.dst/"archive/broadcasts.bson").read_bytes(),(self.src/"broadcasts.bson").read_bytes())

    def test_missing_legacy_reference(self):
        self.write("settings",[{"_id":"start_media","content_type":"photo","mongo_media_id":ObjectId()}])
        self.assertTrue(convert(self.src,self.dst,1)["blocked"])

    def test_invalid_id(self):
        self.write("users",[{"_id":-2,"registered":True}])
        with self.assertRaises(ValueError):
            convert(self.src,self.dst,1)

