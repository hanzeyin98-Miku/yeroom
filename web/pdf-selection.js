import { comparePosition } from "./data.js";

function readingCharacters(blocks) {
  const positions = [];
  for (const [index, block] of blocks.entries()) {
    let start = 0;
    for (const character of block.text) {
      const end = start + character.length;
      if (!/^\s$/u.test(character)) positions.push({ character, index, start, end });
      start = end;
    }
  }
  return positions;
}

export function layoutFromPdf(content, viewport, blocks, transform) {
  const positions = readingCharacters(blocks);
  const measure = document.createElement("canvas").getContext("2d");
  const glyphs = [];
  let cursor = 0;
  for (const item of content.items) {
    if (!item.str?.trim()) continue;
    const matrix = transform(viewport.transform, item.transform);
    const style = content.styles[item.fontName] || {};
    const angle = Math.atan2(matrix[1], matrix[0]) + (style.vertical ? Math.PI / 2 : 0);
    const height = Math.hypot(matrix[2], matrix[3]);
    const ascent = height * (style.ascent ?? (style.descent == null ? 0.85 : 1 + style.descent));
    const spanWidth = (style.vertical ? item.height : item.width) * viewport.scale;
    measure.font = Math.max(1, height) + "px " + (style.fontFamily || "sans-serif");
    const characters = Array.from(item.str);
    const advances = characters.map(character => Math.max(0.01, measure.measureText(character).width));
    const stretch = spanWidth / advances.reduce((total, advance) => total + advance, 0);
    let offset = 0;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    for (const [i, character] of characters.entries()) {
      const width = advances[i] * stretch;
      const distance = item.dir === "rtl" && !style.vertical ? spanWidth - offset - width : offset;
      if (!/^\s$/u.test(character)) {
        const next = positions.slice(cursor, cursor + 12).findIndex(position => position.character === character);
        if (next >= 0) {
          const position = positions[cursor + next];
          cursor += next + 1;
          if (width > 0 && height > 0) {
            glyphs.push({ ...position, x: matrix[4] + ascent * sin + distance * cos, y: matrix[5] - ascent * cos + distance * sin,
              width, height, angle, rtl: item.dir === "rtl" && !style.vertical });
          }
        }
      }
      offset += width;
    }
  }
  return { width: viewport.width, height: viewport.height, glyphs };
}

export function layoutFromOcr(data, width, height) {
  const blocks = [];
  const glyphs = [];
  for (const group of data.blocks || []) {
    for (const paragraph of group.paragraphs || []) {
      for (const line of paragraph.lines || []) {
        let text = "";
        const index = blocks.length;
        for (const word of line.words || []) {
          const symbols = (word.symbols?.length ? word.symbols : [word]).filter(symbol => symbol.text?.trim());
          if (!symbols.length) continue;
          if (/[A-Za-z0-9]$/.test(text) && /^[A-Za-z0-9]/.test(word.text)) text += " ";
          for (const symbol of symbols) {
            const string = symbol.text.trim();
            const start = text.length;
            text += string;
            const box = symbol.bbox;
            if (!box) continue;
            const chars = Array.from(string);
            const cell = (box.x1 - box.x0) / chars.length;
            let offset = start;
            for (const [i, char] of chars.entries()) {
              const end = offset + char.length;
              glyphs.push({ x: box.x0 + i * cell, y: box.y0, width: cell, height: box.y1 - box.y0, angle: 0,
                index, start: offset, end });
              offset = end;
            }
          }
        }
        if (text) blocks.push({ type: "p", text });
      }
    }
  }
  return { blocks, layout: { width, height, glyphs } };
}

export function hitPdfText(layout, bounds, point) {
  if (!layout?.glyphs.length || !bounds.width || !bounds.height) return null;
  const x = (point.x - bounds.left) * layout.width / bounds.width;
  const y = (point.y - bounds.top) * layout.height / bounds.height;
  const tolerance = 18 * layout.height / bounds.height;
  let best;
  for (const glyph of layout.glyphs) {
    const cos = Math.cos(glyph.angle);
    const sin = Math.sin(glyph.angle);
    const dx = x - glyph.x;
    const dy = y - glyph.y;
    const along = dx * cos + dy * sin;
    const below = -dx * sin + dy * cos;
    const horizontal = Math.max(-along, along - glyph.width, 0);
    const vertical = Math.abs(below - glyph.height - tolerance * 0.12);
    if (vertical > Math.max(glyph.height * 0.83, tolerance * 0.62) || horizontal > tolerance * 1.65) continue;
    const score = vertical + horizontal * 0.72;
    if (!best || best.score > score) {
      const secondHalf = along >= glyph.width / 2;
      best = { score, index: glyph.index, offset: secondHalf !== Boolean(glyph.rtl) ? glyph.end : glyph.start };
    }
  }
  return best && { index: best.index, offset: best.offset };
}

export function paintPdfText(canvas, layout, anchor) {
  const context = canvas.getContext("2d");
  context.clearRect(0, 0, canvas.width, canvas.height);
  if (!layout || !anchor) return;
  const ranges = anchor.ranges || [anchor];
  context.save();
  context.scale(canvas.width / layout.width, canvas.height / layout.height);
  context.fillStyle = "rgba(245, 194, 64, .45)";
  for (const glyph of layout.glyphs) {
    const start = { index: glyph.index, offset: glyph.start };
    const end = { index: glyph.index, offset: glyph.end };
    if (!ranges.some(range => comparePosition(range.start, end) < 0 && comparePosition(start, range.end) < 0)) continue;
    context.save();
    context.translate(glyph.x, glyph.y);
    context.rotate(glyph.angle);
    context.fillRect(0, 0, glyph.width + 0.1, glyph.height);
    context.restore();
  }
  context.restore();
}
