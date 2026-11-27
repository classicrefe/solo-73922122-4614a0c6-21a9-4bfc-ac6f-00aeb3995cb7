// 分页核心：纯函数，不依赖 DOM，便于单元测试。
// 高度测量由外部注入（浏览器里用隐藏 DOM 测量，测试里用模拟测量器）。

export const MAX_ENTRIES = 40;
export const MAX_ITERATIONS = 24;

// 引用语法：[[编号]]，编号内允许空白，如 [[ 7 ]]
export const REF_RE = /\[\[\s*([^\[\]\s]+)\s*\]\]/g;

// 正文中的全部引用标记区间（基于原始正文偏移，[start, end) 含括号与原有空格）
export function refRanges(text) {
  const out = [];
  for (const m of text.matchAll(REF_RE)) {
    out.push({ start: m.index, end: m.index + m[0].length, target: m[1], raw: m[0] });
  }
  return out;
}

// 把校样选区（基于原始正文的 [start, end) 偏移）扩展为“原子选区”：
// 只要选区与某个 [[编号]] 标记有任何字符重叠（含标记内的空格），
// 就把边界扩展到该标记的整段范围（含原有空格）。纯函数，便于单元测试。
export function expandSelectionToAtoms(text, start, end) {
  const len = text.length;
  start = Math.max(0, Math.min(start, len));
  end = Math.max(0, Math.min(end, len));
  if (end < start) [start, end] = [end, start];
  for (const r of refRanges(text)) {
    // 区间相交（仅端点相接不算重叠）
    if (start < r.end && end > r.start) {
      start = Math.min(start, r.start);
      end = Math.max(end, r.end);
    }
  }
  return { start, end };
}

export function extractRefs(text) {
  const refs = [];
  for (const m of text.matchAll(REF_RE)) refs.push(m[1]);
  return refs;
}

export function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

// 把条目正文渲染为 HTML：[[编号]] → “见第N页”。
// pageOf(id) 返回页码（number）或 null（目标缺失）。
export function renderBodyHtml(text, pageOf) {
  let out = '';
  let last = 0;
  for (const m of text.matchAll(REF_RE)) {
    out += escapeHtml(text.slice(last, m.index));
    const id = m[1];
    const page = pageOf(id);
    if (page == null) {
      out += `<a class="ref ref-missing" data-ref="${escapeHtml(id)}" title="目标条目不存在">见第？页</a>`;
    } else {
      out += `<a class="ref" data-ref="${escapeHtml(id)}">见第${page}页</a>`;
    }
    last = m.index + m[0].length;
  }
  out += escapeHtml(text.slice(last));
  return out.replace(/\n/g, '<br>');
}

export function renderEntryHtml(entry, pageOf) {
  return (
    `<div class="entry" data-entry-id="${escapeHtml(entry.id)}" data-uid="${escapeHtml(entry.uid ?? '')}">` +
    `<span class="entry-no">${escapeHtml(entry.id)}.</span>` +
    `<span class="entry-body">${renderBodyHtml(entry.text, pageOf)}</span>` +
    `</div>`
  );
}

// 整条贪心装页：按稿件顺序，条目不可拆分，每页排满能容纳的条目。
// heights[i] 为条目 i 的高度；capacity 为单页内容区高度；gap 为条目间距。
// 返回页数组，每页是条目下标数组。超高条目独占一页（由调用方标记为错误）。
export function packEntries(count, heights, capacity, gap) {
  const pages = [];
  let current = [];
  let used = 0;
  for (let i = 0; i < count; i++) {
    const need = (current.length ? gap : 0) + heights[i];
    if (current.length && used + need > capacity) {
      pages.push(current);
      current = [];
      used = 0;
    }
    const needFresh = (current.length ? gap : 0) + heights[i];
    current.push(i);
    used += needFresh;
  }
  if (current.length) pages.push(current);
  return pages;
}

function mapsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
}

// 分页主流程（不动点迭代）：
// 1) 以页码猜测值渲染全部条目（引用处显示“见第N页”，占位宽度随 N 的位数变化）；
// 2) 测量条目高度并整条装页，得到各条目实际页码；
// 3) 若实际页码与猜测不同，用新页码重渲染重排，直到稳定。
// 页码从全 1 起步，且“见第N页”宽度随 N 单调不减，故迭代单调收敛。
//
// 参数：
//   entries   [{id, text}]
//   measureAll(htmls) -> 每个 html 的渲染高度（与 capacity 同单位）
//   capacity  单页内容区高度
//   gap       条目间距
// 返回 { pages, pageMap, heights, problems, stable, iterations, canPrint }
export function computePagination({ entries, measureAll, capacity, gap }) {
  const problems = [];

  const idCount = new Map();
  for (const e of entries) idCount.set(e.id, (idCount.get(e.id) || 0) + 1);
  const dupIds = new Set([...idCount].filter(([, c]) => c > 1).map(([id]) => id));
  const knownIds = new Set(entries.map((e) => e.id));

  for (const e of entries) {
    if (!e.id) {
      problems.push({ entryId: e.id, type: 'empty-id', message: '存在编号为空的条目' });
    } else if (dupIds.has(e.id)) {
      problems.push({ entryId: e.id, type: 'duplicate-id', message: `条目编号「${e.id}」重复` });
    }
    for (const r of extractRefs(e.text)) {
      if (!knownIds.has(r)) {
        problems.push({ entryId: e.id, type: 'missing-ref', target: r, message: `条目 ${e.id || '(空编号)'} 引用了不存在的条目「${r}」` });
      } else if (dupIds.has(r)) {
        problems.push({ entryId: e.id, type: 'ambiguous-ref', target: r, message: `条目 ${e.id || '(空编号)'} 引用的编号「${r}」重复，无法确定页码` });
      }
    }
  }

  let pageMap = new Map(entries.map((e) => [e.id, 1]));
  let heights = entries.map(() => 0);
  let pages = [];
  let iterations = 0;
  let stable = false;

  for (iterations = 1; iterations <= MAX_ITERATIONS; iterations++) {
    const htmls = entries.map((e) => renderEntryHtml(e, (id) => pageMap.get(id) ?? null));
    heights = measureAll(htmls);
    pages = packEntries(entries.length, heights, capacity, gap);
    const next = new Map();
    pages.forEach((idxs, pi) => idxs.forEach((i) => next.set(entries[i].id, pi + 1)));
    if (mapsEqual(next, pageMap)) {
      pageMap = next;
      stable = true;
      break;
    }
    pageMap = next;
  }
  if (!stable) {
    problems.push({ entryId: null, type: 'unstable', message: `分页在 ${MAX_ITERATIONS} 次迭代内未收敛` });
  }

  entries.forEach((e, i) => {
    if (heights[i] > capacity) {
      problems.push({ entryId: e.id, type: 'oversize', message: `条目 ${e.id || '(空编号)'} 高度超过一页容量，无法整条排入` });
    }
  });

  return {
    pages,
    pageMap,
    heights,
    problems,
    stable,
    iterations,
    canPrint: problems.length === 0,
  };
}
