// Card 2.12 v1j: the isolated label session (D4 to D8; cases S1 to S15).
// Synthetic fixtures only. Expected values are literals or spec-derived before the call, never read from the map after it.
// RED: src/renderer/viewer/label-session.ts does not exist yet, so this file fails at collection.
import { expect, it } from 'vitest';
import { LabelSession, editedName } from '../../src/renderer/viewer/label-session.ts';
import type { SessionSave, SessionVerdict } from '../../src/renderer/viewer/label-session.ts';
import { labelsFor } from '../../src/renderer/viewer/elements.ts';
import type { PlanLabel } from '../../src/core/labels/plan.ts';
import { wdMapFromGd } from '../../src/core/formats/wonderdraft-map.ts';
import type { WdMap } from '../../src/core/formats/wonderdraft-map.ts';
import { readWdMap, writeWdMap } from '../../src/core/formats/wonderdraft-map-file.ts';
import { makeSyntheticRoot } from '../helpers/wd-synthetic.ts';

const FILE = 'world.wonderdraft_map';

function newMap(): WdMap {
  return wdMapFromGd(makeSyntheticRoot());
}

// A session on a fresh synthetic map. The source is the codec's bytes of that map; the session
// holds the map read back from those bytes, as the viewer does.
function fresh(): { map: WdMap; source: Uint8Array; session: LabelSession } {
  const source = writeWdMap(newMap());
  const map = readWdMap(source);
  return { map, source, session: new LabelSession(map, source, FILE) };
}

function labelAt(map: WdMap, index: number): WdMap['labels'][number] {
  const label = map.labels[index];
  if (label === undefined) throw new Error(`no label at index ${index}`);
  return label;
}

function planned(session: LabelSession, id: string): PlanLabel {
  const found = session.plan().find((l) => l.id === id);
  if (found === undefined) throw new Error(`no planned label ${id}`);
  return found;
}

function codeOf<T>(v: SessionVerdict<T>): string {
  return v.ok ? 'ok' : v.code;
}

function savedOk(s: SessionSave): { bytes: Uint8Array; revision: number } {
  if (!s.ok) throw new Error(`save refused: ${s.code}`);
  return { bytes: s.bytes, revision: s.revision };
}

// A refusal of save() has exactly the keys ok and code; returns its code.
function refusalCode(s: SessionSave): string {
  if (s.ok) throw new Error('expected a refusal, got bytes');
  expect(Object.keys(s).sort()).toEqual(['code', 'ok']);
  return s.code;
}

