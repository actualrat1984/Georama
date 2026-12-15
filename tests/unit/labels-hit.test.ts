// Card 2.12, D2 (RED draft): the label hit test. Pure: no DOM, no GL. Synthetic fixtures only.
// Expected values are literals worked out by hand from the stub metric
// (advance size / 2, ascent size x 0.8, descent size x 0.2) and the frame rules of D2.
import { describe, expect, it } from 'vitest';
import { type LabelBox, type LabelMetric, labelBox, type MetricOf, pickLabel } from '../../src/core/labels/hit.ts';
import type { PlanLabel } from '../../src/core/labels/plan.ts';

const stub: MetricOf = (_c, size) => ({ advance: size / 2, ascent: size * 0.8, descent: size * 0.2 });

// The stub metric with some fields replaced. Defaults are the metric of 'AB' at size 10.
const metricAs =
  (over: Partial<LabelMetric>): MetricOf =>
  () => ({ advance: 5, ascent: 8, descent: 2, ...over });

const label = (over: Partial<PlanLabel> = {}): PlanLabel => ({
  id: 'H',
  text: 'AB',
  anchor: { x: 100, y: 100 },
  rotation: 0,
  size: 10,
  curve: 0,
  extraSpacingChar: 0,
  familyKey: 'f',
  outlineSize: 0,
  outlineColour: 'rgba(0, 0, 0, 1)',
  colour: [1, 1, 1, 1],
  ...over,
});

const boxOf = (l: PlanLabel, metric: MetricOf = stub): LabelBox => {
  const box = labelBox(l, metric);
  if (box === undefined) throw new Error('expected a label box');
  return box;
};

