/** Provider-specific model selection without browser globals or mutable UI controls. */
export const COMPLETION_MODEL_FIELDS = Object.freeze({
    openai: 'openai_model', claude: 'claude_model', makersuite: 'google_model', vertexai: 'vertexai_model',
    openrouter: 'openrouter_model', ai21: 'ai21_model', mistralai: 'mistralai_model', custom: 'custom_model',
    cohere: 'cohere_model', perplexity: 'perplexity_model', groq: 'groq_model', siliconflow: 'siliconflow_model',
    minimax: 'minimax_model', electronhub: 'electronhub_model', chutes: 'chutes_model', nanogpt: 'nanogpt_model',
    deepseek: 'deepseek_model', aimlapi: 'aimlapi_model', xai: 'xai_model', pollinations: 'pollinations_model',
    cometapi: 'cometapi_model', moonshot: 'moonshot_model', fireworks: 'fireworks_model', azure_openai: 'azure_openai_model',
    zai: 'zai_model', workers_ai: 'workers_ai_model',
});

export function readCompletionModel(settings = {}) {
    const source = settings?.chat_completion_source;
    if (!Object.hasOwn(COMPLETION_MODEL_FIELDS, source)) return '';
    const model = settings[COMPLETION_MODEL_FIELDS[source]];
    // This selects the website's account configuration, not a dispatchable model.
    if (source === 'openrouter' && model === 'OR_Website') return null;
    return typeof model === 'string' ? model : '';
}
