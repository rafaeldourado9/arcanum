// Agente só de SAÍDA: avisa um cliente quando algo acontece no seu sistema (pedido enviado,
// boleto, lembrete). Não precisa de webhook, de núcleo nem de cérebro: é o lado "enviar" do
// adapter usado sozinho.
//
//   ARCANUM_KEY=... ARCANUM_INSTANCE=demo node src/notify.js 5511999999999 "Seu pedido saiu!"

import { ArcanumAdapter } from "./adapters/arcanum.js";

const [number, ...words] = process.argv.slice(2);
if (!number || !words.length) {
  console.error('Uso: node src/notify.js <telefone com DDI> "<mensagem>"');
  process.exit(1);
}

const channel = new ArcanumAdapter({
  baseUrl: process.env.ARCANUM_URL || "http://localhost:3100",
  apiKey: process.env.ARCANUM_KEY ?? "",
  instance: process.env.ARCANUM_INSTANCE ?? "",
});

await channel.send(number, words.join(" "));
console.log("Na fila de envio do Arcanum.");
