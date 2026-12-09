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
    CREATE TABLE IF NOT EXISTS website_models (
      model TEXT PRIMARY KEY, website_id TEXT NOT NULL REFERENCES websites(id) ON DELETE CASCADE,
      label TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS website_models_website ON website_models(website_id);
    CREATE TABLE IF NOT EXISTS adapter_versions (
      website_id TEXT NOT NULL REFERENCES websites(id) ON DELETE CASCADE,
      version INTEGER NOT NULL, adapter TEXT NOT NULL, validation TEXT NOT NULL, created INTEGER NOT NULL,
      PRIMARY KEY (website_id, version)
    );
    INSERT OR IGNORE INTO website_models
      SELECT model,id,json_extract(adapter,'$.modelLabel') FROM websites;
    INSERT OR IGNORE INTO adapter_versions SELECT id,1,adapter,validation,created FROM websites;
    CREATE TABLE IF NOT EXISTS keys (
      id TEXT PRIMARY KEY, digest TEXT UNIQUE NOT NULL, name TEXT NOT NULL, created INTEGER NOT NULL, revoked INTEGER
    );
    CREATE TABLE IF NOT EXISTS responses (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL REFERENCES keys(id), result TEXT NOT NULL, input TEXT NOT NULL, history TEXT NOT NULL, created INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY, time INTEGER NOT NULL, kind TEXT NOT NULL, outcome TEXT NOT NULL, ms INTEGER, detail TEXT
    );
    CREATE TABLE IF NOT EXISTS diagnostic_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, time INTEGER NOT NULL, level TEXT NOT NULL,
      stage TEXT NOT NULL, request_id TEXT, data TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS diagnostic_logs_trace ON diagnostic_logs(request_id,id);
    CREATE INDEX IF NOT EXISTS diagnostic_logs_time ON diagnostic_logs(time);
    CREATE TABLE IF NOT EXISTS resource_samples (
      time INTEGER PRIMARY KEY, cpu REAL NOT NULL, rss INTEGER NOT NULL,
      contexts INTEGER NOT NULL, running INTEGER NOT NULL, queued INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_time ON events(time);
    CREATE INDEX IF NOT EXISTS responses_created ON responses(created);
  `);
  const query = sql => db.prepare(sql);
  let writes = 0;
  return {
    log(record) {
      const { time, level, stage, request_id, ...data } = record;
      query('INSERT INTO diagnostic_logs(time,level,stage,request_id,data) VALUES (?,?,?,?,?)')
        .run(time, level, stage, request_id, JSON.stringify(data));
      if (++writes % 1000 === 0) db.exec('DELETE FROM diagnostic_logs WHERE id <= (SELECT max(id) - 100000 FROM diagnostic_logs)');
    },
    logs({ requestId = null, level = null, cursor = null, trace = false }) {
      return query(`SELECT id,time,level,stage,request_id,data FROM diagnostic_logs
          WHERE (? IS NULL OR request_id=?) AND (? IS NULL OR level=?)
          AND (? IS NULL OR id<?) ORDER BY id DESC LIMIT ?`)
        .all(requestId, requestId, level, level, cursor, cursor, trace ? 300 : 101)
        .map(row => ({ ...row, data: JSON.parse(row.data) }));
    },
    sample: (time, cpu, rss, contexts, running, queued) =>
      query('INSERT OR REPLACE INTO resource_samples VALUES (?,?,?,?,?,?)').run(time, cpu, rss, contexts, running, queued),
    samples(since, resolution) {
      return query(`SELECT max(time) AS time, round(avg(cpu),2) AS cpu, max(rss) AS rss, max(contexts) AS contexts,
           max(running) AS running, max(queued) AS queued FROM resource_samples WHERE time>=?
           GROUP BY time / ? ORDER BY time LIMIT 800`).all(since, resolution);
    },
    close: () => db.close(),
    event: (kind, outcome, ms = null, detail = null) =>
      query('INSERT INTO events(time,kind,outcome,ms,detail) VALUES (?,?,?,?,?)').run(Date.now(), kind, outcome, ms, detail),
    events: () => query('SELECT time,kind,outcome,ms,detail FROM events ORDER BY id DESC LIMIT 100').all(),
    websites: () => query('SELECT id,model,adapter,validation,created FROM websites ORDER BY created DESC').all(),
    models: () => query('SELECT m.model,m.label,m.website_id,w.created FROM website_models m JOIN websites w ON w.id=m.website_id ORDER BY m.model').all(),
    website: model => query(`SELECT w.*, m.model AS requested_model, m.label AS requested_label
         FROM website_models m JOIN websites w ON w.id=m.website_id WHERE m.model=?`).get(model),
    websiteById: id => query('SELECT * FROM websites WHERE id=?').get(id),
    version: id => query('SELECT max(version) AS version FROM adapter_versions WHERE website_id=?').get(id).version,
    versions: id => query('SELECT version,adapter,validation,created FROM adapter_versions WHERE website_id=? ORDER BY version DESC LIMIT 50').all(id),
    saveWebsite(id, adapter, session, validation, expectedVersion = null) {
      const now = Date.now(), source = JSON.stringify(adapter), checks = JSON.stringify(validation);
      const models = [{ id: adapter.model, label: adapter.modelLabel }, ...adapter.models];
      db.exec('BEGIN IMMEDIATE');
      try {
        const { version } = query('SELECT max(version) AS version FROM adapter_versions WHERE website_id=?').get(id);
        if (version !== expectedVersion) throw Object.assign(new Error('Reload the website before approving another version'), { conflict: true });
        if (version === null) query('INSERT INTO websites VALUES (?,?,?,?,?,?)').run(id, adapter.model, source, session, checks, now);
        else query('UPDATE websites SET model=?,adapter=?,session=?,validation=? WHERE id=?').run(adapter.model, source, session, checks, id);
        query('DELETE FROM website_models WHERE website_id=?').run(id);
        for (const model of models) query('INSERT INTO website_models VALUES (?,?,?)').run(model.id, id, model.label);
        const next = (version ?? 0) + 1;
        query('INSERT INTO adapter_versions VALUES (?,?,?,?,?)').run(id, next, source, checks, now);
        db.exec('COMMIT');
        return next;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    removeWebsite: id => query('DELETE FROM websites WHERE id=?').run(id).changes,
    addKey: (id, digest, name) => query('INSERT INTO keys(id,digest,name,created) VALUES (?,?,?,?)').run(id, digest, name, Date.now()),
    keys: () => query('SELECT id,name,created,revoked FROM keys ORDER BY created DESC').all(),
    key: digest => query('SELECT id FROM keys WHERE digest=? AND revoked IS NULL').get(digest),
    revoke: id => query('UPDATE keys SET revoked=? WHERE id=? AND revoked IS NULL').run(Date.now(), id).changes,
    addResponse: (id, owner, result, input, history) => query('INSERT INTO responses VALUES (?,?,?,?,?,?)')
      .run(id, owner, JSON.stringify(result), JSON.stringify(input), JSON.stringify(history), Date.now()),
    response: (id, owner, since) => query('SELECT * FROM responses WHERE id=? AND owner=? AND created>=?').get(id, owner, since),
    deleteResponse: (id, owner) => query('DELETE FROM responses WHERE id=? AND owner=?').run(id, owner).changes,
    prune(since, logsSince, metricsSince) {
      query('DELETE FROM diagnostic_logs WHERE time<?').run(logsSince);
      query('DELETE FROM resource_samples WHERE time<?').run(metricsSince);
      query('DELETE FROM responses WHERE created<?').run(since);
      query('DELETE FROM events WHERE time<?').run(Date.now() - 30 * 86400000);
    }
  };
}
