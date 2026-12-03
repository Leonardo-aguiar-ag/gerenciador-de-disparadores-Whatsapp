import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createHmac } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'v11-'));
process.env.DB_FILE = path.join(dir, 'v11.sqlite');
process.env.BACKUP_DIR = path.join(dir, 'backups');
process.env.PORT = '0';
await import('../dist/server.js');
const { server } = await import('../dist/server.js');
await new Promise(resolve => server.listen(0, resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const request = (url, options) => fetch(base + url, { headers: { 'content-type': 'application/json' }, ...options }).then(async r => ({ status: r.status, body: await r.json() }));
const { isValidPhone, normalizePhone } = await import('../dist/db.js');

test.after(() => server.close());

test('health e dashboard', async () => { const h = await request('/health'); assert.equal(h.body.version, '11.0.1'); const d = await request('/api/dashboard'); assert.equal(d.body.mode, 'simulation'); });
test('API local bloqueia chamadas cross-site mesmo sem chave global configurada', async () => { const previous = process.env.V10_API_KEY; delete process.env.V10_API_KEY; const response = await fetch(`${base}/api/messages/process`, { method: 'POST', headers: { origin: 'https://malicious.example', 'content-type': 'text/plain' }, body: '{}' }); assert.equal(response.status, 401); if (previous !== undefined) process.env.V10_API_KEY = previous; });
test('backend bloqueia telefone curto e sequências numéricas sem estrutura válida', () => { assert.equal(isValidPhone('85999999999'), true); assert.equal(normalizePhone('85999999999'), '5585999999999'); assert.equal(isValidPhone('00000000000'), false); assert.equal(isValidPhone('1234'), false); });
test('importação, opt-out e fila em simulação', async () => { const p = await request('/api/import/preview', { method: 'POST', body: JSON.stringify({ csv: '5511999999999;Maria\n5511888888888;João\n5511999999999;Duplicado' }) }); assert.equal(p.body.valid, 3); assert.equal(p.body.duplicates, 1); const c = await request('/api/import/commit', { method: 'POST', body: JSON.stringify({ rows: p.body.rows }) }); assert.equal(c.body.created, 2); const camp = await request('/api/campaigns', { method: 'POST', body: JSON.stringify({ name: 'Teste V11', body: 'Olá [NOME]', mode: 'simulation' }) }); assert.equal(camp.status, 201); const q = await request(`/api/campaigns/${camp.body.id}/queue`, { method: 'POST', body: JSON.stringify({ body: 'Olá [NOME]', mode: 'simulation' }) }); assert.equal(q.body.queued, 2); const o = await request('/api/opt-outs', { method: 'POST', body: JSON.stringify({ phone: '5511999999999' }) }); assert.equal(o.body.ok, true); const r = await request('/api/messages/process', { method: 'POST', body: JSON.stringify({ mode: 'simulation' }) }); assert.equal(r.body.blocked, 1); assert.equal(r.body.cancelled, 0); assert.equal(r.body.simulated, 1); });

test('scripts usam variações distintas antes de repetir o ciclo', async () => { const contacts = await request('/api/contacts'); const camp = await request('/api/campaigns', { method: 'POST', body: JSON.stringify({ name: 'Variações', mode: 'simulation' }) }); const scripts = ['A [NOME]', 'B [NOME]', 'C [NOME]']; const q = await request(`/api/campaigns/${camp.body.id}/queue`, { method: 'POST', body: JSON.stringify({ scripts, contactIds: contacts.body.data.slice(0, 3).map(x => x.id), mode: 'simulation' }) }); assert.equal(q.body.scriptCount, 3); const messages = await request('/api/messages'); const selected = messages.body.data.filter(x => x.campaign_id === camp.body.id).map(x => x.body); assert.equal(new Set(selected).size, selected.length); });
test('scripts preservam metadados de categoria, produto e finalidade no histórico de versões', async () => { const saved = await request('/api/scripts', { method: 'POST', body: JSON.stringify({ scriptId: 'teste-scripts', name: 'Teste Scripts', content: ['{Oi|Olá} [NOME]', 'Segunda mensagem'], category: 'renovação', product: 'plano saúde', purpose: 'retorno' }) }); assert.equal(saved.status, 201); assert.equal(saved.body.version, 1); const listed = await request('/api/scripts'); const item = listed.body.data.find(x => x.id === saved.body.id); assert.deepEqual(item.content, ['{Oi|Olá} [NOME]', 'Segunda mensagem']); assert.equal(item.category, 'renovação'); assert.equal(item.product, 'plano saúde'); assert.equal(item.purpose, 'retorno'); const removed = await request(`/api/scripts/${encodeURIComponent(saved.body.id)}`, { method: 'DELETE' }); assert.equal(removed.body.ok, true); const after = await request('/api/scripts'); assert.equal(after.body.data.some(x => x.id === saved.body.id), false); });

test('controles de fila pausam, retomam e param com segurança', async () => { const pause = await request('/api/messages/control', { method: 'POST', body: JSON.stringify({ action: 'pause' }) }); assert.equal(pause.body.queueState, 'paused'); const paused = await request('/api/messages/process', { method: 'POST', body: JSON.stringify({ mode: 'simulation' }) }); assert.equal(paused.body.queueState, 'paused'); const resume = await request('/api/messages/control', { method: 'POST', body: JSON.stringify({ action: 'resume' }) }); assert.equal(resume.body.queueState, 'running'); const stop = await request('/api/messages/control', { method: 'POST', body: JSON.stringify({ action: 'stop' }) }); assert.equal(stop.body.queueState, 'stopped'); });

test('backup inclui coleções e restauração reimporta o conteúdo sem corromper JSON', async () => {
  const script = await request('/api/scripts', { method: 'POST', body: JSON.stringify({ scriptId: 'backup-meta', name: 'Metadados', content: ['Olá [NOME]'], category: 'renovação', product: 'plano saúde', purpose: 'retorno' }) });
  const backup = await request('/api/backups', { method: 'POST', body: '{}' });
  assert.equal(backup.status, 201);
  for (const key of ['contacts', 'campaigns', 'messages', 'optOuts', 'scriptVersions', 'auditLogs']) assert.ok(Array.isArray(backup.body.data[key]), `backup deve conter ${key}`);
  const savedScript = backup.body.data.scriptVersions.find(item => item.id === script.body.id);
  assert.equal(savedScript.category, 'renovação');
  assert.equal(savedScript.product, 'plano saúde');
  assert.equal(savedScript.purpose, 'retorno');
  const restored = await request('/api/backups/restore', { method: 'POST', body: JSON.stringify(backup.body.data) });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.collections.contacts, backup.body.data.contacts.length);
  assert.equal(restored.body.collections.campaigns, backup.body.data.campaigns.length);
  assert.equal(restored.body.collections.messages, backup.body.data.messages.length);
  const restoredScript = (await request('/api/scripts')).body.data.find(item => item.id === script.body.id);
  assert.equal(restoredScript.category, 'renovação');
  assert.equal(restoredScript.product, 'plano saúde');
  assert.equal(restoredScript.purpose, 'retorno');
});


test('lease expirado antes do envio é recuperado; envio iniciado expirado vira uncertain', async () => {
  await request('/api/messages/control', { method: 'POST', body: JSON.stringify({ action: 'stop' }) });
  await request('/api/messages/control', { method: 'POST', body: JSON.stringify({ action: 'resume' }) });
  const contact = await request('/api/contacts', { method: 'POST', body: JSON.stringify({ phone: '5511999333444', name: 'Lease seguro' }) });
  const campaign = await request('/api/campaigns', { method: 'POST', body: JSON.stringify({ name: 'Recuperação lease', body: 'Teste', mode: 'simulation' }) });
  await request(`/api/campaigns/${campaign.body.id}/queue`, { method: 'POST', body: JSON.stringify({ contactIds: [contact.body.id], body: 'Teste', mode: 'simulation' }) });

  const db = new DatabaseSync(process.env.DB_FILE);
  const message = db.prepare('SELECT id FROM messages WHERE campaign_id=?').get(campaign.body.id);
  db.prepare(`UPDATE messages SET state='processing', lease_owner='crashed-worker', lease_token='pre-send-token',
    lease_expires_at=?, locked_at=? WHERE id=?`).run(new Date(Date.now() - 5000).toISOString(), new Date(Date.now() - 65000).toISOString(), message.id);
  const recovered = await request('/api/messages/process', { method: 'POST', body: JSON.stringify({ mode: 'simulation' }) });
  assert.equal(recovered.body.simulated, 1);
  assert.equal(db.prepare('SELECT state FROM messages WHERE id=?').get(message.id).state, 'simulated');

  const second = await request('/api/contacts', { method: 'POST', body: JSON.stringify({ phone: '5511999333555', name: 'Lease incerto' }) });
  const secondCampaign = await request('/api/campaigns', { method: 'POST', body: JSON.stringify({ name: 'Envio incerto', body: 'Teste', mode: 'cloud_api' }) });
  await request(`/api/campaigns/${secondCampaign.body.id}/queue`, { method: 'POST', body: JSON.stringify({ contactIds: [second.body.id], body: 'Teste', mode: 'cloud_api' }) });
  const uncertain = db.prepare('SELECT id FROM messages WHERE campaign_id=?').get(secondCampaign.body.id);
  db.prepare(`UPDATE messages SET state='sending', attempts=1, lease_owner='crashed-worker', lease_token='post-start-token',
    lease_expires_at=?, send_started_at=? WHERE id=?`).run(new Date(Date.now() - 5000).toISOString(), new Date(Date.now() - 65000).toISOString(), uncertain.id);
  const noBlindRetry = await request('/api/messages/process', { method: 'POST', body: JSON.stringify({ mode: 'simulation' }) });
  assert.equal(noBlindRetry.body.processed, 0);
  assert.equal(db.prepare('SELECT state FROM messages WHERE id=?').get(uncertain.id).state, 'uncertain');
  db.close();
});

test('duas requisições simultâneas não duplicam o mesmo POST à Cloud API', async () => {
  await request('/api/messages/control', { method: 'POST', body: JSON.stringify({ action: 'stop' }) });
  await request('/api/messages/control', { method: 'POST', body: JSON.stringify({ action: 'resume' }) });
  const contact = await request('/api/contacts', { method: 'POST', body: JSON.stringify({ phone: '5511999444666', name: 'Concorrência' }) });
  const campaign = await request('/api/campaigns', { method: 'POST', body: JSON.stringify({ name: 'Concorrência', body: 'Teste', mode: 'cloud_api' }) });
  await request(`/api/campaigns/${campaign.body.id}/queue`, { method: 'POST', body: JSON.stringify({ contactIds: [contact.body.id], body: 'Teste', mode: 'cloud_api' }) });

  const originalFetch = globalThis.fetch;
  const oldToken = process.env.WHATSAPP_TOKEN;
  const oldPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  process.env.WHATSAPP_TOKEN = 'test-token';
  process.env.WHATSAPP_PHONE_NUMBER_ID = 'test-number';
  let sends = 0;
  let markEntered;
  let releaseSend;
  const entered = new Promise(resolve => { markEntered = resolve; });
  const gate = new Promise(resolve => { releaseSend = resolve; });
  globalThis.fetch = async url => {
    if (String(url).startsWith('https://graph.facebook.com/')) {
      sends++;
      markEntered();
      await gate;
      return new Response(JSON.stringify({ messages: [{ id: 'wamid.test-unique' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return originalFetch(url);
  };
  const localPost = () => originalFetch(`${base}/api/messages/process`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'cloud_api' }) }).then(async response => ({ status: response.status, body: await response.json() }));
  try {
    const first = localPost();
    await entered;
    const second = localPost();
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(sends, 1);
    releaseSend();
    const results = await Promise.all([first, second]);
    assert.equal(results[0].status, 200);
    assert.equal(results[0].body.accepted, 1);
    assert.equal(results[1].body.accepted, 1);
    const db = new DatabaseSync(process.env.DB_FILE);
    const stored = db.prepare('SELECT state, provider_message_id, lease_token FROM messages WHERE campaign_id=?').get(campaign.body.id);
    assert.equal(stored.state, 'accepted');
    assert.equal(stored.provider_message_id, 'wamid.test-unique');
    assert.equal(stored.lease_token, null);
    db.close();
  } finally {
    releaseSend?.();
    globalThis.fetch = originalFetch;
    if (oldToken === undefined) delete process.env.WHATSAPP_TOKEN; else process.env.WHATSAPP_TOKEN = oldToken;
    if (oldPhoneId === undefined) delete process.env.WHATSAPP_PHONE_NUMBER_ID; else process.env.WHATSAPP_PHONE_NUMBER_ID = oldPhoneId;
  }
});

test('Cloud API agenda retry para 429 e preserva 408 como resultado incerto', async () => {
  const originalFetch = globalThis.fetch;
  const oldToken = process.env.WHATSAPP_TOKEN;
  const oldPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  process.env.WHATSAPP_TOKEN = 'test-token'; process.env.WHATSAPP_PHONE_NUMBER_ID = 'test-number';
  const contact = await request('/api/contacts', { method: 'POST', body: JSON.stringify({ phone: '5511999444777', name: 'Retry 429' }) });
  const campaign = await request('/api/campaigns', { method: 'POST', body: JSON.stringify({ name: 'Retry 429', body: 'Teste', mode: 'cloud_api' }) });
  await request(`/api/campaigns/${campaign.body.id}/queue`, { method: 'POST', body: JSON.stringify({ contactIds: [contact.body.id], body: 'Teste', mode: 'cloud_api' }) });
  let code = 429;
  globalThis.fetch = async (url, ...args) => String(url).startsWith('https://graph.facebook.com/')
    ? code === 200
      ? new Response(JSON.stringify({ messages: [{ id: 'wamid.retry-auto' }] }), { status: 200, headers: { 'content-type': 'application/json' } })
      : new Response(JSON.stringify({ error: { code: 4, message: 'rate limit' } }), { status: code, headers: { 'content-type': 'application/json', 'retry-after': '2' } })
    : originalFetch(url, ...args);
  try {
    const retried = await request('/api/messages/process', { method: 'POST', body: JSON.stringify({ mode: 'cloud_api' }) });
    assert.equal(retried.body.retried, 1);
    const db = new DatabaseSync(process.env.DB_FILE);
    const pending = db.prepare('SELECT state, attempts, next_attempt_at FROM messages WHERE campaign_id=?').get(campaign.body.id);
    assert.equal(pending.state, 'pending'); assert.equal(pending.attempts, 1);
    assert.ok(Date.parse(pending.next_attempt_at) >= Date.now() + 1700, 'Retry-After/backoff deve ser respeitado');
    const secondContact = await request('/api/contacts', { method: 'POST', body: JSON.stringify({ phone: '5511999444888', name: 'Timeout 408' }) });
    const secondCampaign = await request('/api/campaigns', { method: 'POST', body: JSON.stringify({ name: 'Timeout 408', body: 'Teste', mode: 'cloud_api' }) });
    await request(`/api/campaigns/${secondCampaign.body.id}/queue`, { method: 'POST', body: JSON.stringify({ contactIds: [secondContact.body.id], body: 'Teste', mode: 'cloud_api' }) });
    code = 408;
    const uncertain = await request('/api/messages/process', { method: 'POST', body: JSON.stringify({ mode: 'cloud_api' }) });
    assert.equal(uncertain.body.uncertain, 1);
    assert.equal(db.prepare('SELECT state FROM messages WHERE campaign_id=?').get(secondCampaign.body.id).state, 'uncertain');
    code = 200;
    await new Promise(resolve => setTimeout(resolve, 2300));
    const autoRetried = db.prepare('SELECT state, attempts, provider_message_id FROM messages WHERE campaign_id=?').get(campaign.body.id);
    assert.equal(autoRetried.state, 'accepted', 'worker deve reprocessar ao vencer next_attempt_at');
    assert.equal(autoRetried.attempts, 2);
    assert.equal(autoRetried.provider_message_id, 'wamid.retry-auto');
    db.close();
  } finally {
    globalThis.fetch = originalFetch;
    if (oldToken === undefined) delete process.env.WHATSAPP_TOKEN; else process.env.WHATSAPP_TOKEN = oldToken;
    if (oldPhoneId === undefined) delete process.env.WHATSAPP_PHONE_NUMBER_ID; else process.env.WHATSAPP_PHONE_NUMBER_ID = oldPhoneId;
  }
});

test('retry manual reabre campanha e finalização recalcula o status após sucesso', async () => {
  const originalFetch = globalThis.fetch;
  const oldToken = process.env.WHATSAPP_TOKEN; const oldPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  process.env.WHATSAPP_TOKEN = 'test-token'; process.env.WHATSAPP_PHONE_NUMBER_ID = 'test-number';
  const contact = await request('/api/contacts', { method: 'POST', body: JSON.stringify({ phone: '5511999444555', name: 'Retry campanha' }) });
  const campaign = await request('/api/campaigns', { method: 'POST', body: JSON.stringify({ name: 'Retry campanha', body: 'Teste', mode: 'cloud_api' }) });
  await request(`/api/campaigns/${campaign.body.id}/queue`, { method: 'POST', body: JSON.stringify({ contactIds: [contact.body.id], body: 'Teste', mode: 'cloud_api' }) });
  const db = new DatabaseSync(process.env.DB_FILE);
  db.prepare("UPDATE messages SET state='failed', attempts=1, failed_at=?, error='falha inicial' WHERE campaign_id=?").run(new Date().toISOString(), campaign.body.id);
  db.prepare("UPDATE campaigns SET status='completed_with_issues' WHERE id=?").run(campaign.body.id);
  const message = db.prepare('SELECT id FROM messages WHERE campaign_id=?').get(campaign.body.id);
  globalThis.fetch = async (url, ...args) => String(url).startsWith('https://graph.facebook.com/')
    ? new Response(JSON.stringify({ messages: [{ id: 'wamid.retry-campaign' }] }), { status: 200, headers: { 'content-type': 'application/json' } })
    : originalFetch(url, ...args);
  try {
    const retried = await request('/api/messages/retry', { method: 'POST', body: '{}' });
    assert.equal(retried.body.requeued, 1);
    assert.equal(retried.body.campaignsReopened, 1);
    assert.equal(db.prepare('SELECT status FROM campaigns WHERE id=?').get(campaign.body.id).status, 'queued');
    const processed = await request('/api/messages/process', { method: 'POST', body: JSON.stringify({ mode: 'cloud_api' }) });
    assert.equal(processed.body.accepted, 1);
    assert.equal(db.prepare('SELECT state FROM messages WHERE id=?').get(message.id).state, 'accepted');
    assert.equal(db.prepare('SELECT status FROM campaigns WHERE id=?').get(campaign.body.id).status, 'completed');
  } finally {
    db.close(); globalThis.fetch = originalFetch;
    if (oldToken === undefined) delete process.env.WHATSAPP_TOKEN; else process.env.WHATSAPP_TOKEN = oldToken;
    if (oldPhoneId === undefined) delete process.env.WHATSAPP_PHONE_NUMBER_ID; else process.env.WHATSAPP_PHONE_NUMBER_ID = oldPhoneId;
  }
});

test('webhook de entrega recebido antes do ACK HTTP é reconciliado após associar o provider ID', async () => {
  const originalFetch = globalThis.fetch;
  const oldToken = process.env.WHATSAPP_TOKEN; const oldPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const oldSecret = process.env.WHATSAPP_APP_SECRET; const oldVerify = process.env.WHATSAPP_VERIFY_TOKEN;
  process.env.WHATSAPP_TOKEN = 'test-token'; process.env.WHATSAPP_PHONE_NUMBER_ID = 'test-number'; process.env.WHATSAPP_APP_SECRET = 'race-secret'; process.env.WHATSAPP_VERIFY_TOKEN = 'race-verify';
  const contact = await request('/api/contacts', { method: 'POST', body: JSON.stringify({ phone: '5511999444999', name: 'Webhook adiantado' }) });
  const campaign = await request('/api/campaigns', { method: 'POST', body: JSON.stringify({ name: 'Webhook adiantado', body: 'Teste', mode: 'cloud_api' }) });
  await request(`/api/campaigns/${campaign.body.id}/queue`, { method: 'POST', body: JSON.stringify({ contactIds: [contact.body.id], body: 'Teste', mode: 'cloud_api' }) });
  const providerId = 'wamid.race-delivered';
  const payload = { object: 'whatsapp_business_account', entry: [{ changes: [{ value: { statuses: [{ id: providerId, status: 'delivered', timestamp: String(Math.floor(Date.now() / 1000)) }] } }] }] };
  const raw = JSON.stringify(payload); const signature = `sha256=${createHmac('sha256', process.env.WHATSAPP_APP_SECRET).update(raw).digest('hex')}`;
  globalThis.fetch = async (url, ...args) => {
    if (String(url).startsWith('https://graph.facebook.com/')) {
      const earlyWebhook = await originalFetch(`${base}/webhooks/whatsapp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature }, body: raw });
      assert.equal(earlyWebhook.status, 200);
      return new Response(JSON.stringify({ messages: [{ id: providerId }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return originalFetch(url, ...args);
  };
  try {
    const processed = await request('/api/messages/process', { method: 'POST', body: JSON.stringify({ mode: 'cloud_api' }) });
    assert.equal(processed.body.accepted, 1);
    const db = new DatabaseSync(process.env.DB_FILE);
    const stored = db.prepare('SELECT state, accepted_at, delivered_at FROM messages WHERE campaign_id=?').get(campaign.body.id);
    assert.equal(stored.state, 'delivered'); assert.ok(stored.accepted_at); assert.ok(stored.delivered_at);
    db.close();
  } finally {
    globalThis.fetch = originalFetch;
    if (oldToken === undefined) delete process.env.WHATSAPP_TOKEN; else process.env.WHATSAPP_TOKEN = oldToken;
    if (oldPhoneId === undefined) delete process.env.WHATSAPP_PHONE_NUMBER_ID; else process.env.WHATSAPP_PHONE_NUMBER_ID = oldPhoneId;
    if (oldSecret === undefined) delete process.env.WHATSAPP_APP_SECRET; else process.env.WHATSAPP_APP_SECRET = oldSecret;
    if (oldVerify === undefined) delete process.env.WHATSAPP_VERIFY_TOKEN; else process.env.WHATSAPP_VERIFY_TOKEN = oldVerify;
  }
});

test('CSV do backend respeita cabeçalhos, aspas, delimitadores embutidos e campos multilinha', async () => {
  const csv = 'telefone,nome,observacao\r\n"5511999333222","Ana, VIP","linha 1\nlinha 2"\r\n"5511888777666","Bruno","cliente; premium"';
  const preview = await request('/api/import/preview', { method: 'POST', body: JSON.stringify({ csv }) });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.total, 2);
  assert.equal(preview.body.valid, 2);
  assert.equal(preview.body.invalid, 0);
  assert.equal(preview.body.rows[0].name, 'Ana, VIP');
  assert.equal(preview.body.rows[0].fields.observacao, 'linha 1\nlinha 2');
  assert.equal(preview.body.rows[1].fields.observacao, 'cliente; premium');
});

test('importação merge preserva identidade, histórico, campos vazios, tags, opt-out e consentimento', async () => {
  const phone = '5511999333222';
  const first = await request('/api/contacts', { method: 'POST', body: JSON.stringify({ phone, name: 'Contato Original', fields: { cidade: 'Fortaleza', plano: 'Ouro' }, tags: ['lead'], consentSource: 'formulario' }) });
  assert.equal(first.status, 201);
  const db = new DatabaseSync(process.env.DB_FILE);
  const t = new Date().toISOString();
  db.prepare('UPDATE contacts SET opted_out=1 WHERE id=?').run(first.body.id);
  db.prepare('INSERT OR IGNORE INTO opt_outs(id,phone,reason,source,created_at) VALUES(?,?,?,?,?)').run('out-import-test', phone, 'pedido', 'manual', t);
  db.prepare('INSERT INTO messages(id,to_phone,body,mode,state,attempts,max_attempts,event_id,contact_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run('msg-import-history', phone, 'Histórico preservado', 'simulation', 'simulated', 0, 3, 'event-import-history', first.body.id, t, t);
  db.prepare('INSERT INTO contact_events(id,contact_id,event,fields_changed,created_at) VALUES(?,?,?,?,?)').run('evt-import-history', first.body.id, 'contact.created', '[]', t);
  const mergeBody = { rows: [{ phone, name: '', fields: { cidade: '', produto: 'Saúde' }, tags: ['vip'] }] };
  const merged = await request('/api/import/commit', { method: 'POST', body: JSON.stringify(mergeBody) });
  assert.equal(merged.body.updated, 1);
  assert.equal(merged.body.created, 0);
  const repeated = await request('/api/import/commit', { method: 'POST', body: JSON.stringify(mergeBody) });
  assert.equal(repeated.body.created, 0);
  const stored = db.prepare('SELECT * FROM contacts WHERE phone=?').get(phone);
  assert.equal(stored.id, first.body.id);
  assert.equal(stored.name, 'Contato Original');
  assert.deepEqual(JSON.parse(stored.fields), { cidade: 'Fortaleza', plano: 'Ouro', produto: 'Saúde' });
  assert.deepEqual(JSON.parse(stored.tags), ['lead', 'vip']);
  assert.equal(stored.opted_out, 1);
  assert.equal(stored.consent_source, 'formulario');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM messages WHERE contact_id=?').get(first.body.id).count, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM contact_events WHERE contact_id=?').get(first.body.id).count, 2);
  db.close();
});

test('webhooks WhatsApp verificam token/HMAC, deduplicam recibos e alimentam estados e respostas reais', async () => {
  const previousSecret = process.env.WHATSAPP_APP_SECRET;
  const previousVerify = process.env.WHATSAPP_VERIFY_TOKEN;
  process.env.WHATSAPP_APP_SECRET = 'fixture-app-secret';
  process.env.WHATSAPP_VERIFY_TOKEN = 'fixture-verify-token';
  const verify = await fetch(`${base}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=fixture-verify-token&hub.challenge=challenge-123`);
  assert.equal(verify.status, 200);
  assert.equal(await verify.text(), 'challenge-123');
  const wrongVerify = await fetch(`${base}/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=no&hub.challenge=x`);
  assert.equal(wrongVerify.status, 403);

  const db = new DatabaseSync(process.env.DB_FILE);
  const timestamp = new Date().toISOString();
  const readTime = Math.floor(Date.now() / 1000);
  const deliveredBeforeRead = readTime - 120;
  db.prepare(`INSERT INTO messages(id,to_phone,body,mode,state,attempts,max_attempts,event_id,provider_message_id,accepted_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run('msg-webhook-read', '5511999333222', 'Oi', 'cloud_api', 'accepted', 1, 3, 'event-webhook-read', 'wamid.read-fixture', timestamp, timestamp, timestamp);
  db.prepare(`INSERT INTO messages(id,to_phone,body,mode,state,attempts,max_attempts,event_id,provider_message_id,accepted_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run('msg-webhook-failed', '5511888777666', 'Oi', 'cloud_api', 'accepted', 1, 3, 'event-webhook-failed', 'wamid.failed-fixture', timestamp, timestamp, timestamp);
  db.prepare(`INSERT INTO messages(id,to_phone,body,mode,state,attempts,max_attempts,event_id,provider_message_id,accepted_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run('msg-webhook-delivered', '5511777666555', 'Oi', 'cloud_api', 'accepted', 1, 3, 'event-webhook-delivered', 'wamid.delivered-fixture', timestamp, timestamp, timestamp);
  db.close();

  const payload = { object: 'whatsapp_business_account', entry: [{ changes: [{ value: {
    contacts: [{ wa_id: '5511999333222', profile: { name: 'Respondente' } }],
    statuses: [
      { id: 'wamid.read-fixture', status: 'read', timestamp: String(readTime) },
      { id: 'wamid.read-fixture', status: 'delivered', timestamp: String(deliveredBeforeRead) },
      { id: 'wamid.failed-fixture', status: 'failed', timestamp: String(Math.floor(Date.now() / 1000)), errors: [{ title: 'Rejected' }] },
      { id: 'wamid.delivered-fixture', status: 'delivered', timestamp: String(Math.floor(Date.now() / 1000)) },
      { id: 'wamid.delivered-fixture', status: 'failed', timestamp: String(Math.floor(Date.now() / 1000)), errors: [{ title: 'Atrasado após entrega' }] }
    ],
    messages: [
      { id: 'wamid.inbound-fixture', from: '5511999333222', timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'Tenho interesse' } },
      { id: 'wamid.inbound-before-delivery', from: '5511777666555', timestamp: String(Math.floor(Date.now() / 1000) - 60), type: 'text', text: { body: 'Mensagem anterior à entrega' } }
    ]
  } }] }] };
  const raw = JSON.stringify(payload);
  const signature = `sha256=${createHmac('sha256', process.env.WHATSAPP_APP_SECRET).update(raw).digest('hex')}`;
  const bad = await fetch(`${base}/webhooks/whatsapp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': 'sha256=deadbeef' }, body: raw });
  assert.equal(bad.status, 401);
  const post = () => fetch(`${base}/webhooks/whatsapp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature }, body: raw }).then(async response => ({ status: response.status, body: await response.json() }));
  const first = await post();
  assert.equal(first.status, 200);
  assert.equal(first.body.accepted, 7);
  assert.equal(first.body.duplicates, 0);
  const second = await post();
  assert.equal(second.body.accepted, 0);
  assert.equal(second.body.duplicates, 7);
  const readState = await request('/api/messages');
  const readMessage = readState.body.data.find(x => x.id === 'msg-webhook-read');
  assert.equal(readMessage.state, 'read');
  assert.equal(readMessage.delivered_at, new Date(deliveredBeforeRead * 1000).toISOString(), 'timestamp da entrega usa status delivered, não o horário de leitura recebido primeiro');
  assert.equal(readState.body.data.find(x => x.id === 'msg-webhook-failed').state, 'failed');
  assert.equal(readState.body.data.find(x => x.id === 'msg-webhook-delivered').state, 'delivered', 'evento failed atrasado não deve rebaixar uma entrega confirmada');
  const dashboard = await request('/api/dashboard');
  assert.equal(dashboard.body.read, 1);
  assert.equal(dashboard.body.responded, 2);
  assert.equal(dashboard.body.responders, 1, 'resposta anterior à entrega não conta como conversão');
  assert.equal(dashboard.body.responseRate, 33.33);
  assert.equal(dashboard.body.failed, 1);
  assert.equal(dashboard.body.accepted, 7, 'aceitação do provedor permanece contada mesmo após uma falha de entrega');
  assert.equal(dashboard.body.deliveryRate, Math.round(dashboard.body.delivered / dashboard.body.accepted * 10000) / 100);
  const inbound = await request('/api/inbound');
  assert.equal(inbound.body.data.length, 2);
  assert.equal(inbound.body.data[0].body, 'Tenho interesse');
  const notifications = await request('/api/notifications');
  assert.ok(notifications.body.data.some(item => item.category === 'reply'));
  assert.ok(notifications.body.data.some(item => item.category === 'failure'));
  if (previousSecret === undefined) delete process.env.WHATSAPP_APP_SECRET; else process.env.WHATSAPP_APP_SECRET = previousSecret;
  if (previousVerify === undefined) delete process.env.WHATSAPP_VERIFY_TOKEN; else process.env.WHATSAPP_VERIFY_TOKEN = previousVerify;
});
