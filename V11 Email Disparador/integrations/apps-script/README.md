# Receptor de snapshots do Dashboard V11 (Google Apps Script)

Este endpoint recebe snapshots agregados na aba `DashboardEvents` e, somente após o clique explícito em **Salvar Contatos na Planilha**, registros visíveis do Dashboard na aba `ContactLogs`. A chave de autenticação nunca é gravada na planilha.

## 1. Criar a planilha e o projeto

1. Crie uma planilha Google nova para os snapshots. O proprietário da implantação deve ter acesso de edição a ela.
2. Na planilha, abra **Extensões → Apps Script**. Isso cria um projeto vinculado; mantenha esse vínculo, pois o código usa a planilha ativa do projeto. A aba `DashboardEvents` e seu cabeçalho são criados automaticamente no primeiro teste autenticado ou POST válido.
3. No editor do Apps Script, abra `Code.gs`, substitua seu conteúdo pelo arquivo [`Code.gs`](./Code.gs) deste diretório e salve.

## 2. Configurar as Script Properties

No projeto Apps Script, abra **Configurações do projeto** (ícone de engrenagem) → **Propriedades do script** → **Adicionar propriedade do script**. Configure:

- `V11_EMAIL_DEPLOYMENT_ID`: ID da implantação do Web App (Deployment ID) que será aceita pelo receptor. Configure aqui o **Código de implantação** encontrado em **Implantar → Gerenciar implantações** e informe esse mesmo valor no campo `deploymentId` enviado pela extensão. Durante o setup inicial, pode ficar vazio; nesse caso, o endpoint só aceitará um `deploymentId` igualmente vazio. Preencha-o com o ID definitivo antes de usar a integração normalmente.
- `V11_EMAIL_SHARED_KEY`: uma chave compartilhada aleatória, longa e exclusiva para esta integração. Gere-a localmente com um gerador confiável de senhas/chaves (por exemplo, 32 bytes aleatórios em hexadecimal), guarde-a em um gerenciador de senhas e configure o mesmo valor na extensão. Não reutilize uma senha de conta.

As propriedades são comparadas exatamente. `V11_EMAIL_SHARED_KEY` não pode ficar vazia. Não coloque a chave em arquivos do repositório, URLs, capturas de tela ou mensagens de suporte. A chave é enviada somente no corpo JSON de requisições POST; o endpoint GET não aceita nem transporta credenciais.

## 3. Publicar como Web App

1. No editor Apps Script, clique **Implantar → Nova implantação**.
2. Selecione o tipo **Aplicativo da Web**.
3. Em **Executar como**, escolha sua conta (o proprietário que tem acesso à planilha).
4. Em **Quem pode acessar**, selecione a opção que permite que a extensão faça a chamada sem login interativo, normalmente **Qualquer pessoa**. A disponibilidade do rótulo depende das políticas da conta Google Workspace. A autenticação do endpoint é feita também pela chave compartilhada; não publique essa chave.
5. Clique em **Implantar** e conclua as permissões solicitadas.
6. Na tela de implantação, copie a **URL do app da Web** (normalmente termina em `/exec`). Esse é o endereço do endpoint que a extensão deve usar. Não use a URL `/dev` para a configuração de produção.

### Onde encontrar o Código de implantação e a URL

- **URL do App da Web**: aparece ao concluir a implantação; também pode ser consultada em **Implantar → Gerenciar implantações**, selecionando a implantação ativa.
- **Código de implantação**: em **Implantar → Gerenciar implantações**, abra/edite a implantação ativa e copie o **ID da implantação** (Deployment ID). Se a interface da versão atual do Apps Script mostrar esse campo como **Código de implantação**, é esse valor que deve ser usado. Ele identifica a implantação Apps Script, não é a URL e não é a chave compartilhada.

O **ID da implantação do Apps Script** é o valor esperado na propriedade `V11_EMAIL_DEPLOYMENT_ID` e no campo `deploymentId` do POST. A URL `/exec` é o destino HTTP e não deve ser colocada no lugar do ID. Se uma tela da extensão apresentar um campo com outro nome para esse mesmo identificador, use o ID da implantação do Apps Script ali; o cliente precisa enviar esse valor como `deploymentId`.

Se alterar o código depois de publicar, abra **Implantar → Gerenciar implantações → Editar** e selecione uma nova versão (ou crie outra implantação); salvar o editor não atualiza automaticamente a versão publicada.

## 4. Configurar e testar na extensão

Na V11, abra **Configurações → Google Sheets · Apps Script** e informe:

- **URL do endpoint / Apps Script Web App**: a URL `/exec` copiada na etapa de publicação;
- **Código de implantação / `deploymentId`**: o ID copiado em **Implantar → Gerenciar implantações** e configurado em `V11_EMAIL_DEPLOYMENT_ID`;
- **Chave compartilhada / API key**: o mesmo valor de `V11_EMAIL_SHARED_KEY`.

