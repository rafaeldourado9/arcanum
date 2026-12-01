// Servidor do webhook: recebe as entregas do Arcanum, entrega ao adapter e responde na hora.
//
//   ARCANUM_URL=http://localhost:3100 ARCANUM_KEY=... ARCANUM_INSTANCE=demo \
//   ARCANUM_WEBHOOK_SECRET=... node src/server.js

import { createServer } from "node:http";
import { ArcanumAdapter } from "./adapters/arcanum.js";
import { brainFromEnv } from "./brain-from-env.js";
import { connect } from "./connect.js";
import { createAgent } from "./core/agent.js";

const need = (name) => {
  const v = process.env[name];
  if (!v) {
    console.error(`Falta a variável ${name}.`);
    process.exit(1);
  }
  return v;
};

const instance = need("ARCANUM_INSTANCE");
const channel = new ArcanumAdapter({
  baseUrl: process.env.ARCANUM_URL || "http://localhost:3100",
  apiKey: need("ARCANUM_KEY"),
  instance,
  webhookSecret: process.env.ARCANUM_WEBHOOK_SECRET,
});
const agent = createAgent({
  brain: await brainFromEnv(),
  pauseMinutes: Number(process.env.HUMAN_PAUSE_MINUTES || 30),
});
connect(channel, agent);

// O Arcanum manda mídia inline em base64 (até dezenas de MB). Este exemplo só lê texto, mas o
// corpo chega inteiro: um teto evita que um corpo gigante esgote a memória.
const MAX_BODY = Number(process.env.MAX_BODY_MB || 70) * 1024 * 1024;

const server = createServer((req, res) => {
  const reply = (status, body = "") => {
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
    res.end(body);
  };

  if (req.method === "GET" && req.url === "/health") return reply(200, "ok");
  const route = /^\/webhooks\/whatsapp\/([^/?]+)/.exec(req.url ?? "");
  if (req.method !== "POST" || !route) return reply(404);

  const chunks = [];
  let size = 0;
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY) {
      reply(413); // 4xx: o Arcanum não repete
      req.destroy();
    } else {
      chunks.push(chunk);
    }
  });
  req.on("end", () => {
    if (res.writableEnded) return;
    const { status, body } = channel.handleWebhook({ rawBody: Buffer.concat(chunks), headers: req.headers });
    reply(status, body);
  });
});

const port = Number(process.env.PORT || 8000);
server.listen(port, () => console.log(`agente ouvindo em :${port}  (POST /webhooks/whatsapp/${instance})`));

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => server.close(() => process.exit(0)));
