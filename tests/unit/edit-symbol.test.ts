// Georama card 2.11, approved detail v3n at 070eddc (S3: 4019ff5; section 6 T1-T14).
// Copy expected state before each operation under test.
// Synthetic maps only; copy expected state before any call under test.
import { describe, expect, it } from 'vitest';
import type { Verdict } from '../../src/core/edit/command.ts';
import { SymbolEditor, SYMBOL_HISTORY, type SymbolVerdict } from '../../src/core/edit/symbol-edit.ts';
import { wdMapFromGd } from '../../src/core/formats/wonderdraft-map.ts';
import { makeSyntheticRoot } from '../helpers/wd-synthetic.ts';

function mapFixture() {
  return wdMapFromGd(makeSyntheticRoot());
}

function codeOf(verdict: SymbolVerdict<void> | Verdict<void>): string {
  return verdict.ok ? 'ok' : verdict.code;
}

function withoutPosition<T extends { position: unknown }>({ position: _position, ...fields }: T) {
  return fields;
}

describe('card 2.11 symbol movement', () => {
  it('T1 moves the chosen symbol without changing its neighbours', () => {
    const map = mapFixture();
    const editor = new SymbolEditor(map);
    const neighbours = structuredClone(map.symbols.slice(1));
    const target = { x: 15.5, y: 25.25 };
    expect(codeOf(editor.moveTo(0, target.x, target.y))).toBe('ok');
    expect(map.symbols[0]?.position).toEqual(target);
    expect(structuredClone(map.symbols.slice(1))).toEqual(neighbours);
  });

  it('T2 preserves the moved record’s non-position fields and metadata', () => {
    const map = mapFixture();
    const symbol = map.symbols[0]!;
    const before = structuredClone(withoutPosition(symbol));
    const editor = new SymbolEditor(map);
    expect(codeOf(editor.moveTo(0, 15, 25))).toBe('ok');
    expect(structuredClone(withoutPosition(map.symbols[0]!))).toEqual(before);
  });

  it('T3 refuses invalid indices before checking value or bounds', () => {
    const map = mapFixture();
    const editor = new SymbolEditor(map);
    const before = structuredClone(map);
    const { mapWidth } = before;
    for (const index of [-1, 1.5, before.symbols.length, NaN]) {
      expect(codeOf(editor.moveTo(index, 15, 25))).toBe('index');
      expect(structuredClone(map)).toEqual(before);
    }
    expect(codeOf(editor.moveTo(-1, NaN, 0))).toBe('index');
    expect(structuredClone(map)).toEqual(before);
    expect(codeOf(editor.moveTo(-1, mapWidth + 1, 0))).toBe('index');
    expect(structuredClone(map)).toEqual(before);
  });

  it('T4 refuses nonfinite values in either coordinate', () => {
    const map = mapFixture();
    const editor = new SymbolEditor(map);
    const before = structuredClone(map);
    for (const nonfinite of [NaN, Infinity, -Infinity]) {
      expect(codeOf(editor.moveTo(0, nonfinite, 0))).toBe('value');
      expect(structuredClone(map)).toEqual(before);
      expect(codeOf(editor.moveTo(0, 0, nonfinite))).toBe('value');
      expect(structuredClone(map)).toEqual(before);
    }
  });

  it('T5 refuses points beyond each map edge', () => {
    const map = mapFixture();
    const editor = new SymbolEditor(map);
    const before = structuredClone(map);
    for (const [x, y] of [[-1, 2], [before.mapWidth + 1, 2], [2, -1], [2, before.mapHeight + 1]] as const) {
      expect(codeOf(editor.moveTo(0, x, y))).toBe('outside');
      expect(structuredClone(map)).toEqual(before);
    }
  });

  it('T6 accepts anchor positions on all four edges', () => {
    const map = mapFixture();
    const { mapWidth, mapHeight } = map;
    const editor = new SymbolEditor(map);
    for (const [x, y] of [[0, 2], [mapWidth, 2], [2, 0], [2, mapHeight]] as const) {
      expect(codeOf(editor.moveTo(0, x, y))).toBe('ok');
      expect(map.symbols[0]?.position).toEqual({ x, y });
    }
  });

  it('T7 distinguishes a stored inside point from a stored outside point', () => {
    const map = mapFixture();
    map.symbols[0]!.position = { x: 2, y: 3 };
    map.symbols[1]!.position = { x: -2, y: 3 };
    const editor = new SymbolEditor(map);
    expect(codeOf(editor.moveTo(0, 2, 3))).toBe('noop');
    expect(codeOf(editor.moveTo(1, -2, 3))).toBe('outside');
  });

  it('T8 permits a move back inside from a stored outside position', () => {
    const map = mapFixture();
    map.symbols[0]!.position = { x: -2, y: 3 };
    const editor = new SymbolEditor(map);
    expect(codeOf(editor.moveTo(0, 2, 3))).toBe('ok');
    expect(map.symbols[0]?.position).toEqual({ x: 2, y: 3 });
  });

  it('T9 restores and reapplies the point and maintains undo and redo availability', () => {
    const map = mapFixture();
    const initial = structuredClone(map.symbols[0]!.position);
    const editor = new SymbolEditor(map);
    expect(editor.canUndo()).toBe(false);
    expect(editor.canRedo()).toBe(false);
    expect(codeOf(editor.undo())).toBe('empty-history');
    expect(codeOf(editor.redo())).toBe('empty-history');
    expect(codeOf(editor.moveTo(0, 2, 3))).toBe('ok');
    expect(editor.canUndo()).toBe(true);
    expect(editor.canRedo()).toBe(false);
    expect(codeOf(editor.undo())).toBe('ok');
    expect(map.symbols[0]?.position).toEqual(initial);
    expect(editor.canUndo()).toBe(false);
    expect(editor.canRedo()).toBe(true);
    expect(codeOf(editor.redo())).toBe('ok');
    expect(map.symbols[0]?.position).toEqual({ x: 2, y: 3 });
    expect(editor.canUndo()).toBe(true);
    expect(editor.canRedo()).toBe(false);
    expect(codeOf(editor.undo())).toBe('ok');
    expect(codeOf(editor.moveTo(0, 4, 5))).toBe('ok');
    expect(editor.canUndo()).toBe(true);
    expect(editor.canRedo()).toBe(false);
    expect(codeOf(editor.redo())).toBe('empty-history');
  });

  it('T10 drops the oldest moves to fit the configured step budget', () => {
    for (const maxSteps of [1, 2]) {
      const map = mapFixture();
      const editor = new SymbolEditor(map, { maxSteps, maxBytes: SYMBOL_HISTORY.maxBytes });
      for (const x of [1, 2, 3]) {
        expect(codeOf(editor.moveTo(0, x, 2))).toBe('ok');
        expect(editor.stats().steps).toBeLessThanOrEqual(maxSteps);
      }
      expect(editor.stats().steps).toBe(maxSteps);
      for (let undo = 0; undo < maxSteps; undo++) expect(codeOf(editor.undo())).toBe('ok');
      expect(map.symbols[0]?.position).toEqual({ x: 3 - maxSteps, y: 2 });
      expect(codeOf(editor.undo())).toBe('empty-history');
    }
  });

  it('T11 retains zero bytes after several moves', () => {
    const map = mapFixture();
    const editor = new SymbolEditor(map);
    for (const x of [1, 2, 3]) {
      expect(codeOf(editor.moveTo(0, x, 2))).toBe('ok');
      expect(editor.stats().bytes).toBe(0);
    }
  });

  it('T12 returns a copy of a valid position and undefined for invalid indices', () => {
    const map = mapFixture();
    const before = structuredClone(map.symbols[0]!.position);
    const { length } = map.symbols;
    const editor = new SymbolEditor(map);
    const returned = editor.position(0);
    expect(returned).toEqual(before);
    if (returned === undefined) throw new Error('expected a position');
    returned.x = -9;
    returned.y = -8;
    expect(map.symbols[0]?.position).toEqual(before);
    expect(editor.position(-1)).toBeUndefined();
    expect(editor.position(1.5)).toBeUndefined();
    expect(editor.position(length)).toBeUndefined();
  });

  it('T13 exposes the specified default history budgets', () => {
    expect(SYMBOL_HISTORY.maxSteps).toBe(2 ** 8);
    expect(SYMBOL_HISTORY.maxBytes).toBe(2 ** 27);
  });

  it('T14 refuses a different outside point for an already outside symbol', () => {
    const map = mapFixture();
    map.symbols[0]!.position = { x: -2, y: 3 };
    const before = structuredClone(map);
    const editor = new SymbolEditor(map);
    expect(codeOf(editor.moveTo(0, -4, 3))).toBe('outside');
    expect(structuredClone(map)).toEqual(before);
  });
});
