package client

import (
	"io"
	"mime"
	"net/http"
	"strings"

	"app/internal/application/document"
	"github.com/labstack/echo/v4"
)

type OfficeAPI struct{ service *document.OfficeService }

func NewOfficeAPI(service *document.OfficeService) *OfficeAPI { return &OfficeAPI{service: service} }
func (a *OfficeAPI) RegisterRoutes(group *echo.Group) {
	group.POST("/documents/:document_id/editor-session", a.open)
	group.POST("/documents/:document_id/save", a.save)
	group.GET("/documents/:document_id/save-status/:request_id", a.saveStatus)
	group.GET("/documents/:document_id/editor-status", a.status)
	group.GET("/documents/:document_id/download", a.download)
}
func (a *OfficeAPI) RegisterInternalRoutes(router *echo.Echo) {
	router.GET("/internal/magicdoc/sessions/:session_id/content", a.content)
	router.POST("/internal/magicdoc/sessions/:session_id/callback", a.callback)
	router.POST("/internal/magicdoc/authorize", a.authorize)
	router.POST("/internal/magicdoc/edit-events", a.editEvent)
}
func noCache(c echo.Context) {
	c.Response().Header().Set("Cache-Control", "no-store")
	c.Response().Header().Set("Referrer-Policy", "no-referrer")
}
func (a *OfficeAPI) configured(c echo.Context) bool { noCache(c); return a.service.Configured() }
func (a *OfficeAPI) open(c echo.Context) error {
	if !a.configured(c) {
		return writeDocumentError(c, &document.Error{Code: document.CodeServiceUnavailable, Message: "文档服务未配置"})
	}
	session, ok := CurrentAccountSession(c)
	if !ok {
		return writeFailure(c, 401, "unauthorized", "请登录")
	}
	var req struct {
		ConnectionID string `json:"connection_id"`
	}
	if err := decodeStrictJSON(c, &req); err != nil {
		return writeFailure(c, 400, "invalid_request", "请求格式错误")
	}
	out, err := a.service.Open(c.Request().Context(), session.Account.ID, session.ID, c.Param("document_id"), req.ConnectionID, c.Request().Header.Get("Idempotency-Key"))
	if err != nil {
		return writeDocumentError(c, err)
	}
	return writeSuccess(c, 200, out)
}
func (a *OfficeAPI) save(c echo.Context) error {
	if !a.configured(c) {
		return writeFailure(c, 503, "service_unavailable", "文档服务未配置")
	}
	session, ok := CurrentAccountSession(c)
	if !ok {
		return writeFailure(c, 401, "unauthorized", "请登录")
	}
	out, err := a.service.RequestSave(c.Request().Context(), session.Account.ID, session.ID, c.Param("document_id"), c.Request().Header.Get("Idempotency-Key"))
	if err != nil {
		return writeDocumentError(c, err)
	}
	return writeSuccess(c, 202, out)
}
func (a *OfficeAPI) saveStatus(c echo.Context) error {
	noCache(c)
	current, ok := CurrentAccount(c)
	if !ok {
		return writeFailure(c, 401, "unauthorized", "请登录")
	}
	out, err := a.service.SaveStatus(c.Request().Context(), current.ID, c.Param("document_id"), c.Param("request_id"))
	if err != nil {
		return writeDocumentError(c, err)
	}
	return writeSuccess(c, 200, out)
}
func (a *OfficeAPI) status(c echo.Context) error {
	noCache(c)
	current, ok := CurrentAccount(c)
	if !ok {
		return writeFailure(c, 401, "unauthorized", "请登录")
	}
	out, err := a.service.Status(c.Request().Context(), current.ID, c.Param("document_id"))
	if err != nil {
		return writeDocumentError(c, err)
	}
	return writeSuccess(c, 200, out)
}
func (a *OfficeAPI) download(c echo.Context) error {
	if !a.configured(c) {
		return writeFailure(c, 503, "service_unavailable", "文档服务未配置")
	}
	current, ok := CurrentAccount(c)
	if !ok {
		return writeFailure(c, 401, "unauthorized", "请登录")
	}
	if c.QueryParam("format") != "docx" || c.QueryParam("revision_id") == "" {
		return writeFailure(c, 400, "invalid_request", "请指定 DOCX 版本")
	}
	data, title, err := a.service.Download(c.Request().Context(), current.ID, c.Param("document_id"), c.QueryParam("revision_id"))
	if err != nil {
		return writeDocumentError(c, err)
	}
	c.Response().Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": title + ".docx"}))
	c.Response().Header().Set("X-Content-Type-Options", "nosniff")
	return c.Blob(200, "application/vnd.openxmlformats-officedocument.wordprocessingml.document", data)
}
func (a *OfficeAPI) content(c echo.Context) error {
	noCache(c)
	if err := a.service.VerifyScope(c.QueryParam("token"), "content", c.Param("session_id")); err != nil {
		return c.NoContent(403)
	}
	data, err := a.service.Content(c.Request().Context(), c.Param("session_id"))
	if err != nil {
		return writeDocumentError(c, err)
	}
	return c.Blob(200, "application/vnd.openxmlformats-officedocument.wordprocessingml.document", data)
}
func (a *OfficeAPI) callback(c echo.Context) error {
	noCache(c)
	if err := a.service.VerifyScope(c.QueryParam("token"), "callback", c.Param("session_id")); err != nil {
		return c.JSON(403, map[string]int{"error": 1})
	}
	c.Request().Body = http.MaxBytesReader(c.Response(), c.Request().Body, 2<<20)
	raw, err := io.ReadAll(c.Request().Body)
	if err != nil {
		return c.JSON(400, map[string]int{"error": 1})
	}
	if err = a.service.VerifyCallback(raw, c.Request().Header.Get("Authorization")); err != nil {
		return c.JSON(403, map[string]int{"error": 1})
	}
	if err = a.service.Callback(c.Request().Context(), c.Param("session_id"), raw); err != nil {
		return c.JSON(503, map[string]int{"error": 1})
	}
	return c.JSON(200, map[string]int{"error": 0})
}
func (a *OfficeAPI) bridge(c echo.Context) error {
	noCache(c)
	return a.service.VerifyScope(strings.TrimPrefix(c.Request().Header.Get("Authorization"), "Bearer "), "bridge", "magicdoc")
}
func (a *OfficeAPI) authorize(c echo.Context) error {
	if err := a.bridge(c); err != nil {
		return c.NoContent(403)
	}
	var req struct {
		ParticipantID string `json:"participant_id"`
		Key           string `json:"key"`
	}
	if err := decodeStrictJSON(c, &req); err != nil {
		return c.NoContent(400)
	}
	out, err := a.service.AuthorizeParticipant(c.Request().Context(), req.ParticipantID, req.Key)
	if err != nil {
		return c.NoContent(403)
	}
	return c.JSON(200, out)
}
func (a *OfficeAPI) editEvent(c echo.Context) error {
	if err := a.bridge(c); err != nil {
		return c.NoContent(403)
	}
	var req document.OfficeEditEvent
	if err := decodeStrictJSON(c, &req); err != nil {
		return c.NoContent(400)
	}
	if err := a.service.RecordEdit(c.Request().Context(), req); err != nil {
		return writeDocumentError(c, err)
	}
	return c.JSON(200, map[string]bool{"success": true})
}
