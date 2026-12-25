'use strict';
// Episodic memory of the crawler watcher: what failed, which tool was used, and whether it
// held. Outcomes are checked later by code (tools/watcher/memory.js), never claimed by the
// model. A tool that failed twice within 24 h for one device and error code is blocked for
// 24 h. The memory only takes options away: it cannot clear brakes, change pacing or tap.
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { assertWritable, storedNow } = require('./live_guard');

const MIN = 60000;
const DAY = 24 * 60 * MIN;
const STRIKES = 2;
const BREAKER_MS = DAY;
const MAX_PROMPT_TOKENS = 600;
const WAL_KEPT = 1024 * 1024;
const FAILED = ['still_failing', 'regressed'];
// A look at the screen repairs nothing, so it is neither a case to learn from nor a healed one.
const ACTED = "json_extract(evidence_json,'$.observe') IS NULL";
const FINAL = new Set(['healed', ...FAILED, 'escalated']);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS episodes(
  id INTEGER PRIMARY KEY AUTOINCREMENT, ts_ms INTEGER NOT NULL, surface TEXT, device_id TEXT NOT NULL,
  platform TEXT, op_kind TEXT, error_code TEXT NOT NULL, ui_sig TEXT NOT NULL DEFAULT '',
  vision_class TEXT, vision_subject TEXT, evidence_json TEXT NOT NULL DEFAULT '{}', hypothesis TEXT,
  tool_name TEXT NOT NULL, tool_args_json TEXT NOT NULL DEFAULT '{}', decided_by TEXT, verify_due_ms INTEGER,
  verify_status TEXT NOT NULL CHECK(verify_status IN ('pending','healed','still_failing','regressed','escalated')),
  verify_detail_json TEXT NOT NULL DEFAULT '{}', human_note TEXT);
CREATE INDEX IF NOT EXISTS episodes_case ON episodes(device_id,error_code,ts_ms);
CREATE INDEX IF NOT EXISTS episodes_due ON episodes(verify_status,verify_due_ms);
CREATE TABLE IF NOT EXISTS circuit_breakers(
  breaker_key TEXT PRIMARY KEY, fail_count INTEGER NOT NULL DEFAULT 0, open_until_ms INTEGER NOT NULL DEFAULT 0,
  last_episode_id INTEGER);
CREATE VIRTUAL TABLE IF NOT EXISTS episodes_fts USING fts5(
  error_code,ui_sig,vision_class,hypothesis,tool_name,human_note,content='episodes',content_rowid='id',tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS episodes_ai AFTER INSERT ON episodes BEGIN
  INSERT INTO episodes_fts(rowid,error_code,ui_sig,vision_class,hypothesis,tool_name,human_note)
  VALUES(new.id,new.error_code,new.ui_sig,new.vision_class,new.hypothesis,new.tool_name,new.human_note); END;
CREATE TRIGGER IF NOT EXISTS episodes_ad AFTER DELETE ON episodes BEGIN
  INSERT INTO episodes_fts(episodes_fts,rowid,error_code,ui_sig,vision_class,hypothesis,tool_name,human_note)
  VALUES('delete',old.id,old.error_code,old.ui_sig,old.vision_class,old.hypothesis,old.tool_name,old.human_note); END;
CREATE TRIGGER IF NOT EXISTS episodes_au AFTER UPDATE OF error_code,ui_sig,vision_class,hypothesis,tool_name,human_note ON episodes BEGIN
  INSERT INTO episodes_fts(episodes_fts,rowid,error_code,ui_sig,vision_class,hypothesis,tool_name,human_note)
  VALUES('delete',old.id,old.error_code,old.ui_sig,old.vision_class,old.hypothesis,old.tool_name,old.human_note);
  INSERT INTO episodes_fts(rowid,error_code,ui_sig,vision_class,hypothesis,tool_name,human_note)
  VALUES(new.id,new.error_code,new.ui_sig,new.vision_class,new.hypothesis,new.tool_name,new.human_note); END;`;

const breakerKey = (deviceId, errorCode, tool) => `${deviceId}:${errorCode}:${tool}`;
const parse = (text) => { try { return JSON.parse(text) || {}; } catch { return {}; } };
const oneLine = (value, max) => String(value ?? '').replace(/[\s\u0000-\u001f]+/g, ' ').trim().slice(0, max);

// Readable signature of a screen: its first distinct labels, with changing numbers masked.
function uiSig(labels) {
  const seen = new Set();
  for (const label of Array.isArray(labels) ? labels : []) {
    const text = oneLine(label, 40).toLowerCase().replace(/\d+(?:[.,:]\d+)*/g, '#');
    if (text) seen.add(text);
    if (seen.size >= 6) break;
  }
  return [...seen].join('|').slice(0, 160);
}

// Rounded up on purpose: codes and Chinese labels split into more tokens than English prose.
function estimateTokens(text) {
  let ascii = 0;
  let other = 0;
  for (const ch of String(text)) if (ch.charCodeAt(0) < 128) ascii++; else other++;
  return Math.ceil(ascii / 3 + other);
}

function ftsQuery({ error_code, ui_sig, vision_class }) {
  const words = [
    ...String(error_code || '').split('_').filter((w) => w.length >= 4),
    ...String(vision_class || '').split('_').filter((w) => w.length >= 4),
    ...String(ui_sig || '').split('|').filter((w) => [...w].length >= 3),
  ];
  return [...new Set(words)].slice(0, 12).map((w) => `"${w.replace(/"/g, '""')}"`).join(' OR ');
}

