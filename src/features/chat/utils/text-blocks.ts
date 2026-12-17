export interface ListItem {
  text: string;
  depth: number;
  number?: number;
}

export type TextBlock =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'quote'; text: string }
  | { kind: 'list'; ordered: boolean; items: ListItem[] };

const FENCE_PATTERN = /^\s{0,3}```/;
const HEADING_PATTERN = /^(#{1,6})\s+(\S.*)$/;
const QUOTE_PATTERN = /^>(?:\s(.*))?$/;
const LIST_ITEM_PATTERN = /^(\s*)(?:[-*•]|(\d{1,9})[.)])\s+(\S.*)$/;
const INDENT_PER_LEVEL = 2;
const MAX_LIST_DEPTH = 4;

function indentDepth(indent: string): number {
  return Math.min(MAX_LIST_DEPTH, Math.floor(indent.replace(/\t/g, '  ').length / INDENT_PER_LEVEL));
}

function findClosingFence(lines: readonly string[], start: number): number {
  return lines.findIndex((line, index) => index > start && FENCE_PATTERN.test(line));
}

export function closeOpenFence(text: string): string {
  const fences = text.split('\n').filter((line) => FENCE_PATTERN.test(line)).length;
  return fences % 2 === 1 ? `${text}\n\`\`\`` : text;
}

export function splitTextBlocks(text: string): TextBlock[] {
  const lines = text.split('\n');
  const blocks: TextBlock[] = [];
  let plain: string[] = [];
  let unclosedFence = false;

  const flushPlain = (beforeBlock: boolean) => {
    if (plain.length > 0) {
      const needsBlankLine = beforeBlock && plain[plain.length - 1] === '';
      blocks.push({ kind: 'text', text: plain.join('\n') + (needsBlankLine ? '\n' : '') });
      plain = [];
    }
  };
  const pushBlock = (block: TextBlock) => {
    flushPlain(true);
    blocks.push(block);
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    const previous = plain.length === 0 ? blocks[blocks.length - 1] : undefined;

    if (!unclosedFence && FENCE_PATTERN.test(line)) {
      const end = findClosingFence(lines, index);
      if (end !== -1) {
        pushBlock({ kind: 'code', text: lines.slice(index + 1, end).join('\n') });
        index = end;
        continue;
      }
      unclosedFence = true;
    }

    const heading = HEADING_PATTERN.exec(line);
    const quote = QUOTE_PATTERN.exec(line);
    const listItem = LIST_ITEM_PATTERN.exec(line);

    if (heading) {
      pushBlock({ kind: 'heading', level: heading[1]?.length ?? 1, text: heading[2] ?? '' });
    } else if (quote && (quote[1]?.trim() || previous?.kind === 'quote')) {
      const content = quote[1] ?? '';
      if (previous?.kind === 'quote') {
        previous.text += `\n${content}`;
      } else {
        pushBlock({ kind: 'quote', text: content });
      }
    } else if (listItem) {
      const [, indent = '', number, content = ''] = listItem;
      const item: ListItem = { text: content, depth: indentDepth(indent), ...(number ? { number: Number(number) } : {}) };
      const ordered = number !== undefined;
      if (previous?.kind === 'list' && previous.ordered === ordered) {
        previous.items.push(item);
      } else {
        pushBlock({ kind: 'list', ordered, items: [item] });
      }
    } else {
      plain.push(line);
    }
  }

  flushPlain(false);
  return blocks;
}
