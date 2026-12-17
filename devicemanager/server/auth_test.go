package server

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestRequireToken(t *testing.T) {
	ok := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusTeapot) })
	h := RequireToken("s3cret-token", ok)
	cases := []struct {
		path, auth string
		want       int
	}{
		{"/radio.v1.RadioService/ListDevices", "", http.StatusUnauthorized},
		{"/radio.v1.RadioService/ListDevices", "Bearer wrong", http.StatusUnauthorized},
		{"/radio.v1.RadioService/ListDevices", "s3cret-token", http.StatusUnauthorized},
		{"/radio.v1.RadioService/ListDevices", "Bearer s3cret-token", http.StatusTeapot},
		{"/healthz", "", http.StatusTeapot},
	}
	for _, c := range cases {
		req := httptest.NewRequest("POST", c.path, nil)
		if c.auth != "" {
			req.Header.Set("Authorization", c.auth)
		}
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != c.want {
			t.Errorf("%s %q: %d, want %d", c.path, c.auth, rec.Code, c.want)
		}
	}
	rec := httptest.NewRecorder()
	RequireToken("", ok).ServeHTTP(rec, httptest.NewRequest("POST", "/x", nil))
	if rec.Code != http.StatusTeapot {
		t.Error("an empty token should not require anything")
	}
}

func TestListenIsLocal(t *testing.T) {
	for addr, want := range map[string]bool{
		"127.0.0.1:50051": true, "[::1]:50051": true, "localhost:1": true,
		"0.0.0.0:50051": false, ":50051": false, "192.168.1.5:50051": false, "garbage": false,
	} {
		if got := ListenIsLocal(addr); got != want {
			t.Errorf("%s: %v", addr, got)
		}
	}
}
