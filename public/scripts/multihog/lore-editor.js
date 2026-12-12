import { getCurrentChatName, getRequestHeaders } from '../../script.js';
import { Popup, POPUP_TYPE } from '../popup.js';
import { parseEditableDungeonMapJson, serializeDungeonMapDocument } from '../extensions/multihog/dungeon-reality.js';
import { readCampaignLoreCatalog, readCampaignLoreContext, readCampaignLoreEditEntry } from './lore-catalog.js';
import { commitManifestEntry } from './manifest-entry-controller.js';
import { createManualMapEditor } from './manual-map-editor.js';
import { multihogFetch } from './api-fetch.js';
import { generateUuid } from './uuid.js';
import { flushStateSaves, refreshDatabaseCampaign } from '../extensions/multihog/src/state/sqlite-state-store.js';

const editorMarkup = `
    <header class="mh-lore-header">
        <div>
            <h2 id="mh-lore-heading">Multihog Lore Editor</h2>
            <p data-lore="campaign"></p>
        </div>
        <div class="mh-lore-views">
            <button type="button" class="menu_button" data-lore="new" hidden>New premise</button>
            <button type="button" class="menu_button" data-lore="reload">Reload</button>
            <button type="button" class="menu_button" data-lore="close">Close</button>
        </div>
    </header>
    <div class="mh-lore-workspace">
        <aside class="mh-lore-sidebar" aria-label="Campaign lore catalog">
            <fieldset data-lore="catalog" disabled>
                <label>Find an entry
                    <input type="search" class="text_pole" data-lore="search" placeholder="Search names or keywords" autofocus>
                </label>
                <label>Lorebook
                    <select class="text_pole" data-lore="book"><option value="">All lorebooks</option></select>
                </label>
                <label class="mh-lore-mapped">
                    <input type="checkbox" data-lore="mapped"> Mapped locations
                </label>
                <p class="mh-lore-count" data-lore="count" aria-live="polite"></p>
                <ul class="mh-lore-list" data-lore="list"></ul>
            </fieldset>
        </aside>
        <section class="mh-lore-record" aria-label="Selected lore entry">
            <fieldset data-lore="draft" hidden>
                <legend>New premise</legend>
                <div class="mh-lore-pane">
                    <div class="mh-lore-metadata">
                        <label>Category
                            <select class="text_pole" data-lore="category">
                                <option value="FAC">Faction</option>
                                <option value="LOC">Location</option>
                                <option value="EVENT">Conflict</option>
                            </select>
                        </label>
                        <label>Title <input type="text" class="text_pole" data-lore="draft-title" maxlength="500"></label>
                    </div>
                    <label>Premise <textarea class="text_pole" data-lore="draft-text" rows="8"></textarea></label>
                </div>
            </fieldset>
            <p class="mh-lore-empty" data-lore="empty">Loading campaign lore…</p>
            <fieldset data-lore="record" hidden>
                <header class="mh-lore-record-heading">
                    <div>
                        <p data-lore="source"></p>
                        <h3 data-lore="title"></h3>
                    </div>
                    <div class="mh-lore-views" aria-label="Editor view">
                        <button type="button" class="menu_button" data-lore="show-lore" aria-pressed="true">Lore</button>
                        <button type="button" class="menu_button" data-lore="show-map" aria-pressed="false">Map JSON</button>
                    </div>
                </header>
                <div class="mh-lore-pane" data-lore="lore-pane">
                    <div class="mh-lore-metadata">
                        <label>Title
                            <input type="text" class="text_pole" data-lore="name" maxlength="512">
                        </label>
                        <label>Keywords
                            <textarea class="text_pole" data-lore="keywords" rows="2" placeholder="One keyword per line"></textarea>
                        </label>
                    </div>
                    <details class="mh-lore-core" data-lore="core">
                        <summary data-lore="core-label">Core fields</summary>
                        <div class="mh-lore-fields" data-lore="fields"></div>
                        <button type="button" class="menu_button" data-lore="add-field">Add field</button>
                    </details>
                    <label class="mh-lore-text">Lore text
                        <textarea class="text_pole" data-lore="text" spellcheck="true"></textarea>
                    </label>
                </div>
                <div class="mh-lore-pane" data-lore="map-pane" hidden>
                    <div class="mh-lore-reveal" data-lore="reveal">
                        <p>Map JSON includes unrevealed rooms, routes, and assets.</p>
                        <button type="button" class="menu_button" data-lore="reveal-map">Reveal Map JSON</button>
                    </div>
                    <label class="mh-lore-text" data-lore="raw" hidden>Private map JSON
                        <textarea class="text_pole" data-lore="json" spellcheck="false" autocapitalize="off"></textarea>
                    </label>
                </div>
            </fieldset>
        </section>
    </div>
    <footer class="mh-lore-footer">
        <p data-lore="status" role="status" aria-live="polite"></p>
        <button type="button" class="menu_button" data-lore="delete" hidden>Delete premise</button>
        <button type="button" class="menu_button menu_button_default" data-lore="save" disabled>Save lore</button>
    </footer>`;

