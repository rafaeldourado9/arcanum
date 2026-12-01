# Boas práticas e prompts de integração

Integrar um webhook leva dez minutos; integrar **direito** é o que evita mensagem duplicada,
resposta perdida e vazamento de dados três meses depois. Esta página tem duas partes: o
**porquê** de cada prática e **prompts prontos** para colar em um agente de IA (Claude Code,
Cursor, Copilot, Codex, Gemini CLI...) ou entregar a quem vai integrar.

## As práticas e por que existem

| Prática | Por que |
|---|---|
| **Idempotência**: guardar o `message_id` e ignorar se já foi processado | O Arcanum entrega **pelo menos uma vez**, não exatamente uma: se a sua resposta `200` se perder no caminho, ele repete um evento que você já processou (e seu proxy, balanceador ou fila também podem repetir). Sem idempotência, o cliente recebe a resposta do bot duas vezes. Com ela, repetir é inofensivo. A chave pode ser o `message_id` ou o cabeçalho `X-Arcanum-Delivery`, que é o mesmo em todas as tentativas. |
| **Responder `2xx` rápido** e processar depois, numa fila | Cada tentativa espera até 30 segundos, e o Arcanum repete falhas temporárias algumas vezes (até 5, com espera crescente). Uma rota lenta que estoura o tempo gasta tentativas e atrasa as mensagens seguintes da mesma conversa. Aceite, grave, devolva `200` e trabalhe em segundo plano. |
| **Gravar o evento antes de processar** | O reenvio do Arcanum acaba depois de poucas tentativas e a fila dele vive só na memória: se o seu processamento falhar depois do `200`, o Arcanum não sabe. Gravando o corpo recebido você reprocessa a partir do que gravou, em vez de perder a mensagem. |
| **Conferir a assinatura sobre o corpo bruto**, em tempo constante | Sem isso, qualquer pessoa que descubra sua URL pode forjar mensagens "de clientes". Tem que ser sobre os **bytes exatos** recebidos (reserializar o JSON muda os bytes) e com comparação em tempo constante (evita ataque por temporização). |
| **Ignorar o que você não entende** (`event` desconhecido, `type` novo, campos extras) | O formato cresce: já existem `typing`, `send_failed` e `test`. Quem rejeita campo desconhecido quebra a cada versão. Responda `200` e siga. |
| **Tratar `from_me`** | `from_me: true` é mensagem enviada pelo próprio número, inclusive o que um humano digitou no celular. Sem tratar, o bot responde a si mesmo em laço, ou atropela o atendente. |
| **Responder para o `from` exatamente como veio** | Pode ser `@s.whatsapp.net` ou `@lid`; não é sempre um telefone. Cortar ou "consertar" o valor leva a mensagens para o lugar errado. |
| **Não assumir ordem nem exatidão do relógio** | O Arcanum mantém a ordem dentro de cada conversa, mas uma repetição ou um receptor com vários servidores pode embaralhar. Use `timestamp` (segundos Unix, em texto) para ordenar, não a hora de chegada. |
| **Backoff no envio**: `429` e `503` são temporários | `429` = limite por minuto da camada anti-ban; `503` = sessão desconectada. Repetir em laço apertado piora. Espere e tente de novo com intervalo crescente. `400`/`404` não adiantam repetir. |
| **Evitar envio duplicado por conta própria** | `sendText` não tem chave de idempotência: se o seu pedido estourar o tempo e você repetir, o cliente pode receber duas vezes. Registre o envio antes (uma linha "a enviar"), marque quando vier `2xx`, e só repita se não houver resposta. |
| **Chave com escopo e segredo fora do código** | Uma chave que só enxerga uma sessão limita o estrago de um vazamento, e dá para revogar só ela. Segredos ficam em variável de ambiente ou cofre, nunca no repositório. |
| **Não registrar corpo, telefone nem texto nos logs** | O Arcanum nem guarda o corpo das entregas, justamente para não reter dado pessoal. Seus logs devem seguir o mesmo princípio: registre `message_id` e status. |
| **Limitar o tamanho do corpo** | Mídia chega em base64 (até dezenas de MB). Defina um limite coerente com `GATEWAY_MAX_BODY_MB` e não carregue tudo em memória sem necessidade. |
| **Só escrever para quem espera** | O Arcanum usa o protocolo do WhatsApp Web; mensagem em massa ou fora de contexto pode banir o número. Veja [anti-ban](anti-ban.md). |
| **Monitorar** | Olhe as entregas recentes do painel e as métricas `arcanum_webhook_failed_total` e, principalmente, `arcanum_webhook_dropped_total` ([monitoramento](monitoring.md)): acima de zero, é mensagem perdida. |

