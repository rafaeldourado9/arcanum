import assert from "node:assert/strict";
import { test } from "node:test";
import { createAgent } from "../src/core/agent.js";
import { claudeBrain, rulesBrain } from "../src/core/brains.js";

const msg = (text, conversationId = "c1") => ({ type: "message", conversationId, text });
const echoBrain = async ({ text }) => ({ text: `eco: ${text}` });

// ------------------------------------------------------------------ núcleo

test("responde mensagens e lembra a conversa", async () => {
  const seen = [];
  const agent = createAgent({ brain: async (i) => (seen.push(i.history), { text: "ok" }) });
  await agent.handle(msg("primeira"));
  await agent.handle(msg("segunda"));
  assert.deepEqual(seen[1], [
    { role: "user", content: "primeira" },
    { role: "assistant", content: "ok" },
    { role: "user", content: "segunda" },
  ]);
});

test("conversas diferentes não misturam histórico", async () => {
  const seen = [];
  const agent = createAgent({ brain: async (i) => (seen.push(i.history.length), { text: "ok" }) });
  await agent.handle(msg("a", "c1"));
  await agent.handle(msg("b", "c2"));
  assert.deepEqual(seen, [1, 1]);
});

test("a memória tem limite e o histórico sempre começa pelo usuário", async () => {
  let last = [];
  const agent = createAgent({ brain: async (i) => ((last = i.history), { text: "r" }), maxTurns: 4 });
  for (let i = 0; i < 10; i++) await agent.handle(msg(`m${i}`));
  assert.ok(last.length <= 4);
  assert.equal(last[0].role, "user");
});

test("quando um humano responde, o agente se cala e depois volta", async () => {
  let t = 0;
  const agent = createAgent({ brain: echoBrain, pauseMinutes: 30, now: () => t });
  assert.equal((await agent.handle(msg("oi"))).reply, "eco: oi");

  await agent.handle({ type: "human_replied", conversationId: "c1" });
  assert.equal((await agent.handle(msg("e agora?"))).reply, undefined);
  assert.equal((await agent.handle(msg("outra conversa", "c2"))).reply, "eco: outra conversa");

  t = 31 * 60_000;
  assert.equal((await agent.handle(msg("voltei"))).reply, "eco: voltei");
});

test("handoff do cérebro: responde, pausa e passa para uma pessoa", async () => {
  const agent = createAgent({ brain: async () => ({ text: "Vou chamar alguém.", handoff: true }) });
  assert.equal((await agent.handle(msg("quero reclamar"))).reply, "Vou chamar alguém.");
  assert.equal(agent.isPaused("c1"), true);
  assert.equal((await agent.handle(msg("alô?"))).reply, undefined);
});

test("cérebro que falha: avisa uma vez, pausa e não repete o erro", async () => {
  const silence = console.error;
  console.error = () => {};
  try {
    let calls = 0;
    const agent = createAgent({ brain: async () => { calls++; throw new Error("API fora"); } });
    const first = await agent.handle(msg("oi"));
    assert.match(first.reply, /pessoa da equipe/);
    assert.equal((await agent.handle(msg("oi de novo"))).reply, undefined);
    assert.equal(calls, 1);
  } finally {
    console.error = silence;
  }
});

test("ignora texto vazio, evento desconhecido e corta mensagem gigante", async () => {
  let received = "";
  const agent = createAgent({ brain: async (i) => ((received = i.text), { text: "ok" }), maxInputChars: 10 });
  assert.deepEqual(await agent.handle(msg("   ")), {});
  assert.deepEqual(await agent.handle({ type: "send_failed", conversationId: "c1" }), {});
  await agent.handle(msg("x".repeat(500)));
  assert.equal(received.length, 10);
});

// ------------------------------------------------------------------ cérebros

const faq = [
  { keywords: ["horario", "abre"], answer: "8h às 18h." },
  { keywords: ["preco"], answer: "Depende do serviço." },
];

test("regras: casam sem acento e sem diferença de maiúscula", async () => {
  const brain = rulesBrain(faq);
  assert.equal((await brain({ text: "Qual o HORÁRIO de vocês?" })).text, "8h às 18h.");
  assert.equal((await brain({ text: "qual o preço?" })).text, "Depende do serviço.");
});

test("regras: sem correspondência ou pedido de atendente passa para uma pessoa", async () => {
  const brain = rulesBrain(faq);
  assert.equal((await brain({ text: "meu produto veio quebrado" })).handoff, true);
  assert.equal((await brain({ text: "quero falar com um atendente" })).handoff, true);
});

function fakeClaude(response) {
  const calls = [];
  return { calls, beta: { messages: { create: async (req) => (calls.push(req), response) } } };
}

test("claude: usa o histórico, o modelo e o fallback de recusa; remove o marcador de atendente", async () => {
  const client = fakeClaude({
    stop_reason: "end_turn",
    content: [{ type: "thinking", thinking: "" }, { type: "text", text: "Vou chamar uma pessoa. [[ATENDENTE]]" }],
  });
  const brain = await claudeBrain({ instructions: "Horário: 8h às 18h.", client });
  const history = [{ role: "user", content: "quero cancelar" }];
  const out = await brain({ history });

  assert.deepEqual(out, { text: "Vou chamar uma pessoa.", handoff: true });
  const req = client.calls[0];
  assert.equal(req.model, "claude-opus-5-5");
  assert.deepEqual(req.messages, history);
  assert.match(req.system, /Horário: 8h às 18h\./);
  assert.equal(req.fallbacks, "default");
  assert.deepEqual(req.betas, ["server-side-fallback-2026-07-01"]);
  assert.equal(req.output_config.effort, "low");
  assert.equal("temperature" in req, false);
});

test("claude: resposta normal não é handoff", async () => {
  const client = fakeClaude({ stop_reason: "end_turn", content: [{ type: "text", text: "Abrimos às 8h." }] });
  const brain = await claudeBrain({ client });
  assert.deepEqual(await brain({ history: [{ role: "user", content: "horário?" }] }), { text: "Abrimos às 8h.", handoff: false });
});

test("claude: recusa vira handoff, nunca resposta vazia ao cliente", async () => {
  const client = fakeClaude({ stop_reason: "refusal", content: [] });
  const brain = await claudeBrain({ client });
  assert.equal((await brain({ history: [{ role: "user", content: "x" }] })).handoff, true);
});
