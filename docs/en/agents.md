# Agents and adapters

Arcanum is the **channel**: it connects a WhatsApp number and delivers and receives messages.
Your agent decides **what to reply**, whether it is a rule-based FAQ, a triage flow or an AI
model. This page explains how to keep the two apart (the *adapter* pattern), what makes an
agent good, and shows four patterns you can copy.

The full code, with 33 tests, is in
[`examples/agent-adapter`](https://github.com/rafaeldourado9/arcanum/tree/main/examples/agent-adapter).

## The adapter concept

An **adapter** is a thin layer that translates between two vocabularies that should not know
each other. Here, between **Arcanum's** vocabulary and **your agent's**:

| Arcanum side | Agent side |
|---|---|
| A `POST` webhook signed with `X-Hub-Signature-256` | "a message arrived" |
| `from` as a JID (`@s.whatsapp.net` or `@lid`) | `conversationId` |
| `from_me: true` | "a person took over the conversation" |
| The same event arriving twice | (the agent never sees the second one) |
| `429` per-minute limit, `503` session disconnected | `send(conversation, text)` that works or fails clearly |

```mermaid
flowchart LR
    W[(WhatsApp)] <--> A[Arcanum]
    A -- signed webhook --> D[Arcanum adapter]
    D -- simple event --> N[Agent core]
    N --> B[Brain: rules or AI]
    N -- reply --> D
    D -- POST sendText --> A
```

The pattern's technical name is *ports and adapters* (hexagonal architecture). The **core**
defines a "port", what it needs from the outside world, and each **adapter** implements it for
one channel. In this case the port has two functions:

```javascript
// Any object with these two functions is a valid channel for the agent.
channel.onEvent(handler)            // receives the channel's events
channel.send(conversationId, text)  // sends a reply
```

And the glue between channel and agent fits in ten lines:

```javascript
export function connect(channel, agent) {
  channel.onEvent(async (event) => {
    const { reply } = await agent.handle(event);
    if (reply) await channel.send(event.conversationId, reply);
  });
}
```

### Why separate them

1. **The agent is testable without WhatsApp.** The core takes simple events and returns text:
   test it with a `for` loop and an assertion, no phone, no Arcanum, no internet. The example
   has 33 tests that run in 200 ms.
2. **Arcanum's details live in one place.** Signature, deduplication, `@lid`, `from_me`,
   `429`/`503`: if Arcanum changes or you fix a detail, you touch **one** file, not every rule
   of the agent.
3. **Changing channel does not rewrite the agent.** The example ships a second adapter, the
   console one (`node src/console.js`), which talks to the *same* agent in the terminal. A
   Telegram, website-chat or email adapter would be one more file, and the agent would not change.
4. **Swapping the brain is easy too.** Rules and Claude implement the same function
   `({ history }) => { text, handoff }`. Starting with rules and moving to AI (or the other way
   round) does not touch the adapter.

### What lives in the adapter (and only there)

| Inbound (Arcanum → agent) | Outbound (agent → Arcanum) |
|---|---|
| Verify the signature over the **raw body**, in constant time | Build the `POST /api/message/sendText/{session}` call with `X-Api-Key` |
| Deduplicate on `message_id` (Arcanum delivers at least once) | Retry only `429` and `503`, with growing waits |
| Translate `from_me` into "a human took over" | **Do not** retry a timeout (it may have been accepted, and retrying would duplicate) |
| Ignore `typing`, `test` and events that do not exist yet | Do not retry `400` and `404`: the fault is yours |
| Answer `200` right away and run the agent afterwards | A timeout on every call |
| Keep `from` exactly as received | Never log phone numbers or text |

The reasons behind each item are in
[Integration best practices and prompts](integration-prompts.md).

## What makes a good agent

A WhatsApp agent deals with real people, on your company's number. These eight traits separate
what works in production from what only impresses in a demo:

1. **A clear scope.** It knows what it may state and what it may not. A short, true list
   (`company.md` in the example) beats a huge prompt. What is not there, it does not invent.
2. **It knows when to call a person.** When the customer asks, complains about something
   serious, or the agent does not know, it hands the conversation over instead of guessing.
3. **It steps aside when a human replies.** If someone on the team writes from the phone
   (`from_me`), the agent goes quiet in that conversation for a while (30 minutes in the
   example). A bot answering over an agent is the most common complaint.
4. **Bounded memory.** It keeps the last few messages of each conversation, not all of them. A
   long conversation cannot grow forever, in cost or in risk of leaking context.
5. **It fails gracefully.** If the brain goes down (API outage, rate limit), the customer gets
   **one** honest message and the conversation goes to a person. No silence, and no same error
   repeated on every message.
6. **Idempotent.** Seeing the same message twice does not produce two replies.
7. **Cheap and fast where possible.** A frequent question is solved by a rule (zero cost,
   predictable answer); AI handles the rest. WhatsApp chat calls for low reasoning effort, not
   the maximum.
8. **It only talks to people who expect it.** Arcanum uses the WhatsApp Web protocol, and bulk
   or out-of-context messaging can get the number banned. See [Anti-ban](anti-ban.md).

## Four agent patterns

All of them use the **same core and the same adapter**; only the brain (or its absence) changes.

### 1. Rule-based FAQ

Matches keywords ignoring accents and case (`faq.json`) and, if nothing matches, hands over to
a person. This is the `rulesBrain`.

- **Use when:** questions repeat (opening hours, address, payment methods).
- **Upside:** zero cost, predictable, no risk of making things up.
- **Limit:** it does not understand what you did not anticipate.

### 2. Triage with human takeover

The same FAQ, plus the rule that **a request for a person or a question outside the script goes
to the team**, and that a team reply from the phone pauses the agent in that conversation. It
is already in the core (`handoff` and `human_replied`). See also the
[human takeover lesson](tutorials/human-takeover.md).

- **Use when:** you want the bot to solve the simple things and hand over the rest smoothly.

### 3. An agent with Claude

The `claudeBrain` sends the conversation history to Claude, with a prompt that limits it to the
contents of `company.md` and tells it to call a person when it does not know. Details that matter:

- **Low effort** (`effort: "low"`): WhatsApp chat values speed.
- **A refusal becomes a handover to a human**, never an empty reply to the customer.
- **A fallback model** enabled on the same request, in case the safety classifier declines a
  legitimate message.
- **The SDK is only loaded when `ANTHROPIC_API_KEY` is set**: the rest of the example and the
  tests run with nothing installed.

```bash
npm install
export ANTHROPIC_API_KEY=...
node src/server.js
```

- **Use when:** questions vary and answers depend on the conversation's context.
- **Careful:** AI is still an agent speaking on behalf of your company. Give it only what it
  may state, and keep the handover to a human.

### 4. Outbound-only notices

Not every agent chats. Many only **notify**: order shipped, invoice, appointment reminder. Only
the "send" side of the adapter is used here, with no webhook and no brain:

```bash
ARCANUM_KEY=... ARCANUM_INSTANCE=demo node src/notify.js 5511999999999 "Your order has shipped!"
```

The adapter takes care of what matters when sending: it waits and retries `429`/`503`, does not
retry what could duplicate, and fails with a clear message. See the
[notifications lesson](tutorials/notifications.md).

!!! tip "Going further"
    An agent that **looks up** an order status or **creates** an appointment is pattern 3 with
    tools: the core calls a function in your system and hands the result back to the model. The
    adapter does not change. The example leaves it out to stay small; the hook point is the
    `brain` function.

## Writing your own adapter

To connect another channel (or another system) to the same agent:

1. Create a class with `onEvent(handler)` and `send(conversationId, text)`.
2. Translate what comes from the channel into `{ type: "message", conversationId, text }`, and
   into `{ type: "human_replied", conversationId }` when a person takes over.
3. Resolve **inside the adapter** whatever is specific to the channel (authentication, retries,
   limits).
4. Call `connect(yourAdapter, agent)`.

The `ConsoleAdapter` is 30 lines and a good starting point.

## What the example deliberately does not do

- **It stores nothing.** History, pauses and deduplication live in process memory. In
  production, use a database or Redis, and store the received event **before** answering `200`.
- **It does not guarantee exactly-once sending.** Text sending has no idempotency key. For a
  stronger guarantee, write the send to an "outbox" table before calling the API.
- **It only reads text**, and runs in **a single process** (in-memory deduplication cannot see
  other servers).

## Next steps

- [No-code integrations](integrations.md): n8n, Make, Zapier and Apps Script, for when you do
  not want to write an agent.
- [Integration best practices and prompts](integration-prompts.md): ready-made prompts for an
  AI agent to build the integration the right way.
- [Webhooks](webhooks.md) and [Sending messages](messages.md): the reference for what the
  adapter translates.
