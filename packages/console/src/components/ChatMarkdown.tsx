import React from 'react';
import { parseMarkdown, type MdBlock, type MdInline } from './chat-markdown.js';

function renderInline(nodes: MdInline[], keyPrefix: string): React.ReactNode[] {
  return nodes.map((node, idx) => {
    const key = `${keyPrefix}-${idx}`;
    if (node.type === 'text') return <React.Fragment key={key}>{node.value}</React.Fragment>;
    if (node.type === 'break') return <br key={key} />;
    if (node.type === 'code') {
      return (
        <code key={key} className="px-1 py-0.5 rounded bg-slate-200/80 dark:bg-slate-800 font-mono text-[0.85em]">
          {node.value}
        </code>
      );
    }
    if (node.type === 'strong') return <strong key={key}>{renderInline(node.children, key)}</strong>;
    if (node.type === 'em') return <em key={key}>{renderInline(node.children, key)}</em>;
    return (
      <a
        key={key}
        href={node.href}
        target={node.href.startsWith('http') ? '_blank' : undefined}
        rel={node.href.startsWith('http') ? 'noreferrer noopener' : undefined}
        className="underline text-emerald-700 dark:text-emerald-400"
      >
        {renderInline(node.children, key)}
      </a>
    );
  });
}

function renderBlock(block: MdBlock, idx: number): React.ReactNode {
  const key = `b-${idx}`;
  if (block.type === 'heading') {
    const size = block.level <= 2 ? 'text-base font-bold' : 'text-sm font-semibold';
    const heading = renderInline(block.children, key);
    if (block.level === 1) return <h1 key={key} className={`${size} text-slate-900 dark:text-white`}>{heading}</h1>;
    if (block.level === 2) return <h2 key={key} className={`${size} text-slate-900 dark:text-white`}>{heading}</h2>;
    if (block.level === 3) return <h3 key={key} className={`${size} text-slate-900 dark:text-white`}>{heading}</h3>;
    if (block.level === 4) return <h4 key={key} className={`${size} text-slate-900 dark:text-white`}>{heading}</h4>;
    if (block.level === 5) return <h5 key={key} className={`${size} text-slate-900 dark:text-white`}>{heading}</h5>;
    return <h6 key={key} className={`${size} text-slate-900 dark:text-white`}>{heading}</h6>;
  }
  if (block.type === 'paragraph') {
    return (
      <p key={key} className="whitespace-pre-wrap">
        {renderInline(block.children, key)}
      </p>
    );
  }
  if (block.type === 'list') {
    const List = block.ordered ? 'ol' : 'ul';
    return (
      <List key={key} className={`${block.ordered ? 'list-decimal' : 'list-disc'} pl-5 space-y-1`}>
        {block.items.map((item, itemIdx) => (
          <li key={`${key}-${itemIdx}`}>{renderInline(item, `${key}-${itemIdx}`)}</li>
        ))}
      </List>
    );
  }
  if (block.type === 'code') {
    return (
      <pre key={key} className="overflow-x-auto rounded-lg bg-slate-900 text-slate-100 p-3 text-xs font-mono">
        <code>{block.value}</code>
      </pre>
    );
  }
  if (block.type === 'hr') {
    return <hr key={key} className="border-slate-300 dark:border-slate-700" />;
  }
  return (
    <div key={key} className="overflow-x-auto">
      <table className="min-w-full text-left text-xs border-collapse">
        <thead>
          <tr>
            {block.headers.map((cell, cellIdx) => (
              <th key={`${key}-h-${cellIdx}`} className="border border-slate-300 dark:border-slate-700 px-2 py-1 font-semibold bg-slate-100 dark:bg-slate-800">
                {renderInline(cell, `${key}-h-${cellIdx}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {block.rows.map((row, rowIdx) => (
            <tr key={`${key}-r-${rowIdx}`}>
              {row.map((cell, cellIdx) => (
                <td key={`${key}-r-${rowIdx}-${cellIdx}`} className="border border-slate-300 dark:border-slate-700 px-2 py-1 align-top">
                  {renderInline(cell, `${key}-r-${rowIdx}-${cellIdx}`)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export const ChatMarkdown: React.FC<{ text: string }> = ({ text }) => {
  const blocks = parseMarkdown(text);
  if (blocks.length === 0) return <span className="whitespace-pre-wrap">{text}</span>;
  return <div className="space-y-2 chat-markdown">{blocks.map(renderBlock)}</div>;
};
