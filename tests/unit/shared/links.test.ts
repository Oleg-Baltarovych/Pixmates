// M2-22 / M2-29 review: `externalUrl` = the one rule for which links open (the chat page shows only these as links,
// main re-checks with it before `shell.openExternal`): https, an exact allow-listed host, the default port, no
// credentials, a path under that host's prefixes, no query or fragment.
import { describe, expect, it } from 'vitest';
import { EXTERNAL_LINKS, externalUrl } from '../../../src/shared/links.ts';

describe('externalUrl', () => {
  it.each([
    ['https://platform.claude.com/settings/billing', 'https://platform.claude.com/settings/billing'],
    ['https://ollama.com/library', 'https://ollama.com/library'],
    ['https://ollama.com/library/qwen3', 'https://ollama.com/library/qwen3'],
    ['https://ollama.com/library/qwen3:8b', 'https://ollama.com/library/qwen3:8b'],
    ['https://ollama.com/download', 'https://ollama.com/download'],
    ['https://ollama.com/download/windows', 'https://ollama.com/download/windows'],
    ['https://OLLAMA.com/library', 'https://ollama.com/library'],
    ['https://ollama.com:443/library', 'https://ollama.com/library'],
    ['https://ollama.com/library/a b', 'https://ollama.com/library/a%20b'],
    ['https://ollama.com/x/../library/qwen3', 'https://ollama.com/library/qwen3'],
  ])('opens %s as %s', (raw, href) => {
    expect(externalUrl(raw)).toBe(href);
  });

  it.each([
    'http://ollama.com/library',
    'https://evil.example/library',
    'https://ollama.com.evil.example/library',
    'https://sub.ollama.com/library',
    'https://evilollama.com/library',
    'https://user@ollama.com/library',
    'https://user:pw@ollama.com/library',
    'https://:pw@ollama.com/library',
    'https://ollama.com:8443/library',
    'file:///C:/Windows/System32/calc.exe',
    'javascript:alert(1)',
    'ms-settings:privacy',
    'not a url',
    '',
  ])('refuses %s (scheme, host, port, credentials)', (raw) => {
    expect(externalUrl(raw)).toBeUndefined();
  });

  it.each([
    'https://ollama.com/',
    'https://ollama.com',
    'https://ollama.com/signin',
    'https://ollama.com/libraryx',
    'https://ollama.com/library-evil',
    'https://ollama.com/library/../signin',
    'https://ollama.com/library/%2e%2e/signin',
    'https://ollama.com/LIBRARY',
    'https://ollama.com/settings/billing',
    'https://platform.claude.com/',
    'https://platform.claude.com/login',
    'https://platform.claude.com/settings',
    'https://platform.claude.com/settings/billingx',
    'https://platform.claude.com/library',
    'https://ollama.com/library?redirect=https://evil.example/',
    'https://ollama.com/library#x',
    'https://platform.claude.com/settings/billing?returnTo=/x',
  ])('refuses %s (a path the app never links to, a query or a fragment; M2-29 review)', (raw) => {
    expect(externalUrl(raw)).toBeUndefined();
  });

  it('every prefix is an absolute path without a trailing slash', () => {
    for (const prefixes of EXTERNAL_LINKS.values()) {
      for (const prefix of prefixes) expect(prefix).toMatch(/^\/[a-z]+(\/[a-z]+)*$/);
    }
  });
});
