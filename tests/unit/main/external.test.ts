// M2-18 (M2-17 review): `app/external.ts` re-parses every link and opens only allow-listed https hosts, passing the
// re-serialised URL, never the raw string.
import { describe, expect, it, vi } from 'vitest';
import { createExternalOpener } from '../../../src/main/app/external.ts';
import { externalUrl } from '../../../src/shared/links.ts';

describe('externalUrl', () => {
  it.each([
    ['https://platform.claude.com/settings/billing', 'https://platform.claude.com/settings/billing'],
    ['https://ollama.com/library/qwen3', 'https://ollama.com/library/qwen3'],
    ['https://OLLAMA.com/library', 'https://ollama.com/library'],
    ['https://ollama.com:443/x', 'https://ollama.com/x'],
    ['https://ollama.com/a b', 'https://ollama.com/a%20b'],
  ])('opens %s as %s', (raw, href) => {
    expect(externalUrl(raw)).toBe(href);
  });

  it.each([
    'http://ollama.com/',
    'https://evil.example/',
    'https://ollama.com.evil.example/',
    'https://sub.ollama.com/',
    'https://evilollama.com/',
    'https://user@ollama.com/',
    'https://user:pw@ollama.com/',
    'https://:pw@ollama.com/',
    'https://ollama.com:8443/',
    'file:///C:/Windows/System32/calc.exe',
    'javascript:alert(1)',
    'ms-settings:privacy',
    'not a url',
    '',
  ])('refuses %s', (raw) => {
    expect(externalUrl(raw)).toBeUndefined();
  });
});

describe('createExternalOpener', () => {
  it('passes the re-serialised href, not the raw string', () => {
    const openExternal = vi.fn(() => Promise.resolve());
    const open = createExternalOpener({ openExternal, log: vi.fn() });
    open('https://OLLAMA.com/a b');
    expect(openExternal).toHaveBeenCalledWith('https://ollama.com/a%20b');
  });

  it('refuses a host off the list without opening anything and logs no URL', () => {
    const openExternal = vi.fn(() => Promise.resolve());
    const log = vi.fn();
    createExternalOpener({ openExternal, log })('https://evil.example/secret-path');
    expect(openExternal).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toContain('evil');
  });

  it('a failing shell call is logged by name only', async () => {
    const log = vi.fn();
    createExternalOpener({ openExternal: () => Promise.reject(new Error('C:\\path')), log })('https://ollama.com/');
    await Promise.resolve();
    await Promise.resolve();
    expect(log).toHaveBeenCalledWith('[app] link not opened: Error');
  });
});
