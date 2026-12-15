// Card 2.12 (detail D4 to D8): the label session for one open map. It holds the decoded map, the opened
// bytes, one LabelEditor for committed edits, the selection and a drag preview. The preview is kept
// outside the editor's history, so a drag of any length is one undo step. Coordinates are map
// coordinates. No DOM types and no Node APIs.
import { LabelEditor } from '../../core/edit/label-edit.ts';
import type { LabelCode } from '../../core/edit/label-edit.ts';
import type { WdMap } from '../../core/formats/wonderdraft-map.ts';
import { joinLineBreaks } from '../../core/labels/plan.ts';
import type { PlanLabel } from '../../core/labels/plan.ts';
import { saveMap } from '../../core/save/save-map.ts';
import type { SaveCode } from '../../core/save/save-map.ts';
import { labelsFor } from './elements.ts';

export type SessionCode = LabelCode | 'empty-history' | 'unselected' | 'drag' | 'empty';

export type SessionVerdict<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly code: SessionCode };

export type SessionSave =
  | { readonly ok: true; readonly bytes: Uint8Array; readonly suggestedName: string; readonly revision: number }
  | { readonly ok: false; readonly code: SaveCode };

interface Preview {
  readonly index: number;
  readonly x: number;
  readonly y: number;
}

const OK: SessionVerdict<void> = { ok: true, value: undefined };
const ID_FORM = /^label-(0|[1-9][0-9]*)$/;
const EDITED_EXT = '.wonderdraft_map';
const EDITED_SUFFIX = '-edited.wonderdraft_map';

function fail(code: SessionCode): SessionVerdict<void> {
  return { ok: false, code };
}

// D4: an id picks a label only when it has the id form, is in the current plan, and names a label
// with non-empty text and a non-negative extraSpacingChar. labelsFor admits both kinds of label and
// the pass skips them, so a pick never returns them.
function pickIndex(map: WdMap, id: string): number | undefined {
  const match = ID_FORM.exec(id);
  if (match === null) return undefined;
  const planned = labelsFor(map).labels.find((label) => label.id === id);
  if (planned === undefined || planned.text.length === 0 || planned.extraSpacingChar < 0) return undefined;
  return Number(match[1]);
}

// D8: the final path segment, with the extension matched in lower case and replaced, or appended.
export function editedName(name: string): string {
  const base = name.slice(name.lastIndexOf('/') + 1);
  if (base.slice(-EDITED_EXT.length).toLowerCase() === EDITED_EXT) {
    return base.slice(0, base.length - EDITED_EXT.length) + EDITED_SUFFIX;
  }
  return base + EDITED_SUFFIX;
}

export class LabelSession {
  private readonly map: WdMap;
  private readonly source: Uint8Array;
  private readonly name: string;
  private readonly editor: LabelEditor;
  private selection: number | undefined = undefined;
  private preview: Preview | undefined = undefined;
  private gen = 0;
  private rev = 0;
  private savedRev = 0;

  constructor(map: WdMap, source: Uint8Array, name: string, options?: { maxSteps: number; maxBytes: number }) {
    this.map = map;
    this.source = source;
    this.name = name;
    this.editor = new LabelEditor(map, options);
  }

  // The plan is the drawable labels; while a drag is open, the dragged label's anchor is the preview.
  plan(): readonly PlanLabel[] {
    const labels = labelsFor(this.map).labels;
    const preview = this.preview;
    if (preview === undefined) return labels;
    const id = `label-${preview.index}`;
    return labels.map((label) => (label.id === id ? { ...label, anchor: { x: preview.x, y: preview.y } } : label));
  }

  generation(): number {
    return this.gen;
  }

  select(id: string | undefined): SessionVerdict<void> {
    if (this.preview !== undefined) return fail('drag');
    if (id === undefined) {
      this.selection = undefined;
      return OK;
    }
    const index = pickIndex(this.map, id);
    if (index === undefined) return fail('index');
    this.selection = index;
    return OK;
  }

  selected(): { id: string; index: number } | undefined {
    const index = this.selection;
    return index === undefined ? undefined : { id: `label-${index}`, index };
  }

  fieldText(): string {
    const index = this.selection;
    if (index === undefined) return '';
    return joinLineBreaks(this.editor.text(index) ?? '');
  }

  // D5: a preview only; the map and the history are untouched.
  dragTo(x: number, y: number): SessionVerdict<void> {
    const index = this.selection;
    if (index === undefined) return fail('unselected');
    const px = Math.fround(x);
    const py = Math.fround(y);
    if (!Number.isFinite(px) || !Number.isFinite(py)) return fail('value');
    const current = this.preview;
    if (current !== undefined && current.index === index && Object.is(current.x, px) && Object.is(current.y, py)) {
      return OK;
    }
    this.preview = { index, x: px, y: py };
    this.gen += 1;
    return OK;
  }

  // D5: closes the preview on every outcome after the unselected check; an accepted drop commits once.
  dropAt(x: number, y: number): SessionVerdict<void> {
    const index = this.selection;
    if (index === undefined) return fail('unselected');
    const hadPreview = this.preview !== undefined;
    this.preview = undefined;
    const verdict = this.editor.moveTo(index, Math.fround(x), Math.fround(y));
    if (verdict.ok) {
      this.rev += 1;
      this.gen += 1;
      return OK;
    }
    if (hadPreview) this.gen += 1;
    return fail(verdict.code);
  }

  cancelDrag(): void {
    if (this.preview === undefined) return;
    this.preview = undefined;
    this.gen += 1;
  }

  // D7: an unchanged field text (joined line feeds) is a noop, so Enter never rewrites a label.
  applyText(text: string): SessionVerdict<void> {
    if (this.preview !== undefined) return fail('drag');
    const index = this.selection;
    if (index === undefined) return fail('unselected');
    if (text === '') return fail('empty');
    if (text === joinLineBreaks(this.editor.text(index) ?? '')) return fail('noop');
    const verdict = this.editor.setText(index, text);
    if (!verdict.ok) return fail(verdict.code);
    this.rev += 1;
    this.gen += 1;
    return OK;
  }

  undo(): SessionVerdict<void> {
    if (this.preview !== undefined) return fail('drag');
    if (!this.editor.undo().ok) return fail('empty-history');
    this.rev += 1;
    this.gen += 1;
    return OK;
  }

  redo(): SessionVerdict<void> {
    if (this.preview !== undefined) return fail('drag');
    if (!this.editor.redo().ok) return fail('empty-history');
    this.rev += 1;
    this.gen += 1;
    return OK;
  }

  canUndo(): boolean {
    return this.editor.canUndo();
  }

  canRedo(): boolean {
    return this.editor.canRedo();
  }

  // D8: dirty when the revision differs from the one last marked saved.
  dirty(): boolean {
    return this.rev !== this.savedRev;
  }

  markSaved(revision: number): void {
    this.savedRev = revision;
  }

  // D8: a refusal carries the code only; the path, message and cause stay inside the core.
  save(): SessionSave {
    const verdict = saveMap(this.map, this.source);
    if (!verdict.ok) return { ok: false, code: verdict.code };
    return { ok: true, bytes: verdict.bytes, suggestedName: editedName(this.name), revision: this.rev };
  }
}
