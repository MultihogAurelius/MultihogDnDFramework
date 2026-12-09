import { substituteParams } from '../../script.js';
import { escapeHtml } from '../extensions/multihog/memo-processor.js';
import { escapeHtmlWithColor } from '../extensions/multihog/renderer.js';
import { stripDungeonMapSection } from '../extensions/multihog/dungeon-reality.js';
import { readCardSections } from './campaign-records-view.js';

const substituteDisplayMacros = text => text ? substituteParams(text) : text;

function chronicleLines(content) {
    return content.split('\n').map(line => line.trim()).filter(line => line
        && !/^\[ID:/i.test(line)
        && !/^\[[^\]]+\]$/.test(line)
        && !/^(?:Friendship\/Rapport|Affection\/Interest):/i.test(line));
}

const parseNpcSections = (content, isPC = false) => {
    const sections = { core: {}, dynamic: [] };
    if (!content) return sections;

    let coreContent = '';
    let dynamicContent = content;

    const coreMatch = content.match(/\[CORE\]([\s\S]*?)\[\/CORE\]/i);
    if (coreMatch) {
        coreContent = coreMatch[1];
        dynamicContent = content.replace(/\[CORE\][\s\S]*?\[\/CORE\]/gi, '');
    } else {
        coreContent = content;
        dynamicContent = '';
    }

    const customSecs = readCardSections(isPC);
    const escRgx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const customNames = customSecs.map(s => escRgx(s.name.trim())).join('|');
    const legacyNames = 'Appearance\\/Species|Appearance|Personality|Brief Background|(?<!Brief\\s)Background|Habits(?:\\/|\\s*&\\s*|\\s+and\\s+)Behaviors|Habits|(?<!Habits\\/)(?<!Habits & )(?<!Habits and )Behaviors|Strengths|Flaws|Relationship with\\s*\\{\\{user\\}\\}|(?<!Friendship\\/)(?<!Affection\\/)Relationship';

    const knownNamesForScan = new Set(customSecs.map(s => s.name.trim().toLowerCase()));
    const legacySet = new Set(['appearance/species','appearance','personality','brief background','background','habits/behaviors','habits','behaviors','strengths','flaws','relationship']);
    const inlineSubLabelBlacklist = new Set(['species', 'ethnicity', 'gender', 'age', 'race', 'body type', 'height', 'build']);
    const discoveredNames = [];
    for (const rawLine of coreContent.split('\n')) {
        const hm = rawLine.trim().match(/^([A-Z][A-Za-z0-9 \/&]+?)\s*:/);
        if (hm) {
            const nm = hm[1].trim();
            const nmLc = nm.toLowerCase();
            if (!knownNamesForScan.has(nmLc) && !legacySet.has(nmLc) && !inlineSubLabelBlacklist.has(nmLc)) {
                discoveredNames.push(escRgx(nm));
            }
        }
    }
    const extraNames = discoveredNames.length ? discoveredNames.join('|') : '';
    const allNamesPattern = [customNames, extraNames, legacyNames].filter(Boolean).join('|');
    const sectionMarkers = new RegExp(`(?=(?:${allNamesPattern})\\s*:)`, 'gi');

    const normalizedCore = coreContent.replace(sectionMarkers, '\n');
    const coreLines = normalizedCore.split('\n');
    let currentSection = 'General';

    const allNamesPatternStart = [customNames, extraNames, 'Appearance\\/Species|Appearance|Personality|Brief Background|(?<!Brief\\s)Background|Habits(?:\\/|\\s*&\\s*|\\s+and\\s+)Behaviors|Habits|(?<!Habits\\/)(?<!Habits & )(?<!Habits and )Behaviors|Strengths|Flaws|Relationship with\\s*\\{\\{user\\}\\}|Relationship'].filter(Boolean).join('|');
    const sectionPattern = new RegExp(`^(${allNamesPatternStart})\\s*:`, 'i');

    for (const line of coreLines) {
        const trimmed = line.trim();
        if (!trimmed || /^\[ID:/i.test(trimmed) || /^Friendship\/Rapport:/i.test(trimmed) || /^Affection\/Interest:/i.test(trimmed)) continue;
        const match = trimmed.match(sectionPattern);
        if (match) {
            currentSection = match[1].replace(/\s*\{\{user\}\}/, '').replace(/\s+with$/i, '').trim();
            if (/^Habits/i.test(currentSection) && /Behaviors/i.test(currentSection)) {
                currentSection = 'Habits/Behaviors';
            } else if (currentSection.toLowerCase() === 'background') {
                currentSection = 'Brief Background';
            }
            const afterColon = trimmed.substring(match[0].length).trim();
            if (afterColon) {
                if (!sections.core[currentSection]) sections.core[currentSection] = [];
                sections.core[currentSection].push(afterColon);
            }
        } else {
            if (!sections.core[currentSection]) sections.core[currentSection] = [];
            sections.core[currentSection].push(trimmed);
        }
    }

    sections.dynamic = chronicleLines(dynamicContent);
    return sections;
};

const sectionIcons = {
    'General': '📋', 'Species': '🧬', 'Body': '👁️', 'Worn Equipment': '🎽', 'Equipment': '🎽',
    'Appearance/Species': '👁️', 'Appearance': '👁️', 'Personality': '🧠',
    'Brief Background': '📜', 'Habits/Behaviors': '🔄', 'Habits': '🔄',
    'Behaviors': '🔄', 'Relationship': '❤️',
    'Strengths': '⚡', 'Flaws': '⚠️',
};

export const renderSectionsHtml = (rawContent, isPC = false, options = {}) => {
    const content = stripDungeonMapSection(rawContent);
    const storedFields = options.fields || [];
    const parsed = storedFields.length ? null : parseNpcSections(content, isPC);
    const coreEntries = parsed ? Object.entries(parsed.core) : storedFields
        .filter(({ key }) => !/^(?:Friendship\/Rapport|Affection\/Interest)$/i.test(key))
        .map(({ key, value }) => [key, value.split('\n')]);
    const dynamic = parsed ? parsed.dynamic : chronicleLines(content);
    const customSecs = readCardSections(isPC);
    let html = '';
    if (coreEntries.length > 0) {
        html += `<div style="font-size:11px;font-weight:bold;color:rgba(255,255,255,0.4);text-transform:uppercase;letter-spacing:1.5px;margin-bottom:14px;border-bottom:1px solid rgba(255,255,255,0.1);padding-bottom:4px;">🛡️ Core Identity</div>`;
        for (const [name, lines] of coreEntries) {
            const config = customSecs.find(s => s.name.trim().toLowerCase() === name.trim().toLowerCase());
            const icon = config ? config.icon : (sectionIcons[name] || '📋');
            const sectionColor = config ? config.color : (
                name === 'Species' ? '#0ea5e9' :
                    (name === 'Body' || name === 'Appearance/Species' || name === 'Appearance') ? '#d4a940' :
                        name === 'Worn Equipment' || name === 'Equipment' ? '#f59e0b' :
                            name === 'Personality' ? '#8b5cf6' :
                        name === 'Brief Background' ? '#3b82f6' :
                            name.includes('Habit') || name.includes('Behavior') ? '#10b981' :
                                name === 'Strengths' ? '#22c55e' :
                                    name === 'Flaws' ? '#ef4444' :
                                        'var(--SmartThemeEmColor, var(--SmartThemeBodyColorTextMuted, rgba(128,128,128,0.5)))'
            );
            html += `<div style="margin-bottom:18px;">
                    <div style="font-size:14px;font-weight:bold;color:${sectionColor};text-transform:uppercase;letter-spacing:1px;margin-bottom:6px;display:flex;align-items:center;gap:7px;">
                        <span style="font-size:16px;">${icon}</span> ${escapeHtml(name)}
                    </div>
                    <div style="font-size:15px;line-height:1.6;color:var(--SmartThemeBodyColor, inherit);border-left:3px solid ${sectionColor}44;margin-left:3px;padding:6px 0 6px 14px;">
                        ${lines.map(l => escapeHtmlWithColor(substituteDisplayMacros(l))).join('<br>')}
                    </div>
                </div>`;
        }
    }
    if (!options.omitDynamic && dynamic.length > 0) {
        html += `<div style="font-size:11px;font-weight:bold;color:rgba(255,255,255,0.4);text-transform:uppercase;letter-spacing:1.5px;margin-top:24px;margin-bottom:14px;border-bottom:1px solid rgba(255,255,255,0.1);padding-bottom:4px;">📖 Campaign History &amp; Dynamic Lore</div>`;
        html += `<div style="font-size:14px;line-height:1.6;color:var(--SmartThemeBodyColor, inherit);padding:4px 0 4px 10px;">`;
        html += dynamic.map(line => {
            const match = line.match(/^(\[.+?\])\s*(.*)/);
            if (match) {
                return `<div style="margin-bottom:8px;"><span style="color:#d4a940;font-weight:bold;font-family:monospace;font-size:12px;background:rgba(212,169,64,0.1);padding:2px 6px;border-radius:4px;margin-right:6px;">${escapeHtml(match[1])}</span><span>${escapeHtmlWithColor(substituteDisplayMacros(match[2]))}</span></div>`;
            }
            return `<div style="margin-bottom:8px;">${escapeHtmlWithColor(substituteDisplayMacros(line))}</div>`;
        }).join('');
        html += `</div>`;
    }
    return html;
};
