# Integrações sem código

Seu sistema (ERP, CRM, loja, planilha, automação) conversa com o Arcanum por **HTTP**, sem
você alterar código do Arcanum e, na maioria dos casos, sem escrever código nenhum. São só
dois pontos de contato:

| Sentido | O que configurar no outro sistema |
|---|---|
| **Receber** mensagens do WhatsApp | Você aponta o [webhook](webhooks.md) do Arcanum para uma URL do outro sistema. |
| **Enviar** mensagens pelo WhatsApp | O outro sistema faz um `POST` na API do Arcanum. |

Tudo abaixo usa só isso. Os nomes de menus das ferramentas de terceiros mudam com o tempo;
o que não muda é o contrato HTTP descrito aqui.

## O contrato em uma tabela

=== "Receber (Arcanum chama você)"

    | Item | Valor |
    |---|---|
    | Método | `POST` |
    | URL | A que você cadastrar: `POST /api/events/webhook/{sessão}` ou o campo **URL** do painel. |
    | Corpo | JSON ([formato `simple` ou `meta`](webhooks.md#formato-simple-padrao)). |
    | Assinatura | Header `X-Hub-Signature-256: sha256=<HMAC-SHA256 do corpo bruto>`. |
    | Resposta esperada | Qualquer `2xx`, em até 30 segundos. |

=== "Enviar (você chama o Arcanum)"

    | Item | Valor |
    |---|---|
    | Método e URL | `POST https://SEU-ARCANUM/api/message/sendText/{sessão}` |
    | Header | `X-Api-Key: <chave>` e `Content-Type: application/json` |
    | Corpo | `{"number": "5511999999999", "text": "Olá!"}` |
    | Resposta | `202` (na fila), `429` (limite por minuto), `503` (sessão desconectada). |

!!! tip "Use uma chave com escopo, não a mestra"
    Para cada sistema de terceiros, crie uma chave que enxerga só a sessão dele
    (`POST /api/keys`, veja [Segurança](security.md#hospedar-para-varios-clientes-chaves-com-escopo)).
    Se ela vazar, você revoga só essa, na hora.

## Sistema que já fala a API oficial da Meta

Se o sistema foi feito para o webhook da **WhatsApp Cloud API**, ele lê as mensagens do
Arcanum **sem mudar uma linha**: ligue `GATEWAY_WEBHOOK_FORMAT=meta` e o envelope é o mesmo
(`entry[].changes[].value.messages[]`). Detalhes em [Formato `meta`](webhooks.md#formato-meta).

## n8n

**Receber:**

1. Crie um workflow com o nó **Webhook**: método `POST`, um caminho longo e aleatório.
   Em **Respond**, escolha *Immediately* (devolve `200` na hora e o resto roda depois).
2. Em *Options*, ative **Raw Body** se for conferir a assinatura.
3. Cole a **Production URL** do nó no campo URL do webhook do Arcanum (painel, aba da sessão)
   e clique em **Enviar teste**.
4. Logo depois do nó Webhook, filtre: descarte `from_me = true` e itens com `event` preenchido
   (`typing`, `test`, `send_failed`).
5. Evite duplicatas com o nó **Remove Duplicates**, usando `message_id` como chave
   (a operação que lembra de execuções anteriores).

**Enviar:** nó **HTTP Request**, método `POST`, URL `https://SEU-ARCANUM/api/message/sendText/vendas`,
*Send Headers* com `X-Api-Key`, *Send Body* como **JSON**:

```json
{ "number": "{{ $json.telefone }}", "text": "Oi {{ $json.nome }}, seu pedido saiu!" }
```

## Make (Integromat)

- **Receber:** módulo **Webhooks > Custom webhook**. Copie a URL gerada para o Arcanum, mande
  um **Enviar teste** e use *Re-determine data structure* para o Make aprender os campos.
  Coloque um **filtro** depois do módulo: `from_me` igual a `false` e `event` vazio.
- **Enviar:** módulo **HTTP > Make a request**, método `POST`, header `X-Api-Key`, *Body type*
  `Raw`, *Content type* `JSON (application/json)`, corpo igual ao do exemplo acima.
- **Duplicatas:** grave `message_id` num **Data store** e só continue se a busca não achar.

## Zapier

- **Receber:** gatilho **Webhooks by Zapier > Catch Hook** (ou *Catch Raw Hook*, se precisar
  do corpo bruto). Cole a URL no Arcanum e use **Enviar teste**.
- **Enviar:** ação **Webhooks by Zapier > POST**, *Payload Type* `json`, campos `number` e
  `text`, e em *Headers* `X-Api-Key`.

## Google Planilhas / Apps Script

Um web app do Apps Script recebe mensagens e grava numa planilha. O Apps Script **não expõe os
headers** da requisição, então ele não consegue conferir a assinatura: use um token longo na
própria URL (`?token=...`) e confira-o no código.

```javascript
// Implantar > Nova implantação > App da Web (executar como você, acesso: qualquer pessoa)
const TOKEN = "troque-por-um-token-longo-e-aleatorio";

function doPost(e) {
  if (e.parameter.token !== TOKEN) return ContentService.createTextOutput("negado");
  const msg = JSON.parse(e.postData.contents);
  if (msg.event || msg.from_me) return ContentService.createTextOutput("ok");

  const aba = SpreadsheetApp.getActive().getSheetByName("mensagens");
  const ids = aba.getRange("A:A").getValues().flat();      // idempotência: já vi este id?
  if (!ids.includes(msg.message_id)) {
    aba.appendRow([msg.message_id, msg.from, msg.push_name, msg.text, new Date()]);
  }
  return ContentService.createTextOutput("ok");
}

// Enviar uma mensagem a partir da planilha
function enviar(numero, texto) {
  UrlFetchApp.fetch("https://SEU-ARCANUM/api/message/sendText/vendas", {
    method: "post",
    contentType: "application/json",
    headers: { "X-Api-Key": PropertiesService.getScriptProperties().getProperty("ARCANUM_KEY") },
    payload: JSON.stringify({ number: numero, text: texto }),
  });
}
```

A URL do web app vai no webhook do Arcanum com o token: `https://script.google.com/macros/s/.../exec?token=...`.
Guarde a chave do Arcanum em *Propriedades do script*, nunca na planilha.

## Qualquer sistema que dispara um HTTP

ERP, CRM, plataforma de loja, formulário, monitoramento: se ele tem uma ação "chamar webhook"
ou "requisição HTTP", configure estes quatro campos e pronto:

| Campo | Valor |
|---|---|
| URL | `https://SEU-ARCANUM/api/message/sendText/vendas` |
| Método | `POST` |
| Header | `X-Api-Key: <chave com escopo>` |
| Corpo (JSON) | `{"number": "{{telefone}}", "text": "{{mensagem}}"}` |

Se o sistema **só consegue mandar o JSON dele** (formato fixo, sem como montar o corpo do
Arcanum), ponha n8n, Make ou Zapier no meio: eles recebem o JSON do sistema e montam a chamada
do Arcanum. Não precisa mexer em nenhum dos dois lados.

## Testando sem escrever nada

```bash
# o Arcanum manda um evento "test" assinado para a URL cadastrada e mostra o resultado
curl -X POST -H "X-Api-Key: $ARCANUM_KEY" http://localhost:3100/api/events/webhook/vendas/test
```

O painel mostra as **entregas recentes** de cada sessão (evento, status HTTP e duração), e
`GET /api/events/webhook/{sessão}/deliveries` devolve a mesma lista.

## Antes de ir para produção

Receber e enviar mensagens parece simples até o primeiro erro de rede. As
[boas práticas e prompts de integração](integration-prompts.md) explicam o porquê de cada
cuidado (idempotência, resposta rápida, assinatura, reenvio) e trazem prompts prontos para
um agente de IA montar a integração do jeito certo.
