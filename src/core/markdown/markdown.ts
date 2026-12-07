/**
 * Small markdown parser for flight summaries: headings, paragraphs, lists
 * (nested, numbered, task), quotes, fenced code, tables, rules, and bold,
 * italic, strikethrough, code and links inline. It produces a tree the
 * renderer turns into elements, so raw HTML in a summary (packs come from
 * other people) is only ever shown as text.
 */
export type Inline =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'br' }
  | { type: 'strong' | 'em' | 'del'; children: Inline[] }
  | { type: 'link'; href: string; children: Inline[] };

export type Align = 'left' | 'center' | 'right' | null;
export interface ListItem { checked: boolean | null; children: Block[] }
export type Block =
  | { type: 'heading'; level: number; children: Inline[] }
  | { type: 'paragraph'; children: Inline[] }
  | { type: 'list'; ordered: boolean; start: number; items: ListItem[] }
  | { type: 'quote'; children: Block[] }
  | { type: 'code'; text: string }
  | { type: 'table'; align: Align[]; head: Inline[][]; rows: Inline[][][] }
  | { type: 'rule' };

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const QUOTE = /^\s{0,3}>\s?/;
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+|$)/;
const TABLE_SEP = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** Only web and mail links are followed; anything else stays plain text. */
export const safeHref = (href: string): boolean => /^(https?:\/\/|mailto:)/i.test(href);

// ---------------------------------------------------------------- inline

const INLINE = new RegExp([
  /\\([\\`*_{}[\]()#+\-.!>~|])/.source,                    // 1 escape
  /(`+)([\s\S]*?[^`])\2(?!`)/.source,                      // 2,3 code
  /!?\[((?:[^[\]]|\[[^\]]*\])*)\]\(\s*<?([^\s)>]*)>?(?:\s+"[^"]*")?\s*\)/.source, // 4,5 link or image
  /<((?:https?:\/\/|mailto:)[^\s<>]+)>/.source,            // 6 <url>
  /\b(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"*_~])/.source,  // 7 bare url
  /\*\*(?=\S)([\s\S]*?\S)\*\*/.source,                     // 8 bold
  /(?<![A-Za-z0-9])__(?=\S)([\s\S]*?\S)__(?![A-Za-z0-9])/.source, // 9 bold
  /~~(?=\S)([\s\S]*?\S)~~/.source,                         // 10 strike
  /\*(?=[^\s*])([\s\S]*?[^\s*])\*/.source,                 // 11 italic
  /(?<![A-Za-z0-9])_(?=[^\s_])([\s\S]*?[^\s_])_(?![A-Za-z0-9])/.source, // 12 italic (not in snake_case)
  /( {2,}|\\)\n/.source,                                   // 13 hard break
].join('|'), 'g');

export function parseInline(src: string): Inline[] {
  const out: Inline[] = [];
  const text = (t: string) => {
    if (!t) return;
    const last = out[out.length - 1];
    if (last?.type === 'text') last.text += t; else out.push({ type: 'text', text: t });
  };
  const re = new RegExp(INLINE.source, 'g');
  let done = 0;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    text(src.slice(done, m.index));
    done = re.lastIndex;
    if (m[1] !== undefined) text(m[1]);
    else if (m[3] !== undefined) out.push({ type: 'code', text: m[3].replace(/\n/g, ' ').replace(/^ ([\s\S]*) $/, '$1') });
    else if (m[5] !== undefined) {
      const children = parseInline(m[4] || m[5]);
      if (safeHref(m[5])) out.push({ type: 'link', href: m[5], children });
      else for (const c of children) if (c.type === 'text') text(c.text); else out.push(c);
    } else if (m[6] !== undefined) out.push({ type: 'link', href: m[6], children: [{ type: 'text', text: m[6] }] });
    else if (m[7] !== undefined) out.push({ type: 'link', href: m[7], children: [{ type: 'text', text: m[7] }] });
    else if (m[8] !== undefined || m[9] !== undefined) out.push({ type: 'strong', children: parseInline(m[8] ?? m[9]!) });
    else if (m[10] !== undefined) out.push({ type: 'del', children: parseInline(m[10]) });
    else if (m[11] !== undefined || m[12] !== undefined) out.push({ type: 'em', children: parseInline(m[11] ?? m[12]!) });
    else out.push({ type: 'br' });
  }
  text(src.slice(done));
  return out;
}

// ---------------------------------------------------------------- blocks

const cells = (line: string): string[] =>
  line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));

