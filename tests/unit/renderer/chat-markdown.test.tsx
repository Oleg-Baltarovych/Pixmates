// @vitest-environment jsdom
// M2-22 (plan M2, rules/ui.md): the character's text in the bubble through the Markdown subset. Hostile text renders
// as text (no element, attribute or URL from it), links open only through main and only when the allow-list would,
// fenced code blocks scroll on their own and copy through `chat:copy{messageId, block}`, a streaming preview grows
// in place (an unterminated fence is an open block).
import { act, cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTranslator } from '../../../src/i18n/translator.ts';
import { MessageText, type MessageActions } from '../../../src/renderer/chat/MessageText.tsx';

const uk = createTranslator('uk');
const en = createTranslator('en');

function fakeActions() {
  const copy = vi.fn<MessageActions['copy']>(() => Promise.resolve(true));
  const openLink = vi.fn<MessageActions['openLink']>();
  return { copy, openLink, actions: { copy, openLink } satisfies MessageActions };
}

function show(text: string, over: { messageId?: number | null; streaming?: boolean; t?: typeof uk } = {}) {
  const fake = fakeActions();
  const view = render(
    <MessageText
      text={text}
      messageId={over.messageId ?? null}
      streaming={over.streaming ?? false}
      actions={fake.actions}
      t={over.t ?? uk}
    />,
  );
  return { ...fake, ...view };
}

/** Elements Markdown may produce; anything else (script, img, iframe, style, …) must never appear. */
const ALLOWED = new Set([
  'DIV',
  'P',
  'BR',
  'STRONG',
  'EM',
  'CODE',
  'PRE',
  'UL',
  'OL',
  'LI',
  'A',
  'SPAN',
  'BUTTON',
  'svg',
  'path',
  'rect',
]);

function foreignElements(root: HTMLElement): string[] {
  return [...root.querySelectorAll('*')].map((el) => el.tagName).filter((tag) => !ALLOWED.has(tag));
}

/** Attributes any element carries that could run or load something. */
function riskyAttributes(root: HTMLElement): string[] {
  const found: string[] = [];
  for (const el of root.querySelectorAll('*'))
    for (const attr of el.attributes)
      if (/^on/i.test(attr.name) || attr.name === 'src' || attr.name === 'srcset' || attr.name === 'style')
        found.push(`${el.tagName}[${attr.name}]`);
  return found;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('MessageText: structure', () => {
  it('renders paragraphs, line breaks, emphasis, inline code, lists and a fenced block', () => {
    const { container } = show(
      'Причина: **процесор** зайнятий *дуже*.\nОсь `top`.\n\n1. Відкрий\n2. Закрий\n\n- a\n- b\n\n```ts\nconst x = 1;\n```',
    );
    // One paragraph, then one per list item.
    expect(container.querySelectorAll('p')).toHaveLength(5);
    expect(screen.getByText('процесор').tagName).toBe('STRONG');
    expect(screen.getByText('дуже').tagName).toBe('EM');
    expect(screen.getByText('top').tagName).toBe('CODE');
    expect(container.querySelector('br')).not.toBeNull();
    const [ordered, bullets] = screen.getAllByRole('list');
    expect(ordered?.tagName).toBe('OL');
    expect(
      within(ordered as HTMLElement)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Відкрий', 'Закрий']);
    expect(bullets?.tagName).toBe('UL');
    // The pre is the named region (one name, no wrapper group); the visible label sits in its head.
    const code = screen.getByRole('region', { name: 'Код: ts' });
    expect(code.tagName).toBe('PRE');
    expect(code.querySelector('code')?.textContent).toBe('const x = 1;');
    expect(screen.queryByRole('group')).toBeNull();
    expect(code.parentElement?.textContent).toContain('ts');
  });

  it('keeps an ordered list’s first number', () => {
    const { container } = show('3. three\n4. four');
    expect(container.querySelector('ol')?.getAttribute('start')).toBe('3');
  });

  it('without ResizeObserver (cannot measure) the pre stays focusable for the keyboard', () => {
    vi.stubGlobal('ResizeObserver', undefined);
    show('```\nx\n```');
    expect(screen.getByRole('region').getAttribute('tabindex')).toBe('0');
  });

  it('the pre is focusable only while its line overflows (measured, view state only)', () => {
    let observed: (() => void) | undefined;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          observed = callback;
        }
        observe(): void {}
        disconnect(): void {}
      },
    );
    let wide = 0;
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(() => wide);
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => 200);
    show('```\nx\n```');
    const pre = screen.getByRole('region');
    expect(pre.hasAttribute('tabindex')).toBe(false);
    wide = 600;
    act(() => {
      observed?.();
    });
    expect(pre.getAttribute('tabindex')).toBe('0');
  });
});

