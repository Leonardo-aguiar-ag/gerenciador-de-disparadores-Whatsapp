import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseScriptImport, parseScriptText } from '../../shared/script-format.js';
import { parseContactList, parseContactLine, normalizePhone } from '../../shared/phone.js';
import { analyzeContactList } from '../../shared/list-validation.js';
import { analyzeDispatch, formatDuration } from '../../shared/dispatch-plan.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('content scripts são declarados uma única vez e na ordem correta', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'));
  const contentScripts = ['content/whatsapp-adapter.js', 'content/content-legacy.js'];

  assert.deepEqual(manifest.permissions, ['storage', 'tabs', 'alarms', 'notifications', 'downloads']);
  assert.deepEqual(manifest.host_permissions, ['https://web.whatsapp.com/*']);
  assert.deepEqual(manifest.optional_host_permissions, [
    'http://localhost/*',
    'http://127.0.0.1/*',
    'https://script.google.com/*',
    'https://script.googleusercontent.com/*'
  ]);
  assert.ok(!manifest.permissions.includes('activeTab'));

  assert.deepEqual(manifest.content_scripts, [{
    matches: ['https://web.whatsapp.com/*'],
    js: contentScripts,
    run_at: 'document_idle',
    all_frames: false
  }]);
  assert.ok(!manifest.permissions.includes('scripting'), 'não deve manter permissão de injeção programática');
  for (const relativePath of contentScripts) {
    const file = path.join(root, relativePath);
    assert.ok(fs.existsSync(file), `arquivo declarado não encontrado: ${relativePath}`);
    const source = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(source, /^\s*(?:import|export)\s/m, `${relativePath} usa sintaxe de módulo, incompatível com content_scripts clássicos`);
    const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(check.status, 0, `${relativePath} tem erro de sintaxe: ${check.stderr}`);
  }
});

