# Vendored pdf.js — provenance and license

## What is in this directory

Minimal, self-contained copy of the PDF.js distribution used by
`humanities-kb/lib/pdf-text.mjs` for PDF text-layer extraction.

| path | files | bytes | why |
|---|---:|---:|---|
| `legacy/build/pdf.mjs` | 1 | 801,811 | main ESM API (legacy build = Node-compatible) |
| `legacy/build/pdf.worker.mjs` | 1 | 2,346,450 | fake-worker module loaded via `import()` under Node |
| `cmaps/` | 169 | 1,167,747 | predefined CMaps for CID-keyed CJK fonts (`UniGB-UCS2-H`, `UniCNS-*`, `UniJIS-*`, …); without these, many Chinese/Japanese PDFs fail or garble |
| `standard_fonts/` | 16 | 780,306 | metrics/font programs for the standard 14 fonts (PDFs that rely on `Helvetica` etc. without embedding); also contains `LICENSE_FOXIT` and `LICENSE_LIBERATION` |
| `LICENSE` | 1 | 10,174 | upstream Apache-2.0 license text |

Total: 188 files, 5,106,488 bytes (counted without this `PROVENANCE.md`, which was written by us).

Not copied: `build/` (browser build), `web/` (viewer), `types/`,
`image_decoders/`, source maps, `node_modules/`. They are not needed for text
extraction.

## Where it came from

- Package: **`pdfjs-dist@4.10.38`** (`package.json` version field, checked)
- Source location on this machine (read-only):
  `C:\Users\lenovo\.dsh\profiles\desktop\node_modules\pdfjs-dist`
  (an existing dependency of the DSH desktop profile; no network access was used)
- Upstream project: PDF.js, Mozilla / pdf.js contributors
  <https://github.com/mozilla/pdf.js>
- License: **Apache-2.0** — `LICENSE` copied verbatim.
  The distributed npm package contains **no `NOTICE` file** (checked); there is
  therefore no NOTICE to preserve. The two font licenses shipped inside
  `standard_fonts/` (`LICENSE_FOXIT`, `LICENSE_LIBERATION`) are copied along with
  the font files.
- Copied: **2026-11-25** (Asia/Shanghai), by the `pdf-layer` agent task.

## No modifications

Every copied file is **byte-identical** to the source package. Verified by
comparing SHA-256 of all 188 files after copying:

```
total: 188  identical: 188  different: 0  extra: 0
```

Key file hashes (SHA-256):

```
legacy/build/pdf.mjs        081d3b6f426d38a8029766f8839f505e9cbf2c81a71d62c26eada142e6c21ae4
legacy/build/pdf.worker.mjs 5e9f76bd5e65fbd1602b29fc50e50490aeeacd34a715b2282b73f7e8029242e0
LICENSE                     0d542e0c8804e39aa7f37eb00da5a762149dc682d7829451287e11b938e94594
```

To re-verify on this machine:

```powershell
Get-FileHash "C:\Users\lenovo\Documents\deepseek-harness\default-workspace\humanities-kb\vendor\pdfjs\legacy\build\pdf.mjs" -Algorithm SHA256
```

## Runtime notes

- `lib/pdf-text.mjs` imports `legacy/build/pdf.mjs` through an absolute
  `file://` URL derived from its own location and sets
  `GlobalWorkerOptions.workerSrc` to the `file://` URL of
  `legacy/build/pdf.worker.mjs`. Under Node the legacy build disables
  `worker_threads` and loads that worker module in the main thread via
  `import()`, so the URL must be a `file://` URL (a bare path fails).
- `cMapUrl` / `standardFontDataUrl` are passed to pdf.js as plain absolute
  filesystem paths (the Node `NodeCMapReaderFactory` reads them with
  `fs.promises.readFile`), with a trailing separator.
- PDF.js optionally `require()`s `@napi-rs/canvas` for rendering. It is absent,
  and pdf.js only prints warnings at import time (`Cannot load
  "@napi-rs/canvas"`, `Cannot polyfill DOMMatrix/ImageData/Path2D`). Text
  extraction does not use any of it, so no native module is required.
- Resolution does not reach `~/.dsh/profiles/desktop/node_modules`: all imports
  are absolute file URLs, and the optional `@napi-rs/canvas` lookup walks up
  from `humanities-kb/vendor/pdfjs`, where it does not exist.

## Upgrading

Replace this directory wholesale with the same subset from another
`pdfjs-dist` release, keep the package's `LICENSE`, then re-run the tests in
`humanities-kb/scripts/` and update the version, date and hashes above.
