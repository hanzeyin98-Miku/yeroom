import { samples } from "./samples.js";
import { importEpub } from "./epub.js";
import { importPdf, renderPdfPage, pdfPageLayout, releasePdfView } from "./pdf.js";
import { hitPdfText, paintPdfText } from "./pdf-selection.js";
import { loadState, storeState, loadBooks, saveBook, savePdfText, addReadingTime, readingWeek, searchBook, filterNotes, isReviewable, reviewQuestion, mergeSelection, selectedText, searchEarlier, localAnswer, safeEndpoint, buildPrompt, answerEvidence, modelSettings, requestAnswer } from "./data.js";
import { bindInk, paintAnchor, anchorFromRange } from "./ink.js";

const app = document.querySelector("#app");
const overlay = document.querySelector("#overlay");
const notice = document.querySelector("#notice");
const fileInput = document.querySelector("#import-book");
const canvas = document.querySelector("#ink");
const state = loadState();
let books = [...samples];
let route = "library";
let reader;
let sheet;
let selection;
let review;
let modelConfigured = false;
let modelError = "";
let modelReady;
let importPending = false;
let toastTimer;
let progressTimer;
let clearInk;
let readingTick = null;
let lastActivity = 0;
let nativeActive = true;
const noteFilter = { bookId: "", query: "" };
const pdfRenders = new WeakMap();
const recognitionInProgress = new Set();
const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
const idleLimit = 3 * 60_000;

const icons = {
  book: '<path d="M12 6c-3-2-6-2-9-1v14c3-1 6-1 9 1 3-2 6-2 9-1V5c-3-1-6-1-9 1Zm0 0v14"/>',
  notes: '<path d="M6 3h10l3 3v15H6zM9 9h7m-7 4h7m-7 4h5m4-14v4h4"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3m0 12v3M3 12h3m12 0h3M5.6 5.6l2.1 2.1m8.6 8.6 2.1 2.1m0-12.8-2.1 2.1m-8.6 8.6-2.1 2.1"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  left: '<path d="M20 12H5m6 6-6-6 6-6"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  pen: '<path d="m4 16-1 5 5-1L20 8a2 2 0 0 0-4-4ZM14 6l4 4"/>',
  menu: '<path d="M7 6h13M7 12h13M7 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  next: '<path d="m9 5 7 7-7 7"/>',
  prev: '<path d="m15 5-7 7 7 7"/>',
  bookmark: '<path d="M6 3h12v18l-6-4-6 4z"/>',
  send: '<path d="M12 20V4m-6 6 6-6 6 6"/>',
  search: '<circle cx="10.5" cy="10.5" r="5.7"/><path d="m15 15 5 5"/>',
  check: '<path d="m5 12 4 4 10-10"/>'
};

function icon(name) {
  return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + icons[name] + "</svg>";
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]);
}

function showNotice(message) {
  clearTimeout(toastTimer);
  notice.textContent = message;
  notice.classList.add("visible");
  toastTimer = setTimeout(() => notice.classList.remove("visible"), 2700);
}

function commit() {
  try {
    storeState(state);
    return true;
  } catch {
    showNotice("本机存储空间不足，暂时无法保存。");
    return false;
  }
}

function cover(book, className = "") {
  return '<div class="book-cover ' + esc(book.cover) + " " + className + '" aria-hidden="true"><div class="cover-ink"></div>' +
    '<div class="cover-type"><span>页 间</span><strong>' + esc(book.title) + '</strong><small>' + esc(book.author) + "</small></div></div>";
}

function progressOf(book) {
  return state.progress[book.id];
}

function percentage(book) {
  const progress = progressOf(book);
  if (!progress) return 0;
  const blocks = book.chapters[progress.chapter].blocks.length;
  if (!blocks) return Math.round((progress.chapter + 1) / book.chapters.length * 100);
  return Math.min(100, Math.round((progress.chapter + Math.min(1, ((progress.seen?.[progress.chapter] ?? 0) + 1) / blocks)) / book.chapters.length * 100));
}

function startReadingClock() {
  lastActivity = Date.now();
  readingTick = nativeActive && !document.hidden && route === "reader" ? lastActivity : null;
}

function flushReadingClock(now = Date.now()) {
  if (readingTick == null) return;
  const end = Math.min(now, lastActivity + idleLimit);
  if (end > readingTick) {
    addReadingTime(state.readingLog, readingTick, end);
    commit();
  }
  readingTick = now;
}

function readingActivity() {
  if (route !== "reader" || document.hidden || !nativeActive) return;
  const now = Date.now();
  if (now - lastActivity >= idleLimit) flushReadingClock(now);
  lastActivity = now;
  if (readingTick == null) readingTick = now;
}

function pauseReadingClock() {
  flushReadingClock();
  readingTick = null;
}

function duration(milliseconds) {
  if (milliseconds < 1000) return "0 分钟";
  if (milliseconds < 60_000) return Math.floor(milliseconds / 1000) + " 秒";
  const minutes = Math.floor(milliseconds / 60_000);
  const hours = Math.floor(minutes / 60);
  return (hours ? hours + " 小时 " : "") + minutes % 60 + " 分钟";
}

function readingToday() {
  const days = readingWeek(state.readingLog);
  const today = days.at(-1);
  const maximum = Math.max(60_000, ...days.map(day => day.milliseconds));
  return '<section class="reading-log" aria-label="近七天阅读时长"><div class="reading-total"><h2>今日阅读</h2><strong>' +
    duration(today.milliseconds) + '</strong></div><div class="reading-week"><span>近 7 天</span><ul>' +
    days.map(({ date, key, milliseconds }) => {
      const value = milliseconds > 0 ? Math.ceil(milliseconds / maximum * 5) : 0;
      const label = date.toLocaleDateString("zh-CN", { month: "long", day: "numeric" }) + " · " + duration(milliseconds);
      return '<li class="' + (key === today.key ? "today" : "") + '" title="' + esc(label) + '" aria-label="' + esc(label) +
        '"><span class="reading-bar" data-level="' + value + '"></span>' + "日一二三四五六"[date.getDay()] + "</li>";
    }).join("") + '</ul></div></section>';
}

function navigation() {
  const sections = [["library", "book", "书架"], ["notes", "notes", "疑问本"], ["settings", "settings", "设置"]];
  return '<nav class="navigation" aria-label="主导航">' + sections.map(([name, glyph, title]) =>
    '<button type="button" data-action="' + name + '" ' + (route === name || (route === "review" && name === "notes") ? 'aria-current="page"' : "") + '>' + icon(glyph) + "<span>" + title + "</span></button>"
  ).join("") + "</nav>";
}

function outer(content) {
  return '<header class="topbar"><div class="topbar-inner">' +
    '<button type="button" class="brand" data-action="library"><span class="brand-icon">' + icon("book") + '</span><strong>页间</strong></button>' +
    navigation() + '</div></header><main class="main">' + content + "</main>";
}

