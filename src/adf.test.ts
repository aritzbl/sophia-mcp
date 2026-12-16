import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { adfAccountIds, adfCardPageIds, adfToMarkdown, warningKind } from './adf.js';
import type { AdfContext } from './adf.js';
import { importId } from './ids.js';

const USER = '11111111-1111-4111-8111-111111111111';

const ctx = (extra: Partial<AdfContext> = {}): AdfContext => ({
  people: { acc1: USER },
  attachments: new Map([['file-1', { sourceId: 'att1', name: 'diagram [v2].png' }]]),
  siteOrigins: ['https://x.atlassian.net'],
  spaces: { ENG: 'ENGX' },
  jiraKeys: { MC: 'KOIN' },
  currentSpaceKey: 'ENGX',
  ...extra,
});

const doc = (...content: unknown[]) => ({ type: 'doc', version: 1, content });
const p = (...content: unknown[]) => ({ type: 'paragraph', content });
const t = (text: string, ...marks: (string | object)[]) => ({
  type: 'text',
  text,
  ...(marks.length > 0 ? { marks: marks.map((m) => (typeof m === 'string' ? { type: m } : m)) } : {}),
});
const md = (nodes: unknown[], extra: Partial<AdfContext> = {}, profile: 'page' | 'comment' = 'page') =>
  adfToMarkdown(doc(...nodes), ctx(extra), profile);
const text = (nodes: unknown[], extra: Partial<AdfContext> = {}) => md(nodes, extra).markdown;

