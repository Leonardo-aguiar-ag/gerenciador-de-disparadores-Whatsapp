import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import { fileURLToPath } from 'node:url';
import { handleFeatureRoute } from './features.js';
import { createDb, normalizeEmail, isValidEmail, now, makeId, json, parse, log } from './db.js';
import { processQueue as processQueueAtomically, recoverExpiredMessages } from './queue.js';

try { process.loadEnvFile(); } catch { /* .env opcional; variáveis do processo prevalecem. */ }
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
const REPOSITORY = process.env.GITHUB_REPOSITORY || 'Leonardo-aguiar-ag/V11-Disparador';
const VERSION = '11.0.1';
let queueControl: 'running' | 'paused' | 'stopped' = 'running';
const db = createDb();
recoverExpiredMessages(db);
let retryWakeTimer: NodeJS.Timeout | null = null;
const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
const providerEnvFile = path.resolve(process.env.EMAIL_ENV_FILE || '.env');

function publicProviderConfig() {
  const provider = process.env.EMAIL_PROVIDER || 'resend';
  return {
    provider,
    configured: provider === 'gmail' ? Boolean(process.env.EMAIL_SMTP_PASS && process.env.EMAIL_SMTP_USER) : Boolean(process.env.EMAIL_PROVIDER_API_KEY),
    apiUrl: process.env.EMAIL_API_URL || 'https://api.resend.com/emails',
    from: process.env.EMAIL_FROM || process.env.EMAIL_SMTP_USER || '',
    subject: process.env.EMAIL_SUBJECT || ''
  };
}

function saveProviderEnv(values: Record<string, string>) {
  const existing = fs.existsSync(providerEnvFile) ? fs.readFileSync(providerEnvFile, 'utf8') : '';
  const lines = existing.split(/\r?\n/);
  const managed = new Set(['EMAIL_PROVIDER', 'EMAIL_PROVIDER_API_KEY', 'EMAIL_FROM', 'EMAIL_API_URL', 'EMAIL_SUBJECT', 'EMAIL_SMTP_HOST', 'EMAIL_SMTP_PORT', 'EMAIL_SMTP_USER', 'EMAIL_SMTP_PASS']);
  const updated = new Set<string>();
  const output = lines.map(line => {
    const match = line.match(/^\s*([A-Z0-9_]+)\s*=/);
    if (!match || !managed.has(match[1]) || values[match[1]] === undefined) return line;
    updated.add(match[1]);
    return `${match[1]}=${values[match[1]]}`;
  });
  for (const key of managed) {
    if (values[key] !== undefined && !updated.has(key)) output.push(`${key}=${values[key]}`);
  }
  fs.mkdirSync(path.dirname(providerEnvFile), { recursive: true });
  fs.writeFileSync(providerEnvFile, output.join('\n').replace(/\n+$/, '') + '\n', { mode: 0o600 });
}


function send(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers });
  res.end(payload);
}
function error(res: http.ServerResponse, status: number, message: string) { return send(res, status, { error: message }); }
async function body(req: http.IncomingMessage) {
  let data = ''; for await (const chunk of req) { data += chunk; if (data.length > 12_000_000) throw new Error('Payload muito grande'); }
  if (!data) return {};
  try { return JSON.parse(data); } catch { return { raw: data }; }
}
function auth(req: http.IncomingMessage) {
  const origin = req.headers.origin;
  if (typeof origin === 'string') {
    const isExtension = /^chrome-extension:\/\/[a-p]{32}$/.test(origin);
    const isLoopback = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(origin);
    if (!isExtension && !isLoopback) return false;
  }
  const required = process.env.EMAIL_API_KEY;
  return !required || req.headers.authorization === `Bearer ${required}` || req.headers['x-api-key'] === required;
}
function rows(sql: string, ...args: any[]) { return db.prepare(sql).all(...args).map((row: any) => ({ ...row, fields: parse(row.fields, {}), tags: parse(row.tags, []), config: parse(row.config, {}) })); }
function contactRow(row: any) { return row ? { ...row, fields: parse(row.fields, {}), tags: parse(row.tags, []), optedOut: Boolean(row.opted_out), funnelStage: row.funnel_stage, consentSource: row.consent_source, consentAt: row.consent_at, createdAt: row.created_at, updatedAt: row.updated_at } : null; }
function messageRow(row: any) { if (!row) return null; const { lease_token: _leaseToken, lease_owner: _leaseOwner, lease_expires_at: _leaseExpiresAt, ...safe } = row; return { ...safe, to: row.to_email, providerMessageId: row.provider_message_id, createdAt: row.created_at, updatedAt: row.updated_at, nextAttemptAt: row.next_attempt_at }; }

