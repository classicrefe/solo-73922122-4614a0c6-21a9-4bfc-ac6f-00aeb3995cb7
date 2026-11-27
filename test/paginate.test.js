import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  extractRefs,
  renderBodyHtml,
  renderEntryHtml,
  packEntries,
  computePagination,
  expandSelectionToAtoms,
  refRanges,
  MAX_ITERATIONS,
} from '../src/paginate.js';

// —— 模拟测量器：CJK 宽 2、ASCII 宽 1，lineWidth 单位换行 ——
function makeMeasureAll({ lineWidth = 100, lineHeight = 10 } = {}) {
  const measureOne = (html) => {
    const segments = html
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<[^>]*>/g, '')
      .split('\n');
    let lines = 0;
    for (const seg of segments) {
      let w = 0;
      for (const ch of seg) w += ch.codePointAt(0) > 0xff ? 2 : 1;
      lines += Math.max(1, Math.ceil(w / lineWidth));
    }
    return lines * lineHeight;
  };
  return (htmls) => htmls.map(measureOne);
}

// 生成指定宽度的填充文本
function fill(units) {
  return '文'.repeat(Math.floor(units / 2)) + (units % 2 ? 'a' : '');
}

// 从最终渲染结果中提取 (引用目标, 显示页码) 对
function extractRenderedRefs(html) {
  const out = [];
  const re = /data-ref="([^"]+)">见第(\d+)页/g;
  let m;
  while ((m = re.exec(html))) out.push({ target: m[1], page: Number(m[2]) });
  return out;
}

test('extractRefs 解析多个引用并容忍空白', () => {
  assert.deepEqual(extractRefs('参见[[3]]与[[ 12 ]]，再见[[7]]。'), ['3', '12', '7']);
  assert.deepEqual(extractRefs('没有引用'), []);
});

test('renderBodyHtml 转义 HTML 并替换引用页码', () => {
  const html = renderBodyHtml('图<img src=x>见[[7]]。', () => 7);
  assert.ok(!html.includes('<img'), '原始 HTML 必须被转义');
  assert.ok(html.includes('见第7页'));
  const missing = renderBodyHtml('见[[99]]。', () => null);
  assert.ok(missing.includes('见第？页'));
  assert.ok(missing.includes('ref-missing'));
});

test('packEntries 贪心装页：计间距、排满为止', () => {
  // 40+10+40=90 放下，再来 10+40 超限 → 换页
  assert.deepEqual(packEntries(3, [40, 40, 40], 100, 10), [[0, 1], [2]]);
  // 超高条目独占一页
  assert.deepEqual(packEntries(2, [150, 20], 100, 10), [[0], [1]]);
  // 恰好放满
  assert.deepEqual(packEntries(2, [50, 50], 100, 0), [[0, 1]]);
});

test('computePagination：引用页码与最终分页一致（前向+后向引用）', () => {
  const measureAll = makeMeasureAll();
  const entries = [
    { id: '1', text: `开头，相关条目[[3]]。${fill(200)}` },
    { id: '2', text: `中段，回见[[1]]。${fill(200)}` },
    { id: '3', text: `结尾。${fill(200)}` },
  ];
  const r = computePagination({ entries, measureAll, capacity: 100, gap: 0 });
  assert.equal(r.stable, true);
  assert.equal(r.canPrint, true);
  // 用最终页码重渲染，逐条核对引用显示与 pageMap 一致
  for (const e of entries) {
    const html = renderEntryHtml(e, (id) => r.pageMap.get(id) ?? null);
    for (const ref of extractRenderedRefs(html)) {
      assert.equal(ref.page, r.pageMap.get(ref.target), `条目 ${e.id} 对 ${ref.target} 的引用页码不一致`);
    }
  }
});

