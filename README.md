# pdf-to-cbz

Converts every PDF in a folder (subfolders included) into a `.cbz` comic archive of JPEG pages.

## Run

Copy `.env.example` to `.env` (gitignored) and set your folders:

- `PDF_IN` - folder with the PDFs (mounted read-only); subfolders are searched too
- `CBZ_OUT` - folder the `.cbz` files are written to, mirroring the subfolders of `PDF_IN` (can be the same as `PDF_IN`)
- `CONCURRENCY` - optional, number of pages rendered at once (default: one per CPU)

Then:

```
docker compose run --build --rm converter
```

Values in your shell override `.env` for a single run (PowerShell):

```
$env:PDF_IN = "D:\comics\pdf"; docker compose run --rm converter
```

Rebuild after changing the code: `docker compose build`.

Without compose:

```
docker build -t pdf-converter .
docker run --rm -v "<PDF_IN>:/inPdfs:ro" -v "<CBZ_OUT>:/outCbz" pdf-converter node dist/convertFolderOfPdfs.js /inPdfs /outCbz
```

## What it does

For each PDF, pages are rendered to JPEG with Poppler's `pdftoppm` in a temporary folder inside the container,
stored (uncompressed; JPEGs don't shrink further) into `<name>.cbz` next to where the PDF sits in the folder tree,
and the temporary folder is removed.

- **Fast.** One `pdftoppm` process per CPU, each rendering a run of consecutive pages, so the PDF is parsed
  once per run, not once per page. Pages are rendered straight at their final size (no render-then-resize),
  and all temporary files stay inside the container, not on the (slow) mounted Windows folders.
- **Aspect ratio is preserved.** Pages are scaled proportionally so both sides are at least 1200x1600, never
  stretched: whichever side needs the larger scale is set to its minimum and the other follows the page's
  shape. Every output image is checked against its source page (the crop box, as PDF viewers show it); if the
  ratio is off by more than 0.5% (plus a pixel of rounding per side, which matters on very thin pages like
  spines) that page is skipped.
- **Bad pages are skipped, not fatal.** A page that fails to render is retried on its own once; if it still
  fails (or fails the ratio check) it is logged (`Page 7/120 SKIPPED ...`), left out of the CBZ, and the rest
  of the PDF carries on. The per-PDF summary lists the skipped page numbers. Only if every page fails is no
  CBZ written.
- **Safe to re-run.** A PDF whose `.cbz` already exists is skipped. A CBZ is written as `.cbz.part` and only
  renamed when complete, so an interrupted run never leaves a half-written CBZ behind.
- **Live progress.** Each page is logged as it finishes (`Page 5/6 done ...`). Pages render in parallel, so they
  finish out of order; the `done/total` counter is the reliable progress number.
- Pages are named `page-001.jpg`, `page-002.jpg`, ... (zero-padded, so they sort correctly in any reader).

The sizing, quality and concurrency settings are constants at the top of `convertFolderOfPdfs.ts`.

## Development

TypeScript, compiled with `tsc` to `dist/` (the Dockerfile does this during the image build).
Running outside Docker needs `pdfinfo` and `pdftoppm` (poppler-utils) on the PATH.

```
npm install
npm run build
```
