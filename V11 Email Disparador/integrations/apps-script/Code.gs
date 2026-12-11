/**
 * V11 — receptor de snapshots agregados do dashboard.
 * Não registre payloads brutos nem inclua dados pessoais neste endpoint.
 */
var V11_SHEET_NAME = 'DashboardEvents';
var V11_CONTACT_SHEET_NAME = 'ContactLogs';
var V11_MAX_BODY_CHARS = 16384;
var V11_MAX_CONTACTS_PER_REQUEST = 500;
var V11_METRIC_COLUMNS = [
  'total',
  'ok',
  'errors',
  'responded',
  'typing',
  'campaignsCreated',
  'contactsImported',
  'messagesQueued',
  'pending',
  'optOuts',
  'deliveryRate',
  'processed',
  'accepted',
  'delivered',
  'read',
  'failed',
  'blocked',
  'uncertain',
  'simulated',
  'responders',
  'responseRate'
];
var V11_HEADERS = ['receivedAt', 'deploymentId', 'eventId', 'sentAt'].concat(V11_METRIC_COLUMNS);
var V11_CONTACT_HEADERS = ['receivedAt', 'deploymentId', 'eventId', 'sentAt', 'name', 'email', 'status', 'variant', 'time'];

/** GET não transporta credenciais; teste autenticado usa POST text/plain. */
function doGet(e) {
  return v11Json({ ok: false, status: 'error', code: 'post_required', message: 'Use o teste autenticado por POST; GET não aceita credenciais.' });
}

/** Recebe {deploymentId, apiKey, type, eventId, sentAt, payload:{...métricas}}. */
function doPost(e) {
  var raw = e && e.postData && typeof e.postData.contents === 'string' ? e.postData.contents : '';
  if (!raw || raw.length > V11_MAX_BODY_CHARS) {
    return v11Json({ ok: false, status: 'error', code: 'invalid_body', message: 'Corpo JSON ausente ou acima do limite.' });
  }

  var body;
  try {
    body = JSON.parse(raw);
  } catch (err) {
    return v11Json({ ok: false, status: 'error', code: 'invalid_json', message: 'O corpo deve ser JSON válido.' });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return v11Json({ ok: false, status: 'error', code: 'invalid_body', message: 'O corpo deve ser um objeto JSON.' });
  }

  var allowedTopLevel = ['deploymentId', 'apiKey', 'type', 'eventId', 'sentAt', 'payload'];
  var topKeys = Object.keys(body);
  for (var i = 0; i < topKeys.length; i++) {
    if (allowedTopLevel.indexOf(topKeys[i]) === -1) {
      return v11Json({ ok: false, status: 'error', code: 'unexpected_field', message: 'O corpo contém campo não permitido.' });
    }
  }

  var auth = v11Authorize(body.deploymentId, body.apiKey);
  if (!auth.ok) return v11Json(auth);
  if (body.type === 'connection_test') {
    if (topKeys.some(function(key) { return ['deploymentId', 'apiKey', 'type'].indexOf(key) === -1; })) {
      return v11Json({ ok: false, status: 'error', code: 'unexpected_field', message: 'O teste de conexão não aceita outros campos.' });
    }
    var testLock = LockService.getScriptLock();
    if (!testLock.tryLock(10000)) return v11Json({ ok: false, status: 'error', code: 'busy', message: 'Endpoint ocupado; tente novamente.' });
    try {
      var testSheet = v11GetSheet();
      if (!testSheet.ok) return v11Json(testSheet);
      return v11Json({ ok: true, status: 'ok', code: 'connected', message: 'Autenticação válida; planilha e aba DashboardEvents disponíveis.' });
    } catch (err) {
      return v11Json({ ok: false, status: 'error', code: 'setup_error', message: 'Não foi possível acessar a planilha vinculada.' });
    } finally {
      testLock.releaseLock();
    }
  }
  if (body.type === 'contact_log') {
    return v11StoreContactLog(body);
  }
  if (body.type !== 'dashboard_snapshot') {
    return v11Json({ ok: false, status: 'error', code: 'invalid_type', message: 'type deve ser dashboard_snapshot ou contact_log.' });
  }
  if (typeof body.eventId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(body.eventId)) {
    return v11Json({ ok: false, status: 'error', code: 'invalid_event_id', message: 'eventId deve conter de 1 a 128 caracteres alfanuméricos, ponto, hífen, sublinhado ou dois-pontos.' });
  }
  if (typeof body.sentAt !== 'string' || body.sentAt.length > 40 || isNaN(Date.parse(body.sentAt))) {
    return v11Json({ ok: false, status: 'error', code: 'invalid_sent_at', message: 'sentAt deve ser uma data/hora válida em formato textual.' });
  }
  var metrics = v11ValidateMetrics(body.payload);
  if (!metrics.ok) return v11Json(metrics);

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) {
    return v11Json({ ok: false, status: 'error', code: 'busy', message: 'Endpoint ocupado; tente novamente com o mesmo eventId.' });
  }
  try {
    var sheetResult = v11GetSheet();
    if (!sheetResult.ok) return v11Json(sheetResult);
    var sheet = sheetResult.sheet;
    var lastRow = sheet.getLastRow();
    if (lastRow > 1) {
      var found = sheet.getRange(2, 3, lastRow - 1, 1)
        .createTextFinder(body.eventId)
        .matchEntireCell(true)
        .useRegularExpression(false)
        .findNext();
      if (found) {
        return v11Json({ ok: true, status: 'duplicate', code: 'duplicate_event', eventId: body.eventId, message: 'Evento já recebido; nenhuma linha duplicada foi criada.' });
      }
    }

    var row = [new Date(), body.deploymentId, body.eventId, body.sentAt];
    for (var m = 0; m < V11_METRIC_COLUMNS.length; m++) {
      var key = V11_METRIC_COLUMNS[m];
      row.push(Object.prototype.hasOwnProperty.call(metrics.values, key) ? metrics.values[key] : '');
    }
    sheet.appendRow(row);
    return v11Json({ ok: true, status: 'accepted', code: 'snapshot_stored', eventId: body.eventId });
  } catch (err) {
    return v11Json({ ok: false, status: 'error', code: 'storage_error', message: 'Não foi possível armazenar o snapshot.' });
  } finally {
    lock.releaseLock();
  }
}


