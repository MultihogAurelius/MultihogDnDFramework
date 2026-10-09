import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { read as readCharacterCard } from '../character-card-parser.js';
import { ChatStateError } from '../chat-state/errors.js';

const MAX_CARD_BYTES = 20 * 1024 * 1024;
const MAX_REFERENCE_BYTES = 256 * 1024;
const MAX_SELECTED_BYTES = 2 * 1024 * 1024;
const invalid = (message, code = 'MAP_ARCHITECT_CHARACTER_UNAVAILABLE', status = 409) => {
    throw new ChatStateError(message, code, status);
};

function cardDirectory(directories) {
    const directory = path.resolve(directories.characters || path.join(directories.root, 'characters'));
    if (!fs.existsSync(directory)) return null;
    if (fs.lstatSync(directory).isSymbolicLink()) invalid('Character references cannot follow a linked directory.');
    return fs.realpathSync(directory);
}

function cardText(card) {
    const data = card?.data && typeof card.data === 'object' ? card.data : card;
    const name = String(data?.name || card?.name || 'Unnamed character').trim();
    if (name.length > 512) invalid('Character name exceeds the catalog limit.', 'MAP_ARCHITECT_CHARACTER_TOO_LARGE', 413);
    const fields = [
        ['Description', data?.description], ['Personality', data?.personality], ['Scenario', data?.scenario],
        ['Example dialogue', data?.mes_example ?? data?.mesExample], ['First message', data?.first_mes ?? data?.firstMessage],
        ['Creator notes', data?.creator_notes ?? data?.creatorNotes],
    ].flatMap(([label, value]) => typeof value === 'string' && value.trim() ? [`${label}: ${value.trim()}`] : []);
    const text = fields.length ? `### CHARACTER CARD: ${name}\n${fields.join('\n\n')}` : '';
    if (Buffer.byteLength(text) > MAX_REFERENCE_BYTES) invalid('Character reference exceeds its text limit.', 'MAP_ARCHITECT_CHARACTER_TOO_LARGE', 413);
    return { name, text, checksum: crypto.createHash('sha256').update(text).digest('hex'),
        biography: { name, description: String(data?.description || ''), personality: String(data?.personality || '') } };
}

function readCard(directory, filename) {
    if (!directory || typeof filename !== 'string' || !/\.png$/i.test(filename)
        || path.basename(filename) !== filename || /[\\/:\x00]/.test(filename)) invalid('Invalid character reference filename.');
    const file = path.join(directory, filename);
    let stat;
    try { stat = fs.lstatSync(file); } catch { invalid('The selected character card no longer exists.'); }
    if (!stat.isFile() || stat.isSymbolicLink() || path.dirname(fs.realpathSync(file)) !== directory) {
        invalid('Character references cannot follow linked files.');
    }
    if (stat.size > MAX_CARD_BYTES) invalid('Character card exceeds the file limit.', 'MAP_ARCHITECT_CHARACTER_TOO_LARGE', 413);
    try { return cardText(JSON.parse(readCharacterCard(fs.readFileSync(file)))); }
    catch (error) {
        if (error instanceof ChatStateError) throw error;
        invalid('The selected character card could not be decoded.', 'MAP_ARCHITECT_CHARACTER_CORRUPT');
    }
}

/** Catalog metadata only. Broken cards are reported, not represented by invented empty context. */
export function listArchitectCharacterCards(directories) {
    const directory = cardDirectory(directories);
    if (!directory) return { cards: [], issues: [] };
    const files = fs.readdirSync(directory).filter(name => /\.png$/i.test(name)).sort();
    if (files.length > 4096) invalid('Character catalog exceeds its card limit.', 'MAP_ARCHITECT_CHARACTER_TOO_LARGE', 413);
    const cards = [], issues = [];
    for (const filename of files) {
        try {
            const { name, checksum } = readCard(directory, filename);
            cards.push({ externalKey: filename.slice(0, -4), name, checksum });
        } catch (error) { issues.push({ filename, code: error.code || 'MAP_ARCHITECT_CHARACTER_CORRUPT' }); }
    }
    return { cards, issues };
}

/** Freeze selected canonical card fields inside the synchronous queue transaction. */
export function snapshotArchitectCharacters(database, directories, ids = []) {
    const directory = ids.length ? cardDirectory(directories) : null;
    let bytes = 0;
    return [...new Set(ids)].map(id => {
        const owner = database.prepare("SELECT id, external_key FROM chat_owners WHERE id = ? AND kind = 'character'").get(id);
        if (!owner) invalid('Selected character owner is unavailable.');
        const filename = /\.png$/i.test(owner.external_key) ? owner.external_key : `${owner.external_key}.png`;
        const reference = readCard(directory, filename);
        bytes += Buffer.byteLength(reference.text);
        if (bytes > MAX_SELECTED_BYTES) invalid('Selected character references exceed their combined limit.', 'MAP_ARCHITECT_CHARACTER_TOO_LARGE', 413);
        return { id: owner.id, name: reference.name, text: reference.text, checksum: reference.checksum };
    });
}

/** Safe native-card lookup by its mutable external alias; callers retain the owner UUID afterwards. */
export function inspectBiographyCharacter(directories, externalKey) {
    const directory = cardDirectory(directories);
    const filename = /\.png$/i.test(String(externalKey)) ? externalKey : `${externalKey}.png`;
    const reference = readCard(directory, filename);
    const card = reference.biography;
    return { ...card, checksum: crypto.createHash('sha256').update(JSON.stringify(card)).digest('hex') };
}

export function snapshotBiographyCharacter(database, directories, ownerId, expectedChecksum) {
    const owner = database.prepare("SELECT external_key FROM chat_owners WHERE id = ? AND kind = 'character'").get(ownerId);
    if (!owner) invalid('The selected character owner is unavailable.', 'CHARACTER_CARD_UNAVAILABLE');
    const card = inspectBiographyCharacter(directories, owner.external_key);
    if (card.checksum !== expectedChecksum) invalid('The selected character card changed. Refresh the selection.', 'CHARACTER_CARD_REVISION_CONFLICT');
    return card;
}
