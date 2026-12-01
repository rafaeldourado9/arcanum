// O NÚCLEO do agente. Não importa nada do Arcanum, de HTTP nem de WhatsApp: recebe eventos
// no vocabulário do próprio agente e devolve o que quer dizer. É isso que o torna testável
// sem celular e trocável de canal sem reescrever nada.
//
// Eventos que entram (definidos por quem usa o núcleo, não pelo Arcanum):
//   { type: "message",       conversationId, text }
//   { type: "human_replied", conversationId }      // uma pessoa assumiu a conversa
//
// O que sai de handle(): { reply?: string }  (sem reply = ficar quieto)

const HANDOFF_REPLY = "Certo, vou chamar uma pessoa da equipe para continuar com você.";
const FALLBACK_REPLY = "Tive um problema para responder agora. Vou chamar uma pessoa da equipe.";

/**
 * @typedef {{ conversationId: string, text: string }} UserMessage
 * @typedef {{ role: "user" | "assistant", content: string }} Turn
 * @typedef {(input: { conversationId: string, text: string, history: Turn[] }) =>
 *   Promise<{ text: string, handoff?: boolean }>} Brain
 */

/**
 * @param {object} deps
 * @param {Brain} deps.brain             quem decide a resposta (regras, LLM, o que for)
 * @param {number} [deps.pauseMinutes]   quanto tempo o agente se cala depois que um humano responde
 * @param {number} [deps.maxTurns]       quantas mensagens de histórico lembrar por conversa
 * @param {number} [deps.maxInputChars]  mensagens maiores que isso são cortadas antes do cérebro
 * @param {() => number} [deps.now]      relógio (troque nos testes)
 */
export function createAgent({ brain, pauseMinutes = 30, maxTurns = 20, maxInputChars = 2000, now = Date.now }) {
  /** @type {Map<string, Turn[]>} */
  const histories = new Map();
  /** @type {Map<string, number>} conversa -> até quando fica pausada (ms) */
  const pausedUntil = new Map();

  const isPaused = (id) => (pausedUntil.get(id) ?? 0) > now();
  const pause = (id) => pausedUntil.set(id, now() + pauseMinutes * 60_000);

  function remember(id, role, content) {
    const turns = histories.get(id) ?? [];
    turns.push({ role, content });
    // Memória limitada: conversa longa não pode crescer sem fim (custo e vazamento de contexto).
    while (turns.length > maxTurns) turns.shift();
    // A API de LLM costuma exigir que o histórico comece por uma mensagem do usuário.
    while (turns.length && turns[0].role !== "user") turns.shift();
    histories.set(id, turns);
  }

  async function handle(event) {
    if (event.type === "human_replied") {
      // Uma pessoa respondeu pelo celular: o agente sai da frente nesta conversa.
      pause(event.conversationId);
      return {};
    }
    if (event.type !== "message") return {}; // evento que não conhecemos: ignora, não quebra

    const { conversationId } = event;
    if (isPaused(conversationId)) return {};

    const text = String(event.text ?? "").trim().slice(0, maxInputChars);
    if (!text) return {}; // figurinha, áudio sem legenda etc.: este agente só lê texto

    remember(conversationId, "user", text);
    // Uma cópia: o cérebro pode guardar o que recebeu, e o agente continua mexendo no original.
    const history = [...(histories.get(conversationId) ?? [])];

    let answer;
    try {
      answer = await brain({ conversationId, text, history });
    } catch (err) {
      // Falha do cérebro (API fora, limite): nunca fica mudo nem repete o erro para o cliente.
      console.error("brain failed:", err?.message ?? err);
      pause(conversationId);
      return { reply: FALLBACK_REPLY };
    }

    if (answer.handoff) {
      pause(conversationId); // uma pessoa assume; o agente não responde mais por um tempo
      return { reply: answer.text || HANDOFF_REPLY };
    }
    if (!answer.text) return {};
    remember(conversationId, "assistant", answer.text);
    return { reply: answer.text };
  }

  return { handle, isPaused };
}