const fieldMarkup = `
    <label>Field name <input type="text" class="text_pole" maxlength="128"></label>
    <label>Value <textarea class="text_pole" rows="3"></textarea></label>
    <button type="button" class="menu_button" aria-label="Remove field" title="Remove field">
        <i class="fa-solid fa-trash" aria-hidden="true"></i>
    </button>`;

let editorOpen = false;
const textareaText = value => String(value).replace(/\r\n?/g, '\n');

function sanitizePrefix(text) {
    return String(text || '').replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '');
}

function buildBookLabels(books, campaignName) {
    const unique = [...new Set(books.filter(Boolean))];
    const campaignPrefix = sanitizePrefix(campaignName);
    let commonPrefix = '';
    if (unique.length > 1) {
        const parts = unique.map(name => name.split('_'));
        const minLen = Math.min(...parts.map(p => p.length));
        const shared = [];
        for (let i = 0; i < minLen - 1; i++) {
            const seg = parts[0][i];
            if (parts.every(p => p[i] === seg)) shared.push(seg);
            else break;
        }
        if (shared.length) commonPrefix = `${shared.join('_')}_`;
    }
    const labels = new Map();
    for (const book of unique) {
        let short = book;
        if (campaignPrefix && short.toLowerCase().startsWith(`${campaignPrefix.toLowerCase()}_`)) {
            short = short.slice(campaignPrefix.length + 1);
        } else if (commonPrefix && short.startsWith(commonPrefix)) {
            short = short.slice(commonPrefix.length);
        } else {
            const tsMatch = short.match(/_\d{4}_\d{2}_\d{2}_\d{2}h\d{2}m\d{2}s\d+ms_(.+)$/i);
            if (tsMatch?.[1]) short = tsMatch[1];
        }
        labels.set(book, short || book);
    }
    return labels;
}

function splitBreadcrumbs(text) {
    const segments = String(text || '').split(/\s*::\s*/).map(s => s.trim()).filter(Boolean);
    return segments.length ? segments : [String(text || '')];
}

function buildBookTree(bookRows, bookKey) {
    const root = { name: bookKey, key: `book:${bookKey}`, entries: [], children: new Map(), count: 0 };
    for (const row of bookRows) {
        const segments = splitBreadcrumbs(row.path || row.label || row.id);
        let node = root;
        node.count++;
        for (let i = 0; i < segments.length; i++) {
            const seg = segments[i];
            const childKey = `${node.key}/${seg}`;
            let child = node.children.get(seg);
            if (!child) {
                child = { name: seg, key: childKey, entries: [], children: new Map(), count: 0 };
                node.children.set(seg, child);
            }
            child.count++;
            node = child;
        }
        node.entries.push(row);
    }
    return root;
}