async function runQueue(modeFilter?: string) {
  if (queueControl !== 'running') return { processed: 0, accepted: 0, sent: 0, failed: 0, blocked: 0, cancelled: 0, simulated: 0, uncertain: 0, retried: 0, queueState: queueControl };
  try { return await processQueueAtomically(db, modeFilter, () => queueControl === 'running'); }
  finally { scheduleRetryWake(); }
}

function scheduleRetryWake() {
  if (retryWakeTimer) clearTimeout(retryWakeTimer);
  retryWakeTimer = null;
  if (queueControl !== 'running') return;
  const next = db.prepare("SELECT MIN(next_attempt_at) AS due FROM messages WHERE state='pending' AND next_attempt_at IS NOT NULL").get() as { due: string | null };
  if (!next?.due) return;
  const due = Date.parse(next.due);
  const delay = Number.isFinite(due) ? Math.max(0, due - Date.now()) : 1000;
  retryWakeTimer = setTimeout(async () => {
    retryWakeTimer = null;
    if (queueControl !== 'running') return;
    try { await runQueue(); }
    catch (cause) { log(db, 'error', 'queue.retry_wake_failed', { message: cause instanceof Error ? cause.message : String(cause) }); }
    finally { scheduleRetryWake(); }
  }, delay);
  retryWakeTimer.unref?.();
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`); const method = req.method || 'GET';
  if (url.pathname.startsWith('/api/') && !auth(req)) return error(res, 401, 'API key inválida ou ausente');
  try {
    if (await handleFeatureRoute(req, res, db, url)) return;
    if (method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true, version: VERSION, service: 'v11-email-backend', database: 'sqlite', queue: db.prepare("SELECT COUNT(*) count FROM messages WHERE state IN ('pending','processing')").get().count });
    if (method === 'GET' && url.pathname === '/api/provider/config') return send(res, 200, publicProviderConfig());
    if (method === 'POST' && url.pathname === '/api/provider/config') {
      const b = await body(req);
      const current = publicProviderConfig();
      const provider = b.provider === 'gmail' ? 'gmail' : 'resend';
      const apiKey = String(b.apiKey ?? '').trim();
      const from = String(b.from ?? current.from).trim();
      const apiUrl = String(b.apiUrl ?? current.apiUrl).trim();
      const subject = String(b.subject ?? current.subject).trim();
      const fromAddress = from.match(/<([^>]+)>/)?.[1] || from;
      if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(fromAddress)) return error(res, 400, 'Informe um remetente válido.');
      if (provider === 'gmail') {
        if (!/^[^\s@]+@gmail\.com$/i.test(fromAddress)) return error(res, 400, 'No modo Gmail, use um endereço @gmail.com.');
        if (apiKey && apiKey.replace(/\s/g, '').length < 12) return error(res, 400, 'Informe a senha de aplicativo do Google.');
        if (apiKey) process.env.EMAIL_SMTP_PASS = apiKey.replace(/\s/g, '');
        process.env.EMAIL_SMTP_USER = fromAddress;
        process.env.EMAIL_SMTP_HOST = 'smtp.gmail.com';
        process.env.EMAIL_SMTP_PORT = '465';
      } else {
        if (apiKey && apiKey.length < 10) return error(res, 400, 'A chave da API parece curta demais.');
        let parsedUrl: URL;
        try { parsedUrl = new URL(apiUrl); } catch { return error(res, 400, 'URL da API inválida.'); }
        if (!['http:', 'https:'].includes(parsedUrl.protocol)) return error(res, 400, 'A URL da API deve usar HTTP ou HTTPS.');
        if (apiKey) process.env.EMAIL_PROVIDER_API_KEY = apiKey;
      }
      process.env.EMAIL_PROVIDER = provider;
      process.env.EMAIL_FROM = from;
      process.env.EMAIL_API_URL = apiUrl;
      process.env.EMAIL_SUBJECT = subject;
      saveProviderEnv({ EMAIL_PROVIDER: provider, EMAIL_PROVIDER_API_KEY: process.env.EMAIL_PROVIDER_API_KEY || '', EMAIL_FROM: from, EMAIL_API_URL: apiUrl, EMAIL_SUBJECT: subject, EMAIL_SMTP_HOST: process.env.EMAIL_SMTP_HOST || '', EMAIL_SMTP_PORT: process.env.EMAIL_SMTP_PORT || '', EMAIL_SMTP_USER: process.env.EMAIL_SMTP_USER || '', EMAIL_SMTP_PASS: process.env.EMAIL_SMTP_PASS || '' });
      return send(res, 200, { ok: true, ...publicProviderConfig() });
    }
    if (method === 'GET' && url.pathname === '/api/contacts') { const q = `%${url.searchParams.get('q') || ''}%`; const data = rows('SELECT * FROM contacts WHERE name LIKE ? OR email LIKE ? ORDER BY updated_at DESC LIMIT 500', q, q).map(contactRow); return send(res, 200, { data }); }
    if (method === 'POST' && url.pathname === '/api/contacts') { const b = await body(req); const email = normalizeEmail(b.email); if (!isValidEmail(email)) return error(res, 400, 'E-mail inválido. Use DDI + DDD + endereço.'); const existing: any = db.prepare('SELECT * FROM contacts WHERE email=?').get(email); const t = now(); if (existing) { db.prepare('UPDATE contacts SET name=?, fields=?, tags=?, updated_at=? WHERE id=?').run(b.name || existing.name, json(b.fields || {}), json(b.tags || []), t, existing.id); return send(res, 200, contactRow(db.prepare('SELECT * FROM contacts WHERE id=?').get(existing.id))); } const id = makeId('ct'); db.prepare('INSERT INTO contacts(id,email,name,fields,tags,consent_source,consent_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)').run(id, email, b.name || '', json(b.fields || {}), json(b.tags || []), b.consentSource || null, b.consentSource ? t : null, t, t); return send(res, 201, contactRow(db.prepare('SELECT * FROM contacts WHERE id=?').get(id))); }
    if (method === 'GET' && url.pathname === '/api/scripts') { const data = db.prepare('SELECT * FROM script_versions ORDER BY script_id, version DESC').all().map((x: any) => ({ ...x, content: parse(x.content, []) })); return send(res, 200, { data }); }
    if (method === 'POST' && url.pathname === '/api/scripts') { const b = await body(req); if (!b.scriptId || !b.name) return error(res, 400, 'scriptId e name são obrigatórios'); const latest: any = db.prepare('SELECT MAX(version) version FROM script_versions WHERE script_id=?').get(b.scriptId); const version = Number(latest?.version || 0) + 1; const item = { id: makeId('scr'), scriptId: b.scriptId, version, name: b.name, content: b.content || [], category: String(b.category || '').trim().slice(0,100), product: String(b.product || '').trim().slice(0,100), purpose: String(b.purpose || '').trim().slice(0,200), createdAt: now() }; db.prepare('INSERT INTO script_versions(id,script_id,version,name,content,created_at,category,product,purpose) VALUES(?,?,?,?,?,?,?,?,?)').run(item.id, item.scriptId, item.version, item.name, json(item.content), item.createdAt, item.category, item.product, item.purpose); return send(res, 201, item); }
    if (method === 'DELETE' && url.pathname.startsWith('/api/scripts/')) { const id = decodeURIComponent(url.pathname.slice('/api/scripts/'.length)); const result = db.prepare('DELETE FROM script_versions WHERE id=?').run(id); if (!result.changes) return error(res, 404, 'Versão de script não encontrada'); return send(res, 200, { ok: true, id }); }
    if (method === 'GET' && url.pathname === '/api/campaigns') return send(res, 200, { data: rows('SELECT * FROM campaigns ORDER BY updated_at DESC').map(x => ({ ...x, config: parse(x.config, {}), createdAt: x.created_at, updatedAt: x.updated_at })) });
    if (method === 'POST' && url.pathname === '/api/campaigns') { const b = await body(req); if (!b.name) return error(res, 400, 'Nome da campanha é obrigatório'); const id = makeId('cmp'); const t = now(); db.prepare('INSERT INTO campaigns(id,name,status,mode,body,config,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(id, b.name, b.status || 'draft', b.mode || 'simulation', b.body || '', json(b.config || {}), t, t); return send(res, 201, { id, name: b.name, status: b.status || 'draft', mode: b.mode || 'simulation' }); }
    if (method === 'POST' && /^\/api\/campaigns\/[^/]+\/queue$/.test(url.pathname)) { const id = url.pathname.split('/')[3]; const b = await body(req); const campaign: any = db.prepare('SELECT * FROM campaigns WHERE id=?').get(id); if (!campaign) return error(res, 404, 'Campanha não encontrada'); const savedConfig = parse<Record<string, any>>(campaign.config, {}); const scriptPool: string[] = [...new Set<string>((b.scripts || savedConfig.scriptPool || []).map((x: any) => String(x || '').trim()).filter(Boolean))]; let order = scriptPool.map((_: any, i: number) => i); const shuffle = (a: number[]) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }; shuffle(order); let orderIndex = 0; const nextScript = () => { if (!scriptPool.length) return String(b.body || campaign.body || ''); if (orderIndex >= order.length) { shuffle(order); orderIndex = 0; } return scriptPool[order[orderIndex++]]; }; const contacts = (b.contactIds || []).length ? db.prepare(`SELECT * FROM contacts WHERE id IN (${b.contactIds.map(() => '?').join(',')})`).all(...b.contactIds) : (b.emails || []).length ? db.prepare(`SELECT * FROM contacts WHERE opted_out=0 AND email IN (${b.emails.map(() => '?').join(',')})`).all(...b.emails) : db.prepare('SELECT * FROM contacts WHERE opted_out=0 LIMIT 10000').all(); let queued = 0, skipped = 0; for (const c of contacts as any[]) { if (c.opted_out) { skipped++; continue; } const eventId = `${id}:${c.id}:${b.variant || 'default'}`; try { const fields = parse<Record<string, string>>(c.fields, {}); const selected = nextScript(); const bodyText = selected.replace(/\[NOME\]/gi, c.name).replace(/\[([A-Z0-9_]+)\]/gi, (_: any, k: string) => fields[k.toLowerCase()] || ''); db.prepare('INSERT INTO messages(id,campaign_id,contact_id,to_email,body,mode,state,event_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(makeId('msg'), id, c.id, c.email, bodyText, b.mode || campaign.mode, 'pending', eventId, now(), now()); queued++; } catch { skipped++; } } return send(res, 200, { ok: true, queued, skipped, scriptCount: scriptPool.length, noRepeatCycle: true, simulation: (b.mode || campaign.mode) === 'simulation' }); }
    if (method === 'GET' && url.pathname === '/api/messages') return send(res, 200, { data: db.prepare('SELECT * FROM messages ORDER BY created_at DESC LIMIT 1000').all().map(messageRow) });
    if (method === 'POST' && url.pathname === '/api/messages/control') { const b = await body(req); const action = b.action; if (!['pause', 'resume', 'stop'].includes(action)) return error(res, 400, 'Ação inválida'); queueControl = action === 'pause' ? 'paused' : action === 'stop' ? 'stopped' : 'running'; if (action === 'stop') db.prepare("UPDATE messages SET state='cancelled', error=?, updated_at=? WHERE state='pending'").run('Fila parada pelo operador', now()); scheduleRetryWake(); log(db, 'warn', `queue.${action}`, {}); return send(res, 200, { ok: true, queueState: queueControl }); }
    if (method === 'POST' && url.pathname === '/api/messages/process') return send(res, 200, await runQueue((await body(req)).mode));
    if (method === 'POST' && url.pathname === '/api/messages/retry') {
      const t = now();
      db.exec('BEGIN IMMEDIATE');
      try {
        const campaigns = db.prepare("SELECT DISTINCT campaign_id FROM messages WHERE state='failed' AND attempts < max_attempts AND campaign_id IS NOT NULL").all() as Array<{ campaign_id: string }>;
        const result = db.prepare("UPDATE messages SET state='pending', next_attempt_at=NULL, error=NULL, updated_at=? WHERE state='failed' AND attempts < max_attempts").run(t);
        for (const campaign of campaigns) db.prepare("UPDATE campaigns SET status='queued', updated_at=? WHERE id=?").run(t, campaign.campaign_id);
        db.exec('COMMIT');
        return send(res, 200, { ok: true, requeued: Number(result.changes), campaignsReopened: campaigns.length });
      } catch (cause) { db.exec('ROLLBACK'); throw cause; }
    }
    if (method === 'POST' && url.pathname === '/api/opt-outs') { const b = await body(req); const email = normalizeEmail(b.email); if (!isValidEmail(email)) return error(res, 400, 'E-mail inválido'); const t = now(); db.prepare('INSERT OR IGNORE INTO opt_outs(id,email,reason,source,created_at) VALUES(?,?,?,?,?)').run(makeId('out'), email, b.reason || 'user_request', b.source || 'manual', t); db.prepare('UPDATE contacts SET opted_out=1, updated_at=? WHERE email=?').run(t, email); log(db, 'warn', 'contact.opted_out', { email, source: b.source || 'manual' }); return send(res, 200, { ok: true, email }); }
    if (method === 'GET' && url.pathname === '/api/opt-outs') return send(res, 200, { data: db.prepare('SELECT * FROM opt_outs ORDER BY created_at DESC').all() });
    if (method === 'DELETE' && url.pathname.startsWith('/api/opt-outs/')) { const email = normalizeEmail(url.pathname.split('/').pop()); db.prepare('DELETE FROM opt_outs WHERE email=?').run(email); db.prepare('UPDATE contacts SET opted_out=0, updated_at=? WHERE email=?').run(now(), email); return send(res, 200, { ok: true }); }
    if (method === 'GET' && url.pathname === '/api/logs') return send(res, 200, { data: db.prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT 500').all().map((x: any) => ({ ...x, details: parse(x.details, {}) })) });
    if (method === 'POST' && url.pathname === '/api/backups') {
      const dir = path.resolve(process.env.BACKUP_DIR || './data/backups'); fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `v10-${Date.now()}.json`);
      const data = { version: VERSION, exportedAt: now(), contacts: db.prepare('SELECT * FROM contacts').all(), campaigns: db.prepare('SELECT * FROM campaigns').all(), messages: db.prepare('SELECT * FROM messages').all(), optOuts: db.prepare('SELECT * FROM opt_outs').all(), scriptVersions: db.prepare('SELECT * FROM script_versions').all(), auditLogs: db.prepare('SELECT * FROM audit_logs').all() };
      fs.writeFileSync(file, JSON.stringify(data, null, 2));
      db.prepare('INSERT INTO backups(id,file_path,created_at,size_bytes) VALUES(?,?,?,?)').run(makeId('bak'), file, now(), fs.statSync(file).size);
      return send(res, 201, { ok: true, file, data });
    }
    if (method === 'POST' && url.pathname === '/api/backups/restore') {
      const b = await body(req); const source = b.data || b;
      if (!source || !Array.isArray(source.contacts)) return error(res, 400, 'Backup inválido');
      const t = now(); const counts = { contacts: 0, campaigns: 0, messages: 0, optOuts: 0, scriptVersions: 0, auditLogs: 0 };
      const stored = (value: any, fallback: any) => typeof value === 'string' ? parse(value, fallback) : (value ?? fallback);
      db.exec('BEGIN');
      try {
        for (const c of source.contacts) {
          const email = normalizeEmail(c.email); if (!isValidEmail(email)) continue;
          db.prepare('INSERT OR REPLACE INTO contacts(id,email,name,fields,tags,funnel_stage,opted_out,consent_source,consent_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(c.id || makeId('ct'), email, c.name || '', json(stored(c.fields, {})), json(stored(c.tags, [])), c.funnel_stage || c.funnelStage || 'novo', c.opted_out || c.optedOut ? 1 : 0, c.consent_source || c.consentSource || null, c.consent_at || c.consentAt || null, c.created_at || c.createdAt || t, t);
          counts.contacts++;
        }
        for (const c of source.campaigns || []) {
          if (!c.name) continue;
          db.prepare('INSERT OR REPLACE INTO campaigns(id,name,status,mode,body,config,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').run(c.id || makeId('cmp'), c.name, c.status || 'draft', c.mode || 'simulation', c.body || '', json(stored(c.config, {})), c.created_at || c.createdAt || t, t);
          counts.campaigns++;
        }
        for (const item of source.optOuts || source.opt_outs || []) {
          const email = normalizeEmail(item.email); if (!isValidEmail(email)) continue;
          db.prepare('INSERT OR REPLACE INTO opt_outs(id,email,reason,source,created_at) VALUES(?,?,?,?,?)').run(item.id || makeId('out'), email, item.reason || 'user_request', item.source || 'manual', item.created_at || item.createdAt || t);
          db.prepare('UPDATE contacts SET opted_out=1, updated_at=? WHERE email=?').run(t, email);
          counts.optOuts++;
        }
        for (const m of source.messages || []) {
          const email = normalizeEmail(m.to_email || m.to); if (!isValidEmail(email)) continue;
          db.prepare('INSERT OR REPLACE INTO messages(id,campaign_id,contact_id,to_email,body,mode,state,attempts,max_attempts,next_attempt_at,provider_message_id,event_id,error,created_at,updated_at,locked_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(m.id || makeId('msg'), m.campaign_id || m.campaignId || null, m.contact_id || m.contactId || null, email, m.body || '', m.mode || 'simulation', m.state || 'pending', Number(m.attempts || 0), Number(m.max_attempts || m.maxAttempts || 3), m.next_attempt_at || m.nextAttemptAt || null, m.provider_message_id || m.providerMessageId || null, m.event_id || m.eventId || null, m.error || null, m.created_at || m.createdAt || t, m.updated_at || m.updatedAt || t, m.locked_at || m.lockedAt || null);
          counts.messages++;
        }
        for (const s of source.scriptVersions || source.script_versions || []) {
          if (!s.script_id && !s.scriptId) continue;
          db.prepare('INSERT OR REPLACE INTO script_versions(id,script_id,version,name,content,created_at,category,product,purpose) VALUES(?,?,?,?,?,?,?,?,?)').run(s.id || makeId('scr'), s.script_id || s.scriptId, Number(s.version || 1), s.name || 'Scripts', json(stored(s.content, [])), s.created_at || s.createdAt || t, String(s.category || ''), String(s.product || ''), String(s.purpose || ''));
          counts.scriptVersions++;
        }
        for (const item of source.auditLogs || source.audit_logs || []) {
          db.prepare('INSERT OR REPLACE INTO audit_logs(id,level,event,details,created_at) VALUES(?,?,?,?,?)').run(item.id || makeId('log'), item.level || 'info', item.event || 'backup.imported', json(stored(item.details, {})), item.created_at || item.createdAt || t);
          counts.auditLogs++;
        }
        db.exec('COMMIT');
        log(db, 'warn', 'backup.restored', counts);
        return send(res, 200, { ok: true, restored: counts.contacts, collections: counts });
      } catch (e) { db.exec('ROLLBACK'); throw e; }
    }
    if (method === 'GET' && url.pathname === '/api/updates/check') { const response = await fetch(`https://api.github.com/repos/${REPOSITORY}/releases/latest`, { headers: { 'user-agent': 'gerenciador-disparadores-v11' } }); if (!response.ok) return send(res, 200, { currentVersion: VERSION, available: false, message: 'Nenhuma release publicada ainda.' }); const release: any = await response.json(); const latestVersion = String(release.tag_name || '').replace(/^v/, ''); const parts = (value: string) => value.split('.').map(x => Number.parseInt(x, 10) || 0); const latest = parts(latestVersion), current = parts(VERSION); let comparison = 0; for (let i = 0; i < Math.max(latest.length, current.length); i++) { if ((latest[i] || 0) !== (current[i] || 0)) { comparison = (latest[i] || 0) > (current[i] || 0) ? 1 : -1; break; } } return send(res, 200, { currentVersion: VERSION, latestVersion, available: comparison > 0, notes: release.body || '', url: release.html_url, publishedAt: release.published_at }); }
    if (url.pathname.startsWith('/api/')) return error(res, 404, 'Rota não encontrada');
    if (method === 'GET') { const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1); const target = path.resolve(publicDir, file); if (!(target === publicDir || target.startsWith(publicDir + path.sep)) || !fs.existsSync(target)) return error(res, 404, 'Não encontrado'); res.writeHead(200, { 'content-type': target.endsWith('.html') ? 'text/html; charset=utf-8' : 'text/plain; charset=utf-8' }); return res.end(fs.readFileSync(target)); }
    return error(res, 404, 'Não encontrado');
  } catch (e) { log(db, 'error', 'request.failed', { path: url.pathname, message: e.message }); return error(res, 500, e.message || 'Erro interno'); }
}

export const server = http.createServer(handle);
scheduleRetryWake();
if (process.argv[1]?.endsWith('server.js') || process.argv[1]?.endsWith('server.ts')) server.listen(PORT, HOST, () => console.log(`V11 backend ouvindo em http://${HOST}:${PORT}`));