function byteEq(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function deepCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function selectFirst(session: LabelSession): void {
  expect(codeOf(session.select('label-0'))).toBe('ok');
}

// S1
it('S1 a fresh session plan() equals labelsFor(map).labels, ids included', () => {
  const source = writeWdMap(newMap());
  const map = readWdMap(source);
  const expected = deepCopy(labelsFor(map).labels);
  const session = new LabelSession(map, source, FILE);
  expect(session.plan()).toEqual(expected);
  expect(session.plan().map((l) => l.id)).toEqual(['label-0', 'label-1']);
});

// S2
it('S2 select refuses index for the id of a label whose text is the empty string', () => {
  const source = writeWdMap(newMap());
  const map = readWdMap(source);
  labelAt(map, 0).text = '';
  const session = new LabelSession(map, source, FILE);
  expect(codeOf(session.select('label-0'))).toBe('index');
});

it('S2 select refuses index for the id of a label whose extraSpacingChar is -1', () => {
  const source = writeWdMap(newMap());
  const map = readWdMap(source);
  labelAt(map, 0).extraSpacingChar = -1;
  const session = new LabelSession(map, source, FILE);
  expect(codeOf(session.select('label-0'))).toBe('index');
});

it('S2 select accepts a plan id, refuses the listed other ids, and an unchanged selection survives a refusal; select(undefined) clears it', () => {
  const { session } = fresh();
  expect(codeOf(session.select('label-1'))).toBe('ok');
  for (const bad of ['label-99', 'label-01', 'label--1', 'synthetic-label']) {
    expect(codeOf(session.select(bad))).toBe('index');
    expect(session.selected()?.id).toBe('label-1');
  }
  expect(codeOf(session.select(undefined))).toBe('ok');
  expect(session.selected()).toBeUndefined();
});

it('S2 select refuses index for the id of an undrawable label whose text was set to a non-string', () => {
  const source = writeWdMap(newMap());
  const map = readWdMap(source);
  (labelAt(map, 1) as unknown as { text: unknown }).text = 42;
  const session = new LabelSession(map, source, FILE);
  expect(codeOf(session.select('label-1'))).toBe('index');
  expect(codeOf(session.select('label-0'))).toBe('ok');
});

// S3
it('S3 dragTo changes the planned anchor, leaves the map and canUndo unchanged, and cancelDrag restores the plan', () => {
  const { map, session } = fresh();
  selectFirst(session);
  const before = deepCopy(session.plan());
  expect(codeOf(session.dragTo(51.5, 61.25))).toBe('ok');
  expect(planned(session, 'label-0').anchor.x).toBe(51.5);
  expect(planned(session, 'label-0').anchor.y).toBe(61.25);
  expect(labelAt(map, 0).position.x).toBe(50);
  expect(labelAt(map, 0).position.y).toBe(60);
  expect(session.canUndo()).toBe(false);
  session.cancelDrag();
  expect(session.plan()).toEqual(before);
});

// S4
it('S4 dropAt after many dragTo calls adds one step: one undo restores the exact stored point, one redo applies it again', () => {
  const { map, session } = fresh();
  selectFirst(session);
  expect(codeOf(session.dragTo(51, 61))).toBe('ok');
  expect(codeOf(session.dragTo(52, 62))).toBe('ok');
  expect(codeOf(session.dragTo(53.5, 63.25))).toBe('ok');
  expect(codeOf(session.dropAt(123.456, 78.9))).toBe('ok');
  expect(session.canUndo()).toBe(true);
  expect(codeOf(session.undo())).toBe('ok');
  expect(labelAt(map, 0).position.x).toBe(50);
  expect(labelAt(map, 0).position.y).toBe(60);
  expect(session.canUndo()).toBe(false);
  expect(codeOf(session.redo())).toBe('ok');
  expect(labelAt(map, 0).position.x).toBe(Math.fround(123.456));
  expect(labelAt(map, 0).position.y).toBe(Math.fround(78.9));
  expect(session.canRedo()).toBe(false);
});

// S5
it('S5 the stored point after a drop equals Math.fround of the dropped point, and save() re-reads to the model', () => {
  const { map, session } = fresh();
  selectFirst(session);
  expect(codeOf(session.dropAt(123.456, 78.9))).toBe('ok');
  const position = labelAt(map, 0).position;
  expect(Object.is(position.x, Math.fround(123.456))).toBe(true);
  expect(Object.is(position.y, Math.fround(78.9))).toBe(true);
  const { bytes } = savedOk(session.save());
  expect(readWdMap(bytes)).toEqual(map);
});

// S6
it('S6 a drop equal to the stored point after rounding gives noop, with no step and dirty() false', () => {
  const { map, session } = fresh();
  selectFirst(session);
  expect(codeOf(session.dropAt(50.0000001, 60.0000001))).toBe('noop');
  expect(session.dirty()).toBe(false);
  expect(session.canUndo()).toBe(false);
  expect(labelAt(map, 0).position.x).toBe(50);
  expect(labelAt(map, 0).position.y).toBe(60);
});

it('S6 NaN, an infinity and 1e39 give value, and the map is unchanged', () => {
  const { map, session } = fresh();
  selectFirst(session);
  expect(codeOf(session.dropAt(Number.NaN, 61))).toBe('value');
  expect(codeOf(session.dropAt(50, Number.POSITIVE_INFINITY))).toBe('value');
  expect(codeOf(session.dropAt(1e39, 61))).toBe('value');
  expect(labelAt(map, 0).position.x).toBe(50);
  expect(labelAt(map, 0).position.y).toBe(60);
  expect(session.dirty()).toBe(false);
  expect(session.canUndo()).toBe(false);
});

// S7
it('S7 applyText stores a new text, and the stored text again gives noop', () => {
  const { session } = fresh();
  selectFirst(session);
  expect(codeOf(session.applyText('Northmill Keep'))).toBe('ok');
  expect(planned(session, 'label-0').text).toBe('Northmill Keep');
  expect(codeOf(session.applyText('Northmill Keep'))).toBe('noop');
  expect(planned(session, 'label-0').text).toBe('Northmill Keep');
});

it('S7 a control character gives format, a text over the string limit gives limit, and the empty string gives empty; each leaves the map unchanged', () => {
  const { map, session } = fresh();
  selectFirst(session);
  expect(codeOf(session.applyText('a\u0000b'))).toBe('format');
  expect(labelAt(map, 0).text).toBe('Northmill');
  expect(codeOf(session.applyText('a'.repeat(2 ** 24 + 1)))).toBe('limit');
  expect(labelAt(map, 0).text).toBe('Northmill');
  expect(codeOf(session.applyText(''))).toBe('empty');
  expect(labelAt(map, 0).text).toBe('Northmill');
}, 30_000);

// S8
it('S8 for a label holding a line feed, applyText(fieldText()) gives noop and keeps the line feed; retyping replaces the whole text', () => {
  const source = writeWdMap(newMap());
  const map = readWdMap(source);
  labelAt(map, 0).text = 'North\nmill';
  const session = new LabelSession(map, source, FILE);
  selectFirst(session);
  expect(session.fieldText()).toBe('North mill');
  expect(codeOf(session.applyText(session.fieldText()))).toBe('noop');
  expect(labelAt(map, 0).text).toBe('North\nmill');
  expect(planned(session, 'label-0').text).toBe('North\nmill');
  expect(codeOf(session.applyText('New Name'))).toBe('ok');
  expect(labelAt(map, 0).text).toBe('New Name');
});

// S9
it('S9 undo and redo on an empty history give empty-history; canUndo and canRedo follow the history', () => {
  const { session } = fresh();
  expect(codeOf(session.undo())).toBe('empty-history');
  expect(codeOf(session.redo())).toBe('empty-history');
  expect(session.canUndo()).toBe(false);
  expect(session.canRedo()).toBe(false);
  selectFirst(session);
  expect(codeOf(session.applyText('ONE'))).toBe('ok');
  expect(session.canUndo()).toBe(true);
  expect(session.canRedo()).toBe(false);
  expect(codeOf(session.undo())).toBe('ok');
  expect(session.canUndo()).toBe(false);
  expect(session.canRedo()).toBe(true);
  expect(codeOf(session.redo())).toBe('ok');
  expect(session.canUndo()).toBe(true);
  expect(session.canRedo()).toBe(false);
});

it('S9 a move recorded after an undo clears redo', () => {
  const { session } = fresh();
  selectFirst(session);
  expect(codeOf(session.applyText('ONE'))).toBe('ok');
  expect(codeOf(session.undo())).toBe('ok');
  expect(session.canRedo()).toBe(true);
  expect(codeOf(session.dropAt(10, 10))).toBe('ok');
  expect(session.canRedo()).toBe(false);
  expect(codeOf(session.redo())).toBe('empty-history');
});

// S10
it('S10 while a drag is open select, applyText, undo and redo give drag; after cancelDrag they work', () => {
  const { map, session } = fresh();
  selectFirst(session);
  expect(codeOf(session.applyText('SEED'))).toBe('ok');
  expect(codeOf(session.dragTo(60, 70))).toBe('ok');
  expect(codeOf(session.select('label-1'))).toBe('drag');
  expect(codeOf(session.applyText('OTHER'))).toBe('drag');
  expect(codeOf(session.undo())).toBe('drag');
  expect(codeOf(session.redo())).toBe('drag');
  expect(labelAt(map, 0).text).toBe('SEED');
  session.cancelDrag();
  expect(codeOf(session.undo())).toBe('ok');
  expect(labelAt(map, 0).text).toBe('Northmill');
  expect(codeOf(session.redo())).toBe('ok');
  expect(labelAt(map, 0).text).toBe('SEED');
  expect(codeOf(session.select('label-1'))).toBe('ok');
  expect(session.selected()?.id).toBe('label-1');
  expect(codeOf(session.applyText('OTHER'))).toBe('ok');
  expect(labelAt(map, 1).text).toBe('OTHER');
});

// S11
it('S11 dirty() is false at the start, true after an accepted edit, false after markSaved with the saved revision, true after another edit, and true after undoing back to the saved state', () => {
  const { session } = fresh();
  expect(session.dirty()).toBe(false);
  selectFirst(session);
  expect(codeOf(session.applyText('EDIT ONE'))).toBe('ok');
  expect(session.dirty()).toBe(true);
  const { revision } = savedOk(session.save());
  session.markSaved(revision);
  expect(session.dirty()).toBe(false);
  expect(codeOf(session.applyText('EDIT TWO'))).toBe('ok');
  expect(session.dirty()).toBe(true);
  expect(codeOf(session.undo())).toBe('ok');
  expect(session.dirty()).toBe(true);
});

it('S11 a markSaved of an older revision, called after a further edit, leaves dirty() true', () => {
  const { session } = fresh();
  selectFirst(session);
  expect(codeOf(session.applyText('EDIT ONE'))).toBe('ok');
  const { revision: older } = savedOk(session.save());
  expect(codeOf(session.applyText('EDIT TWO'))).toBe('ok');
  session.markSaved(older);
  expect(session.dirty()).toBe(true);
});

// S12
it('S12 save() of an unchanged session returns bytes equal to the source, as a different object', () => {
  const { source, session } = fresh();
  const { bytes } = savedOk(session.save());
  expect(bytes).not.toBe(source);
  expect(byteEq(bytes, source)).toBe(true);
});

it('S12 save() of an edited session returns bytes that re-read to the edited model', () => {
  const { map, session } = fresh();
  selectFirst(session);
  expect(codeOf(session.applyText('SAVED TEXT'))).toBe('ok');
  expect(labelAt(map, 0).text).toBe('SAVED TEXT');
  const { bytes } = savedOk(session.save());
  expect(readWdMap(bytes)).toEqual(map);
});

it('S12 a model the validator refuses gives invalid, and the F6 model gives unverified; each refusal has exactly the keys ok and code', () => {
  const source = writeWdMap(newMap());
  const badWidth = readWdMap(source);
  badWidth.mapWidth = Number.NaN;
  expect(refusalCode(new LabelSession(badWidth, source, FILE).save())).toBe('invalid');

  const f6 = readWdMap(source);
  labelAt(f6, 0).position = { x: 123.456, y: 78.9 };
  expect(refusalCode(new LabelSession(f6, source, FILE).save())).toBe('unverified');
});

// S13
it('S13 fieldText() is the empty string with no selection', () => {
  const { session } = fresh();
  expect(session.fieldText()).toBe('');
});

it('S13 editedName gives the listed names, and a backslash is kept as an ordinary character', () => {
  expect(editedName('world.wonderdraft_map')).toBe('world-edited.wonderdraft_map');
  expect(editedName('world')).toBe('world-edited.wonderdraft_map');
  expect(editedName('WORLD.WONDERDRAFT_MAP')).toBe('WORLD-edited.wonderdraft_map');
  expect(editedName('a/b/world.wonderdraft_map')).toBe('world-edited.wonderdraft_map');
  expect(editedName('a\\world.wonderdraft_map')).toBe('a\\world-edited.wonderdraft_map');
});

// S14
it('S14 generation rises on an accepted move, undo, redo, a preview change, a drop that closes the preview, and a cancel', () => {
  const { session } = fresh();
  selectFirst(session);
  let g = session.generation();
  expect(codeOf(session.dragTo(51, 61))).toBe('ok');
  expect(session.generation()).toBeGreaterThan(g);
  g = session.generation();
  session.cancelDrag();
  expect(session.generation()).toBeGreaterThan(g);
  g = session.generation();
  expect(codeOf(session.applyText('Edit'))).toBe('ok');
  expect(session.generation()).toBeGreaterThan(g);
  g = session.generation();
  expect(codeOf(session.undo())).toBe('ok');
  expect(session.generation()).toBeGreaterThan(g);
  g = session.generation();
  expect(codeOf(session.redo())).toBe('ok');
  expect(session.generation()).toBeGreaterThan(g);
  g = session.generation();
  expect(codeOf(session.dragTo(51, 61))).toBe('ok');
  expect(session.generation()).toBeGreaterThan(g);
  g = session.generation();
  expect(codeOf(session.dropAt(52, 62))).toBe('ok');
  expect(session.generation()).toBeGreaterThan(g);
});

it('S14 a refusal that leaves the plan unchanged does not raise generation', () => {
  const { session } = fresh();
  selectFirst(session);
  expect(codeOf(session.dragTo(51, 61))).toBe('ok');
  const duringDrag = session.generation();
  expect(codeOf(session.dragTo(Number.NaN, 61))).toBe('value');
  expect(session.generation()).toBe(duringDrag);
  expect(codeOf(session.select('label-99'))).toBe('drag');
  expect(session.generation()).toBe(duringDrag);
  session.cancelDrag();
  const idle = session.generation();
  expect(codeOf(session.applyText(''))).toBe('empty');
  expect(session.generation()).toBe(idle);
  expect(codeOf(session.select('label-99'))).toBe('index');
  expect(session.generation()).toBe(idle);
  expect(codeOf(session.dropAt(Number.NaN, 61))).toBe('value');
  expect(session.generation()).toBe(idle);
});

// S15
it('S15 with no selection dragTo, dropAt and applyText give unselected', () => {
  const { session } = fresh();
  expect(codeOf(session.dragTo(1, 1))).toBe('unselected');
  expect(codeOf(session.dropAt(1, 1))).toBe('unselected');
  expect(codeOf(session.applyText('Hi'))).toBe('unselected');
});

it('S15 dragTo with NaN and with 1e39 give value and leave the preview as it was', () => {
  const { session } = fresh();
  selectFirst(session);
  expect(codeOf(session.dragTo(51, 61))).toBe('ok');
  const before = deepCopy(session.plan());
  expect(codeOf(session.dragTo(Number.NaN, 61))).toBe('value');
  expect(session.plan()).toEqual(before);
  expect(codeOf(session.dragTo(1e39, 61))).toBe('value');
  expect(session.plan()).toEqual(before);
  expect(planned(session, 'label-0').anchor.x).toBe(51);
  expect(planned(session, 'label-0').anchor.y).toBe(61);
});

it('S15 dropAt with no earlier dragTo commits one step', () => {
  const { map, session } = fresh();
  selectFirst(session);
  expect(codeOf(session.dropAt(55.5, 65.5))).toBe('ok');
  expect(labelAt(map, 0).position.x).toBe(55.5);
  expect(labelAt(map, 0).position.y).toBe(65.5);
  expect(session.canUndo()).toBe(true);
  expect(codeOf(session.undo())).toBe('ok');
  expect(session.canUndo()).toBe(false);
  expect(labelAt(map, 0).position.x).toBe(50);
  expect(labelAt(map, 0).position.y).toBe(60);
});

it('S15 the D4 check order holds for calls that fail two checks', () => {
  const none = fresh();
  expect(codeOf(none.session.applyText(''))).toBe('unselected');
  expect(codeOf(none.session.dragTo(Number.NaN, 1))).toBe('unselected');
  expect(codeOf(none.session.dropAt(Number.NaN, 1))).toBe('unselected');

  const open = fresh();
  selectFirst(open.session);
  expect(codeOf(open.session.dragTo(51, 61))).toBe('ok');
  expect(codeOf(open.session.applyText(''))).toBe('drag');
  expect(codeOf(open.session.select('label-99'))).toBe('drag');
  expect(codeOf(open.session.undo())).toBe('drag');
  open.session.cancelDrag();
});

it('S15 after a 1.5 px drag and a dropAt at the stored point (noop), the preview is closed, select and undo do not give drag, and generation rises by one at that dropAt', () => {
  const { map, session } = fresh();
  selectFirst(session);
  expect(codeOf(session.dragTo(51.5, 61.5))).toBe('ok');
  const beforeDrop = session.generation();
  expect(codeOf(session.dropAt(50, 60))).toBe('noop');
  expect(session.generation()).toBe(beforeDrop + 1);
  expect(planned(session, 'label-0').anchor.x).toBe(50);
  expect(planned(session, 'label-0').anchor.y).toBe(60);
  expect(codeOf(session.select('label-0'))).not.toBe('drag');
  expect(codeOf(session.undo())).not.toBe('drag');
  expect(labelAt(map, 0).position.x).toBe(50);
  expect(labelAt(map, 0).position.y).toBe(60);
});
