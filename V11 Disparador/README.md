# V11 — Gerenciador de Disparadores WhatsApp

Versão independente baseada na pasta [`V10 Disparador`](https://github.com/Leonardo-aguiar-ag/gerenciador-de-disparadores-Whatsapp/tree/main/V10%20Disparador) do repositório original. O foco desta release é impedir o envio de telefones inválidos, manter a sequência da lista no Dashboard e exigir uma confirmação informada antes de iniciar qualquer fila.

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

## Instalar a extensão

1. Abra `chrome://extensions` e ative **Modo do desenvolvedor**.
2. Escolha **Carregar sem compactação** e selecione a pasta raiz deste repositório (onde está `manifest.json`).
3. Abra o WhatsApp Web, autentique a sessão e confira a conexão na aba **Configurações**.
4. Cole ou importe a lista, cadastre pelo menos um script não vazio, informe opcionalmente campos obrigatórios (por exemplo, `nome,campo_1`) e use **Pré-visualizar** para revisar bloqueios, duplicatas e avisos por registro.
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

Acesse `http://localhost:3000`. A base padrão da V11 é `backend/data/v11.sqlite`. Configure `DB_FILE` para usar outro caminho. O backend pode continuar usando `V10_API_KEY` para compatibilidade com instalações existentes; defina a chave e a mesma chave na extensão antes de expor a API em uma rede.

## Testes

```bash
cd backend
npm test
```

Os testes cobrem sintaxe e manifesto da extensão, parsing de CSV/TXT, reconhecimento de cabeçalho, duplicatas após normalização, bloqueio de telefones suspeitos, campos obrigatórios, prévia sem envio, fila estável, reenvios recentes, estimativas e os fluxos existentes do backend.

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
