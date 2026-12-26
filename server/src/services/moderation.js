import { generateText } from './llm.js';

const MAX_CHAT_LENGTH = 300;

// Deterministic baseline blocklist (whole-word, case-insensitive)
const BLOCKED_TERMS = [
  'fuck',
  'fucking',
  'shit',
  'bullshit',
  'asshole',
  'bitch',
  'bastard',
  'dickhead',
  'cunt',
  'motherfucker',
  'slut',
  'whore',
  'retard',
  'nigger',
  'faggot',
  'kys',
  'kill yourself',
  'scam',
  'free crypto',
  'buy followers',
];

const OBFUSCATED_PATTERNS = [
  /\bf[\W_*!@#$%]*u?[\W_*!@#$%]*c[\W_*!@#$%]*k\b/i,
  /\bf[!*@#$]ck\b/i,
  /\bsh[!*1]t\b/i,
  /\bb[!*1]tch\b/i,
  /\ba[\$*]{2}hole\b/i,
];

const URL_PATTERN = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|io|xyz|ru|click|gg)\b)/i;
const REPEATED_CHAR_PATTERN = /(.)\1{9,}/;

function normalizeText(text) {
  return text
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .toLowerCase()
    .replace(/[@4]/g, 'a')
    .replace(/3/g, 'e')
    .replace(/[1!]/g, 'i')
    .replace(/0/g, 'o')
    .replace(/\$/g, 's');
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Deterministic moderation pass.
 * Returns `{ allowed: boolean, reason: string | null }`.
 */
export function runDeterministicModeration(rawText) {
  if (typeof rawText !== 'string') {
    return { allowed: false, reason: 'Message must be text.' };
  }
  const text = rawText.trim();
  if (!text) {
    return { allowed: false, reason: 'Message cannot be empty.' };
  }
  if (text.length > MAX_CHAT_LENGTH) {
    return { allowed: false, reason: `Message must be ${MAX_CHAT_LENGTH} characters or fewer.` };
  }

  if (URL_PATTERN.test(text)) {
    return { allowed: false, reason: 'Links are not allowed in live fan chat.' };
  }

  if (REPEATED_CHAR_PATTERN.test(text)) {
    return { allowed: false, reason: 'Please avoid spam or repeated characters.' };
  }

  // Flag excessive shouting (only for longer messages)
  const letters = text.replace(/[^a-zA-Z]/g, '');
  if (letters.length >= 16) {
    const upperCount = text.replace(/[^A-Z]/g, '').length;
    if (upperCount / letters.length > 0.85) {
      return { allowed: false, reason: 'Please avoid excessive all-caps shouting.' };
    }
  }

  const lower = text.toLowerCase();
  const normalized = normalizeText(text);
  for (const regex of OBFUSCATED_PATTERNS) {
    if (regex.test(lower)) {
      return { allowed: false, reason: 'Message violates community guidelines (abusive or spam content).' };
    }
  }
  for (const term of BLOCKED_TERMS) {
    const pattern = new RegExp(`\\b${escapeRegex(term)}\\b`, 'i');
    if (pattern.test(lower) || pattern.test(normalized)) {
      return { allowed: false, reason: 'Message violates community guidelines (abusive or spam content).' };
    }
  }

  return { allowed: true, reason: null };
}

/**
 * Full moderation check: deterministic rules first, optional LLM check second when configured.
 * If the LLM is unconfigured or errors, deterministic result stands so chat never stalls.
 */
export async function moderateMessage(text, { useLlm = true } = {}) {
  const det = runDeterministicModeration(text);
  if (!det.allowed) {
    return { ...det, source: 'rules' };
  }

  if (!useLlm) {
    return { allowed: true, reason: null, source: 'rules' };
  }

  try {
    const prompt = [
      'You are a strict live sports chat moderator for a family-friendly cricket app.',
      'Evaluate if the fan message below is safe to post.',
      'Block hate speech, harassment, threats, explicit sexual content, slurs, or obvious scams.',
      'Allow enthusiastic sports banter like "what a shot", "bowler is on fire", "come on team".',
      'Respond with ONLY valid JSON: {"allowed": true} or {"allowed": false, "reason": "short reason"}.',
      '',
      `Message: ${JSON.stringify(text.trim())}`,
    ].join('\n');

    const reply = await generateText({
      prompt,
      maxTokens: 80,
      temperature: 0,
      timeoutMs: 3500,
    });

    if (!reply) {
      return { allowed: true, reason: null, source: 'rules' };
    }

    const match = reply.match(/\{[\s\S]*\}/);
    if (!match) {
      return { allowed: true, reason: null, source: 'rules' };
    }
    const parsed = JSON.parse(match[0]);
    if (parsed.allowed === false) {
      return {
        allowed: false,
        reason:
          typeof parsed.reason === 'string' && parsed.reason.trim()
            ? parsed.reason.trim().slice(0, 140)
            : 'Message flagged by moderation.',
        source: 'llm',
      };
    }
    return { allowed: true, reason: null, source: 'llm' };
  } catch {
    // Fail open to deterministic pass if LLM times out or returns malformed output
    return { allowed: true, reason: null, source: 'rules' };
  }
}

export { MAX_CHAT_LENGTH };
