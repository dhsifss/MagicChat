package oidc

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"

	"app/internal/application/account"
	"app/internal/application/oidcprovider"
	"github.com/labstack/echo/v4"
)

type execute func(echo.Context, func(*oidcprovider.Service, echo.Context) error) error

func Register(router *echo.Echo, s *oidcprovider.Service, accounts account.SessionAuthenticator) {
	register(router, accounts, func(c echo.Context, next func(*oidcprovider.Service, echo.Context) error) error { return next(s, c) })
}
func RegisterManaged(router *echo.Echo, manager *oidcprovider.Manager, accounts account.SessionAuthenticator) {
	register(router, accounts, func(c echo.Context, next func(*oidcprovider.Service, echo.Context) error) error {
		rec := httptest.NewRecorder()
		withProvider := manager.WithProvider
		if c.Request().URL.Path == "/oidc/jwks" {
			withProvider = manager.WithVerificationProvider
		}
		err := withProvider(c.Request().Context(), func(s *oidcprovider.Service, ctx context.Context) error {
			request := c.Request().WithContext(ctx)
			return next(s, router.NewContext(request, rec))
		})
		if errors.Is(err, oidcprovider.ErrDisabled) {
			return c.JSON(503, map[string]string{"error": "temporarily_unavailable"})
		}
		if err != nil {
			return c.JSON(500, map[string]string{"error": "server_error"})
		}
		for k, v := range rec.Header() {
			c.Response().Header()[k] = v
		}
		c.Response().WriteHeader(rec.Code)
		_, err = c.Response().Write(rec.Body.Bytes())
		return err
	})
}
func register(router *echo.Echo, accounts account.SessionAuthenticator, run execute) {
	sessionID := func(r *http.Request) string {
		cookie, e := r.Cookie("user_session")
		if e != nil {
			return ""
		}
		session, e := accounts.AuthenticateSession(r.Context(), cookie.Value)
		if e != nil {
			return ""
		}
		return session.ID
	}
	plain := func(selectHandler func(*oidcprovider.Service) http.HandlerFunc) echo.HandlerFunc {
		return func(c echo.Context) error {
			return run(c, func(s *oidcprovider.Service, c echo.Context) error {
				selectHandler(s)(c.Response(), c.Request())
				return nil
			})
		}
	}
	withSession := func(selectHandler func(*oidcprovider.Service) func(http.ResponseWriter, *http.Request, string)) echo.HandlerFunc {
		return func(c echo.Context) error {
			id := sessionID(c.Request()) // Account authentication precedes provider transactions.
			return run(c, func(s *oidcprovider.Service, c echo.Context) error {
				s.Atomic(func(w http.ResponseWriter, r *http.Request) { selectHandler(s)(w, r, id) })(c.Response(), c.Request())
				return nil
			})
		}
	}
	router.GET("/.well-known/openid-configuration", plain(func(s *oidcprovider.Service) http.HandlerFunc { return s.Discovery }))
	router.GET("/oidc/jwks", plain(func(s *oidcprovider.Service) http.HandlerFunc { return s.JWKS }))
	router.GET("/oidc/authorize", withSession(func(s *oidcprovider.Service) func(http.ResponseWriter, *http.Request, string) { return s.Authorize }))
	router.GET("/oidc/resume", withSession(func(s *oidcprovider.Service) func(http.ResponseWriter, *http.Request, string) { return s.Resume }))
	router.POST("/oidc/token", plain(func(s *oidcprovider.Service) http.HandlerFunc { return s.Atomic(s.Token) }))
	router.POST("/oidc/revoke", plain(func(s *oidcprovider.Service) http.HandlerFunc { return s.Atomic(s.Revoke) }))
	for _, method := range []string{"GET", "POST"} {
		router.Add(method, "/oidc/userinfo", plain(func(s *oidcprovider.Service) http.HandlerFunc { return s.Userinfo }))
		router.Add(method, "/oidc/logout", withSession(func(s *oidcprovider.Service) func(http.ResponseWriter, *http.Request, string) { return s.Logout }))
	}
	router.POST("/oidc/native-session", plain(func(s *oidcprovider.Service) http.HandlerFunc { return s.Atomic(s.NativeSession) }))
	router.POST("/api/client/auth/oidc-bootstrap", func(c echo.Context) error {
		r := c.Request()
		values := r.Header.Values("Authorization")
		if len(values) != 1 || len(values[0]) < 8 || values[0][:7] != "Bearer " || r.Header.Get("Origin") != "" || r.Header.Get("Sec-Fetch-Site") != "" {
			return c.JSON(401, map[string]string{"error": "invalid_token"})
		}
		current, e := accounts.AuthenticateSession(r.Context(), values[0][7:])
		if e != nil {
			return c.JSON(401, map[string]string{"error": "invalid_token"})
		}
		r.Body = http.MaxBytesReader(c.Response(), r.Body, 32<<10)
		return run(c, func(s *oidcprovider.Service, c echo.Context) error {
			s.Bootstrap(c.Response(), c.Request(), current.ID)
			return nil
		})
	})
	router.POST("/integrations/v1/sessions/check", plain(func(s *oidcprovider.Service) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			r.Body = http.MaxBytesReader(w, r.Body, 32<<10)
			s.SessionsCheck(w, r)
		}
	}))
}