Use **Testar conexão**. Na primeira vez, o Chrome solicita acesso ao host do Apps Script. O botão envia um POST `text/plain` autenticado com `type: "connection_test"`; ele verifica a autenticação e o acesso à planilha, sem inserir snapshot nem enviar contatos. A chave fica no corpo e não em uma URL. Para testar manualmente:

```text
curl -L 'https://script.google.com/macros/s/SEU_ID_DE_IMPLANTACAO/exec' \
  -H 'Content-Type: text/plain;charset=utf-8' \
  --data '{"deploymentId":"SEU_DEPLOYMENT_ID","apiKey":"SUA_CHAVE","type":"connection_test"}'
```

A resposta bem-sucedida do teste é JSON com `ok: true` e `status: "ok"`. O botão **Salvar Contatos na Planilha** envia no máximo 500 registros visíveis por chamada como `contact_log`; nomes e e-mails são dados pessoais e devem ser tratados conforme a política de acesso e retenção da sua planilha. Uma chamada POST `dashboard_snapshot` válida responde `status: "accepted"`; a repetição do mesmo `eventId` responde `status: "duplicate"` sem inserir outra linha. A propriedade `status` no JSON representa o estado lógico da operação: o Apps Script `ContentService` não permite definir diretamente o código HTTP da resposta.

Formato de POST esperado:

```json
{
  "deploymentId": "identificador-configurado",
  "apiKey": "chave-compartilhada",
  "type": "dashboard_snapshot",
  "eventId": "id-unico-do-evento",
  "sentAt": "2026-12-02T12:00:00.000Z",
  "payload": {
    "total": 120,
    "ok": 110,
    "errors": 10,
    "deliveryRate": 91.7
  }
}
```

`payload` aceita um subconjunto não vazio destes campos, e somente estes: `total`, `ok`, `errors`, `responded`, `typing`, `campaignsCreated`, `contactsImported`, `messagesQueued`, `pending`, `optOuts`, `deliveryRate`, `processed`, `accepted`, `delivered`, `read`, `failed`, `blocked`, `uncertain`, `simulated`, `responders` e `responseRate`. Contagens devem ser inteiros não negativos; taxas podem ser decimais entre 0 e 100. Campos extras, campos textuais e endereços fora dos limites são rejeitados. Contagens de contatos/campanhas são agregadas — nunca inclua linhas ou identificadores individuais. `ok` significa aceitação informada pelo endpoint, não entrega. `eventId` deve ser único para cada snapshot lógico; reenvios após timeout reutilizam o mesmo ID para manter a operação idempotente.

## 5. Segurança e privacidade

O endpoint compara `deploymentId` com `V11_EMAIL_DEPLOYMENT_ID` e `apiKey` com `V11_EMAIL_SHARED_KEY`, rejeita campos fora do formato e limita `payload` a uma allowlist numérica. Um mutex de script protege a verificação e gravação do `eventId`, evitando duplicação em POSTs concorrentes. O teste de conexão é somente POST e não grava snapshots; requisições GET nunca incluem nem aceitam a chave. Os valores armazenados em snapshots são horário de recebimento, identificadores do evento/implantação, horário informado e métricas aprovadas; a chave não é armazenada.

A chave guardada localmente na extensão **não é um segredo forte contra alguém que controla o perfil/navegador do usuário**: essa pessoa pode inspecionar ou extrair configurações locais e enviar chamadas por conta própria. Trate-a como uma barreira básica de autenticação, restrinja o acesso à planilha e revogue/rotacione a chave se houver suspeita de exposição. Para impedir execução sem login interativo, a implantação pode precisar permitir acesso público; isso torna especialmente importante usar uma chave aleatória e proteger a URL e a planilha.

O endpoint recebe dados pessoais **somente no fluxo explícito `contact_log`**; os snapshots automáticos continuam sem dados pessoais. A extensão sincroniza snapshots agregados automaticamente quando o Dashboard é aberto/atualizado, em intervalos limitados, e só após conceder a permissão opcional do host pelo botão de teste. Usa POST com `text/plain` para evitar preflight CORS; o Apps Script lê o JSON em `e.postData.contents`. A resposta cross-origin depende do comportamento de redirect/CORS do Web App Google no Chrome; valide no navegador da extensão antes de produção e, se a política CORS bloquear a leitura, use um proxy HTTPS controlado em vez de expor uma chave em GET. Não inclua contatos, nomes, e-mails, scripts, mensagens, conteúdo de conversas ou outros dados pessoais no snapshot. Os snapshots são armazenados na planilha da sua conta Google; aplique controles de acesso e retenção adequados.
