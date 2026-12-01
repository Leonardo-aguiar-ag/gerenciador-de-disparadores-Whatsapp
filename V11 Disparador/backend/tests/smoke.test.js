import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

test('health e dashboard', async () => { const h = await request('/health'); assert.equal(h.body.version, '11.0.0'); const d = await request('/api/dashboard'); assert.equal(d.body.mode, 'simulation'); });
test('backend bloqueia telefone curto e sequências numéricas sem estrutura válida', () => { assert.equal(isValidPhone('85999999999'), true); assert.equal(normalizePhone('85999999999'), '5585999999999'); assert.equal(isValidPhone('00000000000'), false); assert.equal(isValidPhone('1234'), false); });
test('importação, opt-out e fila em simulação', async () => { const p = await request('/api/import/preview', { method: 'POST', body: JSON.stringify({ csv: '5511999999999;Maria\n5511888888888;João\n5511999999999;Duplicado' }) }); assert.equal(p.body.valid, 3); assert.equal(p.body.duplicates, 1); const c = await request('/api/import/commit', { method: 'POST', body: JSON.stringify({ rows: p.body.rows }) }); assert.equal(c.body.created, 2); const camp = await request('/api/campaigns', { method: 'POST', body: JSON.stringify({ name: 'Teste V11', body: 'Olá [NOME]', mode: 'simulation' }) }); assert.equal(camp.status, 201); const q = await request(`/api/campaigns/${camp.body.id}/queue`, { method: 'POST', body: JSON.stringify({ body: 'Olá [NOME]', mode: 'simulation' }) }); assert.equal(q.body.queued, 2); const o = await request('/api/opt-outs', { method: 'POST', body: JSON.stringify({ phone: '5511999999999' }) }); assert.equal(o.body.ok, true); const r = await request('/api/messages/process', { method: 'POST', body: JSON.stringify({ mode: 'simulation' }) }); assert.equal(r.body.cancelled, 1); assert.equal(r.body.simulated, 1); });

test('scripts usam variações distintas antes de repetir o ciclo', async () => { const contacts = await request('/api/contacts'); const camp = await request('/api/campaigns', { method: 'POST', body: JSON.stringify({ name: 'Variações', mode: 'simulation' }) }); const scripts = ['A [NOME]', 'B [NOME]', 'C [NOME]']; const q = await request(`/api/campaigns/${camp.body.id}/queue`, { method: 'POST', body: JSON.stringify({ scripts, contactIds: contacts.body.data.slice(0, 3).map(x => x.id), mode: 'simulation' }) }); assert.equal(q.body.scriptCount, 3); const messages = await request('/api/messages'); const selected = messages.body.data.filter(x => x.campaign_id === camp.body.id).map(x => x.body); assert.equal(new Set(selected).size, selected.length); });
test('scripts podem ser salvos, listados e excluídos', async () => { const saved = await request('/api/scripts', { method: 'POST', body: JSON.stringify({ scriptId: 'teste-scripts', name: 'Teste Scripts', content: ['{Oi|Olá} [NOME]', 'Segunda mensagem'] }) }); assert.equal(saved.status, 201); assert.equal(saved.body.version, 1); const listed = await request('/api/scripts'); const item = listed.body.data.find(x => x.id === saved.body.id); assert.deepEqual(item.content, ['{Oi|Olá} [NOME]', 'Segunda mensagem']); const removed = await request(`/api/scripts/${encodeURIComponent(saved.body.id)}`, { method: 'DELETE' }); assert.equal(removed.body.ok, true); const after = await request('/api/scripts'); assert.equal(after.body.data.some(x => x.id === saved.body.id), false); });

test('controles de fila pausam, retomam e param com segurança', async () => { const pause = await request('/api/messages/control', { method: 'POST', body: JSON.stringify({ action: 'pause' }) }); assert.equal(pause.body.queueState, 'paused'); const paused = await request('/api/messages/process', { method: 'POST', body: JSON.stringify({ mode: 'simulation' }) }); assert.equal(paused.body.queueState, 'paused'); const resume = await request('/api/messages/control', { method: 'POST', body: JSON.stringify({ action: 'resume' }) }); assert.equal(resume.body.queueState, 'running'); const stop = await request('/api/messages/control', { method: 'POST', body: JSON.stringify({ action: 'stop' }) }); assert.equal(stop.body.queueState, 'stopped'); });

test('backup inclui coleções e restauração reimporta o conteúdo sem corromper JSON', async () => {
  const backup = await request('/api/backups', { method: 'POST', body: '{}' });
  assert.equal(backup.status, 201);
  for (const key of ['contacts', 'campaigns', 'messages', 'optOuts', 'scriptVersions', 'auditLogs']) assert.ok(Array.isArray(backup.body.data[key]), `backup deve conter ${key}`);
  const restored = await request('/api/backups/restore', { method: 'POST', body: JSON.stringify(backup.body.data) });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.collections.contacts, backup.body.data.contacts.length);
  assert.equal(restored.body.collections.campaigns, backup.body.data.campaigns.length);
  assert.equal(restored.body.collections.messages, backup.body.data.messages.length);
});
