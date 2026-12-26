-- Dedicated database per bot. Registry sequence numbers are immutable.
CREATE TABLE users(seq INTEGER PRIMARY KEY,uid TEXT UNIQUE NOT NULL);
CREATE TABLE config(id INTEGER PRIMARY KEY CHECK(id=1),rev INTEGER NOT NULL,doc TEXT NOT NULL);
INSERT INTO config VALUES(1,0,'{}');
CREATE TABLE stats(id INTEGER PRIMARY KEY CHECK(id=1),starts INTEGER DEFAULT 0,requests INTEGER DEFAULT 0,approved INTEGER DEFAULT 0,failed INTEGER DEFAULT 0,unresolved INTEGER DEFAULT 0);
INSERT INTO stats(id) VALUES(1);
-- A DO removes its idempotency key only after checkpointing the result.
CREATE TABLE effects(id INTEGER PRIMARY KEY,kind TEXT NOT NULL,uid TEXT,patch TEXT,expected INTEGER,applied INTEGER DEFAULT 0);
CREATE TRIGGER count_start AFTER INSERT ON effects WHEN NEW.kind='start' BEGIN
 INSERT OR IGNORE INTO users(uid) VALUES(NEW.uid);
 UPDATE stats SET starts=starts+1;
END;
CREATE TRIGGER count_join AFTER INSERT ON effects WHEN NEW.kind IN ('approved','failed','unresolved') BEGIN
 UPDATE stats SET requests=requests+1,approved=approved+(NEW.kind='approved'),failed=failed+(NEW.kind='failed'),unresolved=unresolved+(NEW.kind='unresolved');
END;
CREATE TRIGGER change_settings AFTER INSERT ON effects WHEN NEW.kind='save' BEGIN
 UPDATE config SET rev=rev+1,doc=json_patch(doc,NEW.patch) WHERE rev=NEW.expected;
 UPDATE effects SET applied=1 WHERE id=NEW.id AND changes()=1;
END;
