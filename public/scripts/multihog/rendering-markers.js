// Shared marker type map used by tokenizeMarkers and tryRenderMarker.
export const MARKER_TYPE_MAP = {
    PILLS:{ renderType: 'pills', example: 'Status (Hover for details), Condition (Another detail)' }, PLS:{ renderType: 'pills', example: 'Status (Hover for details)', aliasOf: 'PILLS' },
    PILL:{ renderType: 'pill_colored', example: 'Status (Single colored pill)' },
    BAR:{ renderType: 'hp_bar', example: '50/100 (Colored resource bar)' }, B:{ renderType: 'hp_bar', example: '50/100 (Colored resource bar)', aliasOf: 'BAR' }, HPBAR:{ renderType: 'hp_bar', example: '50/100 (Red HP/Standing)', aliasOf: 'BAR' }, HPB:{ renderType: 'hp_bar', example: '50/100 (Red HP/Standing)', aliasOf: 'BAR' }, HP: { renderType: 'hp_bar', example: '50/100 (Red HP/Standing)', aliasOf: 'BAR' },
    BARREL:{ renderType: 'barrel', example: 'Trust: -38/150 (signed centre-zero bar; click each side to recolor)' },
    NPC:{ renderType: 'npc', example: 'Gandolf: (freeform NPC card; uses a matching Lorebook Agent portrait)' },
    XPBAR:{ renderType: 'xp_bar', example: '450/1000 Level 3 (XP/Progress)' }, XB:{ renderType: 'xp_bar', example: '450/1000 Level 3 (XP/Progress)', aliasOf: 'XPBAR' },
    TEXT:{ renderType: 'text', example: 'Some text (Plain)' },
    BADGE:{ renderType: 'badge', example: 'Neutral (Reputation badge)' }, BDG:{ renderType: 'badge', example: 'Neutral (Reputation badge)', aliasOf: 'BADGE' },
    HIGHLIGHT:{ renderType: 'highlight', example: 'Emphasis (Bright highlight text)' }, HGT:{ renderType: 'highlight', example: 'Emphasis (Bright highlight text)', aliasOf: 'HIGHLIGHT' },
    OBJ:{ renderType: 'objective', example: '✓ Done (Checked quest bullet)' },
    REWARD:{ renderType: 'reward', example: '500 XP (Loot reward badge)' },
    DIFFICULTY:{ renderType: 'difficulty', example: 'Hard (Difficulty star badge)' },
    PROGRESS:{ renderType: 'progress', example: '3/5 (Fraction progress)' },
    WARNING:{ renderType: 'badge_colored', color: '#f1c40f', example: 'Caution (Amber badge)' },
    DANGER:{ renderType: 'badge_colored', color: '#e74c3c', example: 'Hostile (Red badge)' },
    SUCCESS:{ renderType: 'badge_colored', color: '#2ecc71', example: 'Active (Green badge)' },
    INFO:{ renderType: 'badge_colored', color: '#3498db', example: 'Role (Blue badge)' },
    GOLD:{ renderType: 'coin', color: '#ffd700', icon: '💰', example: '150 (Gold coins)' },
    SILVER:{ renderType: 'coin', color: '#c0c0c0', icon: '🪙', example: '45 (Silver coins)' },
    BRONZE:{ renderType: 'coin', color: '#cd7f32', icon: '🪙', example: '12 (Bronze coins)' },
    DOLLAR:{ renderType: 'coin', color: '#85bb65', icon: '💵', example: '500 (Paper cash)' },
    HEART:{ renderType: 'coin', color: '#ff4466', icon: '❤️', example: '3 (Lives/Hearts)' },
    SKULL:{ renderType: 'coin', color: '#aaaaaa', icon: '💀', example: '12 (Kills/Deaths)' },
    SOUL:{ renderType: 'coin', color: '#aa88ff', icon: '👻', example: '42 (Souls)' },
    ROLL:{ renderType: 'dice_roll', example: '1d20+5 = 18 (Dice roll badge)' },
    CLOCK:{ renderType: 'clock', example: '4/8 (Guard Alertness)' },
    STARS:{ renderType: 'stars', example: '3/5 (Merchant Favor)' },
    WEIGHT:{ renderType: 'weight', example: '45/50 lbs (Encumbered)' },
    CAPACITY:{ renderType: 'weight', example: '45/50 lbs (Encumbered)', aliasOf: 'WEIGHT' },
    WEATHER:{ renderType: 'weather', example: 'Heavy Rain (Poor Visibility)' },
    ORBS:{ renderType: 'orbs', example: '3/5 (Ki Points)' },
    AP:{ renderType: 'orbs', example: '3/5 (Ki Points)', aliasOf: 'ORBS' },
    SLOTS:{ renderType: 'slots', example: '4/10 (Backpack)' },
    PHASE:{ renderType: 'phase', example: '2/4 (Ritual Summoning)' },
    STEP:{ renderType: 'phase', example: '2/4 (Ritual Summoning)', aliasOf: 'PHASE' },
    GAUGE:{ renderType: 'gauge', example: '75/100 (Party Morale)' },
    METER:{ renderType: 'gauge', example: '75/100 (Party Morale)', aliasOf: 'GAUGE' },
    CHARGE:{ renderType: 'charge', example: '2/5 (Wand of Fireballs)' },
    BATTERY:{ renderType: 'charge', example: '2/5 (Wand of Fireballs)', aliasOf: 'CHARGE' }
};

/** Canonical marker keys for UI library / AI hints (excludes shorthand aliases). */
export function getMarkerLibraryKeys() {
    return Object.keys(MARKER_TYPE_MAP).filter(k => !MARKER_TYPE_MAP[k].aliasOf);
}

const color = '(?:#[0-9a-fA-F]{6}|[a-zA-Z]+)';
const base = Object.keys(MARKER_TYPE_MAP).sort((a, b) => b.length - a.length).join('|');
/** One canonical grammar for UI rendering and server-generated field validation. */
export const MARKER_TOKEN_RE = new RegExp(`\\(\\((${base})(?:([a-zA-Z]+))?(?:\\s*-\\s*(${color})(?:\\s+(${color}))?)?\\)\\)`, 'i');
