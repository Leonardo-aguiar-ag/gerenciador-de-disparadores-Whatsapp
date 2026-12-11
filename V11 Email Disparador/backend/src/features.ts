import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { analyzeContactList } from '../../shared/list-validation.js';
import { isValidEmail, normalizeEmail, now, makeId, json, parse, log, notify, reconcileProviderStatus } from './db.js';

function reply(res: ServerResponse, status: number, value: unknown, contentType = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'content-type': contentType, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(contentType.startsWith('application/json') ? JSON.stringify(value) : String(value));
}

async function readRaw(req: IncomingMessage, maxBytes = 12_000_000) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw new Error('Payload muito grande');
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJson(req: IncomingMessage) {
  const raw = await readRaw(req);
  if (!raw) return {} as Record<string, any>;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch {
    throw new Error('JSON inválido');
  }
}

function normalizeImportRow(item: any, defaultCountry: string) {
  const rawEmail = String(item?.rawEmail ?? item?.email ?? item?.rawPhone ?? item?.phone ?? '').trim();
  const email = normalizeEmail(rawEmail, defaultCountry);
  const fields = item?.fields && typeof item.fields === 'object' && !Array.isArray(item.fields) ? item.fields : {};
  const tags = Array.isArray(item?.tags) ? item.tags : typeof item?.tags === 'string' ? item.tags.split(/[;,]/) : [];
  return {
    rawEmail,
    email,
    valid: isValidEmail(rawEmail, defaultCountry),
    name: String(item?.name ?? '').trim(),
    fields,
    tags: tags.map((tag: unknown) => String(tag).trim()).filter(Boolean)
  };
}

function importRows(input: Record<string, any>, defaultCountry: string) {
  if (Array.isArray(input.rows)) return input.rows.map((item: any) => normalizeImportRow(item, defaultCountry));
  const analysis = analyzeContactList(String(input.csv ?? input.raw ?? ''), { defaultCountry });
  return analysis.rows.filter(row => !row.isHeader).map(row => normalizeImportRow(row, defaultCountry));
}

function mergedFields(previous: Record<string, unknown>, incoming: Record<string, unknown>) {
  const merged = { ...previous };
  const changed: string[] = [];
  for (const [key, value] of Object.entries(incoming)) {
    if (value == null || String(value).trim() === '') continue;
    if (merged[key] !== value) changed.push(key);
    merged[key] = value;
  }
  return { merged, changed };
}