test('页码变宽（9→10→11）导致换行时，迭代重排后引用仍一致', () => {
  // 构造：行宽 100、行高 10、页容量 10 行。
  // 条目 1 引用条目 20；其正文宽度恰为 500（1 位页码时 5 行），
  // 页码变 2 位后宽 501 → 6 行，把条目 20 从第 10 页挤到第 11 页。
  const measureAll = makeMeasureAll({ lineWidth: 100, lineHeight: 10 });
  const entries = [];
  // 条目 1：编号“1.”占 2，1 位引用“见第N页”占 7，填充 491 → 恰好 500
  entries.push({ id: '1', text: `[[20]]${fill(491)}` });
  // 条目 2..20：每条恰好 5 行（编号 2./10. 宽度不同，分别补足 500）
  for (let i = 2; i <= 20; i++) {
    const prefixW = String(i).length + 1; // “N.”
    entries.push({ id: String(i), text: fill(500 - prefixW) });
  }
  const r = computePagination({ entries, measureAll, capacity: 100, gap: 0 });

  assert.equal(r.stable, true);
  assert.ok(r.iterations >= 3, `至少需要 3 次迭代（实际 ${r.iterations} 次）`);
  assert.ok(r.iterations <= MAX_ITERATIONS);
  assert.equal(r.pages.length, 11, '页码变宽后应溢出到第 11 页');
  assert.equal(r.pageMap.get('20'), 11);
  // 最终渲染中，条目 1 必须显示“见第11页”
  const html1 = renderEntryHtml(entries[0], (id) => r.pageMap.get(id) ?? null);
  assert.ok(html1.includes('见第11页'), `条目 1 的引用应显示第 11 页，实际：${html1.slice(0, 80)}`);
  // 全部引用与分页一致
  for (const e of entries) {
    const html = renderEntryHtml(e, (id) => r.pageMap.get(id) ?? null);
    for (const ref of extractRenderedRefs(html)) {
      assert.equal(ref.page, r.pageMap.get(ref.target));
    }
  }
});

test('改稿后重新分页：删除条目，页码与引用同步更新', () => {
  const measureAll = makeMeasureAll();
  // 每条 6 行：每页只容 1 条，4 条 → 4 页；删 1 条后 → 3 页
  const make = () => [
    { id: '1', text: `相关条目[[4]]。${fill(571)}` }, // 2+8+7+2+571=590 → 6 行
    { id: '2', text: fill(588) },
    { id: '3', text: fill(588) },
    { id: '4', text: fill(588) },
  ];
  const before = computePagination({ entries: make(), measureAll, capacity: 100, gap: 0 });
  const after = computePagination({ entries: make().filter((e) => e.id !== '2'), measureAll, capacity: 100, gap: 0 });
  assert.equal(before.pages.length, 4);
  assert.equal(after.pages.length, 3, '删条目后页数应减少');
  assert.equal(before.pageMap.get('4'), 4);
  assert.equal(after.pageMap.get('4'), 3, '目标条目页码应随之更新');
  const html = renderEntryHtml(after && { id: '1', text: `相关条目[[4]]。${fill(571)}` }, (id) => after.pageMap.get(id) ?? null);
  for (const ref of extractRenderedRefs(html)) {
    assert.equal(ref.page, after.pageMap.get(ref.target));
  }
});

test('引用目标缺失：指出问题条目并禁止打印', () => {
  const measureAll = makeMeasureAll();
  const entries = [
    { id: '1', text: '详见[[99]]。' },
    { id: '2', text: '正常条目。' },
  ];
  const r = computePagination({ entries, measureAll, capacity: 100, gap: 0 });
  assert.equal(r.canPrint, false);
  const p = r.problems.find((p) => p.type === 'missing-ref');
  assert.ok(p, '应报告 missing-ref');
  assert.equal(p.entryId, '1');
  assert.equal(p.target, '99');
});