function library() {
  const featured = books.find(book => book.id === state.lastBook) || books[0];
  const progress = progressOf(featured);
  return outer(
    '<section class="hero"><div class="hero-copy"><p class="hero-label">' + (progress ? "上次阅读" : "从这里开始") + '</p>' +
    '<h1>' + esc(featured.title) + '</h1><p class="hero-chapter">' + esc(featured.chapters[progress?.chapter || 0].title) + '</p>' +
    '<button class="primary hero-button" data-action="open-book" data-book="' + esc(featured.id) + '">' +
    (progress ? "继续阅读" : "开始阅读") + icon("arrow") + '</button></div><div class="hero-art">' + cover(featured, "hero-cover") + '</div></section>' + readingToday() +
    '<section class="books"><div class="section-head"><div><h2>我的书架</h2><p>' + books.length +
    ' 本书</p></div><button data-action="import" class="button import-button" ' + (importPending ? "disabled" : "") + '>' + icon("plus") + (importPending ? "导入中" : "导入书籍") + '</button></div>' +
    '<div class="book-grid">' + books.map(book => {
      const read = progressOf(book);
      return '<button class="book-item" data-action="open-book" data-book="' + esc(book.id) + '">' + cover(book) +
        '<span class="book-details"><strong>' + esc(book.title) + '</strong><span>' + esc(book.author || "作者未知") +
        '</span><small>' + (book.format === "pdf" ? "PDF · " : "") +
        (read ? "已读 " + percentage(book) + "%" : book.sample ? "内置短读" : book.chapters.length + (book.format === "pdf" ? " 页" : " 节")) +
        "</small></span>" + icon("next") + "</button>";
    }).join("") + "</div></section>"
  );
}

function visibleNotes() {
  return filterNotes(state.notes, books, noteFilter.bookId, noteFilter.query);
}

function noteContent(note) {
  const label = note.label ? '<span class="source">' + esc(note.label) + "</span>" : "";
  return (note.answer ? '<p class="note-answer">' + label + esc(note.answer) + "</p>" : "") +
    (note.memo ? '<p class="note-memo">' + esc(note.memo) + "</p>" : "");
}

function noteResults(notes) {
  if (!notes.length) {
    return '<section class="empty"><h2>没有匹配的摘记</h2><button class="text-button" data-action="reset-notes">清除筛选</button></section>';
  }
  return '<section class="note-list">' + notes.map(note => {
    const book = books.find(item => item.id === note.bookId);
    const date = new Date(note.updated).toLocaleDateString("zh-CN", { month: "long", day: "numeric" });
    return '<article class="note"><div class="note-meta"><span>' + esc(book.title) + ' · ' +
      esc(book.chapters[note.anchor.chapter]?.title) + '</span><time>' + esc(date) + '</time></div><blockquote>' + esc(note.quote) +
      '</blockquote>' + noteContent(note) + '<div class="note-actions">' +
      '<button class="text-button" data-action="go-note" data-id="' + esc(note.id) + '">回到原文 ' + icon("arrow") + '</button>' +
      '<button class="text-button muted" data-action="edit-note" data-id="' + esc(note.id) + '">编辑笔记</button>' +
      (note.reviewStatus === "again" ? '<span class="review-status">待巩固</span>' : "") + '</div></article>';
  }).join("") + "</section>";
}

function notesPage() {
  const all = filterNotes(state.notes, books, "", "");
  const heading = '<div class="page-heading notes-heading"><div><h1>疑问本</h1><p id="notes-count">';
  if (!all.length) {
    return outer(heading + '0 条摘记</p></div></div>' +
      '<section class="empty"><span class="empty-icon">' + icon("bookmark") + '</span><h2>还没有摘记</h2><p>阅读时划线，在答疑卡上点「存入疑问本」。</p><button class="button" data-action="library">回书架</button></section>');
  }
  const ids = new Set(all.map(note => note.bookId));
  if (!ids.has(noteFilter.bookId)) noteFilter.bookId = "";
  const notes = visibleNotes();
  const options = books.filter(book => ids.has(book.id)).map(book =>
    '<option value="' + esc(book.id) + '" ' + (book.id === noteFilter.bookId ? "selected" : "") + '>' + esc(book.title) + '</option>').join("");
  return outer(heading + notes.length + ' 条摘记</p></div>' +
    (all.some(isReviewable) ? '<button class="primary" data-action="start-review" ' +
      (notes.some(isReviewable) ? "" : "disabled") + '>开始复习</button>' : "") +
    '</div><div class="note-filters"><label><span>按书筛选</span><select id="notes-book"><option value="">所有书籍</option>' +
    options + '</select></label><label><span>搜索摘记</span><input id="notes-search" type="search" placeholder="书名、原文或笔记" value="' +
    esc(noteFilter.query) + '"></label></div><div id="notes-results">' + noteResults(notes) + '</div>');
}

function refreshNoteResults() {
  const notes = visibleNotes();
  document.querySelector("#notes-count").textContent = notes.length + " 条摘记";
  document.querySelector("#notes-results").innerHTML = noteResults(notes);
  const reviewButton = document.querySelector('[data-action="start-review"]');
  if (reviewButton) reviewButton.disabled = !notes.some(isReviewable);
}

function reviewPage() {
  const count = review.notes.length;
  const note = review.notes[review.index];
  const head = '<div class="page-heading review-heading"><button class="text-button" data-action="notes">' + icon("left") +
    ' 返回疑问本</button><h1>摘记复习</h1></div>';
  if (!note) {
    return outer(head + '<section class="panel review-card"><h2>本轮复习完成</h2><p>共复习 ' + count + ' 条，' +
      (count - review.again.length) + ' 条已记住，' + review.again.length + ' 条待巩固。</p><div class="form-actions">' +
      (review.again.length ? '<button class="primary" data-action="repeat-review">再练待巩固</button>' : "") +
      '<button class="button" data-action="notes">返回疑问本</button></div></section>');
  }
  const book = books.find(item => item.id === note.bookId);
  return outer(head + '<section class="panel review-card"><div class="review-progress"><progress max="' + count +
    '" value="' + review.index + '" aria-label="复习进度"></progress><span>第 ' + (review.index + 1) + ' / ' + count + ' 条</span></div>' +
    '<p class="review-book">' + esc(book?.title) + '</p><blockquote>' + esc(note.quote) + '</blockquote><h2>' + esc(reviewQuestion(note)) +
    '</h2>' + (review.revealed ? '<div class="review-answer">' + noteContent(note) +
      '</div><div class="form-actions"><button class="button" data-action="mark-again">需要再看</button>' +
      '<button class="primary" data-action="mark-known">记住了</button></div>' :
      '<div class="form-actions"><button class="primary" data-action="reveal-review">查看回答或笔记</button></div>') + '</section>');
}

function startReview(notes) {
  if (!notes.length) return;
  navigate("review", { notes, index: 0, revealed: false, again: [] });
}

