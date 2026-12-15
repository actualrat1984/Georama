// Card 2.12, D11 (RED draft): the viewer edit keys. Pure: no DOM types. Synthetic key inputs only.
import { describe, expect, it } from 'vitest';
import { fieldKeyFor, type KeyInput, shortcutFor } from '../../src/renderer/viewer/edit-keys.ts';

const press = (key: string, over: Partial<Omit<KeyInput, 'key'>> = {}): KeyInput => ({
  key,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  inTextField: false,
  ...over,
});

// K3 inputs: none of these is an undo or redo shortcut.
const NOT_SHORTCUTS: Array<[string, KeyInput]> = [
  ['Ctrl+Y', press('y', { ctrlKey: true })],
  ['Delete', press('Delete')],
  ['plain z', press('z')],
  ['Alt+Ctrl+Z', press('z', { ctrlKey: true, altKey: true })],
  ['Meta+Z', press('z', { metaKey: true })],
];

// K4 inputs: the Ctrl+Z and Ctrl+Shift+Z chords, and each K3 input, all with the focus in a text field.
const IN_TEXT_FIELD: Array<[string, KeyInput]> = [
  ['Ctrl+Z', press('z', { ctrlKey: true, inTextField: true })],
  ['Ctrl+Shift+Z', press('z', { ctrlKey: true, shiftKey: true, inTextField: true })],
  ...NOT_SHORTCUTS.map(([name, input]): [string, KeyInput] => [name, { ...input, inTextField: true }]),
];

describe('viewer edit keys (D11)', () => {
  it('K1 Ctrl+Z with Shift off gives undo, for the key z and for Z', () => {
    expect(shortcutFor(press('z', { ctrlKey: true }))).toBe('undo');
    expect(shortcutFor(press('Z', { ctrlKey: true }))).toBe('undo');
  });

  it('K2 Ctrl+Shift+Z gives redo, for the key z and for Z', () => {
    expect(shortcutFor(press('z', { ctrlKey: true, shiftKey: true }))).toBe('redo');
    expect(shortcutFor(press('Z', { ctrlKey: true, shiftKey: true }))).toBe('redo');
  });

  it.each(NOT_SHORTCUTS)('K3 %s gives undefined', (_name, input) => {
    expect(shortcutFor(input)).toBeUndefined();
  });

  it.each(IN_TEXT_FIELD)('K4 %s in a text field gives undefined', (_name, input) => {
    expect(shortcutFor(input)).toBeUndefined();
  });

  it('K5 fieldKeyFor gives apply for Enter and revert for Escape', () => {
    expect(fieldKeyFor('Enter')).toBe('apply');
    expect(fieldKeyFor('Escape')).toBe('revert');
  });

  it('K5 fieldKeyFor gives undefined for Tab, z and the empty string', () => {
    expect(fieldKeyFor('Tab')).toBeUndefined();
    expect(fieldKeyFor('z')).toBeUndefined();
    expect(fieldKeyFor('')).toBeUndefined();
  });
});
