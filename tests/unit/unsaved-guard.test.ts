import { describe, expect, it, vi } from 'vitest';
import { createUnsavedGuard } from '../../electron/unsaved.ts';

// onClose is synchronous and the ask is a promise, so the close callback runs after a macrotask.
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

function makeEvent() {
  return { preventDefault: vi.fn() };
}

describe('unsaved-edit guard', () => {
  it('U1 not dirty: confirmDiscard resolves true and ask is not called', async () => {
    const ask = vi.fn(async () => false);
    const guard = createUnsavedGuard(ask);
    await expect(guard.confirmDiscard()).resolves.toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it('U2 dirty and ask answers false: confirmDiscard resolves false', async () => {
    const ask = vi.fn(async () => false);
    const guard = createUnsavedGuard(ask);
    guard.set(true);
    await expect(guard.confirmDiscard()).resolves.toBe(false);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('U2 dirty and ask answers true: confirmDiscard resolves true', async () => {
    const ask = vi.fn(async () => true);
    const guard = createUnsavedGuard(ask);
    guard.set(true);
    await expect(guard.confirmDiscard()).resolves.toBe(true);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it.each([1, 'true', null])('U3 set(%j) is refused and a clean guard stays clean', value => {
    const guard = createUnsavedGuard(vi.fn(async () => true));
    expect(guard.set(value)).toBe(false);
    expect(guard.isDirty()).toBe(false);
  });

  it.each([1, 'true', null])('U3 set(%j) is refused and a dirty guard stays dirty', value => {
    const guard = createUnsavedGuard(vi.fn(async () => true));
    guard.set(true);
    expect(guard.set(value)).toBe(false);
    expect(guard.isDirty()).toBe(true);
  });

  it('U3 set accepts the booleans true and false', () => {
    const guard = createUnsavedGuard(vi.fn(async () => true));
    guard.set(true);
    expect(guard.isDirty()).toBe(true);
    guard.set(false);
    expect(guard.isDirty()).toBe(false);
  });

  it('U4 onClose when not dirty does nothing: no preventDefault, no ask, no close', async () => {
    const ask = vi.fn(async () => true);
    const guard = createUnsavedGuard(ask);
    const event = makeEvent();
    const close = vi.fn();
    guard.onClose(event, close);
    await flush();
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(ask).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
  });

  it('U4 onClose when dirty prevents once and asks once; on false it does not close', async () => {
    const ask = vi.fn(async () => false);
    const guard = createUnsavedGuard(ask);
    guard.set(true);
    const event = makeEvent();
    const close = vi.fn();
    guard.onClose(event, close);
    await flush();
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });

  it('U4 onClose when dirty and ask true closes once; the next onClose passes without asking', async () => {
    const ask = vi.fn(async () => true);
    const guard = createUnsavedGuard(ask);
    guard.set(true);
    const first = makeEvent();
    const close = vi.fn();
    guard.onClose(first, close);
    await flush();
    expect(first.preventDefault).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);

    const second = makeEvent();
    guard.onClose(second, close);
    await flush();
    expect(second.preventDefault).not.toHaveBeenCalled();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