## Prompts prontos

Cada prompt já traz os fatos do Arcanum de que o agente precisa, então ele não inventa campos
nem comportamento. Troque o que estiver entre `< >` antes de colar.

!!! warning "Antes de colar"
    Os prompts mandam o agente **perguntar antes** de expor portas, criar túneis ou gravar
    segredos. Não troque isso por "faça tudo sozinho". E nunca cole a chave mestra num chat:
    crie uma [chave com escopo](security.md#hospedar-para-varios-clientes-chaves-com-escopo)
    e use uma variável de ambiente.

### 1. Receber mensagens (endpoint de webhook)

```text
Implemente em <linguagem/framework> um endpoint para receber webhooks do Arcanum (gateway de WhatsApp open source). Referência oficial: https://arcanumgateway.com.br/webhooks/ , leia antes de codar.

Fatos do Arcanum, não invente outros:
- POST com JSON. Formato "simple": from, from_me, push_name, type (text|image|audio|video|document|sticker|location|unknown), text, message_id, timestamp (segundos Unix, em texto), e media/location quando houver. Eventos extras trazem "event": typing, send_failed, test.
- Se houver segredo, vem o header X-Hub-Signature-256: sha256=<HMAC-SHA256 em hex do corpo BRUTO>.
- Entrega pelo menos uma vez: timeout de 30 s por tentativa; falha temporária (rede, 408, 425, 429, 5xx) é repetida até 5 vezes com espera crescente; outros 4xx não. Qualquer 2xx conta como entregue. Todas as tentativas do mesmo evento trazem o mesmo X-Arcanum-Delivery (use como chave de idempotência) e X-Arcanum-Attempt com o número da tentativa. A fila do Arcanum vive só na memória.
- "from" pode ser @s.whatsapp.net ou @lid: responda para o valor exatamente como veio.
- from_me=true é mensagem enviada pelo próprio número (inclui humano digitando no celular).

Requisitos (cada um com o porquê em um comentário curto no código):
1. Ler o corpo bruto e conferir a assinatura com comparação em tempo constante ANTES de interpretar o JSON; sem assinatura válida, 401. O segredo vem de variável de ambiente.
2. Responder 2xx em milissegundos: gravar o evento bruto numa tabela/fila e processar em segundo plano. Nada de chamada lenta dentro da rota.
3. Idempotência: restrição UNIQUE em message_id (ou SET NX com TTL) para que o mesmo evento processado duas vezes não tenha efeito duas vezes; guarde também o X-Arcanum-Delivery. Duplicata devolve 200.
4. Ignorar sem erro: event preenchido (typing/test/send_failed tratados à parte), type desconhecido, campos extras.
5. from_me=true nunca dispara resposta automática; use para pausar o bot naquela conversa.
6. Ordenar por timestamp, nunca por hora de chegada.
7. Limite de tamanho do corpo; não carregar mídia base64 inteira em memória sem necessidade.
8. Logs só com message_id, tipo e status. Nunca telefone, texto nem corpo.
9. Testes automatizados: assinatura válida, assinatura inválida, duplicata, from_me, evento typing e type desconhecido.

Não exponha nenhuma porta nem crie túnel/tunnel sem me perguntar antes. Não imprima segredos. No fim, me diga como testar com: curl -X POST -H "X-Api-Key: $ARCANUM_KEY" http://localhost:3100/api/events/webhook/<sessao>/test
```

### 2. Enviar mensagens (cliente da API)

```text
Implemente em <linguagem/framework> um cliente para ENVIAR mensagens pelo Arcanum (gateway de WhatsApp open source). Referência oficial: https://arcanumgateway.com.br/messages/ , leia antes de codar.

Fatos do Arcanum, não invente outros:
- POST /api/message/sendText/{sessao} com header X-Api-Key e JSON {"number":"5511999999999","text":"..."}. "number" aceita telefone com DDI ou o JID recebido no webhook.
- Respostas: 202 texto na fila (o envio real sai segundos depois, no ritmo do anti-ban); 200 enviada (mídia traz messageId); 400 campo inválido; 404 sessão inexistente; 429 limite por minuto; 503 sessão desconectada.
- Não existe chave de idempotência no envio: repetir um pedido pode entregar a mensagem duas vezes.
- Se um texto falhar 3 vezes depois de aceito, o webhook recebe {"event":"send_failed","to":...,"text":...}.
- Mídia: "media" é o conteúdo do arquivo em base64; o Arcanum não baixa URLs.

Requisitos (cada um com o porquê em um comentário curto):
1. Chave em variável de ambiente (ARCANUM_KEY), URL base em ARCANUM_URL. Usar uma chave com escopo da sessão, nunca a mestra.
2. Timeout explícito em toda chamada (ex.: 15 s).
3. Evitar envio duplicado: gravar o envio numa tabela "outbox" com um id próprio ANTES de chamar a API (estado a_enviar), marcar enviado ao receber 2xx. Se der timeout sem resposta, NÃO repetir às cegas: avaliar o risco de duplicar e, se repetir, que seja uma decisão explícita.
4. Backoff exponencial com jitter só para 429 e 503 (respeitar um teto de tentativas). Nunca repetir 400 ou 404: registrar e alertar.
5. Tratar o evento send_failed do webhook: marcar o envio como falho na outbox (a correspondência é por "to" + "text", pois o evento não traz id) e alertar.
6. Só enviar a quem espera receber (anti-ban). Respeitar um limite de envios por minuto menor que o da sessão. Nada de disparo em massa.
7. Logs sem telefone nem texto: só id da outbox, status HTTP e tentativa.
8. Testes com servidor falso cobrindo 202, 429 seguido de 202, 503, 400 e timeout.

Não grave nem imprima a chave. Se precisar expor algo na internet, pergunte antes.
```

### 3. Revisar uma integração que já existe

```text
Revise a integração com o Arcanum (gateway de WhatsApp) neste repositório. Referências: https://arcanumgateway.com.br/webhooks/ e https://arcanumgateway.com.br/messages/ . NÃO altere código ainda: só relate.

Fatos: o Arcanum entrega pelo menos uma vez (reenvia falhas temporárias até 5 vezes, com X-Arcanum-Delivery estável), com timeout de 30 s por tentativa; assina com X-Hub-Signature-256 (HMAC-SHA256 do corpo bruto); "from" pode ser @lid; from_me=true é mensagem do próprio número; o envio de texto responde 202 (fila) e não tem chave de idempotência; 429 e 503 são temporários.

Confira e responda cada item com "ok", "falha" ou "não se aplica", citando arquivo:linha e dando a correção mínima:
- A assinatura é conferida sobre o corpo bruto, em tempo constante, antes de qualquer outra coisa?
- A rota devolve 2xx antes do trabalho pesado? Algo lento acontece dentro dela?
- Existe deduplicação por message_id que sobrevive a reinício (banco/Redis, não memória)?
- O evento bruto é gravado antes de processar, para poder reprocessar?
- from_me, event (typing/test/send_failed) e type desconhecido são tratados sem erro?
- O "from" é usado como veio, sem cortar nem reformatar?
- Há backoff em 429/503 e nenhuma repetição em 400/404? Existe risco de enviar duas vezes após timeout?
- Segredos e chave fora do código e do log? Os logs têm telefone, texto ou corpo?
- Há teste para assinatura inválida e para duplicata?

Termine com uma lista priorizada (crítico, importante, desejável). Não imprima valores de segredos.
```

### 4. Montar no n8n, Make ou Zapier (sem código)

```text
Me guie, passo a passo, para integrar o Arcanum (gateway de WhatsApp) ao <n8n | Make | Zapier> sem escrever código. Referência: https://arcanumgateway.com.br/integrations/ .

Quero: <ex.: quando um cliente mandar mensagem, criar uma linha na planilha e responder "recebido">.

Regras: 
- Receber: gatilho de webhook; devolver 200 imediatamente; filtrar from_me=true e itens com "event" preenchido; deduplicar por message_id.
- Enviar: requisição HTTP POST em https://<meu-arcanum>/api/message/sendText/<sessao> com header X-Api-Key (chave com escopo, guardada como credencial da ferramenta, nunca no texto do fluxo) e corpo JSON {"number":...,"text":...}.
- Se a ferramenta não conseguir conferir X-Hub-Signature-256, use um token longo e aleatório na URL do webhook e diga que isso é uma proteção mais fraca.
- Trate 429 e 503 com espera e nova tentativa; não repita erros 4xx.
- Pergunte antes de qualquer coisa que exponha meu Arcanum à internet.

Entregue: a lista de nós/módulos na ordem, os campos de cada um e como eu testo com o botão "Enviar teste" do painel do Arcanum.
```

## Para o seu agente descobrir isso sozinho

O [`llms.txt`](https://arcanumgateway.com.br/llms.txt) do site aponta para estas páginas. Um
agente que ler `llms.txt` encontra a referência de webhooks, de envio, de
[integrações](integrations.md) e esta página sem você colar nada.
