package webhook

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/rafaeldourado9/arcanum/internal/provider"
)

func instantBackoff(int) time.Duration { return time.Millisecond }

func newTestForwarder(url string, o Options) *Forwarder {
	if o.Backoff == nil {
		o.Backoff = instantBackoff
	}
	return NewForwarder(url, "simple", "segredo").WithOptions(o)
}

func textMsg(from, id string) provider.IncomingMessage {
	return provider.IncomingMessage{From: from, MessageID: id, Type: "text", Text: "oi", Timestamp: 1764000000}
}

// Falha temporaria (503) e repetida; o id da entrega nao muda e a tentativa sobe.
func TestRetriesTemporaryFailureWithStableDeliveryID(t *testing.T) {
	var calls atomic.Int32
	var mu sync.Mutex
	var ids, attempts []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		ids = append(ids, r.Header.Get("X-Arcanum-Delivery"))
		attempts = append(attempts, r.Header.Get("X-Arcanum-Attempt"))
		mu.Unlock()
		if calls.Add(1) < 3 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	f := newTestForwarder(server.URL, Options{MaxAttempts: 5})
	f.Forward(textMsg("5511@s.whatsapp.net", "m1"))
	f.Close()

	if calls.Load() != 3 {
		t.Fatalf("chamadas = %d, quero 3", calls.Load())
	}
	if ids[0] == "" || ids[0] != ids[1] || ids[1] != ids[2] {
		t.Fatalf("X-Arcanum-Delivery tem que ser o mesmo nas tentativas: %v", ids)
	}
	if attempts[0] != "1" || attempts[1] != "2" || attempts[2] != "3" {
		t.Fatalf("X-Arcanum-Attempt = %v", attempts)
	}
	h := f.History().List()
	if len(h) != 1 || !h[0].OK || h[0].Attempts != 3 {
		t.Fatalf("historico = %+v", h)
	}
}

// Erro do receptor (400) nao e repetido: repetir so gasta.
func TestDoesNotRetryPermanentFailure(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusBadRequest)
	}))
	defer server.Close()

	f := newTestForwarder(server.URL, Options{MaxAttempts: 5})
	f.Forward(textMsg("5511@s.whatsapp.net", "m1"))
	f.Close()

	if calls.Load() != 1 {
		t.Fatalf("chamadas = %d, quero 1", calls.Load())
	}
	if h := f.History().List(); len(h) != 1 || h[0].OK || h[0].Status != 400 || h[0].Attempts != 1 {
		t.Fatalf("historico = %+v", h)
	}
}

// Desiste depois de MaxAttempts e registra a falha.
func TestGivesUpAfterMaxAttempts(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusBadGateway)
	}))
	defer server.Close()

	f := newTestForwarder(server.URL, Options{MaxAttempts: 3})
	f.Forward(textMsg("5511@s.whatsapp.net", "m1"))
	f.Close()

	if calls.Load() != 3 {
		t.Fatalf("chamadas = %d, quero 3", calls.Load())
	}
	if h := f.History().List(); len(h) != 1 || h[0].OK || h[0].Attempts != 3 {
		t.Fatalf("historico = %+v", h)
	}
}

// MaxAttempts 1 desliga o reenvio.
func TestSingleAttemptDisablesRetry(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()

	f := newTestForwarder(server.URL, Options{MaxAttempts: 1})
	f.Forward(textMsg("5511@s.whatsapp.net", "m1"))
	f.Close()

	if calls.Load() != 1 {
		t.Fatalf("chamadas = %d, quero 1", calls.Load())
	}
}

// Eventos da mesma conversa saem na ordem em que entraram.
func TestKeepsOrderPerConversation(t *testing.T) {
	var mu sync.Mutex
	var got []string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		mu.Lock()
		got = append(got, string(body))
		mu.Unlock()
	}))
	defer server.Close()

	f := newTestForwarder(server.URL, Options{})
	for i := 0; i < 20; i++ {
		f.Forward(textMsg("5511@s.whatsapp.net", "m"+strconv.Itoa(i)))
	}
	f.Close()

	if len(got) != 20 {
		t.Fatalf("recebidos = %d, quero 20", len(got))
	}
	for i, body := range got {
		want := `"message_id":"m` + strconv.Itoa(i) + `"`
		if !strings.Contains(body, want) {
			t.Fatalf("posicao %d fora de ordem: %s", i, body)
		}
	}
}

// Forward nao espera o webhook: um receptor lento nao segura quem chama.
func TestForwardDoesNotBlockOnSlowReceiver(t *testing.T) {
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		<-release
	}))
	defer server.Close()

	f := newTestForwarder(server.URL, Options{MaxAttempts: 1})
	start := time.Now()
	for i := 0; i < 5; i++ {
		f.Forward(textMsg("5511@s.whatsapp.net", "m"+strconv.Itoa(i)))
	}
	if d := time.Since(start); d > time.Second {
		t.Fatalf("Forward bloqueou %v esperando o receptor", d)
	}
	close(release)
	f.Close()
}

// Passou do limite de memoria: descarta e conta, nao derruba.
func TestDropsWhenQueueMemoryBudgetIsReached(t *testing.T) {
	release := make(chan struct{})
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		<-release
	}))
	defer server.Close()

	// Cada evento tem ~120 bytes: com 150 o primeiro entra e os outros nao cabem.
	f := newTestForwarder(server.URL, Options{MaxAttempts: 1, QueueBytes: 150})
	for i := 0; i < 5; i++ {
		f.Forward(textMsg("5511@s.whatsapp.net", "m"+strconv.Itoa(i)))
	}
	close(release)
	f.Close()

	if calls.Load() >= 5 {
		t.Fatalf("todos os 5 foram entregues; o limite de memoria nao descartou nada")
	}
	dropped := 0
	for _, d := range f.History().List() {
		if strings.HasPrefix(d.Error, "dropped:") {
			dropped++
		}
	}
	if dropped == 0 {
		t.Fatalf("descartes deveriam aparecer no historico: %+v", f.History().List())
	}
}

// Depois de Close, evento novo e descartado (e nao entra em pânico).
func TestForwardAfterCloseDoesNotPanic(t *testing.T) {
	f := newTestForwarder("http://127.0.0.1:1", Options{MaxAttempts: 1})
	f.Close()
	f.Forward(textMsg("5511@s.whatsapp.net", "m1"))
	f.Close() // idempotente
}

// Retry-After maior que o backoff e respeitado (limitado a 30 s; aqui so vemos que repete).
func TestRetriesOn429(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
	}))
	defer server.Close()

	f := newTestForwarder(server.URL, Options{MaxAttempts: 3})
	f.Forward(textMsg("5511@s.whatsapp.net", "m1"))
	f.Close()

	if calls.Load() != 2 {
		t.Fatalf("chamadas = %d, quero 2", calls.Load())
	}
}

// Test() e sincrono e de uma tentativa so.
func TestTestEventIsSynchronousSingleAttempt(t *testing.T) {
	var calls atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()

	f := newTestForwarder(server.URL, Options{MaxAttempts: 5})
	d := f.Test("loja")
	if calls.Load() != 1 || d.OK || d.Status != 500 || d.Attempts != 1 {
		t.Fatalf("calls=%d delivery=%+v", calls.Load(), d)
	}
}
