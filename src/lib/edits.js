// Annotations drawn on the review page. A shape is a plain object in image
// pixels, so it can be saved, shown as SVG and drawn onto the exported image.
// No chrome.* or DOM access in this file.
//
//   { type: 'box' | 'highlight' | 'redact', x, y, w, h, color, size }
//   { type: 'arrow', x1, y1, x2, y2, color, size }
//   { type: 'pen', points: [[x, y], ...], color, size }
//   { type: 'text', x, y, text, color, size }      size is the font size

export const EMPTY = Object.freeze({ shapes: [], crop: null });

// A rectangle between two corners, in whole pixels, kept inside the image.
export function rectFrom(a, b, width, height) {
  const cl = (v, hi) => Math.round(Math.min(hi, Math.max(0, v)));
  const x1 = cl(Math.min(a.x, b.x), width);
  const x2 = cl(Math.max(a.x, b.x), width);
  const y1 = cl(Math.min(a.y, b.y), height);
  const y2 = cl(Math.max(a.y, b.y), height);
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

// The three points of an arrow's head, and where its line should end so it
// doesn't poke out of the tip.
export function arrowHead({ x1, y1, x2, y2, size }) {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const len = Math.min(size * 4.5, Math.hypot(x2 - x1, y2 - y1));
  const wing = (d) => [x2 - len * Math.cos(angle + d), y2 - len * Math.sin(angle + d)];
  return {
    points: [[x2, y2], wing(0.45), wing(-0.45)],
    end: [x2 - len * 0.7 * Math.cos(angle), y2 - len * 0.7 * Math.sin(angle)],
  };
}

export const FONT = '600 {}px system-ui, sans-serif';

export function drawShape(ctx, s) {
  ctx.save();
  ctx.strokeStyle = ctx.fillStyle = s.color;
  ctx.lineWidth = s.size;
  ctx.lineCap = ctx.lineJoin = 'round';
  if (s.type === 'box') {
    ctx.strokeRect(s.x, s.y, s.w, s.h);
  } else if (s.type === 'highlight') {
    ctx.globalAlpha = 0.35;
    ctx.fillRect(s.x, s.y, s.w, s.h);
  } else if (s.type === 'redact') {
    ctx.fillStyle = '#000';
    ctx.fillRect(s.x, s.y, s.w, s.h);
  } else if (s.type === 'arrow') {
    const head = arrowHead(s);
    ctx.beginPath();
    ctx.moveTo(s.x1, s.y1);
    ctx.lineTo(...head.end);
    ctx.stroke();
    ctx.beginPath();
    head.points.forEach((p, i) => (i ? ctx.lineTo(...p) : ctx.moveTo(...p)));
    ctx.closePath();
    ctx.fill();
  } else if (s.type === 'pen') {
    ctx.beginPath();
    s.points.forEach((p, i) => (i ? ctx.lineTo(...p) : ctx.moveTo(...p)));
    ctx.stroke();
  } else if (s.type === 'text') {
    ctx.font = FONT.replace('{}', s.size);
    ctx.textBaseline = 'alphabetic';
    ctx.fillText(s.text, s.x, s.y);
  }
  ctx.restore();
}

export const hasEdits = (e) => Boolean(e && (e.shapes.length || e.crop));

// Undo and redo over whole states, which are never changed in place.
export function createHistory(initial) {
  let states = [initial || EMPTY];
  let at = 0;
  return {
    get state() { return states[at]; },
    get canUndo() { return at > 0; },
    get canRedo() { return at < states.length - 1; },
    push(next) { states = [...states.slice(0, at + 1), next]; at++; },
    undo() { if (at > 0) at--; },
    redo() { if (at < states.length - 1) at++; },
  };
}