test('popup referencia somente IDs existentes e não reinjeta content scripts', () => {
  const html = fs.readFileSync(path.join(root, 'popup/popup.html'), 'utf8');
  const popup = fs.readFileSync(path.join(root, 'popup/popup.js'), 'utf8');
  const ids = new Set([...html.matchAll(/\bid=["']([^"']+)["']/g)].map(match => match[1]));
  const references = [...popup.matchAll(/\$\(['"]([^'"]+)['"]\)/g)].map(match => match[1]);
  const optionalIds = new Set(['undo', 'requiredFields']);
  const missing = [...new Set(references)].filter(id => !ids.has(id) && !optionalIds.has(id));

  assert.deepEqual(missing, [], `IDs do popup não encontrados no HTML: ${missing.join(', ')}`);
  const previewStart = popup.indexOf("$('preview').onclick =");
  const previewEnd = popup.indexOf('function localDateKey', previewStart);
  const previewHandler = previewStart >= 0 && previewEnd > previewStart ? popup.slice(previewStart, previewEnd) : '';
  assert.match(previewHandler, /renderListValidation\(analyzeContactList/);
  assert.doesNotMatch(previewHandler, /dispatchOnWhatsApp|dispatch\(/, 'a prévia da lista não deve enviar contatos');
  assert.match(html, /teste autenticado via POST verifica a conexão sem inserir snapshot nem enviar contatos/);
  assert.doesNotMatch(popup, /\$\(['"]#/);
  assert.doesNotMatch(popup, /chrome\.scripting\.executeScript/);
  assert.match(popup, /Não foi possível comunicar com a extensão dentro do WhatsApp Web/);
});

test('Dashboard oferece envio explícito dos registros visíveis para a planilha', () => {
  const html = fs.readFileSync(path.join(root, 'popup/popup.html'), 'utf8');
  const popup = fs.readFileSync(path.join(root, 'popup/popup.js'), 'utf8');
  assert.match(html, /id="btn-enviar-planilha"/);
  assert.match(html, /aba ContactLogs/);
  assert.match(popup, /function visibleContactLogs\(\)/);
  assert.match(popup, /type: 'contact_log'/);
  assert.match(popup, /window\.confirm\(`Enviar/);
  assert.match(popup, /contacts\.length > 500/);
});

test('configuração do Apps Script valida e persiste os campos antes dos botões confirmarem sucesso', () => {
  const html = fs.readFileSync(path.join(root, 'popup/popup.html'), 'utf8');
  const popup = fs.readFileSync(path.join(root, 'popup/popup.js'), 'utf8');
  assert.match(html, /id="sheetDeploymentId"/);
  assert.match(html, /id="sheetUrl" type="url"/);
  assert.match(html, /id="saveSheets"/);
  assert.match(html, /id="testSheets"/);
  assert.match(popup, /function sheetCredentials\(\)/);
  assert.match(popup, /endpoint\.protocol !== 'https:'/);
  assert.ok(popup.includes("/\\/macros\\/s\\/[^/]+\\/exec$/"));
  assert.match(popup, /\$\('saveSheets'\)\.onclick = async/);
  assert.match(popup, /\$\('saveSheets'\)\.onclick[\s\S]*?sheetCredentials\(\)[\s\S]*?persistSettings\(\)/);
  assert.match(popup, /\$\('testSheets'\)\.onclick = async/);
  assert.match(popup, /\$\('testSheets'\)\.onclick[\s\S]*?persistSettings\(\)[\s\S]*?method: 'POST'/);
  assert.match(popup, /function requestSheetPermission\(origins\)/);
  assert.match(popup, /chrome\.permissions\?\.request \? chrome\.permissions\.request\(\{ origins \}\) : Promise\.resolve\(true\)/);
  assert.match(popup, /function persistSettings\(\)/);
  assert.match(popup, /Não foi possível salvar as configurações/);
});

test('V11 exige confirmação e aplica uma segunda barreira para telefones inválidos', () => {
  const popup = fs.readFileSync(path.join(root, 'popup/popup.js'), 'utf8');
  const content = fs.readFileSync(path.join(root, 'content/content-legacy.js'), 'utf8');
  assert.match(popup, /window\.confirm\(preview/);
  assert.match(popup, /Registros bloqueados pela validação \(não serão enviados\)/);
  assert.match(popup, /Prévia apenas; nenhum contato foi enviado/);
  assert.match(popup, /\.sort\(\(a, b\).*Date\.parse/);
  assert.match(popup, /status: 'INVÁLIDO'/);
  assert.match(content, /status: "INVÁLIDO"/);
  assert.match(content, /Telefone fora do formato permitido; bloqueado antes do envio/);
  assert.match(content, /function nextScript\(scripts\)/);
  assert.match(content, /dispatchState\.scriptsCycles\.set/);
  assert.match(content, /replace\(\/\\\[\(\[A-Z0-9_\]\+\)\\\]\/gi/);
  assert.match(content, /campos\[normalizedKey\]/);
  assert.doesNotMatch(content, /scripts\[Math\.floor\(Math\.random/);
  assert.doesNotMatch(content, /document\.body\.innerText/);
});

test('importação de scripts aceita TXT por blocos e JSON compatível com a V9/V10', () => {
  assert.deepEqual(parseScriptText('\uFEFFPrimeira\r\nlinha\r\n---\r\nSegunda'), ['Primeira\nlinha', 'Segunda']);
  assert.deepEqual(parseScriptImport('campanha.JSON', '["Olá", "Oi"]'), ['Olá', 'Oi']);
  assert.deepEqual(parseScriptImport('scripts.json', '{"scripts":["A"],"content":["B"]}'), ['A']);
  assert.deepEqual(parseScriptImport('versao.json', '[{"texto":"Mensagem A"},{"text":"Mensagem B"}]'), ['Mensagem A', 'Mensagem B']);
  assert.deepEqual(parseScriptImport('scripts.txt', 'A\n---\nB'), ['A', 'B']);
  assert.throws(() => parseScriptImport('invalid.json', '{'), /JSON inválido/);
});

test('parser de contatos respeita CSV com aspas, delimitadores embutidos e campos multilinha', () => {
  const input = '\uFEFFtelefone,nome,observacao\r\n"85999999999","Silva, João","cliente; premium"\r\n"85888888888","Maria","linha 1\nlinha 2"';
  const rows = parseContactList(input);
  assert.equal(rows.length, 3, 'inclui o cabeçalho para ser exibido como inválido na prévia');
  assert.equal(rows[0].valid, false);
  assert.equal(rows[1].phone, '5585999999999');
  assert.equal(rows[1].name, 'Silva, João');
  assert.equal(rows[1].fields.observacao, 'cliente; premium');
  assert.equal(rows[2].fields.observacao, 'linha 1\nlinha 2');
  assert.equal(rows[2].valid, true);
});

test('parser mantém compatibilidade com linhas simples separadas por ponto e vírgula ou tabulação', () => {
  assert.equal(parseContactLine('85999999999;João').name, 'João');
  const rows = parseContactList('85888888888\tMaria\tVIP');
  assert.equal(rows[0].phone, '5585888888888');
  assert.equal(rows[0].fields.campo_1, 'VIP');
  assert.equal(parseContactLine('00000000000;Inválido').valid, false);
  assert.equal(parseContactLine('85999999999;Válido').valid, true);
});

test('validação avançada identifica cabeçalho, duplicatas normalizadas e telefone com caracteres suspeitos', () => {
  const validation = analyzeContactList([
    'telefone;nome;observacao',
    '+55 (85) 99999-9999;Ana;VIP',
    '85999999999;Ana duplicada;VIP',
    '85abc99999999;Contato suspeito;VIP',
    ';Sem telefone;'
  ].join('\n'));

  assert.equal(validation.headerRows.length, 1);
  assert.equal(validation.counts.records, 4);
  assert.equal(validation.validContacts.length, 2);
  assert.equal(validation.duplicateContacts.length, 1);
  assert.equal(validation.duplicateContacts[0].duplicateOf, 2);
  assert.equal(validation.invalidContacts.length, 2);
  assert.equal(validation.invalidContacts.find(row => row.rawPhone.includes('abc')).errors[0].code, 'phone_characters');
  assert.equal(validation.invalidContacts.find(row => row.rawPhone === '').errors[0].code, 'phone_missing');
});

test('campos obrigatórios vazios bloqueiam a fila e placeholders sem dados aparecem como aviso', () => {
  const plan = analyzeDispatch({
    contactsText: '85999999999;;',
    scripts: ['Olá [NOME] · [CAMPO_1]'],
    requiredFields: ['nome', 'campo_1']
  });

  assert.equal(plan.totalContacts, 1);
  assert.equal(plan.invalidContacts.length, 1);
  assert.equal(plan.invalidContacts[0].errors.filter(issue => issue.code === 'required_field_missing').length, 2);
  assert.equal(plan.warningContacts.length, 1);
  assert.equal(plan.queue.length, 0);
});

test('prévia preserva a ordem original e bloqueia inválidos, duplicados e reenvios recentes', () => {
  const plan = analyzeDispatch({
    contactsText: [
      '85999999999;Ana',
      'telefone;Inválido',
      '85888888888;Bruna',
      '85999999999;Ana duplicada',
      '85777777777;Já enviado',
      '85666666666;Caio'
    ].join('\n'),
    scripts: [' Olá [NOME] ', '   ', 'Tudo bem?', 'Olá [NOME]'],
    recentlySentPhones: [normalizePhone('85999999999'), normalizePhone('85777777777')],
    ignoreDuplicates: true,
    warmupLimit: 1,
    minDelay: 15,
    maxDelay: 30,
    pauseEvery: 10,
    pauseMinutes: 5
  });

  assert.equal(plan.totalContacts, 6);
  assert.equal(plan.validContacts.length, 5);
  assert.equal(plan.invalidContacts.length, 1);
  assert.equal(plan.invalidContacts[0].rawPhone, 'telefone');
  assert.equal(plan.duplicatesIgnored, 1);
  assert.equal(plan.recentlySentContacts.length, 2);
  assert.equal(plan.validScriptCount, 2);
  assert.equal(plan.duplicateScriptsIgnored, 1);
  assert.deepEqual(plan.queue.map(contact => contact.name), ['Bruna', 'Caio']);
  assert.equal(plan.willSendNow, 1);
  assert.equal(plan.deferredByWarmup, 1);
  assert.deepEqual(plan.timing, { minSeconds: 4, maxSeconds: 25, batchPauses: 0, includesWhatsAppLatency: false });
});

test('estimativa inclui delays e pausas entre lotes, sem adicionar pausa após o último contato', () => {
  const plan = analyzeDispatch({
    contactsText: ['85999999999;A', '85888888888;B', '85666666666;C'].join('\n'),
    scripts: ['Mensagem'],
    minDelay: 15,
    maxDelay: 30,
    pauseEvery: 2,
    pauseMinutes: 5
  });

  assert.equal(plan.timing.batchPauses, 1);
  assert.equal(plan.timing.minSeconds, 4 * 3 + 15 * 2 + 5 * 60);
  assert.equal(plan.timing.maxSeconds, 25 * 3 + 30 * 2 + 5 * 60);
  assert.equal(formatDuration(3661), '01:01:01');
  assert.equal(formatDuration(-3), '00:00:00');
});

test('início do disparo exige conexão e pausa sem execução não ativa estado fantasma', () => {
  const content = fs.readFileSync(path.join(root, 'content/content-legacy.js'), 'utf8');
  const adapter = fs.readFileSync(path.join(root, 'content/whatsapp-adapter.js'), 'utf8');
  const worker = fs.readFileSync(path.join(root, 'background/service-worker.js'), 'utf8');
  const popup = fs.readFileSync(path.join(root, 'popup/popup.js'), 'utf8');
  assert.match(popup, /function sendMessageSafe/);
  assert.match(popup, /hostname === 'web\.whatsapp\.com'/);
  assert.doesNotMatch(popup, /chrome\.tabs\.onUpdated|waitForTabComplete/);
  assert.match(popup, /delays: \[0, 300, 650, 1000, 1500, 2000, 2500\]/);
  assert.match(popup, /Não foi possível comunicar com a extensão dentro do WhatsApp Web/);
  assert.match(popup, /Falha na conexão: \$\{error\.message\}/);
  assert.match(content, /if\s*\(!verificarConexao\(\)\)/);
  assert.match(content, /window\.__v10IsWhatsAppReady/);
  assert.doesNotMatch(content, /function elementoVisivel|primeiroVisivel/);
  assert.match(content, /fallback = setTimeout/);
  assert.match(content, /acao: "dispatch_status", fase: "enviando", contato: numeroDestino/);
  assert.match(adapter, /function isVisible/);
  assert.match(adapter, /function isWhatsAppReady/);
  assert.match(adapter, /ready: true/);
  assert.match(adapter, /chat-list-search/);
  assert.doesNotMatch(content, /document\.querySelector\([^\n]*canvas/);
  assert.match(content, /if \(!dispatchState\.rodando\).*Não existe disparo ativo para pausar/);
  assert.match(content, /dispatchState\.warmUpLimite = warmUpLimite == null \? null/);
  assert.match(content, /dispatch_concluido", limiteAtingido: true, enviados: dispatchState\.enviados/);
  assert.match(content, /status: "OPT_OUT"[\s\S]*progresso_fila/);
  assert.match(content, /status: "DUPLICADO"[\s\S]*progresso_fila/);
  assert.match(content, /status: "ERRO"[\s\S]*enviados\+\+/);
  assert.match(worker, /active:\s*message\.parado\s*\?\s*false\s*:\s*Boolean\(active\.active\)/);
  assert.match(worker, /active: Boolean\(active\.active\)/, 'resultados tardios não devem reativar uma fila parada');
  assert.match(worker, /heartbeatAt/);
  assert.match(worker, /chrome\.storage\.session\.set/);
  assert.match(worker, /currentContact: message\.contato/);
  assert.match(worker, /function enqueueDispatchMutation/);
  assert.match(worker, /sent: Math\.max\(Number\(active\.sent \|\| 0\)/);
  assert.match(worker, /if \(data\.v10ActiveDispatch && chrome\.storage\.session\?\.set\)/);
  assert.match(worker, /v10-weekly-backup/);
  assert.match(popup, /A ausência de um snapshot vivo não autoriza apagar/);
  assert.match(popup, /Fila persistida; monitorando a aba/);
  assert.match(popup, /Último disparo concluído/);
  assert.match(popup, /function updateRun\(done, success, status, contact\)/);
  assert.match(popup, /if \(done != null\) runState\.done/);
  assert.match(popup, /setInterval\(\(\) => updateRun\(\), 1000\)/);
  assert.match(popup, /function updateQueueProgress\(done, total = runState\.total\)/);
  assert.match(popup, /updateQueueProgress\(done, rows\.length\)/);
});
