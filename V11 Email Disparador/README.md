# V11 — Gerenciador de Disparadores por E-mail

Versão independente baseada na V11 do disparador original. Preserva prévia confirmada, validação de lista, duplicatas, opt-out, fila FIFO, pausa, retomada, retries com backoff, warm-up, horário comercial, dashboard, backup, perfis, scripts, placeholders, spintax e Google Sheets.

## Envio real

O modo mais simples é escolher **Gmail pessoal** na aba Configurações. Ative a verificação em duas etapas da conta Google, crie uma senha de aplicativo e informe o Gmail e essa senha no disparador. A senha normal do Google não funciona e nunca deve ser colocada na extensão. O backend usa SMTP seguro do Gmail (`smtp.gmail.com`, porta 465) e guarda a credencial somente no `.env` local.

Também é possível escolher **Resend / API HTTP** e configurar `EMAIL_PROVIDER_API_KEY`, `EMAIL_FROM` e `EMAIL_API_URL`. Sem uma credencial válida, o modo simulação continua disponível. A primeira linha do script é usada como assunto quando `EMAIL_SUBJECT` não estiver configurado; o restante é enviado como texto e HTML escapado.

```shell
cd backend
cp .env.example .env
npm install
npm run build
npm test
npm start
```

Use somente destinatários que autorizaram o recebimento, mantenha opt-outs e cumpra LGPD, CAN-SPAM e as políticas do provedor. A API confirma aceitação do provedor; entrega, abertura e respostas dependem de eventos/webhooks do provedor.

## Instalação

1. Abra `chrome://extensions` e ative o modo do desenvolvedor.
2. Escolha **Carregar sem compactação** e selecione esta pasta.
3. Inicie o backend em `127.0.0.1:3000`, autorize o backend local e configure o remetente/API.
4. Importe uma lista com `email;nome;campo1` ou uma coluna `email`/`e-mail`, revise a prévia e confirme o envio.

### Iniciar sem PowerShell

No Windows, basta dar duplo clique no arquivo **Iniciar Disparador de Email.bat**, localizado nesta pasta. Na primeira execução ele instala as dependências e compila o backend automaticamente; nas próximas, apenas inicia o servidor. Mantenha a janela aberta enquanto usar a extensão.

A pasta não altera a V11 do WhatsApp.
