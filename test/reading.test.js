import test from "node:test";
import assert from "node:assert/strict";
import { answerEvidence, buildPrompt, searchEarlier, selectedText, mergeSelection, safeEndpoint, filterNotes, isReviewable, reviewQuestion, searchBook, addReadingTime, readingWeek } from "../web/data.js";
import { ZipArchive } from "../web/epub.js";
import { pdfTextBlocks } from "../web/pdf.js";

const makeChapter = (title, ...text) => ({ title, blocks: text.map(text => ({ text })) });
const book = {
  title: "测试读本",
  chapters: [
    makeChapter("第一节", "她收起那封信。", "这封信的作者是井然。"),
    makeChapter("第二节", "他捡到那封信。", "桌上摊开着那封信。", "这封信里的秘密终于揭晓。")
  ]
};
const anchor = { chapter: 1, start: { index: 1, offset: 5 }, end: { index: 1, offset: 8 } };

test("extracts a selection that crosses paragraph boundaries", () => {
  assert.equal(selectedText(book, { ...anchor, start: { index: 0, offset: 3 } }), "那封信。\n桌上摊开着那封信");
});

test("earlier search excludes later text and unseen portions of other chapters", () => {
  const results = searchEarlier(book, anchor, "那封信", { 0: 0, 1: 2 });
  assert.deepEqual(results.map(result => result.text), ["他捡到那封信。", "她收起那封信。"]);
  for (const result of results) assert.equal(selectedText(book, result.anchor), "那封信");
});

test("answer prompts and jump targets respect the supplied read limit", () => {
  const prompt = buildPrompt(book, anchor, "explain", "", [], 1);
  assert.match(prompt[1].content, /桌上摊开着那封信/);
  assert.doesNotMatch(prompt[1].content, /秘密终于揭晓/);
  const refs = answerEvidence(book, anchor, "见「他捡到」与「秘密终于揭晓」和「不存在的引用」。", 1);
  assert.deepEqual(refs.map(ref => selectedText(book, ref.anchor)), ["他捡到"]);
});

test("normalizes compatible model endpoints and rejects unsafe schemes", () => {
  assert.equal(safeEndpoint("https://example.test/v1/"), "https://example.test/v1/chat/completions");
  assert.equal(safeEndpoint("https://example.test/v1/chat/completions"), "https://example.test/v1/chat/completions");
  assert.throws(() => safeEndpoint("http://example.test"));
  assert.throws(() => safeEndpoint("https://user:pass@example.test"));
});

test("rejects a truncated archive with a readable import error", () => {
  assert.throws(() => new ZipArchive(new ArrayBuffer(16)), /有效的 EPUB/);
});

test("finds older and newer notes by book, reading text, question, and personal memo", () => {
  const library = [{ id: "a", title: "旧信" }, { id: "b", title: "新书" }];
  const old = { bookId: "a", quote: "那封信", memo: "语言很直接" };
  const newer = { bookId: "b", quote: "第二封信", question: "Why now?" };
  assert.deepEqual(filterNotes([old, newer], library, "", "信"), [newer, old]);
  assert.deepEqual(filterNotes([old, newer], library, "a", "旧信 直接"), [old]);
  assert.deepEqual(filterNotes([old, newer], library, "", "why"), [newer]);
  assert.deepEqual(filterNotes([old, newer], library, "a", "why"), []);
});

test("review cards preserve a saved question and require an answer worth recalling", () => {
  assert.equal(isReviewable({ answer: "原文", label: "原文上下文" }), false);
  assert.equal(isReviewable({ answer: "原文", label: "原文上下文", memo: "我自己的解释" }), true);
  assert.equal(isReviewable({ answer: "既有讲解", label: "示例讲解" }), true);
  assert.equal(reviewQuestion({ question: "为什么改口？", label: "AI 解读" }), "为什么改口？");
  assert.match(reviewQuestion({ label: "前文检索" }), /前文/);
});

test("searches the full book in reading order and preserves exact locations", () => {
  const result = searchBook(book, "那封信");
  assert.deepEqual(result.matches.map(match => match.anchor.chapter), [0, 1, 1]);
  assert.equal(result.truncated, false);
  for (const match of result.matches) assert.equal(selectedText(book, match.anchor), "那封信");
  const limited = searchBook(book, "那封信", 2);
  assert.equal(limited.matches.length, 2);
  assert.equal(limited.truncated, true);
  const literal = { chapters: [makeChapter("Letters", "(A.) and [b]") ] };
  const exact = searchBook(literal, "(a.)").matches[0];
  assert.equal(selectedText(literal, exact.anchor), "(A.)");
});

test("splits a session across local midnight and produces a seven-day window", () => {
  const log = {};
  const start = new Date(2026, 0, 31, 23, 59, 58);
  const end = new Date(2026, 1, 1, 0, 0, 5);
  addReadingTime(log, start.getTime(), end.getTime());
  const week = readingWeek(log, end);
  assert.equal(week.length, 7);
  assert.deepEqual(week.slice(-2).map(({ key, milliseconds }) => [key, milliseconds]), [
    ["2026-01-31", 2000],
    ["2026-02-01", 5000]
  ]);
});

test("keeps nonadjacent strokes distinct and merges overlaps in reading order", () => {
  const second = { start: { index: 1, offset: 5 }, end: { index: 1, offset: 8 } };
  const first = { start: { index: 0, offset: 0 }, end: { index: 0, offset: 4 } };
  const overlapping = { start: { index: 0, offset: 3 }, end: { index: 0, offset: 6 } };
  const anchor = mergeSelection(1, [second, overlapping, first]);
  assert.equal(anchor.ranges.length, 2);
  assert.equal(selectedText(book, anchor), "他捡到那封信\n…\n那封信");
  assert.equal(mergeSelection(1, [first, overlapping]).ranges, undefined);
  assert.equal(mergeSelection(1, []), null);
});

test("reflows nearby PDF lines and keeps indented or separated paragraphs distinct", () => {
  const item = (str, x, y, width, hasEOL = true) => ({ str, height: 14, width, transform: [14, 0, 0, 14, x, y], hasEOL });
  const blocks = pdfTextBlocks([
    item("文字可以跨", 40, 720, 70), item("行查找。", 40, 700, 56),
    item("Read", 58, 680, 25, false), item("this", 92, 680, 20),
    item("next time", 58, 660, 50),
    item("新的段落。", 40, 610, 70)
  ]);
  assert.deepEqual(blocks.map(block => block.text), ["文字可以跨行查找。", "Read this next time", "新的段落。"]);
});
