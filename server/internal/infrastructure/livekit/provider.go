package livekit

import (
	"app/internal/application/rtc"
	"app/internal/config"
	"context"
	"errors"
	"github.com/livekit/protocol/auth"
	lk "github.com/livekit/protocol/livekit"
	lksdk "github.com/livekit/server-sdk-go/v2"
	"github.com/twitchtv/twirp"
	"time"
)

type Provider struct {
	client      *lksdk.RoomServiceClient
	key, secret string
	verifyKeys  map[string]string
}

func New(c config.RTCConfig) *Provider {
	return &Provider{client: lksdk.NewRoomServiceClient(c.InternalURL, c.APIKey, c.APISecret), key: c.APIKey, secret: c.APISecret, verifyKeys: c.LiveKitKeys()}
}
func (p *Provider) Create(ctx context.Context, name string, limit int) (string, error) {
	r, e := p.client.CreateRoom(ctx, &lk.CreateRoomRequest{Name: name, EmptyTimeout: 360, DepartureTimeout: 360, MaxParticipants: uint32(limit), Metadata: `{"managed_by":"magicchat"}`})
	if e != nil {
		return "", e
	}
	return r.Sid, nil
}
func (p *Provider) Inspect(ctx context.Context, name string) (rtc.RemoteRoom, error) {
	rooms, e := p.client.ListRooms(ctx, &lk.ListRoomsRequest{Names: []string{name}})
	if e != nil {
		return rtc.RemoteRoom{}, e
	}
	if len(rooms.Rooms) == 0 {
		return rtc.RemoteRoom{}, rtc.ErrRoomMissing
	}
	members, e := p.client.ListParticipants(ctx, &lk.ListParticipantsRequest{Room: name})
	if e != nil {
		return rtc.RemoteRoom{}, e
	}
	result := rtc.RemoteRoom{SID: rooms.Rooms[0].Sid}
	for _, m := range members.Participants {
		policy := rtc.MediaPolicy{Sources: []string{}}
		if m.Permission != nil {
			policy.CanSubscribe = m.Permission.CanSubscribe
			policy.CanPublish = m.Permission.CanPublish
			policy.CanPublishData = m.Permission.CanPublishData
			if m.Permission.CanPublish {
				for _, s := range m.Permission.CanPublishSources {
					policy.Sources = append(policy.Sources, sourceName(s))
				}
			}
		}
		sources := []string{}
		for _, track := range m.Tracks {
			sources = append(sources, sourceName(track.Source))
		}
		result.Participants = append(result.Participants, rtc.RemoteParticipant{Identity: m.Identity, SID: m.Sid, Active: m.State == lk.ParticipantInfo_ACTIVE, Policy: policy, PublishedSources: sources})
	}
	return result, nil
}
func missing(e error) error {
	if t, ok := e.(twirp.Error); ok && t.Code() == twirp.NotFound {
		return nil
	}
	return e
}
func (p *Provider) Delete(ctx context.Context, name string) error {
	_, e := p.client.DeleteRoom(ctx, &lk.DeleteRoomRequest{Room: name})
	return missing(e)
}
func (p *Provider) Remove(ctx context.Context, name, id string) error {
	_, e := p.client.RemoveParticipant(ctx, &lk.RoomParticipantIdentity{Room: name, Identity: id})
	return missing(e)
}
func (p *Provider) Update(ctx context.Context, name, id string, policy rtc.MediaPolicy) error {
	sources := []lk.TrackSource{}
	for _, s := range policy.Sources {
		sources = append(sources, source(s))
	}
	member, e := p.client.UpdateParticipant(ctx, &lk.UpdateParticipantRequest{Room: name, Identity: id, Permission: &lk.ParticipantPermission{CanSubscribe: policy.CanSubscribe, CanPublish: len(sources) > 0, CanPublishData: false, CanPublishSources: sources}})
	if e != nil {
		return e
	}
	// Permission metadata alone does not prove revoked tracks were unpublished.
	// An uncertain update retains its operation marker; reconciliation retires
	// the old identity before permitting a replacement.
	if member == nil || member.Identity != id {
		return errors.New("RTC permission update identity mismatch")
	}
	published := []string{}
	for _, track := range member.Tracks {
		published = append(published, sourceName(track.Source))
	}
	if !rtc.AllowedPublishedSources(policy, published) {
		return errors.New("RTC revoked sources remain published")
	}
	return nil
}
func (p *Provider) Token(room, id string, expires time.Time) (string, error) {
	no := false
	return auth.NewAccessToken(p.key, p.secret).SetIdentity(id).SetValidFor(time.Until(expires)).SetVideoGrant(&auth.VideoGrant{RoomJoin: true, Room: room, CanSubscribe: &no, CanPublish: &no, CanPublishData: &no}).ToJWT()
}
func (p *Provider) Verify(token string) (string, string, error) {
	verifier, e := auth.ParseAPIToken(token)
	if e != nil {
		return "", "", e
	}
	secret, known := p.verifyKeys[verifier.APIKey()]
	if !known || secret == "" {
		return "", "", rtc.ErrRoomMissing
	}
	claims, grants, e := verifier.Verify(secret)
	if e != nil {
		return "", "", e
	}
	if claims.ExpiresAt == nil || !claims.ExpiresAt.Time.After(time.Now()) {
		return "", "", rtc.ErrRoomMissing
	}
	if grants.Video == nil || !grants.Video.RoomJoin || grants.Video.RoomAdmin || grants.Video.RoomCreate || grants.Video.RoomList {
		return "", "", rtc.ErrRoomMissing
	}
	return grants.Identity, grants.Video.Room, nil
}
func source(name string) lk.TrackSource {
	switch name {
	case "microphone":
		return lk.TrackSource_MICROPHONE
	case "camera":
		return lk.TrackSource_CAMERA
	case "screen_share":
		return lk.TrackSource_SCREEN_SHARE
	default:
		return lk.TrackSource_SCREEN_SHARE_AUDIO
	}
}
func sourceName(s lk.TrackSource) string {
	switch s {
	case lk.TrackSource_MICROPHONE:
		return "microphone"
	case lk.TrackSource_CAMERA:
		return "camera"
	case lk.TrackSource_SCREEN_SHARE:
		return "screen_share"
	case lk.TrackSource_SCREEN_SHARE_AUDIO:
		return "screen_share_audio"
	default:
		return "unknown"
	}
}
