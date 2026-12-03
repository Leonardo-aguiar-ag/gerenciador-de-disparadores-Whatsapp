# V11 — Gerenciador de Disparadores WhatsApp

Versão V11 localizada nesta subpasta do repositório original. O foco desta release é impedir o envio de telefones inválidos, manter a sequência da lista no Dashboard e exigir uma confirmação informada antes de iniciar qualquer fila.

## Correções e mudanças da V11

- **Fila FIFO:** a fila mantém a ordem original dos contatos válidos; duplicados removidos não deslocam nem invertem a ordem dos demais. O Dashboard também apresenta os registros em ordem cronológica crescente, preservando a sequência do processamento em vez de colocar o resultado mais recente no topo.
- **Bloqueio de números inválidos:** telefones que não passam na validação estrutural são excluídos antes da criação da fila. O content script faz uma segunda checagem imediatamente antes de abrir o contato; se um valor inválido chegar por outro caminho, ele é registrado como `INVÁLIDO` e nunca é enviado.
- **Dashboard de inválidos:** os contatos rejeitados na confirmação ficam registrados como `INVÁLIDO`, com o nome/valor original e motivo; são contabilizados em **ERROS**, não em **OK**.
- **Confirmação obrigatória:** antes de iniciar, a extensão mostra contatos totais, válidos na lista, válidos elegíveis para envio agora, inválidos, duplicados ignorados, enviados recentemente, contatos adiados pelo limite de warm-up, scripts não vazios válidos e estimativa mínima/máxima de tempo. Cancelar não inicia a fila.
- **Validação avançada da lista:** reconhece e ignora um cabeçalho inicial comum; compara duplicatas após normalizar o telefone; bloqueia letras, ramais e símbolos inesperados no telefone; mostra quando a formatação aceita será normalizada; sinaliza placeholders de script sem valor; e permite exigir nome/campos extras. A prévia explica o motivo por registro e não inicia envios.
- **Contadores corrigidos:** sucessos não incluem timeouts ou falhas. A estimativa considera processamento e delays configurados, e informa que não inclui latência variável do WhatsApp ou espera pelo horário comercial.
- **Scripts mais previsíveis:** placeholders como `[NOME]`, `[CAMPO_1]`, `[TELEFONE]` e `[PHONE]` são substituídos de forma consistente no envio; as variações de script completam um ciclo sem repetição antes de começar outro.
- **Detecção de erro mais específica:** avisos de número inválido são buscados em diálogos/alertas visíveis, não no texto inteiro da página, evitando confundir uma mensagem antiga com o contato atual.
- **Correções adicionais:** data de início de warm-up inválida não produz limite `NaN`; pausas por lote não são aplicadas depois do último contato nem quando a execução já atingiu o limite do warm-up; o gráfico usa datas locais de forma consistente.
- **Backend resiliente:** claims transacionais com leases e tokens impedem processamento concorrente; um POST iniciado que perdeu confirmação vira `uncertain`, nunca é reenviado cegamente. HTTP 429 respeita `Retry-After`/backoff e o backend retoma automaticamente no vencimento, inclusive após reinício; HTTP 408 segue para revisão manual.
- **Importação não destrutiva:** parser CSV compartilhado lê cabeçalhos, aspas e células multilinha; merge por telefone mantém ID, histórico, campos existentes quando a nova célula está vazia, tags, consentimento e opt-out.
- **Métricas e webhooks:** `accepted` não é exibido como entregue; estados `delivered`/`read`, falhas, bloqueios e respostas reais são separados. Eventos de status são reconciliados pelo timestamp do provedor, mesmo quando chegam fora de ordem. O webhook Cloud API verifica challenge GET, HMAC SHA-256 e deduplica eventos; respostas anteriores à entrega não contam na taxa de resposta.
- **Google Sheets:** sincronização idempotente de métricas agregadas via Apps Script, com teste autenticado POST que não grava snapshot nem envia contatos; Código de implantação, App da Web URL e chave compartilhada ficam em Configurações.
- **Segurança:** API do backend vinculada por padrão a `127.0.0.1`; host permissions para backend e Apps Script são opcionais e solicitadas após ação explícita.

## Instalar a extensão

1. Abra `chrome://extensions` e ative **Modo do desenvolvedor**.
2. Escolha **Carregar sem compactação** e selecione a pasta `V11 Disparador` (a pasta que contém `manifest.json`), não a raiz do repositório.
3. Abra o WhatsApp Web, autentique a sessão e confira a conexão na aba **Configurações**.
4. Cole ou importe a lista, configure o DDI padrão, cadastre pelo menos um script não vazio, informe opcionalmente campos obrigatórios (por exemplo, `nome,cidade`) e use **Pré-visualizar** para revisar bloqueios, duplicatas e avisos por registro.
5. Clique em **Iniciar disparo**, revise os números e confirme a janela de prévia. Os inválidos são excluídos da fila.