function metrics(db: DatabaseSync) {
  const row = db.prepare(`SELECT
    COUNT(CASE WHEN state NOT IN ('pending','processing','sending') THEN 1 END) AS processed,
    COUNT(CASE WHEN accepted_at IS NOT NULL OR state IN ('accepted','delivered','read') THEN 1 END) AS accepted,
    COUNT(CASE WHEN delivered_at IS NOT NULL OR state IN ('delivered','read') THEN 1 END) AS delivered,
    COUNT(CASE WHEN read_at IS NOT NULL OR state='read' THEN 1 END) AS read,
    COUNT(CASE WHEN state='failed' THEN 1 END) AS failed,
    COUNT(CASE WHEN state='blocked' THEN 1 END) AS blocked,
    COUNT(CASE WHEN state='uncertain' THEN 1 END) AS uncertain,
    COUNT(CASE WHEN state='simulated' THEN 1 END) AS simulated,
    COUNT(*) AS messages
    FROM messages`).get() as Record<string, number>;
  const replies = Number((db.prepare('SELECT COUNT(*) AS count FROM inbound_messages').get() as { count: number }).count || 0);
  const responders = Number((db.prepare(`SELECT COUNT(DISTINCT inbound.email) AS count FROM inbound_messages AS inbound
    WHERE inbound.email IS NOT NULL AND inbound.email<>''
      AND EXISTS (SELECT 1 FROM messages WHERE messages.to_email=inbound.email
        AND (messages.delivered_at IS NOT NULL OR messages.state IN ('delivered','read'))
        AND julianday(inbound.occurred_at) BETWEEN julianday(COALESCE(messages.delivered_at,messages.updated_at))
          AND julianday(COALESCE(messages.delivered_at,messages.updated_at), '+30 days'))`).get() as { count: number }).count || 0);
  const deliveredEmails = Number((db.prepare("SELECT COUNT(DISTINCT to_email) AS count FROM messages WHERE delivered_at IS NOT NULL OR state IN ('delivered','read')").get() as { count: number }).count || 0);
  const contacts = Number((db.prepare('SELECT COUNT(*) AS count FROM contacts').get() as { count: number }).count || 0);
  const campaigns = Number((db.prepare('SELECT COUNT(*) AS count FROM campaigns').get() as { count: number }).count || 0);
  const optOuts = Number((db.prepare('SELECT COUNT(*) AS count FROM opt_outs').get() as { count: number }).count || 0);
  const accepted = Number(row.accepted || 0);
  const delivered = Number(row.delivered || 0);
  return {
    processed: Number(row.processed || 0), accepted, delivered, read: Number(row.read || 0),
    responded: replies, responders, failed: Number(row.failed || 0), blocked: Number(row.blocked || 0),
    uncertain: Number(row.uncertain || 0), simulated: Number(row.simulated || 0), messages: Number(row.messages || 0),
    contacts, campaigns, optOuts,
    deliveryRate: accepted ? Math.round(delivered / accepted * 10000) / 100 : 0,
    responseRate: deliveredEmails ? Math.round(responders / deliveredEmails * 10000) / 100 : 0
  };
}

function epochIso(value: unknown) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return now();
  return new Date(seconds * 1000).toISOString();
}

function extractInboundText(message: any) {
  const type = String(message?.type || 'unknown');
  const body = message?.text?.body ?? message?.button?.text ?? message?.interactive?.button_reply?.title ?? message?.interactive?.list_reply?.title ?? '';
  return { type, body: String(body).slice(0, 5000) };
}