function v11StoreContactLog(body) {
  if (typeof body.eventId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(body.eventId)) {
    return v11Json({ ok: false, status: 'error', code: 'invalid_event_id', message: 'eventId inválido.' });
  }
  if (typeof body.sentAt !== 'string' || body.sentAt.length > 40 || isNaN(Date.parse(body.sentAt))) {
    return v11Json({ ok: false, status: 'error', code: 'invalid_sent_at', message: 'sentAt inválido.' });
  }
  var contacts = body.payload;
  if (!Array.isArray(contacts) || contacts.length === 0 || contacts.length > V11_MAX_CONTACTS_PER_REQUEST) {
    return v11Json({ ok: false, status: 'error', code: 'invalid_contacts', message: 'payload deve conter de 1 a 500 contatos.' });
  }
  var normalized = [];
  for (var i = 0; i < contacts.length; i++) {
    var contact = contacts[i];
    if (!contact || typeof contact !== 'object' || Array.isArray(contact)) {
      return v11Json({ ok: false, status: 'error', code: 'invalid_contact', message: 'Cada contato deve ser um objeto.' });
    }
    var allowed = ['name', 'email', 'status', 'variant', 'time'];
    var keys = Object.keys(contact);
    for (var k = 0; k < keys.length; k++) if (allowed.indexOf(keys[k]) === -1) return v11Json({ ok: false, status: 'error', code: 'contact_field_not_allowed', message: 'Campo de contato não permitido: ' + keys[k] + '.' });
    var row = [];
    for (var f = 0; f < allowed.length; f++) {
      var value = contact[allowed[f]] == null ? '' : contact[allowed[f]];
      if (typeof value !== 'string' || value.length > 200) return v11Json({ ok: false, status: 'error', code: 'invalid_contact_field', message: 'Campos de contato devem ser textos de até 200 caracteres.' });
      row.push(value);
    }
    if (!row[0] && !row[1]) return v11Json({ ok: false, status: 'error', code: 'invalid_contact', message: 'Informe nome ou e-mail.' });
    normalized.push(row);
  }
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return v11Json({ ok: false, status: 'error', code: 'busy', message: 'Endpoint ocupado; tente novamente.' });
  try {
    var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
    if (!spreadsheet) return v11Json({ ok: false, status: 'error', code: 'spreadsheet_unavailable', message: 'Vincule este projeto Apps Script à planilha.' });
    var sheet = spreadsheet.getSheetByName(V11_CONTACT_SHEET_NAME);
    if (!sheet) sheet = spreadsheet.insertSheet(V11_CONTACT_SHEET_NAME);
    if (sheet.getLastRow() === 0) { sheet.getRange(1, 1, 1, V11_CONTACT_HEADERS.length).setValues([V11_CONTACT_HEADERS]); sheet.setFrozenRows(1); }
    else { var existing = sheet.getRange(1, 1, 1, V11_CONTACT_HEADERS.length).getValues()[0]; for (var h = 0; h < V11_CONTACT_HEADERS.length; h++) if (existing[h] !== V11_CONTACT_HEADERS[h]) return v11Json({ ok: false, status: 'error', code: 'sheet_schema_mismatch', message: 'A aba ContactLogs possui esquema incompatível.' }); }
    if (sheet.getLastRow() > 1 && sheet.getRange(2, 3, sheet.getLastRow() - 1, 1).createTextFinder(body.eventId).matchEntireCell(true).useRegularExpression(false).findNext()) return v11Json({ ok: true, status: 'duplicate', code: 'duplicate_event', eventId: body.eventId });
    var rows = normalized.map(function(contact) { return [new Date(), body.deploymentId, body.eventId, body.sentAt].concat(contact); });
    sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, V11_CONTACT_HEADERS.length).setValues(rows);
    return v11Json({ ok: true, status: 'accepted', code: 'contacts_stored', eventId: body.eventId, count: rows.length });
  } catch (err) { return v11Json({ ok: false, status: 'error', code: 'storage_error', message: 'Não foi possível armazenar os contatos.' }); }
  finally { lock.releaseLock(); }
}