describe('ADF inline', () => {
  it('paragraphs, marks, merging and spaces outside marks', () => {
    assert.equal(text([p(t('uno')), p(t('dos'))]), 'uno\n\ndos');
    assert.equal(
      text([p(t('a', 'strong'), t(' '), t('b', 'em'), t(' '), t('c', 'code'), t(' '), t('d', 'strike'))]),
      '**a** *b* `c` ~~d~~',
    );
    assert.equal(text([p(t('sub', 'underline'), t(' '), t('red', { type: 'textColor', attrs: { color: '#f00' } }))]), '<u>sub</u> <span data-color="red-strong">red</span>');
    assert.equal(text([p(t('ho', 'strong'), t('la', 'strong'))]), '**hola**');
    assert.equal(text([p(t('x '), t(' negrita ', 'strong'), t('y'))]), 'x  **negrita** y');
    assert.equal(text([p(t('a'), { type: 'hardBreak' }, t('b'))]), 'a  \nb');
  });

  it('escapes everything that could form markdown', () => {
    assert.equal(text([p(t('2 * 3 _x_ snake_case ~y'))]), '2 \\* 3 \\_x\\_ snake_case \\~y');
    assert.equal(text([p(t('# no es titulo'))]), '\\# no es titulo');
    assert.equal(text([p(t('1. no es lista'))]), '1\\. no es lista');
    assert.equal(text([p(t('- item'))]), '\\- item');
    assert.equal(text([p(t('a'), { type: 'hardBreak' }, t('---'))]), 'a  \n\\---');
    assert.equal(text([p(t('<b>x</b> `y` & &amp;'))]), '\\<b\\>x\\</b\\> \\`y\\` & \\&amp;');
    assert.equal(text([p(t('a`b', 'code'))]), '``a`b``');
  });

  it('cannot forge a mention, a file or a dangerous link from plain text', () => {
    const forged = text([p(t('@[Boss](user:11111111-1111-4111-8111-111111111111) ![x](attachment:22222222-2222-4222-8222-222222222222) [click](javascript:alert(1))'))]);
    assert.ok(!/(^|[^\\])\[/.test(forged), forged);
    assert.ok(!/(^|[^\\])\]/.test(forged), forged);
    assert.match(forged, /^@\\\[Boss\\\]\(user:/);
    const link = { type: 'link', attrs: { href: 'javascript:alert(1)' } };
    const result = md([p(t('click', link))]);
    assert.equal(result.markdown, 'click');
    assert.deepEqual(result.warnings, ['link scheme: javascript']);
    assert.equal(text([p(t('x', { type: 'link', attrs: { href: 'attachment:22222222-2222-4222-8222-222222222222' } }))]), 'x');
    assert.equal(text([p(t('x', { type: 'link', attrs: { href: 'user:22222222-2222-4222-8222-222222222222' } }))]), 'x');
    assert.equal(text([p(t('x', { type: 'link', attrs: { href: '//evil.test/x' } }))]), 'x');
  });

  it('http links are encoded; relative paths and anchors are kept', () => {
    const link = (href: string) => ({ type: 'link', attrs: { href } });
    assert.equal(text([p(t('sitio', link('https://x.com/a b(1)')))]), '[sitio](https://x.com/a%20b%281%29)');
    assert.equal(text([p(t('m', link('mailto:a@b.test')))]), '[m](mailto:a@b.test)');
    assert.equal(text([p(t('a', link('#top')), t(' '), t('b', link('/sophia/x')))]), '[a](#top) [b](/sophia/x)');
  });

  it('emoji: id code points, \\uXXXX escapes, Atlassian ids, then shortName', () => {
    const emoji = (attrs: Record<string, unknown>) => text([p({ type: 'emoji', attrs })]);
    // real case: text arrives as the literal 12-character string \uD83D\uDCD8
    assert.equal(emoji({ shortName: ':closed_book:', id: '1f4d8', text: '\\uD83D\\uDCD8' }), '📘');
    assert.equal(emoji({ text: '\\uD83D\\uDCD8' }), '📘');
    assert.equal(emoji({ shortName: ':speech_balloon:', text: 'Ὂc' }), 'Ὂc', 'garbled text with no id stays as it came');
    // real case: the text came garbled, the id has the code point
    assert.equal(emoji({ shortName: ':speech_balloon:', id: '1f4ac', text: 'Ὂc' }), '💬');
    assert.equal(emoji({ id: '1f468-200d-1f4bb' }), '👨‍💻');
    assert.equal(emoji({ id: 'atlassian-check_mark', shortName: ':check_mark:', text: ':check_mark:' }), '✅');
    assert.equal(emoji({ id: 'atlassian-cross_mark', shortName: ':cross_mark:' }), '❌');
    assert.equal(emoji({ id: 'atlassian-warning', shortName: ':warning:' }), '⚠️');
    assert.equal(emoji({ id: 'atlassian-info', shortName: ':info:' }), 'ℹ️');
    assert.equal(emoji({ id: 'atlassian-light_bulb_on' }), '💡');
    assert.equal(emoji({ id: 'b4c1d2e3-custom', shortName: ':my_logo:' }), ':my_logo:');
    assert.ok(!md([p({ type: 'emoji', attrs: { id: '1f4d8', text: '\\uD83D\\uDCD8' } })]).markdown.includes('\\'));
  });

  it('a link card uses the fetched page title, then the slug, then the page id', () => {
    const card = (url: string) => ({ type: 'inlineCard', attrs: { url } });
    const pageTitles = new Map([['100', 'Runbook de guardia']]);
    const id = importId('confluence_page', '100');
    assert.equal(text([p(card('https://x.atlassian.net/wiki/pages/viewpage.action?pageId=100'))], { pageTitles }), `[Runbook de guardia](/sophia/spaces/ENGX/pages/${id})`);
    assert.equal(text([p(card('https://x.atlassian.net/wiki/spaces/ENG/pages/100/Slug+title'))], { pageTitles }), `[Runbook de guardia](/sophia/spaces/ENGX/pages/${id})`);
    assert.equal(text([p(card('https://x.atlassian.net/wiki/spaces/ENG/pages/100/Slug+title'))]), `[Slug title](/sophia/spaces/ENGX/pages/${id})`);
    assert.equal(text([p(card('https://x.atlassian.net/wiki/pages/viewpage.action?pageId=100'))]), `[page ${id.slice(0, 8)}](/sophia/spaces/ENGX/pages/${id})`);
    assert.equal(text([p(card('https://x.atlassian.net/wiki/spaces/ENG/pages/100/x'))], { pageTitles: new Map([['100', 'A [b] *c*']]) }), `[A \\[b\\] \\*c\\*](/sophia/spaces/ENGX/pages/${id})`);
    const ids = adfCardPageIds(doc(p(card('https://x.atlassian.net/wiki/spaces/ENG/pages/100/x'), card('https://x.atlassian.net/wiki/pages/viewpage.action?pageId=7'), card('https://other.test/wiki/spaces/ENG/pages/9/x'), card('https://x.atlassian.net/browse/MC-1'))), ['https://x.atlassian.net']);
    assert.deepEqual([...ids].sort(), ['100', '7']);
  });

  it('emoji, date, status', () => {
    assert.equal(text([p({ type: 'emoji', attrs: { shortName: ':x:', text: '❌' } })]), '❌');
    const unmapped = md([p({ type: 'emoji', attrs: { shortName: ':cross_mark:' } })]);
    assert.equal(unmapped.markdown, ':cross_mark:');
    assert.deepEqual(unmapped.warnings, ['emoji unmapped: :cross_mark:']);
    assert.equal(text([p({ type: 'date', attrs: { timestamp: '1762905600000' } })]), '[2025-11-12](date:2025-11-12)');
    assert.equal(text([p({ type: 'status', attrs: { text: 'LISTO', color: 'green' } })]), '[LISTO](status:green)');
  });
});

describe('ADF mentions', () => {
  const mention = (id: string, name = '@Ana Perez') => ({ type: 'mention', attrs: { id, text: name } });

  it('maps a person to a Sophia user token', () => {
    const result = md([p(t('hola '), mention('acc1'), t(' mira'))]);
    assert.equal(result.markdown, `hola @[Ana Perez](user:${USER}) mira`);
    assert.deepEqual(result.warnings, []);
  });

  it('an unmapped person stays plain text with a warning', () => {
    const result = md([p(mention('acc9', '@Bo [x]'))]);
    assert.equal(result.markdown, '@Bo \\[x\\]');
    assert.deepEqual(result.warnings, ['mention unmapped: Bo [x] (acc9)']);
    assert.equal(warningKind(result.warnings[0]), 'mention unmapped');
  });

  it('a mapped mention without text uses the fetched name, or "user", and never warns unmapped', () => {
    const bare = { type: 'mention', attrs: { id: 'acc1' } };
    assert.equal(md([p(bare)], { names: { acc1: 'Ana Perez' } }).markdown, `@[Ana Perez](user:${USER})`);
    const fallback = md([p(bare)]);
    assert.equal(fallback.markdown, `@[user](user:${USER})`);
    assert.deepEqual(fallback.warnings, []);
    assert.equal(md([p({ type: 'mention', attrs: { id: 'acc9' } })]).warnings[0], 'mention unmapped: someone (acc9)');
    assert.deepEqual([...adfAccountIds(doc(p(bare, mention('acc2'))), true)], ['acc1']);
  });

  it('a backslash in a name cannot break the token', () => {
    assert.equal(md([p(mention('acc1', '@Bob\\'))]).markdown, `@[Bob](user:${USER})`);
  });

  it('finds the account ids of a document', () => {
    assert.deepEqual([...adfAccountIds(doc(p(mention('a'), t('x')), { type: 'bulletList', content: [{ type: 'listItem', content: [p(mention('b'), mention('a'))] }] }))].sort(), ['a', 'b']);
    assert.deepEqual([...adfAccountIds(JSON.stringify(doc(p(mention('c')))))], ['c']);
    assert.equal(adfAccountIds('not json').size, 0);
  });
});

describe('ADF media', () => {
  const media = (attrs: Record<string, unknown>) => ({ type: 'media', attrs });
  const single = (attrs: Record<string, unknown>, ...rest: unknown[]) => ({ type: 'mediaSingle', content: [media(attrs), ...rest] });

  it('a known file becomes an attachment token with the deterministic id', () => {
    const id = importId('confluence_attachment', 'att1');
    assert.equal(text([single({ id: 'file-1', type: 'file', collection: 'contentId-5' })]), `![diagram v2.png](attachment:${id})`);
    assert.equal(
      text([{ type: 'mediaGroup', content: [media({ id: 'file-1' }), media({ id: 'file-1' })] }, p(t('ver '), { type: 'mediaInline', attrs: { id: 'file-1' } })]),
      `![diagram v2.png](attachment:${id})\n![diagram v2.png](attachment:${id})\n\nver ![diagram v2.png](attachment:${id})`,
    );
    assert.equal(
      text([single({ id: 'file-1' }, { type: 'caption', content: [t('pie')] })]),
      `<figure>\n\n![diagram v2.png](attachment:${id})\n\npie\n\n</figure>`,
    );
  });

  it('a missing file is text with a warning', () => {
    const result = md([single({ id: 'nope', alt: 'lost.png' })]);
    assert.equal(result.markdown, '\\[file not available: lost.png\\]');
    assert.deepEqual(result.warnings, ['file not available: lost.png']);
  });

  it('an external image keeps its http(s) url; other schemes are dropped', () => {
    assert.equal(text([single({ type: 'external', url: 'https://img.test/a.png' })]), '![](https://img.test/a.png)');
    const bad = md([single({ type: 'external', url: 'javascript:alert(1)' })]);
    assert.equal(bad.markdown, '');
    assert.equal(bad.warnings.length, 1);
  });

  it('comments cannot carry files: they become text', () => {
    const result = md([single({ id: 'file-1' })], {}, 'comment');
    assert.equal(result.markdown, '\\[file: diagram \\[v2\\].png\\]');
    assert.ok(!result.markdown.includes('attachment:'));
  });
});

describe('ADF links', () => {
  const card = (type: string, url: string) => ({ type, attrs: { url } });
  const inlineLink = (href: string, label = 'x') => p(t(label, { type: 'link', attrs: { href } }));

  it('a page of the same space becomes an internal link', () => {
    const url = 'https://x.atlassian.net/wiki/spaces/ENG/pages/123/Mi+Pagina%20Linda';
    const internal = `/sophia/spaces/ENGX/pages/${importId('confluence_page', '123')}`;
    assert.equal(text([inlineLink(url, 'ver')]), `[ver](${internal})`);
    assert.equal(text([p(card('inlineCard', url))]), `[Mi Pagina Linda](${internal})`);
    assert.equal(text([card('blockCard', url)]), `[Mi Pagina Linda](${internal})`);
  });

  it('a page of another space uses the space map; an unmapped space keeps the url', () => {
    const other = text([inlineLink('https://x.atlassian.net/wiki/spaces/OPS/pages/9/Runbook')], { spaces: { ENG: 'ENGX', OPS: 'OPSX' } });
    assert.equal(other, `[x](/sophia/spaces/OPSX/pages/${importId('confluence_page', '9')})`);
    const unmapped = md([inlineLink('https://x.atlassian.net/wiki/spaces/OPS/pages/9/Runbook')]);
    assert.equal(unmapped.markdown, '[x](https://x.atlassian.net/wiki/spaces/OPS/pages/9/Runbook)');
    assert.deepEqual(unmapped.warnings, ['space unmapped: OPS']);
  });

  it('a pageId query link uses the current space; a tiny link stays with a warning', () => {
    const viewed = md([inlineLink('https://x.atlassian.net/wiki/pages/viewpage.action?pageId=77')]);
    assert.equal(viewed.markdown, `[x](/sophia/spaces/ENGX/pages/${importId('confluence_page', '77')})`);
    const tiny = md([inlineLink('https://x.atlassian.net/wiki/x/AbCd')]);
    assert.equal(tiny.markdown, '[x](https://x.atlassian.net/wiki/x/AbCd)');
    assert.equal(warningKind(tiny.warnings[0]), 'tiny link');
  });

  it('a malformed percent-encoding in the space key keeps the link and warns instead of throwing', () => {
    const href = 'https://x.atlassian.net/wiki/spaces/%E0%A4%A/pages/12';
    const result = md([p(t('x', { type: 'link', attrs: { href } }))]);
    assert.match(result.markdown, /^\[x\]\(https:\/\/x\.atlassian\.net/);
    assert.ok(result.warnings.some((w) => w.startsWith('link invalid encoding')));
  });

  it('a Jira url becomes the mapped ticket key as plain text', () => {
    assert.equal(text([p(card('inlineCard', 'https://x.atlassian.net/browse/MC-12'))]), 'KOIN-12');
    assert.equal(text([inlineLink('https://x.atlassian.net/browse/MC-12', 'ver MC-12 hoy')]), 'ver KOIN-12 hoy');
    assert.equal(text([inlineLink('https://x.atlassian.net/browse/MC-12', 'ticket')]), 'ticket (KOIN-12)');
    const unmapped = md([p(card('inlineCard', 'https://x.atlassian.net/browse/ZZ-3'))]);
    assert.equal(unmapped.markdown, 'ZZ-3');
    assert.deepEqual(unmapped.warnings, ['jira key unmapped: ZZ']);
  });

  it('other cards and links', () => {
    const url = 'https://www.figma.com/design/abc';
    assert.equal(text([p(card('inlineCard', url))]), `[](card:${url})`);
    assert.equal(text([card('embedCard', url)]), `[](embed:${url})`);
  });
});

describe('ADF blocks', () => {
  it('headings, lists, tasks, code, quote, rule', () => {
    assert.equal(text([{ type: 'heading', attrs: { level: 3 }, content: [t('Titulo')] }]), '### Titulo');
    const nested = { type: 'bulletList', content: [{ type: 'listItem', content: [p(t('hijo'))] }] };
    assert.equal(
      text([{ type: 'bulletList', content: [{ type: 'listItem', content: [p(t('padre')), nested] }, { type: 'listItem', content: [p(t('otro'))] }] }]),
      '- padre\n  - hijo\n- otro',
    );
    const inner = { type: 'orderedList', content: [{ type: 'listItem', content: [p(t('a'))] }] };
    assert.equal(
      text([{ type: 'orderedList', attrs: { order: 3 }, content: [{ type: 'listItem', content: [p(t('x')), inner] }, { type: 'listItem', content: [p(t('y'))] }] }]),
      '3. x\n   1. a\n4. y',
    );
    assert.equal(
      text([{ type: 'taskList', content: [{ type: 'taskItem', attrs: { state: 'DONE' }, content: [t('hecho')] }, { type: 'taskItem', attrs: { state: 'TODO' }, content: [t('falta')] }] }]),
      '- [x] hecho\n- [ ] falta',
    );
    assert.equal(text([{ type: 'codeBlock', attrs: { language: 'js' }, content: [t('const a = 1;\nlet b;')] }]), '```js\nconst a = 1;\nlet b;\n```');
    const fenced = text([{ type: 'codeBlock', content: [t('```x```')] }]);
    assert.ok(fenced.startsWith('````\n') && fenced.endsWith('\n````'));
    assert.equal(text([{ type: 'blockquote', content: [p(t('a')), p(t('b'))] }]), '> a\n>\n> b');
    assert.equal(text([p(t('a')), { type: 'rule' }, p(t('b'))]), 'a\n\n---\n\nb');
  });

  it('decision lists are list items', () => {
    const result = md([{ type: 'decisionList', content: [{ type: 'decisionItem', content: [t('decidido')] }, { type: 'decisionItem', content: [t('otro')] }] }]);
    assert.equal(result.markdown, '- decidido\n- otro');
    assert.deepEqual(result.warnings, []);
  });

  it('panels become > [!X] blockquotes', () => {
    assert.equal(text([{ type: 'panel', attrs: { panelType: 'warning' }, content: [p(t('cuidado'))] }]), '> [!WARNING]\n> cuidado');
    for (const [type, marker] of [['info', 'INFO'], ['note', 'NOTE'], ['success', 'SUCCESS'], ['error', 'ERROR'], ['purple', 'NOTE']]) {
      assert.match(text([{ type: 'panel', attrs: { panelType: type }, content: [p(t('x'))] }]), new RegExp(`^> \\[!${marker}\\]\\n> x$`));
    }
    assert.equal(
      text([{ type: 'panel', attrs: { panelType: 'info' }, content: [p(t('a')), p(t('b'))] }]),
      '> [!INFO]\n> a\n>\n> b',
    );
  });

  it('expand becomes details with its title as summary', () => {
    assert.equal(text([{ type: 'expand', attrs: { title: 'Detalle' }, content: [p(t('texto'))] }]), '<details>\n<summary>Detalle</summary>\n\ntexto\n\n</details>');
    assert.equal(text([{ type: 'nestedExpand', attrs: { title: 'T' }, content: [p(t('x'))] }]), '<details>\n<summary>T</summary>\n\nx\n\n</details>');
  });

  it('layouts become columns with their content in order', () => {
    assert.equal(
      text([{ type: 'layoutSection', content: [{ type: 'layoutColumn', content: [p(t('izq'))] }, { type: 'layoutColumn', content: [p(t('der'))] }] }]),
      '<columns>\n<column>\n\nizq\n\n</column>\n<column>\n\nder\n\n</column>\n</columns>',
    );
  });

  it('a table GFM can express stays GFM: header row, escaped pipes, one line per cell', () => {
    const header = { type: 'tableRow', content: [{ type: 'tableHeader', content: [p(t('A'))] }, { type: 'tableHeader', content: [p(t('B'))] }] };
    const row = { type: 'tableRow', content: [{ type: 'tableCell', content: [p(t('1|2'))] }, { type: 'tableCell', content: [p(t('x'))] }] };
    const result = md([{ type: 'table', content: [header, row] }]);
    assert.equal(result.markdown, '| A | B |\n| --- | --- |\n| 1\\|2 | x |');
    assert.deepEqual(result.warnings, []);
  });

  it('merged cells no longer warn: the layout is kept as a rich table', () => {
    const row = { type: 'tableRow', content: [{ type: 'tableCell', attrs: { colspan: 2 }, content: [p(t('wide'))] }] };
    const result = md([{ type: 'table', content: [row] }]);
    assert.equal(result.markdown, '<table>\n<tr>\n<td colspan="2">\n\nwide\n\n</td>\n</tr>\n</table>');
    assert.deepEqual(result.warnings, []);
  });

  it('very deep nesting is flattened with a warning instead of overflowing', () => {
    let node: unknown = p(t('fondo'));
    for (let i = 0; i < 120; i++) node = { type: 'blockquote', content: [node] };
    const result = md([node]);
    assert.ok(result.warnings.includes('nesting too deep: flattened'));
    assert.ok(result.markdown.split('\n')[0].split('>').length < 100);
  });
});

describe('ADF macros and unknown nodes', () => {
  it('the Jira macro becomes the mapped key', () => {
    const jira = { type: 'extension', attrs: { extensionKey: 'jira', parameters: { macroParams: { key: { value: 'MC-5' } } } } };
    const result = md([jira, p({ type: 'inlineExtension', attrs: { extensionKey: 'jira', parameters: { macroParams: { key: { value: 'MC-6' } } } } })]);
    assert.equal(result.markdown, 'KOIN-5\n\nKOIN-6');
    assert.deepEqual(result.warnings, []);
  });

  it('recently-updated and unknown macros are dropped with a warning; a bodied one keeps its content', () => {
    const result = md([
      { type: 'extension', attrs: { extensionKey: 'recently-updated' } },
      { type: 'extension', attrs: { extensionKey: 'weird-macro' } },
      { type: 'bodiedExtension', attrs: { extensionKey: 'details' }, content: [p(t('dentro'))] },
      { type: 'bodiedExtension', attrs: { extensionKey: 'recently-updated' }, content: [p(t('no'))] },
    ]);
    assert.equal(result.markdown, 'dentro');
    assert.deepEqual(result.warnings, ['macro recently-updated', 'macro weird-macro', 'macro details', 'macro recently-updated']);
  });

  it('unknown nodes become their text and a warning; unknown marks are ignored', () => {
    const result = md([p({ type: 'futureThing', content: [t('texto')] }, t(' fin')), p(t('rojo', { type: 'annotation', attrs: { id: 'x' } }))]);
    assert.equal(result.markdown, 'texto fin\n\nrojo');
    assert.deepEqual(result.warnings, ['unknown node: futureThing']);
  });

  it('accepts the JSON string Confluence sends, null and plain text', () => {
    assert.equal(adfToMarkdown(JSON.stringify(doc(p(t('hola')))), ctx()).markdown, 'hola');
    assert.equal(adfToMarkdown(null, ctx()).markdown, '');
    assert.equal(adfToMarkdown('  texto  ', ctx()).markdown, 'texto');
  });
});