function formatMemory({ exact, similar, breakers }, now, maxTokens = MAX_PROMPT_TOKENS) {
  const ago = (ms) => { const h = (now - ms) / 3600000; return h < 48 ? `${Math.max(0, Math.round(h))}h ago` : `${Math.round(h / 24)}d ago`; };
  const line = (e) => `#${e.id} ${ago(e.ts_ms)} ${e.device_id} ${e.error_code}${e.op_kind ? ` during ${e.op_kind}` : ''}: ${e.tool_name} -> ${e.verify_status}`
    + (e.vision_class ? `; screen ${e.vision_class}/${e.vision_subject || 'unknown'}` : '')
    + (e.ui_sig ? `; labels ${oneLine(e.ui_sig, 60)}` : '')
    + (e.hypothesis ? `; why ${oneLine(e.hypothesis, 110)}` : '')
    + (e.human_note ? `; person noted ${oneLine(e.human_note, 110)}` : '');
  const candidates = [
    ...breakers.map((b) => `BLOCKED ${b.tool_name} for ${b.error_code}: failed ${b.fail_count}x, blocked ${Math.ceil((b.open_until_ms - now) / 3600000)}h more`),
    ...exact.map((e) => `same case ${line(e)}`),
    ...similar.map((e) => `similar ${line(e)}`),
  ];
  const kept = [];
  for (const text of candidates) {
    if (estimateTokens([...kept, text].join('\n')) > maxTokens) break;
    kept.push(text);
  }
  return kept.join('\n');
}

class EpisodeStore {
  constructor({ file, now = Date.now }) {
    assertWritable(file);
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.closeSync(fs.openSync(file, 'a', 0o600));
    this.file = file;
    this.now = now;
    this.db = new Database(file);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('synchronous = NORMAL');
    this.db.pragma('busy_timeout = 3000');
    this.db.pragma(`journal_size_limit = ${WAL_KEPT}`);
    this.db.exec(SCHEMA);
  }

  close() { this.db.close(); }

  // Brings what is only in the -wal file into episodes.db. By itself SQLite does it every 1000 pages, which is days here: a
  // copy of episodes.db alone missed them, and the file beside it never shrank. PASSIVE waits for nobody.
  checkpoint() { return this.db.pragma('wal_checkpoint(PASSIVE)')[0]; }

  get(id) { return this.db.prepare('SELECT * FROM episodes WHERE id=?').get(id) || null; }

