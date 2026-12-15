// Card 2.13 RED at 3615a507d4dc, V31 added for a59b9583a639, orientation amendment (V2, V3, V4, V5, V7): scene, coordinate, culling and status contracts.
import { describe, expect, it } from 'vitest';
import { GdObject } from '../../src/core/formats/godot-var.ts';
import { wdMapFromGd, type WdSymbol } from '../../src/core/formats/wonderdraft-map.ts';
import { labelScreenAnchor } from '../../src/renderer/viewer/cull.ts';
import { planOverlay } from '../../src/renderer/viewer/overlay.ts';
import {
  buildSymbolScene, createSymbolLoadGate, interpretReadResult, viewRecords, type SymbolScene,
} from '../../src/renderer/viewer/symbol-scene.ts';
import { makePng } from '../helpers/pck-synthetic.ts';
import { makeSyntheticRoot } from '../helpers/wd-synthetic.ts';

const ref = (name: string) => `user://assets/synthetic/${name}`;
const white = { r: 1, g: 1, b: 1, a: 1 };
function symbol(texture: WdSymbol['texture'], fields: Partial<WdSymbol> = {}): WdSymbol {
  return {
    texture, position: { x: 0, y: 0 }, rotation: 0, scale: { x: 1, y: 1 }, zIndex: 0,
    offset: { x: 0, y: 0 }, radius: 1, type: 'symbol', mirror: false,
    sample: null, customColors: null, customColorMode: null, ...fields,
  };
}
function map(symbols: WdSymbol[]) {
  return { ...wdMapFromGd(makeSyntheticRoot()), symbols };
}
function image(reference: string, bytes = makePng()) { return { reference, bytes }; }
function build(symbols: WdSymbol[], images: ReturnType<typeof image>[]): SymbolScene {
  const result = buildSymbolScene(map(symbols), { ok: true, install: false, userData: true, images, failed: [] });
  if (!result.ok) throw new Error('the valid synthetic scene was refused');
  return result.scene;
}
function translations(records: Float32Array): number[] {
  return Array.from({ length: records.length / 16 }, (_, i) => records[16 * i + 4]);
}

