import { render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderRichText } from './rich-text';
import { closeOpenFence } from './text-blocks';

function renderText(text: string) {
  return render(<div>{renderRichText(text, [], '#000')}</div>);
}

describe('renderRichText', () => {
  it('links plain urls', () => {
    const { container } = renderText('see https://example.com/a now');
    expect(container.querySelector('a')?.getAttribute('href')).toBe('https://example.com/a');
  });

  it('removes bidi control characters so a link cannot disguise its real target', () => {
    const { container } = renderText('http://evil.com\u202Egpj.exe and \u2066text\u2069');
    const link = container.querySelector('a');
    expect(link?.getAttribute('href')).toBe('http://evil.comgpj.exe');
    expect(link?.textContent).toBe('http://evil.comgpj.exe');
    expect(container.textContent).not.toMatch(/[\u202A-\u202E\u2066-\u2069]/);
  });

  it('never hides the target of a markdown link', () => {
    const { container } = renderText('[my bank](https://evil.example/a)');
    expect(container.textContent).toBe('[my bank](https://evil.example/a)');
    expect(container.querySelector('a')?.textContent).toBe('https://evil.example/a');
  });

  it('shows bold, italic, strike and inline code', () => {
    const { container } = renderText('**bold** *light* _soft_ ~~old~~ `a * b * c`');
    expect(container.querySelector('strong')?.textContent).toBe('bold');
    expect(Array.from(container.querySelectorAll('em')).map((element) => element.textContent)).toEqual(['light', 'soft']);
    expect(container.querySelector('del')?.textContent).toBe('old');
    expect(container.querySelector('code')?.textContent).toBe('a * b * c');
  });

  it('links a url inside bold text', () => {
    const { container } = renderText('**see https://example.com/a**');
    expect(container.querySelector('strong a')?.getAttribute('href')).toBe('https://example.com/a');
  });

  it.each(['c*****o', 'p**** que p****', '¯\\_(ツ)_/¯', '*_*', '^_^ oi ^_^', 'siim~~~~~~', '2**3 and 4**5', '>:(', '>_<', '>', '__init__', 'snake_case_name', '2 * 3 * 4', 'a*b*c', '**', '5 > 3', '#tag', '-5', '```\nunclosed', 'one\n\n  two   three\n'])('leaves %j as it was typed', (text) => {
    const { container } = renderText(text);
    expect(container.textContent).toBe(text);
    expect(container.querySelector('em, strong, pre, ul, blockquote')).toBeNull();
  });

  it.each([
    ['***both***', 'both', 'both'],
    ['**a *b***', 'a b', 'b'],
    ['*a **b***', 'b', 'a b'],
  ])('shows bold and italic together in %j', (text, bold, italic) => {
    const { container } = renderText(text);
    expect(container.textContent).not.toContain('*');
    expect(container.querySelector('strong')?.textContent).toBe(bold);
    expect(container.querySelector('em')?.textContent).toBe(italic);
  });

  it('still links a url after a word with an underscore', () => {
    const { container } = renderText('use my_var https://example.com/a_b and **this**');
    expect(container.querySelector('a')?.getAttribute('href')).toBe('https://example.com/a_b');
    expect(container.querySelector('strong')?.textContent).toBe('this');
  });

  it('stays fast with a long message full of markers', () => {
    const startedAt = performance.now();
    renderText('**a _b *c ~~d '.repeat(1400));
    expect(performance.now() - startedAt).toBeLessThan(5000);
  });

  it('closes the code block of a shortened message', () => {
    expect(closeOpenFence('```\n# comment')).toBe('```\n# comment\n```');
    expect(closeOpenFence('```\na\n```')).toBe('```\na\n```');
  });

  it('shows headings, lists, quotes and code blocks', () => {
    const { container } = renderText('# Title\n\nintro\n- one\n  - inner\n3. three\n> quoted\n> again\n```js\nif (a) {\n  **b**\n}\n```\nend');
    expect(container.querySelector('.sc-text-heading')?.textContent).toBe('Title');
    expect(Array.from(container.querySelectorAll('ul > li')).map((element) => element.textContent)).toEqual(['one', 'inner']);
    expect(container.querySelector('ol > li')?.getAttribute('value')).toBe('3');
    expect(container.querySelector('blockquote')?.textContent).toBe('quoted\nagain');
    expect(container.querySelector('pre')?.textContent).toBe('if (a) {\n  **b**\n}');
    expect(container.textContent?.endsWith('end')).toBe(true);
  });
});
