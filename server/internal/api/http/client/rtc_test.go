package client

import (
	"app/internal/application/account"
	"app/internal/application/rtc"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/labstack/echo/v4"
)

func TestRTCDeviceHeadersKeepAuthenticatedAccountAndMediaIdentity(t *testing.T) {
	e := echo.New()
	a := &RTCAPI{}
	for _, ring := range []string{"", "AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA", "invalid/device"} {
		req := httptest.NewRequest("GET", "/rtc/preferences?user_id=other", nil)
		req.Header.Set("X-RTC-Device-ID", "renderer-runtime")
		req.Header.Set("X-RTC-Ring-Device-ID", ring)
		c := e.NewContext(req, httptest.NewRecorder())
		if _, err := a.actor(c); err == nil {
			t.Fatal("device header bypassed authentication")
		}
		c.Set(currentSessionKey, account.AuthenticatedSession{ID: "login", Account: account.Account{ID: "authenticated-user"}})
		actor, err := a.actor(c)
		if ring == "invalid/device" {
			if err == nil {
				t.Fatal("invalid device preference header accepted")
			}
			continue
		}
		if err != nil || actor.UserID != "authenticated-user" || actor.LoginSessionID != "login" || actor.DeviceID != "renderer-runtime" || actor.RingDeviceID != strings.ToLower(ring) {
			t.Fatal("device preferences changed authenticated or media identity", actor, err)
		}
	}
}

func TestRTCRejectionRetryHeadersAndMessages(t *testing.T) {
	for _, tc := range []struct {
		code    string
		status  int
		message string
	}{
		{"deployment_capacity_reached", 503, "通话服务容量已满"},
		{"control_plane_overloaded", 503, "通话服务正在处理积压"},
		{"rate_limited", 429, "呼叫过于频繁"},
	} {
		t.Run(tc.code, func(t *testing.T) {
			e := echo.New()
			req := httptest.NewRequest("POST", "/rtc/sessions", nil)
			rec := httptest.NewRecorder()
			if err := rtcError(e.NewContext(req, rec), &rtc.Error{Code: tc.code, Status: tc.status}); err != nil {
				t.Fatal(err)
			}
			if rec.Code != tc.status || rec.Header().Get("Retry-After") != "1" || !strings.Contains(rec.Body.String(), tc.message) {
				t.Fatalf("incorrect rejection: %d %s", rec.Code, rec.Body.String())
			}
		})
	}
}

func TestRTCRateLimitReturnsCalculatedRetryTime(t *testing.T) {
	e := echo.New()
	req := httptest.NewRequest("POST", "/rtc/sessions", nil)
	rec := httptest.NewRecorder()
	if err := rtcError(e.NewContext(req, rec), &rtc.Error{Code: "rate_limited", Status: 429, RetryAfter: 8}); err != nil {
		t.Fatal(err)
	}
	if rec.Header().Get("Retry-After") != "8" || !strings.Contains(rec.Body.String(), "8 秒后重试") {
		t.Fatal("missing retry time", rec.Body.String())
	}
}
