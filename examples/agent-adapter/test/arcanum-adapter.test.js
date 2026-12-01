import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { ArcanumAdapter } from "../src/adapters/arcanum.js";

const SECRET = "segredo-de-teste";
const quiet = { warn() {}, error() {}, log() {} };
const sign = (body, secret = SECRET) => "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
const tick = () => new Promise((resolve) => setImmediate(resolve));

function setup(extra = {}) {
  const events = [];
  const adapter = new ArcanumAdapter({
    baseUrl: "http://arcanum.test",
    apiKey: "chave",
    instance: "vendas",
    webhookSecret: SECRET,
    log: quiet,
    sleep: async () => {},
    ...extra,
  });
  adapter.onEvent(async (e) => void events.push(e));
  const deliver = (payload, headers = {}) => {
    const rawBody = Buffer.from(typeof payload === "string" ? payload : JSON.stringify(payload));
    return adapter.handleWebhook({ rawBody, headers: { "x-hub-signature-256": sign(rawBody), ...headers } });
  };
  return { adapter, events, deliver };
}

const msg = (over = {}) => ({
  from: "5511999999999@s.whatsapp.net", from_me: false, type: "text", text: "oi", message_id: "M1", timestamp: "1764000000", ...over,
});

// ------------------------------------------------------------------ receber

test("assinatura inválida: 401 e nada chega ao agente", async () => {
  const { adapter, events } = setup();
  const rawBody = Buffer.from(JSON.stringify(msg()));
  const res = adapter.handleWebhook({ rawBody, headers: { "x-hub-signature-256": sign(rawBody, "outro-segredo") } });
  await tick();
  assert.equal(res.status, 401);
  assert.equal(events.length, 0);
});

test("sem cabeçalho de assinatura: 401", () => {
  const { adapter } = setup();
  const res = adapter.handleWebhook({ rawBody: Buffer.from(JSON.stringify(msg())), headers: {} });
  assert.equal(res.status, 401);
});

test("a assinatura é sobre os bytes exatos: reserializar o JSON invalida", () => {
  const { adapter } = setup();
  const original = '{"from":"5511@s.whatsapp.net",  "text":"oi","type":"text","message_id":"M1"}';
  const res = adapter.handleWebhook({
    rawBody: Buffer.from(JSON.stringify(JSON.parse(original))), // espaços diferentes
    headers: { "x-hub-signature-256": sign(original) },
  });
  assert.equal(res.status, 401);
});

test("mensagem válida vira evento do agente, com o JID como veio (@lid incluído)", async () => {
  const { events, deliver } = setup();
  const res = deliver(msg({ from: "104200855892049@lid", text: "preciso de ajuda" }));
  await tick();
  assert.equal(res.status, 200);
  assert.deepEqual(events, [{ type: "message", conversationId: "104200855892049@lid", text: "preciso de ajuda" }]);
});

test("duplicata por message_id: 200, mas o agente vê uma vez só", async () => {
  const { events, deliver } = setup();
  assert.equal(deliver(msg()).body, "ok");
  const again = deliver(msg());
  await tick();
  assert.equal(again.status, 200);
  assert.equal(again.body, "duplicado");
  assert.equal(events.length, 1);
});

test("sem message_id, deduplica pelo X-Arcanum-Delivery", async () => {
  const { events, deliver } = setup();
  const noId = msg({ message_id: undefined });
  deliver(noId, { "x-arcanum-delivery": "D1" });
  deliver(noId, { "x-arcanum-delivery": "D1" });
  deliver(noId, { "x-arcanum-delivery": "D2" });
  await tick();
  assert.equal(events.length, 2);
});

test("mensagens diferentes não se confundem", async () => {
  const { events, deliver } = setup();
  deliver(msg({ message_id: "A" }));
  deliver(msg({ message_id: "B", text: "outra" }));
  await tick();
  assert.equal(events.length, 2);
});

test("a memória de deduplicação tem teto", async () => {
  const { adapter, deliver } = setup({ dedupeMax: 3 });
  for (let i = 0; i < 10; i++) deliver(msg({ message_id: `M${i}` }));
  assert.ok(adapter.seen.size <= 4, `guardou ${adapter.seen.size} itens`);
});

test("a deduplicação esquece depois do prazo", async () => {
  let t = 0;
  const { events, deliver } = setup({ now: () => t, dedupeTtlMs: 1000 });
  deliver(msg());
  t = 5000;
  deliver(msg());
  await tick();
  assert.equal(events.length, 2);
});