Use somente contatos que tenham autorizado o recebimento, respeite solicitações de opt-out e as regras aplicáveis da plataforma. A validação local confirma apenas o **formato estrutural** do telefone; ela não prova que o número exista, tenha WhatsApp ou pertença à pessoa indicada.

## Backend opcional

Requer Node.js 22.13 ou superior, devido ao uso de `node:sqlite`:

```bash
cd backend
cp .env.example .env
npm install
npm run build
npm test
npm start
```

Acesse `http://127.0.0.1:3000`. A base padrão da V11 é `backend/data/v11.sqlite`; configure `DB_FILE` para outro caminho. O servidor carrega `.env` se existir e usa `HOST=127.0.0.1` por padrão. Mantenha o backend na máquina local; para expor em uma rede, defina uma `V10_API_KEY` longa e configure a mesma chave na extensão, além de restringir firewall/TLS.

### WhatsApp Cloud API e webhooks

Para webhooks reais, configure `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET`, `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` e `WHATSAPP_API_VERSION` no `.env`. Em Meta, informe o callback HTTPS público/proxy para `/webhooks/whatsapp`, o verify token correspondente e assine eventos de mensagens/status. O backend valida `X-Hub-Signature-256`; **não exponha a porta local diretamente à internet**. Use um proxy HTTPS autenticado/restrito. Sem Cloud API, a V11 Web não confirma entrega/leitura nem interpreta respostas inbound.

### Google Sheets

Siga [`integrations/apps-script/README.md`](./integrations/apps-script/README.md) e cole [`Code.gs`](./integrations/apps-script/Code.gs) no Apps Script vinculado à planilha. Na extensão, abra **Configurações → Google Sheets · Apps Script**, informe Código de implantação, App da Web URL e chave compartilhada. **Testar conexão** usa POST autenticado sem gravar snapshots; a sincronização posterior envia apenas métricas numéricas agregadas, nunca dados de contato. A chave salva no navegador não é segredo forte contra quem controla o perfil local.

## Testes

```bash
cd backend
npm test
```

Os testes cobrem sintaxe e manifesto da extensão, CSV/TXT com aspas/células multilinha, reconhecimento de cabeçalho, merge idempotente sem perda de consentimento/histórico, webhooks HMAC e deduplicados, métricas, categorias de scripts, duplicatas, bloqueio de telefones suspeitos, leases e concorrência.

## Estrutura

- `popup/`: interface, prévia, confirmação e Dashboard.
- `content/`: adaptador e execução sequencial no WhatsApp Web.
- `background/`: persistência local e mensagens da extensão.
- `shared/`: parsing de telefone/scripts, validação avançada da lista, retries e planejamento da fila.
- `backend/`: API TypeScript e banco SQLite.

Os nomes internos de armazenamento `v10*` e o formato de backup `v10-backup-v1` foram mantidos intencionalmente para facilitar a leitura dos dados locais legados. A cópia V11 tem a sua própria pasta e versão; não substitui nem altera a pasta V10 original.

## Limitações e próximos passos recomendados

1. **Validação confiável de elegibilidade:** usar a API oficial do WhatsApp Business/Cloud para validar consentimento e estado do contato; a extensão Web não consegue verificar com segurança existência/entrega antes do envio.
2. **Consentimento e opt-out persistentes:** registrar origem, data e prova de consentimento; bloquear opt-outs no momento da montagem da fila e oferecer mecanismo de descadastro nas mensagens.
3. **Testes de integração da interface:** criar cenários automatizados com WhatsApp Web simulado para testar modal de inválido, envio, timeout, pausa, parada e retomada sem depender de seletores reais.
4. **Recuperação/idempotência por contato:** persistir o índice exato e um identificador de execução, impedindo reenvio acidental após fechar/recarregar a aba ou receber resposta duplicada.
5. **Mensagens mais seguras:** exigir revisão do conteúdo e incluir controles de frequência conforme política, evitando listas frias ou mensagens não solicitadas.
6. **Confiabilidade técnica:** substituir seletores DOM frágeis por integração oficial; fazer migração gradual para API oficial, com rate limits e observabilidade do backend.
7. **Dashboard:** separar eventos de validação dos envios efetivos; manter colunas de sequência da lista, horário, status detalhado, motivo e identificador da execução.

A interação com WhatsApp Web depende da interface do próprio serviço e pode mudar sem aviso. Nenhum indicador local de `OK` deve ser interpretado como confirmação de leitura ou entrega final.
