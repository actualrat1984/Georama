// Card 2.2 (detail v3, D1-D4): adapters from a decoded map's elements to the inputs the
// existing label and box passes already take. Pure: no DOM, no GL, no I/O, no logging.
//
// Two rules shape this file:
// - Nothing here throws on bad map data. A malformed element is skipped and counted, because a
//   viewer that refuses a whole map over one broken label is worse than one that says how many
//   it skipped.
// - Nothing here puts element content into an id, a message or a count. Counts only.

import { readBox, type BoxRecord } from '../../core/boxes/record.ts';
import { cssRgba } from '../../core/elements/scale.ts';
import { FALLBACK_KEY, fontKey } from '../../core/labels/fonts.ts';
import type { PlanLabel, Rgba } from '../../core/labels/plan.ts';
import type { ViewState } from '../render/view/viewport.ts';
import type { MapRect } from './cull.ts';

/** The part of a decoded map this file needs. Structural, so tests can build one by hand. */
export interface MapElements {
  readonly labels: readonly unknown[];
  readonly boxes: unknown;
}

export interface LabelsForResult {
  readonly labels: readonly PlanLabel[];
  readonly refusedLabels: number;
  readonly fallbackFonts: number;
}

export interface BoxesForResult {
  readonly boxes: readonly BoxRecord[];
  readonly refusedBoxes: number;
}

type FontVerdict = Readonly<{ key: string; reported: boolean }>;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isRgba(value: unknown): value is Rgba {
  return Array.isArray(value)
    && value.length === 4
    && value.every((component) => isFiniteNumber(component));
}

function labelRgba(value: unknown): Rgba | null {
  if (isRgba(value)) return value;
  if (Array.isArray(value)) return null;
  const components = record(value);
  if (components === null) return null;
  const { r, g, b, a } = components;
  if (!isFiniteNumber(r) || !isFiniteNumber(g) || !isFiniteNumber(b) || !isFiniteNumber(a)) return null;
  return [r, g, b, a];
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : null;
}

/**
 * The family key for a label's font. The map stores a resource path; the label pass wants one of
 * the four known family keys or the fallback. An unresolvable path is reported, never guessed.
 */
export function familyFor(font: unknown): FontVerdict {
  if (typeof font !== 'string') return { key: FALLBACK_KEY, reported: true };
  const file = font.split('/').pop() ?? '';
  const name = file.replace(/\.[^.]*$/, '').replace(/[_-]+/g, ' ').trim();
  if (name === '') return { key: FALLBACK_KEY, reported: true };
  return fontKey(name);
}

/** One decoded label as a plan label, or null when the record cannot be drawn. */
function planLabel(input: unknown, index: number): { planned: PlanLabel; fallback: boolean } | null {
  const label = record(input);
  if (label === null) return null;
  const position = record(label['position']);
  if (position === null) return null;
  const x = position['x'];
  const y = position['y'];
  if (!isFiniteNumber(x) || !isFiniteNumber(y)) return null;
  const text = label['text'];
  const size = label['size'];
  if (typeof text !== 'string' || !isFiniteNumber(size) || size <= 0) return null;
  const colour = labelRgba(label['color']);
  const outlineColour = labelRgba(label['outlineColor']);
  const outlineSize = label['outlineSize'];
  if (colour === null || outlineColour === null || !isFiniteNumber(outlineSize) || outlineSize < 0) return null;
  const rotation = label['rotation'];
  const curve = label['curve'];
  const spacing = label['extraSpacingChar'];
  const family = familyFor(label['font']);
  const planned: PlanLabel = {
    // The index keeps the id stable and free of content: a label's text never becomes an id.
    id: `label-${index}`,
    text,
    anchor: { x, y },
    rotation: isFiniteNumber(rotation) ? rotation : 0,
    size,
    curve: isFiniteNumber(curve) ? curve : 0,
    extraSpacingChar: isFiniteNumber(spacing) ? spacing : 0,
    familyKey: family.key,
    outlineSize,
    outlineColour: cssRgba(outlineColour),
    colour,
  };
  return { planned, fallback: family.reported };
}

/**
 * Every drawable label of a map, with the counts of what was skipped and what fell back.
 *
 * Labels draw in `z_index` order, low first. `PlanLabel` carries no z, so the sort happens here,
 * and it is a stable one: equal z values keep the file's order, because that order is the only
 * tie-break the data offers.
 */
export function labelsFor(map: MapElements): LabelsForResult {
  const source = Array.isArray(map.labels) ? map.labels : [];
  const ordered: Array<{ planned: PlanLabel; z: number; index: number }> = [];
  let refusedLabels = 0;
  let fallbackFonts = 0;
  source.forEach((input, index) => {
    const result = planLabel(input, index);
    if (result === null) {
      refusedLabels += 1;
      return;
    }
    const rawZ = record(input)?.['zIndex'];
    ordered.push({ planned: result.planned, z: isFiniteNumber(rawZ) ? rawZ : 0, index });
    if (result.fallback) fallbackFonts += 1;
  });
  ordered.sort((left, right) => (left.z - right.z) || (left.index - right.index));
  return { labels: ordered.map((entry) => entry.planned), refusedLabels, fallbackFonts };
}

