// Converts every PDF in a folder (subfolders included) to a .cbz of JPEG pages. Usage and details: see README.md

import fs from "fs";
import os from "os";
import path from "path";
import { execFile, spawn, spawnSync } from "child_process";
import { promisify } from "util";
import archiver from "archiver";

type Size = { width: number; height: number };
type PdfPage = Size & { page: number }; // size as displayed, in points (crop box, rotation applied)

// Pages are scaled proportionally so BOTH dimensions end up at least this size
// (never stretched: a 2:3 page stays 2:3, a landscape spread stays wide).
const MIN_WIDTH = 1200;
const MIN_HEIGHT = 1600;
const JPEG_QUALITY = 80;
// pdftoppm processes running at once, each rendering a run of pages. Default: one per CPU.
const CONCURRENCY = Number(process.env.CONCURRENCY) || os.availableParallelism();
const ASPECT_TOLERANCE = 0.005; // max relative aspect-ratio error (0.5%) vs. the source page

const execFileAsync = promisify(execFile);

// 1) Parse CLI arguments
const [,, inputFolder, baseOutputDir] = process.argv;

if (!inputFolder || !baseOutputDir) {
  console.error("\nUsage: node dist/convertFolderOfPdfs.js <INPUT_PDF_FOLDER> <OUTPUT_FOLDER>\n");
  process.exit(1);
}

if (!fs.existsSync(inputFolder)) {
  console.error(`\n❌ The input folder does not exist: ${inputFolder}\n`);
  process.exit(1);
}

for (const tool of ["pdfinfo", "pdftoppm"]) {
  if (spawnSync(tool, ["-v"]).error) {
    console.error(`\n❌ ${tool} not found. Install poppler-utils (the Docker image includes it).\n`);
    process.exit(1);
  }
}

// 2) Gather all PDF files, subfolders included (paths relative to the input folder)
const pdfFiles = findPdfs(inputFolder);

if (pdfFiles.length === 0) {
  console.log(`\nNo PDF files found in folder: ${inputFolder}\n`);
  process.exit(0);
}

console.log(`\nFound ${pdfFiles.length} PDF(s) in "${inputFolder}"`);
console.log(`Output folder: "${baseOutputDir}"`);
console.log(`Rendering with up to ${CONCURRENCY} processes at once`);

// 3) Convert the PDFs one after another (each one uses all CPUs)
(async function processPdfs() {
  let failed = 0;
  for (const [i, relPath] of pdfFiles.entries()) {
    const cbzPath = path.join(baseOutputDir, relPath.replace(/\.pdf$/i, ".cbz"));
    console.log(`\n--- [${i + 1}/${pdfFiles.length}] Starting PDF: "${relPath}" ---`);
    if (fs.existsSync(cbzPath)) {
      console.log(`  → CBZ already exists, skipping: ${cbzPath}`);
      continue;
    }
    try {
      await convertPdfToCbz(path.join(inputFolder, relPath), cbzPath);
      console.log(`--- Finished PDF: "${relPath}" ---`);
    } catch (err) {
      failed++;
      console.error(`\n❌ ERROR processing PDF "${relPath}":`, err instanceof Error ? err.message : err, "\n");
    }
  }
  if (failed > 0) {
    console.log(`\n⚠ Done, but ${failed} PDF(s) failed.\n`);
    process.exitCode = 1;
  } else {
    console.log("\n✅ All PDFs processed.\n");
  }
})();

/**
 * Returns the paths (relative to root) of all PDFs under root, in name order.
 */
