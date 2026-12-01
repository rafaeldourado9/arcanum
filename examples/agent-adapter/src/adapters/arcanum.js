// O ADAPTER do Arcanum: traduz entre o mundo do Arcanum e o mundo do agente.
//
//   Arcanum -> agente   webhook assinado, JSON do WhatsApp, "from" em JID, from_me, repetições
//   agente  -> Arcanum  POST /api/message/sendText, limite por minuto, sessão desconectada
//
// Tudo o que é específico do Arcanum mora aqui e em nenhum outro lugar: assinatura,
// deduplicação, @lid, from_me, 429/503. O núcleo do agente só vê eventos simples.
//
// Porta que este adapter implementa (qualquer canal que a cumpra serve ao núcleo):
//   onEvent(handler)            registra quem recebe os eventos do canal
//   send(conversationId, text)  envia uma resposta ao cliente

import { createHmac, timingSafeEqual } from "node:crypto";

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class ArcanumAdapter {
  /**
   * @param {object} o
   * @param {string} o.baseUrl         ex.: http://localhost:3100
   * @param {string} o.apiKey          chave do Arcanum (use uma chave com escopo da sessão)
   * @param {string} o.instance        nome da sessão
   * @param {string} [o.webhookSecret] segredo do webhook; sem ele a assinatura NÃO é conferida
   * @param {typeof fetch} [o.fetchImpl]
   * @param {(ms: number) => Promise<void>} [o.sleep]
   * @param {() => number} [o.now]
   * @param {number} [o.dedupeTtlMs]   por quanto tempo lembrar de um evento já visto
   * @param {number} [o.dedupeMax]     teto de itens lembrados (memória limitada)
   * @param {number} [o.sendAttempts]  tentativas de envio para 429 e 503
   * @param {number} [o.sendTimeoutMs]
   * @param {Console} [o.log]
   */
  constructor(o) {
    this.baseUrl = o.baseUrl.replace(/\/$/, "");
    this.apiKey = o.apiKey;
    this.instance = o.instance;
    this.secret = o.webhookSecret || "";
    this.fetch = o.fetchImpl ?? fetch;
    this.sleep = o.sleep ?? sleepMs;
    this.now = o.now ?? Date.now;
    this.dedupeTtlMs = o.dedupeTtlMs ?? 10 * 60_000;
    this.dedupeMax = o.dedupeMax ?? 10_000;
    this.sendAttempts = o.sendAttempts ?? 4;
    this.sendTimeoutMs = o.sendTimeoutMs ?? 15_000;
    this.log = o.log ?? console;
    /** @type {Map<string, number>} chave do evento -> quando foi visto */
    this.seen = new Map();
    this.handler = async () => {};
    if (!this.secret) {
      this.log.warn("ArcanumAdapter: sem webhookSecret, a assinatura não será conferida (só para desenvolvimento).");
    }
  }

  onEvent(handler) {
    this.handler = handler;
  }

  // ---------------------------------------------------------------- Arcanum -> agente

  /**
   * Recebe uma entrega do webhook. Devolve { status, body } para a camada HTTP responder.
   * Responde rápido: o trabalho do agente roda depois, sem segurar a resposta (o Arcanum
   * espera até 30 s e repete se não receber 2xx).
   *
   * @param {{ rawBody: Buffer | string, headers: Record<string, string | string[] | undefined> }} req
   */
  handleWebhook({ rawBody, headers }) {
    const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody);

    // 1. Assinatura, sobre os bytes exatos recebidos e em tempo constante. Sem isso, qualquer
    //    pessoa que descubra a URL forja mensagens "de clientes".
    if (this.secret && !this.#validSignature(body, headers["x-hub-signature-256"])) {
      return { status: 401, body: "assinatura inválida" };
    }

    let payload;
    try {
      payload = JSON.parse(body.toString("utf8"));
    } catch {
      return { status: 400, body: "JSON inválido" }; // 4xx: o Arcanum não repete
    }

    // 2. Eventos que não são mensagem. Ignorar o que não conhecemos evita quebrar quando o
    //    Arcanum ganhar eventos novos.
    if (payload.event) {
      if (payload.event === "send_failed") {
        this.#dispatch({ type: "send_failed", conversationId: String(payload.to ?? ""), text: payload.text });
      }
      return { status: 200, body: "ok" }; // typing, test e desconhecidos
    }

    // 3. Idempotência. O Arcanum entrega pelo menos uma vez: uma resposta perdida no caminho
    //    faz o mesmo evento chegar de novo. message_id identifica a mensagem; o cabeçalho
    //    X-Arcanum-Delivery identifica a entrega e não muda entre tentativas.
    const key = payload.message_id || firstHeader(headers["x-arcanum-delivery"]);
    if (key && this.#alreadySeen(key)) {
      return { status: 200, body: "duplicado" }; // 200: já temos, pare de repetir
    }

    // 4. Tradução para o vocabulário do agente.
    //    "from" é o contato, em JID: pode ser @s.whatsapp.net ou @lid. Guardamos como veio,
    //    porque é exatamente isso que o envio aceita de volta.
    const conversationId = String(payload.from ?? "");
    if (!conversationId) return { status: 200, body: "sem remetente" };

    if (payload.from_me) {
      // Mensagem do próprio número: uma pessoa respondeu pelo celular. (O que o bot envia
      // pela API não volta como eco, então isto sempre é humano.)
      this.#dispatch({ type: "human_replied", conversationId });
    } else if (payload.type === "text" || payload.text) {
      this.#dispatch({ type: "message", conversationId, text: payload.text ?? "" });
    }
    // mídia sem texto, figurinha etc.: este exemplo só lê texto
    return { status: 200, body: "ok" };
  }

  #validSignature(body, header) {
    const received = Buffer.from(firstHeader(header) ?? "");
    const expected = Buffer.from("sha256=" + createHmac("sha256", this.secret).update(body).digest("hex"));
    return received.length === expected.length && timingSafeEqual(received, expected);
  }

  #alreadySeen(key) {
    const t = this.now();
    // Esquece o que passou do prazo e mantém o teto de memória.
    for (const [k, at] of this.seen) {
      if (t - at > this.dedupeTtlMs || this.seen.size > this.dedupeMax) this.seen.delete(k);
      else break; // o Map guarda na ordem de inserção: o resto é mais novo
    }
    if (this.seen.has(key)) return true;
    this.seen.set(key, t);
    return false;
  }

  #dispatch(event) {
    // Não espera o agente: a resposta HTTP já pode sair. Erro do agente não vira erro do webhook.
    Promise.resolve()
      .then(() => this.handler(event))
      .catch((err) => this.log.error("agente falhou:", err?.message ?? err));
  }

  // ---------------------------------------------------------------- agente -> Arcanum

  /**
   * Envia um texto. Repete só o que é seguro repetir:
   *   429 (limite por minuto) e 503 (sessão desconectada) -> a mensagem NÃO foi aceita,
   *     então esperar e tentar de novo não duplica.
   *   4xx (400, 404...) -> erro nosso; repetir não adianta, lança.
   *   timeout ou erro de rede -> NÃO repete: o Arcanum pode ter aceitado, e o envio de texto
   *     não tem chave de idempotência (repetir poderia entregar duas vezes). Quem precisa de
   *     garantia mais forte grava o envio numa tabela "outbox" antes de chamar.
   */
  async send(conversationId, text) {
    const url = `${this.baseUrl}/api/message/sendText/${encodeURIComponent(this.instance)}`;
    let lastStatus = 0;
    for (let attempt = 1; attempt <= this.sendAttempts; attempt++) {
      const res = await this.fetch(url, {
        method: "POST",
        headers: { "X-Api-Key": this.apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ number: conversationId, text }),
        signal: AbortSignal.timeout(this.sendTimeoutMs),
      });
      if (res.ok) return; // 202: entrou na fila de envio do Arcanum
      lastStatus = res.status;
      if (res.status !== 429 && res.status !== 503) {
        throw new Error(`Arcanum recusou o envio (HTTP ${res.status}); não adianta repetir`);
      }
      if (attempt === this.sendAttempts) break;
      await this.sleep(backoffMs(attempt));
    }
    throw new Error(`Arcanum indisponível para envio (HTTP ${lastStatus}) depois de ${this.sendAttempts} tentativas`);
  }
}

/** 1 s, 2 s, 4 s... com até 20% de variação para não bater tudo no mesmo instante. */
function backoffMs(attempt) {
  return 1000 * 2 ** (attempt - 1) * (0.8 + Math.random() * 0.4);
}

function firstHeader(v) {
  return Array.isArray(v) ? v[0] : v;
}