describe('synthetic symbol scenes', () => {
  it('V1 counts only kept sprites, groups rejected inputs, and ignores sample for tint', () => {
    const [a, b, missing, corrupt, giant, tinted, sampled] = ['a', 'b', 'missing', 'corrupt', 'giant', 'tinted', 'sampled'].map(ref);
    const symbols = [
      symbol(a), symbol(b), symbol(missing), symbol(corrupt), symbol('invalid'),
      symbol(new GdObject('ImageTexture', [])),
      symbol(giant), symbol(tinted, { customColors: [white] }), symbol(sampled, { sample: white }),
    ];
    const scene = build(symbols, [image(a), image(b), image(corrupt, Uint8Array.of(1)),
      image(giant, makePng({ width: 2049, height: 1 })), image(tinted), image(sampled)]);
    expect(scene.counts).toEqual({ drawn: 4, unresolved: 1, invalid: 2, embedded: 1, oversize: 1, tinted: 1 });
    expect(scene.records.length).toBe(64);
  });

  it('V1 maps per-reference failure codes without retaining placeholder records', () => {
    const failed = (['root', 'closed', 'read', 'limit', 'ref'] as const).map(code => ({ reference: ref(code), code }));
    const result = buildSymbolScene(map(failed.map(({ reference }) => symbol(reference))), {
      ok: true, install: false, userData: true, images: [], failed,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('per-reference failures are not a refused scene');
    expect(result.scene.counts).toEqual({ drawn: 0, unresolved: 4, invalid: 1, embedded: 0, oversize: 0, tinted: 0 });
    expect(result.scene.records.length).toBe(0);
  });

  it('V2 sorts ascending by layer, ascending by map y, then ascending by index', () => {
    const source = ref('sort');
    const scene = build([
      symbol(source, { position: { x: 10, y: 2 }, zIndex: 1 }),
      symbol(source, { position: { x: 20, y: 10 }, zIndex: 1 }),
      symbol(source, { position: { x: 30, y: 10 }, zIndex: 1 }),
      symbol(source, { position: { x: 40, y: 1 }, zIndex: 0 }),
    ], [image(source)]);
    expect(translations(scene.records)).toEqual([40, 10, 20, 30]);
  });

  it('V24 refuses a scene with a non-finite position instead of returning per-symbol counts', () => {
    const source = ref('bad-position');
    expect(buildSymbolScene(map([symbol(source, { position: { x: Number.NaN, y: 5 } })]), {
      ok: true, install: false, userData: true, images: [image(source)], failed: [],
    })).toEqual({ ok: false, code: 'INSTANCES' });
  });

  it('V31 refuses the whole scene when two admissible images exhaust the one permitted page', () => {
    // Each 1500-by-1500 image fits the 2048 side alone; two cannot share one page with padding 1.
    const first = ref('page-a');
    const second = ref('page-b');
    const result = buildSymbolScene(map([symbol(first), symbol(second)]), {
      ok: true, install: false, userData: true, failed: [],
      images: [image(first, makePng({ width: 1500, height: 1500 })), image(second, makePng({ width: 1500, height: 1500 }))],
    });
    expect(result).toEqual({ ok: false, code: 'ATLAS_LIMIT' });
  });
});

describe('view records', () => {
  const source = ref('view');
  const view = { scale: 2, tx: 3, ty: 7 };
  it('V3 transforms x like the label anchor and y through the map height, the form the terrain uses', () => {
    const anchor = { x: 4, y: 5 };
    const { sx } = labelScreenAnchor(view, anchor);
    expect(sx).toBe(11);
    const scene = build([symbol(source, { position: anchor })], [image(source)]);
    // The record's y is the y-up view coordinate (mapH - y) * scale + ty = (20 - 5) * 2 + 7; the overlay blit mirrors it onto the canvas.
    expect(Array.from(viewRecords(scene, view, 80, 60, 20).slice(4, 6))).toEqual([11, 37]);
    // A vertical pan moves the record with the terrain: ty - 4 moves it down the canvas by 4, as the terrain moves.
    expect(Array.from(viewRecords(scene, { ...view, ty: view.ty - 4 }, 80, 60, 20).slice(4, 6))).toEqual([11, 33]);
  });

  it('V4 scales the matrix with its second row negated and applies the offset before the map-height translation', () => {
    const scene = build([symbol(source, {
      position: { x: 10, y: 10 }, rotation: Math.PI / 2, offset: { x: 1, y: 2 }, scale: { x: 2, y: 3 },
    })], [image(source)]);
    const frame = viewRecords(scene, view, 80, 60, 20);
    expect(frame).toHaveLength(16);
    for (const [i, value] of [0, -6, -4, 0, 11, 23].entries()) expect(frame[i]).toBeCloseTo(value);
  });

  it('V5 culls a wholly outside rotated sprite but keeps one whose scaled extents cross the edge', () => {
    const scene = build([-5, -2].map(x => symbol(source, {
      position: { x, y: 10 }, rotation: Math.PI / 2, scale: { x: 1, y: 3 },
    })), [image(source, makePng({ width: 2, height: 2 }))]);
    expect(translations(viewRecords(scene, { scale: 2, tx: 0, ty: 0 }, 24, 24, 20))).toEqual([-4]);
  });

  it('V6 returns an empty list for non-finite view input or canvas size', () => {
    const scene = build([symbol(source)], [image(source)]);
    expect(viewRecords(scene, { ...view, tx: Number.NaN }, 80, 60, 20)).toHaveLength(0);
    expect(viewRecords(scene, view, 80, Number.POSITIVE_INFINITY, 20)).toHaveLength(0);
    expect(viewRecords(scene, view, 80, 60, Number.NaN)).toHaveLength(0);
  });

  it('V7 preserves surviving order rather than sorting again after projection', () => {
    const scene = build([symbol(source, { position: { x: 17, y: 8 } }),
      symbol(source, { position: { x: 78, y: 9 } }), symbol(source, { position: { x: 5, y: 10 } })], [image(source)]);
    expect(translations(viewRecords(scene, { scale: 1, tx: 0, ty: 0 }, 24, 24, 20))).toEqual([17, 5]);
  });
});

describe('overlay contract and late results', () => {
  const layers = {
    boxes: [{} as never],
    labels: [{ id: 'a', text: 'x', anchor: { x: 0, y: 0 }, rotation: 0, size: 12,
      curve: 0, extraSpacingChar: 0, familyKey: 'marko-one', outlineSize: 0,
      outlineColour: 'rgba(0, 0, 0, 1)', colour: [0, 0, 0, 1] as const }],
  };
  const edges = [{ kind: 'boxes', count: 1 }, { kind: 'labels', count: 1 }];
  it.each([
    [0, false, true, 4, 'none', edges, [], 2],
    [3, false, true, 4, 'refused', edges, [], 2],
    [3, false, false, 0, 'deferred', edges, ['symbols'], 2],
    [3, true, false, 0, 'undrawn', edges, [], 2],
    [3, true, false, 2, 'drawn', [edges[0], { kind: 'symbols', count: 2 }, edges[1]], [], 4],
  ] as const)('V8 applies new-input priority and the full overlay contract (%s,%s,%s,%s)',
    (mapSymbolCount, symbolRootReachable, symbolSceneRefused, symbols, state, steps, deferred, total) => {
      const input = { ...layers, mapSymbolCount, symbolRootReachable, symbolSceneRefused, symbols };
      expect(planOverlay(input)).toEqual({ symbols: state, steps, deferred, total });
    });

  it('V8 preserves legacy steps, deferred and total for drawn, zero and omitted counts', () => {
    expect(planOverlay({ ...layers, symbols: 2 })).toEqual({
      symbols: 'drawn', steps: [edges[0], { kind: 'symbols', count: 2 }, edges[1]], deferred: [], total: 4,
    });
    for (const input of [{ ...layers, symbols: 0 }, layers]) {
      expect(planOverlay(input)).toEqual({ symbols: 'deferred', steps: edges, deferred: ['symbols'], total: 2 });
    }
  });

  it('V23 rejects stale generations and wrong keys; failed open and resize preserve the live key', () => {
    const gate = createSymbolLoadGate();
    const a = {};
    const b = {};
    const token = gate.begin(a);
    expect(gate.isCurrent(token, b)).toBe(false);
    expect(gate.isCurrent(token, a)).toBe(true); // Failed open never calls begin.
    const resized = { prepared: a, width: 80 };
    expect(gate.isCurrent(token, resized.prepared)).toBe(true);
    const current = gate.begin(b);
    expect(gate.isCurrent(token, a)).toBe(false);
    expect(gate.isCurrent(current, b)).toBe(true);
  });

  it('V27 routes ready, deferred, superseded and refused results explicitly', () => {
    expect(interpretReadResult({ ok: true, install: true, userData: false, images: [], failed: [] })).toBe('build');
    expect(interpretReadResult({ ok: true, install: false, userData: true, images: [], failed: [] })).toBe('build');
    expect(interpretReadResult({ ok: true, install: false, userData: false, images: [], failed: [] })).toBe('deferred');
    expect(interpretReadResult({ ok: false, code: 'superseded' })).toBe('drop');
    expect(interpretReadResult({ ok: false, code: 'input' })).toBe('refused');
    expect(interpretReadResult({ ok: false, code: 'store' })).toBe('refused');
  });
});