test('条目超出一页容量：指出问题条目、独占一页并禁止打印', () => {
  const measureAll = makeMeasureAll();
  const entries = [
    { id: '1', text: fill(3000) }, // 30 行 > 10 行容量
    { id: '2', text: '短条目。' },
  ];
  const r = computePagination({ entries, measureAll, capacity: 100, gap: 0 });
  assert.equal(r.canPrint, false);
  const p = r.problems.find((p) => p.type === 'oversize');
  assert.ok(p, '应报告 oversize');
  assert.equal(p.entryId, '1');
  const pageOfBig = r.pages.findIndex((idxs) => idxs.includes(0));
  assert.deepEqual(r.pages[pageOfBig], [0], '超高条目应独占一页');
});

test('编号重复：指出问题并禁止打印', () => {
  const measureAll = makeMeasureAll();
  const entries = [
    { id: '1', text: '甲' },
    { id: '1', text: '乙' },
  ];
  const r = computePagination({ entries, measureAll, capacity: 100, gap: 0 });
  assert.equal(r.canPrint, false);
  assert.ok(r.problems.some((p) => p.type === 'duplicate-id'));
});

// —— 圈选锚点：引用原子扩展 ——
test('refRanges 返回引用标记的完整区间（含括号与原有空格）', () => {
  const text = '参见[[ 7 ]]与[[12]]。';
  const ranges = refRanges(text);
  assert.equal(ranges.length, 2);
  assert.deepEqual(
    { start: ranges[0].start, end: ranges[0].end, raw: ranges[0].raw },
    { start: 2, end: 9, raw: '[[ 7 ]]' },
  );
  assert.equal(text.slice(ranges[0].start, ranges[0].end), '[[ 7 ]]');
  assert.equal(text.slice(ranges[1].start, ranges[1].end), '[[12]]');
});

test('圈到引用任一字符即选中整个 [[编号]] 标记（含原有空格）', () => {
  const text = '参见[[ 7 ]]结尾';
  // 标记区间 [2, 9)
  // 只圈中标记内的一个字符（编号“7”附近）
  assert.deepEqual(expandSelectionToAtoms(text, 4, 5), { start: 2, end: 9 });
  // 从标记内部圈到标记外的正文
  assert.deepEqual(expandSelectionToAtoms(text, 4, 11), { start: 2, end: 11 });
  // 从正文圈进标记
  assert.deepEqual(expandSelectionToAtoms(text, 0, 3), { start: 0, end: 9 });
  // 选区恰好覆盖整个标记
  assert.deepEqual(expandSelectionToAtoms(text, 2, 9), { start: 2, end: 9 });
});

test('选区仅与引用端点相接时不扩展（严格重叠）', () => {
  const text = '字[[1]]字'; // 标记 [1, 6)
  assert.deepEqual(expandSelectionToAtoms(text, 0, 1), { start: 0, end: 1 });
  assert.deepEqual(expandSelectionToAtoms(text, 6, 7), { start: 6, end: 7 });
  // 反向选区也能归一化
  assert.deepEqual(expandSelectionToAtoms(text, 5, 2), { start: 1, end: 6 });
});

test('同一标记被多次圈选、多个引用同时命中时全部扩展', () => {
  const text = '[[1]]中[[22]]'; // 标记 [0,5) 与 [6,12)
  // 圈住中间正文并蹭到两个引用各一个字符
  assert.deepEqual(expandSelectionToAtoms(text, 4, 9), { start: 0, end: 12 });
  // 无引用的普通选区原样返回
  assert.deepEqual(expandSelectionToAtoms(text, 5, 6), { start: 5, end: 6 });
});

test('正文换行（\\n）不参与引用切分，引用区间仍按原始文本偏移', () => {
  const text = '第一行\n参见[[3]]。\n末行';
  const ranges = refRanges(text);
  assert.equal(ranges[0].start, text.indexOf('[[3]]'));
  const { start, end } = expandSelectionToAtoms(text, ranges[0].start + 2, ranges[0].start + 3);
  assert.equal(text.slice(start, end), '[[3]]');
});