/** Every operation belongs to the campaign view captured when the workspace opens. */
export async function openMultihogLoreEditor({ skeleton = false } = {}) {
    if (editorOpen) return;
    const heading = skeleton ? 'Edit World Skeleton' : 'Multihog Lore Editor';
    const target = readCampaignLoreContext();
    if (!target) {
        await Popup.show.text(heading, 'Open a campaign chat to edit its lore.');
        return;
    }

    const root = document.createElement('div');
    root.className = 'mh-lore-editor';
    root.innerHTML = editorMarkup;
    root.querySelector('#mh-lore-heading').textContent = heading;
    const ui = Object.fromEntries([...root.querySelectorAll('[data-lore]')].map(node => [node.dataset.lore, node]));
    ui.campaign.textContent = getCurrentChatName() || 'Current campaign';
    ui.mapped.closest('label').hidden = skeleton;
    ui.keywords.closest('label').hidden = skeleton;
    ui.core.hidden = skeleton;
    ui.new.hidden = !skeleton;

    let active = true;
    let busy = false;
    let saving = false;
    let rows = [];
    let bookLabels = new Map();
    const collapsedNodes = new Set();
    let selection = null;
    let entry = null;
    let view = 'lore';
    let mapEditor = null;
    let mapBaseline = '';
    let creation = null;
    let createdId = null;

    const getContext = () => {
        const current = readCampaignLoreContext();
        return active && !target.signal?.aborted && current?.chatId === target.chatId && current?.scopeId === target.scopeId
            ? current : null;
    };

    function showStatus(message, error = false) {
        ui.status.textContent = message;
        ui.status.classList.toggle('mh-lore-error', error);
    }

    function loreChanges() {
        if (!entry) return {};
        const changes = {};
        if (ui.name.value !== entry.label) changes.label = ui.name.value.trim();
        if (!skeleton && ui.keywords.value !== textareaText(entry.keys.join('\n'))) {
            changes.keys = ui.keywords.value.split('\n').map(key => key.trim()).filter(Boolean);
        }
        if (ui.text.value !== textareaText(entry.content)) changes.content = ui.text.value;
        const fields = [...ui.fields.children].map(row => ({
            key: row.querySelector('input').value.trim(), value: row.querySelector('textarea').value.trim(),
        })).filter(field => field.key || field.value);
        const savedFields = entry.fields.map(({ key, value }) => ({ key, value: textareaText(value) }));
        if (!skeleton && JSON.stringify(fields) !== JSON.stringify(savedFields)) changes.entityFields = fields;
        return changes;
    }

    function isDirty() {
        if (creation) return Boolean(ui['draft-title'].value || ui['draft-text'].value);
        return view === 'map' ? Boolean(mapEditor && ui.json.value !== mapBaseline) : Object.keys(loreChanges()).length > 0;
    }

    function syncControls() {
        const locked = busy || !getContext();
        ui.catalog.disabled = locked;
        ui.record.disabled = locked;
        ui.draft.disabled = locked;
        ui.new.disabled = locked || Boolean(creation);
        ui.delete.hidden = !skeleton || !entry || Boolean(creation);
        ui.delete.disabled = locked;
        ui.reload.disabled = locked;
        ui.close.disabled = saving;
        ui.save.disabled = locked || (creation
            ? !ui['draft-title'].value.trim() || !ui['draft-text'].value.trim() : !isDirty());
        ui.save.textContent = view === 'map' ? 'Save map JSON' : skeleton ? 'Save premise' : 'Save lore';
    }

    function mayDiscard() {
        return !isDirty() || globalThis.confirm('Discard unsaved changes to this entry?');
    }

    function createEntryButton(row, displayLabel) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'mh-lore-entry-btn';
        button.dataset.entry = row.id;
        button.title = row.path || row.label || row.id;
        if (row.id === selection?.id) button.setAttribute('aria-current', 'true');
        const name = document.createElement('span');
        name.className = 'mh-lore-entry-name';
        name.textContent = displayLabel;
        button.append(name);
        if (row.hasMap) {
            const badge = document.createElement('span');
            badge.className = 'mh-lore-map-badge';
            badge.textContent = 'Map';
            button.append(badge);
        }
        return button;
    }

    function renderTreeChildren(parentNode, forceOpen) {
        const ul = document.createElement('ul');
        ul.className = 'mh-lore-children';
        const sortedChildren = [...parentNode.children.values()].sort((a, b) => {
            const aBranch = a.children.size > 0 ? 0 : 1;
            const bBranch = b.children.size > 0 ? 0 : 1;
            return aBranch - bBranch || a.name.localeCompare(b.name);
        });
        for (const child of sortedChildren) {
            const li = document.createElement('li');
            if (child.children.size > 0) {
                const details = document.createElement('details');
                details.className = 'mh-lore-branch';
                details.dataset.treeKey = child.key;
                details.open = forceOpen || !collapsedNodes.has(child.key);
                const summary = document.createElement('summary');
                if (child.entries.length === 1) {
                    summary.append(createEntryButton(child.entries[0], child.name));
                } else {
                    const label = document.createElement('span');
                    label.className = 'mh-lore-branch-name';
                    label.textContent = child.name;
                    summary.append(label);
                }
                const count = document.createElement('span');
                count.className = 'mh-lore-branch-count';
                count.textContent = String(child.count);
                summary.append(count);
                details.append(summary);
                if (child.entries.length > 1) {
                    const extraList = document.createElement('ul');
                    extraList.className = 'mh-lore-children';
                    for (const row of child.entries) {
                        const extraLi = document.createElement('li');
                        extraLi.append(createEntryButton(row, child.name));
                        extraList.append(extraLi);
                    }
                    details.append(extraList);
                }
                details.append(renderTreeChildren(child, forceOpen));
                li.append(details);
            } else {
                for (const row of child.entries) {
                    li.append(createEntryButton(row, child.name));
                }
            }
            ul.append(li);
        }
        return ul;
    }

    function renderList() {
        const terms = ui.search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
        const forceOpen = terms.length > 0;
        const filtered = rows.filter(row => (!ui.book.value || row.book === ui.book.value)
            && (!ui.mapped.checked || row.hasMap)
            && terms.every(term => `${row.path || row.label} ${row.id} ${bookLabels.get(row.book) || row.book} ${(row.keys || []).join(' ')}`.toLowerCase().includes(term)));
        ui.count.textContent = filtered.length ? `${filtered.length} ${filtered.length === 1 ? 'entry' : 'entries'}` : 'No matching entries';
        const byBook = new Map();
        for (const row of filtered) {
            if (!byBook.has(row.book)) byBook.set(row.book, []);
            byBook.get(row.book).push(row);
        }
        const list = document.createDocumentFragment();
        const sortedBooks = [...byBook.keys()].sort((a, b) => (bookLabels.get(a) || a).localeCompare(bookLabels.get(b) || b));
        for (const book of sortedBooks) {
            const bookRows = byBook.get(book);
            const shortName = bookLabels.get(book) || book;
            const tree = buildBookTree(bookRows, book);
            const item = document.createElement('li');
            item.className = 'mh-lore-group-item';
            const details = document.createElement('details');
            details.className = 'mh-lore-group';
            details.dataset.treeKey = tree.key;
            details.open = forceOpen || !collapsedNodes.has(tree.key);
            const summary = document.createElement('summary');
            summary.title = book;
            const label = document.createElement('span');
            label.className = 'mh-lore-group-name';
            label.textContent = shortName;
            const count = document.createElement('span');
            count.className = 'mh-lore-branch-count';
            count.textContent = String(bookRows.length);
            summary.append(label, count);
            details.append(summary, renderTreeChildren(tree, forceOpen));
            item.append(details);
            list.append(item);
        }
        ui.list.replaceChildren(list);
        return filtered;
    }

    function addField({ key = '', value = '' } = {}) {
        const row = document.createElement('div');
        row.className = 'mh-lore-field';
        row.innerHTML = fieldMarkup;
        const name = row.querySelector('input');
        name.value = key;
        row.querySelector('textarea').value = value;
        row.querySelector('button').addEventListener('click', () => {
            row.remove();
            ui['core-label'].textContent = `Core fields (${ui.fields.children.length})`;
            draftChanged();
        });
        ui.fields.append(row);
        ui['core-label'].textContent = `Core fields (${ui.fields.children.length})`;
        return name;
    }

    function paintView(next) {
        view = next;
        ui['lore-pane'].hidden = view !== 'lore';
        ui['map-pane'].hidden = view !== 'map';
        ui['show-lore'].setAttribute('aria-pressed', String(view === 'lore'));
        ui['show-map'].setAttribute('aria-pressed', String(view === 'map'));
        ui.reveal.hidden = Boolean(mapEditor);
        ui.raw.hidden = !mapEditor;
        syncControls();
    }

    function paintEntry() {
        ui.record.hidden = !entry;
        ui.empty.hidden = Boolean(entry);
        if (!entry) return;
        ui.source.textContent = `${bookLabels.get(entry.book) || entry.book} · ${entry.id}`;
        ui.source.title = entry.book;
        ui.title.textContent = entry.path || entry.label;
        ui.name.value = entry.label;
        ui.name.readOnly = entry.has_dungeon_map;
        ui.name.title = entry.has_dungeon_map ? 'Mapped locations use their fixed map site name.' : '';
        ui.keywords.value = entry.keys.join('\n');
        ui.text.value = entry.content;
        ui.fields.replaceChildren();
        for (const field of entry.fields) addField(field);
        ui['core-label'].textContent = `Core fields (${entry.fields.length})`;
        ui['show-map'].hidden = !entry.has_dungeon_map;
        paintView(view === 'map' && entry.has_dungeon_map ? 'map' : 'lore');
    }

    async function readEntry(row) {
        const result = await readCampaignLoreEditEntry(row.id, row.category, { getContext, skeleton });
        if (!getContext()) return;
        if (!result) throw new Error('This entry is no longer available. Reload the catalog.');
        entry = result;
        paintEntry();
    }

    async function readMap() {
        const inspected = await createManualMapEditor(entry.id, { context: getContext });
        if (!getContext()) return;
        mapEditor = inspected;
        mapBaseline = serializeDungeonMapDocument(inspected.document);
        ui.json.value = mapBaseline;
        paintView('map');
    }

    async function chooseEntry(row) {
        creation = null;
        ui.draft.hidden = true;
        selection = row || null;
        entry = null;
        mapEditor = null;
        mapBaseline = ui.json.value = '';
        view = 'lore';
        paintEntry();
        renderList();
        ui.empty.textContent = 'Select an entry to edit its lore.';
        if (row) await readEntry(row);
    }

    async function loadCatalog() {
        const book = ui.book.value;
        const { entries } = await readCampaignLoreCatalog({ getContext });
        if (!getContext()) return;
        rows = entries.filter(row => Boolean(row.isSkeleton) === skeleton).sort((a, b) => a.book.localeCompare(b.book)
            || (a.path || a.label).localeCompare(b.path || b.label));
        const books = [...new Set(rows.map(row => row.book))];
        bookLabels = buildBookLabels(books, ui.campaign.textContent);
        const sortedBooks = [...books].sort((a, b) => (bookLabels.get(a) || a).localeCompare(bookLabels.get(b) || b));
        ui.book.replaceChildren(new Option('All lorebooks', ''), ...sortedBooks.map(name => {
            const option = new Option(bookLabels.get(name) || name, name);
            option.title = name;
            return option;
        }));
        ui.book.value = books.includes(book) ? book : '';
        const filtered = renderList();
        await chooseEntry(rows.find(row => row.id === (createdId || selection?.id)) || filtered[0]);
        createdId = null;
        if (!rows.length) ui.empty.textContent = skeleton ? 'This campaign has no skeleton entries yet.' : 'This campaign has no lore entries yet.';
    }

    async function run(work, progress, { save = false } = {}) {
        if (busy || !getContext()) return;
        busy = true;
        saving = save;
        showStatus(progress);
        syncControls();
        try {
            const message = await work();
            if (getContext()) showStatus(message || '');
        } catch (error) {
            if (getContext()) showStatus(error.message || 'The editor could not complete the request.', true);
        } finally {
            busy = saving = false;
            if (active) syncControls();
        }
    }

    function draftChanged() {
        if (!getContext()) return;
        showStatus(isDirty() ? 'Unsaved changes' : '');
        syncControls();
    }

    async function skeletonRequest(action, data) {
        await flushStateSaves();
        if (!getContext()) throw new Error('The campaign changed. Reopen the editor.');
        const response = await multihogFetch(`/api/multihog/skeleton/entries/${action}`, {
            method: 'POST', headers: getRequestHeaders(), body: JSON.stringify({ ...data, chatId: target.chatId }),
        });
        const result = await response.json();
        if (!response.ok) throw Object.assign(new Error(result.error || 'The skeleton request failed.'), { status: response.status });
        if (result.chatId !== target.chatId || result.scopeId !== target.scopeId) throw new Error('The skeleton scope changed. Reopen the editor.');
        return result;
    }

    async function startCreation() {
        const { revision } = await skeletonRequest('inspect', {});
        if (!getContext()) return;
        await chooseEntry(null);
        creation = { revision };
        ui.category.value = 'FAC';
        ui['draft-title'].value = ui['draft-text'].value = '';
        ui.empty.hidden = true;
        ui.draft.hidden = false;
        // The fieldset unlocks when run() finishes.
        requestAnimationFrame(() => ui['draft-title'].focus());
    }

    async function saveCreation() {
        const draft = { category: ui.category.value, label: ui['draft-title'].value, content: ui['draft-text'].value };
        const signature = JSON.stringify(draft);
        if (creation.signature && creation.signature !== signature) {
            throw new Error('Retry with the submitted values or reload before creating another premise.');
        }
        creation.signature = signature;
        creation.mutationId ||= generateUuid();
        let result;
        try {
            result = await skeletonRequest('create', { ...draft, revision: creation.revision, mutationId: creation.mutationId });
        } catch (error) {
            if (error.status === 400) {
                delete creation.signature;
                delete creation.mutationId;
            }
            throw error;
        }
        if (!getContext()) return '';
        if (result.ok !== true || result.mutationId !== creation.mutationId || !/^(?:FAC|LOC|EVENT):[1-9]\d*$/.test(result.entryId)) {
            throw new Error('The save acknowledgement was invalid. Reload before continuing.');
        }
        createdId = result.entryId;
        await chooseEntry(null);
        await refreshSkeletonAfterWrite(true);
        return 'Premise added.';
    }

    async function refreshSkeletonAfterWrite(created = false) {
        try {
            if (created) await refreshDatabaseCampaign(target.chatId);
            if (!getContext()) return;
            if (created) document.dispatchEvent(new CustomEvent('rt_lore_agent_updated', { detail: { chatId: target.chatId } }));
            await loadCatalog();
        } catch (error) {
            throw new Error(`The skeleton was saved. Reload the editor to continue. ${error.message}`);
        }
    }

    async function deletePremise() {
        const result = await commitManifestEntry(entry, 'delete');
        if (result.detached || !getContext()) return '';
        await chooseEntry(null);
        await refreshSkeletonAfterWrite();
        return 'Premise deleted.';
    }

    async function saveLore() {
        const changes = loreChanges();
        if (changes.label === '') throw new Error('Enter a title for this entry.');
        if (changes.keys?.length > 6 || changes.keys?.some(key => key.length > 256)) {
            throw new Error('Enter up to six keywords of 256 characters or fewer, one per line.');
        }
        if (/\[\/?CORE\]/i.test(changes.content || '')) throw new Error('Edit structured details in Core fields above.');
        if (selection.category === 'LOC' && /\[\/?MAP\]/i.test(changes.content || '')) {
            throw new Error('Edit private map data in the Map JSON view.');
        }
        if (changes.entityFields?.some(field => !field.key || /[:\r\n]/.test(field.key))) {
            throw new Error('Each core field needs a name without a colon or line break.');
        }
        if (changes.entityFields) {
            const keys = changes.entityFields.map(field => field.key.toLowerCase());
            if (new Set(keys).size !== keys.length) throw new Error('Core field names must be unique.');
        }
        const result = await commitManifestEntry(entry, 'edit', changes);
        if (result.detached || !getContext()) return '';
        try {
            await loadCatalog();
            return skeleton ? 'Premise saved.' : 'Lore saved.';
        } catch (error) {
            entry = null;
            paintEntry();
            throw new Error(`Lore saved. Reload the editor to continue. ${error.message}`);
        }
    }

    async function saveMap() {
        const parsed = parseEditableDungeonMapJson(ui.json.value, mapEditor.document.site);
        if (!parsed.ok) throw new Error(parsed.errors.join(' '));
        const result = await mapEditor.save(parsed.document);
        if (result.detached || !getContext()) return '';
        document.dispatchEvent(new CustomEvent('rt_lore_agent_updated', { detail: { chatId: target.chatId, entryId: entry.id } }));
        entry = null;
        mapEditor = null;
        paintEntry();
        try {
            await readEntry(selection);
            if (getContext()) await readMap();
            return 'Map JSON saved.';
        } catch (error) {
            throw new Error(`Map JSON saved. Reopen the map to continue. ${error.message}`);
        }
    }

    ui.search.addEventListener('input', renderList);
    ui.book.addEventListener('change', renderList);
    ui.mapped.addEventListener('change', renderList);
    ui.list.addEventListener('toggle', event => {
        const details = event.target;
        if (!(details instanceof HTMLDetailsElement) || !details.dataset.treeKey) return;
        if (ui.search.value.trim()) return;
        if (details.open) collapsedNodes.delete(details.dataset.treeKey);
        else collapsedNodes.add(details.dataset.treeKey);
    }, true);
    ui.list.addEventListener('click', event => {
        const button = event.target.closest('button[data-entry]');
        if (!button) return;
        event.preventDefault();
        const id = button.dataset.entry;
        if (!id || (id === selection?.id && entry) || busy || !mayDiscard()) return;
        void run(() => chooseEntry(rows.find(row => row.id === id)), 'Loading entry…');
    });
    ui.reload.addEventListener('click', () => {
        if (mayDiscard()) void run(loadCatalog, 'Reloading catalog…');
    });
    ui.new.addEventListener('click', () => {
        if (mayDiscard()) void run(startCreation, 'Preparing a new premise…');
    });
    ui.delete.addEventListener('click', () => {
        if (entry && mayDiscard() && globalThis.confirm(`Delete “${entry.label}” from this skeleton?`)) {
            void run(deletePremise, 'Deleting premise…', { save: true });
        }
    });
    ui.draft.addEventListener('input', draftChanged);
    ui['show-lore'].addEventListener('click', () => {
        if (view === 'lore' || !mayDiscard()) return;
        mapEditor = null;
        mapBaseline = ui.json.value = '';
        showStatus('');
        paintView('lore');
    });
    ui['show-map'].addEventListener('click', () => {
        if (view === 'map' || !mayDiscard()) return;
        paintEntry();
        showStatus('');
        paintView('map');
    });
    ui['reveal-map'].addEventListener('click', () => { void run(readMap, 'Loading map JSON…'); });
    ui['add-field'].addEventListener('click', () => { addField().focus(); });
    ui.record.addEventListener('input', draftChanged);
    ui.save.addEventListener('click', () => {
        if (!isDirty()) return;
        void run(creation ? saveCreation : view === 'map' ? saveMap : saveLore, 'Saving…', { save: true });
    });

    const retire = () => {
        showStatus('The campaign changed. Reopen the Lore Editor in the current chat.', true);
        syncControls();
    };
    const popup = new Popup(root, POPUP_TYPE.TEXT, null, {
        okButton: false,
        cancelButton: false,
        onClosing: () => !saving && mayDiscard(),
    });
    popup.dlg.classList.add('mh-lore-dialog');
    popup.dlg.setAttribute('aria-labelledby', 'mh-lore-heading');
    ui.close.addEventListener('click', () => { void popup.completeCancelled(); });
    editorOpen = true;
    target.signal?.addEventListener('abort', retire, { once: true });
    try {
        const shown = popup.show();
        void run(loadCatalog, 'Loading campaign lore…');
        await shown;
    } finally {
        active = false;
        editorOpen = false;
        target.signal?.removeEventListener('abort', retire);
    }
}
