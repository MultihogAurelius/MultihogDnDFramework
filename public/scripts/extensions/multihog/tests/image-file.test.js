import { afterEach, expect, it, vi } from 'vitest';
import { fileToDataUrl } from '../../../multihog/image-file.js';
afterEach(() => { vi.unstubAllGlobals(); });

it('passes the selected image through without resizing or recompression', async () => {
    const file = { type: 'image/png', name: 'full-resolution.png' };
    let reader, selected;
    vi.stubGlobal('FileReader', class { constructor() { reader = this; } readAsDataURL(value) { selected = value; } });
    const pending = fileToDataUrl(file);
    expect(selected).toBe(file);
    const original = 'data:image/png;base64,ORIGINAL';
    reader.onload({ target: { result: original } });
    expect(await pending).toBe(original);
});
it('rejects non-images before allocating a reader and propagates file-read failure', async () => {
    const construct = vi.fn();
    let reader;
    vi.stubGlobal('FileReader', class { constructor() { construct(); reader = this; } readAsDataURL() {} });
    for (const file of [null, {}, { type: 'text/plain' }]) await expect(fileToDataUrl(file)).rejects.toThrow('Not an image');
    expect(construct).not.toHaveBeenCalled();
    const pending = fileToDataUrl({ type: 'image/webp' });
    const error = new Error('Cannot read file'); reader.onerror(error);
    await expect(pending).rejects.toBe(error);
});
