// Secret-like text (M2-13, M2-29 review): `remember_fact`, the memory editor (`memory:update`) and the handoff drafts
// (`draft_handoff`, the user's «Передати», M4-15) refuse text that looks like a credential, a card or an IBAN.
/**
 * Text that looks like a credential: provider key prefixes (OpenAI / Anthropic `sk-`, GitHub `ghp_` /
 * `github_pat_`, AWS `AKIA`, Slack `xoxb-` / `xoxp-`), a hex run of ≥ 32, or a base64-like run of ≥ 32 with letters
 * and digits. A false positive costs one unsaved fact; a false negative stores a secret for a month of prompts.
 */
const SECRET_PATTERNS = [
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{8,}/u,
  /\bghp_[A-Za-z0-9]{16,}/u,
  /\bgithub_pat_[A-Za-z0-9_]{10,}/u,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\bxox[bp]-[A-Za-z0-9-]{6,}/u,
  /\b[0-9a-fA-F]{32,}\b/u,
] as const;
const LONG_RUN = /[A-Za-z0-9+/=_-]{32,}/gu;

/**
 * M2-29 review — a secret word (en / uk, a few inflections; whole words only, so «Ключова», «Pins» do not count)
 * followed by a value: after `:` / `=` (at most one short clause between) any token of ≥ 3; after «is» / «це» / a dash
 * a token with a digit or a quoted one; or right after the word (one word between at most) a token with a digit
 * («PIN 4321», «пін-код картки 0000»). «Password managers», «Секрет успіху — сон» stay facts.
 */
const SECRET_WORD = String.raw`(?<![\p{L}\p{N}])(?:pass(?:word|wd|code|phrase)s?|pwd|pin(?:[ -]?code)?|tokens?|secrets?|api[ _-]?keys?|парол(?:ь|я|ем|і|ів|ю)|пін(?:-?код(?:у|ом)?)?|токен(?:а|ом|и|ів|у)?|ключ(?:а|ем|і|ів|у)?|секрет(?:а|ом|и|ів|у|ний|на|не)?)(?![\p{L}\p{N}])`;
const CLAUSE = String.raw`[^.!?;,\n:=]{0,30}?`;
const DIGIT_VALUE = String.raw`["'«“]?(?=\S*\d)\S{3,}`;
const QUOTED_VALUE = String.raw`["'«“]\S{2,}`;
const KEYWORD_PATTERNS = [
  new RegExp(String.raw`${SECRET_WORD}${CLAUSE}[:=]\s*\S{3,}`, 'iu'),
  new RegExp(String.raw`${SECRET_WORD}${CLAUSE}\s(?:is|was|це|є|—|–|-)\s+(?:${DIGIT_VALUE}|${QUOTED_VALUE})`, 'iu'),
  new RegExp(String.raw`${SECRET_WORD}(?:\s+\p{L}+)?\s+${DIGIT_VALUE}`, 'iu'),
] as const;

/**
 * M2-29 review — a card- or IBAN-like digit run: digits with spaces or hyphens, at least `CARD_DIGITS_MIN` digits
 * (payment cards have 13–19). Dates, times and phone numbers (≤ 12 digits, or broken by `,` / `:`) stay below it.
 */
const DIGIT_RUN = /\d[\d -]{11,}\d/gu;
const CARD_DIGITS_MIN = 13;
const digitCount = (run: string): number => run.replace(/\D/gu, '').length;

/** Checked on the NFKC form, so full-width or other compatibility look-alikes (`ｓｋ－ａｎｔ－…`) fold to ASCII first. */
export const looksLikeSecret = (raw: string): boolean => {
  const text = raw.normalize('NFKC');
  return (
    SECRET_PATTERNS.some((pattern) => pattern.test(text)) ||
    [...text.matchAll(LONG_RUN)].some(([run]) => /[0-9]/u.test(run) && /[A-Za-z]/u.test(run)) ||
    KEYWORD_PATTERNS.some((pattern) => pattern.test(text)) ||
    [...text.matchAll(DIGIT_RUN)].some(([run]) => digitCount(run) >= CARD_DIGITS_MIN)
  );
};
