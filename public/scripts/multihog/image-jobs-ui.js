import { getChatIdentity } from '../chat-state-client.js';
import { getRequestHeaders } from '../../script.js';
import { callGenericPopup, POPUP_TYPE } from '../popup.js';
import { controlImageJob, listImageJobs } from './image-generation-client.js';

/** An explicit view of durable jobs, including those started before a reload. */
export async function showImageJobs() {
    const identity = getChatIdentity();
    const chatId = identity.state === 'loaded' ? identity.chatId : null;
    const root = document.createElement('div');
    const title = document.createElement('h3');
    title.textContent = 'Image jobs'; root.append(title);
    const note = document.createElement('p');
    note.textContent = 'Images do not block generation. Jobs stay with their original campaign across reloads. Managed image storage is limited to 512 MB per user; images are not silently deleted.';
    root.append(note);
    const status = document.createElement('p'); root.append(status);
    const list = document.createElement('div'); root.append(list);
    let closed = false, busy = false, actionError = '';
    async function refresh() {
        if (closed || busy) return;
        busy = true;
        try {
            const { jobs } = await listImageJobs(chatId, { headers: getRequestHeaders() });
            if (closed) return;
            list.replaceChildren(); status.textContent = actionError || (jobs.length ? '' : 'No image jobs for this campaign.');
            for (const job of jobs) {
                const row = document.createElement('div');
                row.style.cssText = 'text-align:left;padding:10px;border-bottom:1px solid #8885';
                const label = document.createElement('p');
                const sourceLabel = job.request.source === 'native' ? 'Native' : 'Pollinations';
                label.textContent = `${job.request.target?.subjectId || 'Preview'} [${sourceLabel}] — ${job.status} (attempt ${job.attempts}/4)`;
                row.append(label);
                if (job.error) { const error = document.createElement('p'); error.textContent = job.error.message; row.append(error); }
                if (job.output?.reference) {
                    const link = document.createElement('a'); link.textContent = 'Open generated image';
                    link.href = job.output.reference; link.target = '_blank'; link.rel = 'noopener'; row.append(link);
                }
                const action = job.status === 'failed' && job.retryable !== false ? 'retry'
                    : ['queued', 'running', 'waiting_retry'].includes(job.status) ? 'abort' : null;
                if (action) {
                    const button = document.createElement('button');
                    button.className = 'menu_button'; button.textContent = action === 'retry' ? 'Retry' : 'Cancel';
                    button.addEventListener('click', async () => {
                        button.disabled = true;
                        actionError = '';
                        try { await controlImageJob(job, action, { headers: getRequestHeaders() }); }
                        catch (error) { actionError = error.message; status.textContent = actionError; }
                        finally { button.disabled = false; await refresh(); }
                    });
                    row.append(button);
                }
                list.append(row);
            }
        } catch (error) { if (!closed) status.textContent = error.message; }
        finally { busy = false; }
    }
    await refresh();
    const timer = setInterval(() => { void refresh(); }, 2000);
    try { await callGenericPopup(root, POPUP_TYPE.TEXT, '', { wide: true, okButton: 'Close' }); }
    finally { closed = true; clearInterval(timer); }
}
