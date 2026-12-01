// A única cola entre um canal e o agente. Qualquer objeto com onEvent() e send() serve como
// canal: Arcanum (WhatsApp), console, um site de chat, um bot de outro aplicativo.

/**
 * @param {{ onEvent(h: (e: any) => Promise<void>): void, send(id: string, text: string): Promise<void> }} channel
 * @param {{ handle(e: any): Promise<{ reply?: string }> }} agent
 */
export function connect(channel, agent) {
  channel.onEvent(async (event) => {
    const { reply } = await agent.handle(event);
    if (reply) await channel.send(event.conversationId, reply);
  });
}
