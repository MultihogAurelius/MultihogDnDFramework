import { measurePromptText } from './prompt-accounting.js';

const integer = value => Number.isSafeInteger(value) && value >= 0;
const detailKeys = ['text_tokens', 'image_tokens', 'audio_tokens', 'cached_tokens', 'cache_write_tokens',
    'reasoning_tokens', 'accepted_prediction_tokens', 'rejected_prediction_tokens'];

/** Provider totals include model-specific framing/media. Never substitute estimates for missing usage. */
export function normalizeProviderUsage(value) {
    if (!value || !['prompt_tokens', 'completion_tokens', 'total_tokens'].every(key => integer(value[key]))
        || value.prompt_tokens + value.completion_tokens !== value.total_tokens) return null;
    const details = (source, limit) => Object.fromEntries(detailKeys
        .filter(key => integer(source?.[key]) && source[key] <= limit).map(key => [key, source[key]]));
    return { promptTokens: value.prompt_tokens, completionTokens: value.completion_tokens, totalTokens: value.total_tokens,
        inputDetails: details(value.prompt_tokens_details, value.prompt_tokens),
        outputDetails: details(value.completion_tokens_details, value.completion_tokens) };
}

export function sanitizeReportedUsage(value) {
    return value ? normalizeProviderUsage({ prompt_tokens: value.promptTokens, completion_tokens: value.completionTokens,
        total_tokens: value.totalTokens, prompt_tokens_details: value.inputDetails, completion_tokens_details: value.outputDetails }) : null;
}

const textMetrics = text => {
    const result = measurePromptText(text);
    return { utf8Bytes: result.utf8Bytes, referenceTokens: result.textTokens };
};

function sumTextMetrics(texts) {
    return texts.map(textMetrics).reduce((sum, row) => ({
        utf8Bytes: sum.utf8Bytes + row.utf8Bytes,
        referenceTokens: sum.referenceTokens + row.referenceTokens,
    }), { utf8Bytes: 0, referenceTokens: 0 });
}

/** Counts the final wire body. JSON envelope/tool counts are reference text, not model protocol tokens. */
export function measureProviderRequest(body) {
    const media = { image: 0, audio: 0, video: 0, file: 0, unknown: 0 };
    const texts = [];
    const toolArguments = [];
    const toolResults = [];
    const messages = (body.messages || []).map(message => {
        const contentTexts = message.role === 'tool' ? toolResults : texts;
        if (typeof message.content === 'string') contentTexts.push(message.content);
        else for (const part of Array.isArray(message.content) ? message.content : []) {
            if (part?.type === 'text' && typeof part.text === 'string') contentTexts.push(part.text);
            else if (part?.type === 'image_url') media.image++;
            else if (['input_audio', 'audio'].includes(part?.type)) media.audio++;
            else if (['video', 'video_url'].includes(part?.type)) media.video++;
            else if (part?.type === 'file') media.file++;
            else media.unknown++;
        }
        const framed = { ...message, content: '' };
        if (Array.isArray(message.tool_calls)) {
            framed.tool_calls = message.tool_calls.map(call => {
                if (typeof call?.function?.arguments !== 'string') return call;
                toolArguments.push(call.function.arguments);
                return { ...call, function: { ...call.function, arguments: '' } };
            });
        }
        return framed;
    });
    const tools = Array.isArray(body.tools) ? body.tools : [];
    const { tools: _tools, ...envelope } = body;
    // Count texts separately: concatenating them changes tokenizer boundaries.
    return { version: 2, format: 'openai-chat-completions', tokenizer: 'cl100k_base', accuracy: 'wire-and-reference-text',
        wireBytes: Buffer.byteLength(JSON.stringify(body)), messageCount: messages.length, text: sumTextMetrics(texts),
        tools: { count: tools.length, ...textMetrics(tools.length ? JSON.stringify(tools) : '') },
        toolArguments: sumTextMetrics(toolArguments), toolResults: sumTextMetrics(toolResults),
        envelope: textMetrics(JSON.stringify({ ...envelope, messages })), media };
}

/** Allowlist numeric metrics again at persistence/public boundaries; never retain provider payloads. */
export function sanitizeProviderFootprint(value) {
    const pair = row => row && integer(row.utf8Bytes) && integer(row.referenceTokens)
        ? { utf8Bytes: row.utf8Bytes, referenceTokens: row.referenceTokens } : null;
    if (![1, 2].includes(value?.version) || value.format !== 'openai-chat-completions' || value.tokenizer !== 'cl100k_base'
        || value.accuracy !== 'wire-and-reference-text' || !integer(value.wireBytes) || !integer(value.messageCount)
        || !pair(value.text) || !pair(value.envelope) || !pair(value.tools) || !integer(value.tools.count)
        || (value.version === 2 && (!pair(value.toolArguments) || !pair(value.toolResults)))
        || !['image', 'audio', 'video', 'file', 'unknown'].every(key => integer(value.media?.[key]))) return null;
    return { version: value.version, format: value.format, tokenizer: value.tokenizer, accuracy: value.accuracy,
        wireBytes: value.wireBytes, messageCount: value.messageCount, text: pair(value.text), envelope: pair(value.envelope),
        tools: { count: value.tools.count, ...pair(value.tools) },
        ...(value.version === 2 ? { toolArguments: pair(value.toolArguments), toolResults: pair(value.toolResults) } : {}),
        media: Object.fromEntries(['image', 'audio', 'video', 'file', 'unknown'].map(key => [key, value.media[key]])) };
}

export function publicProviderAccounting(rows) {
    return (Array.isArray(rows) ? rows : []).map(row => ({
        requestId: row.requestId, jobId: row.jobId || null,
        status: ['pending', 'completed', 'failed', 'cancelled'].includes(row.status) ? row.status : 'failed',
        footprint: sanitizeProviderFootprint(row.footprint), usage: sanitizeReportedUsage(row.usage),
        usageStatus: ['pending', 'reported', 'missing', 'invalid'].includes(row.usageStatus) ? row.usageStatus : 'invalid',
    }));
}
