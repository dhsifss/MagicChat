package httpserver

import (
	"net/http/httptest"
	"strings"
	"testing"

	"app/internal/application/account"
	"app/internal/realtime"
	"app/internal/store"
	"github.com/gorilla/websocket"
	"github.com/labstack/echo/v4"
)

func TestWebSocketTracksAuthenticatedSessionForPushDecisions(t *testing.T) {
	pool := realtime.NewConnectionPool(realtime.Options{})
	s := &Server{realtime: pool}
	router := echo.New()
	router.GET("/ws", func(c echo.Context) error {
		c.Set(currentUserContextKey, store.User{ID: "user"})
		c.Set("api.client.current_session", account.AuthenticatedSession{ID: "authenticated-phone"})
		return s.clientWebSocket(c)
	})
	host := httptest.NewServer(router)
	defer host.Close()
	socket, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(host.URL, "http")+"/ws?session_id=forged-phone", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer socket.Close()
	if ready := readRealtimeEvent(t, socket); ready.Event != realtime.EventSystemReady {
		t.Fatal(ready)
	}
	if !pool.IsSessionConnected("user", "authenticated-phone") {
		t.Fatal("authenticated device connection not tracked")
	}
	if pool.IsSessionConnected("user", "forged-phone") || pool.IsSessionConnected("other-user", "authenticated-phone") {
		t.Fatal("connection attributed to request parameter or another account")
	}
}
