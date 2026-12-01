// O mesmo agente, pelo terminal. Sem Arcanum, sem WhatsApp, sem chave: é assim que se
// desenvolve e se testa à mão.

import { ConsoleAdapter } from "./adapters/console.js";
import { brainFromEnv } from "./brain-from-env.js";
import { connect } from "./connect.js";
import { createAgent } from "./core/agent.js";

const channel = new ConsoleAdapter();
connect(channel, createAgent({ brain: await brainFromEnv() }));
channel.start();
