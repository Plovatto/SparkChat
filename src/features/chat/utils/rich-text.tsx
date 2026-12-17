import type { ReactNode } from 'react';
import type { RoomParticipant } from '@lib/socket';
import { splitTextBlocks, type ListItem, type TextBlock } from './text-blocks';

const INLINE_TOKEN_PATTERN =
  /(https?:\/\/[^\s<>"']{1,2048})|`([^`\n]+)`|\*\*\*(?=[^\s*])([^\n]{0,2000}?\S)\*\*\*(?!\*)|\*\*(?=[^\s*])([^\n]{0,2000}?\S)\*\*(?!\*)|~~(?=[^\s~])([^\n]{0,2000}?\S)~~(?!~)|\*(?=[^\s*])((?:\*\*[^*\n]+\*\*|[^*\n])+)\*(?!\*)|_(?=[^\s_])([^_\n]+)_(?!_)/giu;
const MENTION_TOKEN_PATTERN = /(@[\p{L}\p{N}_]+)/gu;
const TRAILING_URL_PUNCTUATION = /[)\].,!?*~]+$/;
const BIDI_CONTROL_PATTERN = /[\u202A-\u202E\u2066-\u2069]/g;
const READABLE_PATTERN = /[\p{L}\p{N}\p{Extended_Pictographic}]/u;
const WORD_CHARACTER_PATTERN = /[\p{L}\p{N}]/u;
const ITALIC_OPENING_PATTERN = /^$|[\s([{"'“‘>–—-]/;
const ITALIC_CLOSING_PATTERN = /^$|[\s)\]}"'”’.,!?;:…–—-]/;
const MAX_INLINE_DEPTH = 4;
const LIST_INDENT_EM = 1.1;

interface InlineContext {
  nicknames: Set<string>;
  accentColor: string;
}

function renderMentions(text: string, { nicknames, accentColor }: InlineContext, keyPrefix: string): ReactNode[] {
  if (nicknames.size === 0 || !text.includes('@')) {
    return [text];
  }
  return text.split(MENTION_TOKEN_PATTERN).map((part, index) =>
    part.startsWith('@') && nicknames.has(part.slice(1).toLowerCase()) ? (
      <span key={`${keyPrefix}-m${index}`} className="sc-mention" style={{ color: accentColor }}>
        {part}
      </span>
    ) : (
      part
    ),
  );
}

function renderLink(part: string, key: string): ReactNode[] {
  const trailing = part.match(TRAILING_URL_PUNCTUATION)?.[0] ?? '';
  const url = trailing ? part.slice(0, -trailing.length) : part;
  const link = (
    <a key={key} href={url} target="_blank" rel="noopener noreferrer" className="sc-message-link" onClick={(event) => event.stopPropagation()}>
      {url}
    </a>
  );
  return trailing ? [link, trailing] : [link];
}

function isFormatting(text: string, start: number, end: number, content: string, isItalic: boolean): boolean {
  const before = text.charAt(start - 1);
  const after = text.charAt(end);
  if (!READABLE_PATTERN.test(content) || /\s$/.test(content) || before === text.charAt(start)) {
    return false;
  }
  return isItalic ? ITALIC_OPENING_PATTERN.test(before) && ITALIC_CLOSING_PATTERN.test(after) : !(WORD_CHARACTER_PATTERN.test(before) && WORD_CHARACTER_PATTERN.test(after));
}

function renderInline(text: string, context: InlineContext, keyPrefix: string, depth = 0): ReactNode[] {
  if (depth > MAX_INLINE_DEPTH) {
    return [text];
  }
  const nodes: ReactNode[] = [];
  let plainStart = 0;

  const pattern = new RegExp(INLINE_TOKEN_PATTERN);
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    const [token, url, code, boldItalic, bold, strike, starItalic, underscoreItalic] = match;
    const italic = starItalic ?? underscoreItalic;
    const content = boldItalic ?? bold ?? strike ?? italic;
    const end = match.index + token.length;
    if (content !== undefined && !isFormatting(text, match.index, end, content, italic !== undefined)) {
      pattern.lastIndex = match.index + 1;
      continue;
    }
    const key = `${keyPrefix}-${match.index}`;
    if (match.index > plainStart) {
      nodes.push(...renderMentions(text.slice(plainStart, match.index), context, `${key}-t`));
    }
    plainStart = end;
    if (url !== undefined) {
      nodes.push(...renderLink(url, key));
    } else if (code !== undefined) {
      nodes.push(
        <code key={key} className="sc-text-code">
          {code}
        </code>,
      );
    } else if (content !== undefined) {
      const children = renderInline(content, context, key, depth + 1);
      if (strike !== undefined) {
        nodes.push(<del key={key}>{children}</del>);
      } else if (italic !== undefined) {
        nodes.push(<em key={key}>{children}</em>);
      } else {
        nodes.push(<strong key={key}>{boldItalic === undefined ? children : <em>{children}</em>}</strong>);
      }
    }
  }

  if (plainStart < text.length) {
    nodes.push(...renderMentions(text.slice(plainStart), context, `${keyPrefix}-end`));
  }
  return nodes;
}

function renderListItem(item: ListItem, context: InlineContext, key: string): ReactNode {
  return (
    <li key={key} value={item.number} style={item.depth > 0 ? { marginLeft: `${item.depth * LIST_INDENT_EM}em` } : undefined}>
      {renderInline(item.text, context, key)}
    </li>
  );
}

function renderBlock(block: TextBlock, context: InlineContext, key: string): ReactNode[] {
  switch (block.kind) {
    case 'text':
      return renderInline(block.text, context, key);
    case 'code':
      return [
        <pre key={key} className="sc-text-pre">
          <code>{block.text}</code>
        </pre>,
      ];
    case 'heading':
      return [
        <strong key={key} className="sc-text-heading" data-level={block.level}>
          {renderInline(block.text, context, key)}
        </strong>,
      ];
    case 'quote':
      return [
        <blockquote key={key} className="sc-text-quote">
          {renderInline(block.text, context, key)}
        </blockquote>,
      ];
    case 'list': {
      const List = block.ordered ? 'ol' : 'ul';
      return [
        <List key={key} className="sc-text-list">
          {block.items.map((item, index) => renderListItem(item, context, `${key}-${index}`))}
        </List>,
      ];
    }
  }
}

export function renderRichText(text: string, participants: RoomParticipant[], accentColor: string): ReactNode[] {
  const context: InlineContext = { nicknames: new Set(participants.map((participant) => participant.nickname.toLowerCase())), accentColor };
  return splitTextBlocks(text.replace(BIDI_CONTROL_PATTERN, '')).flatMap((block, index) => renderBlock(block, context, `b${index}`));
}