test("from_me vira human_replied (uma pessoa assumiu)", async () => {
  const { events, deliver } = setup();
  deliver(msg({ from_me: true, text: "já resolvo isso aqui" }));
  await tick();
  assert.deepEqual(events, [{ type: "human_replied", conversationId: "5511999999999@s.whatsapp.net" }]);
});

test("typing e test são aceitos e ignorados", async () => {
  const { events, deliver } = setup();
  assert.equal(deliver({ event: "typing", from: "5511@s.whatsapp.net", state: "composing" }).status, 200);
  assert.equal(deliver({ event: "test", instance: "vendas" }).status, 200);
  assert.equal(deliver({ event: "evento-novo-que-nao-conhecemos" }).status, 200);
  await tick();
  assert.equal(events.length, 0);
});

test("send_failed chega ao agente (para ele reagir)", async () => {
  const { events, deliver } = setup();
  deliver({ event: "send_failed", to: "5511999999999", text: "olá" });
  await tick();
  assert.deepEqual(events, [{ type: "send_failed", conversationId: "5511999999999", text: "olá" }]);
});

test("JSON inválido: 400 (o Arcanum não repete 4xx)", () => {
  const { deliver } = setup();
  assert.equal(deliver("isto não é json").status, 400);
});

test("erro dentro do agente não derruba o webhook", async () => {
  const errors = [];
  const { adapter, deliver } = setup({ log: { ...quiet, error: (...a) => errors.push(a) } });
  adapter.onEvent(async () => { throw new Error("explodiu"); });
  const res = deliver(msg());
  await tick();
  assert.equal(res.status, 200);
  assert.equal(errors.length, 1);
});

test("mídia sem texto não gera mensagem", async () => {
  const { events, deliver } = setup();
  deliver(msg({ type: "image", text: "", message_id: "IMG1" }));
  await tick();
  assert.equal(events.length, 0);
});

// ------------------------------------------------------------------ enviar

function fakeFetch(statuses) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const s = statuses[Math.min(calls.length - 1, statuses.length - 1)];
    if (s instanceof Error) throw s;
    return { ok: s >= 200 && s < 300, status: s };
  };
  return { impl, calls };
}

test("send: monta a chamada certa", async () => {
  const f = fakeFetch([202]);
  const { adapter } = setup({ fetchImpl: f.impl });
  await adapter.send("5511999999999@s.whatsapp.net", "Olá!");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, "http://arcanum.test/api/message/sendText/vendas");
  assert.equal(f.calls[0].init.method, "POST");
  assert.equal(f.calls[0].init.headers["X-Api-Key"], "chave");
  assert.deepEqual(JSON.parse(f.calls[0].init.body), { number: "5511999999999@s.whatsapp.net", text: "Olá!" });
});

test("send: 429 e depois 202 repete e termina bem", async () => {
  const f = fakeFetch([429, 202]);
  let waits = 0;
  const { adapter } = setup({ fetchImpl: f.impl, sleep: async () => void waits++ });
  await adapter.send("5511", "oi");
  assert.equal(f.calls.length, 2);
  assert.equal(waits, 1);
});

test("send: 503 sem parar desiste depois das tentativas", async () => {
  const f = fakeFetch([503]);
  const { adapter } = setup({ fetchImpl: f.impl, sendAttempts: 3 });
  await assert.rejects(adapter.send("5511", "oi"), /3 tentativas/);
  assert.equal(f.calls.length, 3);
});

test("send: 400 não repete", async () => {
  const f = fakeFetch([400]);
  const { adapter } = setup({ fetchImpl: f.impl });
  await assert.rejects(adapter.send("5511", "oi"), /HTTP 400/);
  assert.equal(f.calls.length, 1);
});

test("send: 404 (sessão inexistente) não repete", async () => {
  const f = fakeFetch([404]);
  const { adapter } = setup({ fetchImpl: f.impl });
  await assert.rejects(adapter.send("5511", "oi"), /HTTP 404/);
  assert.equal(f.calls.length, 1);
});

test("send: erro de rede NÃO repete (pode ter sido aceito; repetir duplicaria)", async () => {
  const f = fakeFetch([new Error("socket hang up")]);
  const { adapter } = setup({ fetchImpl: f.impl });
  await assert.rejects(adapter.send("5511", "oi"), /socket hang up/);
  assert.equal(f.calls.length, 1);
});