  recordEpisode(e) {
    if (!e?.device_id || !e.error_code || !e.tool_name) throw Object.assign(new Error('EPISODE_INCOMPLETE'), { code: 'EPISODE_INCOMPLETE' });
    const ts = storedNow(e.ts_ms ?? this.now());
    const status = e.verify_status || 'pending';
    // Failures go through finalizeVerification, the one place that counts strikes.
    if (FAILED.includes(status)) throw Object.assign(new Error('EPISODE_STATUS'), { code: 'EPISODE_STATUS' });
    const detail = { ...(e.verify_detail || {}), ...(status === 'pending' ? {} : { finalized_at: ts }) };
    return Number(this.db.prepare(`INSERT INTO episodes(ts_ms,surface,device_id,platform,op_kind,error_code,ui_sig,vision_class,vision_subject,
      evidence_json,hypothesis,tool_name,tool_args_json,decided_by,verify_due_ms,verify_status,verify_detail_json,human_note)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      ts, e.surface || null, e.device_id, e.platform || null, e.op_kind || null, e.error_code, e.ui_sig || '', e.vision_class || null,
      e.vision_subject || null, JSON.stringify(e.evidence || {}), e.hypothesis ? oneLine(e.hypothesis, 400) : null, e.tool_name,
      JSON.stringify(e.tool_args || {}), e.decided_by || null, status === 'pending' ? e.verify_due_ms ?? ts + 2 * MIN : null, status,
      JSON.stringify(detail), e.human_note || null,
    ).lastInsertRowid);
  }

  // Everything carried out, whatever came of it: the rate limits count from here.
  countActions(deviceId, tool, since) {
    return this.db.prepare('SELECT count(*) n FROM episodes WHERE device_id=? AND tool_name=? AND ts_ms>?').get(deviceId, tool, since).n;
  }

  // A look at the screen has no outcome: its episode counts for the rate limit, and no check is ever due.
  settleLook(id, detail = {}) {
    return this.db.prepare("UPDATE episodes SET verify_due_ms=NULL,verify_detail_json=? WHERE id=? AND verify_status='pending'").run(JSON.stringify(detail), id).changes === 1;
  }

  // Removes a pending episode whose action never started.
  withdraw(id) { return this.db.prepare("DELETE FROM episodes WHERE id=? AND verify_status='pending'").run(id).changes === 1; }

  openBreakers(deviceId, now = this.now(), errorCode = null) {
    const prefix = errorCode ? `${deviceId}:${errorCode}:` : `${deviceId}:`;
    return this.db.prepare(`SELECT * FROM circuit_breakers WHERE substr(breaker_key,1,length(?))=? AND open_until_ms>? ORDER BY open_until_ms DESC LIMIT 5`)
      .all(prefix, prefix, now).map((b) => {
        const [tool, code] = b.breaker_key.split(':').reverse();
        return { ...b, tool_name: tool, error_code: code };
      });
  }

  isOpen(deviceId, errorCode, tool, now = this.now()) {
    const row = this.db.prepare('SELECT open_until_ms FROM circuit_breakers WHERE breaker_key=?').get(breakerKey(deviceId, errorCode, tool));
    return !!row && row.open_until_ms > now;
  }

  // Top 3 of the same device and code, then top 3 by text, `limit` in all, plus open breakers.
  retrieveRelevantEpisodes({ device_id, error_code, ui_sig = '', vision_class = null, limit = 5, now = this.now() }) {
    const exact = this.db.prepare(`SELECT * FROM episodes WHERE device_id=? AND error_code=? AND ${ACTED}
      ORDER BY (ui_sig<>'' AND ui_sig=?)+(vision_class IS NOT NULL AND vision_class=?) DESC, ts_ms DESC, id DESC LIMIT 3`)
      .all(device_id, error_code, ui_sig || '', vision_class).slice(0, limit);
    const query = ftsQuery({ error_code, ui_sig, vision_class });
    const known = new Set(exact.map((e) => e.id));
    const similar = query ? this.db.prepare(`SELECT e.* FROM episodes_fts f JOIN episodes e ON e.id=f.rowid
      WHERE episodes_fts MATCH ? AND ${ACTED} AND NOT (e.device_id=? AND e.error_code=?) ORDER BY bm25(episodes_fts), e.ts_ms DESC LIMIT 3`)
      .all(query, device_id, error_code).filter((e) => !known.has(e.id)).slice(0, Math.max(0, limit - exact.length)) : [];
    const breakers = this.openBreakers(device_id, now);
    return { exact, similar, breakers, text: formatMemory({ exact, similar, breakers }, now) };
  }

  listDueVerifications(now = this.now()) {
    return this.db.prepare("SELECT * FROM episodes WHERE verify_status='pending' AND verify_due_ms<=? ORDER BY verify_due_ms,id LIMIT 50").all(now);
  }

  // The first check passed: look again at `dueMs` before calling it healed.
  deferVerification(id, dueMs, detail = {}) {
    const e = this.get(id);
    if (e?.verify_status !== 'pending') return false;
    this.db.prepare('UPDATE episodes SET verify_due_ms=?,verify_detail_json=? WHERE id=?')
      .run(dueMs, JSON.stringify({ ...parse(e.verify_detail_json), ...detail }), id);
    return true;
  }

  finalizeVerification(id, status, detail = {}, { now = this.now() } = {}) {
    if (!FINAL.has(status)) throw Object.assign(new Error('EPISODE_STATUS'), { code: 'EPISODE_STATUS' });
    return this.db.transaction(() => {
      const e = this.get(id);
      if (e?.verify_status !== 'pending') return { changed: false, tripped: false };
      const at = storedNow(now);
      this.db.prepare('UPDATE episodes SET verify_status=?,verify_detail_json=? WHERE id=?')
        .run(status, JSON.stringify({ ...parse(e.verify_detail_json), ...detail, finalized_at: at }), id);
      return { changed: true, ...(FAILED.includes(status) ? this.strike(e, at) : { tripped: false }) };
    }).immediate();
  }

  strike(e, at) {
    const key = breakerKey(e.device_id, e.error_code, e.tool_name);
    const fails = this.db.prepare(`SELECT count(*) n FROM episodes WHERE device_id=? AND error_code=? AND tool_name=?
      AND verify_status IN ('still_failing','regressed') AND json_extract(verify_detail_json,'$.finalized_at')>?`)
      .get(e.device_id, e.error_code, e.tool_name, at - DAY).n;
    const before = this.db.prepare('SELECT open_until_ms FROM circuit_breakers WHERE breaker_key=?').get(key)?.open_until_ms || 0;
    const tripped = fails >= STRIKES && before <= at;
    const openUntil = tripped ? at + BREAKER_MS : before;
    this.db.prepare(`INSERT INTO circuit_breakers(breaker_key,fail_count,open_until_ms,last_episode_id) VALUES(?,?,?,?)
      ON CONFLICT(breaker_key) DO UPDATE SET fail_count=excluded.fail_count,open_until_ms=excluded.open_until_ms,last_episode_id=excluded.last_episode_id`)
      .run(key, fails, openUntil, e.id);
    return { tripped, breaker_key: key, fail_count: fails, open_until_ms: openUntil };
  }

  // healed_without_reads: the device stayed ready with no repeat, but nothing was read in between.
  // healed_real: healed, and neither that nor a directive written or taken back or a mark on a plug, which mend nothing by
  // themselves. Asked of each episode once: taken off the total one after the other, an episode that is both went twice.
  scorecard(from, to) {
    const by = Object.fromEntries(this.db.prepare(`SELECT verify_status s,count(*) n,sum(idle) idle,sum(NOT idle AND NOT mark) real FROM (
      SELECT verify_status,coalesce(json_extract(verify_detail_json,'$.good_reads')=0,0) idle,tool_name GLOB 'fleet.*' OR tool_name='phone.degrade_flapping_usb' mark
      FROM episodes WHERE verify_status<>'pending' AND ${ACTED} AND json_extract(verify_detail_json,'$.finalized_at')>? AND json_extract(verify_detail_json,'$.finalized_at')<=?)
      GROUP BY 1`).all(from, to).map((r) => [r.s, r]));
    const count = (status) => by[status]?.n || 0;
    const trips = this.db.prepare('SELECT count(*) n FROM circuit_breakers WHERE open_until_ms>? AND open_until_ms<=?').get(from + BREAKER_MS, to + BREAKER_MS).n;
    return {
      healed_count: count('healed'), healed_without_reads: by.healed?.idle || 0, healed_real: by.healed?.real || 0, still_failing: count('still_failing'), regressed: count('regressed'),
      breaker_trips: trips, escalations: count('escalated'),
      pending: this.db.prepare(`SELECT count(*) n FROM episodes WHERE verify_status='pending' AND ${ACTED}`).get().n,
      open_breakers: this.db.prepare('SELECT breaker_key FROM circuit_breakers WHERE open_until_ms>? ORDER BY 1').all(to).map((r) => r.breaker_key),
    };
  }
}

const openEpisodes = ({ runtime, file = path.join(runtime, 'brain', 'episodes.db'), now }) => new EpisodeStore({ file, now });

module.exports = { openEpisodes, uiSig, estimateTokens, breakerKey, STRIKES, BREAKER_MS, MAX_PROMPT_TOKENS };
