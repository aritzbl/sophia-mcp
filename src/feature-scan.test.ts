import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { FeatureTally, LabelTally, scanAdf } from './feature-scan.js';

const doc = (...content: unknown[]) => ({ type: 'doc', version: 1, content });
const text = (value: string, marks?: unknown[]) => ({ type: 'text', text: value, ...(marks ? { marks } : {}) });
const p = (...content: unknown[]) => ({ type: 'paragraph', content });
const cell = (type: 'tableCell' | 'tableHeader', content: unknown[], a: Record<string, unknown> = {}) => ({ type, attrs: a, content });
const row = (...cells: unknown[]) => ({ type: 'tableRow', content: cells });
const get = (counts: Map<string, number>, name: string) => counts.get(name) ?? 0;

describe('feature scan', () => {
  it('counts node and mark types', () => {
    const c = scanAdf(doc(p(text('a', [{ type: 'strong' }, { type: 'link', attrs: { href: 'https://secret.test/x?y=1' } }])), { type: 'rule' }, { type: 'blockquote', content: [p(text('q'))] }, { type: 'taskList', content: [] }, { type: 'decisionList', content: [] }));
    assert.equal(get(c, 'node:paragraph'), 2);
    assert.equal(get(c, 'mark:strong'), 1);
    assert.equal(get(c, 'mark:link'), 1);
    for (const n of ['rule', 'blockquote', 'taskList', 'decisionList']) assert.equal(get(c, `node:${n}`), 1);
  });

  it('describes tables', () => {
    const t = {
      type: 'table',
      attrs: { layout: 'wide', isNumberColumnEnabled: true },
      content: [
        row(cell('tableHeader', [p()], { colwidth: [100] }), cell('tableHeader', [p()])),
        row(cell('tableCell', [p(), p()], { background: '#FFEBE6', colspan: 2 })),
        row(cell('tableCell', [p({ type: 'date', attrs: { timestamp: '1' } }, { type: 'status', attrs: { color: 'green' } }, { type: 'mention', attrs: { id: 'acc' } })], { rowspan: 2 }), cell('tableCell', [{ type: 'bulletList', content: [] }])),
      ],
    };
    const c = scanAdf(doc(t));
    assert.equal(get(c, 'table.count'), 1);
    assert.equal(get(c, 'table.headerRow'), 1);
    assert.equal(get(c, 'table.headerColumn'), 0);
    assert.equal(get(c, 'table.numberColumn'), 1);
    assert.equal(get(c, 'table.layout=wide'), 1);
    assert.equal(get(c, 'table.colwidth'), 1);
    assert.equal(get(c, 'table.mergedCell'), 2);
    assert.equal(get(c, 'table.cellBackground'), 1);
    assert.equal(get(c, 'table.cellBackground=#ffebe6'), 1);
    assert.equal(get(c, 'table.richCell'), 2);
    assert.equal(get(c, 'table.cellWithDate'), 1);
    assert.equal(get(c, 'table.cellWithStatus'), 1);
    assert.equal(get(c, 'table.cellWithMention'), 1);
    const column = scanAdf(doc({ type: 'table', content: [row(cell('tableHeader', [p()]), cell('tableCell', [p()])), row(cell('tableHeader', [p()]), cell('tableCell', [p()]))] }));
    assert.equal(get(column, 'table.headerColumn'), 1);
    assert.equal(get(column, 'table.headerRow'), 0);
    assert.equal(get(column, 'table.layout=default'), 1);
  });

  it('describes layouts, panels and expands', () => {
    const layout = {
      type: 'layoutSection',
      content: [
        { type: 'layoutColumn', attrs: { width: 50 }, content: [{ type: 'table', content: [] }, { type: 'expand', content: [] }] },
        { type: 'layoutColumn', attrs: { width: 50 }, content: [{ type: 'panel', attrs: { panelType: 'info', panelColor: '#fff' }, content: [] }, { type: 'mediaSingle', content: [] }] },
      ],
    };
    const c = scanAdf(doc(layout, { type: 'panel', attrs: { panelType: 'note' }, content: [] }, { type: 'table', content: [row(cell('tableCell', [{ type: 'nestedExpand', content: [] }]))] }));
    assert.equal(get(c, 'layout.columns=2'), 1);
    assert.equal(get(c, 'layout.columnWidth=50'), 2);
    assert.equal(get(c, 'layout.withTable'), 1);
    assert.equal(get(c, 'layout.withMedia'), 1);
    assert.equal(get(c, 'layout.withPanel'), 1);
    assert.equal(get(c, 'panel.type=info'), 1);
    assert.equal(get(c, 'panel.type=note'), 1);
    assert.equal(get(c, 'panel.custom'), 1);
    assert.equal(get(c, 'node:expand'), 1);
    assert.equal(get(c, 'node:nestedExpand'), 1);
    assert.equal(get(c, 'expand.inLayout'), 1);
    assert.equal(get(c, 'expand.inTable'), 1);
  });

  it('describes media and marks', () => {
    const c = scanAdf(doc(
      { type: 'mediaSingle', attrs: { layout: 'wide', width: 80 }, content: [{ type: 'media', attrs: { type: 'external', url: 'https://img.test/a.png?token=SECRET' } }] },
      { type: 'mediaSingle', attrs: { layout: 'wrap-left' }, content: [{ type: 'media', attrs: { type: 'file' } }] },
      { type: 'mediaGroup', content: [] },
      p({ type: 'mediaInline', attrs: {} }),
      { type: 'paragraph', marks: [{ type: 'alignment', attrs: { align: 'center' } }, { type: 'indentation', attrs: { level: 2 } }], content: [text('x', [{ type: 'textColor', attrs: { color: '#FF0000' } }, { type: 'backgroundColor', attrs: { color: '#00ff00' } }, { type: 'underline' }, { type: 'strike' }, { type: 'subsup', attrs: { type: 'sub' } }, { type: 'border', attrs: {} }, { type: 'annotation', attrs: { id: 'a', annotationType: 'inlineComment' } }])] },
    ));
    assert.equal(get(c, 'media.single.layout=wide'), 1);
    assert.equal(get(c, 'media.single.layout=wrap-left'), 1);
    assert.equal(get(c, 'media.single.width'), 1);
    assert.equal(get(c, 'media.external'), 1);
    assert.equal(get(c, 'node:mediaGroup'), 1);
    assert.equal(get(c, 'node:mediaInline'), 1);
    assert.equal(get(c, 'mark.alignment=center'), 1);
    assert.equal(get(c, 'mark.indentation=2'), 1);
    assert.equal(get(c, 'mark.textColor=#ff0000'), 1);
    assert.equal(get(c, 'mark.backgroundColor=#00ff00'), 1);
    for (const m of ['underline', 'strike', 'subsup', 'border', 'annotation']) assert.equal(get(c, `mark:${m}`), 1);
    assert.ok(![...c.keys()].some((k) => k.includes('SECRET') || k.includes('img.test')));
  });

  it('describes inline nodes, cards (hostname only), extensions, headings and code', () => {
    const c = scanAdf(doc(
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'emoji', attrs: { id: '1f4d8', shortName: ':closed_book:' } }, text('Title')] },
      { type: 'heading', attrs: { level: 3 }, content: [text('x '), { type: 'emoji', attrs: { id: 'atlassian-check_mark', shortName: ':check_mark:' } }] },
      { type: 'heading', attrs: { level: 2 }, content: [text('plain')] },
      p({ type: 'emoji', attrs: { id: 'abc123', shortName: ':custom:' } }, { type: 'status', attrs: { color: 'red' } }, { type: 'date', attrs: {} }, { type: 'mention', attrs: { id: 'acc-1' } }, { type: 'placeholder', attrs: {} }, { type: 'hardBreak' }),
      p({ type: 'inlineCard', attrs: { url: 'https://Team.Atlassian.net/wiki/spaces/X/pages/1?secret=1' } }, { type: 'inlineCard', attrs: { url: 'not a url' } }),
      { type: 'blockCard', attrs: { url: 'https://github.com/a/b' } },
      { type: 'embedCard', attrs: { url: 'https://youtu.be/x' } },
      { type: 'extension', attrs: { extensionKey: 'toc' } },
      { type: 'bodiedExtension', attrs: { extensionKey: 'details' }, content: [] },
      p({ type: 'inlineExtension', attrs: { extensionKey: 'jira' } }),
      { type: 'codeBlock', attrs: { language: 'Python' }, content: [text('print(1)')] },
      { type: 'codeBlock', content: [] },
    ));
    assert.equal(get(c, 'heading.level=2'), 2);
    assert.equal(get(c, 'heading.level=3'), 1);
    assert.equal(get(c, 'heading.withEmoji'), 2);
    assert.equal(get(c, 'emoji.total'), 3);
    assert.equal(get(c, 'emoji.inHeading'), 2);
    assert.equal(get(c, 'emoji.atHeadingStart'), 1);
    assert.equal(get(c, 'emoji.kind=standard'), 1);
    assert.equal(get(c, 'emoji.kind=atlassian'), 1);
    assert.equal(get(c, 'emoji.kind=custom'), 1);
    assert.equal(get(c, 'status.color=red'), 1);
    for (const n of ['date', 'mention', 'placeholder', 'hardBreak']) assert.equal(get(c, `node:${n}`), 1);
    assert.equal(get(c, 'card.inlineCard.host=team.atlassian.net'), 1);
    assert.equal(get(c, 'card.inlineCard.host=(invalid)'), 1);
    assert.equal(get(c, 'card.blockCard.host=github.com'), 1);
    assert.equal(get(c, 'card.embedCard.host=youtu.be'), 1);
    assert.equal(get(c, 'extension.extension.key=toc'), 1);
    assert.equal(get(c, 'extension.bodiedExtension.key=details'), 1);
    assert.equal(get(c, 'extension.inlineExtension.key=jira'), 1);
    assert.equal(get(c, 'codeBlock.language=python'), 1);
    assert.equal(get(c, 'codeBlock.language=none'), 1);
    assert.ok(![...c.keys()].some((k) => /secret|wiki\/spaces|acc-1|print/.test(k)));
  });

  it('emoji in a table cell, and garbage input does not throw', () => {
    const c = scanAdf(doc({ type: 'table', content: [row(cell('tableCell', [p({ type: 'emoji', attrs: { id: '1f600' } })]))] }));
    assert.equal(get(c, 'emoji.inTableCell'), 1);
    assert.equal(scanAdf(null).size, 0);
    assert.equal(scanAdf({ type: 'doc', content: 'x' }).get('node:doc'), 1);
  });

  it('tallies totals, distinct pages and at most 5 examples with truncated titles', () => {
    const tally = new FeatureTally();
    for (let i = 1; i <= 7; i++) tally.add({ id: String(i), title: 'T'.repeat(100) }, new Map([['a', 2], ...(i === 1 ? [['b', 1] as [string, number]] : [])]));
    const json = tally.toJSON();
    assert.equal(json.a.total, 14);
    assert.equal(json.a.pages, 7);
    assert.equal(json.a.examples.length, 5);
    assert.equal(json.a.examples[0].title.length, 80);
    assert.equal(json.b.pages, 1);
    assert.deepEqual(Object.keys(json), ['a', 'b']);
  });

  it('tallies labels: pages with labels, total, names (top 200) and prefixes', () => {
    const labels = new LabelTally();
    labels.add([]);
    labels.add([{ name: 'howto', prefix: 'global' }, { name: 'draft', prefix: 'global' }]);
    labels.add([{ name: 'howto', prefix: 'global' }, { name: 'me', prefix: 'my' }]);
    for (let i = 0; i < 250; i++) labels.add([{ name: `l${i}`, prefix: 'team' }]);
    const json = labels.toJSON();
    assert.equal(json.pagesWithLabels, 252);
    assert.equal(json.labelsTotal, 254);
    assert.equal(Object.keys(json.names).length, 200);
    assert.equal(Object.keys(json.names)[0], 'howto');
    assert.deepEqual(json.prefixes, { team: 250, global: 2, my: 1 });
  });
});