function findPdfs(root: string, relDir = ""): string[] {
  const entries = fs.readdirSync(path.join(root, relDir), { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  const found: string[] = [];
  for (const entry of entries) {
    const relPath = path.join(relDir, entry.name);
    if (entry.isDirectory()) found.push(...findPdfs(root, relPath));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith(".pdf")) found.push(relPath);
  }
  return found;
}

/**
 * Renders a single PDF to JPEG pages in a temporary folder, then zips them to a .cbz file.
 */
async function convertPdfToCbz(pdfFilePath: string, cbzFilePath: string): Promise<void> {
  const started = Date.now();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-to-cbz-"));
  const partialCbz = `${cbzFilePath}.part`;
  try {
    // Work on a local copy: many processes reading one file through a Docker bind mount is slow
    const localPdf = path.join(workDir, "source.pdf");
    fs.copyFileSync(pdfFilePath, localPdf);
    const pagesDir = path.join(workDir, "pages");
    fs.mkdirSync(pagesDir);

    const sourcePages = await readPageSizes(localPdf);
    console.log(`  → ${sourcePages.length} pages to convert`);

    const skipped = await convertPages(localPdf, sourcePages, pagesDir);
    const converted = sourcePages.length - skipped.length;
    if (converted === 0) {
      throw new Error(`All ${sourcePages.length} pages failed; no CBZ created`);
    }
    if (skipped.length > 0) {
      console.warn(`  ⚠ Converted ${converted}/${sourcePages.length} pages; skipped: ${skipped.join(", ")}`);
    } else {
      console.log(`  → Converted ${converted} pages.`);
    }

    // Written under a temporary name, so a CBZ with the real name is always complete
    fs.mkdirSync(path.dirname(cbzFilePath), { recursive: true });
    await zipFolder(pagesDir, partialCbz);
    fs.renameSync(partialCbz, cbzFilePath);
    console.log(`  → CBZ created in ${((Date.now() - started) / 1000).toFixed(1)}s: ${cbzFilePath}`);
  } finally {
    fs.rmSync(partialCbz, { force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * Returns the displayed size of every page of the PDF (page is 1-based), read with pdfinfo:
 * the crop box (what PDF viewers show), with width and height swapped for pages rotated 90/270.
 */
async function readPageSizes(pdfFilePath: string): Promise<PdfPage[]> {
  const opts = { maxBuffer: 64 * 1024 * 1024 };
  const { stdout: info } = await execFileAsync("pdfinfo", [pdfFilePath], opts);
  const total = Number(/^Pages:\s+(\d+)/m.exec(info)?.[1]);
  if (!(total > 0)) throw new Error("Could not read the page count from the PDF");

  const { stdout } = await execFileAsync("pdfinfo", ["-box", "-f", "1", "-l", String(total), pdfFilePath], opts);
  const rotation = new Map<number, number>();
  for (const m of stdout.matchAll(/^Page\s+(\d+)\s+rot:\s+(-?\d+)/gm)) {
    rotation.set(Number(m[1]), ((Number(m[2]) % 360) + 360) % 360);
  }
  const pages: PdfPage[] = [];
  for (const m of stdout.matchAll(/^Page\s+(\d+)\s+CropBox:\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)/gm)) {
    const page = Number(m[1]);
    let width = Math.abs(Number(m[4]) - Number(m[2]));
    let height = Math.abs(Number(m[5]) - Number(m[3]));
    const rot = rotation.get(page) ?? 0;
    if (rot === 90 || rot === 270) [width, height] = [height, width];
    pages.push({ page, width, height });
  }
  if (pages.length !== total || pages.some(p => !(p.width > 0 && p.height > 0))) {
    throw new Error(`Could not read page sizes from the PDF (got ${pages.length} of ${total})`);
  }
  return pages;
}

/**
 * A page reaches the minimum size either by its width or by its height being scaled to the
 * minimum (whichever needs the larger scale); pdftoppm then sets the other side by aspect ratio.
 */
function fitsByWidth(p: Size): boolean {
  return MIN_WIDTH / p.width >= MIN_HEIGHT / p.height;
}

/**
 * Renders all pages with pdftoppm, CONCURRENCY processes at once, each rendering a run of
 * consecutive pages (starting a process per page re-reads the PDF every time).
 * Every page is logged the moment it finishes and its aspect ratio verified against the
 * source page. A page that fails is retried on its own once; a page that still fails, or
 * has the wrong aspect ratio, is logged, its output file removed, and skipped.
 * Returns the numbers of the skipped pages, in page order.
 */
async function convertPages(pdfFilePath: string, sourcePages: PdfPage[], pagesDir: string): Promise<number[]> {
  const total = sourcePages.length;
  const started = Date.now();
  const byNumber = new Map(sourcePages.map(p => [p.page, p]));
  const skipped: number[] = [];
  let done = 0;

  function skip(page: number, reason: string): void {
    done++;
    skipped.push(page);
    console.warn(`  ⚠ Page ${page}/${total} SKIPPED (${done}/${total} complete): ${reason}`);
  }

  function pageRendered(page: number, file: string): void {
    const src = byNumber.get(page)!;
    try {
      const out = jpegSize(file);
      checkAspectRatio(src, out);
      done++;
      const secs = ((Date.now() - started) / 1000).toFixed(1);
      console.log(
        `  → Page ${page}/${total} done (${done}/${total} complete, ${secs}s) ` +
        `${Math.round(src.width)}x${Math.round(src.height)} -> ${out.width}x${out.height}`
      );
    } catch (err) {
      fs.rmSync(file, { force: true }); // don't let a broken or stretched image end up in the CBZ
      skip(page, err instanceof Error ? err.message : String(err));
    }
  }

  async function renderRun(run: PdfPage[]): Promise<void> {
    const reported = new Set<number>();
    const errors = await pdftoppm(pdfFilePath, run, pagesDir, (page, file) => {
      if (!byNumber.has(page) || reported.has(page)) return;
      reported.add(page);
      pageRendered(page, file);
    });
    const missing = run.filter(p => !reported.has(p.page));
    if (missing.length === 0) return;
    if (run.length === 1) return skip(run[0].page, errors || "pdftoppm produced no image");
    for (const p of missing) await renderRun([p]); // retry each failed page on its own
  }

  // Split into runs of consecutive pages that scale the same way, small enough to keep
  // every process busy until the end
  const maxRun = Math.max(1, Math.ceil(total / (CONCURRENCY * 4)));
  const runs: PdfPage[][] = [];
  for (const p of sourcePages) {
    const run = runs.at(-1);
    const last = run?.at(-1);
    if (run && last && run.length < maxRun && last.page === p.page - 1 && fitsByWidth(last) === fitsByWidth(p)) {
      run.push(p);
    } else {
      runs.push([p]);
    }
  }

  let next = 0;
  async function worker(): Promise<void> {
    while (next < runs.length) await renderRun(runs[next++]);
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, runs.length) }, worker));
  return skipped.sort((a, b) => a - b);
}

/**
 * Runs pdftoppm on a run of consecutive pages that all fit by width (or all by height), so one
 * scale option sizes each of them. Calls onPage(page, file) as each page's JPEG is written.
 * Resolves (never rejects) with pdftoppm's error output, if any.
 */
function pdftoppm(
  pdfFilePath: string,
  run: PdfPage[],
  pagesDir: string,
  onPage: (page: number, file: string) => void
): Promise<string> {
  const scale = fitsByWidth(run[0])
    ? ["-scale-to-x", String(MIN_WIDTH), "-scale-to-y", "-1"]
    : ["-scale-to-x", "-1", "-scale-to-y", String(MIN_HEIGHT)];
  const args = [
    "-f", String(run[0].page), "-l", String(run[run.length - 1].page),
    "-cropbox",                         // the page area viewers show (and pdfinfo measured)
    "-scale-dimension-before-rotation", // apply the scale to the page as displayed
    ...scale,
    "-jpeg", "-jpegopt", `quality=${JPEG_QUALITY}`,
    "-progress",                        // prints "<page> <last> <file>" as each page is written
    pdfFilePath,
    path.join(pagesDir, "page")         // files: page-001.jpg, page-002.jpg, ...
  ];
  return new Promise(resolve => {
    const child = spawn("pdftoppm", args, { stdio: ["ignore", "ignore", "pipe"] });
    let errors = "";
    let partial = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (data: string) => {
      const lines = (partial + data).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) {
        const m = /^(\d+) \d+ (.+)$/.exec(line.trim());
        if (m) onPage(Number(m[1]), m[2]);
        else if (line.trim()) errors += `${line.trim()}; `;
      }
    });
    child.on("error", err => resolve(errors + err.message));
    child.on("close", code => resolve(code ? `${errors}pdftoppm exited with code ${code}` : errors));
  });
}

