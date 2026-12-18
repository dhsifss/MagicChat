package documentmigration

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	_ "golang.org/x/image/webp"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	"image/png"
	"io"
	"net/http"

	"app/internal/store"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

type Image struct {
	MIME    string `json:"mime"`
	Data    []byte `json:"data"`
	SHA     string `json:"sha256"`
	Warning string `json:"warning,omitempty"`
}
type TemporaryReader interface {
	GetTemporary(context.Context, string) (io.ReadCloser, error)
}

// HydrateImages only retrieves IDs extracted from the frozen source trees. It
// never fetches arbitrary network URLs found in user-controlled document text.
func HydrateImages(ctx context.Context, tx *gorm.DB, reader TemporaryReader, source *Source, ids []string) error {
	source.Assets = map[string]Image{}
	if len(ids) > 10000 {
		return errors.New("too many document images")
	}
	seen := map[string]bool{}
	for _, id := range ids {
		parsed, err := uuid.Parse(id)
		if err != nil || parsed.String() != id {
			return errors.New("invalid source image ID")
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		var file store.TemporaryFile
		if err := tx.First(&file, "id = ?", id).Error; err != nil {
			return fmt.Errorf("missing source image %s", id)
		}
		if file.SizeBytes <= 0 || file.SizeBytes > 10<<20 {
			return fmt.Errorf("invalid source image size %s", id)
		}
		stream, err := reader.GetTemporary(ctx, file.ObjectKey)
		if err != nil {
			return fmt.Errorf("read source image %s", id)
		}
		data, readErr := io.ReadAll(io.LimitReader(stream, (10<<20)+1))
		stream.Close()
		if readErr != nil || int64(len(data)) != file.SizeBytes {
			return fmt.Errorf("source image size mismatch %s", id)
		}
		mime := http.DetectContentType(data)
		switch mime {
		case "image/png", "image/jpeg", "image/gif", "image/webp", "image/avif":
		default:
			return fmt.Errorf("unsupported image content %s", id)
		}
		originalMIME := mime
		if mime != "image/png" && mime != "image/jpeg" {
			cfg, _, err := image.DecodeConfig(bytes.NewReader(data))
			if err != nil || cfg.Width < 1 || cfg.Height < 1 || int64(cfg.Width)*int64(cfg.Height) > 40000000 {
				return fmt.Errorf("unsupported image decoding %s", id)
			}
			decoded, _, err := image.Decode(bytes.NewReader(data))
			if err != nil {
				return fmt.Errorf("cannot decode source image %s", id)
			}
			var encoded bytes.Buffer
			if err := png.Encode(&encoded, decoded); err != nil {
				return err
			}
			data = encoded.Bytes()
			mime = "image/png"
		}
		asset := Image{MIME: mime, Data: data, SHA: sum(data)}
		if originalMIME == "image/gif" {
			asset.Warning = "animated_image_first_frame_only"
		}
		source.Assets[id] = asset
	}
	return nil
}
