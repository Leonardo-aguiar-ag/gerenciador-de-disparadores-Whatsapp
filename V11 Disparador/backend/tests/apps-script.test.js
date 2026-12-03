import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const codeUrl = new URL('../../integrations/apps-script/Code.gs', import.meta.url);
const rows = [];
const expected = { V11_DEPLOYMENT_ID: 'deploy-1', V11_SHARED_KEY: 'shared-key' };
const sheet = {
  getLastRow: () => rows.length,
  setFrozenRows() {},
  getRange(row, column) {
    return {
      setValues(values) { if (row === 1) rows.splice(0, rows.length, ...values); else rows.push(...values); },
      setFrozenRows() {},
      getValues() { return [rows[row - 1] || []]; },
      createTextFinder(value) {
        return {
          matchEntireCell() { return this; },
          useRegularExpression() { return this; },
          findNext() {
            const index = rows.findIndex((item, i) => i >= row - 1 && String(item[column - 1]) === String(value));
            return index < 0 ? null : { row: index + 1 };
          }
        };
      }
    };
  },
  appendRow(value) { rows.push(value); }
};
const context = vm.createContext({
  PropertiesService: { getScriptProperties: () => ({ getProperty: key => expected[key] ?? null }) },
  LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock() {} }) },
  SpreadsheetApp: { getActiveSpreadsheet: () => ({ getSheetByName: () => rows.length ? sheet : null, insertSheet: () => sheet }) },
  ContentService: {
    MimeType: { JSON: 'application/json' },
    createTextOutput(content) { return { content, setMimeType() { return this; }, getContent() { return this.content; } }; }
  }
});
vm.runInContext(fs.readFileSync(codeUrl, 'utf8'), context, { filename: 'Code.gs' });

const extensionPayload = {
  total: 120, ok: 110, errors: 10, responded: 8, typing: 0,
  campaignsCreated: 2, contactsImported: 120, messagesQueued: 120,
  pending: 0, optOuts: 1, deliveryRate: 91.7, processed: 120,
  accepted: 110, delivered: 101, read: 90, failed: 10,
  blocked: 1, uncertain: 0, simulated: 4, responders: 8, responseRate: 7.92
};
const invoke = body => JSON.parse(context.doPost({ postData: { contents: JSON.stringify(body) } }).getContent());

test('Apps Script valida o snapshot completo enviado pela extensão V11', () => {
  const result = context.v11ValidateMetrics(extensionPayload);
  assert.equal(result.ok, true);
  assert.equal(result.values.responseRate, 7.92);
  assert.equal(result.values.deliveryRate, 91.7);
  assert.deepEqual(Array.from(context.V11_METRIC_COLUMNS), Object.keys(extensionPayload));
});

test('Apps Script rejeita percentuais acima de 100 e frações em contagens', () => {
  assert.equal(context.v11ValidateMetrics({ responseRate: 100.01 }).code, 'invalid_metric');
  assert.equal(context.v11ValidateMetrics({ deliveryRate: -0.1 }).code, 'invalid_metric');
  assert.equal(context.v11ValidateMetrics({ accepted: 1.5 }).code, 'invalid_metric');
});

test('GET não transporta nem aceita chave compartilhada', () => {
  const response = JSON.parse(context.doGet({ parameter: { apiKey: 'shared-key' } }).getContent());
  assert.equal(response.code, 'post_required');
  assert.equal(rows.length, 0);
});

test('teste autenticado via POST verifica a planilha sem inserir snapshot', () => {
  const result = invoke({ deploymentId: 'deploy-1', apiKey: 'shared-key', type: 'connection_test' });
  assert.equal(result.ok, true);
  assert.equal(result.status, 'ok');
  assert.equal(rows.length, 1, 'somente o cabeçalho da aba deve ser criado');
});

test('Apps Script rejeita credenciais inválidas no teste POST', () => {
  const result = invoke({ deploymentId: 'deploy-1', apiKey: 'wrong', type: 'connection_test' });
  assert.equal(result.code, 'unauthorized');
  assert.equal(rows.length, 1);
});

test('Apps Script armazena snapshot e deduplica retries pelo eventId', () => {
  const payload = { deploymentId: 'deploy-1', apiKey: 'shared-key', type: 'dashboard_snapshot', eventId: 'dashboard-test-1', sentAt: new Date().toISOString(), payload: extensionPayload };
  const first = invoke(payload);
  const second = invoke(payload);
  assert.equal(first.status, 'accepted');
  assert.equal(second.status, 'duplicate');
  assert.equal(rows.length, 2, 'um cabeçalho e uma única linha de snapshot');
  assert.equal(rows[1][2], 'dashboard-test-1');
  assert.equal(rows[1][rows[0].indexOf('responseRate')], 7.92);
});

test('Apps Script armazena contatos somente no fluxo explícito e deduplica retries', () => {
  rows.splice(0, rows.length);
  const contacts = [{ name: 'Maria', phone: '5585999999999', status: 'OK', variant: '', time: '12:00:00' }];
  const payload = { deploymentId: 'deploy-1', apiKey: 'shared-key', type: 'contact_log', eventId: 'contacts-test-1', sentAt: new Date().toISOString(), payload: contacts };
  const first = invoke(payload);
  const second = invoke(payload);
  assert.equal(first.status, 'accepted');
  assert.equal(second.status, 'duplicate');
  assert.equal(rows.length, 2, 'cabeçalho e uma linha na aba de contatos');
  assert.equal(rows[1][4], 'Maria');
});

test('Apps Script rejeita payload de contatos acima do limite', () => {
  const contacts = Array.from({ length: 501 }, (_, i) => ({ name: String(i), phone: '55' + i }));
  const result = invoke({ deploymentId: 'deploy-1', apiKey: 'shared-key', type: 'contact_log', eventId: 'contacts-too-many', sentAt: new Date().toISOString(), payload: contacts });
  assert.equal(result.code, 'invalid_contacts');
});
