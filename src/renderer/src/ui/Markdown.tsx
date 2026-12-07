import { createElement, Fragment, type ReactNode } from 'react';
import { parseMarkdown, type Block, type Inline } from '@core/markdown/markdown';

const inline = (nodes: Inline[]): ReactNode => nodes.map((n, i) => {
  switch (n.type) {
    case 'text': return <Fragment key={i}>{n.text}</Fragment>;
    case 'code': return <code key={i}>{n.text}</code>;
    case 'br': return <br key={i} />;
    // Opens in the system browser (the main process never lets the app navigate).
    case 'link': return <a key={i} href={n.href} target="_blank" rel="noreferrer" title={n.href}>{inline(n.children)}</a>;
    default: return createElement(n.type, { key: i }, inline(n.children));
  }
});

/** A list item's lone paragraph shows without paragraph spacing. */
const itemBody = (children: Block[]): ReactNode =>
  children.map((b, i) => (i === 0 && b.type === 'paragraph' ? <span key={i}>{inline(b.children)}</span> : block(b, i)));

function block(b: Block, key: number): ReactNode {
  switch (b.type) {
    case 'heading': return createElement(`h${b.level}`, { key }, inline(b.children));
    case 'paragraph': return <p key={key}>{inline(b.children)}</p>;
    case 'rule': return <hr key={key} />;
    case 'code': return <pre key={key}><code>{b.text}</code></pre>;
    case 'quote': return <blockquote key={key}>{b.children.map(block)}</blockquote>;
    case 'list': return createElement(b.ordered ? 'ol' : 'ul', { key, ...(b.ordered && b.start !== 1 ? { start: b.start } : {}) },
      b.items.map((it, i) => (it.checked === null
        ? <li key={i}>{itemBody(it.children)}</li>
        : <li key={i} className="task"><input type="checkbox" checked={it.checked} disabled readOnly /><div>{itemBody(it.children)}</div></li>)));
    case 'table': return (
      <table key={key}>
        <thead><tr>{b.head.map((c, i) => <th key={i} style={{ textAlign: b.align[i] ?? 'left' }}>{inline(c)}</th>)}</tr></thead>
        <tbody>{b.rows.map((r, k) => <tr key={k}>{r.map((c, i) => <td key={i} style={{ textAlign: b.align[i] ?? 'left' }}>{inline(c)}</td>)}</tr>)}</tbody>
      </table>
    );
  }
}

export function Markdown({ text }: { text: string }) {
  return <div className="markdown">{parseMarkdown(text).map(block)}</div>;
}
