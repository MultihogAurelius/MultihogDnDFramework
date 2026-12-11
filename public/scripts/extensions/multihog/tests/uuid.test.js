import { afterEach, expect, it, vi } from 'vitest';
import { generateUuid } from '../../../multihog/uuid.js';

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

it('uses the native UUID API when it is available', () => {
    const uuid = '3e2fd9e1-0a7a-4f6d-9aaf-8a7a4babe7eb';
    const crypto = { randomUUID: vi.fn(() => uuid), getRandomValues: vi.fn() };
    vi.stubGlobal('crypto', crypto);

    const result = generateUuid();
    expect(result).toBe(uuid);
    expect(result).toMatch(uuidV4);
    expect(crypto.randomUUID).toHaveBeenCalledOnce();
    expect(crypto.randomUUID.mock.contexts[0]).toBe(crypto);
    expect(crypto.getRandomValues).not.toHaveBeenCalled();
});

it('uses random bytes and sets the v4 version and variant when randomUUID is unavailable', () => {
    const getRandomValues = vi.fn(bytes => bytes.fill(0xff));
    vi.stubGlobal('crypto', { randomUUID: undefined, getRandomValues });
    const random = vi.spyOn(Math, 'random');

    const result = generateUuid();
    expect(result).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
    expect(result).toMatch(uuidV4);
    expect(getRandomValues).toHaveBeenCalledExactlyOnceWith(expect.any(Uint8Array));
    expect(getRandomValues.mock.calls[0][0]).toHaveLength(16);
    expect(random).not.toHaveBeenCalled();
});

it.each([{}, undefined])('falls back to Math.random when crypto is %j', crypto => {
    vi.stubGlobal('crypto', crypto);
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);

    const result = generateUuid();
    expect(result).toBe('00000000-0000-4000-8000-000000000000');
    expect(result).toMatch(uuidV4);
    expect(random).toHaveBeenCalledTimes(16);
});
