// Card 2.13 (detail D3, D4, D7): the pure symbol scene. It turns the pack read of the main process
// into one atlas page and the sprite records of a map, and projects those records into one frame.
// Nothing here touches a browser object or the GL context, so the whole module runs under vitest.

import { decodePngRgba8, PngPixelError } from '../../core/assets/png-pixels.ts';
import { assetKey, RefError, resolveRef } from '../../core/assets/resolve.ts';
import type { WdSymbol } from '../../core/formats/wonderdraft-map.ts';
import { packAtlas } from '../../core/symbols/atlas.ts';
import { buildInstances, type SymbolInput } from '../../core/symbols/instances.ts';
import { buildAtlasPixels } from '../../core/symbols/pixels.ts';
import { classifySymbolTexture } from '../../core/symbols/texture-class.ts';
import type { ViewState } from '../render/view/viewport.ts';
import type { ReadSymbolsResult } from '../../shared/ipc.ts';

/** One page, padding 1 and this exact side are the detail's choice (R3). */
const PAGE_SIDE = 2048;
const RECORD_FLOATS = 16;

export type SymbolCounts = {
  readonly drawn: number;
  readonly unresolved: number;
  readonly invalid: number;
  readonly embedded: number;
  readonly oversize: number;
  readonly tinted: number;
};

export type SymbolScene = {
  readonly pageSize: number;
  readonly page: Uint8Array;
  /** Sprite records in map units, sorted for drawing: zIndex ascending, map y ascending, index ascending (a larger y lies lower on the canvas and is drawn later, so on top). */
  readonly records: Float32Array;
  readonly counts: SymbolCounts;
};

/**
 * Builds the scene from a map's symbols and the images the main process returned.
 * Refusals are whole-scene: `INSTANCES` when the builder rejects the symbols (a non-finite field, a
 * bad `zIndex` or `mirror`, too many symbols) and `ATLAS_LIMIT` when the decoded images cannot share
 * the one permitted page. An image that is merely larger than the page is not a refusal: its symbols
 * count `oversize` and the scene still draws the rest.
 */
export function buildSymbolScene(
  map: { readonly symbols: readonly WdSymbol[] },
  result: Extract<ReadSymbolsResult, { readonly ok: true }>,
): { readonly ok: true; readonly scene: SymbolScene } | { readonly ok: false; readonly code: 'INSTANCES' | 'ATLAS_LIMIT' } {
  const decoded = new Map<string, { width: number; height: number; rgba: Uint8Array }>();
  const undecodable = new Set<string>();
  for (const image of result.images) {
    const key = keyOf(image.reference);
    if (key === null || decoded.has(key) || undecodable.has(key)) continue;
    try {
      const pixels = decodePngRgba8(image.bytes);
      decoded.set(key, { width: pixels.width, height: pixels.height, rgba: pixels.rgba });
    } catch (error) {
      if (!(error instanceof PngPixelError)) throw error;
      undecodable.add(key);
    }
  }
  // A reference the main process refused counts invalid, like an image that does not decode.
  for (const row of result.failed) {
    if (row.code !== 'ref') continue;
    const key = keyOf(row.reference);
    if (key !== null) undecodable.add(key);
  }

  // The builder reads the texture class itself, so a rejected image is handed over as no texture.
  const inputs: SymbolInput[] = map.symbols.slice();
  for (let i = 0; i < inputs.length; i += 1) {
    const texture = classifySymbolTexture(map.symbols[i]?.texture);
    if (texture.class === 'asset' && undecodable.has(texture.key)) {
      inputs[i] = { ...(map.symbols[i] as WdSymbol), texture: null };
    }
  }

  const items = [...decoded].map(([key, image]) => ({ key, width: image.width, height: image.height }));
  const packed = packAtlas(items, { maxSide: PAGE_SIDE, maxPages: 1, padding: 1 });
  // `LIMIT` is the exhausted page. An input refusal cannot arise from decoded images, and would refuse alike.
  if (!packed.ok) return { ok: false, code: 'ATLAS_LIMIT' };

  const built = buildInstances(inputs, {
    pageSize: packed.pageSize,
    reserved: packed.reserved,
    placements: packed.placements,
    oversize: packed.oversize,
  });
  if (!built.ok) return { ok: false, code: 'INSTANCES' };

  // The verdict names no kind per symbol, so the scene decides each one in the builder's own order:
  // the texture class, then the placements, which alone make a sprite (an oversize image has no placement).
  const placed = new Set(packed.placements.map(placement => placement.key));
  const kept: { readonly k: number; readonly index: number; readonly z: number; readonly y: number }[] = [];
  for (let k = 0; k < built.order.length; k += 1) {
    const index = built.order[k] as number;
    const texture = classifySymbolTexture(inputs[index]?.texture);
    if (texture.class !== 'asset' || !placed.has(texture.key)) continue;
    const symbol = inputs[index] as SymbolInput;
    kept.push({ k, index, z: symbol.zIndex, y: symbol.position.y });
  }
  kept.sort((a, b) => (a.z - b.z) || (a.y - b.y) || (a.index - b.index));

  const records = new Float32Array(kept.length * RECORD_FLOATS);
  kept.forEach((entry, slot) => {
    records.set(built.records.subarray(entry.k * RECORD_FLOATS, (entry.k + 1) * RECORD_FLOATS), slot * RECORD_FLOATS);
  });

  const images = [...decoded]
    .filter(([key]) => placed.has(key))
    .map(([key, image]) => ({ key, width: image.width, height: image.height, rgba: image.rgba }));
  const page = buildAtlasPixels(images, {
    pageSize: packed.pageSize,
    pages: packed.pages,
    reserved: packed.reserved,
    placements: packed.placements,
  });

  const placeholders = built.counts.placeholders;
  return {
    ok: true,
    scene: {
      pageSize: packed.pageSize,
      page,
      records,
      counts: {
        drawn: kept.length,
        unresolved: placeholders.unresolved,
        invalid: placeholders.invalid,
        embedded: placeholders.embedded,
        oversize: placeholders.oversize,
        tinted: built.counts.unapplied.customColors,
      },
    },
  };
}