function markReview(status) {
  if (!review?.revealed) return;
  const note = review.notes[review.index];
  const previous = state.notes;
  state.notes = previous.map(item => item.id === note.id ? { ...item, reviewStatus: status } : item);
  if (!commit()) { state.notes = previous; return; }
  if (status === "again") review.again.push(note);
  review.index += 1;
  review.revealed = false;
  paint();
  window.scrollTo(0, 0);
}

function preferenceOptions(name, values) {
  return '<div class="option-row" role="group" aria-label="' + (name === "theme" ? "主题" : "行距") + '">' +
    values.map(([value, title]) => '<button type="button" data-action="reading-' + name + '" data-value="' + value + '" aria-pressed="' +
      (state[name] === value) + '">' + title + '</button>').join("") + '</div>';
}

function readingPreferences() {
  return '<h3>主题</h3>' + preferenceOptions("theme", [["paper", "暖纸"], ["night", "夜读"], ["system", "跟随系统"]]) +
    '<h3>正文字号</h3><div class="font-row">' +
    '<button type="button" class="icon-button" data-action="font-smaller" aria-label="减小字号">A−</button><output>' + state.font + ' px</output>' +
    '<button type="button" class="icon-button" data-action="font-larger" aria-label="增大字号">A＋</button></div>' +
    '<h3>行距</h3>' + preferenceOptions("spacing", [["compact", "紧凑"], ["regular", "标准"], ["loose", "舒展"]]);
}

function applyTheme() {
  const prefersNight = window.AndroidReader?.isSystemDark?.() ?? systemTheme.matches;
  const night = state.theme === "night" || (state.theme === "system" && prefersNight);
  document.documentElement.dataset.theme = night ? "night" : "paper";
  document.querySelector('meta[name="theme-color"]').content = night ? "#181e19" : "#f6f4ee";
  window.AndroidReader?.setNightTheme?.(night);
}

function settingsPage() {
  return outer('<div class="page-heading"><h1>设置</h1><p>阅读偏好与答疑模型</p></div>' +
    '<div class="settings-list"><section class="panel preferences"><h2>阅读外观</h2>' + readingPreferences() + '</section>' +
    '<section class="panel"><h2>AI 模型</h2><p>' + (modelConfigured ? "模型已接入，重开后可以继续使用。提问时，选中的文字和附近段落会发送给该接口。" :
      "填写兼容 OpenAI Chat Completions 的接口地址、模型和密钥。保存后，本机会加密记住密钥。") + '</p>' +
    (modelError ? '<p class="answer-error">' + esc(modelError) + '</p>' : "") +
    '<form id="model-form"><label>接口地址<input name="endpoint" type="url" required value="' + esc(state.endpoint) + '" placeholder="https://api.openai.com/v1"></label>' +
    '<label>模型名称<input name="model" required maxlength="160" value="' + esc(state.model) + '" placeholder="服务商提供的模型名称"></label>' +
    '<label>API 密钥<input name="key" type="password" autocomplete="off" maxlength="2048" placeholder="' +
    (modelConfigured ? "留空保留已保存的密钥" : "粘贴你的 API 密钥") + '"></label>' +
    '<div class="form-actions"><button class="primary" type="submit">保存设置</button>' +
    (modelConfigured ? '<button class="text-button" type="button" data-action="clear-key">移除已保存密钥</button>' : "") + "</div></form></section></div>"
  );
}

function pdfView() {
  return '<div class="pdf-view" data-pdf-view data-zoom="1"><div class="pdf-view-tools">' +
    '<button class="button" type="button" data-action="pdf-zoom" aria-pressed="false">放大</button></div>' +
    '<p class="pdf-status" role="status">正在加载原页…</p><div class="pdf-frame" tabindex="0" aria-label="PDF 原页区域">' +
    '<div class="pdf-paper" id="surface"><canvas class="pdf-page-image" hidden role="img" aria-label="PDF 原页"></canvas>' +
    '<canvas class="pdf-marks" aria-hidden="true"></canvas></div></div></div>';
}

function cancelPdfRender(root) {
  const viewer = root.querySelector("[data-pdf-view]");
  if (viewer) pdfRenders.get(viewer)?.controller.abort();
}

function recognitionKey(book, chapter) {
  return book.id + "/" + chapter;
}

function updateOriginalTools() {
  if (!reader?.original) return;
  const viewer = app.querySelector("[data-pdf-view]");
  const rendered = pdfRenders.get(viewer);
  const hasText = Boolean(reader.book.chapters[reader.chapter].blocks.length);
  const pending = recognitionInProgress.has(recognitionKey(reader.book, reader.chapter));
  const button = app.querySelector("#ink-button");
  button.disabled = pending || !rendered?.ready || (hasText && !rendered.layout?.glyphs.length);
  if (!reader.draft) button.querySelector("span").textContent = pending ? "识别中…" : hasText ? "划线提问" : "识别文字";
  app.querySelector("[data-action=pdf-mode]").disabled = !hasText;
  app.querySelector("[data-action=book-search]").disabled = !reader.book.hasText;
}

function paintReaderAnchor(anchor) {
  if (!reader) return;
  reader.highlight = anchor;
  if (!reader.original) {
    paintAnchor(app.querySelector("#surface"), anchor);
    return;
  }
  const viewer = app.querySelector("[data-pdf-view]");
  if (!viewer) return;
  paintPdfText(viewer.querySelector(".pdf-marks"), pdfRenders.get(viewer)?.layout, anchor);
}

async function showPdfView(viewer, zoom = 1) {
  const previous = pdfRenders.get(viewer);
  previous?.controller.abort();
  const { book, chapter } = reader;
  const controller = new AbortController();
  const render = { controller, layout: previous?.layout, ready: false };
  pdfRenders.set(viewer, render);
  viewer.dataset.zoom = String(zoom);
  const button = viewer.querySelector("[data-action=pdf-zoom]");
  button.textContent = zoom > 1 ? "适合宽度" : "放大";
  button.setAttribute("aria-pressed", String(zoom > 1));
  const frame = viewer.querySelector(".pdf-frame");
  const status = viewer.querySelector(".pdf-status");
  const pageCanvas = frame.querySelector(".pdf-page-image").cloneNode(false);
  frame.querySelector(".pdf-page-image").replaceWith(pageCanvas);
  pageCanvas.hidden = true;
  status.textContent = "正在加载原页…";
  status.hidden = false;
  updateOriginalTools();
  try {
    const width = Math.max(300, frame.clientWidth) * zoom * Math.min(2, window.devicePixelRatio || 1);
    await renderPdfPage(book, chapter + 1, pageCanvas, width, controller.signal);
    if (controller.signal.aborted) return;
    const marks = frame.querySelector(".pdf-marks");
    marks.width = pageCanvas.width;
    marks.height = pageCanvas.height;
    pageCanvas.hidden = false;
    status.hidden = true;
    if (!render.layout) {
      try { render.layout = await pdfPageLayout(book, chapter); }
      catch { /* Keep the original page usable when text positioning fails. */ }
    }
    if (controller.signal.aborted) return;
    render.ready = true;
    if (book.chapters[chapter].blocks.length && !render.layout?.glyphs.length) {
      status.textContent = "原页文字定位不可用，可切到文字版划线。";
      status.hidden = false;
    }
    updateOriginalTools();
    paintReaderAnchor(reader.highlight);
    if (reader.scrollToHighlight && reader.highlight?.start && render.layout) {
      reader.scrollToHighlight = false;
      const { index, offset } = reader.highlight.start;
      const glyph = render.layout.glyphs.find(item => item.index === index && item.end > offset);
      const bounds = pageCanvas.getBoundingClientRect();
      if (glyph) window.scrollBy(0, bounds.top + glyph.y / render.layout.height * bounds.height - 118);
    }
  } catch (error) {
    if (controller.signal.aborted) return;
    status.textContent = "原页加载失败。可重新打开这一页再试。";
  }
}

