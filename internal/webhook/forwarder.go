// Package webhook encaminha mensagens recebidas do WhatsApp para um backend externo via HTTP POST.
//
// Dois formatos de payload:
//   - "simple": {"from": "5511...", "text": "msg", "type": "text", "timestamp": "..."}
//     Compatível direto com agent-core POST /message.
//   - "meta": formato da Meta WhatsApp Cloud API (para backends legados).
//
// Opcionalmente assina o payload com HMAC-SHA256 (header X-Hub-Signature-256).
//
// A entrega é assíncrona e repete falhas temporárias: veja queue.go.
package webhook

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"time"

	"github.com/rafaeldourado9/arcanum/internal/media"
	"github.com/rafaeldourado9/arcanum/internal/metrics"
	"github.com/rafaeldourado9/arcanum/internal/provider"
)

type Forwarder struct {
	url    string
	format string
	secret string
	client *http.Client
	hist   *History
	opts   Options
	q      *queue
}

func NewForwarder(url, format, secret string) *Forwarder {
	if format == "" {
		format = "simple"
	}
	return &Forwarder{
		url:    url,
		format: format,
		secret: secret,
		client: safeClient(30 * time.Second),
		hist:   NewHistory(),
		opts:   Options{}.withDefaults(),
		q:      newQueue(),
	}
}

// WithOptions ajusta tentativas, memoria da fila e espera. Chame antes do primeiro evento.
func (f *Forwarder) WithOptions(o Options) *Forwarder {
	f.opts = o.withDefaults()
	return f
}

// WithHistory troca o historico de entregas (a instancia mantem o mesmo historico quando a
// URL do webhook muda).
func (f *Forwarder) WithHistory(h *History) *Forwarder {
	if h != nil {
		f.hist = h
	}
	return f
}

// History sao as ultimas entregas desta instancia.
func (f *Forwarder) History() *History { return f.hist }

// sign devolve o valor de X-Hub-Signature-256 (vazio sem segredo).
func (f *Forwarder) sign(body []byte) string {
	if f.secret == "" {
		return ""
	}
	mac := hmac.New(sha256.New, []byte(f.secret))
	mac.Write(body)
	return "sha256=" + hex.EncodeToString(mac.Sum(nil))
}

// Test manda um evento "test" assinado, como uma entrega real, e devolve o resultado: o
// painel usa para conferir URL, assinatura e resposta do sistema do cliente. E sincrono e
// de uma tentativa so: quem testa quer ver o erro na hora.
func (f *Forwarder) Test(instance string) Delivery {
	if f.url == "" {
		return Delivery{Time: time.Now(), Event: "test", Error: "no webhook URL configured"}
	}
	body, err := json.Marshal(map[string]any{
		"event":     "test",
		"instance":  instance,
		"timestamp": fmt.Sprintf("%d", time.Now().Unix()),
	})
	if err != nil {
		return Delivery{Time: time.Now(), Event: "test", Error: err.Error()}
	}
	return f.deliver(job{event: "test", body: body, id: newDeliveryID(), record: true, attempts: 1})
}

// Forward enfileira a mensagem e volta na hora: nao segura o recebimento do WhatsApp.
func (f *Forwarder) Forward(msg provider.IncomingMessage) {
	if f.url == "" {
		slog.Debug("webhook: no forward URL configured, skipping")
		return
	}

	var payload map[string]any
	if f.format == "meta" {
		payload = f.buildMetaPayload(msg)
	} else {
		payload = f.buildSimplePayload(msg)
	}
	body, err := json.Marshal(payload)
	if err != nil {
		slog.Warn("webhook payload not encodable", "type", msg.Type, "error", err)
		return
	}

	metrics.MessagesReceived.Add(1)
	// A chave e a conversa: mensagens do mesmo contato saem em ordem.
	f.enqueue(msg.From, "message", body, f.opts.MaxAttempts, true)
}

// ReportSendFailure avisa o backend que um envio foi abandonado depois das tentativas. Vai para
// a mesma URL da instância, com a mesma assinatura: o backend descobre a empresa pela URL.
func (f *Forwarder) ReportSendFailure(to, text string) {
	if f.url == "" {
		return
	}
	body, err := json.Marshal(map[string]any{"event": "send_failed", "to": to, "text": text})
	if err != nil {
		return
	}
	f.enqueue(to, "send_failed", body, f.opts.MaxAttempts, true)
}

