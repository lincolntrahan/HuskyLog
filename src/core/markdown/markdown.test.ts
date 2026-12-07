import { describe, expect, it } from 'vitest';
import { parseInline, parseMarkdown, type Block, type Inline } from './markdown';

/** Compact view of a tree: tags with their contents. */
const inline = (n: Inline[]): string => n.map((x) =>
  x.type === 'text' ? x.text : x.type === 'code' ? `<code>${x.text}</code>` : x.type === 'br' ? '<br>'
    : x.type === 'link' ? `<a ${x.href}>${inline(x.children)}</a>` : `<${x.type}>${inline(x.children)}</${x.type}>`).join('');
const block = (b: Block[]): string => b.map((x) => {
  switch (x.type) {
    case 'heading': return `h${x.level}(${inline(x.children)})`;
    case 'paragraph': return `p(${inline(x.children)})`;
    case 'list': return `${x.ordered ? `ol${x.start}` : 'ul'}[${x.items.map((i) => `${i.checked === null ? '' : i.checked ? '[x]' : '[ ]'}${block(i.children)}`).join(',')}]`;
    case 'quote': return `quote(${block(x.children)})`;
    case 'code': return `pre(${x.text})`;
    case 'table': return `table(${x.head.map(inline).join('|')};${x.rows.map((r) => r.map(inline).join('|')).join(';')})`;
    case 'rule': return 'hr';
  }
}).join(' ');
const md = (s: string) => block(parseMarkdown(s));

describe('markdown', () => {
  it('parses headings, paragraphs, rules and inline styles', () => {
    expect(md('# Flight 3 #\n\nWent **well**, *mostly*.\nSecond ~~bad~~ line\n\n---')).toBe('h1(Flight 3) p(Went <strong>well</strong>, <em>mostly</em>.\nSecond <del>bad</del> line) hr');
    expect(inline(parseInline('`a*b*` and \\*not\\* italic'))).toBe('<code>a*b*</code> and *not* italic');
    expect(inline(parseInline('BATT_CAPACITY_MAH and __bold__'))).toBe('BATT_CAPACITY_MAH and <strong>bold</strong>');
    expect(inline(parseInline('one  \ntwo'))).toBe('one<br>two');
  });
  it('parses lists, nested and task items', () => {
    expect(md('- a\n- b\n  - c\n- [x] done\n- [ ] todo')).toBe('ul[p(a),p(b) ul[p(c)],[x]p(done),[ ]p(todo)]');
    expect(md('3. x\n4. y\n\n5. z\n\nafter')).toBe('ol3[p(x),p(y),p(z)] p(after)');
    expect(md('Notes:\n- one')).toBe('p(Notes:) ul[p(one)]');
  });
  it('parses quotes, code fences and tables', () => {
    expect(md('> wind 5 m/s\n> gusty')).toBe('quote(p(wind 5 m/s\ngusty))');
    expect(md('```\n# not a heading\n```')).toBe('pre(# not a heading)');
    expect(md('| Item | Value |\n|---|:--:|\n| V | **22.1** |\n| A \\| B |')).toBe('table(Item|Value;V|<strong>22.1</strong>;A | B|)');
  });
  it('only links web and mail addresses, and keeps HTML as text', () => {
    expect(inline(parseInline('[log](https://example.com/a) see http://x.org.'))).toBe('<a https://example.com/a>log</a> see <a http://x.org>http://x.org</a>.');
    expect(inline(parseInline('[x](javascript:alert) [y](file:///c)'))).toBe('x y');
    expect(md('<img src=x onerror=alert(1)>')).toBe('p(<img src=x onerror=alert(1)>)');
  });
  it('finishes on awkward input', () => {
    expect(() => parseMarkdown(`${'> '.repeat(500)}deep`)).not.toThrow();
    expect(() => parseMarkdown('```\nunclosed\n- *a **b\n|\n|-')).not.toThrow();
    expect(parseMarkdown('')).toEqual([]);
  });
});