/** Confere credenciais contra as Script Properties; nunca persiste a chave recebida. */
function v11Authorize(deploymentId, apiKey) {
  var props = PropertiesService.getScriptProperties();
  var expectedDeploymentId = props.getProperty('V11_EMAIL_DEPLOYMENT_ID');
  var expectedKey = props.getProperty('V11_EMAIL_SHARED_KEY');

  if (expectedDeploymentId === null || expectedKey === null || expectedKey === '') {
    return { ok: false, status: 'error', code: 'not_configured', message: 'Configure V11_EMAIL_DEPLOYMENT_ID e V11_EMAIL_SHARED_KEY nas Script Properties.' };
  }
  if (typeof deploymentId !== 'string' || deploymentId !== expectedDeploymentId) {
    return { ok: false, status: 'error', code: 'invalid_deployment', message: 'deploymentId não corresponde à configuração deste endpoint.' };
  }
  // Um deploymentId vazio só é aceito quando a property também está vazia (setup inicial).
  if (typeof apiKey !== 'string' || apiKey !== expectedKey) {
    return { ok: false, status: 'error', code: 'unauthorized', message: 'apiKey inválida.' };
  }
  return { ok: true };
}

/** Aceita exclusivamente métricas numéricas da allowlist; descarta nenhum campo silenciosamente. */
function v11ValidateMetrics(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, status: 'error', code: 'invalid_payload', message: 'payload deve ser um objeto com métricas numéricas.' };
  }
  var keys = Object.keys(payload);
  if (keys.length === 0 || keys.length > V11_METRIC_COLUMNS.length) {
    return { ok: false, status: 'error', code: 'invalid_payload', message: 'payload deve conter ao menos uma métrica permitida.' };
  }
  var values = {};
  for (var i = 0; i < keys.length; i++) {
    var key = keys[i];
    if (V11_METRIC_COLUMNS.indexOf(key) === -1) {
      return { ok: false, status: 'error', code: 'metric_not_allowed', message: 'payload contém métrica não permitida: ' + key + '.' };
    }
    var value = payload[key];
    if (typeof value !== 'number' || !isFinite(value) || value < 0 || value > 1000000000000) {
      return { ok: false, status: 'error', code: 'invalid_metric', message: 'Todas as métricas devem ser endereços finitos não negativos dentro do limite.' };
    }
    if (key === 'deliveryRate' || key === 'responseRate') {
      if (value > 100) return { ok: false, status: 'error', code: 'invalid_metric', message: key + ' deve estar entre 0 e 100.' };
    } else if (Math.floor(value) !== value) {
      return { ok: false, status: 'error', code: 'invalid_metric', message: 'Métricas de contagem devem ser endereços inteiros.' };
    }
    values[key] = value;
  }
  return { ok: true, values: values };
}

/** Usa a planilha à qual o projeto Apps Script está vinculado e valida o esquema da aba. */
function v11GetSheet() {
  var spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  if (!spreadsheet) {
    return { ok: false, status: 'error', code: 'spreadsheet_unavailable', message: 'Vincule este projeto Apps Script à planilha de destino.' };
  }
  var sheet = spreadsheet.getSheetByName(V11_SHEET_NAME);
  if (!sheet) sheet = spreadsheet.insertSheet(V11_SHEET_NAME);

  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, V11_HEADERS.length).setValues([V11_HEADERS]);
    sheet.setFrozenRows(1);
  } else {
    var existing = sheet.getRange(1, 1, 1, V11_HEADERS.length).getValues()[0];
    for (var i = 0; i < V11_HEADERS.length; i++) {
      if (existing[i] !== V11_HEADERS[i]) {
        return { ok: false, status: 'error', code: 'sheet_schema_mismatch', message: 'A primeira linha da aba DashboardEvents não corresponde ao esquema esperado; não foi alterada.' };
      }
    }
  }
  return { ok: true, sheet: sheet };
}

/** Apps Script ContentService não permite definir status HTTP; o status lógico está no JSON. */
function v11Json(value) {
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
}