/** Every drawable border of a map. `boxes` is a single serialized object or a list of them. */
export function boxesFor(map: MapElements): BoxesForResult {
  const raw = map.boxes;
  const source = Array.isArray(raw) ? raw : raw === null || raw === undefined ? [] : [raw];
  const boxes: BoxRecord[] = [];
  let refusedBoxes = 0;
  for (const input of source) {
    try {
      boxes.push(readBox(input));
    } catch {
      // A malformed NinePatchRect is skipped and counted; the error's message is never surfaced.
      refusedBoxes += 1;
    }
  }
  return { boxes, refusedBoxes };
}

/**
 * A border's rectangle in the viewport's y-up space, or null when it cannot draw.
 *
 * This is the second place the two vertical conventions meet, and the only one for borders: the
 * NinePatch margins are y-down from the map's top, while the viewport is y-up from its bottom, so
 * the vertical edges are flipped here exactly once against the map height.
 */
export function boxRect(record: BoxRecord, mapH: number): MapRect | null {
  if (record.visible !== true) return null;
  if (!isFiniteNumber(mapH) || mapH <= 0) return null;
  const { left, top, right, bottom } = record.margin;
  if (![left, top, right, bottom].every((v) => isFiniteNumber(v))) return null;
  const x0 = Math.min(left, right);
  const x1 = Math.max(left, right);
  const y0 = mapH - Math.max(top, bottom);
  const y1 = mapH - Math.min(top, bottom);
  if (x1 <= x0 || y1 <= y0) return null;
  return { x0, y0, x1, y1 };
}

/**
 * A border record rewritten into view space, for the pass that draws in window coordinates.
 *
 * Two conventions meet here and nowhere else for borders. The NinePatch margins are y-down from
 * the map's top; the boxes pass draws in y-down window coordinates. So an edge's screen y is
 * `canvasH - ((mapH - y) * scale + ty)` — one flip through the map height, then the view
 * transform. Patch insets scale with the view too, so a border keeps its thickness when zoomed.
 */
export function toViewSpaceBox(
  record: BoxRecord,
  view: ViewState,
  canvasH: number,
  mapH: number,
): BoxRecord | null {
  if (record.visible !== true) return null;
  if (!Number.isFinite(mapH) || mapH <= 0) return null;
  if (!Number.isFinite(canvasH) || canvasH <= 0) return null;
  if (!Number.isFinite(view?.scale) || view.scale <= 0 || !Number.isFinite(view.tx) || !Number.isFinite(view.ty)) {
    return null;
  }
  const { left, top, right, bottom } = record.margin;
  if (![left, top, right, bottom].every((v) => Number.isFinite(v))) return null;
  const x = (value: number): number => value * view.scale + view.tx;
  const y = (value: number): number => canvasH - ((mapH - value) * view.scale + view.ty);
  // The layout refuses fractional insets, and a fit scale is almost always fractional.
  const insetX = (value: number): number => Math.max(0, Math.round(value * view.scale));
  return {
    ...record,
    margin: { left: x(left), top: y(top), right: x(right), bottom: y(bottom) },
    patch: {
      left: insetX(record.patch.left),
      top: insetX(record.patch.top),
      right: insetX(record.patch.right),
      bottom: insetX(record.patch.bottom),
    },
  };
}

/**
 * A solid magenta border for the harness that proves the overlay's orientation. Test-only: it is
 * built only when the harness passes map-space edges, and a normal run never sees one. The colour
 * is deliberately impossible for terrain to produce after the grade, so a single magenta pixel in
 * the frame is the overlay's own.
 */
export function syntheticBoxRecord(spec: string): BoxRecord | null {
  if (typeof spec !== 'string' || spec.trim() === '') return null;
  const parts = spec.split(',').map((part) => Number(part.trim()));
  if (parts.length !== 4 || parts.some((value) => !Number.isFinite(value))) return null;
  const [left, top, right, bottom] = parts as [number, number, number, number];
  if (right <= left || bottom <= top) return null;
  const side = 8;
  const data = new Uint8Array(side * side * 4);
  for (let i = 0; i < side * side; i += 1) {
    data[i * 4] = 255;      // magenta: R
    data[i * 4 + 1] = 0;    // G
    data[i * 4 + 2] = 255;  // B
    data[i * 4 + 3] = 255;  // opaque
  }
  return {
    margin: { left, top, right, bottom },
    patch: { left: 2, top: 2, right: 2, bottom: 2 },
    stretch: { horizontal: 1, vertical: 1 },
    drawCenter: true,
    visible: true,
    image: { width: side, height: side, format: 'RGBA8', data },
  };
}

/**
 * A cyan label for the harness that proves the label pass lands where the view says. Test-only:
 * built only from an explicit spec, in the same shape the map's own labels produce.
 */
export function syntheticLabelRecord(spec: string): PlanLabel | null {
  if (typeof spec !== 'string' || spec.trim() === '') return null;
  const parts = spec.split(',').map((part) => Number(part.trim()));
  if (parts.length !== 3 || parts.some((value) => !Number.isFinite(value))) return null;
  const [x, y, size] = parts as [number, number, number];
  if (size <= 0) return null;
  return {
    id: 'synthetic-label',
    text: 'MMMM',
    anchor: { x, y },
    rotation: 0,
    size,
    curve: 0,
    extraSpacingChar: 0,
    familyKey: 'marko-one',
    outlineSize: 0,
    outlineColour: 'rgba(0, 0, 0, 0)',
    colour: [0, 1, 1, 1],
  };
}
