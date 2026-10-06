/** Manual browser acceptance fixture. Run from the repo root; never opens real user data or a provider. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import crypto from 'node:crypto';
import { setConfigFilePath } from '../../src/util.js';
import { LorebookRepository } from '../../src/lorebooks/repository.js';
import { MultihogStateError } from '../../src/multihog/errors.js';

const workspace = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
setConfigFilePath(path.join(workspace, 'default/config.yaml'));
const { initializeAppStateRoot, closeAppStateRepository } = await import('../../src/app-state/registry.js');
const { initializeChatStateRoot, closeChatStateRepository } = await import('../../src/chat-state/registry.js');
const { initializeMultihogRoot, closeMultihogRepository } = await import('../../src/multihog/registry.js');
const { router } = await import('../../src/endpoints/generation.js');
const { router: multihogRouter } = await import('../../src/endpoints/multihog.js');
const { router: chatRouter } = await import('../../src/endpoints/chats.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'multihog-session-browser-'));
const directories = Object.fromEntries(['chats', 'groupChats', 'groups', 'worlds'].map(name => [name, path.join(root, name)]));
directories.root = root;
for (const directory of Object.values(directories)) fs.mkdirSync(directory, { recursive: true });
initializeAppStateRoot(root);
const lore = new LorebookRepository(root, { worldsDirectory: directories.worlds });
const chats = initializeChatStateRoot(directories);
let finishNarrator = false, failTracker = false;
const multihog = initializeMultihogRoot(root, { directories, chats, lore, readSecret: () => 'fixture-only',
    provider: { async *dispatch(request) {
        if (request.purpose === 'narrator') {
            finishNarrator = false;
            let batch = 0;
            while (!finishNarrator && !request.signal.aborted) {
                yield { type: 'delta', text: `Streamed batch ${++batch}. ` };
                await new Promise(resolve => setTimeout(resolve, 300));
            }
            if (request.signal.aborted) return;
            yield { type: 'delta', text: 'Complete durable reply.' };
        } else {
            if (failTracker && request.purpose === 'state-tracker') {
                throw new MultihogStateError('Injected tracker failure (disposable fixture).', 'FIXTURE_TRACKER_FAILED', 502);
            }
            yield { type: 'delta', text: 'NO_CHANGES_DETECTED' };
        }
        yield { type: 'done' };
    } },
});
const fixtures = ['Reload fixture', 'Other fixture'].map((name, index) => {
    const chat = chats.createChat({ kind: 'character', ownerKey: 'fixture', name, mutationId: `chat-${index}` });
    multihog.commitComponent({ scope: 'campaign', scopeId: chat.chatId, component: 'tracker', expectedRevision: 0,
        mutationId: `memo-${index}`, operations: [{ type: 'set', path: 'currentMemo', value: '[TIME]\nDay 1, 06:00\n[/TIME]' }] });
    return chat;
});
multihog.saveGenerationProfile({ id: 'fixture', name: 'Fixture', provider: 'openai', config: { model: 'fixture' },
    secretRefs: { apiKey: 'api_key_openai' }, expectedRevision: 0, mutationId: 'profile' });
const history = chats.createChat({ kind: 'character', ownerKey: 'fixture', name: 'Historical rebuild fixture',
    messages: [{ name: 'Narrator', mes: 'Original historical reply', swipe_id: 0, swipes: ['Original historical reply'] }],
    mutationId: 'historical-create' });
const historicalMessage = chats.getChat(history.chatId).messages[0];
const originalVariant = chats.listMessageVariants({ chatId: history.chatId, messageId: historicalMessage.message_id }).selectedVariantId;
const alternate = chats.commitChat({ chatId: history.chatId, expectedRevision: history.revision, loadToken: history.loadToken,
    mutationId: 'historical-alternate', operations: [{ type: 'message.replace', messageId: historicalMessage.message_id,
        payload: { ...historicalMessage, mes: 'Alternate historical reply', swipe_id: 1,
            swipes: ['Original historical reply', 'Alternate historical reply'] } }] });
const selected = chats.selectMessageVariant({ chatId: history.chatId, messageId: historicalMessage.message_id,
    variantId: originalVariant, expectedRevision: alternate.revision, loadToken: alternate.loadToken, mutationId: 'historical-original' });
multihog.commitComponent({ scope: 'campaign', scopeId: history.chatId, component: 'tracker', expectedRevision: 0,
    variantId: originalVariant, mutationId: 'historical-before', operations: [{ type: 'set', path: 'currentMemo', value: 'Memo for original reply' }] });
chats.commitChat({ chatId: history.chatId, expectedRevision: selected.revision, loadToken: selected.loadToken,
    mutationId: 'historical-future', operations: [
        { type: 'message.append', payload: { name: 'Player', is_user: true, mes: 'Future question' } },
        { type: 'message.append', payload: { name: 'Narrator', mes: 'Future reply must stay intact' } },
    ] });
const future = chats.getChat(history.chatId).messages[2];
multihog.commitComponent({ scope: 'campaign', scopeId: history.chatId, component: 'tracker', expectedRevision: 1,
    variantId: chats.listMessageVariants({ chatId: history.chatId, messageId: future.message_id }).selectedVariantId,
    mutationId: 'historical-after', operations: [{ type: 'set', path: 'currentMemo', value: 'Memo for future reply' }] });
const rebuildProfile = JSON.stringify(multihog.listGenerationProfiles().find(profile => profile.id === 'fixture'));
chats.database.prepare(`INSERT INTO multihog_rebuild_profiles(chat_id, profile_json, checksum, updated_at)
    VALUES (?, ?, ?, ?)`).run(history.chatId, rebuildProfile, crypto.createHash('sha256').update(rebuildProfile).digest('hex'), Date.now());
fixtures.push(history);

const app = express();
app.use(express.json());
app.use((request, _response, next) => { request.user = { directories }; next(); });
app.use('/api/generation', router);
app.use('/api/multihog', multihogRouter);
app.use('/api/chats', chatRouter);
app.use('/scripts', express.static(path.join(workspace, 'public/scripts')));
app.get('/fixture/load', (request, response) => {
    const id = fixtures.some(chat => chat.chatId === request.query.chatId) ? request.query.chatId : fixtures[0].chatId;
    response.json({ ...chats.getChat(id), fixtureFailTracker: failTracker,
        fixtureMemo: multihog.getComponent('campaign', id, 'tracker').value.currentMemo || '',
        fixtureHistoricalMessageId: id === history.chatId ? historicalMessage.message_id : null });
});
app.post('/fixture/finish', (_request, response) => { finishNarrator = true; response.json({ finished: true }); });
app.post('/fixture/fail', (request, response) => { failTracker = Boolean(request.body.fail); response.json({ failTracker }); });
app.post('/fixture/shutdown', (_request, response) => { response.json({ closed: true }); setTimeout(cleanup, 100); });
app.get('/', (_request, response) => response.type('html').send(`<!doctype html>
<meta charset="utf-8"><title>Disposable generation session acceptance</title>
<style>body{font:16px system-ui;background:#20242b;color:#eee;max-width:960px;margin:40px auto}
button,select,input{font:inherit;padding:8px;margin:4px}#messages{white-space:pre-wrap;min-height:160px;border:1px solid #555;padding:16px}
#generation-session-status{padding:16px;border:1px solid #d49b36;margin:16px 0}.generation-session-actions{display:flex;gap:8px}
#details{font:13px monospace;color:#a9b8cb}button:disabled{opacity:.4}</style>
<h1>Disposable generation session acceptance</h1><p>Real SQLite, HTTP, worker, and first-party viewer. Fake provider; accelerated retry clock. No user data.</p>
<select aria-label="Fixture chat">${fixtures.map(chat => `<option value="${chat.chatId}">${chat.name}</option>`).join('')}</select>
<input aria-label="Message" value="Proceed with the fixture."><button id="send">Send fixture message</button>
<button id="finish">Finish Narrator</button><button id="stop" hidden>Stop Narrator</button>
<button id="historical" hidden>Select historical alternate</button>
<button id="branch">Branch at first reply</button><pre id="branch-result"></pre>
<label><input id="fail" type="checkbox">Fail State Tracker</label>
<div id="generation-session-status" role="status" aria-live="polite" hidden></div><pre id="messages"></pre><p id="details"></p>
<script type="module">
import { beginChatLoad, getChatIdentity, setLoadedChatIdentity, selectSqliteMessageSwipe, branchSqliteChat } from '/scripts/chat-state-client.js';
import { applyRunSnapshotToMessages, isTerminalGenerationStatus } from '/scripts/generation-client.js';
import { createGenerationSession } from '/scripts/multihog/generation-session.js';
import { renderGenerationStatus } from '/scripts/multihog/generation-session-view.js';
const select = document.querySelector('select'), messages = [], region = document.getElementById('generation-session-status');
const headers = { 'Content-Type': 'application/json' };
const draw = () => { document.getElementById('messages').textContent = messages.map(m => (m.is_user ? 'Player: ' : 'Narrator: ') + m.mes).join('\\n\\n'); };
const session = createGenerationSession({ requestOptions: () => ({ headers }), view: {
    onBusy(busy) { document.getElementById('send').disabled = busy; document.getElementById('stop').hidden = !busy; },
    onStatus(status, run) {
        renderGenerationStatus(region, status, action => session.act(action));
        document.getElementById('details').textContent = 'Chat: ' + getChatIdentity().chatId + ' | Revision: ' + getChatIdentity().revision
            + (run ? ' | Run: ' + run.id + ' | Status: ' + run.status : '') + ' | Messages: ' + messages.length;
    },
    onQueued(queued, options) { messages.push({ message_id: queued.userMessageId, is_user: true, mes: options.text }); draw(); },
    onSnapshot(run, { renderMessage }) {
        if (renderMessage) {
            applyRunSnapshotToMessages(messages, run);
            if (isTerminalGenerationStatus(run.status) && !run.selectedVariantId && !run.assistantMessage) {
                const i = messages.findIndex(m => m.message_id === run.assistantMessageId); if (i >= 0) messages.splice(i, 1);
            }
            draw();
        }
    },
    onActionError(error) { document.getElementById('details').textContent = error.message; },
    onReload() { location.reload(); },
} });
select.value = new URL(location.href).searchParams.get('chatId') || select.options[0].value;
select.addEventListener('change', () => { location.href = '/?chatId=' + select.value; });
document.getElementById('send').addEventListener('click', () => {
    void session.submit({ text: document.querySelector('input[aria-label="Message"]').value, profileId: 'fixture' })
        .catch(error => { document.getElementById('details').textContent = error.message; });
});
document.getElementById('finish').addEventListener('click', () => fetch('/fixture/finish', { method: 'POST', headers }));
document.getElementById('stop').addEventListener('click', () => session.act('stop'));
document.getElementById('fail').addEventListener('change', event => fetch('/fixture/fail', {
    method: 'POST', headers, body: JSON.stringify({ fail: event.target.checked }),
}));
beginChatLoad('', select.value);
const loaded = await (await fetch('/fixture/load?chatId=' + select.value)).json();
document.getElementById('fail').checked = loaded.fixtureFailTracker;
setLoadedChatIdentity(loaded); messages.push(...loaded.messages); draw(); await session.open();
document.getElementById('branch').disabled = !messages.some(message => !message.is_user);
document.getElementById('branch').addEventListener('click', async () => {
    const output = document.getElementById('branch-result');
    try {
        const message = messages.find(message => !message.is_user);
        const branched = await branchSqliteChat({ name: 'Historical browser branch', throughMessageId: message.message_id,
            branchMessagePayload: structuredClone(message), headers });
        const state = await (await fetch('/api/multihog/bootstrap', { method: 'POST', headers,
            body: JSON.stringify({ chatId: branched.chatId }) })).json();
        const sourceAfter = await (await fetch('/fixture/load?chatId=' + loaded.chatId)).json();
        output.textContent = JSON.stringify({ sourceMemoBefore: loaded.fixtureMemo, sourceMemoAfter: sourceAfter.fixtureMemo,
            branchMemo: state.campaign.tracker?.value.currentMemo, branchChatId: branched.chatId,
            branchRevision: branched.revision, sourceRevision: sourceAfter.revision }, null, 2);
    } catch (error) { output.textContent = error.message; }
});
if (loaded.fixtureHistoricalMessageId) {
    const button = document.getElementById('historical'); button.hidden = false;
    button.addEventListener('click', async () => {
        try {
            const selected = await selectSqliteMessageSwipe({ messageId: loaded.fixtureHistoricalMessageId, swipeId: 1, headers });
            messages[0] = selected.message; draw(); await session.open(); button.disabled = true;
        } catch (error) { document.getElementById('details').textContent = error.message; }
    });
}
</script>`));

// Only this disposable fixture accelerates retries; production delays are tested separately.
const clock = setInterval(() => multihog.database.prepare(`UPDATE multihog_generation_jobs
    SET next_attempt_at = 0 WHERE status = 'waiting_retry'`).run(), 100);
const server = app.listen(0, '127.0.0.1', () => console.log(`Fixture URL: http://127.0.0.1:${server.address().port}/`));
function cleanup() {
    clearInterval(clock); server.closeAllConnections(); server.close();
    closeMultihogRepository(root); closeChatStateRepository(root); lore.close(); closeAppStateRepository(root);
    const resolved = fs.realpathSync(root), temporary = fs.realpathSync(os.tmpdir());
    if (path.dirname(resolved) !== temporary || !path.basename(resolved).startsWith('multihog-session-browser-')) {
        throw new Error('Refusing to remove an unexpected fixture root.');
    }
    fs.rmSync(resolved, { recursive: true, force: true });
    process.exit(0);
}
process.once('SIGINT', cleanup); process.once('SIGTERM', cleanup);
