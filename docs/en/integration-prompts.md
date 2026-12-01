# Integration best practices and prompts

Wiring up a webhook takes ten minutes; wiring it up **properly** is what prevents duplicate
messages, lost replies and data leaks three months later. This page has two parts: the **why**
behind each practice, and **ready-made prompts** to paste into an AI agent (Claude Code,
Cursor, Copilot, Codex, Gemini CLI...) or hand to whoever is integrating.

## The practices and why they exist

| Practice | Why |
|---|---|
| **Idempotency**: store `message_id` and skip what was already processed | Arcanum delivers **at least once**, not exactly once: if your `200` is lost on the way, it repeats an event you already processed (and your own proxy, load balancer or queue can repeat calls too). Without idempotency the customer gets the bot's reply twice. With it, a repeat is harmless. The key can be `message_id` or the `X-Arcanum-Delivery` header, which is the same on every attempt. |
| **Return `2xx` fast** and process later, from a queue | Each attempt waits up to 30 seconds, and Arcanum retries temporary failures a few times (up to 5, with growing waits). A slow route that times out burns attempts and delays the next messages of the same conversation. Accept, store, return `200`, work in the background. |
| **Store the event before processing it** | Arcanum's retries stop after a few attempts and its queue lives only in memory: if your processing fails after the `200`, Arcanum cannot know. Storing the received body lets you reprocess from what you stored instead of losing the message. |
| **Verify the signature over the raw body**, in constant time | Without it, anyone who finds your URL can forge "customer" messages. It must run over the **exact bytes** received (re-serializing the JSON changes them) with a constant-time comparison (prevents timing attacks). |
| **Ignore what you do not understand** (unknown `event`, new `type`, extra fields) | The format grows: `typing`, `send_failed` and `test` already exist. Rejecting unknown fields breaks on every release. Return `200` and move on. |
| **Handle `from_me`** | `from_me: true` is a message sent by the connected number itself, including what a human typed on the phone. Ignoring it makes the bot answer itself in a loop, or talk over the agent. |
| **Reply to `from` exactly as received** | It can be `@s.whatsapp.net` or `@lid`; it is not always a phone number. Trimming or "fixing" it sends messages to the wrong place. |
| **Do not assume order or a perfect clock** | Arcanum keeps order within each conversation, but a retry or a receiver running on several servers can shuffle it. Sort by `timestamp` (Unix seconds, as text), not by arrival time. |
| **Back off when sending**: `429` and `503` are temporary | `429` = the anti-ban per-minute limit; `503` = session disconnected. Tight retry loops make it worse. Wait and retry with growing delays. Retrying `400`/`404` does not help. |
| **Prevent duplicate sends yourself** | `sendText` has no idempotency key: if your request times out and you repeat it, the customer may get it twice. Record the send first (a "to send" row), mark it when `2xx` comes back, and only repeat when there was no answer. |
| **Scoped key and secrets outside the code** | A key that sees only one session limits the damage of a leak, and can be revoked alone. Secrets live in environment variables or a vault, never in the repository. |
| **Do not log bodies, phone numbers or text** | Arcanum does not even store delivery bodies, precisely to avoid retaining personal data. Your logs should follow the same principle: record `message_id` and status. |
| **Limit body size** | Media arrives as base64 (up to tens of MB). Set a limit consistent with `GATEWAY_MAX_BODY_MB` and do not load it all into memory needlessly. |
| **Only write to people who expect it** | Arcanum uses the WhatsApp Web protocol; bulk or out-of-context messaging can get the number banned. See [anti-ban](anti-ban.md). |
| **Monitor** | Watch the dashboard's recent deliveries and the `arcanum_webhook_failed_total` and, above all, `arcanum_webhook_dropped_total` metrics ([monitoring](monitoring.md)): anything above zero is a lost message. |

## Ready-made prompts

Each prompt already carries the Arcanum facts the agent needs, so it does not invent fields or
behavior. Replace anything inside `< >` before pasting.

