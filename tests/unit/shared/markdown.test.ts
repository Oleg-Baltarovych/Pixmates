// M2-22 (plan M2, rules/ui.md): the chat bubble's own Markdown subset. The parser only builds a tree of plain strings
// (React escapes every one); it knows no HTML, no images, and treats a link as syntax (the page and main decide whether
// it opens). Fenced code blocks are numbered in document order: main copies `codeBlocks(text)[block]`, so the page's
// copy button and main's copy agree by construction. An unterminated fence (streaming, or a cut) is an open block.
import { describe, expect, it } from 'vitest';
import { SAY_MAX } from '../../../src/content/ai.ts';
import {
  codeBlocks,
  escapeMarkdown,
  headingOf,
  MD_DEPTH_MAX,
  MD_INPUT_MAX,
  parseMarkdown,
  trimUrlEnd,
  type MdBlock,
  type MdInline,
} from '../../../src/shared/markdown.ts';
import { capSay } from '../../../src/shared/reply.ts';

const text = (value: string): MdInline => ({ kind: 'text', text: value });
const para = (...inlines: MdInline[]): MdBlock => ({ kind: 'paragraph', inlines });
const code = (value: string, index: number, lang: string | null = null, closed = true): MdBlock => ({
  kind: 'code',
  lang,
  text: value,
  index,
  closed,
});

/** Every text a tree shows, in order (what a reader sees as characters). */
function shown(blocks: readonly MdBlock[]): string {
  const inline = (nodes: readonly MdInline[]): string =>
    nodes
      .map((n) =>
        n.kind === 'text' || n.kind === 'code'
          ? n.text
          : n.kind === 'break'
            ? '\n'
            : n.kind === 'link'
              ? `${inline(n.children)}<${n.url}>`
              : inline(n.children),
      )
      .join('');
  return blocks
    .map((b) =>
      b.kind === 'code' ? b.text : b.kind === 'list' ? b.items.map((item) => shown(item)).join('|') : inline(b.inlines),
    )
    .join('¶');
}

/** Whether any node of the tree is a link. */
function hasLink(blocks: readonly MdBlock[]): boolean {
  const inline = (nodes: readonly MdInline[]): boolean =>
    nodes.some((n) => n.kind === 'link' || ((n.kind === 'strong' || n.kind === 'em') && inline(n.children)));
  return blocks.some((b) =>
    b.kind === 'code' ? false : b.kind === 'list' ? b.items.some((item) => hasLink(item)) : inline(b.inlines),
  );
}

describe('parseMarkdown: blocks', () => {
  it('splits paragraphs on blank lines and keeps single line breaks', () => {
    expect(parseMarkdown('one\ntwo\n\n\nthree')).toEqual([
      para(text('one'), { kind: 'break' }, text('two')),
      para(text('three')),
    ]);
  });

  it('reads CRLF like LF and returns nothing for blank text', () => {
    expect(parseMarkdown('a\r\nb')).toEqual([para(text('a'), { kind: 'break' }, text('b'))]);
    expect(parseMarkdown('')).toEqual([]);
    expect(parseMarkdown(' \n\t\n')).toEqual([]);
  });

  it('reads bullet and numbered lists, a blank line between items keeps one list', () => {
    expect(parseMarkdown('- a\n* b\n\n+ c')).toEqual([
      { kind: 'list', ordered: false, start: 1, items: [[para(text('a'))], [para(text('b'))], [para(text('c'))]] },
    ]);
    expect(parseMarkdown('Steps:\n3. x\n4) y')).toEqual([
      para(text('Steps:')),
      { kind: 'list', ordered: true, start: 3, items: [[para(text('x'))], [para(text('y'))]] },
    ]);
  });

  it('keeps indented lines in their item, nests an indented list, ends the list at an unindented line', () => {
    expect(parseMarkdown('1. a\n   more\n   - inner\n2. b\nafter')).toEqual([
      {
        kind: 'list',
        ordered: true,
        start: 1,
        items: [
          [
            para(text('a'), { kind: 'break' }, text('more')),
            { kind: 'list', ordered: false, start: 1, items: [[para(text('inner'))]] },
          ],
          [para(text('b'))],
        ],
      },
      para(text('after')),
    ]);
  });

  it('nests no deeper than MD_DEPTH_MAX: deeper items are text', () => {
    const deep = Array.from({ length: MD_DEPTH_MAX + 3 }, (_, i) => `${'  '.repeat(i)}- l${String(i)}`).join('\n');
    let depth = 0;
    let blocks: readonly MdBlock[] = parseMarkdown(deep);
    for (;;) {
      const list = blocks.find((b) => b.kind === 'list');
      if (list === undefined) break;
      depth += 1;
      blocks = list.items[0] ?? [];
    }
    expect(depth).toBe(MD_DEPTH_MAX);
    expect(shown(parseMarkdown(deep))).toContain(`l${String(MD_DEPTH_MAX + 2)}`);
  });

  it('reads a heading as a heading block (shown as a bold line)', () => {
    expect(parseMarkdown('### Cause\ntext')).toEqual([
      { kind: 'heading', inlines: [text('Cause')] },
      para(text('text')),
    ]);
    expect(parseMarkdown('#hashtag')).toEqual([para(text('#hashtag'))]);
  });
});