function switchPdfMode() {
  const { book, chapter } = reader;
  if (!book.chapters[chapter].blocks.length) return;
  remember();
  closeOverlay();
  reader.draft = null;
  reader.original = !reader.original;
  state.pdfModes[book.id] = reader.original ? "original" : "text";
  commit();
  paint();
  window.scrollTo(0, 0);
}

async function recognizeReaderPage() {
  const { book, chapter } = reader;
  const key = recognitionKey(book, chapter);
  if (recognitionInProgress.has(key)) return;
  recognitionInProgress.add(key);
  const stillHere = () => reader?.book.id === book.id && reader.chapter === chapter && reader.original;
  updateOriginalTools();
  try {
    const { recognizePdfPage } = await import("./ocr.js");
    const { blocks, layout } = await recognizePdfPage(book, chapter);
    if (!blocks.length || !layout.glyphs.length) throw new Error("这页暂未识别出文字。可以试试更清晰的扫描件。");
    await savePdfText(book.id, chapter, { blocks, layout });
    Object.assign(book.chapters[chapter], { blocks, ocrLayout: layout });
    book.hasText = true;
    if (stillHere()) {
      const task = pdfRenders.get(app.querySelector("[data-pdf-view]"));
      if (task) task.layout = layout;
      toggleInk(true);
      showNotice("文字已识别，可以在原页划线。");
    }
  } catch (error) {
    if (stillHere()) showNotice(error.message || "文字识别失败，请重试。");
  } finally {
    recognitionInProgress.delete(key);
    if (stillHere()) updateOriginalTools();
  }
}

function readerScreen() {
  const { book, chapter } = reader;
  const part = book.chapters[chapter];
  const pdf = book.format === "pdf";
  const original = reader.original;
  const unit = pdf ? "页" : "节";
  const text = '<article id="surface" class="prose font-' + state.font + ' spacing-' + state.spacing +
    '" aria-label="' + (pdf ? "页面正文" : "章节正文") + '">' + part.blocks.map(({ text, type }, index) => {
    const tag = type === "heading" ? "h2" : type === "quote" ? "blockquote" : "p";
    return "<" + tag + ' data-block="' + index + '">' + esc(text) + "</" + tag + ">";
  }).join("") + '</article>';
  return '<div class="reader"><header class="reader-header"><div class="reader-header-inner">' +
    '<button class="reader-back" data-action="library" aria-label="返回书架">' + icon("left") + '<span>书架</span></button>' +
    '<strong>' + esc(book.title) + '</strong><div class="reader-actions">' +
    '<button class="icon-button" data-action="book-search" aria-label="本书搜索" ' + (pdf && !book.hasText ? "disabled" : "") + '>' + icon("search") + '</button>' +
    '<button class="icon-button bookmark-toggle" data-action="toggle-bookmark" aria-label="添加书签" aria-pressed="false">' + icon("bookmark") + '</button>' +
    '<button class="icon-button reader-type" data-action="reader-font" aria-label="阅读外观">Aa</button></div></div></header>' +
    '<main class="reading' + (original ? " original-reading" : "") + '"><div class="chapter-head">' +
    (pdf ? '<div class="pdf-page-heading"><h1>' + esc(part.title) + '</h1><span>共 ' + book.chapters.length + ' 页</span>' +
      '<button class="button pdf-source" data-action="pdf-mode" ' + (part.blocks.length ? "" : "disabled") + '>' +
      (original ? "文字版" : "原页") + '</button></div>' :
      '<p>第 ' + (chapter + 1) + ' 节 <span>/</span> ' + book.chapters.length + '</p><h1>' + esc(part.title) + '</h1>') +
    '<span class="chapter-divider"></span></div>' + (original ? pdfView() : text) +
    '<div class="chapter-end">' + (chapter < book.chapters.length - 1
      ? '<button class="button" data-action="next">下一' + unit + ' ' + icon("arrow") + "</button>" : "<span>全书完</span>") + '</div></main>' +
    (reader.returnPoint ? '<button class="return-pill" data-action="return-to-question">' + icon("left") +
      (reader.returnPoint.origin ? '回到提问处' : '回到阅读处') + '</button>' : "") +
    '<footer class="reader-footer"><div class="ink-draft" hidden><p id="ink-status" aria-live="polite"></p>' +
    '<div class="ink-draft-actions"><button data-action="undo-ink">撤销</button><button data-action="pause-ink">滚动</button>' +
    '<button data-action="cancel-ink">取消</button></div></div><div class="reader-tools">' +
    '<button class="tool-button" data-action="contents">' + icon("menu") + '<span>目录</span></button>' +
    '<button id="ink-button" class="ink-button" aria-pressed="false" data-action="ink" ' + (original ? "disabled" : "") +
    '>' + icon("pen") + '<span>' + (original && !part.blocks.length ? "识别文字" : "划线提问") + '</span></button>' +
    '<div class="page-step"><button class="icon-button" aria-label="上一' + unit + '" data-action="previous" ' + (chapter === 0 ? "disabled" : "") + '>' + icon("prev") +
    '</button><button class="icon-button" aria-label="下一' + unit + '" data-action="next" ' + (chapter + 1 === book.chapters.length ? "disabled" : "") + '>' + icon("next") +
    "</button></div></div></footer></div>";
}

function paint() {
  clearInk?.();
  clearInk = null;
  cancelPdfRender(app);
  if (route === "reader") {
    app.innerHTML = readerScreen();
    const surface = document.querySelector("#surface");
    const original = app.querySelector("[data-pdf-view]");
    if (surface) clearInk = bindInk(surface, canvas, {
      chapter: reader.chapter, isActive: () => reader?.draft && !reader.draft.paused,
      positionAt: original ? point => hitPdfText(pdfRenders.get(original)?.layout, surface.getBoundingClientRect(), point) : undefined,
      miss: () => showNotice("试着沿着要选中文字的下方划线。"),
      select: addInkStroke
    });
    if (original) showPdfView(original);
  } else {
    app.innerHTML = route === "notes" ? notesPage() : route === "review" ? reviewPage() : route === "settings" ? settingsPage() : library();
  }
}

