import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { normalizePhone as normalizeSharedEmail, isValidPhone as isValidSharedEmail } from '../../shared/phone.js';

export const now = () => new Date().toISOString();
export const makeId = (prefix: string) => `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;

export function normalizeEmail(value: unknown, defaultCountry = process.env.DEFAULT_COUNTRY || '55') {
  return normalizeSharedEmail(value, defaultCountry);
}

export function isValidEmail(value: unknown, defaultCountry = process.env.DEFAULT_COUNTRY || '55') {
  return isValidSharedEmail(value, defaultCountry);
}

function hasColumn(db: DatabaseSync, table: string, column: string) {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(item => item.name === column);
}

function addColumn(db: DatabaseSync, table: string, column: string, declaration: string) {
  if (!hasColumn(db, table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
}

export function createDb(filename = process.env.DB_FILE || path.join(process.cwd(), 'data/email-v11.sqlite')) {
  const resolved = path.resolve(filename);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const db = new DatabaseSync(resolved);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS contacts (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL DEFAULT '', fields TEXT NOT NULL DEFAULT '{}', tags TEXT NOT NULL DEFAULT '[]', funnel_stage TEXT NOT NULL DEFAULT 'novo', opted_out INTEGER NOT NULL DEFAULT 0, consent_source TEXT, consent_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS campaigns (id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'draft', mode TEXT NOT NULL DEFAULT 'simulation', body TEXT NOT NULL DEFAULT '', config TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS script_versions (id TEXT PRIMARY KEY, script_id TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL, category TEXT NOT NULL DEFAULT '', product TEXT NOT NULL DEFAULT '', purpose TEXT NOT NULL DEFAULT '', UNIQUE(script_id, version));
    CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, campaign_id TEXT, contact_id TEXT, to_email TEXT NOT NULL, body TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'simulation', state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3, next_attempt_at TEXT, provider_message_id TEXT, event_id TEXT UNIQUE, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, locked_at TEXT, lease_owner TEXT, lease_token TEXT, lease_expires_at TEXT, send_started_at TEXT, accepted_at TEXT, delivered_at TEXT, read_at TEXT, failed_at TEXT);
    CREATE TABLE IF NOT EXISTS opt_outs (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, reason TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual', created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS audit_logs (id TEXT PRIMARY KEY, level TEXT NOT NULL, event TEXT NOT NULL, details TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS webhook_events (event_id TEXT PRIMARY KEY, payload TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS provider_status_events (event_id TEXT PRIMARY KEY, provider_message_id TEXT NOT NULL, status TEXT NOT NULL, occurred_at TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS inbound_messages (message_id TEXT PRIMARY KEY, sender_id TEXT NOT NULL, email TEXT, name TEXT NOT NULL DEFAULT '', message_type TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', occurred_at TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS notification_events (id INTEGER PRIMARY KEY AUTOINCREMENT, category TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, event_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS contact_events (id TEXT PRIMARY KEY, contact_id TEXT NOT NULL, event TEXT NOT NULL, fields_changed TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, FOREIGN KEY(contact_id) REFERENCES contacts(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS backups (id TEXT PRIMARY KEY, file_path TEXT NOT NULL, created_at TEXT NOT NULL, size_bytes INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS idx_messages_queue ON messages(state, next_attempt_at, created_at);
    CREATE INDEX IF NOT EXISTS idx_contacts_stage ON contacts(funnel_stage);
    CREATE INDEX IF NOT EXISTS idx_inbound_created ON inbound_messages(created_at);
    CREATE INDEX IF NOT EXISTS idx_notifications_created ON notification_events(id);
    CREATE INDEX IF NOT EXISTS idx_provider_status_message ON provider_status_events(provider_message_id, occurred_at);
  `);

  const current = db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get() as { version: number | null };
  let version = Number(current?.version || 0);
  if (version < 1) {
    db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES(1, ?)').run(now());
    version = 1;
  }
  if (version < 2) {
    db.exec('BEGIN IMMEDIATE');
    try {
      addColumn(db, 'messages', 'lease_owner', 'TEXT');
      addColumn(db, 'messages', 'lease_token', 'TEXT');
      addColumn(db, 'messages', 'lease_expires_at', 'TEXT');
      addColumn(db, 'messages', 'send_started_at', 'TEXT');
      db.exec("UPDATE messages SET state='uncertain', error=COALESCE(error, 'Estado processing anterior à migração; confirme no provedor antes de reenviar.'), locked_at=NULL WHERE state='processing' AND lease_token IS NULL");
      db.exec("UPDATE messages SET state='simulated', error=COALESCE(error, 'simulation: nenhum envio real foi feito') WHERE state='sent' AND mode='simulation'");
      db.exec("UPDATE messages SET state='accepted' WHERE state='sent' AND mode<>'simulation'");
      db.exec('CREATE INDEX IF NOT EXISTS idx_messages_lease ON messages(state, lease_expires_at, created_at)');
      db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES(2, ?)').run(now());
      db.exec('COMMIT');
    } catch (cause) {
      db.exec('ROLLBACK');
      throw cause;
    }
    version = 2;
  }
  if (version < 3) {
    db.exec('BEGIN IMMEDIATE');
    try {
      addColumn(db, 'script_versions', 'category', "TEXT NOT NULL DEFAULT ''");
      addColumn(db, 'script_versions', 'product', "TEXT NOT NULL DEFAULT ''");
      addColumn(db, 'script_versions', 'purpose', "TEXT NOT NULL DEFAULT ''");
      db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES(3, ?)').run(now());
      db.exec('COMMIT');
    } catch (cause) {
      db.exec('ROLLBACK');
      throw cause;
    }
  }
  if (version < 4) {
    db.exec('BEGIN IMMEDIATE');
    try {
      addColumn(db, 'messages', 'accepted_at', 'TEXT');
      addColumn(db, 'messages', 'delivered_at', 'TEXT');
      addColumn(db, 'messages', 'read_at', 'TEXT');
      addColumn(db, 'messages', 'failed_at', 'TEXT');
      db.prepare('INSERT INTO schema_migrations(version, applied_at) VALUES(4, ?)').run(now());
      db.exec('COMMIT');
    } catch (cause) {
      db.exec('ROLLBACK');
      throw cause;
    }
  }
  return db;
}

