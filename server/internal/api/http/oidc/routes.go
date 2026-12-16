package oidc

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"time"

	"github.com/google/uuid"

	"app/internal/application/account"
	"app/internal/application/oidcprovider"
	"github.com/labstack/echo/v4"
)

type execute func(echo.Context, func(*oidcprovider.Service, echo.Context) error, ...func()) error

func Register(router *echo.Echo, s *oidcprovider.Service, accounts account.SessionAuthenticator, deps ...oidcprovider.IntegrationDependencies) {
	register(router, accounts, func(c echo.Context, next func(*oidcprovider.Service, echo.Context) error, committed ...func()) error {
		err := next(s, c)
		if err == nil {
			for _, publish := range committed {
				publish()
			}
		}
		return err
	}, deps...)
}
func RegisterManaged(router *echo.Echo, manager *oidcprovider.Manager, accounts account.SessionAuthenticator, deps ...oidcprovider.IntegrationDependencies) {
	register(router, accounts, func(c echo.Context, next func(*oidcprovider.Service, echo.Context) error, committed ...func()) error {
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
			return providerError(c, 503, "temporarily_unavailable")
		}
		if err != nil {
			return providerError(c, 500, "server_error")
		}
		return writeCommittedResponse(c, rec, committed)

	}, deps...)
}
func providerError(c echo.Context, status int, code string) error {
	payload := map[string]string{"error": code}
	c.Response().Header().Set("Cache-Control", "no-store")
	if strings.HasPrefix(c.Request().URL.Path, "/integrations/v1/") {
		id := uuid.NewString()
		c.Response().Header().Set("X-Request-ID", id)
		payload["code"], payload["request_id"] = code, id
	}
	return c.JSON(status, payload)
}

func writeCommittedResponse(c echo.Context, rec *httptest.ResponseRecorder, callbacks []func()) error {
	for _, publish := range callbacks {
		publish()
	}
	for k, v := range rec.Header() {
		c.Response().Header()[k] = v
	}
	c.Response().WriteHeader(rec.Code)
	_, err := c.Response().Write(rec.Body.Bytes())
	return err
}

func register(router *echo.Echo, accounts account.SessionAuthenticator, run execute, dependencies ...oidcprovider.IntegrationDependencies) {
	var integrations oidcprovider.IntegrationDependencies
	if len(dependencies) > 0 {
		integrations = dependencies[0]
	}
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
	router.GET("/integrations/v1/users", plain(func(s *oidcprovider.Service) http.HandlerFunc { return s.DirectoryUsers }))
	router.GET("/integrations/v1/groups", plain(func(s *oidcprovider.Service) http.HandlerFunc { return s.DirectoryGroups }))
	router.GET("/integrations/v1/projects", plain(func(s *oidcprovider.Service) http.HandlerFunc { return s.DirectoryProjects }))
	router.POST("/integrations/v1/memberships/check", plain(func(s *oidcprovider.Service) http.HandlerFunc { return s.MembershipsCheck }))
	router.POST("/integrations/v1/project-relationships/check", plain(func(s *oidcprovider.Service) http.HandlerFunc { return s.ProjectRelationshipsCheck }))
	router.POST("/integrations/v1/document-notifications", func(c echo.Context) error {
		raw, err := io.ReadAll(http.MaxBytesReader(c.Response(), c.Request().Body, 32<<10))
		if err != nil {
			return providerError(c, 400, "invalid_request")
		}
		// First commit only authentication/quota and the normalized operation
		// reservation. Capture the reverse request instead of doing network IO
		// while a provider transaction owns a database connection.
		preflight := httptest.NewRecorder()
		firstRequest := c.Request().Clone(c.Request().Context())
		firstRequest.Body = io.NopCloser(bytes.NewReader(raw))
		var verifier *oidcprovider.Service
		var requested *oidcprovider.DocumentAccessRequest
		preflightDeps := integrations
		preflightDeps.VerifyDocument = nil
		preflightDeps.PrepareDocumentCheck = func(input oidcprovider.DocumentAccessRequest) {
			requested = &input
		}
		if err := run(router.NewContext(firstRequest, preflight), func(s *oidcprovider.Service, inner echo.Context) error {
			verifier = s
			s.DocumentNotifications(inner.Response(), inner.Request(), preflightDeps)
			return nil
		}); err != nil {
			return err
		}
		if requested == nil || preflight.Code != http.StatusAccepted {
			return writeCommittedResponse(c, preflight, nil)
		}
		checkStarted := time.Now().UTC()
		ctx, cancel := context.WithTimeout(c.Request().Context(), 2*time.Second)
		access, checkErr := verifier.VerifyNotificationDocument(ctx, *requested, integrations)
		cancel()
		if access.ValidUntil.After(checkStarted.Add(5 * time.Second)) {
			access.ValidUntil = checkStarted.Add(5 * time.Second)
		}
		encoded, _ := json.Marshal(requested)
		deliveryDeps := integrations
		deliveryDeps.PrepareDocumentCheck = nil
		deliveryDeps.VerifyDocument = nil
		deliveryDeps.CheckDocument = func(_ context.Context, input oidcprovider.DocumentAccessRequest) (oidcprovider.DocumentAccessResult, error) {
			actual, _ := json.Marshal(input)
			if !bytes.Equal(encoded, actual) {
				return oidcprovider.DocumentAccessResult{}, fmt.Errorf("document check binding changed")
			}
			return access, checkErr
		}
		continuation := oidcprovider.ContinueDocumentNotificationRequest(c.Request(), preflight.Header().Get("X-Request-ID"))
		continuation.Body = io.NopCloser(bytes.NewReader(raw))
		c.SetRequest(continuation)
		var afterCommit func()
		return run(c, func(s *oidcprovider.Service, c echo.Context) error {
			afterCommit = s.DocumentNotifications(c.Response(), c.Request(), deliveryDeps)
			return nil
		}, func() {
			if afterCommit != nil {
				afterCommit()
			}
		})
	})
}