const startsTable = (lines: string[], i: number): boolean =>
  lines[i]!.includes('|') && i + 1 < lines.length && lines[i + 1]!.includes('-') && TABLE_SEP.test(lines[i + 1]!)
  && cells(lines[i]!).length === cells(lines[i + 1]!).length;

const startsBlock = (lines: string[], i: number): boolean => {
  const l = lines[i]!;
  return FENCE.test(l) || HEADING.test(l) || RULE.test(l) || QUOTE.test(l) || ITEM.test(l) || startsTable(lines, i);
};

function parseBlocks(lines: string[], depth: number): Block[] {
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) { i++; continue; }
    // Pathologically deep nesting is shown as text.
    if (depth > 8) { out.push({ type: 'paragraph', children: [{ type: 'text', text: lines.slice(i).join('\n') }] }); break; }

    const fence = FENCE.exec(line);
    if (fence) {
      const mark = fence[1]!;
      const body: string[] = [];
      for (i++; i < lines.length; i++) {
        const end = FENCE.exec(lines[i]!);
        if (end && end[1]![0] === mark[0] && end[1]!.length >= mark.length && lines[i]!.trim() === end[1]) { i++; break; }
        body.push(lines[i]!);
      }
      out.push({ type: 'code', text: body.join('\n') });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) { out.push({ type: 'heading', level: heading[1]!.length, children: parseInline(heading[2]!) }); i++; continue; }
    if (RULE.test(line)) { out.push({ type: 'rule' }); i++; continue; }
    if (QUOTE.test(line)) {
      const body: string[] = [];
      for (; i < lines.length && (QUOTE.test(lines[i]!) || (lines[i]!.trim() && !startsBlock(lines, i))); i++) body.push(lines[i]!.replace(QUOTE, ''));
      out.push({ type: 'quote', children: parseBlocks(body, depth + 1) });
      continue;
    }
    if (startsTable(lines, i)) {
      const head = cells(line);
      const align = cells(lines[i + 1]!).map((c): Align => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : null));
      const rows: Inline[][][] = [];
      for (i += 2; i < lines.length && lines[i]!.trim() && lines[i]!.includes('|'); i++) {
        const row = cells(lines[i]!);
        rows.push(head.map((_h, k) => parseInline(row[k] ?? '')));
      }
      out.push({ type: 'table', align, head: head.map(parseInline), rows });
      continue;
    }
    const first = ITEM.exec(line);
    if (first) {
      const indent = first[1]!.length;
      const ordered = /\d/.test(first[2]!);
      const items: ListItem[] = [];
      while (i < lines.length) {
        const m = ITEM.exec(lines[i]!);
        if (!m || m[1]!.length < indent || m[1]!.length > indent + 1 || /\d/.test(m[2]!) !== ordered || RULE.test(lines[i]!)) break;
        const pad = m[0].length;
        const body = [lines[i]!.slice(pad)];
        // Following lines belong to the item while indented past its marker.
        for (i++; i < lines.length; i++) {
          const l = lines[i]!;
          const spaces = l.length - l.trimStart().length;
          if (!l.trim()) {
            const next = lines.slice(i + 1).find((x) => x.trim());
            if (next === undefined || next.length - next.trimStart().length <= indent + 1) break;
            body.push('');
          } else if (spaces > indent + 1) body.push(l.slice(Math.min(spaces, pad)));
          else if (!startsBlock(lines, i) && body[body.length - 1] !== '') body.push(l); // lazy continuation
          else break;
        }
        const task = /^\[([ xX])\](\s+|$)/.exec(body[0]!);
        if (task) body[0] = body[0]!.slice(task[0].length);
        items.push({ checked: task ? task[1] !== ' ' : null, children: parseBlocks(body, depth + 1) });
        // Blank lines between items keep one list.
        let k = i;
        while (k < lines.length && !lines[k]!.trim()) k++;
        const after = k < lines.length ? ITEM.exec(lines[k]!) : null;
        if (after && after[1]!.length >= indent && after[1]!.length <= indent + 1 && /\d/.test(after[2]!) === ordered) i = k;
      }
      out.push({ type: 'list', ordered, start: ordered ? parseInt(first[2]!, 10) : 1, items });
      continue;
    }
    const para = [line];
    for (i++; i < lines.length && lines[i]!.trim() && !startsBlock(lines, i); i++) para.push(lines[i]!);
    out.push({ type: 'paragraph', children: parseInline(para.map((l) => l.trimStart()).join('\n').trimEnd()) });
  }
  return out;
}

export function parseMarkdown(src: string): Block[] {
  return parseBlocks(src.replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n'), 0);
}
