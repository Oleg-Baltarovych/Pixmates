// M2-18 (M2-17 review): `app/external.ts` re-parses every link and opens only allow-listed https links (host + path
// prefix, M2-29 review), passing the re-serialised URL, never the raw string. The rule itself: tests/unit/shared/links.test.ts.
import { describe, expect, it, vi } from 'vitest';
import { createExternalOpener } from '../../../src/main/app/external.ts';

describe('createExternalOpener', () => {
  it('passes the re-serialised href, not the raw string', () => {
    const openExternal = vi.fn(() => Promise.resolve());
    const open = createExternalOpener({ openExternal, log: vi.fn() });
    open('https://OLLAMA.com/library/a b');
    expect(openExternal).toHaveBeenCalledWith('https://ollama.com/library/a%20b');
  });

  it('refuses a host off the list without opening anything and logs no URL', () => {
    const openExternal = vi.fn(() => Promise.resolve());
    const log = vi.fn();
    createExternalOpener({ openExternal, log })('https://evil.example/secret-path');
    expect(openExternal).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.mock.calls)).not.toContain('evil');
  });

  it.each([
    'https://ollama.com/signin',
    'https://platform.claude.com/login?returnTo=https://evil.example/',
    'https://ollama.com/library/../redirect',
    'https://ollama.com/library?next=https://evil.example/',
  ])('re-checks the path even when the page sent it (M2-29 review): %s', (raw) => {
    const openExternal = vi.fn(() => Promise.resolve());
    const log = vi.fn();
    createExternalOpener({ openExternal, log })(raw);
    expect(openExternal).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith('[app] link refused: not on the allow-list');
  });

  it('a failing shell call is logged by name only', async () => {
    const log = vi.fn();
    createExternalOpener({ openExternal: () => Promise.reject(new Error('C:\\path')), log })(
      'https://ollama.com/library',
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(log).toHaveBeenCalledWith('[app] link not opened: Error');
  });
});
