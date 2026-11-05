// Converts every PDF in a folder to a .cbz of JPEG pages. Usage and details: see README.md

import fs from "fs";
import path from "path";
import { fromPath } from "pdf2pic";
import archiver from "archiver";
import gmLib from "gm";

const gm = gmLib.subClass({ imageMagick: false }); // same GraphicsMagick pdf2pic uses

type Convert = ReturnType<typeof fromPath>;
type PdfPage = { page: number; width: number; height: number };

// Pages are scaled proportionally so BOTH dimensions end up at least this size
// (never stretched: a 2:3 page stays 2:3, a landscape spread stays wide).
const MIN_WIDTH = 1200;
const MIN_HEIGHT = 1600;
const DENSITY = 150;            // render resolution; higher = sharper but slower
const JPEG_QUALITY = 80;
const CONCURRENCY = 4;          // pages converted at once
const ASPECT_TOLERANCE = 0.005; // max relative aspect-ratio error (0.5%) vs. the source page

// 1) Parse CLI arguments
const [,, inputFolder, baseOutputDir] = process.argv;

if (!inputFolder || !baseOutputDir) {
  console.error("\nUsage: node dist/convertFolderOfPdfs.js <INPUT_PDF_FOLDER> <OUTPUT_FOLDER>\n");
  process.exit(1);
}

// 2) Gather all PDF files from the input folder
if (!fs.existsSync(inputFolder)) {
  console.error(`\n❌ The input folder does not exist: ${inputFolder}\n`);
  process.exit(1);
}

// Make sure the output folder exists
if (!fs.existsSync(baseOutputDir)) {
  fs.mkdirSync(baseOutputDir, { recursive: true });
}

const allFiles = fs.readdirSync(inputFolder);
const pdfFiles = allFiles.filter(file => file.toLowerCase().endsWith(".pdf"));

if (pdfFiles.length === 0) {
  console.log(`\nNo PDF files found in folder: ${inputFolder}\n`);
  process.exit(0);
}

console.log(`\nFound ${pdfFiles.length} PDF(s) in "${inputFolder}"`);
console.log(`Output folder: "${baseOutputDir}"`);

// 3) Main async wrapper to process sequentially (to keep logs simple)
(async function processPdfs() {
  let index = 0;
  for (const pdfFile of pdfFiles) {
    index++;
    try {
      const pdfPath = path.join(inputFolder, pdfFile);
      console.log(`\n--- [${index}/${pdfFiles.length}] Starting PDF: "${pdfFile}" ---`);
      await convertPdfToCbz(pdfPath, baseOutputDir);
      console.log(`--- Finished PDF: "${pdfFile}" ---\n`);
    } catch (err) {
      console.error(`\n❌ ERROR processing PDF "${pdfFile}":`, err, "\n");
    }
  }
  console.log("\n✅ All PDFs processed.\n");
})();

/**
 * Converts a single PDF to a series of images in a subfolder, then zips that subfolder to a .cbz file.
 */
async function convertPdfToCbz(pdfFilePath: string, baseOutputDir: string): Promise<void> {
  const pdfName = path.basename(pdfFilePath, path.extname(pdfFilePath));
  const outputSubfolder = path.join(baseOutputDir, pdfName);

  console.log(`  → Creating subfolder: ${outputSubfolder}`);
  if (!fs.existsSync(outputSubfolder)) {
    fs.mkdirSync(outputSubfolder, { recursive: true });
  }

  console.log(`  → Reading page sizes from PDF: ${pdfFilePath}`);
  const sourcePages = await identifyPdfPages(pdfFilePath);
  console.log(`  → ${sourcePages.length} pages to convert`);

  const convert = fromPath(pdfFilePath, {
    density: DENSITY,
    saveFilename: pdfName,
    savePath: outputSubfolder,
    format: "jpg",
    quality: JPEG_QUALITY,
    // Without this pdf2pic force-resizes every page to exactly width x height
    // (GraphicsMagick "!"), stretching any page that isn't that shape.
    preserveAspectRatio: true,
    width: MIN_WIDTH,
    height: MIN_HEIGHT
  });

  // Where pdf2pic writes a page (its own naming: <saveFilename>.<page>.<format>)
  const pagePath = (page: number) => path.join(outputSubfolder, `${pdfName}.${page}.jpg`);

  const skipped = await convertPages(convert, sourcePages, pagePath);
  const converted = sourcePages.length - skipped.length;
  if (converted === 0) {
    fs.rmSync(outputSubfolder, { recursive: true, force: true });
    throw new Error(`All ${sourcePages.length} pages failed; no CBZ created`);
  }
  if (skipped.length > 0) {
    console.warn(`  ⚠ Converted ${converted}/${sourcePages.length} pages; skipped: ${skipped.join(", ")}`);
  } else {
    console.log(`  → Converted ${converted} pages.`);
  }

  // Create .cbz file named after the PDF
  const cbzFileName = `${pdfName}.cbz`;
  const cbzFilePath = path.join(baseOutputDir, cbzFileName);

  console.log(`  → Creating CBZ: ${cbzFilePath}`);
  await zipFolder(outputSubfolder, cbzFilePath);

  console.log(`  → CBZ created: ${cbzFilePath}`);

  // (Optional) Remove the unzipped images if you only need the CBZ
  console.log(`  → Removing folder: ${outputSubfolder}`);
  fs.rmSync(outputSubfolder, { recursive: true, force: true });
}

