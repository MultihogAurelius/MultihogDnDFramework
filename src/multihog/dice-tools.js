import { rollDiceFormula } from '../../public/scripts/multihog/dice-engine.js';
import { resolveDiceCompare } from '../../public/scripts/extensions/multihog/src/state/dice-compare.js';
import { MultihogStateError } from './errors.js';
import { commitNarratorTool } from './narrator-tool-store.js';

export const DICE_TOOL_NAMES = Object.freeze(['RollTheDice', 'RollTheDiceD100']);

export function renderDiceToolResult(args, opts = {}, rollDie) {
    const isLegacy = !!opts.isLegacy;
    const requestedFormula = args?.formula || opts.defaultFormula || (isLegacy ? '1d6' : '1d20');
    const roll = rollDiceFormula(requestedFormula, { defaultFormula: opts.defaultFormula || (isLegacy ? '1d6' : '1d20'), rollDie });
    const total = parseInt(roll.total) || 0;
    const formula = roll.formula || requestedFormula;
    const invalidNote = roll.invalidFormula
        ? ` (requested formula "${roll.invalidFormula}" was invalid, defaulted to ${formula})`
        : '';

    if (isLegacy) {
        return (args.who
            ? `${args.who} rolls a ${formula}. The result is: ${total}. Individual rolls: ${roll.rolls.join(', ')}`
            : `The result of a ${formula} roll is: ${total}. Individual rolls: ${roll.rolls.join(', ')}`) + invalidNote;
    }

    const dc = Number(args?.dc) || 0;
    const compare = opts.forceLte ? 'lte' : resolveDiceCompare(args?.compare, formula);
    const forStr = args.for ? ` (${args.for})` : '';
    let result = (args.who
        ? `${args.who}${forStr} rolls a ${formula} against DC ${dc}. The result is: ${total}. Individual rolls: ${roll.rolls.join(', ')}`
        : `The result${forStr} of a ${formula} roll against DC ${dc} is: ${total}. Individual rolls: ${roll.rolls.join(', ')}`) + invalidNote;

    if (dc > 0) {
        if (compare === 'lte') {
            const success = total <= dc;
            result += ` (Result: ${total} ≤ ${dc}% → ${success ? 'HIT' : 'MISS'})`;
        } else {
            const success = total >= dc;
            result += ` (Result: ${success ? 'SUCCESS' : 'FAILURE'})`;
        }
    }
    return result;
}

/** Resolve only the immutable prompt's policy. Random answers are recorded in the recovery transaction. */
export function createNarratorDiceTools(snapshot, { rollDie } = {}) {
    const definitions = snapshot.diceTools || [];
    return Object.fromEntries(definitions.map(definition => {
        const name = definition.function.name;
        if (!DICE_TOOL_NAMES.includes(name)) throw new MultihogStateError('Invalid frozen dice tool.', 'INVALID_DICE_TOOL', 503);
        const isLegacy = name === 'RollTheDice' && !definition.function.parameters.required.includes('dc');
        const options = { isLegacy, forceLte: name === 'RollTheDiceD100',
            defaultFormula: name === 'RollTheDiceD100' ? '1d100' : isLegacy ? '1d6' : '1d20' };
        return [name, { definition, execute(args, { repository, job, toolCall, signal }) {
            signal?.throwIfAborted();
            if (!args || typeof args !== 'object' || Array.isArray(args)
                || ['who', 'for', 'formula', 'compare'].some(key => args[key] !== undefined
                    && (typeof args[key] !== 'string' || args[key].length > 512))
                || (args.dc !== undefined && (typeof args.dc !== 'number' || !Number.isFinite(args.dc)))) {
                throw new MultihogStateError('Invalid dice tool arguments.', 'INVALID_DICE_ARGUMENTS', 400);
            }
            return commitNarratorTool(repository, { job, call: toolCall,
                renderResult: () => renderDiceToolResult(args, options, rollDie) });
        } }];
    }));
}