function visibleBlock() {
  const nodes = document.querySelectorAll("#surface [data-block]");
  for (const block of nodes) {
    if (block.getBoundingClientRect().bottom >= 115) return block;
  }
  return nodes[nodes.length - 1];
}

function syncBookmark(index = Number(visibleBlock()?.dataset.block ?? -1)) {
  const button = document.querySelector(".bookmark-toggle");
  const marked = (state.bookmarks[reader.book.id] || []).some(item => item.chapter === reader.chapter && item.index === index);
  button?.setAttribute("aria-pressed", String(marked));
  button?.setAttribute("aria-label", marked ? "移除此处书签" : "添加书签");
}

function remember() {
  if (!reader || route !== "reader") return;
  if (reader.returnPoint) { syncBookmark(); return; }
  const { book, chapter } = reader;
  const nodes = document.querySelectorAll("#surface [data-block]");
  const previous = state.progress[book.id] || { seen: {} };
  let topIndex = nodes.length ? 0 : -1;
  let lastVisible = reader.original ? book.chapters[chapter].blocks.length - 1 : -1;
  for (const block of nodes) {
    const rect = block.getBoundingClientRect();
    const index = Number(block.dataset.block);
    if (rect.bottom < 115) topIndex = Math.min(index + 1, nodes.length - 1);
    if (rect.top < window.innerHeight - 77) lastVisible = index;
    else break;
  }
  state.progress[book.id] = {
    chapter, topIndex, atTop: window.scrollY < 45,
    seen: { ...previous.seen, [chapter]: Math.max(previous.seen?.[chapter] ?? -1, lastVisible) }
  };
  syncBookmark(topIndex);
  state.lastBook = book.id;
  commit();
}

function navigate(next, nextReview) {
  pauseReadingClock();
  remember();
  closeOverlay();
  selection = null;
  reader = null;
  review = nextReview;
  route = next;
  paint();
  releasePdfView();
  window.scrollTo(0, 0);
}

function openReader(id, targetChapter, anchor, returnPoint, scrollTop) {
  const book = books.find(item => item.id === id);
  if (!book) return;
  flushReadingClock();
  remember();
  const progress = progressOf(book);
  closeOverlay();
  const chapter = targetChapter ?? progress?.chapter ?? 0;
  const block = anchor?.start?.index ?? (targetChapter == null && !progress?.atTop ? progress?.topIndex : null);
  releasePdfView(book.id);
  route = "reader";
  const original = book.format === "pdf" && (state.pdfModes[book.id] !== "text" || !book.chapters[chapter].blocks.length);
  reader = { book, chapter, draft: null, returnPoint, original, highlight: null, scrollToHighlight: original && Boolean(anchor?.start) };
  selection = null;
  paint();
  window.scrollTo(0, scrollTop ?? 0);
  const surface = document.querySelector("#surface");
  if (block != null) surface?.querySelector('[data-block="' + block + '"]')?.scrollIntoView({ block: "start" });
  if (anchor?.start) paintReaderAnchor(anchor);
  remember();
  startReadingClock();
}

function followReference(anchor) {
  if (!anchor || !selection) return;
  const { controller, ...origin } = selection;
  openReader(reader.book.id, anchor.chapter, anchor, { origin, parent: reader.returnPoint });
}

function visitLocation(anchor, scrollTop = window.scrollY) {
  const from = { bookId: reader.book.id, chapter: reader.chapter, scrollTop, parent: reader.returnPoint };
  openReader(reader.book.id, anchor.chapter, anchor, from);
}

function returnToReadingPoint() {
  const point = reader?.returnPoint;
  if (!point) return;
  const { origin, parent } = point;
  if (!origin) {
    openReader(point.bookId, point.chapter, null, parent, point.scrollTop);
    return;
  }
  openReader(origin.book.id, origin.anchor.chapter, origin.anchor, parent);
  selection = origin;
  sheet = "answer";
  answerScreen();
}

function updateInkDraft() {
  const draft = reader.draft;
  const active = Boolean(draft);
  const surface = document.querySelector("#surface");
  surface.classList.toggle("inking", active && !draft.paused);
  document.querySelector(".reader").classList.toggle("is-drafting", active);
  const button = document.querySelector("#ink-button");
  button.setAttribute("aria-pressed", String(active));
  button.querySelector("span").textContent = active ? "提问" : "划线提问";
  document.querySelector(".ink-draft").hidden = !active;
  const returnButton = document.querySelector(".return-pill");
  if (returnButton) returnButton.hidden = active;
  const anchor = active ? mergeSelection(reader.chapter, draft.strokes) : null;
  if (active) {
    const count = anchor?.ranges?.length ?? (anchor ? 1 : 0);
    const status = count ? "已选 " + count + " 处" : "可在文字下逐行划选";
    document.querySelector("#ink-status").textContent = draft.paused ? "滚动中 · " + status : status;
    document.querySelector('[data-action="undo-ink"]').disabled = !count;
    document.querySelector('[data-action="pause-ink"]').textContent = draft.paused ? "继续划" : "滚动";
  }
  paintReaderAnchor(anchor);
}

function toggleInk(active = !reader.draft) {
  clearInk?.();
  if (active) {
    closeOverlay();
    window.getSelection()?.removeAllRanges();
  }
  reader.draft = active ? { strokes: [], paused: false } : null;
  updateInkDraft();
}

function addInkStroke(anchor) {
  if (!reader?.draft || !selectedText(reader.book, anchor)) return;
  reader.draft.strokes.push(anchor);
  updateInkDraft();
}

function submitInk() {
  if (!reader.draft) {
    if (reader.original && !reader.book.chapters[reader.chapter].blocks.length) recognizeReaderPage();
    else toggleInk(true);
    return;
  }
  const anchor = mergeSelection(reader.chapter, reader.draft.strokes);
  if (anchor) openAnswer(anchor);
  else showNotice("先在想问的文字下方划线。");
}

function closeOverlay(keepHighlight = false) {
  selection?.controller?.abort();
  sheet = null;
  selection = null;
  if (!keepHighlight) paintReaderAnchor(null);
  overlay.innerHTML = "";
}

function dialog(content, label, className = "") {
  overlay.innerHTML = '<div class="scrim" data-action="close"></div><section class="sheet ' + className +
    '" role="dialog" aria-label="' + label + '">' + content + "</section>";
}

function sheetHeader(title, actions = "") {
  return '<header class="sheet-header"><h2>' + title + '</h2><div>' + actions + '<button class="icon-button" data-action="close" aria-label="关闭">' + icon("close") + "</button></div></header>";
}