function verifySignature(raw: string, signature: string | undefined, secret: string) {
  if (!signature || !/^sha256=[a-f0-9]{64}$/i.test(signature)) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(raw, 'utf8').digest('hex')}`);
  const received = Buffer.from(signature);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

function handleWebhookGet(url: URL, res: ServerResponse) {
  const mode = url.searchParams.get('hub.mode');
  const token = url.searchParams.get('hub.verify_token');
  const challenge = url.searchParams.get('hub.challenge');
  if (mode === 'subscribe' && process.env.EMAIL_WEBHOOK_VERIFY_TOKEN && token === process.env.EMAIL_WEBHOOK_VERIFY_TOKEN && challenge) {
    return reply(res, 200, challenge, 'text/plain; charset=utf-8');
  }
  return reply(res, 403, 'Webhook verification failed', 'text/plain; charset=utf-8');
}

async function handleWebhookPost(req: IncomingMessage, res: ServerResponse, db: DatabaseSync) {
  const secret = process.env.EMAIL_WEBHOOK_SECRET;
  if (!secret) return reply(res, 503, { error: 'EMAIL_WEBHOOK_SECRET não foi configurado.' });
  const raw = await readRaw(req, 2_000_000);
  const signatureHeader = req.headers['x-hub-signature-256'];
  const signature = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
  if (!verifySignature(raw, signature, secret)) return reply(res, 401, { error: 'Assinatura X-Hub-Signature-256 inválida.' });
  let payload: any;
  try { payload = JSON.parse(raw); } catch { return reply(res, 400, { error: 'JSON inválido.' }); }
  if (payload?.object !== 'email_business_account' || !Array.isArray(payload.entry)) return reply(res, 400, { error: 'Payload e-mail webhook inválido.' });

  let accepted = 0;
  let duplicates = 0;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const entry of payload.entry) {
      for (const change of entry?.changes || []) {
        const value = change?.value || {};
        for (const status of value.statuses || []) {
          const providerId = String(status?.id || '');
          const statusName = String(status?.status || '').toLowerCase();
          if (!providerId || !['sent', 'delivered', 'read', 'failed'].includes(statusName)) continue;
          const eventId = `status:${providerId}:${statusName}:${String(status.timestamp || '')}`;
          const eventTime = epochIso(status.timestamp);
          const insert = db.prepare('INSERT OR IGNORE INTO webhook_events(event_id,payload,created_at) VALUES(?,?,?)').run(eventId, json({ type: 'status', providerMessageId: providerId, status: statusName, occurredAt: eventTime }), now());
          if (Number(insert.changes) !== 1) { duplicates++; continue; }
          db.prepare('INSERT OR IGNORE INTO provider_status_events(event_id,provider_message_id,status,occurred_at,created_at) VALUES(?,?,?,?,?)').run(eventId, providerId, statusName, eventTime, now());
          const detail = statusName === 'failed' && Array.isArray(status.errors)
            ? status.errors.map((item: any) => String(item.title || item.message || item.code || '')).filter(Boolean).join('; ').slice(0, 500)
            : '';
          reconcileProviderStatus(db, providerId, detail);
          accepted++;
        }
        const contactNames = new Map<string, string>((value.contacts || []).map((item: any) => [String(item.wa_id || ''), String(item.profile?.name || '').slice(0, 200)]));
        for (const message of value.messages || []) {
          const messageId = String(message?.id || '');
          if (!messageId) continue;
          const eventId = `inbound:${messageId}`;
          const insert = db.prepare('INSERT OR IGNORE INTO webhook_events(event_id,payload,created_at) VALUES(?,?,?)').run(eventId, json({ type: 'inbound', messageId }), now());
          if (Number(insert.changes) !== 1) { duplicates++; continue; }
          const senderId = String(message.from || '').slice(0, 40);
          const email = isValidEmail(senderId) ? normalizeEmail(senderId) : null;
          const { type, body: text } = extractInboundText(message);
          const occurredAt = epochIso(message.timestamp);
          const name = contactNames.get(senderId) || '';
          db.prepare(`INSERT OR IGNORE INTO inbound_messages(message_id,sender_id,email,name,message_type,body,occurred_at,created_at)
            VALUES(?,?,?,?,?,?,?,?)`).run(messageId, senderId, email, name, type, text, occurredAt, now());
          notify(db, 'reply', 'Nova resposta recebida', 'Uma mensagem de entrada foi recebida pelo e-mail. Consulte o painel de respostas.', `inbound.reply:${messageId}`);
          log(db, 'info', 'webhook.inbound_received', { messageId, messageType: type });
          accepted++;
        }
      }
    }
    db.exec('COMMIT');
  } catch (cause) {
    db.exec('ROLLBACK');
    throw cause;
  }
  return reply(res, 200, { ok: true, accepted, duplicates });
}

function handleImportPreview(input: Record<string, any>, res: ServerResponse) {
  const defaultCountry = process.env.DEFAULT_COUNTRY || '55';
  const all = importRows(input, defaultCountry);
  const valid = all.filter(item => item.valid);
  const unique = new Map<string, ReturnType<typeof normalizeImportRow>>();
  for (const item of valid) if (!unique.has(item.email)) unique.set(item.email, item);
  return reply(res, 200, {
    total: all.length,
    valid: valid.length,
    invalid: all.length - valid.length,
    duplicates: valid.length - unique.size,
    preview: all.slice(0, 20),
    rows: [...unique.values()]
  });
}

function handleImportCommit(input: Record<string, any>, res: ServerResponse, db: DatabaseSync) {
  const defaultCountry = process.env.DEFAULT_COUNTRY || '55';
  const all = importRows(input, defaultCountry);
  let created = 0;
  let updated = 0;
  let invalid = 0;
  let duplicates = 0;
  const seen = new Set<string>();
  const t = now();
  db.exec('BEGIN IMMEDIATE');
  try {
    for (const item of all) {
      if (!item.valid) { invalid++; continue; }
      if (seen.has(item.email)) duplicates++;
      seen.add(item.email);
      const old = db.prepare('SELECT * FROM contacts WHERE email=?').get(item.email) as Record<string, any> | undefined;
      if (old) {
        const oldFields = parse<Record<string, unknown>>(old.fields, {});
        const { merged: fields, changed } = mergedFields(oldFields, item.fields);
        const oldTags = parse<unknown[]>(old.tags, []).map(value => String(value));
        const tags = [...new Set([...oldTags, ...item.tags])];
        const name = item.name || old.name || '';
        const changedKeys = [...changed];
        if (item.name && item.name !== old.name) changedKeys.push('name');
        if (tags.length !== oldTags.length) changedKeys.push('tags');
        db.prepare('UPDATE contacts SET name=?, fields=?, tags=?, updated_at=? WHERE id=?').run(name, json(fields), json(tags), t, old.id);
        if (changedKeys.length) db.prepare('INSERT INTO contact_events(id,contact_id,event,fields_changed,created_at) VALUES(?,?,?,?,?)').run(makeId('evt'), old.id, 'contact.import_merged', json([...new Set(changedKeys)]), t);
        updated++;
      } else {
        const id = makeId('ct');
        db.prepare(`INSERT INTO contacts(id,email,name,fields,tags,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?)`).run(id, item.email, item.name, json(item.fields), json([...new Set(item.tags)]), t, t);
        db.prepare('INSERT INTO contact_events(id,contact_id,event,fields_changed,created_at) VALUES(?,?,?,?,?)').run(makeId('evt'), id, 'contact.imported', json(Object.keys(item.fields)), t);
        created++;
      }
    }
    db.exec('COMMIT');
  } catch (cause) {
    db.exec('ROLLBACK');
    throw cause;
  }
  log(db, 'info', 'contacts.imported', { created, updated, invalid, duplicates });
  return reply(res, 200, { ok: true, created, updated, invalid, duplicates });
}

export async function handleFeatureRoute(req: IncomingMessage, res: ServerResponse, db: DatabaseSync, url: URL) {
  const method = req.method || 'GET';
  if (url.pathname === '/webhooks/email' && method === 'GET') { handleWebhookGet(url, res); return true; }
  if (url.pathname === '/webhooks/email' && method === 'POST') { await handleWebhookPost(req, res, db); return true; }
  if (url.pathname === '/api/import/preview' && method === 'POST') { handleImportPreview(await readJson(req), res); return true; }
  if (url.pathname === '/api/import/commit' && method === 'POST') { handleImportCommit(await readJson(req), res, db); return true; }
  if ((url.pathname === '/api/dashboard' || url.pathname === '/api/metrics') && method === 'GET') {
    const stats = metrics(db);
    if (url.pathname === '/api/metrics') { reply(res, 200, stats); return true; }
    const byStateRows = db.prepare('SELECT state, COUNT(*) AS count FROM messages GROUP BY state').all() as Array<{ state: string; count: number }>;
    reply(res, 200, { version: '11.0.1', ...stats, byState: Object.fromEntries(byStateRows.map(item => [item.state, Number(item.count)])), mode: process.env.EMAIL_PROVIDER_API_KEY ? 'email_api' : 'simulation' });
    return true;
  }
  if (url.pathname === '/api/notifications' && method === 'GET') {
    const afterId = Math.max(0, Number(url.searchParams.get('after') || 0) || 0);
    const data = db.prepare('SELECT id,category,title,body,event_key,created_at FROM notification_events WHERE id>? ORDER BY id ASC LIMIT 100').all(afterId);
    reply(res, 200, { data });
    return true;
  }
  if (url.pathname === '/api/inbound' && method === 'GET') {
    const data = db.prepare('SELECT message_id AS messageId,email,name,message_type AS messageType,body,occurred_at AS occurredAt,created_at AS createdAt FROM inbound_messages ORDER BY occurred_at DESC LIMIT 200').all();
    reply(res, 200, { data });
    return true;
  }
  return false;
}
