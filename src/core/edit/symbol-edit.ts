// Card 2.11: move the anchor of one existing symbol, with its own undo history.
import { CommandBus } from './bus.ts';
import type { Command, Verdict } from './command.ts';
import type { Vec2, WdMap, WdSymbol } from '../formats/wonderdraft-map.ts';

export type SymbolCode = 'index' | 'value' | 'outside' | 'noop';

export type SymbolVerdict<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly code: SymbolCode };

export const SYMBOL_HISTORY = { maxSteps: 2 ** 8, maxBytes: 2 ** 27 } as const;

function isIndex(index: number, length: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < length;
}

function moveCommand(symbol: WdSymbol, before: Vec2, after: Vec2): Command {
  return {
    label: 'move symbol',
    bytes: 0,
    apply: () => {
      symbol.position = { x: after.x, y: after.y };
    },
    revert: () => {
      symbol.position = { x: before.x, y: before.y };
    },
  };
}

export class SymbolEditor {
  private readonly map: WdMap;
  private readonly bus: CommandBus;

  constructor(map: WdMap, options: { maxSteps: number; maxBytes: number } = SYMBOL_HISTORY) {
    this.map = map;
    this.bus = new CommandBus(options);
  }

  position(index: number): Vec2 | undefined {
    if (!isIndex(index, this.map.symbols.length)) return undefined;
    const { x, y } = this.map.symbols[index].position;
    return { x, y };
  }

  moveTo(index: number, x: number, y: number): SymbolVerdict<void> {
    if (!isIndex(index, this.map.symbols.length)) return { ok: false, code: 'index' };
    if (!Number.isFinite(x) || !Number.isFinite(y)) return { ok: false, code: 'value' };
    if (x < 0 || x > this.map.mapWidth || y < 0 || y > this.map.mapHeight) return { ok: false, code: 'outside' };
    const symbol = this.map.symbols[index];
    const before = symbol.position;
    if (before.x === x && before.y === y) return { ok: false, code: 'noop' };
    this.bus.execute(moveCommand(symbol, { x: before.x, y: before.y }, { x, y }));
    return { ok: true, value: undefined };
  }

  undo(): Verdict<void> {
    return this.bus.undo();
  }

  redo(): Verdict<void> {
    return this.bus.redo();
  }

  canUndo(): boolean {
    return this.bus.canUndo();
  }

  canRedo(): boolean {
    return this.bus.canRedo();
  }

  stats(): { steps: number; bytes: number } {
    return this.bus.stats();
  }
}