function openAnswer(anchor) {
  const { book } = reader;
  const quote = selectedText(book, anchor);
  if (!quote) return;
  if (quote.length > 4000) {
    showNotice("请把选区缩小到 4000 字以内。");
    return;
  }
  closeOverlay();
  toggleInk(false);
  remember();
  paintReaderAnchor(anchor);
  sheet = "answer";
  selection = { book, anchor, quote, history: [], mode: "explain", answer: null, matches: [], error: "", busy: false, followup: "" };
  ask("explain");
}

function matchingNote(current) {
  const position = JSON.stringify(current.anchor);
  return state.notes.find(note => note.bookId === current.book.id && JSON.stringify(note.anchor) === position);
}

function answerScreen() {
  const { quote, mode, answer, matches, busy, error, followup } = selection;
  const saved = matchingNote(selection);
  const tabs = [["explain", "解释"], ["earlier", "找前文"], ["unpack", "拆开讲"]];
  const tools = '<div class="answer-tabs">' + tabs.map(([name, text]) =>
    '<button type="button" data-action="' + name + '" aria-pressed="' + (mode === name) + '">' + text + "</button>"
  ).join("") + "</div>";
  const response = mode === "earlier" ? '<div class="match-list">' + (matches.length ? matches.map((match, index) =>
    '<button data-action="go-match" data-index="' + index + '"><span>' + esc(match.title) + '</span><strong>' + esc(match.text) + "</strong></button>"
  ).join("") : '<p>已读前文中没有找到匹配的原句。</p>') + "</div>" :
    (busy ? '<p class="answer-status" role="status">正在结合书摘回答…</p>' : error ? '<p class="answer-error" role="alert">' + esc(error) +
      '</p><button class="text-button" data-action="retry">再试一次</button>' :
      answer ? '<div class="answer-text"><span class="source">' + esc(answer.label) + '</span><p>' + esc(answer.text) + "</p>" +
        (answer.evidence?.length ? '<div class="evidence">' + answer.evidence.map(({ quote }, index) =>
          '<button class="text-button" data-action="go-evidence" data-index="' + index + '">原文「' + esc(quote) + '」 ' + icon("arrow") + "</button>"
        ).join("") + "</div>" : "") + "</div>" : "");
  const follow = modelConfigured
    ? '<form id="follow-form" class="follow-form"><input name="question" required maxlength="500" aria-label="继续追问" placeholder="继续追问这段文字…" value="' +
      esc(followup) + '"><button class="icon-button send" aria-label="发送" ' + (busy ? "disabled" : "") + ">" + icon("send") + "</button></form>"
    : '<button class="text-button configure" data-action="settings">接入 AI 模型后可继续追问 ' + icon("next") + "</button>";
  dialog(sheetHeader("页间伴读", '<button class="text-button redraw" data-action="redraw">重划</button>') + '<blockquote class="selection-quote">“' + esc(quote) + '”</blockquote>' + tools +
    '<div class="answer-content" aria-live="polite">' + response + '</div><div class="answer-footer">' + follow +
    '<button class="button save-button" data-action="save-note" ' + (busy ? "disabled" : "") + '>' + icon(saved ? "check" : "bookmark") +
    (saved ? "更新摘记" : "存入疑问本") + "</button></div>", "伴读答疑", "answer-sheet");
}

async function ask(kind, question = "") {
  const current = selection;
  if (!current) return;
  await modelReady;
  if (selection !== current) return;
  current.controller?.abort();
  current.mode = kind;
  current.error = "";
  current.followup = question;
  current.busy = false;
  if (!question) current.history = [];
  if (kind === "earlier") {
    current.matches = searchEarlier(current.book, current.anchor, current.quote, progressOf(current.book)?.seen);
  } else if (!modelConfigured) {
    current.answer = localAnswer(current.book, current.anchor, kind);
  } else {
    const controller = new AbortController();
    current.controller = controller;
    current.busy = true;
    current.answer = null;
    answerScreen();
    try {
      const seen = progressOf(current.book)?.seen?.[current.anchor.chapter];
      const text = await requestAnswer(buildPrompt(current.book, current.anchor, kind, question, current.history, seen), controller.signal);
      if (selection !== current || controller.signal.aborted) return;
      current.answer = { label: "AI 解读", text, evidence: answerEvidence(current.book, current.anchor, text, seen) };
      if (question) current.history.push({ role: "user", content: question });
      current.history.push({ role: "assistant", content: text });
      current.followup = "";
    } catch (error) {
      if (selection !== current || controller.signal.aborted) return;
      current.error = error.message;
    }
    current.busy = false;
  }
  answerScreen();
}

function saveNote() {
  const current = selection;
  let note = matchingNote(current);
  const previous = state.notes;
  const result = current.mode === "earlier"
    ? (current.matches.length ? { label: "前文检索", text: current.matches[0].text } : null) : current.answer;
  const lastQuestion = current.history.findLast(message => message.role === "user")?.content;
  const question = lastQuestion || (current.mode === "unpack" ? "这段内容的思路是怎样的？" : "");
  note = {
    ...note,
    id: note?.id || crypto.randomUUID(), bookId: current.book.id, anchor: current.anchor, quote: current.quote,
    answer: result?.text || note?.answer || "", label: result?.label || note?.label || "",
    question: result ? question : note?.question || "", memo: note?.memo || "", updated: Date.now()
  };
  state.notes = [...state.notes.filter(item => item.id !== note.id), note];
  if (!commit()) {
    state.notes = previous;
    return;
  }
  answerScreen();
  showNotice("已保存到疑问本");
}

function openReaderSheet(name) {
  if (reader.draft) toggleInk(false);
  closeOverlay();
  sheet = name;
}

function contentsTabs(tab) {
  return '<div class="answer-tabs reader-section-tabs"><button data-action="contents" aria-pressed="' + (tab === "chapters") +
    '">' + (reader.book.format === "pdf" ? "页面" : "章节") +
    '</button><button data-action="bookmarks" aria-pressed="' + (tab === "bookmarks") + '">书签</button></div>';
}

function openContents() {
  openReaderSheet("contents");
  const jump = reader.book.format === "pdf" ? '<form id="pdf-page-form" class="search-form"><input name="page" type="number"' +
    ' min="1" max="' + reader.book.chapters.length + '" value="' + (reader.chapter + 1) + '" required aria-label="页码">' +
    '<button type="submit" class="button">跳到此页</button></form>' : "";
  dialog(sheetHeader("目录") + contentsTabs("chapters") + jump + '<div class="contents-list">' + reader.book.chapters.map((part, chapter) =>
    '<button data-action="go-chapter" data-index="' + chapter + '" ' + (chapter === reader.chapter ? 'aria-current="true"' : "") + '><span>' +
    String(chapter + 1).padStart(2, "0") + '</span><strong>' + esc(part.title) + '</strong>' + icon("next") + "</button>"
  ).join("") + "</div>", "目录");
}

