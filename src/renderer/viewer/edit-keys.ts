// Card 2.12, D11: the viewer edit keys. Pure: no DOM types and no imports, so the key rules are testable from
// plain key inputs. The caller maps a real key event onto KeyInput.

export type KeyInput = Readonly<{
  key: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  inTextField: boolean;
}>;
export type EditShortcut = 'undo' | 'redo';
export type FieldKey = 'apply' | 'revert';

// Ctrl+Z is undo and Ctrl+Shift+Z is redo. Any Alt or Meta chord, and any key while the focus is in a text field
// (which keeps its own undo), is not a shortcut. The key is compared in lower case.
export function shortcutFor(input: KeyInput): EditShortcut | undefined {
  if (input.inTextField || input.altKey || input.metaKey || !input.ctrlKey) return undefined;
  if (input.key.toLowerCase() !== 'z') return undefined;
  return input.shiftKey ? 'redo' : 'undo';
}

// Enter applies a text field's edit and Escape reverts it.
export function fieldKeyFor(key: string): FieldKey | undefined {
  if (key === 'Enter') return 'apply';
  if (key === 'Escape') return 'revert';
  return undefined;
}
