// Um SEGUNDO canal, para provar o ponto do padrão: o mesmo agente conversa pelo terminal sem
// mudar uma linha. Serve para testar o agente sem WhatsApp, sem celular e sem Arcanum.
//
//   /human   simula uma pessoa assumindo a conversa
//   /quit    sai

import { createInterface } from "node:readline";

export class ConsoleAdapter {
  constructor({ input = process.stdin, output = process.stdout } = {}) {
    this.input = input;
    this.output = output;
    this.handler = async () => {};
  }

  onEvent(handler) {
    this.handler = handler;
  }

  async send(_conversationId, text) {
    this.output.write(`agente> ${text}\n`);
  }

  start() {
    const rl = createInterface({ input: this.input });
    this.output.write("Converse com o agente (/human simula um atendente, /quit sai).\n");
    rl.on("line", (line) => {
      const text = line.trim();
      if (text === "/quit") return rl.close();
      const event =
        text === "/human"
          ? { type: "human_replied", conversationId: "console" }
          : { type: "message", conversationId: "console", text };
      this.handler(event).catch((err) => this.output.write(`erro: ${err.message}\n`));
    });
    return rl;
  }
}
