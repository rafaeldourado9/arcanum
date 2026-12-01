// Dois "cérebros" para o mesmo núcleo. Trocar um pelo outro não muda o adapter nem o canal.

const normalize = (s) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/**
 * Cérebro por regras: barato, previsível e sem alucinação. Para perguntas frequentes é, muitas
 * vezes, a melhor escolha. Se nada casa, passa a conversa para uma pessoa.
 *
 * @param {{ keywords: string[], answer: string }[]} faq
 * @returns {import("./agent.js").Brain}
 */
export function rulesBrain(faq) {
  return async ({ text }) => {
    const t = normalize(text);
    if (/\b(atendente|humano|pessoa|falar com alguem)\b/.test(t)) {
      return { text: "", handoff: true };
    }
    const hit = faq.find((item) => item.keywords.some((k) => t.includes(normalize(k))));
    if (hit) return { text: hit.answer };
    return { text: "", handoff: true };
  };
}

const MARKER = "[[ATENDENTE]]";

const DEFAULT_SYSTEM = `Você atende clientes de uma empresa pelo WhatsApp.
- Responda em português do Brasil, em texto simples, curto e cordial. Sem markdown, sem listas longas.
- Use só o que está nas INSTRUÇÕES DA EMPRESA abaixo. Se a resposta não estiver lá, não invente: diga que vai chamar uma pessoa.
- Quando o cliente pedir uma pessoa, reclamar de algo grave, ou quando você não souber, escreva ${MARKER} no fim da resposta.
- Nunca peça senha, dados de cartão nem documentos.`;

/**
 * Cérebro com Claude. O SDK só é carregado quando este cérebro é criado, então o resto do
 * exemplo (e os testes) roda sem instalar nada.
 *
 * @param {object} opts
 * @param {string} [opts.instructions]  o que o agente pode afirmar sobre a empresa
 * @param {string} [opts.model]
 * @param {object} [opts.client]        um cliente já pronto (nos testes, um falso)
 * @returns {Promise<import("./agent.js").Brain>}
 */
export async function claudeBrain({ instructions = "", model = "claude-opus-5-5", client } = {}) {
  if (!client) {
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    client = new Anthropic(); // lê ANTHROPIC_API_KEY do ambiente
  }
  const system = `${DEFAULT_SYSTEM}\n\nINSTRUÇÕES DA EMPRESA:\n${instructions || "(nenhuma informada)"}`;

  return async ({ history }) => {
    const response = await client.beta.messages.create({
      model,
      max_tokens: 16000, // o "pensar" também conta; a resposta curta vem do prompt, não do limite
      output_config: { effort: "low" }, // conversa de WhatsApp: rapidez antes de profundidade
      // Se o classificador de segurança recusar, a API refaz o pedido num modelo de reserva.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system,
      messages: history,
    });

    if (response.stop_reason === "refusal") return { text: "", handoff: true };

    let text = response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("")
      .trim();
    const handoff = text.includes(MARKER);
    text = text.replaceAll(MARKER, "").trim();
    return { text, handoff };
  };
}
