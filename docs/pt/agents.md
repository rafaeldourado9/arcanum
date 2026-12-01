# Agentes e adapters

O Arcanum é o **canal**: ele conecta um número de WhatsApp e entrega e recebe mensagens. Quem
decide **o que responder** é o seu agente, seja um FAQ por regras, um fluxo de triagem ou um
modelo de IA. Esta página explica como manter os dois separados (o padrão *adapter*), o que
faz um agente ser bom e mostra quatro modelos que você pode copiar.

O código completo, com 33 testes, está em
[`examples/agent-adapter`](https://github.com/rafaeldourado9/arcanum/tree/main/examples/agent-adapter).

## O conceito de adapter

Um **adapter** é uma camada fina que traduz entre dois vocabulários que não deveriam se
conhecer. Aqui, entre o vocabulário do **Arcanum** e o do **seu agente**:

| Do lado do Arcanum | Do lado do agente |
|---|---|
| Webhook `POST` assinado com `X-Hub-Signature-256` | "chegou uma mensagem" |
| `from` em JID (`@s.whatsapp.net` ou `@lid`) | `conversationId` |
| `from_me: true` | "uma pessoa assumiu a conversa" |
| O mesmo evento chegando duas vezes | (o agente nunca vê a segunda) |
| `429` limite por minuto, `503` sessão desconectada | `send(conversa, texto)` que dá certo ou falha com clareza |

```mermaid
flowchart LR
    W[(WhatsApp)] <--> A[Arcanum]
    A -- webhook assinado --> D[Adapter do Arcanum]
    D -- evento simples --> N[Núcleo do agente]
    N --> B[Cérebro: regras ou IA]
    N -- resposta --> D
    D -- POST sendText --> A
```

O padrão tem o nome técnico de *ports and adapters* (arquitetura hexagonal). O **núcleo** define
uma "porta", o que ele precisa do mundo de fora, e cada **adapter** a implementa para um canal.
Neste caso a porta tem duas funções:

```javascript
// Qualquer objeto com estas duas funções é um canal válido para o agente.
channel.onEvent(handler)            // recebe os eventos do canal
channel.send(conversationId, text)  // envia uma resposta
```

E a cola entre canal e agente cabe em dez linhas:

```javascript
export function connect(channel, agent) {
  channel.onEvent(async (event) => {
    const { reply } = await agent.handle(event);
    if (reply) await channel.send(event.conversationId, reply);
  });
}
```

### Por que separar

1. **O agente fica testável sem WhatsApp.** O núcleo recebe eventos simples e devolve texto: dá
   para testar com um `for` e uma asserção, sem celular, sem Arcanum e sem internet. O exemplo
   tem 33 testes que rodam em 200 ms.
2. **Os detalhes do Arcanum ficam em um lugar só.** Assinatura, deduplicação, `@lid`, `from_me`,
   `429`/`503`: se o Arcanum mudar ou você corrigir um detalhe, mexe em **um** arquivo, não em
   cada regra do agente.
3. **Trocar o canal não reescreve o agente.** O exemplo traz um segundo adapter, o de console
   (`node src/console.js`), que conversa com o *mesmo* agente pelo terminal. Um adapter de
   Telegram, de chat no site ou de e-mail seria mais um arquivo, e o agente não mudaria.
4. **Trocar o cérebro também é fácil.** As regras e o Claude implementam a mesma função
   `({ history }) => { text, handoff }`. Começar por regras e migrar para IA (ou o contrário)
   não mexe no adapter.

### O que mora no adapter (e só nele)

| Entrada (Arcanum → agente) | Saída (agente → Arcanum) |
|---|---|
| Conferir a assinatura sobre o **corpo bruto**, em tempo constante | Montar a chamada `POST /api/message/sendText/{sessão}` com `X-Api-Key` |
| Deduplicar por `message_id` (o Arcanum entrega pelo menos uma vez) | Repetir só `429` e `503`, com espera crescente |
| Traduzir `from_me` para "um humano assumiu" | **Não** repetir timeout (pode ter sido aceito, e repetir duplicaria) |
| Ignorar `typing`, `test` e eventos que ainda não existem | Não repetir `400` e `404`: o erro é seu |
| Responder `200` na hora e rodar o agente depois | Timeout em toda chamada |
| Guardar o `from` exatamente como veio | Nunca registrar telefone nem texto no log |

Os motivos de cada item estão em [Boas práticas e prompts de integração](integration-prompts.md).

## O que faz um bom agente

Um agente de WhatsApp lida com pessoas de verdade, no número da sua empresa. Estas oito
características separam o que funciona em produção do que impressiona só na demonstração:

1. **Escopo claro.** Ele sabe o que pode afirmar e o que não pode. Uma lista curta e verdadeira
   (`company.md` no exemplo) vale mais que um prompt enorme. O que não está lá, ele não inventa.
2. **Sabe chamar uma pessoa.** Quando o cliente pede, quando reclama de algo grave ou quando o
   agente não sabe, ele passa a conversa adiante em vez de arriscar um palpite.
3. **Sai da frente quando um humano responde.** Se alguém da equipe escreve pelo celular
   (`from_me`), o agente se cala naquela conversa por um tempo (30 minutos no exemplo). Bot
   respondendo por cima de atendente é a reclamação mais comum.
4. **Memória com limite.** Guarda as últimas mensagens de cada conversa, não todas. Conversa
   longa não pode crescer sem fim, nem em custo nem em risco de vazar contexto.
5. **Falha com elegância.** Se o cérebro cai (API fora, limite), o cliente recebe **uma**
   mensagem honesta e a conversa vai para uma pessoa. Nada de silêncio, nem do mesmo erro
   repetido a cada mensagem.
6. **Idempotente.** Ver a mesma mensagem duas vezes não gera duas respostas.
7. **Barato e rápido onde dá.** Pergunta frequente é resolvida por regra (custo zero, resposta
   previsível); a IA entra no resto. Conversa de WhatsApp pede esforço de raciocínio baixo, não
   o máximo.
8. **Só fala com quem espera.** O Arcanum usa o protocolo do WhatsApp Web, e mensagem em massa
   ou fora de contexto pode banir o número. Veja [Anti-ban](anti-ban.md).

## Quatro modelos de agente

Todos usam o **mesmo núcleo e o mesmo adapter**; muda só o cérebro (ou a ausência dele).

### 1. FAQ por regras

Casa palavras-chave sem acento e sem diferença de maiúscula (`faq.json`) e, se nada casar,
passa para uma pessoa. É o cérebro `rulesBrain`.

- **Use quando:** as perguntas se repetem (horário, endereço, formas de pagamento).
- **Vantagem:** custo zero, previsível, sem risco de inventar.
- **Limite:** não entende o que você não previu.

### 2. Triagem com atendimento humano

O mesmo FAQ, mais a regra de que **pedido de atendente ou pergunta fora do roteiro passa para a
equipe**, e de que uma resposta da equipe pelo celular pausa o agente naquela conversa. Já vem
no núcleo (`handoff` e `human_replied`). Veja também a
[aula de atendimento humano](tutorials/human-takeover.md).

- **Use quando:** você quer que o bot resolva o simples e entregue o resto sem atrito.

### 3. Agente com Claude

O cérebro `claudeBrain` manda o histórico da conversa ao Claude, com um prompt que o limita ao
conteúdo de `company.md` e o manda chamar uma pessoa quando não souber. Detalhes que importam:

- **Esforço baixo** (`effort: "low"`): conversa de WhatsApp valoriza rapidez.
- **Recusa vira passagem para humano**, nunca uma resposta vazia ao cliente.
- **Modelo de reserva** habilitado no mesmo pedido, para o caso de o classificador de segurança
  recusar uma mensagem legítima.
- **O SDK só é carregado se houver `ANTHROPIC_API_KEY`**: o resto do exemplo e os testes rodam
  sem instalar nada.

```bash
npm install
export ANTHROPIC_API_KEY=...
node src/server.js
```

- **Use quando:** as perguntas variam e as respostas dependem do contexto da conversa.
- **Cuidado:** a IA continua sendo um agente que fala em nome da sua empresa. Dê a ela só o
  que ela pode afirmar, e mantenha a passagem para humano.

### 4. Avisos só de saída

Nem todo agente conversa. Muitos só **avisam**: pedido enviado, boleto, lembrete de consulta.
Aqui só o lado "enviar" do adapter é usado, sem webhook nem cérebro:

```bash
ARCANUM_KEY=... ARCANUM_INSTANCE=demo node src/notify.js 5511999999999 "Seu pedido saiu!"
```

O adapter cuida do que importa no envio: espera e repete `429`/`503`, não repete o que pode
duplicar e falha com mensagem clara. Veja a [aula de avisos](tutorials/notifications.md).

!!! tip "Quer ir além"
    Um agente que **consulta** o status de um pedido ou **cria** um agendamento é o modelo 3 com
    ferramentas: o núcleo chama uma função do seu sistema e devolve o resultado ao modelo. O
    adapter não muda. O exemplo não traz isso para continuar pequeno; o ponto de encaixe é a
    função `brain`.

## Escrevendo o seu adapter

Para ligar outro canal (ou outro sistema) ao mesmo agente:

1. Crie uma classe com `onEvent(handler)` e `send(conversationId, text)`.
2. Traduza o que chega do canal para `{ type: "message", conversationId, text }` e para
   `{ type: "human_replied", conversationId }` quando uma pessoa assumir.
3. Resolva **dentro do adapter** o que é específico do canal (autenticação, repetições, limites).
4. Chame `connect(seuAdapter, agent)`.

O `ConsoleAdapter` tem 30 linhas e é um bom ponto de partida.

## O que o exemplo não faz, de propósito

- **Não persiste nada.** Histórico, pausas e deduplicação ficam na memória do processo. Em
  produção, use banco ou Redis, e grave o evento recebido **antes** de responder `200`.
- **Não garante envio exatamente uma vez.** O envio de texto não tem chave de idempotência. Para
  garantia mais forte, grave o envio numa tabela "outbox" antes de chamar a API.
- **Só lê texto**, e roda em **um processo só** (a deduplicação em memória não enxerga outros
  servidores).

## Próximos passos

- [Integrações sem código](integrations.md): n8n, Make, Zapier e Apps Script, para quando você
  não quer escrever um agente.
- [Boas práticas e prompts de integração](integration-prompts.md): prompts prontos para um
  agente de IA montar a integração do jeito certo.
- [Webhooks](webhooks.md) e [Enviando mensagens](messages.md): a referência do que o adapter
  traduz.
