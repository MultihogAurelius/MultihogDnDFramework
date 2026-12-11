const FRAME_MS = 40;
const REVEAL_MS = 440;

/** Show live frames or pace checkpoint batches when the live stream is unavailable. */
export function createGenerationDraftDisplay() {
    let runId = null;
    let visible = '';
    let timer;

    function reset() {
        clearTimeout(timer);
        runId = null;
        visible = '';
    }

    function show(id, text, initialText, render, { live = false } = {}) {
        clearTimeout(timer);
        if (runId !== id) {
            runId = id;
            visible = initialText;
        }
        if (live || !text.startsWith(visible)) {
            visible = text;
            render(visible);
            return;
        }

        const remaining = Array.from(text.slice(visible.length));
        const step = Math.max(1, Math.ceil(remaining.length / (REVEAL_MS / FRAME_MS)));
        let offset = 0;
        function frame() {
            visible += remaining.slice(offset, offset + step).join('');
            offset += step;
            render(visible);
            if (offset < remaining.length) timer = setTimeout(frame, FRAME_MS);
        }
        frame();
    }

    return { show, reset };
}