/**
 * Throws if the rendered image's aspect ratio differs from the source page's by more than
 * ASPECT_TOLERANCE, plus allowance for each side being rounded to a whole pixel (which matters
 * on very thin pages like spines).
 */
function checkAspectRatio(src: Size, out: Size): void {
  const srcRatio = src.width / src.height;
  const outRatio = out.width / out.height;
  const error = Math.abs(outRatio - srcRatio) / srcRatio;
  const roundingSlack = 1 / out.width + 1 / out.height;
  if (error > ASPECT_TOLERANCE + roundingSlack) {
    throw new Error(
      `aspect ratio changed: source ${src.width.toFixed(1)}x${src.height.toFixed(1)} ` +
      `(${srcRatio.toFixed(4)}) -> output ${out.width}x${out.height} (${outRatio.toFixed(4)})`
    );
  }
}

/**
 * Returns the pixel size of a JPEG, read from its frame header.
 */
function jpegSize(file: string): Size {
  const buf = fs.readFileSync(file);
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error(`not a JPEG: ${file}`);
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) throw new Error(`corrupt JPEG: ${file}`);
    const marker = buf[i + 1];
    if (marker === 0xff) { i++; continue; } // fill byte
    // SOF0..SOF15 hold the frame size (C4, C8 and CC are other segments)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + buf.readUInt16BE(i + 2);
  }
  throw new Error(`no size found in JPEG: ${file}`);
}

/**
 * Stores the folder's files (sorted by name) uncompressed in a zip at outputZipPath.
 * JPEGs don't compress any further, so deflating them only costs time.
 */
async function zipFolder(folderPath: string, outputZipPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outputZipPath);
    const archive = archiver("zip", { store: true });

    output.on("close", () => {
      console.log(`    ZIP size: ${archive.pointer()} bytes`);
      resolve();
    });
    output.on("error", reject);
    archive.on("error", reject);

    archive.pipe(output);
    for (const name of fs.readdirSync(folderPath).sort()) {
      archive.file(path.join(folderPath, name), { name });
    }
    archive.finalize();
  });
}