describe('parseMarkdown: code fences', () => {
  it('reads backtick and tilde fences with a language label, numbered in order', () => {
    expect(parseMarkdown('a\n```ts title\nconst x = 1;\n\n  y\n```\n~~~\nz\n~~~')).toEqual([
      para(text('a')),
      code('const x = 1;\n\n  y', 0, 'ts'),
      code('z', 1),
    ]);
  });

  it('closes only with the same marker character and at least the opener length', () => {
    expect(parseMarkdown('````\n```\n~~~\n````')).toEqual([code('```\n~~~', 0)]);
  });

  it('keeps Markdown and HTML inside a fence as text', () => {
    expect(parseMarkdown('```html\n<script>alert(1)</script>\n**no**\n```')).toEqual([
      code('<script>alert(1)</script>\n**no**', 0, 'html'),
    ]);
  });

  it('reads an unterminated fence (streaming, a cut) as an open block to the end', () => {
    expect(parseMarkdown('Run:\n```bash\nnpm i')).toEqual([para(text('Run:')), code('npm i', 0, 'bash', false)]);
    expect(parseMarkdown('```')).toEqual([code('', 0, null, false)]);
  });

  it('is not a fence when a backtick opener has a backtick in its info (inline code) or is indented 4', () => {
    expect(parseMarkdown('```a` b```')).toEqual([para({ kind: 'code', text: 'a` b' })]);
    expect(parseMarkdown('    ```\n    x')).toEqual([para(text('```'), { kind: 'break' }, text('x'))]);
  });

  it('strips the opener indent from the content and caps the language label', () => {
    expect(parseMarkdown('  ```\n    a\n  b\n  ```')).toEqual([code('  a\nb', 0)]);
    const [block] = parseMarkdown(`\`\`\`${'x'.repeat(100)}\ny\n\`\`\``);
    expect(block?.kind === 'code' ? block.lang?.length : undefined).toBeLessThanOrEqual(24);
  });

  it('keeps a fence in a list item open across unindented lines until it closes (a cut closer)', () => {
    const tree = parseMarkdown('1. Run:\n   ```sh\n   a\nb\n```\n2. Done');
    expect(tree).toEqual([
      {
        kind: 'list',
        ordered: true,
        start: 1,
        items: [[para(text('Run:')), code('a\nb', 0, 'sh')], [para(text('Done'))]],
      },
    ]);
  });

  it('numbers fences inside lists in document order', () => {
    expect(codeBlocks('```\na\n```\n- x\n  ```\n  b\n  ```\n\n```\nc')).toEqual(['a', 'b', 'c']);
  });

  it("closes the fence capSay cut: the page shows one block and main's copy is its text", () => {
    const long = `Why:\n\`\`\`js\n${'x = 1;\n'.repeat(SAY_MAX)}`;
    const capped = capSay(long);
    const tree = parseMarkdown(capped);
    expect(tree.filter((b) => b.kind === 'code')).toHaveLength(1);
    expect(tree.at(-1)).toMatchObject({ kind: 'code', closed: true, lang: 'js' });
    expect(codeBlocks(capped)).toHaveLength(1);
  });
});

