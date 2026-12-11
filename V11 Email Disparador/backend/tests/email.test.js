import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'email-v11-'));
process.env.DB_FILE = path.join(dir, 'email.sqlite');
process.env.PORT = '0';
delete process.env.EMAIL_PROVIDER_API_KEY;
const { server } = await import('../dist/server.js');
await new Promise(resolve => server.listen(0, resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const request = (url, options={}) => fetch(base + url, { headers: {'content-type':'application/json'}, ...options }).then(async r => ({status:r.status, body:await r.json()}));
test.after(() => server.close());

test('health e validação básica de e-mail', async () => {
  const h=await request('/health'); assert.equal(h.body.ok,true);
  const p=await request('/api/import/preview',{method:'POST',body:JSON.stringify({csv:'email,nome\nana@example.com,Ana\ninválido,Bia\nana@example.com,Duplicada'})});
  assert.equal(p.body.valid,2); assert.equal(p.body.invalid,1); assert.equal(p.body.duplicates,1);
});

test('configuração do provedor aceita remetente, não retorna a API key e expõe apenas estado seguro', async () => {
  const saved=await request('/api/provider/config',{method:'POST',body:JSON.stringify({apiKey:'re_test_provider_key_123',from:'Armarinho <sender@example.com>',apiUrl:'https://api.resend.com/emails',subject:'Teste'})});
  assert.equal(saved.body.ok,true); assert.equal(saved.body.configured,true); assert.equal(saved.body.from,'Armarinho <sender@example.com>'); assert.equal('apiKey' in saved.body,false);
  const read=await request('/api/provider/config'); assert.equal(read.body.configured,true); assert.equal('apiKey' in read.body,false); assert.equal(read.body.apiUrl,'https://api.resend.com/emails'); delete process.env.EMAIL_PROVIDER_API_KEY;
});

test('fila simula sem credencial e respeita opt-out', async () => {
  const c=await request('/api/import/commit',{method:'POST',body:JSON.stringify({rows:[{email:'ana@example.com',name:'Ana'},{email:'bia@example.com',name:'Bia'}]})});
  assert.equal(c.body.created,2);
  const camp=await request('/api/campaigns',{method:'POST',body:JSON.stringify({name:'Teste e-mail',body:'Assunto\nOlá [NOME]',mode:'email_api'})});
  const q=await request(`/api/campaigns/${camp.body.id}/queue`,{method:'POST',body:JSON.stringify({emails:['ana@example.com','bia@example.com'],scripts:['Assunto\nOlá [NOME]'],mode:'email_api'})});
  assert.equal(q.body.queued,2);
  await request('/api/opt-outs',{method:'POST',body:JSON.stringify({email:'bia@example.com'})});
  const r=await request('/api/messages/process',{method:'POST',body:JSON.stringify({mode:'email_api'})});
  assert.equal(r.body.simulated,1); assert.equal(r.body.blocked,1);
});

test('envio real usa contrato Resend-compatible e registra accepted', async () => {
  process.env.EMAIL_PROVIDER_API_KEY='test-key'; process.env.EMAIL_FROM='Teste <sender@example.com>'; process.env.EMAIL_API_URL='http://provider.test/emails'; process.env.EMAIL_SUBJECT='';
  const original=globalThis.fetch; let received;
  globalThis.fetch=async (url, options) => {
    if (String(url)==='http://provider.test/emails') { received={url, options, body:JSON.parse(options.body)}; return new Response(JSON.stringify({id:'email_provider_1'}),{status:200,headers:{'content-type':'application/json'}}); }
    return original(url, options);
  };
  try {
    const c=await request('/api/contacts',{method:'POST',body:JSON.stringify({email:'carol@example.com',name:'Carol'})});
    const camp=await request('/api/campaigns',{method:'POST',body:JSON.stringify({name:'Real',mode:'email_api'})});
    await request(`/api/campaigns/${camp.body.id}/queue`,{method:'POST',body:JSON.stringify({contactIds:[c.body.id],scripts:['Assunto\nOlá [NOME]'],mode:'email_api'})});
    const r=await request('/api/messages/process',{method:'POST',body:JSON.stringify({mode:'email_api'})});
    assert.equal(r.body.accepted,1); assert.equal(received.body.to[0],'carol@example.com'); assert.equal(received.body.subject,'Assunto'); assert.match(received.body.text,/Olá Carol/);
  } finally { globalThis.fetch=original; }
});
