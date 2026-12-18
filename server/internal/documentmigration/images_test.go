package documentmigration

import (
	"bytes"
	"context"
	"encoding/base64"
	"io"
	"testing"
)

type imageReader struct{ data []byte }

func (r imageReader) GetTemporary(context.Context, string) (io.ReadCloser, error) {
	return io.NopCloser(bytes.NewReader(r.data)), nil
}
func TestHydrateOnlyReferencedImageAndValidateBytes(t *testing.T) {
	db := database(t)
	if err := db.Exec(`CREATE TABLE temporary_files(id text,object_key text,size_bytes integer,created_at datetime,expires_at datetime)`).Error; err != nil {
		t.Fatal(err)
	}
	data, _ := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf1sAAAAASUVORK5CYII=")
	id := "10000000-0000-4000-8000-000000000099"
	db.Exec(`INSERT INTO temporary_files(id,object_key,size_bytes)VALUES(?,?,?)`, id, "temporary/image", len(data))
	source := Source{}
	if err := HydrateImages(context.Background(), db, imageReader{data}, &source, []string{id}); err != nil {
		t.Fatal(err)
	}
	if len(source.Assets) != 1 || source.Assets[id].MIME != "image/png" || source.Assets[id].SHA != sum(data) {
		t.Fatal("image not retained")
	}
	if err := HydrateImages(context.Background(), db, imageReader{[]byte("bad")}, &source, []string{id}); err == nil {
		t.Fatal("truncated image accepted")
	}
	if err := HydrateImages(context.Background(), db, imageReader{data}, &source, []string{"not-uuid"}); err == nil {
		t.Fatal("invalid image reference accepted")
	}
}