describe('parseMarkdown: inline', () => {
  it('reads bold, italic and inline code, nested', () => {
    expect(parseMarkdown('**bold *it* `c`** and *it*')).toEqual([
      para(
        {
          kind: 'strong',
          children: [text('bold '), { kind: 'em', children: [text('it')] }, text(' '), { kind: 'code', text: 'c' }],
        },
        text(' and '),
        { kind: 'em', children: [text('it')] },
      ),
    ]);
  });

  it('leaves unbalanced or spaced markers as text', () => {
    for (const raw of ['**open', 'a ** b ** c', '2 * 3 * 4', '*', '**', '`open', '``a`', '***']) {
      expect(shown(parseMarkdown(raw))).toBe(raw);
    }
  });

  it('reads an inline code span literally, with the same backtick run closing it', () => {
    expect(parseMarkdown('``a ` *b*``')).toEqual([para({ kind: 'code', text: 'a ` *b*' })]);
    expect(parseMarkdown('` x `')).toEqual([para({ kind: 'code', text: 'x' })]);
  });

  it('honours backslash escapes of punctuation only', () => {
    expect(shown(parseMarkdown(String.raw`\*not\* \a \\`))).toBe('*not* \\a \\');
  });

  it('reads [label](url) links and bare https URLs as link nodes (the page decides whether they open)', () => {
    expect(parseMarkdown('see [the **docs**](https://ollama.com/library) or https://platform.claude.com/x.')).toEqual([
      para(
        text('see '),
        {
          kind: 'link',
          url: 'https://ollama.com/library',
          children: [text('the '), { kind: 'strong', children: [text('docs')] }],
        },
        text(' or '),
        { kind: 'link', url: 'https://platform.claude.com/x', children: [text('https://platform.claude.com/x')] },
        text('.'),
      ),
    ]);
  });

  it('does not nest a link in a link label, nor autolink inside code', () => {
    const tree = parseMarkdown('[a https://ollama.com b](https://ollama.com) `https://ollama.com`');
    expect(tree).toEqual([
      para({ kind: 'link', url: 'https://ollama.com', children: [text('a https://ollama.com b')] }, text(' '), {
        kind: 'code',
        text: 'https://ollama.com',
      }),
    ]);
  });

  it('never makes an image: ![alt](src) stays text', () => {
    const raw = '![x](https://ollama.com/a.png) ![y](data:image/png;base64,AAAA)';
    const tree = parseMarkdown(raw);
    expect(hasLink(tree)).toBe(false);
    expect(shown(tree)).toBe(raw);
  });
});

describe('parseMarkdown: hostile text stays text', () => {
  it.each([
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<a href="javascript:alert(1)">x</a>',
    '<iframe src="https://evil.example"></iframe>',
    '&lt;b&gt; &#60;script&#62; &amp;',
    '<b>**not closed</b>',
    '<style>*{display:none}</style>',
  ])('%s', (raw) => {
    const tree = parseMarkdown(raw);
    expect(hasLink(tree)).toBe(false);
    expect(shown(tree).replace(/\n/g, '')).toBe(raw);
  });

  it('keeps hostile link targets as link nodes for the page to refuse, labels as text', () => {
    for (const url of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:x',
      'file:///C:/x',
    ]) {
      const tree = parseMarkdown(`[x](${url})`);
      const node = tree[0]?.kind === 'paragraph' ? tree[0].inlines[0] : undefined;
      if (node?.kind === 'link') expect(node.children).toEqual([text('x')]);
      else expect(shown(tree)).toBe(`[x](${url})`);
    }
  });

  it('does not autolink anything but https', () => {
    expect(hasLink(parseMarkdown('http://ollama.com javascript:alert(1) data:text/html,x ftp://a'))).toBe(false);
  });

  it('survives deep and unbalanced nesting in bounded time', () => {
    const raw = `${'**['.repeat(400)}x${'*'.repeat(500)}${'`'.repeat(300)}`;
    const started = performance.now();
    const tree = parseMarkdown(raw);
    expect(performance.now() - started).toBeLessThan(500);
    expect(shown(tree).length).toBeGreaterThan(0);
  });

  it('reads at most MD_INPUT_MAX (= SAY_MAX) characters: the tail is not parsed', () => {
    expect(MD_INPUT_MAX).toBe(SAY_MAX);
    expect(shown(parseMarkdown('a'.repeat(MD_INPUT_MAX + 500)))).toBe('a'.repeat(MD_INPUT_MAX));
    // A block past the bound does not exist for the page nor for main's copy.
    expect(codeBlocks(`${'a'.repeat(MD_INPUT_MAX)}\n\`\`\`\nsecret\n\`\`\``)).toEqual([]);
  });

  it('finishes pathological 100 KB input fast, with bounded output', () => {
    const size = 100_000;
    const ladder = Array.from({ length: 450 }, (_, i) => '`'.repeat(i + 1)).join('a');
    const cases = [
      '*a '.repeat(size / 3),
      '['.repeat(size),
      '**'.repeat(size / 2),
      ladder,
      `- a${'\n'.repeat(size)}b`,
      `- a${'\n\n- b'.repeat(size / 5)}`,
      '[a]('.repeat(size / 4),
      'https://a'.repeat(size / 9),
    ];
    for (const raw of cases) {
      const started = performance.now();
      const tree = parseMarkdown(raw);
      expect(performance.now() - started).toBeLessThan(200);
      // Link targets aside (`shown` appends them), nothing past the bound is shown.
      expect(shown(tree).replace(/<[^>]*>/g, '').length).toBeLessThanOrEqual(MD_INPUT_MAX);
    }
  });
});