function toggleBookmark() {
  if (reader.draft) toggleInk(false);
  const block = visibleBlock();
  if (!block && reader.book.format !== "pdf") return;
  const index = Number(block?.dataset.block ?? -1);
  const { book, chapter } = reader;
  const bookmarks = state.bookmarks[book.id] || [];
  const existing = bookmarks.find(item => item.chapter === chapter && item.index === index);
  state.bookmarks[book.id] = existing
    ? bookmarks.filter(item => item.id !== existing.id)
    : [{ id: crypto.randomUUID(), chapter, index }, ...bookmarks];
  if (!commit()) { state.bookmarks[book.id] = bookmarks; return; }
  syncBookmark(index);
  showNotice(existing ? "已移除书签" : "已添加书签");
}

function openBookmarks() {
  openReaderSheet("bookmarks");
  const { book } = reader;
  const bookmarks = state.bookmarks[book.id] || [];
  dialog(sheetHeader("目录") + contentsTabs("bookmarks") + (bookmarks.length
    ? '<div class="match-list bookmark-list">' + bookmarks.map(({ id, chapter, index }) => {
      const part = book.chapters[chapter];
      const preview = part.blocks[index]?.text.slice(0, 86);
      return '<button data-action="go-bookmark" data-id="' + esc(id) + '"><span>' + esc(part.title) + '</span>' +
        (preview ? '<strong>' + esc(preview) + '</strong>' : "") + '</button>';
    }).join("") + '</div>'
    : '<div class="sheet-empty"><p>这本书还没有书签。</p><p>点阅读器右上角的书签图标，标记当前位置。</p></div>'), "书签");
}

function goBookmark(id) {
  const bookmark = state.bookmarks[reader.book.id]?.find(item => item.id === id);
  if (!bookmark) return;
  const { chapter, index } = bookmark;
  const text = reader.book.chapters[chapter].blocks[index]?.text;
  visitLocation(text ? { chapter, start: { index, offset: 0 }, end: { index, offset: Math.min(text.length, 28) } } : { chapter });
}

function openBookSearch() {
  const scrollTop = window.scrollY;
  openReaderSheet("book-search");
  reader.search = { results: [], scrollTop };
  dialog(sheetHeader("本书搜索") + '<form id="book-search-form" class="search-form"><input name="phrase" type="search"' +
    ' maxlength="100" required aria-label="搜索正文" placeholder="搜索人物、词语或句子"><button class="primary" type="submit">查找</button></form>' +
    '<div id="book-search-results" aria-live="polite"></div>', "本书搜索", "search-sheet");
  overlay.querySelector("[name=phrase]").focus({ preventScroll: true });
}

function showBookSearch(query) {
  if (!query.trim()) return;
  const { matches, truncated } = searchBook(reader.book, query);
  reader.search.results = matches;
  const summary = matches.length ? (truncated ? "显示前 " + matches.length + " 处" : "找到 " + matches.length + " 处") : "没有找到这段文字。";
  overlay.querySelector("#book-search-results").innerHTML = '<p class="search-summary">' + summary + '</p>' +
    (matches.length ? '<div class="match-list">' + matches.map(({ title, before, phrase, after }, index) =>
      '<button data-action="go-search-result" data-index="' + index + '"><span>' + esc(title) +
      '</span><strong>' + esc(before) + '<mark>' + esc(phrase) + '</mark>' + esc(after) + '</strong></button>'
    ).join("") + '</div>' : "");
  overlay.querySelector("[name=phrase]").blur();
}

function openNoteEditor(note) {
  if (!note) return;
  sheet = "note";
  dialog(sheetHeader("编辑笔记") + '<form id="note-form" data-id="' + esc(note.id) + '"><blockquote class="selection-quote">' + esc(note.quote) +
    '</blockquote><label>笔记<textarea name="memo" rows="4" maxlength="3000" placeholder="写下自己的理解…">' + esc(note.memo) + '</textarea></label>' +
    '<div class="form-actions"><button class="primary" type="submit">保存笔记</button><button class="text-button muted" type="button" data-action="delete-note" data-id="' +
    esc(note.id) + '">删除摘记</button></div></form>', "编辑笔记");
}

function openReaderFont() {
  openReaderSheet("font");
  dialog(sheetHeader("阅读外观") + '<div class="preferences">' + readingPreferences() + '</div>', "阅读外观");
}

function adjustProseClass(oldClass, newClass) {
  if (route !== "reader" || oldClass === newClass) return;
  const reference = visibleBlock();
  const offset = reference?.getBoundingClientRect().top;
  document.querySelector("#surface")?.classList.replace(oldClass, newClass);
  if (reference) window.scrollBy(0, reference.getBoundingClientRect().top - offset);
}

function resizeFont(delta) {
  const previous = state.font;
  state.font = Math.max(15, Math.min(27, previous + delta));
  commit();
  adjustProseClass("font-" + previous, "font-" + state.font);
  (sheet ? overlay : app).querySelector("output").textContent = state.font + " px";
}

function setReadingPreference(name, value) {
  const previous = state[name];
  state[name] = value;
  if (!commit()) { state[name] = previous; return; }
  if (name === "theme") applyTheme();
  else adjustProseClass("spacing-" + previous, "spacing-" + value);
  const controls = (sheet ? overlay : app).querySelectorAll('[data-action="reading-' + name + '"]');
  controls.forEach(button => button.setAttribute("aria-pressed", String(button.dataset.value === value)));
}

function acceptConnection(connection) {
  modelConfigured = connection.configured;
  modelError = "";
  if (modelConfigured) {
    state.endpoint = connection.endpoint;
    state.model = connection.model;
  }
}

async function clearModelKey(button) {
  button.disabled = true;
  try {
    await modelReady;
    acceptConnection(await modelSettings("DELETE"));
    if (route === "settings") paint();
    showNotice("已移除保存的密钥");
  } catch (error) {
    showNotice(error.message);
  } finally {
    button.disabled = false;
  }
}

