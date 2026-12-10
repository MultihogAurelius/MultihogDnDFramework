const MAX_TEXT_ERROR = 400;
const MAX_JSON_ERROR = 4000;
const TRUNCATED = '… [truncated]';

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text) {
    return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, body) => {
        if (body[0] === '#') {
            const code = body[1].toLowerCase() === 'x' ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
            try { return String.fromCodePoint(code); } catch { return ' '; }
        }
        return ENTITIES[body.toLowerCase()] ?? match;
    });
}

const collapse = text => text.replace(/\s+/g, ' ').trim();

function cap(text, limit) {
    return text.length > limit ? `${text.slice(0, limit).trimEnd()}${TRUNCATED}` : text;
}

function stripIps(text) {
    return text
        .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]')
        .replace(/\b(?:[0-9a-f]{1,4}:){2,7}[0-9a-f]{1,4}\b/gi, '[ip]');
}

function stripMarkup(html) {
    return html
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<(script|style|noscript)\b[\s\S]*?<\/\1\s*>/gi, ' ')
        // Remove Cloudflare's client-IP footer before tags are stripped.
        .replace(/<[^>]*cf-footer-ip[^>]*>[\s\S]*?<\/[^>]+>/gi, ' ')
        .replace(/Your IP:?[\s\S]{0,80}?(?=<|$)/gi, ' ')
        .replace(/<[^>]*>?/g, ' ');
}

function looksLikeHtml(body, contentType) {
    if (/text\/html/i.test(contentType || '')) return true;
    const head = body.trimStart().slice(0, 64).toLowerCase();
    return head.startsWith('<!doctype html') || head.startsWith('<html')
        || /<(head|body)[\s>]/i.test(body);
}

/**
 * Turn an upstream non-OK response body into a short, single-line, safe string.
 * HTML pages (e.g. Cloudflare gateway errors) collapse to status + title + Ray ID.
 * Structured JSON errors keep their detail and are only length-capped.
 */
export function sanitizeProviderErrorBody(rawBody, { status, statusText, contentType } = {}) {
    const body = String(rawBody ?? '');
    const trimmed = body.trim();
    const statusPart = status ? `HTTP ${status}${statusText ? ` ${statusText}` : ''}` : '';

    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
            JSON.parse(trimmed);
            return cap(trimmed, MAX_JSON_ERROR);
        } catch { /* fall through to text handling */ }
    }

    if (looksLikeHtml(body, contentType)) {
        const title = /<title[^>]*>([\s\S]*?)<\/title\s*>/i.exec(body)?.[1];
        const titleText = title ? stripIps(collapse(decodeEntities(stripMarkup(title)))) : '';
        const ray = /Ray ID:?\s*(?:<[^>]*>\s*)*([0-9a-f]{8,})/i.exec(body)?.[1];
        const parts = [];
        if (statusPart && !(titleText && new RegExp(`\\b${status}\\b`).test(titleText))) parts.push(statusPart);
        if (titleText) parts.push(titleText);
        if (ray) parts.push(`Ray ID ${ray}`);
        if (titleText || statusPart) {
            const summary = parts.join(' — ');
            return cap(parts.length ? `Upstream returned an HTML error page: ${summary}` : summary, MAX_TEXT_ERROR);
        }
        const text = collapse(decodeEntities(stripMarkup(body)));
        return cap(stripIps(text) || 'Upstream returned an HTML error page.', MAX_TEXT_ERROR);
    }

    const hasTags = /<\/?[a-z][^>]*>/i.test(body);
    return cap(collapse(hasTags ? decodeEntities(stripMarkup(body)) : body), MAX_TEXT_ERROR);
}