/** Every string of `alphabet` symbols up to `maxLength` long (the empty one included). */
function* strings(alphabet: readonly string[], maxLength: number): Generator<string> {
  let layer = [''];
  yield '';
  for (let length = 1; length <= maxLength; length += 1) {
    const next: string[] = [];
    for (const prefix of layer) for (const symbol of alphabet) next.push(prefix + symbol);
    yield* next;
    layer = next;
  }
}

/** Milliseconds `run` takes. */
function timed(run: () => void): number {
  const started = performance.now();
  run();
  return performance.now() - started;
}

describe('linear heading and URL-end scans (M4-08 security review: no super-linear regex)', () => {
  // The M4-07 patterns, kept here as the reference: the rewrites must agree with them on every short input.
  const OLD_HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
  const OLD_TRAILING = /[.,;:!?*_~]+$/;
  const LONG = 100_000;

  it('headingOf agrees with the old pattern on every short line (spaces, tabs, hashes, text, line terminators)', () => {
    for (const line of strings([' ', '\t', '#', 'a', '\r'], 7)) {
      expect(headingOf(line), JSON.stringify(line)).toBe(OLD_HEADING.exec(line)?.[2]);
    }
    for (const line of ['####### a', '    # a', '   # a', '# a\u2028b', '# a \\#', '#\u00a0a', '# x #b ## ']) {
      expect(headingOf(line), JSON.stringify(line)).toBe(OLD_HEADING.exec(line)?.[2]);
    }
  });

  it('trimUrlEnd agrees with the old pattern on every short string', () => {
    for (const url of strings(['.', ',', '*', '~', 'a', '/', '?'], 6)) {
      expect(trimUrlEnd(url), JSON.stringify(url)).toBe(url.replace(OLD_TRAILING, ''));
    }
  });

  it.each([
    ['a heading of 100k spaces then text', `# a${' '.repeat(LONG)}x`],
    ['a heading of 100k spaces then a line terminator', `# ${' '.repeat(LONG)}\u2028`],
    ['a heading of 100k closing hashes', `# a${' #'.repeat(LONG / 2)}`],
  ])('%s is read in < 50 ms', (_, line) => {
    expect(timed(() => headingOf(line))).toBeLessThan(50);
  });

  it('a URL of 100k dots then a letter is trimmed in < 50 ms', () => {
    const url = `https://a${'.'.repeat(LONG)}x`;
    let trimmed = '';
    expect(
      timed(() => {
        trimmed = trimUrlEnd(url);
      }),
    ).toBeLessThan(50);
    expect(trimmed).toBe(url);
    expect(trimUrlEnd(`https://a${'.'.repeat(LONG)}`)).toBe('https://a');
  });
});

describe('escapeMarkdown (M4-15 ai review: CI names in a template reply)', () => {
  it('every ASCII punctuation character reads back literally, on one line, as one text node', () => {
    const punct = Array.from({ length: 0x7f - 0x21 }, (_, i) => String.fromCharCode(0x21 + i))
      .filter((ch) => /[^\p{L}\p{N}]/u.test(ch))
      .join('');
    for (const raw of [
      punct,
      '**b** _i_ `c` [l](https://x.example) https://y.example ![i](s)',
      'a\n# h\r\n- l\u2028b',
    ]) {
      const blocks = parseMarkdown(`job «${escapeMarkdown(raw)}» failed`);
      expect(blocks).toHaveLength(1);
      const inlines = blocks[0]?.kind === 'paragraph' ? blocks[0].inlines : [];
      expect(inlines).toEqual([{ kind: 'text', text: `job «${raw.replace(/[\n\r\u2028\u2029]+/gu, ' ')}» failed` }]);
    }
  });

  it('is linear on a long run', () => {
    const start = performance.now();
    escapeMarkdown('*'.repeat(100_000));
    expect(performance.now() - start).toBeLessThan(50);
  });
});
