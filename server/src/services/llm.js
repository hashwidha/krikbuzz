import { config } from '../config.js';

const DEFAULT_TIMEOUT_MS = 8000;

let mockAdapter = null;

/**
 * Allows automated tests to inject a deterministic LLM responder without network calls.
 * Pass `null` to restore normal environment-based behavior.
 */
export function setMockLlmAdapter(fn) {
  mockAdapter = typeof fn === 'function' ? fn : null;
}

export function isLlmConfigured() {
  if (mockAdapter) return true;
  return Boolean(config.llmApiKey && (config.llmProvider === 'gemini' || config.llmProvider === 'groq'));
}

/**
 * Single LLM adapter supporting Gemini and Groq via REST (zero extra SDK dependencies).
 * Returns `null` when unconfigured, timed out, or on API failure so callers can fall back cleanly.
 */
export async function generateText({
  prompt,
  system = '',
  maxTokens = 200,
  temperature = 0.4,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (!prompt || typeof prompt !== 'string') return null;

  if (mockAdapter) {
    return await mockAdapter({ prompt, system, maxTokens, temperature });
  }

  const provider = config.llmProvider;
  const apiKey = config.llmApiKey;
  if (!apiKey) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    if (provider === 'gemini') {
      const model = config.llmModel || 'gemini-2.0-flash';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const body = {
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          maxOutputTokens: maxTokens,
          temperature,
        },
      };
      if (system) {
        body.systemInstruction = { parts: [{ text: system }] };
      }

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts
        ?.map((p) => p?.text || '')
        .join('')
        .trim();
      return text || null;
    }

    if (provider === 'groq') {
      const model = config.llmModel || 'llama-3.1-8b-instant';
      const messages = [];
      if (system) messages.push({ role: 'system', content: system });
      messages.push({ role: 'user', content: prompt });

      const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages,
          max_tokens: maxTokens,
          temperature,
        }),
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const data = await res.json();
      const text = data?.choices?.[0]?.message?.content?.trim();
      return text || null;
    }

    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
