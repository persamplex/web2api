import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

export function database(dir) {
  const db = new DatabaseSync(join(dir, 'web2api.sqlite'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS websites (
      id TEXT PRIMARY KEY, model TEXT UNIQUE NOT NULL, adapter TEXT NOT NULL, session TEXT NOT NULL,
      validation TEXT NOT NULL, created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS keys (
      id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, name TEXT NOT NULL, created INTEGER NOT NULL, revoked INTEGER
    );
    CREATE TABLE IF NOT EXISTS responses (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES keys(id), result TEXT NOT NULL, input TEXT NOT NULL, history TEXT NOT NULL, created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY, time INTEGER NOT NULL, kind TEXT NOT NULL, outcome TEXT NOT NULL, ms INTEGER, detail TEXT
    );
    CREATE INDEX IF NOT EXISTS events_time ON events(time);
    CREATE INDEX IF NOT EXISTS responses_created ON responses(created);
  `);
  const query = sql => db.prepare(sql);
  return {
    close: () => db.close(),
    event: (kind, outcome, ms = null, detail = null) =>
      query('INSERT INTO events(time,kind,outcome,ms,detail) VALUES (?,?,?,?,?)').run(Date.now(), kind, outcome, ms, detail),
    events: () => query('SELECT time,kind,outcome,ms,detail FROM events ORDER BY id DESC LIMIT 100').all(),
    websites: () => query('SELECT id,model,adapter,validation,created FROM websites ORDER BY created DESC').all(),
    website: model => query('SELECT * FROM websites WHERE model=?').get(model),
    addWebsite: (id, model, adapter, session, validation) =>
      query('INSERT INTO websites VALUES (?,?,?,?,?,?)').run(id, model, JSON.stringify(adapter), session, JSON.stringify(validation), Date.now()),
    removeWebsite: id => query('DELETE FROM websites WHERE id=?').run(id).changes,
    addKey: (id, digest, name) => query('INSERT INTO keys(id,digest,name,created) VALUES (?,?,?,?)').run(id, digest, name, Date.now()),
    keys: () => query('SELECT id,name,created,revoked FROM keys ORDER BY created DESC').all(),
    key: digest => query('SELECT id FROM keys WHERE digest=? AND revoked IS NULL').get(digest),
    revoke: id => query('UPDATE keys SET revoked=? WHERE id=? AND revoked IS NULL').run(Date.now(), id).changes,
    addResponse: (id, owner, result, input, history) => query('INSERT INTO responses VALUES (?,?,?,?,?,?)')
      .run(id, owner, JSON.stringify(result), JSON.stringify(input), JSON.stringify(history), Date.now()),
    response: (id, owner, since) => query('SELECT * FROM responses WHERE id=? AND owner=? AND created>=?').get(id, owner, since),
    deleteResponse: (id, owner) => query('DELETE FROM responses WHERE id=? AND owner=?').run(id, owner).changes,
    prune(since) {
      query('DELETE FROM responses WHERE created<?').run(since);
      query('DELETE FROM events WHERE time<?').run(Date.now() - 30 * 86400000);
    }
  };
}