describe('MessageText: hostile text renders as text', () => {
  it.each([
    '<script>alert(1)</script>',
    '<img src=x onerror="alert(1)">',
    '<svg onload=alert(1)></svg>',
    '<iframe src="javascript:alert(1)"></iframe>',
    '<a href="javascript:alert(1)">click</a>',
    '<style>body{display:none}</style>',
    '**<img src=x onerror=alert(1)>**',
    '[<script>x</script>](https://ollama.com)',
    '`<script>`',
    '```html\n<script>alert(1)</script>\n```',
    '&lt;script&gt;alert(1)&lt;/script&gt;',
    '<b>**unbalanced</b>* *[x](',
  ])('%s', (payload) => {
    const { container } = show(payload, { messageId: 3 });
    expect(foreignElements(container)).toEqual([]);
    expect(riskyAttributes(container)).toEqual([]);
    // Every angle bracket the payload had is still visible text.
    const shown = container.textContent;
    for (const bracket of payload.match(/[<>]/g) ?? []) expect(shown).toContain(bracket);
  });

  it.each([
    ['[x](javascript:alert(1))', 'javascript:alert(1)'],
    ['[x](JaVaScRiPt:alert(1))', 'JaVaScRiPt:alert(1)'],
    ['[x](data:text/html;base64,PHNjcmlwdD4=)', 'data:text/html;base64,PHNjcmlwdD4='],
    ['[x](vbscript:msgbox)', 'vbscript:msgbox'],
    ['[x](file:///C:/Windows/System32/calc.exe)', 'file:///C:/Windows/System32/calc.exe'],
    ['[x](http://ollama.com/)', 'http://ollama.com/'],
    ['[x](https://evil.example/)', 'https://evil.example/'],
    ['[x](https://ollama.com.evil.example/)', 'https://ollama.com.evil.example/'],
    ['[x](https://user@ollama.com/)', 'https://user@ollama.com/'],
    ['[x](https://ollama.com/signin)', 'https://ollama.com/signin'],
    ['[x](https://platform.claude.com/login)', 'https://platform.claude.com/login'],
  ])('%s is not a link, its target shows as text', (payload, target) => {
    const { container, openLink } = show(payload);
    expect(container.querySelector('a')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(container.textContent).toBe(`x (${target})`);
    expect(openLink).not.toHaveBeenCalled();
  });

  it('never shows an image: the source stays text, the target never becomes a link', () => {
    const payload = '![logo](https://ollama.com/logo.png) ![p](data:image/png;base64,AAAA)';
    const { container } = show(payload);
    expect(container.querySelector('img, a')).toBeNull();
    expect(container.textContent).toBe(payload);
  });

  it('a target with angle brackets is not even link syntax: all of it is text', () => {
    const payload = '[x](data:text/html,<script>alert(1)</script>)';
    const { container } = show(payload);
    expect(container.querySelector('a, script')).toBeNull();
    expect(container.textContent).toBe(payload);
  });

  it('a bare non-allow-listed URL is text', () => {
    const { container } = show('see https://evil.example/x and http://ollama.com');
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toBe('see https://evil.example/x and http://ollama.com');
  });
});

describe('MessageText: links', () => {
  it('an allow-listed https link asks main to open it and never navigates the bubble', async () => {
    const { openLink } = show(
      'Модель: [qwen3](https://ollama.com/library/qwen3) або https://platform.claude.com/settings/billing.',
    );
    const link = screen.getByRole('link', { name: 'qwen3' });
    expect(link.getAttribute('href')).toBe('https://ollama.com/library/qwen3');
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    link.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    expect(openLink).toHaveBeenCalledWith('https://ollama.com/library/qwen3');
    await userEvent.setup().click(screen.getByRole('link', { name: 'https://platform.claude.com/settings/billing' }));
    expect(openLink).toHaveBeenLastCalledWith('https://platform.claude.com/settings/billing');
  });

  it('sends the re-serialised URL, not the raw text', async () => {
    const { openLink } = show('[a](https://OLLAMA.com/library/a%20b)');
    await userEvent.setup().click(screen.getByRole('link', { name: 'a' }));
    expect(openLink).toHaveBeenCalledWith('https://ollama.com/library/a%20b');
  });
});

describe('MessageText: code copy', () => {
  it('a stored reply’s code blocks copy by block index', async () => {
    const { copy } = show('a\n```\none\n```\n- step\n  ```sh\n  two\n  ```', { messageId: 9 });
    const buttons = screen.getAllByRole('button', { name: 'Копіювати код' });
    expect(buttons).toHaveLength(2);
    const user = userEvent.setup();
    await user.click(buttons[1] as HTMLElement);
    expect(copy).toHaveBeenCalledWith(9, 1);
    // Text beside the button, announced by the chat log around it (no nested live region); the button keeps its name.
    const feedback = (buttons[1] as HTMLElement).nextElementSibling;
    expect(feedback?.hasAttribute('aria-live')).toBe(false);
    expect(feedback?.textContent).toBe('Скопійовано');
    expect(buttons[1]?.getAttribute('aria-label')).toBe('Копіювати код');
  });

  it('shows «not copied» when main refuses', async () => {
    const { copy } = show('```\nx\n```', { messageId: 9 });
    copy.mockResolvedValueOnce(false);
    await userEvent.setup().click(screen.getByRole('button', { name: 'Копіювати код' }));
    expect((await screen.findAllByText('Не скопійовано')).length).toBeGreaterThan(0);
  });

  it('has no copy button before the reply is stored, nor for an empty block', () => {
    show('```\nx\n```');
    expect(screen.queryByRole('button')).toBeNull();
    cleanup();
    show('```\n```', { messageId: 1 });
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('labels the controls in English too', () => {
    show('```py\nx\n```', { messageId: 1, t: en });
    expect(screen.getByRole('button', { name: 'Copy code' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Code: py' })).toBeTruthy();
  });

  it('a code language is shown as written, never read as an i18n key or variable', () => {
    for (const lang of ['$t(chat.copyCode)', '{{lang}}']) {
      show(`\`\`\`${lang}\nx\n\`\`\``, { messageId: 1, t: en });
      expect(screen.getByRole('region', { name: `Code: ${lang}` })).toBeTruthy();
      cleanup();
    }
  });
});

describe('MessageText: streaming', () => {
  it('renders an unterminated fence as an open code block and grows it in place', () => {
    const fake = fakeActions();
    const props = { messageId: null, streaming: true, actions: fake.actions, t: uk } as const;
    const { container, rerender } = render(<MessageText text={'Причина:\n```bash\nnpm'} {...props} />);
    const pre = container.querySelector('pre');
    expect(pre?.textContent).toBe('npm');
    expect(pre?.querySelector('[aria-hidden="true"]')).not.toBeNull(); // the caret follows the code
    const para = container.querySelector('p');
    rerender(<MessageText text={'Причина:\n```bash\nnpm i\nnpm run'} {...props} />);
    // The same nodes, updated: no remount per delta.
    expect(container.querySelector('pre')).toBe(pre);
    expect(container.querySelector('p')).toBe(para);
    expect(pre?.textContent).toBe('npm i\nnpm run');
    rerender(<MessageText text={'Причина:\n```bash\nnpm i\nnpm run\n```\nГотово'} {...props} />);
    expect(container.querySelector('pre')).toBe(pre);
    expect(pre?.querySelector('[aria-hidden="true"]')).toBeNull();
    expect(container.querySelectorAll('p')[1]?.textContent).toBe('Готово');
  });

  it('shows partial markers as text until they close', () => {
    const fake = fakeActions();
    const props = { messageId: null, streaming: true, actions: fake.actions, t: uk } as const;
    const { container, rerender } = render(<MessageText text="це **важл" {...props} />);
    expect(container.textContent).toBe('це **важл');
    rerender(<MessageText text="це **важливо**" {...props} />);
    expect(screen.getByText('важливо').tagName).toBe('STRONG');
  });
});
