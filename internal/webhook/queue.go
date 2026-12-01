package webhook

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"hash/fnv"
	"io"
	"log/slog"
	"math"
	mrand "math/rand/v2"
	"net/http"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/rafaeldourado9/arcanum/internal/metrics"
)

// A entrega de webhook e assincrona. Antes, Forward rodava dentro do tratador de mensagens
// do WhatsApp: um webhook lento (ate 30 s) segurava o recebimento, e um webhook fora do ar
// perdia a mensagem. Agora cada evento entra numa fila em memoria e um trabalhador o entrega,
// repetindo as falhas temporarias com espera crescente.
//
// Garantias, de proposito modestas e honestas:
//   - ordem por conversa: eventos da mesma conversa (mesma chave) vao para o mesmo trabalhador
//     e saem na ordem em que chegaram; conversas diferentes andam em paralelo;
//   - pelo menos uma vez: o mesmo evento pode chegar mais de uma vez (o receptor deve
//     deduplicar por message_id, ou pelo cabecalho X-Arcanum-Delivery, que nao muda entre
//     tentativas);
//   - a fila vive em memoria: se o processo cair, o que estava esperando se perde. Nao ha
//     disco de proposito: o corpo da mensagem e dado pessoal.
const (
	defaultMaxAttempts = 5
	defaultQueueBytes  = 256 << 20
	shardCount         = 4   // trabalhadores por sessao
	shardDepth         = 256 // eventos esperando por trabalhador
	maxBackoff         = 30 * time.Second
	maxRetryAfter      = 30 * time.Second
	closeGrace         = 5 * time.Second
)

// Options ajusta a entrega. Valor zero usa o padrao.
type Options struct {
	// MaxAttempts e o total de tentativas por evento, a primeira incluida (padrao: 5).
	MaxAttempts int
	// QueueBytes e o limite de memoria dos eventos esperando entrega (padrao: 256 MiB).
	QueueBytes int64
	// Backoff e a espera depois da tentativa n (1, 2, ...). Troque nos testes.
	Backoff func(attempt int) time.Duration
}

func (o Options) withDefaults() Options {
	if o.MaxAttempts < 1 {
		o.MaxAttempts = defaultMaxAttempts
	}
	if o.QueueBytes < 1 {
		o.QueueBytes = defaultQueueBytes
	}
	if o.Backoff == nil {
		o.Backoff = defaultBackoff
	}
	return o
}

// defaultBackoff: 1 s, 2 s, 4 s, 8 s... ate 30 s, com 20% de variacao para varios eventos
// que falharam juntos nao baterem de novo no mesmo instante.
func defaultBackoff(attempt int) time.Duration {
	d := time.Duration(float64(time.Second) * math.Pow(2, float64(attempt-1)))
	if d > maxBackoff || d <= 0 {
		d = maxBackoff
	}
	// #nosec G404 -- jitter do backoff; previsibilidade aqui nao tem impacto de seguranca
	jitter := 0.8 + 0.4*mrand.Float64()
	return time.Duration(float64(d) * jitter)
}

type job struct {
	event    string
	body     []byte
	id       string // X-Arcanum-Delivery: o mesmo em todas as tentativas
	record   bool   // aparece no historico do painel
	attempts int    // tentativas maximas deste evento
}

type queue struct {
	mu      sync.RWMutex
	closed  bool
	once    sync.Once
	shards  [shardCount]chan job
	wg      sync.WaitGroup
	bytes   atomic.Int64
	stopped chan struct{} // fechado em Close: interrompe as esperas entre tentativas
}

func newQueue() *queue {
	q := &queue{stopped: make(chan struct{})}
	for i := range q.shards {
		q.shards[i] = make(chan job, shardDepth)
	}
	return q
}

func shardFor(key string) int {
	h := fnv.New32a()
	_, _ = h.Write([]byte(key))
	return int(h.Sum32() % shardCount)
}

