# No-code integrations

Your system (ERP, CRM, store, spreadsheet, automation) talks to Arcanum over **HTTP**, with no
changes to Arcanum's code and, in most cases, no code at all. There are only two points of
contact:

| Direction | What to set up on the other system |
|---|---|
| **Receive** WhatsApp messages | Point Arcanum's [webhook](webhooks.md) at a URL on the other system. |
| **Send** WhatsApp messages | The other system makes a `POST` to Arcanum's API. |

Everything below uses just that. Menu names in third-party tools change over time; the HTTP
contract described here does not.

## The contract in one table

=== "Receive (Arcanum calls you)"

    | Item | Value |
    |---|---|
    | Method | `POST` |
    | URL | Whatever you register: `POST /api/events/webhook/{session}` or the dashboard **URL** field. |
    | Body | JSON ([`simple` or `meta` format](webhooks.md#payload-simple-format-default)). |
    | Signature | Header `X-Hub-Signature-256: sha256=<HMAC-SHA256 of the raw body>`. |
    | Expected response | Any `2xx`, within 30 seconds. |

=== "Send (you call Arcanum)"

    | Item | Value |
    |---|---|
    | Method and URL | `POST https://YOUR-ARCANUM/api/message/sendText/{session}` |
    | Headers | `X-Api-Key: <key>` and `Content-Type: application/json` |
    | Body | `{"number": "5511999999999", "text": "Hello!"}` |
    | Response | `202` (queued), `429` (per-minute limit), `503` (session disconnected). |

!!! tip "Use a scoped key, not the master key"
    Create one key per third-party system that sees only its own session
    (`POST /api/keys`, see [Security](security.md#hosting-for-several-customers-scoped-keys)).
    If it leaks, you revoke just that one, immediately.

## A system that already speaks Meta's official API

If the system was built for the **WhatsApp Cloud API** webhook, it reads Arcanum's messages
**without changing a line**: set `GATEWAY_WEBHOOK_FORMAT=meta` and the envelope is the same
(`entry[].changes[].value.messages[]`). Details in [`meta` format](webhooks.md#payload-meta-format).

## n8n

**Receive:**

1. Create a workflow with a **Webhook** node: method `POST`, a long random path. Under
   **Respond**, pick *Immediately* (returns `200` right away and the rest runs afterwards).
2. Under *Options*, enable **Raw Body** if you will verify the signature.
3. Paste the node's **Production URL** into the Arcanum webhook URL (dashboard, session tab)
   and click **Send test**.
4. Right after the Webhook node, filter: drop `from_me = true` and any item with `event` set
   (`typing`, `test`, `send_failed`).
5. Avoid duplicates with the **Remove Duplicates** node, keyed on `message_id` (the operation
   that remembers previous executions).

**Send:** an **HTTP Request** node, method `POST`, URL `https://YOUR-ARCANUM/api/message/sendText/sales`,
*Send Headers* with `X-Api-Key`, *Send Body* as **JSON**:

```json
{ "number": "{{ $json.phone }}", "text": "Hi {{ $json.name }}, your order has shipped!" }
```

## Make (Integromat)

- **Receive:** **Webhooks > Custom webhook** module. Copy the generated URL into Arcanum, send
  a **test**, and use *Re-determine data structure* so Make learns the fields. Add a **filter**
  after it: `from_me` equals `false` and `event` is empty.
- **Send:** **HTTP > Make a request** module, method `POST`, `X-Api-Key` header, *Body type*
  `Raw`, *Content type* `JSON (application/json)`, body as in the example above.
- **Duplicates:** store `message_id` in a **Data store** and only continue if the search finds nothing.

## Zapier

- **Receive:** trigger **Webhooks by Zapier > Catch Hook** (or *Catch Raw Hook* if you need
  the raw body). Paste the URL into Arcanum and use **Send test**.
- **Send:** action **Webhooks by Zapier > POST**, *Payload Type* `json`, fields `number` and
  `text`, and `X-Api-Key` under *Headers*.

## Google Sheets / Apps Script

An Apps Script web app can receive messages and write them to a sheet. Apps Script **does not
expose request headers**, so it cannot verify the signature: put a long token in the URL itself
(`?token=...`) and check it in the code.

```javascript
// Deploy > New deployment > Web app (execute as you, access: anyone)
const TOKEN = "replace-with-a-long-random-token";

function doPost(e) {
  if (e.parameter.token !== TOKEN) return ContentService.createTextOutput("denied");
  const msg = JSON.parse(e.postData.contents);
  if (msg.event || msg.from_me) return ContentService.createTextOutput("ok");

  const sheet = SpreadsheetApp.getActive().getSheetByName("messages");
  const ids = sheet.getRange("A:A").getValues().flat();    // idempotency: seen this id?
  if (!ids.includes(msg.message_id)) {
    sheet.appendRow([msg.message_id, msg.from, msg.push_name, msg.text, new Date()]);
  }
  return ContentService.createTextOutput("ok");
}

// Send a message from the sheet
function send(number, text) {
  UrlFetchApp.fetch("https://YOUR-ARCANUM/api/message/sendText/sales", {
    method: "post",
    contentType: "application/json",
    headers: { "X-Api-Key": PropertiesService.getScriptProperties().getProperty("ARCANUM_KEY") },
    payload: JSON.stringify({ number: number, text: text }),
  });
}
```

Put the web app URL in Arcanum's webhook with the token: `https://script.google.com/macros/s/.../exec?token=...`.
Keep the Arcanum key in *Script properties*, never in the sheet.

## Any system that fires an HTTP request

ERP, CRM, store platform, form, monitoring: if it has a "call webhook" or "HTTP request"
action, set these four fields and you are done:

| Field | Value |
|---|---|
| URL | `https://YOUR-ARCANUM/api/message/sendText/sales` |
| Method | `POST` |
| Header | `X-Api-Key: <scoped key>` |
| Body (JSON) | `{"number": "{{phone}}", "text": "{{message}}"}` |

If the system **can only send its own JSON** (fixed format, no way to build Arcanum's body),
put n8n, Make or Zapier in the middle: they receive the system's JSON and build the Arcanum
call. Neither side needs to change.

## Testing without writing anything

```bash
# Arcanum sends a signed "test" event to the registered URL and shows the result
curl -X POST -H "X-Api-Key: $ARCANUM_KEY" http://localhost:3100/api/events/webhook/sales/test
```

The dashboard shows each session's **recent deliveries** (event, HTTP status, duration), and
`GET /api/events/webhook/{session}/deliveries` returns the same list.

## Before going to production

Receiving and sending messages looks simple until the first network error. The
[integration best practices and prompts](integration-prompts.md) explain why each precaution
exists (idempotency, fast responses, signatures, retries) and include ready-made prompts for an
AI agent to build the integration the right way.
