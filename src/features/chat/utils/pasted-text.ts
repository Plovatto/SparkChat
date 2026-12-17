const IGNORED_TAGS = new Set(['HEAD', 'SCRIPT', 'STYLE', 'TEMPLATE', 'TITLE', 'NOSCRIPT', 'SVG']);
const PARAGRAPH_TAGS = new Set(['P', 'UL', 'OL', 'TABLE']);
const LINE_TAGS = new Set(['DIV', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER', 'MAIN', 'ASIDE', 'NAV', 'FIGURE', 'FIGCAPTION', 'DL', 'DT', 'DD', 'TR', 'FORM', 'ADDRESS']);
const HEADING_TAG_PATTERN = /^H([1-6])$/;
const FORMATTED_SELECTOR = 'b, strong, i, em, del, s, strike, code, pre, li, blockquote, h1, h2, h3, h4, h5, h6, a[href], [style*="font-weight"], [style*="font-style"], [style*="line-through"]';
const MARKER_PATTERN = /\*\*|~~|`|^\s*(?:#{1,6}|>|[-*]|\d+\.)\s|(?:^|[\s(])\*\S|\((?:https?:|mailto:)/m;
const EMOJI_PATTERN = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
const READABLE_CHARACTERS = /[\p{L}\p{N}\p{Extended_Pictographic}\p{Regional_Indicator}]/gu;
const MAX_EMOJI_ALT_LENGTH = 16;
const EDITOR_CLIPBOARD_TYPE = 'vscode-editor-data';
const BOLD_MIN_WEIGHT = 600;
const MAX_HTML_LENGTH = 500_000;

interface InlineStyle {
  bold: boolean;
  italic: boolean;
  strike: boolean;
  preformatted: boolean;
}

const PLAIN_STYLE: InlineStyle = { bold: false, italic: false, strike: false, preformatted: false };

function normalizeLines(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\u00A0/g, ' ');
}

function countFilledLines(text: string): number {
  return text.split('\n').filter((line) => line.trim() !== '').length;
}

function keepsEveryCharacter(markdown: string, plain: string): boolean {
  const kept = markdown.toLowerCase().match(READABLE_CHARACTERS) ?? [];
  const wanted = plain.toLowerCase().match(READABLE_CHARACTERS) ?? [];
  let position = 0;
  for (const character of kept) {
    if (character === wanted[position]) {
      position += 1;
    }
  }
  return position === wanted.length;
}

function wrapInline(text: string, marker: string): string {
  return text
    .split('\n')
    .map((line) => {
      const content = line.trim();
      if (!content) {
        return line;
      }
      const start = line.indexOf(content);
      return `${line.slice(0, start)}${marker}${content}${marker}${line.slice(start + content.length)}`;
    })
    .join('\n');
}

function isBold(element: HTMLElement, inherited: boolean): boolean {
  const weight = element.style.fontWeight;
  if (weight) {
    return weight === 'bold' || weight === 'bolder' || Number.parseInt(weight, 10) >= BOLD_MIN_WEIGHT;
  }
  return inherited || element.tagName === 'B' || element.tagName === 'STRONG';
}

function isItalic(element: HTMLElement, inherited: boolean): boolean {
  const style = element.style.fontStyle;
  return style ? style === 'italic' : inherited || element.tagName === 'I' || element.tagName === 'EM';
}

function isStruck(element: HTMLElement, inherited: boolean): boolean {
  return inherited || ['DEL', 'S', 'STRIKE'].includes(element.tagName) || /line-through/.test(element.style.textDecoration);
}

function joinBlock(before: string, block: string, gap: string): string {
  if (!block.trim()) {
    return before;
  }
  const head = before.replace(/[ \n]+$/, '');
  return `${head}${head ? gap : ''}${block}${gap}`;
}

function convertList(list: HTMLElement, style: InlineStyle): string {
  const ordered = list.tagName === 'OL';
  let number = Number.parseInt(list.getAttribute('start') ?? '1', 10) || 1;
  return Array.from(list.children)
    .map((child) => {
      if (child.tagName !== 'LI') {
        return convertList(child as HTMLElement, style).replace(/^(?=.)/gm, '  ');
      }
      number = Number.parseInt(child.getAttribute('value') ?? '', 10) || number;
      const marker = ordered ? `${number}. ` : '- ';
      number += 1;
      const content = convertChildren(child, style).trim().replace(/\n{2,}/g, '\n');
      return content ? `${marker}${content.replace(/\n(?=.)/g, '\n  ')}` : '';
    })
    .filter(Boolean)
    .join('\n');
}

function convertLink(link: HTMLElement, text: string): string {
  const href = link.getAttribute('href') ?? '';
  const label = text.trim();
  if (!/^https?:\/\//i.test(href) || !label || /^https?:\/\//i.test(label) || href.includes(label)) {
    return text;
  }
  return `${text.trimEnd()} (${href})`;
}

function convertElement(element: HTMLElement, before: string, inherited: InlineStyle): string {
  const { tagName } = element;
  if (IGNORED_TAGS.has(tagName.toUpperCase())) {
    return before;
  }
  if (tagName === 'BR') {
    return `${before.replace(/ +$/, '')}\n`;
  }
  if (tagName === 'IMG') {
    const alt = element.getAttribute('alt') ?? '';
    return alt.length <= MAX_EMOJI_ALT_LENGTH && EMOJI_PATTERN.test(alt) ? `${before}${alt}` : before;
  }
  if (tagName === 'HR') {
    return joinBlock(before, '---', '\n\n');
  }
  if (tagName === 'PRE') {
    const code = normalizeLines(element.textContent ?? '').replace(/^\n|\n+$/g, '');
    return joinBlock(before, code ? `\`\`\`\n${code}\n\`\`\`` : '', '\n\n');
  }
  if (tagName === 'CODE') {
    const code = element.textContent ?? '';
    return `${before}${code.trim() && !/[`\n]/.test(code) ? `\`${code}\`` : code}`;
  }
  const heading = HEADING_TAG_PATTERN.exec(tagName);
  if (heading) {
    const text = convertChildren(element, { ...inherited, bold: true }).trim().replace(/\s*\n\s*/g, ' ');
    return joinBlock(before, text ? `${'#'.repeat(Number(heading[1]))} ${text}` : '', '\n\n');
  }

  const style: InlineStyle = {
    bold: isBold(element, inherited.bold),
    italic: isItalic(element, inherited.italic),
    strike: isStruck(element, inherited.strike),
    preformatted: element.style.whiteSpace ? element.style.whiteSpace.startsWith('pre') : inherited.preformatted,
  };
  if (tagName === 'UL' || tagName === 'OL') {
    const isNested = element.parentElement?.tagName === 'LI';
    return joinBlock(before, convertList(element, style), isNested ? '\n' : '\n\n');
  }
  if (tagName === 'BLOCKQUOTE') {
    return joinBlock(before, convertChildren(element, style).trim().replace(/^/gm, '> '), '\n\n');
  }

  let text = convertChildren(element, style);
  if (!style.preformatted && (PARAGRAPH_TAGS.has(tagName) || LINE_TAGS.has(tagName))) {
    text = text.replace(/^ +/, '');
  }
  if (style.strike && !inherited.strike) {
    text = wrapInline(text, '~~');
  }
  if (style.italic && !inherited.italic) {
    text = wrapInline(text, '*');
  }
  if (style.bold && !inherited.bold) {
    text = wrapInline(text, '**');
  }
  if (tagName === 'A') {
    text = convertLink(element, text);
  }
  if (PARAGRAPH_TAGS.has(tagName)) {
    return joinBlock(before, text.trim(), '\n\n');
  }
  if (LINE_TAGS.has(tagName)) {
    const isBlankLine = text.includes('\n') && !text.trim();
    const head = before && !before.endsWith('\n') ? `${before}\n` : before;
    return isBlankLine ? `${head}\n` : text.trim() ? `${head}${text.replace(/\n$/, '')}\n` : before;
  }
  return `${before}${text}`;
}

function convertChildren(parent: Element, style: InlineStyle): string {
  return Array.from(parent.childNodes).reduce((result, node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const text = normalizeLines(node.textContent ?? '');
      if (style.preformatted) {
        return result + text;
      }
      const collapsed = text.replace(/\s+/g, ' ');
      return result + (/\s$/.test(result) ? collapsed.trimStart() : collapsed);
    }
    return node.nodeType === Node.ELEMENT_NODE && 'style' in node ? convertElement(node as HTMLElement, result, style) : result;
  }, '');
}

function htmlToMarkdown(html: string): string {
  const { body } = new DOMParser().parseFromString(html, 'text/html');
  if (!body.querySelector(FORMATTED_SELECTOR) || body.querySelector('td, th')) {
    return '';
  }
  return convertChildren(body, PLAIN_STYLE)
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\n+$/g, '');
}

export function formattedPaste(data: Pick<DataTransfer, 'getData'>): string | null {
  const html = data.getData('text/html');
  if (!html || html.length > MAX_HTML_LENGTH || data.getData(EDITOR_CLIPBOARD_TYPE)) {
    return null;
  }
  const markdown = htmlToMarkdown(html);
  const plain = normalizeLines(data.getData('text/plain'));
  if (!MARKER_PATTERN.test(markdown) || countFilledLines(markdown) < countFilledLines(plain) || !keepsEveryCharacter(markdown, plain)) {
    return null;
  }
  return markdown;
}
