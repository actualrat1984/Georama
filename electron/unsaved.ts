export interface UnsavedGuard {
  set(value: unknown): boolean;
  isDirty(): boolean;
  confirmDiscard(): Promise<boolean>;
  onClose(event: { preventDefault(): void }, close: () => void): void;
}

/**
 * Tracks whether the viewer has unsaved edits. `ask` is the question put to the user
 * (true means discard). The guard only changes state through `set`.
 */
export function createUnsavedGuard(ask: () => Promise<boolean>): UnsavedGuard {
  let dirty = false;
  // Set just before the guard's own close() call, so the close event that follows passes.
  let passNextClose = false;

  return {
    set(value: unknown): boolean {
      if (typeof value !== 'boolean') return false;
      dirty = value;
      return true;
    },

    isDirty(): boolean {
      return dirty;
    },

    async confirmDiscard(): Promise<boolean> {
      if (!dirty) return true;
      return ask();
    },

    onClose(event: { preventDefault(): void }, close: () => void): void {
      if (passNextClose) {
        passNextClose = false;
        return;
      }
      if (!dirty) return;
      event.preventDefault();
      void ask().then((discard) => {
        if (discard !== true) return;
        passNextClose = true;
        close();
      });
    },
  };
}