describe('label hit test (D2)', () => {
  it('H1 a baseline point inside the width is picked; the edges ceil(ascent) above and ceil(descent) below are picked; one pixel beyond either edge, or beyond the half width, is not', () => {
    // 'AB' at size 10 with the stub: half width 5, up 8, down 2. Anchor (100, 100), y down.
    const labels = [label()];
    const pick = (x: number, y: number) => pickLabel(labels, x, y, 0, stub);
    expect(pick(100, 100)).toBe('H');
    expect(pick(104, 100)).toBe('H');
    expect(pick(96, 100)).toBe('H');
    expect(pick(100, 92)).toBe('H');
    expect(pick(100, 102)).toBe('H');
    expect(pick(100, 91)).toBeUndefined();
    expect(pick(100, 103)).toBeUndefined();
    expect(pick(106, 100)).toBeUndefined();
    expect(pick(94, 100)).toBeUndefined();
  });

  it('H1 with fractional metrics (size 7: ascent 5.6, descent 1.4) puts the edges at 6 above and 2 below, and the first points beyond at 7 above and 3 below', () => {
    const labels = [label({ size: 7 })];
    const pick = (x: number, y: number) => pickLabel(labels, x, y, 0, stub);
    expect(pick(100, 94)).toBe('H');
    expect(pick(100, 102)).toBe('H');
    expect(pick(100, 93)).toBeUndefined();
    expect(pick(100, 103)).toBeUndefined();
  });

  it('H1 with the stub, a point size / 2 above the anchor line is picked, so the box is not the centred size / 2 box', () => {
    expect(pickLabel([label()], 100, 95, 0, stub)).toBe('H');
  });

  it('H2 slack widens the box by exactly slack on each of the four sides and on no more', () => {
    // Base box at size 10: x 95 to 105, y 92 to 102. With slack 4: x 91 to 109, y 88 to 106.
    const labels = [label()];
    expect(pickLabel(labels, 104.5, 100, 0, stub)).toBe('H');
    expect(pickLabel(labels, 105.5, 100, 0, stub)).toBeUndefined();
    const pick = (x: number, y: number) => pickLabel(labels, x, y, 4, stub);
    expect(pick(108.5, 100)).toBe('H');
    expect(pick(109.5, 100)).toBeUndefined();
    expect(pick(91.5, 100)).toBe('H');
    expect(pick(90.5, 100)).toBeUndefined();
    expect(pick(100, 88.5)).toBe('H');
    expect(pick(100, 87.5)).toBeUndefined();
    expect(pick(100, 105.5)).toBe('H');
    expect(pick(100, 106.5)).toBeUndefined();
  });

  it('H3 a rotation of 90 degrees swaps the extents: a point 9 below the anchor is picked, 9 to the right is not, 3 to the left is not, 3 to the right is', () => {
    // 'MMMM' at size 10 with the stub: half width 10, up 8, down 2. Rotated 90 degrees, the text runs down the
    // screen: x 98 to 108 and y 90 to 110 around the anchor (100, 100).
    const rotated = label({ text: 'MMMM', rotation: 90 });
    const flat = boxOf(label({ text: 'MMMM' }));
    expect(flat.halfW).toBe(10);
    expect(flat.up).toBe(8);
    expect(flat.down).toBe(2);
    const box = boxOf(rotated);
    expect(box.halfW).toBe(10);
    expect(box.up).toBe(8);
    expect(box.down).toBe(2);
    expect(box.angle).toBeCloseTo(Math.PI / 2, 12);
    const labels = [rotated];
    expect(pickLabel(labels, 100, 109, 0, stub)).toBe('H');
    expect(pickLabel(labels, 109, 100, 0, stub)).toBeUndefined();
    expect(pickLabel(labels, 97, 100, 0, stub)).toBeUndefined();
    expect(pickLabel(labels, 103, 100, 0, stub)).toBe('H');
  });

  it('H4 two overlapping labels: the later one in the list is picked; a point only in the earlier one picks the earlier', () => {
    // E: x 95 to 105. L: x 98 to 108. Both y 92 to 102.
    const earlier = label({ id: 'E', anchor: { x: 100, y: 100 } });
    const later = label({ id: 'L', anchor: { x: 103, y: 100 } });
    expect(pickLabel([earlier, later], 101, 100, 0, stub)).toBe('L');
    expect(pickLabel([earlier, later], 96, 100, 0, stub)).toBe('E');
    expect(pickLabel([later, earlier], 101, 100, 0, stub)).toBe('E');
  });

  it('H5 empty text gives undefined from labelBox', () => {
    expect(labelBox(label({ text: '' }), stub)).toBeUndefined();
  });

  it('H5 a non-finite anchor, size, rotation or extraSpacingChar gives undefined from labelBox', () => {
    expect(labelBox(label({ anchor: { x: Number.NaN, y: 100 } }), stub)).toBeUndefined();
    expect(labelBox(label({ anchor: { x: 100, y: Number.POSITIVE_INFINITY } }), stub)).toBeUndefined();
    expect(labelBox(label({ size: Number.NaN }), stub)).toBeUndefined();
    expect(labelBox(label({ size: Number.POSITIVE_INFINITY }), stub)).toBeUndefined();
    expect(labelBox(label({ rotation: Number.NaN }), stub)).toBeUndefined();
    expect(labelBox(label({ rotation: Number.POSITIVE_INFINITY }), stub)).toBeUndefined();
    expect(labelBox(label({ extraSpacingChar: Number.NaN }), stub)).toBeUndefined();
    expect(labelBox(label({ extraSpacingChar: Number.POSITIVE_INFINITY }), stub)).toBeUndefined();
  });

  it('H5 a non-finite metric gives undefined from labelBox', () => {
    expect(labelBox(label(), metricAs({ advance: Number.NaN }))).toBeUndefined();
    expect(labelBox(label(), metricAs({ advance: Number.POSITIVE_INFINITY }))).toBeUndefined();
    expect(labelBox(label(), metricAs({ ascent: Number.NaN }))).toBeUndefined();
    expect(labelBox(label(), metricAs({ descent: Number.POSITIVE_INFINITY }))).toBeUndefined();
  });

  it('H5 a negative metric gives undefined from labelBox', () => {
    expect(labelBox(label(), metricAs({ ascent: -1 }))).toBeUndefined();
    expect(labelBox(label(), metricAs({ descent: -1 }))).toBeUndefined();
  });

  it('H5 a zero or negative advance gives undefined from labelBox', () => {
    expect(labelBox(label(), metricAs({ advance: 0 }))).toBeUndefined();
    expect(labelBox(label(), metricAs({ advance: -5 }))).toBeUndefined();
  });

  it('H5 a size of 0 or less gives undefined from labelBox', () => {
    expect(labelBox(label({ size: 0 }), stub)).toBeUndefined();
    expect(labelBox(label({ size: -10 }), stub)).toBeUndefined();
  });

  it('H5 a negative extraSpacingChar gives undefined from labelBox', () => {
    expect(labelBox(label({ extraSpacingChar: -1 }), stub)).toBeUndefined();
  });

  it('H5 ascent 0 and descent 0 give undefined from labelBox', () => {
    expect(labelBox(label(), metricAs({ ascent: 0, descent: 0 }))).toBeUndefined();
  });

  it('H5 ascent 0.3 and descent 0.3 give a box, with up 1 and down 1 after rounding up', () => {
    const box = boxOf(label(), metricAs({ ascent: 0.3, descent: 0.3 }));
    expect(box.up).toBe(1);
    expect(box.down).toBe(1);
  });

  it('H5 a non-finite point gives undefined from pickLabel without throwing', () => {
    const labels = [label()];
    expect(pickLabel(labels, Number.NaN, 100, 0, stub)).toBeUndefined();
    expect(pickLabel(labels, 100, Number.POSITIVE_INFINITY, 0, stub)).toBeUndefined();
  });

  it('H5 a non-finite or negative slack gives undefined from pickLabel without throwing', () => {
    const labels = [label()];
    expect(pickLabel(labels, 100, 100, Number.NaN, stub)).toBeUndefined();
    expect(pickLabel(labels, 100, 100, -1, stub)).toBeUndefined();
    expect(pickLabel(labels, 100, 100, Number.POSITIVE_INFINITY, stub)).toBeUndefined();
  });

  it('H6 a line feed takes the space glyph advance, plus the spacing on either side', () => {
    const metric: MetricOf = codePoint => ({
      advance: codePoint === 32 ? 3 : codePoint === 10 ? 11 : 5,
      ascent: 8,
      descent: 2,
    });
    // A and B each contribute 5, the substituted space contributes 3, plus two gaps of 2.
    const box = boxOf(label({ text: 'A\nB', extraSpacingChar: 2 }), metric);
    expect(box.halfW).toBe(8.5);
  });

  it('H7 extraSpacingChar adds once per code point after the first', () => {
    // Spacing 3: one glyph gives 5 (half 2.5); two give 5 + 5 + 3 (half 6.5); three give 15 + 6 (half 10.5).
    expect(boxOf(label({ text: 'A', extraSpacingChar: 3 })).halfW).toBe(2.5);
    expect(boxOf(label({ text: 'AB', extraSpacingChar: 3 })).halfW).toBe(6.5);
    expect(boxOf(label({ text: 'ABC', extraSpacingChar: 3 })).halfW).toBe(10.5);
  });
});