func newDeliveryID() string {
	var b [12]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// enqueue poe o evento na fila. Nunca bloqueia: sem espaco, descarta e conta.
func (f *Forwarder) enqueue(key, event string, body []byte, attempts int, record bool) {
	j := job{event: event, body: body, id: newDeliveryID(), record: record, attempts: attempts}
	q := f.q

	q.mu.RLock()
	defer q.mu.RUnlock()
	if q.closed {
		f.drop(j, "gateway shutting down")
		return
	}
	// Dentro do RLock: Close precisa do Lock, entao o Add dos trabalhadores sempre vem antes
	// do Wait de Close.
	q.once.Do(func() {
		for i := range q.shards {
			q.wg.Add(1)
			go f.worker(q.shards[i])
		}
	})

	size := int64(len(body))
	if q.bytes.Add(size) > f.opts.QueueBytes {
		q.bytes.Add(-size)
		f.drop(j, "queue memory limit reached")
		return
	}
	metrics.WebhookQueueBytes.Add(size)
	select {
	case q.shards[shardFor(key)] <- j:
	default:
		q.bytes.Add(-size)
		metrics.WebhookQueueBytes.Add(-size)
		f.drop(j, "queue full")
	}
}

func (f *Forwarder) drop(j job, reason string) {
	metrics.WebhookDropped.Add(1)
	slog.Warn("webhook event dropped", "event", j.event, "reason", reason, "delivery", j.id)
	if j.record {
		f.hist.add(Delivery{Time: time.Now(), Event: j.event, Error: "dropped: " + reason})
	}
}

func (f *Forwarder) worker(ch <-chan job) {
	defer f.q.wg.Done()
	for j := range ch {
		f.deliver(j)
		size := int64(len(j.body))
		f.q.bytes.Add(-size)
		metrics.WebhookQueueBytes.Add(-size)
	}
}

// Close para de aceitar eventos e deixa a fila terminar, reenvios incluidos, por ate 5 s.
// Passado o prazo, as esperas entre tentativas sao interrompidas e o que sobrar se perde (a
// fila e so memoria). Seguro chamar de novo.
func (f *Forwarder) Close() {
	q := f.q
	q.mu.Lock()
	if q.closed {
		q.mu.Unlock()
		return
	}
	q.closed = true
	for i := range q.shards {
		close(q.shards[i])
	}
	q.mu.Unlock()

	done := make(chan struct{})
	go func() { q.wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(closeGrace):
		close(q.stopped)
		slog.Warn("webhook queue did not drain before shutdown; pending events lost")
	}
}

type attemptResult struct {
	status     int
	err        error
	retryAfter time.Duration
}

func (r attemptResult) ok() bool { return r.err == nil && r.status >= 200 && r.status < 300 }

// retryable: falha que pode passar sozinha (rede, tempo esgotado, limite, erro do servidor).
// Um 400, 401, 404 etc. e erro do receptor: repetir so gasta.
func (r attemptResult) retryable() bool {
	if r.err != nil {
		return true
	}
	return r.status == http.StatusRequestTimeout || r.status == http.StatusTooEarly ||
		r.status == http.StatusTooManyRequests || r.status >= 500
}

// attempt faz um unico POST assinado.
func (f *Forwarder) attempt(j job, n int) attemptResult {
	req, err := http.NewRequest(http.MethodPost, f.url, bytes.NewReader(j.body))
	if err != nil {
		return attemptResult{err: err}
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "Arcanum-Webhook/1")
	// Identificam a entrega: Delivery nao muda entre tentativas (use para deduplicar).
	req.Header.Set("X-Arcanum-Delivery", j.id)
	req.Header.Set("X-Arcanum-Event", j.event)
	req.Header.Set("X-Arcanum-Attempt", strconv.Itoa(n))
	if sig := f.sign(j.body); sig != "" {
		req.Header.Set("X-Hub-Signature-256", sig)
	}

	resp, err := f.client.Do(req)
	if err != nil {
		return attemptResult{err: err}
	}
	// Le um pouco do corpo para a conexao poder ser reaproveitada.
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
	_ = resp.Body.Close()

	res := attemptResult{status: resp.StatusCode}
	if ra := resp.Header.Get("Retry-After"); ra != "" {
		if secs, err := strconv.Atoi(ra); err == nil && secs > 0 {
			res.retryAfter = time.Duration(secs) * time.Second
		}
	}
	return res
}

// deliver entrega um evento, repetindo falhas temporarias, e devolve o resultado final (que
// tambem vai para o historico quando j.record).
func (f *Forwarder) deliver(j job) Delivery {
	start := time.Now()
	var last attemptResult
	attempts := 0
	for n := 1; n <= j.attempts; n++ {
		attempts = n
		if n > 1 {
			metrics.WebhookRetries.Add(1)
		}
		last = f.attempt(j, n)
		if last.ok() {
			metrics.WebhookDelivered.Add(1)
			break
		}
		metrics.WebhookFailed.Add(1)
		if !last.retryable() || n == j.attempts {
			break
		}
		wait := f.opts.Backoff(n)
		if last.retryAfter > wait {
			wait = min(last.retryAfter, maxRetryAfter)
		}
		if !f.pause(wait) {
			break // gateway desligando: nao espera
		}
	}

	d := Delivery{
		Time:       start,
		Event:      j.event,
		Status:     last.status,
		OK:         last.ok(),
		Attempts:   attempts,
		DurationMs: time.Since(start).Milliseconds(),
	}
	if last.err != nil {
		d.Error = last.err.Error()
	}
	if j.record {
		f.hist.add(d)
	}
	if !d.OK {
		// Sem corpo, telefone nem texto: so o que ajuda a achar a entrega.
		slog.Warn("webhook delivery failed", "event", j.event, "attempts", attempts,
			"status", d.Status, "delivery", j.id)
	}
	return d
}

// pause espera d, ou devolve false se o gateway comecou a desligar.
func (f *Forwarder) pause(d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-t.C:
		return true
	case <-f.q.stopped:
		return false
	}
}
