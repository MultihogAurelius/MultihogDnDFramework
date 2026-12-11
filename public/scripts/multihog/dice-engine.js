/** Bounded dice grammar. Validation never consumes randomness. */
export function parseDiceFormula(value) {
    if (typeof value !== 'string' || value.length > 512) return null;
    const formula = value.replace(/\s+/g, '');
    const terms = formula.match(/[+-]?[^+-]+/g);
    if (!terms || terms.join('') !== formula || terms.length > 32) return null;
    const parsed = [];
    let diceCount = 0;
    for (const term of terms) {
        const sign = term.startsWith('-') ? -1 : 1;
        const token = term.replace(/^[+-]/, '');
        const die = token.match(/^([1-9]\d*)?d([1-9]\d*)(?:([kd][hl]?)([1-9]\d*))?$/i);
        if (die) {
            const count = Number(die[1] || 1), sides = Number(die[2]), keep = Number(die[4] || 0);
            diceCount += count;
            if (count > 100 || diceCount > 1000 || sides > 1_000_000_000 || !Number.isSafeInteger(keep)) return null;
            parsed.push({ sign, count, sides, op: (die[3] || '').toLowerCase(), keep });
        } else if (/^\d+$/.test(token) && Number.isSafeInteger(Number(token)) && Number(token) <= 1_000_000_000) {
            parsed.push({ sign, constant: Number(token) });
        } else return null;
    }
    return diceCount ? parsed : null;
}

export function secureRollDie(sides) {
    if (!Number.isInteger(sides) || sides < 1 || sides > 1_000_000_000) throw new RangeError('Invalid die size.');
    const buffer = new Uint32Array(1);
    const limit = Math.floor(2 ** 32 / sides) * sides;
    do { globalThis.crypto.getRandomValues(buffer); } while (buffer[0] >= limit);
    return (buffer[0] % sides) + 1;
}

export function rollDiceFormula(value, { defaultFormula = '1d20', rollDie = secureRollDie, breakdown = false } = {}) {
    if (!parseDiceFormula(defaultFormula)) throw new TypeError('Invalid default dice formula.');
    const requested = typeof value === 'string' ? value.trim() : defaultFormula;
    // Recover the first valid comma-separated formula, without rolling discarded candidates.
    const candidates = requested.length <= 512 ? requested.split(',').map(part => part.trim()).filter(Boolean) : [];
    let formula = candidates.find(part => parseDiceFormula(part));
    const invalidFormula = formula ? undefined : requested;
    formula ||= defaultFormula;
    const rolls = [];
    const groups = [];
    let modifier = 0;
    let total = 0;
    for (const term of parseDiceFormula(formula)) {
        if (term.constant !== undefined) {
            modifier += term.sign * term.constant;
            total += term.sign * term.constant;
            continue;
        }
        const group = Array.from({ length: term.count }, () => {
            const result = rollDie(term.sides);
            if (!Number.isInteger(result) || result < 1 || result > term.sides) throw new RangeError('Invalid random die result.');
            rolls.push(String(term.sign * result));
            return result;
        });
        let kept = group;
        if (term.op) {
            group.sort((a, b) => a - b);
            kept = term.op.startsWith('k')
                ? (term.op === 'kl' ? group.slice(0, term.keep) : group.slice(-term.keep))
                : (term.op === 'dh' ? group.slice(0, Math.max(0, term.count - term.keep)) : group.slice(term.keep));
        }
        if (breakdown) {
            const dropped = [...group];
            for (const result of kept) dropped.splice(dropped.indexOf(result), 1);
            groups.push({ sides: term.sides, sign: term.sign, kept, dropped });
        }
        total += term.sign * kept.reduce((sum, n) => sum + n, 0);
    }
    return { total: String(total), rolls, formula, ...(breakdown ? { modifier, groups } : {}), ...(invalidFormula !== undefined ? { invalidFormula } : {}) };
}
