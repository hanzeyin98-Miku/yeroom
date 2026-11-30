import { layoutFromPdf } from "./pdf-selection.js";

const assets = new URL("./pdfjs/", import.meta.url);
const maxFileSize = 80 * 1024 * 1024;
let library;
let cachedDocument;

async function openDocument(buffer) {
  library ||= import(new URL("pdf.min.mjs", assets).href).then(pdf => {
    pdf.GlobalWorkerOptions.workerSrc = new URL("pdf.worker.min.mjs", assets).href;
    return pdf;
  });
  const pdf = await library;
  return pdf.getDocument({
    data: new Uint8Array(buffer),
    cMapUrl: new URL("cmaps/", assets).href,
    standardFontDataUrl: new URL("standard_fonts/", assets).href,
    iccUrl: new URL("iccs/", assets).href,
    wasmUrl: new URL("wasm/", assets).href,
    isEvalSupported: false,
    enableXfa: false
  });
}

function joinedText(left, right) {
  const gap = /[\p{Script=Latin}\p{Number}]$/u.test(left) && /^[\p{Script=Latin}\p{Number}]/u.test(right);
  return left + (gap ? " " : "") + right;
}

export function pdfTextBlocks(items) {
  const lines = [];
  let line;
  function finishLine() {
    if (line?.text.trim()) lines.push({ ...line, text: line.text.trim() });
    line = null;
  }
  for (const item of items) {
    if (typeof item.str !== "string") continue;
    const { str, transform, hasEOL } = item;
    if (str.trim()) {
      const x = transform[4];
      const y = transform[5];
      const size = Math.max(1, item.height || Math.hypot(transform[2], transform[3]));
      if (line && (Math.abs(y - line.y) > size * 0.52 || x < line.x - size)) finishLine();
      if (!line) line = { x, y, size, text: "", right: x };
      const gap = x - line.right > size * 0.17;
      line.text = gap ? joinedText(line.text, str) : line.text + str;
      line.right = x + item.width;
      line.size = Math.max(line.size, size);
    } else if (line && str) {
      line.text += " ";
    }
    if (hasEOL) finishLine();
  }
  finishLine();

  const blocks = [];
  let previous;
  for (const current of lines) {
    const distance = previous ? previous.y - current.y : 0;
    const continues = previous && distance > 0 && distance <= previous.size * 1.85 &&
      Math.abs(current.x - previous.x) <= previous.size * 0.8 &&
      Math.abs(current.size - previous.size) <= previous.size * 0.25;
    if (!continues) {
      blocks.push({ type: "p", text: current.text });
    } else {
      const paragraph = blocks.at(-1);
      paragraph.text = joinedText(paragraph.text, current.text);
    }
    previous = current;
  }
  return blocks;
}

export async function importPdf(file) {
  if (file.size > maxFileSize) throw new Error("请选择 80 MB 以内的 PDF。");
  const buffer = await file.arrayBuffer();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buffer));
  const suffix = Array.from(digest.subarray(0, 16), value => value.toString(16).padStart(2, "0")).join("");
  const source = file.slice(0, file.size, "application/pdf");
  const task = await openDocument(buffer);
  try {
    const document = await task.promise;
    if (document.numPages > 2500) throw new Error("PDF 超过 2500 页，请分册后导入。");
    const chapters = [];
    for (let number = 1; number <= document.numPages; number += 1) {
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      chapters.push({ title: "第 " + number + " 页", blocks: pdfTextBlocks(content.items) });
      page.cleanup();
    }
    let info;
    try { ({ info } = await document.getMetadata()); }
    catch { /* Document metadata is optional. */ }
    const title = String(info?.Title || "").trim() || file.name.replace(/\.pdf$/i, "");
    return { id: "pdf-" + suffix, title, author: String(info?.Author || "").trim(), format: "pdf", cover: "paper",
      pdfFile: source, hasText: chapters.some(page => page.blocks.length), chapters };
  } catch (error) {
    if (error.name === "PasswordException") throw new Error("这个 PDF 有打开密码，请先解锁后导入。");
    if (error.name === "InvalidPDFException") throw new Error("这个文件无法解析为 PDF，请检查文件是否完整。");
    throw error;
  } finally {
    await task.destroy().catch(() => {});
  }
}

export function releasePdfView(keepBookId) {
  const view = cachedDocument;
  if (!view || view.id === keepBookId) return;
  cachedDocument = null;
  view.task?.destroy().catch(() => {});
}

function documentFor(book) {
  if (cachedDocument?.id === book.id) return cachedDocument.ready;
  releasePdfView();
  const view = { id: book.id };
  cachedDocument = view;
  view.ready = book.pdfFile.arrayBuffer().then(openDocument).then(async task => {
    if (cachedDocument !== view) {
      await task.destroy();
      throw new DOMException("PDF viewer closed", "AbortError");
    }
    view.task = task;
    return task.promise;
  }).catch(error => {
    if (cachedDocument === view) releasePdfView();
    throw error;
  });
  return view.ready;
}

export async function pdfPageLayout(book, chapter) {
  const part = book.chapters[chapter];
  if (part.ocrLayout || !part.blocks.length) return part.ocrLayout || null;
  const document = await documentFor(book);
  const page = await document.getPage(chapter + 1);
  const content = await page.getTextContent();
  const pdf = await library;
  return layoutFromPdf(content, page.getViewport({ scale: 1 }), part.blocks, pdf.Util.transform);
}

export async function renderPdfPage(book, number, canvas, width, signal) {
  const document = await documentFor(book);
  if (signal.aborted) return;
  const page = await document.getPage(number);
  if (signal.aborted) return;
  const base = page.getViewport({ scale: 1 });
  const scale = Math.min(width / base.width, 4096 / Math.max(base.width, base.height),
    Math.sqrt(5_000_000 / (base.width * base.height)));
  const viewport = page.getViewport({ scale });
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));
  const render = page.render({ canvas, viewport, background: "#ffffff" });
  const cancel = () => render.cancel();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    await render.promise;
  } finally {
    signal.removeEventListener("abort", cancel);
    page.cleanup();
  }
}
