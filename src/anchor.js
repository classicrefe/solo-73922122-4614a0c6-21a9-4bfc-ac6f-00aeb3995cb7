// 圈选锚点：校样 DOM 选区与原始正文偏移之间的双向换算。
//
// 校样正文（.entry-body）由 renderBodyHtml 生成，结构是下面三种节点的线性排列：
//   1) 文本节点      —— 来自原文普通字符（\n 已被替换为 <br>，故文本节点内无换行符）
//   2) <br>          —— 对应原文的一个 '\n'，占 1 个偏移、本身不可被选中为字符
//   3) <a class="ref"> —— 对应原文的整段 [[编号]] 标记（含括号与原有空格）
// 因此“版面自动折行”只是浏览器渲染行为，不产生任何节点，也不影响偏移换算。
import { refRanges, expandSelectionToAtoms } from './paginate.js';

// 依据原文 text 线性核对 bodyEl 的直接子节点序列，返回 子节点 → 分段描述 的映射。
// 渲染逻辑是确定的（REF_RE 切分 + \n→<br>），这里逐段推进 sourcePos 并断言一致。
export function buildSegmentMap(bodyEl, text) {
  const map = new Map();
  const segs = [];
  let sourcePos = 0;
  let refIdx = 0;
  const refs = refRanges(text);
  for (const child of bodyEl.childNodes) {
    let seg;
    if (child.nodeType === Node.TEXT_NODE) {
      seg = { kind: 'text', length: child.data.length, pos: sourcePos };
      sourcePos += child.data.length;
    } else if (child.nodeType === Node.ELEMENT_NODE && child.tagName === 'BR') {
      seg = { kind: 'br', length: 1, pos: sourcePos };
      sourcePos += 1;
    } else if (child.nodeType === Node.ELEMENT_NODE && child.tagName === 'A') {
      const r = refs[refIdx++];
      const length = r ? r.end - r.start : Number(child.dataset.refLen || 0);
      seg = { kind: 'ref', length, pos: sourcePos, target: r?.target ?? child.dataset.ref };
      sourcePos += length;
    } else if (child.nodeType === Node.ELEMENT_NODE && child.tagName === 'MARK') {
      // 防御：正常流程会先 unwrapMarks；万一仍有高亮包裹，跳过标记本身，
      // 其内部文本节点会作为独立子节点继续参与计数，不推进 sourcePos
      continue;
    } else {
      continue; // 理论上不会出现其他节点
    }
    map.set(child, seg);
    segs.push(seg);
  }
  if (sourcePos !== text.length) {
    // 理论上不可能：渲染与解析必须严格同构。失败时给出明确信号而非错误定位。
    console.error('圈选映射失败：DOM 与原文长度不一致', { sourcePos, len: text.length });
  }
  return { map, segs };
}

// (分段, 节点内 offset) → 原文偏移
function domPointToOffset(seg, nodeOffset) {
  if (seg.kind === 'ref') {
    // 引用在 DOM 中是原子节点：边界 0 → 标记起点，其余 → 标记终点
    return nodeOffset === 0 ? seg.pos : seg.pos + seg.length;
  }
  return seg.pos + Math.max(0, Math.min(nodeOffset, seg.length));
}

// 把校样中的 DOM Range 换算为原文的 {start,end} 偏移，并按引用原子扩展。
// 返回 null 表示选区不在某条目的 .entry-body 内（例如圈到了条目编号）。
export function rangeToSourceOffsets(bodyEl, text, range) {
  if (!bodyEl.contains(range.startContainer) || !bodyEl.contains(range.endContainer)) {
    return null;
  }
  const { map } = buildSegmentMap(bodyEl, text);
  const startSeg = map.get(range.startContainer);
  const endSeg = map.get(range.endContainer);
  if (!startSeg || !endSeg) return null;

  const rawStart = domPointToOffset(startSeg, range.startOffset);
  const rawEnd = domPointToOffset(endSeg, range.endOffset);
  const { start, end } = expandSelectionToAtoms(text, rawStart, rawEnd);
  return { start, end, collapsed: start === end };
}

// 原文偏移 → (DOM 节点, 节点内 offset)，供反向定位与高亮使用。
// preferEnd：偏移同时是多个分段边界时，优先取前一段的终点（用于 range 的 end）。
export function sourceOffsetToDomPoint(bodyEl, text, offset, preferEnd = false) {
  const { map } = buildSegmentMap(bodyEl, text);
  const children = [...map.keys()];
  const segs = [...map.values()];
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i];
    const segStart = seg.pos;
    const segEnd = seg.pos + seg.length;
    if (offset > segStart && offset < segEnd) {
      if (seg.kind === 'ref') return { node: children[i], nodeOffset: 1 };
      return { node: children[i], nodeOffset: offset - segStart };
    }
    if (offset === segStart) {
      // 边界：preferEnd 且前一段可承载光标时落在前一段末尾
      if (preferEnd && i > 0) {
        const prev = segs[i - 1];
        if (prev.kind === 'text') return { node: children[i - 1], nodeOffset: prev.length };
        if (prev.kind === 'ref') return { node: children[i - 1], nodeOffset: 1 };
        if (prev.kind === 'br') return { node: children[i], nodeOffset: 0 };
      }
      if (seg.kind === 'ref') return { node: children[i], nodeOffset: 0 };
      return { node: children[i], nodeOffset: 0 };
    }
    if (offset === segEnd && i === segs.length - 1) {
      if (seg.kind === 'ref') return { node: children[i], nodeOffset: 1 };
      return { node: children[i], nodeOffset: seg.length };
    }
  }
  // 兜底：挂到最后一个可放光标的节点
  const last = children[children.length - 1];
  if (!last) return null;
  if (last.nodeType === Node.TEXT_NODE) return { node: last, nodeOffset: last.data.length };
  return { node: last, nodeOffset: 1 };
}

// 用原文偏移在校样上构造 DOM Range（用于重排后重新高亮圈选处）
export function sourceOffsetsToRange(bodyEl, text, start, end) {
  const a = sourceOffsetToDomPoint(bodyEl, text, start, false);
  const b = sourceOffsetToDomPoint(bodyEl, text, end, true);
  if (!a || !b) return null;
  const range = document.createRange();
  try {
    range.setStart(a.node, a.nodeOffset);
    range.setEnd(b.node, b.nodeOffset);
  } catch {
    return null;
  }
  return range;
}

// 找到包含节点的条目元素及其正文容器
export function locateEntry(node) {
  const el = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
  const entry = el?.closest?.('.entry');
  if (!entry) return null;
  const body = entry.querySelector('.entry-body');
  if (!body || !body.contains(node)) return { entry, body: null };
  return { entry, body };
}

// 把高亮 <mark class="circle"> 解包回普通节点，恢复“文本/<br>/<a> 线性排列”的
// 规范结构。圈选记录与偏移换算都基于规范结构，故读取选区前必须先解包旧高亮。
// mark 内的文本/元素节点只是被重新挂载（未被删除），浏览器会据此修正活动选区。
export function unwrapMarks(root) {
  root.querySelectorAll('mark.circle').forEach((mark) => {
    const frag = document.createDocumentFragment();
    while (mark.firstChild) frag.appendChild(mark.firstChild);
    mark.replaceWith(frag);
  });
}
