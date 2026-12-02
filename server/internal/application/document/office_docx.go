package document

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"io"
	"strings"
	"unicode"
)

func blankDOCX() []byte {
	var b bytes.Buffer
	w := zip.NewWriter(&b)
	parts := map[string]string{
		"[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`,
		"_rels/.rels":         `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
		"word/document.xml":   `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p/><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`,
	}
	for name, data := range parts {
		part, _ := w.Create(name)
		_, _ = io.WriteString(part, data)
	}
	_ = w.Close()
	return b.Bytes()
}

func validateConvertedText(data, report []byte) error {
	var expected struct {
		Text   string   `json:"text"`
		Images []string `json:"images"`
	}
	if err := json.Unmarshal(report, &expected); err != nil {
		return err
	}
	r, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return err
	}
	var actual strings.Builder
	for _, f := range r.File {
		if f.Name != "word/document.xml" {
			continue
		}
		body, err := f.Open()
		if err != nil {
			return err
		}
		decoder := xml.NewDecoder(body)
		for {
			token, e := decoder.Token()
			if e == io.EOF {
				break
			}
			if e != nil {
				body.Close()
				return e
			}
			if start, ok := token.(xml.StartElement); ok && start.Name.Local == "t" {
				var text string
				if e = decoder.DecodeElement(&text, &start); e != nil {
					body.Close()
					return e
				}
				actual.WriteString(text)
			}
		}
		body.Close()
	}
	normalize := func(value string) string {
		return strings.Map(func(r rune) rune {
			if unicode.IsSpace(r) {
				return -1
			}
			return r
		}, value)
	}
	if normalize(actual.String()) != normalize(expected.Text) {
		return fmt.Errorf("converted DOCX text does not match source report")
	}
	return nil
}

func ValidateDOCX(data []byte) error {
	r, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return fmt.Errorf("invalid DOCX ZIP: %w", err)
	}
	if len(r.File) > 2000 {
		return fmt.Errorf("DOCX has too many entries")
	}
	var total uint64
	found := map[string]bool{}
	for _, f := range r.File {
		if f.Flags&1 != 0 || strings.HasPrefix(f.Name, "/") || strings.Contains(f.Name, "..") {
			return fmt.Errorf("invalid DOCX entry")
		}
		total += f.UncompressedSize64
		if total > 200<<20 || f.UncompressedSize64 > 100<<20 {
			return fmt.Errorf("DOCX uncompressed size exceeds limit")
		}
		if found[f.Name] {
			return fmt.Errorf("duplicate DOCX entry")
		}
		found[f.Name] = true
		body, e := f.Open()
		if e != nil {
			return e
		}
		_, e = io.Copy(io.Discard, io.LimitReader(body, 100<<20+1))
		_ = body.Close()
		if e != nil {
			return e
		}
	}
	if !found["[Content_Types].xml"] || !found["word/document.xml"] || !found["_rels/.rels"] {
		return fmt.Errorf("DOCX is missing required parts")
	}
	return nil
}
