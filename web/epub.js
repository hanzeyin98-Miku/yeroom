const MiB = 1024 * 1024;
const decode = new TextDecoder();
const publicationRoot = new URL("https://publication.invalid/");
const semanticBlocks = new Set(["p", "li", "blockquote", "pre", "dt", "dd", "td", "h1", "h2", "h3", "h4", "h5", "h6", "figcaption"]);
const ignoredTags = new Set(["script", "style", "svg", "audio", "video", "iframe", "math", "noscript"]);

export class ZipArchive {
  constructor(buffer) {
    this.buffer = buffer;
    this.view = new DataView(buffer);
    this.entries = new Map();
    this.bytesRead = 0;
    const end = this.directoryEnd();
    const count = this.u16(end + 10);
    const length = this.u32(end + 12);
    let offset = this.u32(end + 16);
    const limit = length + offset;
    if (count === 65535 || this.u16(end + 4) || this.u16(end + 6) || limit > end) {
      throw new Error("不支持这种 EPUB 压缩容器。");
    }
    for (let index = 0; index < count; index += 1) {
      if (offset + 46 > limit || this.u32(offset) !== 0x02014b50) {
        throw new Error("电子书的文件目录已损坏。");
      }
      const nameSize = this.u16(offset + 28);
      const next = offset + 46 + nameSize + this.u16(offset + 30) + this.u16(offset + 32);
      if (next > limit) throw new Error("电子书的文件目录已损坏。");
      const name = decode.decode(new Uint8Array(buffer, offset + 46, nameSize));
      this.entries.set(name, {
        offset: this.u32(offset + 42),
        flags: this.u16(offset + 8),
        method: this.u16(offset + 10),
        packed: this.u32(offset + 20),
        size: this.u32(offset + 24)
      });
      offset = next;
    }
  }

  u16(offset) { return this.view.getUint16(offset, true); }
  u32(offset) { return this.view.getUint32(offset, true); }

  directoryEnd() {
    const minimum = Math.max(0, this.buffer.byteLength - 65557);
    for (let index = this.buffer.byteLength - 22; index >= minimum; index -= 1) {
      if (this.u32(index) === 0x06054b50 && index + 22 + this.u16(index + 20) === this.buffer.byteLength) return index;
    }
    throw new Error("无法打开这个文件。请选择有效的 EPUB 电子书。");
  }

  async read(name) {
    const entry = this.entries.get(name);
    if (!entry) throw new Error("电子书里缺少文件：" + name);
    if (entry.flags & 1) throw new Error("这本电子书受加密保护。");
    if (entry.size > 10 * MiB || this.bytesRead + entry.size > 32 * MiB) {
      throw new Error("这本书的正文过大，无法导入。");
    }
    const offset = entry.offset;
    if (offset + 30 > this.buffer.byteLength || this.u32(offset) !== 0x04034b50) throw new Error("电子书内容已损坏。");
    const start = offset + 30 + this.u16(offset + 26) + this.u16(offset + 28);
    if (start + entry.packed > this.buffer.byteLength) throw new Error("电子书内容不完整。");
    const bytes = new Uint8Array(this.buffer, start, entry.packed);
    this.bytesRead += entry.size;
    if (entry.method === 0 && bytes.length === entry.size) return bytes;
    if (entry.method !== 8) throw new Error("不支持这种 EPUB 压缩方式。");
    let stream;
    try {
      stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    } catch {
      throw new Error("请更新浏览器或 Android System WebView 后再导入。");
    }
    const reader = stream.getReader();
    const result = new Uint8Array(entry.size);
    let position = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (position + value.length > result.length) throw new Error("电子书内容已损坏。");
        result.set(value, position);
        position += value.length;
      }
    } finally {
      await reader.cancel();
    }
    if (position !== result.length) throw new Error("电子书内容不完整。");
    return result;
  }
}

function elements(root, name) {
  return Array.from(root.getElementsByTagNameNS("*", name));
}

async function xml(archive, name) {
  const document = new DOMParser().parseFromString(decode.decode(await archive.read(name)), "application/xml");
  if (elements(document, "parsererror").length) throw new Error("电子书内有无法读取的排版文件：" + name);
  return document;
}

function pathFrom(href, relativeTo = "") {
  try {
    const url = new URL(href, new URL(relativeTo.split("/").map(encodeURIComponent).join("/"), publicationRoot));
    return url.origin === publicationRoot.origin ? decodeURIComponent(url.pathname.slice(1)) : null;
  } catch {
    return null;
  }
}

