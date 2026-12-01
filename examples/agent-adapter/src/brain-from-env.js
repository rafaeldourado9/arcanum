// Escolhe o cérebro pelo ambiente. Com ANTHROPIC_API_KEY, usa o Claude; sem ela, usa as regras
// de faq.json, e o exemplo inteiro funciona sem nenhuma chave.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { claudeBrain, rulesBrain } from "./core/brains.js";

const here = (file) => fileURLToPath(new URL(`../${file}`, import.meta.url));

export async function brainFromEnv() {
  if (process.env.ANTHROPIC_API_KEY) {
    const instructions = readFileSync(process.env.INSTRUCTIONS_FILE || here("company.md"), "utf8");
    console.log("cérebro: Claude");
    return claudeBrain({ instructions, model: process.env.ANTHROPIC_MODEL || undefined });
  }
  console.log("cérebro: regras (faq.json). Defina ANTHROPIC_API_KEY para usar o Claude.");
  return rulesBrain(JSON.parse(readFileSync(here("faq.json"), "utf8")));
}
