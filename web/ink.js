import { comparePosition } from "./data.js";

function caretAt(block, line, x) {
  const node = block.firstChild;
  const inside = Math.min(line.right - 0.2, Math.max(line.left + 0.2, x));
  const y = (line.top + line.bottom) / 2;
  const caret = document.caretPositionFromPoint?.(inside, y);
  if (caret?.offsetNode === node) return caret.offset;
  const nativeRange = document.caretRangeFromPoint?.(inside, y);
  if (nativeRange?.startContainer === node) return nativeRange.startOffset;

  // Some WebViews omit a caret in trailing whitespace or with selection disabled.
  const glyph = document.createRange();
  let offset = 0;
  let bestDistance = Infinity;
  let closest = null;
  for (const character of node.textContent) {
    const end = offset + character.length;
    glyph.setStart(node, offset);
    glyph.setEnd(node, end);
    const rect = glyph.getBoundingClientRect();
    if (Math.abs((rect.top + rect.bottom) / 2 - y) < 4) {
      const before = Math.abs(rect.left - x);
      const after = Math.abs(rect.right - x);
      const distance = Math.min(before, after);
      if (distance < bestDistance) {
        closest = before < after ? offset : end;
        bestDistance = distance;
      }
    }
    offset = end;
  }
  return closest;
}

function anchorAt(surface, point) {
  let best;
  const range = document.createRange();
  for (const block of surface.querySelectorAll("[data-block]")) {
    const bounds = block.getBoundingClientRect();
    if (point.y < bounds.top - 26 || point.y > bounds.bottom + 32 || !block.firstChild) continue;
    range.selectNodeContents(block);
    for (const rect of range.getClientRects()) {
      const horizontal = Math.max(rect.left - point.x, point.x - rect.right, 0);
      const baseline = rect.bottom + 3;
      const vertical = Math.abs(baseline - point.y);
      if (vertical > Math.max(22, rect.height) || horizontal > 52) continue;
      const score = vertical + horizontal * 0.24;
      if (!best || score < best.score) best = { rect, block, score };
    }
  }
  if (!best) return null;
  const { rect, block } = best;
  const offset = caretAt(block, rect, point.x);
  return offset == null ? null : { index: Number(block.dataset.block), offset };
}

function strokeEndpoint(positionAt, samples, direction) {
  const start = direction > 0 ? 0 : samples.length - 1;
  const end = start + direction * Math.min(5, samples.length);
  for (let index = start; index !== end; index += direction) {
    const anchor = positionAt(samples[index]);
    if (anchor) return anchor;
  }
  return null;
}

export function anchorFromRange(surface, chapter, range) {
  if (!range || range.collapsed || !surface.contains(range.startContainer) || !surface.contains(range.endContainer)) return null;
  const first = range.startContainer.parentElement?.closest("[data-block]");
  const last = range.endContainer.parentElement?.closest("[data-block]");
  if (!first || !last || first.firstChild !== range.startContainer || last.firstChild !== range.endContainer) return null;
  return { chapter, start: { index: Number(first.dataset.block), offset: range.startOffset },
    end: { index: Number(last.dataset.block), offset: range.endOffset } };
}

export function paintAnchor(surface, anchor) {
  CSS.highlights?.delete("active-ink");
  surface?.querySelectorAll(".marked-block").forEach(block => block.classList.remove("marked-block"));
  if (!surface || !anchor) return;
  const ranges = [];
  for (const { start, end } of anchor.ranges || [anchor]) {
    const first = surface.querySelector('[data-block="' + start.index + '"]')?.firstChild;
    const last = surface.querySelector('[data-block="' + end.index + '"]')?.firstChild;
    if (!first || !last) continue;
    if (!CSS.highlights || typeof Highlight !== "function") {
      for (let index = start.index; index <= end.index; index += 1) {
        surface.querySelector('[data-block="' + index + '"]')?.classList.add("marked-block");
      }
    } else {
      const range = document.createRange();
      range.setStart(first, Math.min(first.length, start.offset));
      range.setEnd(last, Math.min(last.length, end.offset));
      ranges.push(range);
    }
  }
  if (ranges.length) CSS.highlights.set("active-ink", new Highlight(...ranges));
}

export function bindInk(surface, canvas, options) {
  let stroke;
  let painter;
  const positionAt = options.positionAt || (point => anchorAt(surface, point));
  function point(event) { return { x: event.clientX, y: event.clientY }; }
  function clear() {
    painter?.clearRect(0, 0, window.innerWidth, window.innerHeight);
    stroke = null;
  }
  surface.addEventListener("pointerdown", event => {
    if (!options.isActive() || stroke || !event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    const scale = window.devicePixelRatio || 1;
    canvas.width = window.innerWidth * scale;
    canvas.height = window.innerHeight * scale;
    painter = canvas.getContext("2d");
    painter.scale(scale, scale);
    painter.lineWidth = 3;
    painter.lineCap = "round";
    painter.lineJoin = "round";
    painter.strokeStyle = getComputedStyle(surface).getPropertyValue("--ink-stroke").trim();
    const start = point(event);
    stroke = { pointer: event.pointerId, points: [start], last: start };
    surface.setPointerCapture(event.pointerId);
  });
  surface.addEventListener("pointermove", event => {
    if (stroke?.pointer !== event.pointerId) return;
    const next = point(event);
    painter.beginPath();
    painter.moveTo(stroke.last.x, stroke.last.y);
    painter.lineTo(next.x, next.y);
    painter.stroke();
    stroke.last = next;
    stroke.points.push(next);
  });
  surface.addEventListener("pointerup", event => {
    if (stroke?.pointer !== event.pointerId) return;
    const samples = stroke.points;
    const from = samples[0];
    const to = point(event);
    samples.push(to);
    clear();
    if (Math.hypot(to.x - from.x, to.y - from.y) < 7) return;
    const a = strokeEndpoint(positionAt, samples, 1);
    const b = strokeEndpoint(positionAt, samples, -1);
    if (!a || !b || comparePosition(a, b) === 0) {
      options.miss();
      return;
    }
    const [start, end] = comparePosition(a, b) < 0 ? [a, b] : [b, a];
    options.select({ chapter: options.chapter, start, end });
  });
  surface.addEventListener("pointercancel", clear);
  surface.addEventListener("lostpointercapture", clear);
  return clear;
}