document.addEventListener("click", event => {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const { action, book, id, index, value } = button.dataset;
  const note = state.notes.find(item => item.id === id);
  switch (action) {
    case "library": case "notes": case "settings": navigate(action); break;
    case "import": fileInput.click(); break;
    case "open-book": openReader(book); break;
    case "ink": submitInk(); break;
    case "cancel-ink": toggleInk(false); break;
    case "undo-ink": if (reader.draft) { reader.draft.strokes.pop(); updateInkDraft(); } break;
    case "pause-ink": if (reader.draft) { reader.draft.paused = !reader.draft.paused; updateInkDraft(); } break;
    case "contents": openContents(); break;
    case "bookmarks": openBookmarks(); break;
    case "toggle-bookmark": toggleBookmark(); break;
    case "go-bookmark": goBookmark(id); break;
    case "pdf-mode": switchPdfMode(); break;
    case "pdf-zoom": {
      const viewer = button.closest("[data-pdf-view]");
      showPdfView(viewer, viewer.dataset.zoom === "1" ? 2 : 1);
      break;
    }
    case "book-search": openBookSearch(); break;
    case "go-search-result": {
      const result = reader.search?.results[Number(index)];
      if (result) visitLocation(result.anchor, reader.search.scrollTop);
      break;
    }
    case "reader-font": openReaderFont(); break;
    case "previous": openReader(reader.book.id, reader.chapter - 1, null, reader.returnPoint); break;
    case "next": openReader(reader.book.id, reader.chapter + 1, null, reader.returnPoint); break;
    case "go-chapter": openReader(reader.book.id, Number(index), null, reader.returnPoint); break;
    case "close": closeOverlay(); break;
    case "redraw": toggleInk(true); break;
    case "explain": case "unpack": case "earlier": ask(action); break;
    case "retry": ask(selection.mode, selection.followup); break;
    case "save-note": saveNote(); break;
    case "edit-note": openNoteEditor(note); break;
    case "go-note": if (note) openReader(note.bookId, note.anchor.chapter, note.anchor); break;
    case "go-match": followReference(selection?.matches[Number(index)]?.anchor); break;
    case "go-evidence": followReference(selection?.answer?.evidence?.[Number(index)]?.anchor); break;
    case "return-to-question": returnToReadingPoint(); break;
    case "reset-notes": noteFilter.query = ""; noteFilter.bookId = ""; paint(); break;
    case "start-review": startReview(visibleNotes().filter(isReviewable)); break;
    case "repeat-review": if (review) startReview(review.again); break;
    case "reveal-review": if (review) { review.revealed = true; paint(); } break;
    case "mark-again": markReview("again"); break;
    case "mark-known": markReview("known"); break;
    case "delete-note": {
      if (!window.confirm("删除这一条摘记？")) break;
      const previous = state.notes;
      state.notes = state.notes.filter(item => item.id !== id);
      if (commit()) { closeOverlay(); paint(); }
      else state.notes = previous;
      break;
    }
    case "font-smaller": resizeFont(-1); break;
    case "font-larger": resizeFont(1); break;
    case "reading-theme": setReadingPreference("theme", value); break;
    case "reading-spacing": setReadingPreference("spacing", value); break;
    case "clear-key": clearModelKey(button); break;
  }
});

document.addEventListener("input", event => {
  if (route !== "notes" || event.target.id !== "notes-search") return;
  noteFilter.query = event.target.value;
  refreshNoteResults();
});

document.addEventListener("change", event => {
  if (route !== "notes" || event.target.id !== "notes-book") return;
  noteFilter.bookId = event.target.value;
  refreshNoteResults();
});

document.addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.target;
  const data = new FormData(form);
  if (form.id === "book-search-form") showBookSearch(data.get("phrase"));
  if (form.id === "pdf-page-form") {
    const chapter = Number(data.get("page")) - 1;
    if (Number.isInteger(chapter) && chapter >= 0 && chapter < reader.book.chapters.length) {
      openReader(reader.book.id, chapter, null, reader.returnPoint);
    }
  }
  if (form.id === "model-form") {
    const button = form.querySelector('[type="submit"]');
    if (button.disabled) return;
    button.disabled = true;
    try {
      const endpoint = safeEndpoint(data.get("endpoint").trim());
      const key = data.get("key").trim();
      const model = data.get("model").trim();
      if (!model) throw new Error("请填写模型名称。");
      await modelReady;
      acceptConnection(await modelSettings("PUT", { endpoint, model, key }));
      form.reset();
      if (commit()) showNotice("模型设置已保存");
      if (route === "settings") paint();
    } catch (error) {
      showNotice(error.message);
    } finally {
      button.disabled = false;
    }
  }
  if (form.id === "follow-form") {
    const question = data.get("question").trim();
    if (question) ask(selection.mode === "earlier" ? "explain" : selection.mode, question);
  }
  if (form.id === "note-form") {
    const note = state.notes.find(item => item.id === form.dataset.id);
    if (!note) return;
    const previous = note.memo;
    note.memo = data.get("memo").trim();
    if (commit()) { closeOverlay(); paint(); }
    else note.memo = previous;
  }
});

fileInput.addEventListener("change", async () => {
  const file = fileInput.files[0];
  fileInput.value = "";
  if (!file || importPending) return;
  const isPdf = /\.pdf$/i.test(file.name) || file.type === "application/pdf";
  if (!isPdf && !/\.epub$/i.test(file.name)) { showNotice("请选择 EPUB 或 PDF 文件。"); return; }
  importPending = true;
  if (route === "library") paint();
  try {
    const imported = isPdf ? await importPdf(file) : await importEpub(file);
    const book = books.find(item => item.id === imported.id) || imported;
    if (book === imported) {
      await saveBook(book);
      books.push(book);
    }
    showNotice("已导入《" + book.title + "》");
    openReader(book.id);
  } catch (error) {
    showNotice(error.message || "导入失败，请重试。");
  } finally {
    importPending = false;
    if (route === "library") paint();
  }
});

document.addEventListener("keyup", event => {
  if (event.key === "Escape") window.yeroomBack();
  if (reader && !reader.draft && !sheet && event.key === "Enter") {
    const surface = document.querySelector("#surface");
    const nativeSelection = window.getSelection();
    const anchor = surface && nativeSelection?.rangeCount && anchorFromRange(surface, reader.chapter, nativeSelection.getRangeAt(0));
    if (anchor) { nativeSelection.removeAllRanges(); openAnswer(anchor); }
  }
});

window.yeroomBack = () => {
  if (sheet) { closeOverlay(); return true; }
  if (reader?.draft) { toggleInk(false); return true; }
  if (reader?.returnPoint) { returnToReadingPoint(); return true; }
  if (route === "review") { navigate("notes"); return true; }
  if (route !== "library") { navigate("library"); return true; }
  return false;
};

window.addEventListener("scroll", () => {
  if (route !== "reader") return;
  readingActivity();
  clearTimeout(progressTimer);
  progressTimer = setTimeout(remember, 200);
}, { passive: true });
window.addEventListener("pointerdown", readingActivity, { passive: true });
window.addEventListener("keydown", readingActivity);
window.addEventListener("pagehide", () => {
  pauseReadingClock();
  remember();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) pauseReadingClock();
  else startReadingClock();
});
window.addEventListener("yeroom-native-pause", () => { nativeActive = false; pauseReadingClock(); });
window.addEventListener("yeroom-native-resume", () => { nativeActive = true; startReadingClock(); });
setInterval(flushReadingClock, 15_000);
systemTheme.addEventListener("change", applyTheme);
window.addEventListener("yeroom-system-theme", applyTheme);
applyTheme();

paint();
modelReady = modelSettings("GET").then(acceptConnection).catch(error => { modelError = error.message; }).finally(() => {
  if (route === "settings" && !app.querySelector("#model-form input:focus")) paint();
});
loadBooks().then(imported => {
  const merged = new Map([...samples, ...imported, ...books].map(book => [book.id, book]));
  books = [...merged.values()];
  if (route === "library" || route === "notes") paint();
}).catch(() => showNotice("暂时无法读取本机书架。"));