/**
 * Returns the size of every page of the PDF (page is 1-based).
 */
function identifyPdfPages(pdfFilePath: string): Promise<PdfPage[]> {
  return new Promise((resolve, reject) => {
    gm(pdfFilePath).identify("%p|%w|%h\n", (err, out) => {
      if (err) return reject(err);
      const pages = String(out)
        .split("\n")
        .filter(Boolean)
        .map(line => {
          const [page, width, height] = line.split("|").map(Number);
          return { page, width, height } as PdfPage;
        });
      if (pages.length === 0 || pages.some(p => !(p.page > 0 && p.width > 0 && p.height > 0))) {
        return reject(new Error(`Could not read page sizes from PDF: ${JSON.stringify(out)}`));
      }
      resolve(pages);
    });
  });
}

/**
 * Returns the real pixel size of a rendered image.
 * (pdf2pic's own "size" field just echoes the requested width x height, so it can't be trusted.)
 */
function imageSize(imagePath: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    gm(imagePath).size((err, size) => (err ? reject(err) : resolve(size)));
  });
}

/**
 * Worst-case relative aspect-ratio error caused purely by whole-pixel rounding.
 * Every size along the way is an integer: the source size (72 dpi), the render at DENSITY,
 * and the final resize — each side can be off by up to half a pixel at each stage.
 * Negligible on normal pages (~0.5%), but large on very thin ones: a 30x840 spine strip
 * renders 62.5px wide, gets rounded to 63, and its ratio shifts ~0.8% with nothing wrong.
 */
function roundingSlack(src: PdfPage, out: { width: number; height: number }): number {
  const sourceAndRender = (0.5 / src.width + 0.5 / src.height) * (1 + 72 / DENSITY);
  const final = 0.5 / out.width + 0.5 / out.height;
  return sourceAndRender + final;
}

/**
 * Converts each page (CONCURRENCY at a time), verifies its aspect ratio against the
 * source page, and logs it the moment it finishes. A page that fails (conversion error
 * or wrong aspect ratio) is logged, its output file removed, and skipped.
 * Returns the numbers of the skipped pages, in page order.
 */
async function convertPages(
  convert: Convert,
  sourcePages: PdfPage[],
  pagePath: (page: number) => string
): Promise<number[]> {
  const total = sourcePages.length;
  const started = Date.now();
  const skipped: number[] = [];
  let done = 0;
  let next = 0;

  async function convertPage(src: PdfPage): Promise<{ width: number; height: number }> {
    const res = await convert(src.page);
    if (!res.path) throw new Error("pdf2pic did not report an output path");
    const out = await imageSize(res.path);

    const srcRatio = src.width / src.height;
    const outRatio = out.width / out.height;
    const error = Math.abs(outRatio - srcRatio) / srcRatio;
    if (error > ASPECT_TOLERANCE + roundingSlack(src, out)) {
      throw new Error(
        `aspect ratio changed: source ${src.width}x${src.height} ` +
        `(${srcRatio.toFixed(4)}) -> output ${out.width}x${out.height} (${outRatio.toFixed(4)})`
      );
    }
    return out;
  }

  async function worker(): Promise<void> {
    while (next < total) {
      const src = sourcePages[next++];
      try {
        const out = await convertPage(src);
        done++;
        const secs = ((Date.now() - started) / 1000).toFixed(1);
        console.log(
          `  → Page ${src.page}/${total} done (${done}/${total} complete, ${secs}s) ` +
          `${src.width}x${src.height} -> ${out.width}x${out.height}`
        );
      } catch (err) {
        done++;
        skipped.push(src.page);
        // Don't let a partial or stretched image end up in the CBZ
        fs.rmSync(pagePath(src.page), { force: true });
        console.warn(
          `  ⚠ Page ${src.page}/${total} SKIPPED (${done}/${total} complete): ` +
          (err instanceof Error ? err.message : String(err))
        );
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, worker));
  return skipped.sort((a, b) => a - b);
}

/**
 * Zips an entire folder using `archiver` and saves it to outputZipPath.
 */
async function zipFolder(folderPath: string, outputZipPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outputZipPath);
    const archive = archiver("zip", { zlib: { level: 9 } });

    output.on("close", () => {
      console.log(`    ZIP size: ${archive.pointer()} bytes`);
      resolve();
    });

    archive.on("error", (err) => reject(err));

    archive.pipe(output);
    // "false" => place the folder contents directly in the archive root
    archive.directory(folderPath, false);
    archive.finalize();
  });
}