function extractBlocks(root) {
  const blocks = [];
  let pending = "";
  function flush(type) {
    const text = pending.replace(/\s+/g, " ").trim();
    if (text) blocks.push({ type, text });
    pending = "";
  }
  function visit(node, type = "p") {
    if (node.nodeType === 3 || node.nodeType === 4) {
      pending += node.textContent;
      return;
    }
    if (node.nodeType !== 1 || ignoredTags.has(node.localName)) return;
    const name = node.localName.toLowerCase();
    if (name === "br") { flush(type); return; }
    const block = semanticBlocks.has(name) || ["body", "section", "article", "div", "aside"].includes(name);
    if (block) flush(type);
    const childType = /^h[1-6]$/.test(name) ? "heading" : name === "blockquote" ? "quote" : type;
    for (const child of node.childNodes) visit(child, childType);
    if (block) flush(childType);
  }
  if (root) visit(root);
  return blocks;
}

async function tocTitles(archive, manifest, opf, packagePath) {
  const nav = Array.from(manifest.values()).find(item => /(?:^|\s)nav(?:\s|$)/.test(item.getAttribute("properties") || ""));
  const ncx = manifest.get(elements(opf, "spine")[0]?.getAttribute("toc"));
  const labels = new Map();
  if (!nav && !ncx) return labels;
  const name = pathFrom((nav || ncx).getAttribute("href"), packagePath);
  if (!name || !archive.entries.has(name)) return labels;
  try {
    const document = await xml(archive, name);
    const entries = nav ? elements(elements(document, "nav").find(item =>
      (item.getAttribute("epub:type") || "").split(/\s+/).includes("toc")) || document, "a") : elements(document, "navPoint");
    for (const entry of entries) {
      const link = nav ? entry.getAttribute("href") : elements(entry, "content")[0]?.getAttribute("src");
      const title = (nav ? entry : elements(entry, "navLabel")[0])?.textContent.trim();
      const path = link && pathFrom(link, name);
      if (path && title && !labels.has(path)) labels.set(path, title);
    }
  } catch { /* The spine remains readable when the optional navigation file is invalid. */ }
  return labels;
}

export async function importEpub(file) {
  if (!/\.epub$/i.test(file.name)) throw new Error("请选择扩展名为 .epub 的电子书。");
  if (file.size > 80 * MiB) throw new Error("请选择 80 MB 以内的 EPUB 文件。");
  const buffer = await file.arrayBuffer();
  const archive = new ZipArchive(buffer);
  if (archive.entries.has("META-INF/rights.xml") || archive.entries.has("META-INF/license.lcpl")) {
    throw new Error("请选择没有 DRM 保护的 EPUB 电子书。");
  }
  const container = await xml(archive, "META-INF/container.xml");
  const packagePath = elements(container, "rootfile")[0]?.getAttribute("full-path");
  if (!packagePath) throw new Error("找不到电子书的目录文件。");
  const opf = await xml(archive, packagePath);
  const manifest = new Map(elements(opf, "item").map(item => [item.getAttribute("id"), item]));
  const labels = await tocTitles(archive, manifest, opf, packagePath);
  const chapters = [];
  for (const itemref of elements(opf, "itemref")) {
    if (itemref.getAttribute("linear") === "no") continue;
    const item = manifest.get(itemref.getAttribute("idref"));
    const href = item?.getAttribute("href");
    const name = href && pathFrom(href, packagePath);
    if (!name || !(item.getAttribute("media-type") || "").includes("html")) continue;
    const document = await xml(archive, name);
    const blocks = extractBlocks(elements(document, "body")[0]);
    if (!blocks.length) continue;
    const heading = blocks[0].type === "heading" ? blocks[0].text : "";
    const title = labels.get(name) || heading || elements(document, "title")[0]?.textContent.trim() || ("第 " + (chapters.length + 1) + " 节");
    if (heading && heading === title && blocks.length > 1) blocks.shift();
    chapters.push({ title, blocks });
  }
  if (!chapters.length) throw new Error("这本 EPUB 没有可阅读的正文。请导入有文字的 EPUB。");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buffer));
  const id = Array.from(digest.subarray(0, 16), value => value.toString(16).padStart(2, "0")).join("");
  const title = elements(opf, "title")[0]?.textContent.trim() || file.name.replace(/\.epub$/i, "");
  const author = elements(opf, "creator").map(item => item.textContent.trim()).filter(Boolean).join("、");
  return { id, title, author, cover: "paper", chapters };
}