export function json(value: unknown) { return JSON.stringify(value ?? {}); }
export function parse<T = unknown>(value: string | null | undefined, fallback: T): T {
  try { return value ? JSON.parse(value) as T : fallback; } catch { return fallback; }
}
export function reconcileProviderStatus(db: DatabaseSync, providerMessageId: string, failureDetail = '') {
  const events = db.prepare(`SELECT status, occurred_at FROM provider_status_events
    WHERE provider_message_id=? ORDER BY julianday(occurred_at) ASC, occurred_at ASC, created_at ASC`)
    .all(providerMessageId) as Array<{ status: string; occurred_at: string }>;
  const first = (status: string) => events.find(event => event.status === status)?.occurred_at;
  const readAt = first('read') || null;
  const deliveredAt = first('delivered') || readAt;
  const failedAt = first('failed') || null;
  const state = readAt ? 'read' : deliveredAt ? 'delivered' : failedAt ? 'failed' : null;
  if (!state) return { state: null, changed: 0 };

  const error = state === 'failed' ? (failureDetail || 'Falha informada pelo webhook do e-mail.') : null;
  const result = db.prepare(`UPDATE messages SET state=?, delivered_at=?, read_at=?, failed_at=?, error=?, updated_at=?
    WHERE provider_message_id=? AND state IN ('accepted','delivered','read','failed')`)
    .run(state, deliveredAt || null, readAt, state === 'failed' ? failedAt : null, error, now(), providerMessageId);
  if (state === 'failed' && Number(result.changes)) {
    notify(db, 'failure', 'Falha confirmada pelo e-mail', 'O webhook confirmou uma falha de entrega. Revise a mensagem antes de agir.', `webhook.failed:${providerMessageId}`);
  }
  return { state, changed: Number(result.changes) };
}
export function log(db: DatabaseSync, level: string, event: string, details: unknown = {}) {
  db.prepare('INSERT INTO audit_logs(id,level,event,details,created_at) VALUES(?,?,?,?,?)').run(makeId('log'), level, event, json(details), now());
}
export function notify(db: DatabaseSync, category: string, title: string, body: string, eventKey: string) {
  db.prepare('INSERT OR IGNORE INTO notification_events(category,title,body,event_key,created_at) VALUES(?,?,?,?,?)').run(category, title, body, eventKey, now());
}
