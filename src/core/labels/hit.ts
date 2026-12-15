// Card 2.12, D2: the label hit test. Pure: no DOM, no GL, no environment. It works in the label pass's own space:
// the labels are the output of toScreenLabel (anchor in y-down pixels, size in pixels) and the point is a canvas
// pixel. The box is taken in the label's own frame, so a rotated label is picked along its rotated extents.
import { labelLayout } from './layout.ts';
import { joinLineBreaks, type PlanLabel } from './plan.ts';

export type LabelMetric = Readonly<{ advance: number; ascent: number; descent: number }>;
export type MetricOf = (codePoint: number, sizePx: number, familyKey: string) => LabelMetric;
export type LabelBox = Readonly<{ ax: number; ay: number; halfW: number; up: number; down: number; angle: number }>;

const isFiniteNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

// The same field checks the frame plan applies (plan.ts keeps its copy private).
function fieldsValid(l: PlanLabel): boolean {
  return (
    typeof l.text === 'string' &&
    typeof l.anchor === 'object' &&
    l.anchor !== null &&
    isFiniteNumber(l.anchor.x) &&
    isFiniteNumber(l.anchor.y) &&
    isFiniteNumber(l.rotation) &&
    isFiniteNumber(l.curve) &&
    isFiniteNumber(l.size) &&
    isFiniteNumber(l.extraSpacingChar) &&
    l.size > 0 &&
    l.extraSpacingChar >= 0 &&
    isFiniteNumber(l.outlineSize) &&
    l.outlineSize >= 0 &&
    typeof l.familyKey === 'string' &&
    l.familyKey.length > 0 &&
    typeof l.outlineColour === 'string' &&
    l.outlineColour.length > 0 &&
    Array.isArray(l.colour) &&
    l.colour.length === 4 &&
    l.colour.every(isFiniteNumber)
  );
}

const advanceOk = (m: LabelMetric): boolean => isFiniteNumber(m.advance) && m.advance > 0;
const metricOk = (m: LabelMetric): boolean =>
  isFiniteNumber(m.ascent) &&
  isFiniteNumber(m.descent) &&
  m.ascent >= 0 &&
  m.descent >= 0 &&
  Math.ceil(m.ascent) + Math.ceil(m.descent) >= 1;

// The oriented box of a label that the pass would draw, or undefined when it would not draw it.
export function labelBox(label: PlanLabel, metric: MetricOf): LabelBox | undefined {
  if (!fieldsValid(label) || label.text.length === 0) return undefined;
  const text = joinLineBreaks(label.text);
  const metrics: LabelMetric[] = [];
  for (const ch of text) {
    metrics.push(metric(ch.codePointAt(0) as number, label.size, label.familyKey));
  }
  if (!metrics.every(advanceOk) || !metrics.every(metricOk)) return undefined;

  const layout = labelLayout(
    { position: label.anchor, rotation: label.rotation, size: label.size, curve: label.curve, extraSpacingChar: label.extraSpacingChar },
    metrics.map((m) => m.advance),
    { scale: 1 },
  );
  if (layout.mode === 'invalid' || layout.mode === 'empty') return undefined;

  // The chord length: each advance, plus the spacing once for each code point after the first (scale 1).
  let length = 0;
  metrics.forEach((m, i) => {
    length += m.advance;
    if (i > 0) length += label.extraSpacingChar;
  });
  let up = 0;
  let down = 0;
  for (const m of metrics) {
    up = Math.max(up, Math.ceil(m.ascent));
    down = Math.max(down, Math.ceil(m.descent));
  }
  return {
    ax: label.anchor.x,
    ay: label.anchor.y,
    halfW: length / 2,
    up,
    down,
    angle: (label.rotation * Math.PI) / 180,
  };
}

// Whether a canvas point lies in the box widened by slack on each side. The point is rotated into the label's
// frame first: along is the offset along the text, and height is the offset towards the top of the glyphs.
function insideBox(box: LabelBox, x: number, y: number, slack: number): boolean {
  const dx = x - box.ax;
  const dy = y - box.ay;
  const cos = Math.cos(box.angle);
  const sin = Math.sin(box.angle);
  const along = dx * cos + dy * sin;
  const height = dx * sin - dy * cos;
  return Math.abs(along) <= box.halfW + slack && height <= box.up + slack && height >= -(box.down + slack);
}

// The id of the top label under the point: the list order is the draw order, so the last match wins.
// A curved label is picked by its chord box only.
export function pickLabel(
  labels: readonly PlanLabel[],
  x: number,
  y: number,
  slack: number,
  metric: MetricOf,
): string | undefined {
  if (!isFiniteNumber(x) || !isFiniteNumber(y)) return undefined;
  if (!isFiniteNumber(slack) || slack < 0) return undefined;
  for (let i = labels.length - 1; i >= 0; i--) {
    const box = labelBox(labels[i], metric);
    if (box !== undefined && insideBox(box, x, y, slack)) return labels[i].id;
  }
  return undefined;
}
