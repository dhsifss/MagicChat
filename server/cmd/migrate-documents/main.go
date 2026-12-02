// migrate-documents inspects by default; --apply switches one explicitly named
// rich text document after collaboration drain and successful conversion.
package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	"image/png"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"app/internal/application/document"
	"app/internal/config"
	"app/internal/infrastructure/filestorage"
	"app/internal/objectstore"
	"app/internal/store"
	_ "golang.org/x/image/webp"
)

func main() {
	id := flag.String("document-id", "", "document UUID")
	apply := flag.Bool("apply", false, "freeze, back up, convert and switch the specified document")
	abort := flag.Bool("abort", false, "abort an expired migration task and restore its verified Yjs state")
	converter := flag.String("converter", "../document-server/dist/convert-cli.js", "built converter script path")
	node := flag.String("node", "node", "Node executable")
	collaboration := flag.String("collaboration-url", "http://localhost:20100", "Hocuspocus internal origin")
	flag.Parse()
	if *id == "" {
		log.Fatal("--document-id is required")
	}
	cfg, err := config.Load()
	if err != nil {
		log.Fatal(err)
	}
	db, err := store.OpenPostgres(cfg.Database.DSN)
	if err != nil {
		log.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	client, err := objectstore.New(ctx, cfg.Storage)
	if err != nil {
		log.Fatal(err)
	}
	office := document.NewOfficeService(db, cfg.MagicDoc, filestorage.NewPrivate(cfg.Storage))
	if *abort {
		if *apply {
			log.Fatal("--abort and --apply are mutually exclusive")
		}
		if err = office.AbortMigration(ctx, *id, *collaboration); err != nil {
			log.Fatal(err)
		}
		json.NewEncoder(os.Stdout).Encode(map[string]string{"document_id": *id, "state": "aborted"})
		return
	}
	resolve := func(ctx context.Context, key string) ([]byte, string, int, int, error) {
		var data []byte
		if strings.HasPrefix(key, "file:") {
			var file store.TemporaryFile
			if err := db.WithContext(ctx).First(&file, "id = ?", strings.TrimPrefix(key, "file:")).Error; err != nil {
				return nil, "", 0, 0, err
			}
			body, err := client.GetTemporaryObject(ctx, file.ObjectKey)
			if err != nil {
				return nil, "", 0, 0, err
			}
			defer body.Close()
			data, err = io.ReadAll(io.LimitReader(body, 10<<20+1))
			if err != nil {
				return nil, "", 0, 0, err
			}
		} else {
			u, err := url.Parse(strings.TrimPrefix(key, "url:"))
			if err != nil || u.User != nil || (u.Scheme != "https" && u.Scheme != "http") {
				return nil, "", 0, 0, fmt.Errorf("invalid external image URL")
			}
			transport := &http.Transport{DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
				host, port, err := net.SplitHostPort(address)
				if err != nil {
					return nil, err
				}
				ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
				if err != nil {
					return nil, err
				}
				for _, ip := range ips {
					if !ip.IP.IsGlobalUnicast() || ip.IP.IsPrivate() || ip.IP.IsLoopback() || ip.IP.IsLinkLocalUnicast() {
						return nil, fmt.Errorf("external image targets a private address")
					}
				}
				if len(ips) == 0 {
					return nil, fmt.Errorf("image host has no address")
				}
				return (&net.Dialer{Timeout: 10 * time.Second}).DialContext(ctx, network, net.JoinHostPort(ips[0].IP.String(), port))
			}}
			httpClient := &http.Client{Timeout: 20 * time.Second, Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
			req, _ := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
			response, err := httpClient.Do(req)
			if err != nil {
				return nil, "", 0, 0, err
			}
			defer response.Body.Close()
			if response.StatusCode != 200 {
				return nil, "", 0, 0, fmt.Errorf("image download status %d", response.StatusCode)
			}
			data, err = io.ReadAll(io.LimitReader(response.Body, 10<<20+1))
			if err != nil {
				return nil, "", 0, 0, err
			}
		}
		if len(data) > 10<<20 {
			return nil, "", 0, 0, fmt.Errorf("image exceeds 10 MiB")
		}
		info, kind, err := image.DecodeConfig(bytes.NewReader(data))
		if err != nil {
			return nil, "", 0, 0, fmt.Errorf("unsupported image: %w", err)
		}
		if int64(info.Width)*int64(info.Height) > 40_000_000 {
			return nil, "", 0, 0, fmt.Errorf("image pixel limit exceeded")
		}
		// Preserve the original before producing a compatible Office image.
		// The private copy survives the temporary upload's expiry policy.
		hash := sha256.Sum256(data)
		originalKey := "documents/" + *id + "/migration-originals/" + hex.EncodeToString(hash[:]) + "." + kind
		if err = client.PutPrivateObject(ctx, originalKey, data); err != nil {
			return nil, "", 0, 0, err
		}
		if kind == "jpeg" {
			kind = "jpg"
		}
		if kind == "jpg" || kind == "png" || kind == "gif" {
			return data, kind, info.Width, info.Height, nil
		}
		img, _, err := image.Decode(bytes.NewReader(data))
		if err != nil {
			return nil, "", 0, 0, err
		}
		var encoded bytes.Buffer
		if err = png.Encode(&encoded, img); err != nil {
			return nil, "", 0, 0, err
		}
		return encoded.Bytes(), "png", info.Width, info.Height, nil
	}
	result, err := office.Migrate(ctx, document.MigrationOptions{DocumentID: *id, Apply: *apply, NodeBinary: *node, ConverterPath: *converter, CollaborationURL: *collaboration, ResolveImage: resolve})
	if err != nil {
		log.Fatal(err)
	}
	if err = json.NewEncoder(os.Stdout).Encode(result); err != nil {
		log.Fatal(err)
	}
}