// ReportTyping repassa o "digitando..." do cliente: o backend segura a resposta do agente
// enquanto ele escreve. Uma tentativa so e fora do historico: chega um a cada poucos
// segundos por conversa, e um "digitando" atrasado nao serve para nada.
func (f *Forwarder) ReportTyping(from string, composing bool) {
	if f.url == "" {
		return
	}
	state := "paused"
	if composing {
		state = "composing"
	}
	body, err := json.Marshal(map[string]any{"event": "typing", "from": from, "state": state})
	if err != nil {
		return
	}
	f.enqueue(from, "typing", body, 1, false)
}

// buildSimplePayload cria um payload flat compatível com agent-core POST /message.
func (f *Forwarder) buildSimplePayload(msg provider.IncomingMessage) map[string]any {
	payload := map[string]any{
		"from":       msg.From,
		"text":       msg.Text,
		"type":       msg.Type,
		"message_id": msg.MessageID,
		"timestamp":  fmt.Sprintf("%d", msg.Timestamp),
		// Sempre presente, inclusive false: o consumidor precisa distinguir "nao veio de
		// mim" de "campo ausente porque a versao e' antiga".
		"from_me": msg.FromMe,
	}

	if msg.PushName != "" {
		payload["push_name"] = msg.PushName
	}

	if msg.Location != nil {
		payload["location"] = locationPayload(msg.Location)
	}

	if msg.Media != nil {
		// Uma conversao so: a midia pode ter dezenas de MB. "audio_base64" repete "data" por
		// compatibilidade com consumidores antigos.
		data := media.ToBase64(msg.Media.Data)
		payload["media"] = map[string]any{
			"mimetype":     msg.Media.MimeType,
			"data":         data,
			"filename":     msg.Media.Filename,
			"caption":      msg.Media.Caption,
			"audio_base64": data,
		}
	}

	return payload
}

// buildMetaPayload cria um payload no formato Meta Cloud API (compatibilidade legada).
func (f *Forwarder) buildMetaPayload(msg provider.IncomingMessage) map[string]any {
	messagePayload := map[string]any{
		"from":      msg.From,
		"id":        msg.MessageID,
		"timestamp": fmt.Sprintf("%d", msg.Timestamp),
		"type":      msg.Type,
		"from_me":   msg.FromMe,
	}

	if msg.Text != "" {
		messagePayload["text"] = map[string]string{"body": msg.Text}
	}

	if msg.Media != nil {
		mediaPayload := map[string]any{
			"mimetype": msg.Media.MimeType,
			"data":     media.ToBase64(msg.Media.Data),
		}
		if msg.Media.Filename != "" {
			mediaPayload["filename"] = msg.Media.Filename
		}
		if msg.Media.Caption != "" {
			mediaPayload["caption"] = msg.Media.Caption
		}
		messagePayload["media"] = mediaPayload
	}

	// Mesmo formato da Meta ({"type": "location", "location": {...}}): o backend lê os dois
	// provedores com o mesmo parser.
	if msg.Location != nil {
		messagePayload["location"] = locationPayload(msg.Location)
	}

	contacts := []map[string]any{{"wa_id": msg.From}}
	if msg.PushName != "" {
		contacts[0]["profile"] = map[string]string{"name": msg.PushName}
	}

	return map[string]any{
		"object": "whatsapp_business_account",
		"entry": []map[string]any{
			{
				"id": "gateway",
				"changes": []map[string]any{
					{
						"value": map[string]any{
							"messaging_product": "whatsapp",
							"metadata": map[string]string{
								"display_phone_number": "gateway",
								"phone_number_id":      "gateway",
							},
							"contacts": contacts,
							"messages": []map[string]any{messagePayload},
						},
						"field": "messages",
					},
				},
			},
		},
	}
}

func locationPayload(loc *provider.Location) map[string]any {
	payload := map[string]any{"latitude": loc.Latitude, "longitude": loc.Longitude}
	if loc.Name != "" {
		payload["name"] = loc.Name
	}
	if loc.Address != "" {
		payload["address"] = loc.Address
	}
	return payload
}
