import { describe, expect, it } from 'vitest';
import { formattedPaste } from './pasted-text';

function paste(html: string, plain = '', editor = ''): string | null {
  const data: Record<string, string> = { 'text/html': html, 'text/plain': plain, 'vscode-editor-data': editor };
  return formattedPaste({ getData: (type: string) => data[type] ?? '' });
}

describe('formattedPaste', () => {
  it('keeps headings, emphasis, paragraphs and lists as markdown', () => {
    const html =
      '<h2>Plan</h2><p>Some <strong>bold</strong>, <em>light</em> and <del>old</del> text.</p><ul><li>One</li><li>Two<ul><li>Inner</li></ul></li></ul><ol start="3"><li>Third</li><li>Fourth</li></ol>';

    expect(paste(html)).toBe('## Plan\n\nSome **bold**, *light* and ~~old~~ text.\n\n- One\n- Two\n  - Inner\n\n3. Third\n4. Fourth');
  });

  it('keeps code blocks with their own spaces and inline code', () => {
    expect(paste('<p>Run <code>npm test</code></p><pre><code>if (a) {\n  b();\n}\n</code></pre>')).toBe('Run `npm test`\n\n```\nif (a) {\n  b();\n}\n```');
  });

  it('keeps quotes, line breaks and the target of a link', () => {
    expect(paste('<blockquote><p>First<br>Second</p></blockquote><p><a href="https://example.com/a">the page</a></p>')).toBe(
      '> First\n> Second\n\nthe page (https://example.com/a)',
    );
  });

  it('keeps the space that sits inside the bold text', () => {
    expect(paste('<p>a<b> b </b>c</p>')).toBe('a **b** c');
  });

  it('reads bold from styles and ignores a wrapper that only looks bold', () => {
    expect(paste('<b style="font-weight:normal"><p><span style="font-weight:700">Yes</span><span style="font-weight:400"> no</span></p></b>')).toBe('**Yes** no');
  });

  it('keeps line breaks of preformatted chat text', () => {
    expect(paste('<div style="white-space: pre-wrap">one\ntwo <strong>three</strong></div>', 'one\ntwo three')).toBe('one\ntwo **three**');
  });

  it('leaves unformatted text, tables and text that would lose lines to the browser', () => {
    expect(paste('')).toBeNull();
    expect(paste('<div><span style="color: red">const a = 1;</span></div>', 'const a = 1;')).toBeNull();
    expect(paste('<table><tr><td><b>a</b></td><td>b</td></tr></table>', 'a\tb')).toBeNull();
    expect(paste('<span>one\ntwo <b>three</b></span>', 'one\ntwo three')).toBeNull();
  });

  it('keeps emoji drawn as images', () => {
    expect(paste('<p><b>Hi</b> <img alt="😀" src="x.png"></p>', 'Hi 😀')).toBe('**Hi** 😀');
  });

  it('leaves code editors and text that would lose characters to the browser', () => {
    expect(paste('<div style="font-weight: normal"><i>this</i>.a</div>', 'this.a', '{"mode":"ts"}')).toBeNull();
    expect(paste('<p><b>Hi</b><svg><text>chart</text></svg></p>', 'Hi chart')).toBeNull();
  });

  it('never brings scripts or styles along', () => {
    expect(paste('<style>b{color:red}</style><script>alert(1)</script><p><b>ok</b></p>')).toBe('**ok**');
  });
});
