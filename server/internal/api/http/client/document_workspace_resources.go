package client

import (
	"app/internal/application/document"
	"github.com/labstack/echo/v4"
	"mime"
)

type DocumentWorkspaceAPI struct {
	service *document.ExternalDocumentService
}

func NewDocumentWorkspaceAPI(service *document.ExternalDocumentService) *DocumentWorkspaceAPI {
	return &DocumentWorkspaceAPI{service: service}
}
func (a *DocumentWorkspaceAPI) RegisterRoutes(group *echo.Group) {
	group.POST("/documents/:document_id/external-session", a.externalSession)
	group.POST("/documents/:document_id/native-rich", a.rebindNativeRich)
	group.GET("/documents/:document_id/external-source", a.externalSource)
	group.GET("/documents/capabilities", func(c echo.Context) error { noCache(c); return writeSuccess(c, 200, a.service.Capabilities()) })
	group.GET("/documents/:document_id/download", a.download)
	group.GET("/documents/:document_id/original", a.original)
}
func (a *DocumentWorkspaceAPI) download(c echo.Context) error {
	noCache(c)
	current, ok := CurrentAccount(c)
	if !ok {
		return writeFailure(c, 401, "unauthorized", "请登录")
	}
	data, name, err := a.service.ExternalDownload(c.Request().Context(), current.ID, c.Param("document_id"))
	if err != nil {
		return writeDocumentError(c, err)
	}
	c.Response().Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	c.Response().Header().Set("X-Content-Type-Options", "nosniff")
	return c.Blob(200, "application/octet-stream", data)
}
func noCache(c echo.Context) {
	c.Response().Header().Set("Cache-Control", "no-store")
	c.Response().Header().Set("Referrer-Policy", "no-referrer")
}
func (a *DocumentWorkspaceAPI) externalSession(c echo.Context) error {
	noCache(c)
	current, ok := CurrentAccountSession(c)
	if !ok {
		return writeFailure(c, 401, "unauthorized", "请登录")
	}
	var seed document.ExternalSeed
	if err := decodeStrictJSON(c, &seed); err != nil {
		return writeFailure(c, 400, "invalid_request", "请求格式错误")
	}
	result, err := a.service.ExternalSession(c.Request().Context(), current.Account.ID, current.ID, c.Param("document_id"), seed)
	if err != nil {
		return writeDocumentError(c, err)
	}
	return writeSuccess(c, 200, result)
}

func (a *DocumentWorkspaceAPI) externalSource(c echo.Context) error {
	noCache(c)
	current, ok := CurrentAccountSession(c)
	if !ok {
		return writeFailure(c, 401, "unauthorized", "请登录")
	}
	result, err := a.service.ExternalSourceSnapshot(c.Request().Context(), current.Account.ID, current.ID, c.Param("document_id"))
	if err != nil {
		return writeDocumentError(c, err)
	}
	return writeSuccess(c, 200, result)
}

func (a *DocumentWorkspaceAPI) rebindNativeRich(c echo.Context) error {
	noCache(c)
	current, ok := CurrentAccountSession(c)
	if !ok {
		return writeFailure(c, 401, "unauthorized", "请登录")
	}
	var command document.RichRebindCommand
	if err := decodeStrictJSON(c, &command); err != nil {
		return writeFailure(c, 400, "invalid_request", "请求格式错误")
	}
	result, err := a.service.RebindNativeRich(c.Request().Context(), current.Account.ID, current.ID, c.Param("document_id"), command)
	if err != nil {
		return writeDocumentError(c, err)
	}
	return writeSuccess(c, 200, result)
}
func (a *DocumentWorkspaceAPI) original(c echo.Context) error {
	noCache(c)
	user, ok := CurrentAccount(c)
	if !ok {
		return c.NoContent(401)
	}
	data, name, err := a.service.DownloadOriginal(c.Request().Context(), user.ID, c.Param("document_id"))
	if err != nil {
		return writeDocumentError(c, err)
	}
	c.Response().Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": name}))
	c.Response().Header().Set("X-Content-Type-Options", "nosniff")
	return c.Blob(200, "application/octet-stream", data)
}
