package admin

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"

	"app/internal/application/oidcprovider"
	"app/internal/config"
	"github.com/labstack/echo/v4"
)

type OIDCAPI struct {
	manager     *oidcprovider.Manager
	adminOrigin string
}

func NewOIDCAPI(manager *oidcprovider.Manager, adminOrigin string) *OIDCAPI {
	return &OIDCAPI{manager: manager, adminOrigin: adminOrigin}
}
func (a *OIDCAPI) RegisterRoutes(group *echo.Group) {
	group.GET("/oidc", a.get)
	group.PUT("/oidc", a.setEnabled)
	group.POST("/oidc/clients", a.saveClient)
	group.PUT("/oidc/clients/:id", a.saveClient)
	group.DELETE("/oidc/clients/:id", a.deleteClient)
	group.POST("/oidc/signing-keys/rotate", a.rotate)
	group.POST("/oidc/clients/:id/reset-secret", a.resetSecret)
}
func (a *OIDCAPI) get(c echo.Context) error {
	c.Response().Header().Set("Cache-Control", "no-store")
	state, err := a.manager.Get(c.Request().Context())
	if err != nil {
		return writeOIDCError(c, err)
	}
	return writeSuccess(c, 200, state)
}
func (a *OIDCAPI) trustedWrite(c echo.Context) bool {
	r := c.Request()
	if site := r.Header.Get("Sec-Fetch-Site"); site != "" && site != "same-origin" && site != "none" {
		return false
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		return origin == a.adminOrigin
	}
	if ref := r.Referer(); ref != "" {
		u, e := url.Parse(ref)
		return e == nil && u.Scheme+"://"+u.Host == a.adminOrigin
	}
	return r.Header.Get("Sec-Fetch-Site") == "same-origin"
}
func (a *OIDCAPI) decode(c echo.Context, value any) error {
	c.Response().Header().Set("Cache-Control", "no-store")
	if !a.trustedWrite(c) {
		return echo.NewHTTPError(403, "请求来源无效")
	}
	if !strings.HasPrefix(c.Request().Header.Get("Content-Type"), "application/json") {
		return echo.NewHTTPError(400, "请求格式错误")
	}
	c.Request().Body = http.MaxBytesReader(c.Response(), c.Request().Body, 128<<10)
	decoder := json.NewDecoder(c.Request().Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil {
		return echo.NewHTTPError(400, "请求格式错误")
	}
	if err := decoder.Decode(new(any)); err != io.EOF {
		return echo.NewHTTPError(400, "请求格式错误")
	}
	return nil
}
func (a *OIDCAPI) setEnabled(c echo.Context) error {
	var input struct {
		Version int64 `json:"expected_version"`
		Enabled *bool `json:"enabled"`
	}
	if err := a.decode(c, &input); err != nil {
		return err
	}
	if input.Enabled == nil {
		return writeFailure(c, 400, "invalid_request", "请选择是否启用 OIDC")
	}
	state, err := a.manager.SetEnabled(c.Request().Context(), input.Version, *input.Enabled)
	if err != nil {
		return writeOIDCError(c, err)
	}
	return writeSuccess(c, 200, state)
}

type oidcClientInput struct {
	Version int64             `json:"expected_version"`
	Client  config.OIDCClient `json:"client"`
}

func (a *OIDCAPI) saveClient(c echo.Context) error {
	var input oidcClientInput
	if err := a.decode(c, &input); err != nil {
		return err
	}
	if input.Client.ClientSecretHash != "" {
		return writeFailure(c, 400, "invalid_request", "客户端 Secret 只能由服务端生成")
	}
	create := c.Request().Method == "POST"
	if !create && c.Param("id") != input.Client.ID {
		return writeFailure(c, 400, "invalid_request", "不能修改客户端 ID")
	}
	state, err := a.manager.SaveClient(c.Request().Context(), input.Version, input.Client, create)
	if err != nil {
		return writeOIDCError(c, err)
	}
	status := 200
	if create {
		status = 201
	}
	return writeSuccess(c, status, state)
}
func (a *OIDCAPI) deleteClient(c echo.Context) error {
	var input struct {
		Version int64 `json:"expected_version"`
	}
	if err := a.decode(c, &input); err != nil {
		return err
	}
	state, err := a.manager.DeleteClient(c.Request().Context(), input.Version, c.Param("id"))
	if err != nil {
		return writeOIDCError(c, err)
	}
	return writeSuccess(c, 200, state)
}
func (a *OIDCAPI) resetSecret(c echo.Context) error {
	var input struct {
		Version int64 `json:"expected_version"`
	}
	if err := a.decode(c, &input); err != nil {
		return err
	}
	state, err := a.manager.ResetClientSecret(c.Request().Context(), input.Version, c.Param("id"))
	if err != nil {
		return writeOIDCError(c, err)
	}
	return writeSuccess(c, 200, state)
}
func (a *OIDCAPI) rotate(c echo.Context) error {
	var input struct {
		Version int64 `json:"expected_version"`
	}
	if err := a.decode(c, &input); err != nil {
		return err
	}
	state, err := a.manager.RotateSigningKey(c.Request().Context(), input.Version)
	if err != nil {
		return writeOIDCError(c, err)
	}
	return writeSuccess(c, 200, state)
}
func writeOIDCError(c echo.Context, err error) error {
	var validation *oidcprovider.ValidationError
	switch {
	case errors.Is(err, oidcprovider.ErrConflict):
		return writeFailure(c, 409, "conflict", err.Error())
	case errors.Is(err, oidcprovider.ErrClientNotFound):
		return writeFailure(c, 404, "not_found", err.Error())
	case errors.As(err, &validation):
		return writeFailure(c, 400, "invalid_request", validation.Message)
	default:
		return writeFailure(c, 500, "internal_error", "OIDC 配置服务暂不可用")
	}
}
