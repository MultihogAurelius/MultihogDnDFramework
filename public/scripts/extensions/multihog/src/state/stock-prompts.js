import { DEFAULT_STOCK_PROMPTS } from '../../constants.js';

/** Fill omitted stock prompt keys from the current factory bundle. */
export function normalizeStockPromptOverrides(overrides) {
    return {
        ...JSON.parse(JSON.stringify(DEFAULT_STOCK_PROMPTS)),
        ...JSON.parse(JSON.stringify(overrides || {})),
    };
}
