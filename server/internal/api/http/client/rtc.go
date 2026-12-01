package client

import (
	"app/internal/application/rtc"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/google/uuid"
	"github.com/labstack/echo/v4"
	"io"
	"net/http"
	"strconv"
)

type RTCAPI struct {
	service *rtc.Service
	enabled bool
}

func NewRTCAPI(s *rtc.Service, enabled bool) *RTCAPI { return &RTCAPI{s, enabled} }
func (a *RTCAPI) actor(c echo.Context) (rtc.Actor, error) {
	v, ok := CurrentAccountSession(c)
	if !ok {
		return rtc.Actor{}, echo.NewHTTPError(401)
	}
	device := c.Request().Header.Get("X-RTC-Device-ID")
	ringDevice := c.Request().Header.Get("X-RTC-Ring-Device-ID")
	if ringDevice != "" {
		parsed, err := uuid.Parse(ringDevice)
		if err != nil {
			return rtc.Actor{}, echo.NewHTTPError(400, "invalid RTC ring device")
		}
		ringDevice = parsed.String()
	}
	return rtc.Actor{UserID: v.Account.ID, LoginSessionID: v.ID, DeviceID: device, RingDeviceID: ringDevice}, nil
}
func rtcError(c echo.Context, e error) error {
	status, code := rtc.ErrorInfo(e)
	message := rtcMessage(code)
	if status == 503 || status == 429 {
		seconds := 1
		var limited *rtc.Error
		if errors.As(e, &limited) && limited.RetryAfter > 0 {
			seconds = limited.RetryAfter
		}
		c.Response().Header().Set("Retry-After", strconv.Itoa(seconds))
		if code == "rate_limited" && seconds > 1 {
			message = fmt.Sprintf("呼叫过于频繁，请在 %d 秒后重试", seconds)
		}
	}
	return writeFailure(c, status, code, message)
}
func rtcMessage(code string) string {
	switch code {
	case "request_expired":
		return "此次呼叫请求已过期，请重新发起"
	case "invalid_request_time":
		return "设备时间与服务器偏差过大，请校准时间后重试"
	case "connection_superseded":
		return "通话已由其他连接接管，请刷新状态"
	case "answered_elsewhere":
		return "已在其他设备接听"
	case "credential_unavailable":
		return "入会凭据暂不可用，请刷新状态后重试"
	case "join_expired", "recovery_expired", "phase_expired", "invitation_expired":
		return "本次连接或邀请已过期，请刷新状态"
	case "not_ready":
		return "通话正在准备，请稍后重试"
	case "internal_error":
		return "通话服务暂不可用"
	case "expected_version_required", "idempotency_conflict":
		return "操作状态已变化，请刷新后重试"
	case "uuidv7_required", "invalid_device", "invalid_intent", "invalid_request", "immutable_media_mode", "invalid_media_mode", "invalid_role", "idempotency_key_required":
		return "通话请求格式不正确"
	case "busy":
		return "对方或当前账号正在通话"
	case "cleanup_pending":
		return "上次连接正在清理，请稍后重试"
	case "meeting_exists":
		return "群内已有进行中的会议"
	case "takeover_required":
		return "当前账号已在其他设备参会，请显式接管"
	case "rate_limited":
		return "呼叫过于频繁，请稍后再试"
	case "recipient_unavailable":
		return "对方暂不接收来电"
	case "microphone_request_pending":
		return "已请求成员开启麦克风，请等待对方确认"
	case "microphone_request_expired":
		return "开麦请求已过期，请刷新会议状态"
	case "microphone_request_unavailable":
		return "当前连接或发言权限不允许响应开麦请求"
	case "capacity_reached":
		return "会议人数已满"
	case "deployment_capacity_reached":
		return "通话服务容量已满，请稍后重试"
	case "control_plane_overloaded":
		return "通话服务正在处理积压，请稍后重试"
	case "meeting_locked":
		return "会议已锁定"
	case "session_ended":
		return "通话已结束"
	case "version_conflict":
		return "状态已变化，请刷新后重试"
	case "forbidden":
		return "没有通话权限"
	case "not_found":
		return "通话不存在"
	default:
		return code
	}
}
func (a *RTCAPI) RegisterRoutes(g *echo.Group) {
	g.GET("/rtc/capabilities", func(c echo.Context) error {
		return writeSuccess(c, 200, map[string]any{"enabled": a.enabled, "available": a.service != nil, "audio_limit": 50, "video_limit": 16, "mobile_screen_share": false, "system_incoming_calls": a.service != nil, "system_incoming_call_protocol": "grant-route-v1"})
	})
	g.GET("/rtc/sessions/active", a.active)
	g.GET("/rtc/sessions/:id", a.snapshot)
	g.GET("/rtc/preferences", a.preferences)
	for _, r := range []struct{ method, path, op string }{
		{"POST", "/rtc/sessions", "create"}, {"POST", "/rtc/sessions/:id/invitations", "invite"},
		{"POST", "/rtc/invitations/:id/accept", "accept"}, {"POST", "/rtc/invitations/:id/reject", "reject"},
		{"POST", "/rtc/sessions/:id/join", "join"}, {"POST", "/rtc/sessions/:id/takeover", "takeover"},
		{"POST", "/rtc/sessions/:id/leave", "leave"}, {"POST", "/rtc/sessions/:id/end", "end"},
		{"PATCH", "/rtc/sessions/:id/participants/:userID", "participant"}, {"PATCH", "/rtc/sessions/:id", "settings"},
		{"PATCH", "/rtc/preferences", "preferences"},
		{"POST", "/rtc/sessions/:id/participants/:userID/request-microphone", "request_microphone"},
		{"POST", "/rtc/sessions/:id/microphone-request/respond", "respond_microphone"},
	} {
		g.Add(r.method, r.path, a.mutate(r.op))
	}
}
func (a *RTCAPI) check(c echo.Context) bool {
	c.Response().Header().Set("Cache-Control", "no-store")
	if a.service == nil {
		_ = writeFailure(c, 503, "rtc_disabled", "通话尚未启用")
		return false
	}
	return true
}
func (a *RTCAPI) active(c echo.Context) error {
	if !a.check(c) {
		return nil
	}
	actor, e := a.actor(c)
	if e != nil {
		return e
	}
	offset, _ := strconv.Atoi(c.QueryParam("offset"))
	if offset < 0 {
		offset = 0
	}
	v, e := a.service.Active(c.Request().Context(), actor, c.QueryParam("conversation_id"), offset)
	if e != nil {
		return rtcError(c, e)
	}
	return writeSuccess(c, 200, map[string]any{"sessions": v, "next_offset": offset + len(v)})
}
func (a *RTCAPI) snapshot(c echo.Context) error {
	if !a.check(c) {
		return nil
	}
	actor, e := a.actor(c)
	if e != nil {
		return e
	}
	v, e := a.service.Snapshot(c.Request().Context(), actor, c.Param("id"))
	if e != nil {
		return rtcError(c, e)
	}
	return writeSuccess(c, 200, v)
}
func (a *RTCAPI) preferences(c echo.Context) error {
	if !a.check(c) {
		return nil
	}
	actor, e := a.actor(c)
	if e != nil {
		return e
	}
	v, e := a.service.Preference(c.Request().Context(), actor)
	if e != nil {
		return rtcError(c, e)
	}
	return writeSuccess(c, 200, v)
}
func (a *RTCAPI) mutate(op string) echo.HandlerFunc {
	return func(c echo.Context) error {
		if !a.check(c) {
			return nil
		}
		if op == "create" && !a.enabled {
			return writeFailure(c, 503, "rtc_disabled", "当前不开放新的通话")
		}
		actor, e := a.actor(c)
		if e != nil {
			return e
		}
		var cmd rtc.Command
		decoder := json.NewDecoder(io.LimitReader(c.Request().Body, 16385))
		decoder.DisallowUnknownFields()
		if e = decoder.Decode(&cmd); e != nil && e != io.EOF {
			return writeFailure(c, http.StatusBadRequest, "invalid_request", "请求格式不正确")
		}
		var trailing any
		if e = decoder.Decode(&trailing); e != io.EOF {
			return writeFailure(c, 400, "invalid_request", "请求格式不正确")
		}
		v, e := a.service.Mutate(c.Request().Context(), actor, op, c.Param("id"), c.Param("userID"), c.Request().Header.Get("Idempotency-Key"), cmd)
		if e != nil {
			return rtcError(c, e)
		}
		return writeSuccess(c, 200, v)
	}
}