!!! warning "Before you paste"
    The prompts tell the agent to **ask first** before exposing ports, creating tunnels or
    writing secrets. Do not swap that for "do everything yourself". And never paste the master
    key into a chat: create a
    [scoped key](security.md#hosting-for-several-customers-scoped-keys) and use an
    environment variable.

### 1. Receive messages (webhook endpoint)

```text
Implement, in <language/framework>, an endpoint that receives webhooks from Arcanum (an open-source WhatsApp gateway). Official reference: https://arcanumgateway.com.br/en/webhooks/ , read it before coding.

Arcanum facts, do not invent others:
- POST with JSON. "simple" format: from, from_me, push_name, type (text|image|audio|video|document|sticker|location|unknown), text, message_id, timestamp (Unix seconds, as text), plus media/location when present. Extra events carry "event": typing, send_failed, test.
- When a secret is set, the header X-Hub-Signature-256: sha256=<hex HMAC-SHA256 of the RAW body> is sent.
- At-least-once delivery: 30 s timeout per attempt; a temporary failure (network, 408, 425, 429, 5xx) is retried up to 5 times with growing waits; other 4xx are not. Any 2xx counts as delivered. Every attempt of the same event carries the same X-Arcanum-Delivery (use it as the idempotency key) and X-Arcanum-Attempt with the attempt number. Arcanum's queue lives only in memory.
- "from" can be @s.whatsapp.net or @lid: reply to the value exactly as received.
- from_me=true is a message sent by the connected number itself (includes a human typing on the phone).

Requirements (each with a short comment in the code explaining why):
1. Read the raw body and verify the signature with a constant-time comparison BEFORE parsing the JSON; without a valid signature, return 401. The secret comes from an environment variable.
2. Return 2xx within milliseconds: store the raw event in a table/queue and process it in the background. No slow calls inside the route.
3. Idempotency: a UNIQUE constraint on message_id (or SET NX with a TTL) so processing the same event twice has no second effect; also store X-Arcanum-Delivery. A duplicate returns 200.
4. Ignore without error: a non-empty event (typing/test/send_failed handled separately), unknown type, extra fields.
5. from_me=true never triggers an automatic reply; use it to pause the bot for that conversation.
6. Order by timestamp, never by arrival time.
7. Body size limit; do not load whole base64 media into memory unnecessarily.
8. Logs contain only message_id, type and status. Never phone numbers, text or body.
9. Automated tests: valid signature, invalid signature, duplicate, from_me, typing event and unknown type.

Do not expose any port or create a tunnel without asking me first. Do not print secrets. At the end, tell me how to test with: curl -X POST -H "X-Api-Key: $ARCANUM_KEY" http://localhost:3100/api/events/webhook/<session>/test
```

### 2. Send messages (API client)

```text
Implement, in <language/framework>, a client that SENDS messages through Arcanum (an open-source WhatsApp gateway). Official reference: https://arcanumgateway.com.br/en/messages/ , read it before coding.

Arcanum facts, do not invent others:
- POST /api/message/sendText/{session} with an X-Api-Key header and JSON {"number":"5511999999999","text":"..."}. "number" accepts a phone with country code or the JID received in the webhook.
- Responses: 202 text queued (the real send happens seconds later, at the anti-ban pace); 200 sent (media returns messageId); 400 invalid field; 404 unknown session; 429 per-minute limit; 503 session disconnected.
- There is no idempotency key on send: repeating a request can deliver the message twice.
- If an accepted text fails 3 times, the webhook receives {"event":"send_failed","to":...,"text":...}.
- Media: "media" is the file content in base64; Arcanum does not download URLs.

Requirements (each with a short comment explaining why):
1. Key in an environment variable (ARCANUM_KEY), base URL in ARCANUM_URL. Use a key scoped to the session, never the master key.
2. Explicit timeout on every call (e.g. 15 s).
3. Avoid duplicate sends: write the send to an "outbox" table with your own id BEFORE calling the API (state to_send) and mark it sent on 2xx. If a call times out with no answer, do NOT blindly repeat: weigh the risk of duplicating, and if you repeat, make it an explicit decision.
4. Exponential backoff with jitter only for 429 and 503 (with a cap on attempts). Never retry 400 or 404: log and alert.
5. Handle the send_failed webhook event: mark the send as failed in the outbox (match on "to" + "text", since the event carries no id) and alert.
6. Only send to people who expect it (anti-ban). Keep your own per-minute send limit below the session's. No bulk blasting.
7. Logs without phone numbers or text: only the outbox id, HTTP status and attempt.
8. Tests with a fake server covering 202, 429 followed by 202, 503, 400 and a timeout.

Do not store or print the key. If anything needs to be exposed to the internet, ask first.
```

### 3. Review an existing integration

```text
Review the Arcanum (WhatsApp gateway) integration in this repository. References: https://arcanumgateway.com.br/en/webhooks/ and https://arcanumgateway.com.br/en/messages/ . Do NOT change code yet: only report.

Facts: Arcanum delivers at least once (it retries temporary failures up to 5 times, with a stable X-Arcanum-Delivery) with a 30 s timeout per attempt; it signs with X-Hub-Signature-256 (HMAC-SHA256 of the raw body); "from" can be @lid; from_me=true is a message from the connected number itself; text send returns 202 (queued) and has no idempotency key; 429 and 503 are temporary.

Check each item and answer "ok", "fail" or "not applicable", citing file:line and giving the smallest fix:
- Is the signature verified over the raw body, in constant time, before anything else?
- Does the route return 2xx before heavy work? Does anything slow run inside it?
- Is there deduplication on message_id that survives a restart (database/Redis, not memory)?
- Is the raw event stored before processing, so it can be reprocessed?
- Are from_me, event (typing/test/send_failed) and unknown type handled without errors?
- Is "from" used as received, not trimmed or reformatted?
- Is there backoff on 429/503 and no retry on 400/404? Is there a risk of sending twice after a timeout?
- Are secrets and the key out of the code and the logs? Do the logs contain phone numbers, text or bodies?
- Is there a test for an invalid signature and for a duplicate?

Finish with a prioritized list (critical, important, nice to have). Do not print secret values.
```

### 4. Build it in n8n, Make or Zapier (no code)

```text
Walk me step by step through integrating Arcanum (WhatsApp gateway) with <n8n | Make | Zapier> without writing code. Reference: https://arcanumgateway.com.br/en/integrations/ .

I want: <e.g. when a customer sends a message, add a row to the spreadsheet and reply "received">.

Rules:
- Receive: webhook trigger; return 200 immediately; filter out from_me=true and items with "event" set; deduplicate on message_id.
- Send: HTTP POST request to https://<my-arcanum>/api/message/sendText/<session> with an X-Api-Key header (a scoped key, kept as a credential in the tool, never in the flow text) and JSON body {"number":...,"text":...}.
- If the tool cannot verify X-Hub-Signature-256, use a long random token in the webhook URL and tell me that this is weaker protection.
- Handle 429 and 503 with a wait and retry; do not retry 4xx errors.
- Ask before anything that exposes my Arcanum to the internet.

Deliver: the list of nodes/modules in order, the fields of each, and how I test with the "Send test" button in Arcanum's dashboard.
```

## Let your agent find this on its own

The site's [`llms.txt`](https://arcanumgateway.com.br/llms.txt) points to these pages. An agent
that reads `llms.txt` finds the webhook and sending references, the
[integrations](integrations.md) page and this one without you pasting anything.
