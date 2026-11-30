import { useState } from 'react';
import type { ReactNode } from 'react';

export function CopyText({ text, label, className, title }: { text: string; label: ReactNode; className?: string; title?: string }) {
  const [status, setStatus] = useState('');
  return <>
    <button type="button" className={className} title={title} onClick={async () => {
      try {
        await navigator.clipboard.writeText(text);
        setStatus('已复制');
      } catch {
        setStatus('复制失败');
      }
    }}>{label}</button>
    {status && <span className="md-copy-status" role="status">{status}</span>}
  </>;
}

const fileReference = /^(?:[a-z]:[\\/]|\/[a-z]:\/|file:\/\/)/i;

function safeLink(href: string) {
  if (!href || /[\\\s\u0000-\u001f\u007f-\u009f]/.test(href) || href.startsWith('//')) return false;
  if (/^(?:\/(?!\/)|\.\.?\/|#)/.test(href)) return true;
  if (!href.includes(':')) return true;
  try { return /^https?:\/\//i.test(href) && !!new URL(href).hostname; }
  catch { return false; }
}

function inline(text: string, links = true): ReactNode[] {
  return text.split(/(\x60[^\x60\r\n]+\x60|\[[^\]\r\n]+\]\((?:<[^<>\r\n]+>|(?:[^\s()<>]|\([^\s()<>]*\))+)\)|\*\*[^*]+\*\*|__[^_]+__|\*[^*]+\*|(?<![\p{L}\p{N}])_[^_]+_(?![\p{L}\p{N}]))/gu).map((part, i) => {
    if (i % 2 === 0) return part;
    if (part.startsWith('`')) return <code key={i}>{part.slice(1, -1)}</code>;
    const link = /^\[([^\]]+)\]\((.+)\)$/.exec(part);
    if (link) {
      if (!links) return part;
      const destination = link[2].startsWith('<') ? link[2].slice(1, -1) : link[2];
      const label = inline(link[1], false);
      if (fileReference.test(destination)) return <CopyText key={i} className="md-file-ref" text={destination} title={destination} label={label} />;
      return safeLink(destination) ? <a key={i} href={destination}>{label}</a> : part;
    }
    if (part.startsWith('**') || part.startsWith('__')) return <strong key={i}>{inline(part.slice(2, -2), links)}</strong>;
    return <em key={i}>{inline(part.slice(1, -1), links)}</em>;
  });
}

function tableCells(line: string) {
  const row = line.trim();
  const cells: string[] = [];
  let cell = '';
  for (let i = Number(row.startsWith('|')); i < row.length; i++) {
    if (row[i] === '\\' && row[i + 1] === '|') {
      cell += '|';
      i++;
    } else if (row[i] === '|') {
      cells.push(cell.trim());
      cell = '';
      if (i === row.length - 1) return cells;
    } else cell += row[i];
  }
  cells.push(cell.trim());
  return cells;
}

function tableHeader(header: string, separator = '') {
  if (!header.includes('|') || !/^\s*\|?[\s:-]+(?:\|[\s:-]+)*\|?\s*$/.test(separator)) return;
  const cells = tableCells(header);
  const markers = tableCells(separator);
  if (cells.length !== markers.length || !markers.every(cell => /^:?-+:?$/.test(cell))) return;
  const alignments = markers.map(cell => cell.endsWith(':') ? (cell.startsWith(':') ? 'center' : 'right') : cell.startsWith(':') ? 'left' : undefined);
  return { cells, alignments };
}

export function Markdown({ text, className, copyCode = false }: { text: string; className?: string; copyCode?: boolean }) {
  const blocks: ReactNode[] = [];
  const lines = text.split(/\r\n|\n|\r/);
  const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/;
  const fence = /^ {0,3}(\x60{3,}|~{3,})([^\r\n]*)$/;
  const bullet = /^\s*[-+*]\s+/;
  const numbered = /^\s*\d+[.)]\s+/;
  const quote = /^ {0,3}> ?/;
  const rule = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
  const special = [heading, fence, bullet, numbered, quote, rule];
  let index = 0;
  const take = (match: (line: string) => boolean) => {
    const group = [];
    while (index < lines.length && match(lines[index])) group.push(lines[index++]);
    return group;
  };
  while (index < lines.length) {
    const key = index;
    const line = lines[index];
    const h = heading.exec(line);
    const f = fence.exec(line);
    if (!line.trim()) index++;
    else if (h) {
      index++;
      const Tag = (['h2', 'h3', 'h4', 'h5', 'h6', 'h6'] as const)[h[1].length - 1];
      blocks.push(<Tag key={key}>{inline(h[2].replace(/[ \t]+#+$/, ''))}</Tag>);
    } else if (f) {
      index++;
      const [marker, language] = f.slice(1);
      const close = new RegExp('^ {0,3}' + marker[0] + '{' + marker.length + ',}\\s*$');
      const content = take(row => !close.test(row)).join('\n');
      if (index < lines.length) index++;
      const code = <pre><code>{content}</code></pre>;
      blocks.push(copyCode ? <div className="md-code" key={key}>
        <div className="md-code-bar"><span>{language.trim().split(/\s+/)[0]}</span>
          <CopyText className="wb-link" text={content} label="复制代码" />
        </div>{code}
      </div> : <pre key={key}><code>{content}</code></pre>);
    } else if (rule.test(line)) {
      index++;
      blocks.push(<hr key={key} />);
    } else if (bullet.test(line) || numbered.test(line)) {
      const ordered = numbered.test(line);
      const Tag = ordered ? 'ol' : 'ul';
      const marker = ordered ? numbered : bullet;
      blocks.push(<Tag key={key}>{take(row => marker.test(row) && !rule.test(row)).map((row, i) =>
        <li key={i}>{inline(row.replace(marker, ''))}</li>)}</Tag>);
    } else if (quote.test(line)) {
      blocks.push(<blockquote key={key}>{inline(take(row => quote.test(row)).map(row => row.replace(quote, '')).join('\n'))}</blockquote>);
    } else {
      const table = tableHeader(line, lines[index + 1]);
      if (table) {
        index += 2;
        const rows = take(row => !!row.trim() && !special.some(pattern => pattern.test(row)) && !tableHeader(row, lines[index + 1]));
        blocks.push(<div className="md-table-wrap" key={key}><table>
          <thead><tr>{table.cells.map((cell, i) => <th key={i} scope="col" style={{ textAlign: table.alignments[i] }}>{inline(cell)}</th>)}</tr></thead>
          <tbody>{rows.map((row, i) => {
            const cells = tableCells(row);
            return <tr key={i}>{table.cells.map((_, column) =>
              <td key={column} style={{ textAlign: table.alignments[column] }}>{inline(cells[column] ?? '')}</td>)}</tr>;
          })}</tbody>
        </table></div>);
      } else {
        index++;
        const rest = take(row => !!row.trim() && !special.some(pattern => pattern.test(row)) && !tableHeader(row, lines[index + 1]));
        blocks.push(<p key={key}>{inline([line, ...rest].join('\n'))}</p>);
      }
    }
  }
  return <article className={className}>{blocks}</article>;
}
