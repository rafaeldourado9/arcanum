# Agente com adapter (Node.js)

Um agente de atendimento no WhatsApp, em que **o agente não sabe que o canal é o Arcanum**.
Esse é o padrão *adapter*: tudo o que é específico do Arcanum (assinatura do webhook,
deduplicação, `@lid`, `from_me`, `429`/`503` no envio) fica em **um** arquivo, e o resto do
código conversa com um canal abstrato de duas funções.

```
WhatsApp ── Arcanum ── webhook ──▶ ArcanumAdapter ──▶ agente (núcleo) ──▶ cérebro
                                          ▲                                 (regras ou Claude)
                                          └──────── send() ◀────────────────┘
```

- Zero dependências para rodar os testes e o modo com regras. O SDK `@anthropic-ai/sdk` só é
  carregado se você definir `ANTHROPIC_API_KEY`.
- Explicação completa do conceito:
  [Agentes e adapters](https://arcanumgateway.com.br/agents/)
  ([in English](https://arcanumgateway.com.br/en/agents/)).

## Estrutura

```
src/
  core/agent.js           o agente: memória, pausa quando um humano responde, handoff. Sem Arcanum.
  core/brains.js          dois cérebros: regras (faq.json) e Claude (company.md)
  adapters/arcanum.js     o adapter do Arcanum: webhook -> eventos do agente; send() -> API
  adapters/console.js     outro canal, para provar que o agente é independente do WhatsApp
  connect.js              a cola: liga um canal a um agente (10 linhas)
  server.js               servidor HTTP do webhook
  console.js              o mesmo agente no terminal
  notify.js               só envio: avisar um cliente a partir do seu sistema
test/                     33 testes, sem rede e sem WhatsApp
```

## Testar sem WhatsApp e sem chave

```bash
npm test                  # 33 testes, nenhuma dependência para instalar
node src/console.js       # converse com o agente no terminal
```

No terminal, `/human` simula uma pessoa assumindo a conversa (o agente se cala) e `/quit` sai.

## Ligar ao Arcanum

```bash
export ARCANUM_URL=http://localhost:3100
export ARCANUM_KEY=...                 # de preferência uma chave com escopo da sessão
export ARCANUM_INSTANCE=demo           # nome da sessão
export ARCANUM_WEBHOOK_SECRET=...      # o segredo do webhook dessa sessão
node src/server.js                     # ouve em :8000
```

Aponte o webhook da sessão para `http://<este-servidor>:8000/webhooks/whatsapp/demo` (painel,
aba da sessão, ou `POST /api/events/webhook/demo`) e use **Enviar teste**. Sem
`ARCANUM_WEBHOOK_SECRET` a assinatura não é conferida: só faça isso em desenvolvimento.

## Com Claude

```bash
npm install                            # instala o SDK
export ANTHROPIC_API_KEY=...
node src/server.js                     # ou: node src/console.js
```

Edite [`company.md`](company.md): é tudo o que o agente pode afirmar sobre a empresa. O prompt
manda o agente chamar uma pessoa quando não souber, em vez de inventar. O modelo padrão é
`claude-opus-5-5`; troque com `ANTHROPIC_MODEL`.

## Avisar um cliente (só envio)

```bash
ARCANUM_KEY=... ARCANUM_INSTANCE=demo node src/notify.js 5511999999999 "Seu pedido saiu!"
```

## O que este exemplo NÃO faz de propósito

- **Não persiste nada.** Histórico, pausas e a memória de deduplicação ficam na memória do
  processo: reiniciar apaga tudo. Em produção, use banco ou Redis, e grave o evento recebido
  **antes** de responder `200` (assim uma queda não perde a mensagem).
- **Não garante envio exatamente uma vez.** O envio de texto não tem chave de idempotência;
  o adapter só repete `429` e `503` (a mensagem não foi aceita) e não repete timeout. Para
  garantia mais forte, grave o envio numa tabela "outbox" antes de chamar a API.
- **Só lê texto.** Áudio, imagem e figurinha são ignorados.
- **Um processo só.** Com vários servidores, a deduplicação em memória não enxerga os outros.