function keyOf(reference: string): string | null {
  try {
    return assetKey(resolveRef('symbol', reference));
  } catch (error) {
    if (error instanceof RefError) return null;
    throw error;
  }
}

/**
 * The records of one frame. The record space is the terrain's y-up view space: x is the label anchor's
 * arithmetic and y goes through the map height once, (mapH - y) * scale + ty. The 2x2 part is the record's
 * own matrix times the scale with its second row negated, which leaves the sprite upright after the
 * overlay blit's mirror. A record whose axis-aligned box lies wholly outside the canvas is dropped (the
 * test is symmetric under the mirror), and the survivors keep the scene's order. A non-finite view,
 * canvas size or map height returns no records.
 */
export function viewRecords(scene: SymbolScene, view: ViewState, canvasW: number, canvasH: number, mapH: number): Float32Array {
  const { scale, tx, ty } = view;
  if (![scale, tx, ty, canvasW, canvasH, mapH].every(Number.isFinite) || scale <= 0) return new Float32Array(0);
  const source = scene.records;
  const total = source.length / RECORD_FLOATS;
  const out = new Float32Array(source.length);
  let count = 0;
  for (let n = 0; n < total; n += 1) {
    const at = n * RECORD_FLOATS;
    const a00 = (source[at] as number) * scale;
    const a01 = (source[at + 1] as number) * scale;
    const a10 = (source[at + 2] as number) * scale;
    const a11 = (source[at + 3] as number) * scale;
    const sx = (source[at + 4] as number) * scale + tx;
    // The record's y is the y-up view coordinate of the terrain, (mapH - y) * scale + ty; the overlay blit
    // mirrors the layer onto the canvas, so the second matrix row is negated below to keep the sprite upright.
    const y = (mapH - (source[at + 5] as number)) * scale + ty;
    const w = source[at + 8] as number;
    const h = source[at + 9] as number;
    // Half extents of the box that contains the sprite for any rotation.
    const halfX = 0.5 * (Math.abs(a00) * w + Math.abs(a01) * h);
    const halfY = 0.5 * (Math.abs(a10) * w + Math.abs(a11) * h);
    if (sx + halfX < 0 || sx - halfX > canvasW || y + halfY < 0 || y - halfY > canvasH) continue;
    out.set(source.subarray(at, at + RECORD_FLOATS), count * RECORD_FLOATS);
    const to = count * RECORD_FLOATS;
    out[to] = a00;
    out[to + 1] = a01;
    out[to + 2] = -a10;
    out[to + 3] = -a11;
    out[to + 4] = sx;
    out[to + 5] = y;
    count += 1;
  }
  return out.slice(0, count * RECORD_FLOATS);
}

/**
 * A counter for late results. `begin` is called when a map is installed; a result may be applied
 * only while its token is the latest one and the map key is still the one it was started for.
 */
export function createSymbolLoadGate(): {
  begin(docKey: unknown): { readonly id: number; readonly key: unknown };
  isCurrent(token: { readonly id: number; readonly key: unknown }, docKey: unknown): boolean;
} {
  let latest = 0;
  return {
    begin: docKey => {
      latest += 1;
      return { id: latest, key: docKey };
    },
    isCurrent: (token, docKey) => token.id === latest && token.key === docKey,
  };
}

/** How the application routes the channel's own result: build a scene, wait for a pack, drop it, or refuse. */
export function interpretReadResult(result: ReadSymbolsResult): 'build' | 'deferred' | 'drop' | 'refused' {
  if (result.ok) return result.install || result.userData ? 'build' : 'deferred';
  return result.code === 'superseded' ? 'drop' : 'refused';
}
