import './style.css';
import {
  MAX_ENTRIES,
  computePagination,
  renderEntryHtml,
  escapeHtml,
  expandSelectionToAtoms,
} from './paginate.js';
import { buildSample } from './sample.js';
import { rangeToSourceOffsets, sourceOffsetsToRange, locateEntry, unwrapMarks } from './anchor.js';

const LS_KEY = 'catalog-proof.entries.v1';
const LS_ANCHOR_KEY = 'catalog-proof.anchor.v1';
const GAP_MM = 5; // 条目间距，与 CSS 中 .entry 的 margin-bottom 一致

const editorEl = document.getElementById('editor');
const proofEl = document.getElementById('proof');
const problemsEl = document.getElementById('problems');
const statusEl = document.getElementById('status');
const counterEl = document.getElementById('counter');
const btnAdd = document.getElementById('btnAdd');
const btnSample = document.getElementById('btnSample');
const btnClear = document.getElementById('btnClear');
const btnPrint = document.getElementById('btnPrint');

// —— 隐藏测量宿主：与真实页面完全相同的 content 盒（同宽同高、同样式） ——
const measureHost = document.createElement('div');
measureHost.className = 'measure-host';
measureHost.setAttribute('aria-hidden', 'true');
measureHost.innerHTML = '<div class="page"><div class="content"></div></div>';
document.body.appendChild(measureHost);
const measureContent = measureHost.querySelector('.content');

const CONTENT_W_MM = 210 - 2 * 18; // A4 宽减左右页边距
const pxPerMm = () => measureContent.clientWidth / CONTENT_W_MM;
const capacityPx = () => measureContent.clientHeight;
const gapPx = () => GAP_MM * pxPerMm();

function measureAll(htmls) {
  measureContent.innerHTML = htmls.join('');
  const heights = Array.from(measureContent.children, (el) => el.offsetHeight);
  measureContent.innerHTML = '';
  return heights;
}

// —— 状态 ——
let uidSeq = 1;
function makeUid() {
  // 内部身份：编号可改、条目可删，uid 只在条目存活期间保持不变
  const uid = `u${uidSeq}`;
  uidSeq += 1;
  return uid;
}

// 已存在条目（如从旧 localStorage 载入、可能自带 uid）占用过的最大序号，
// 据此推进 uidSeq，避免新建条目与既有 uid 撞号
function bumpUidSeq(existing) {
  for (const e of existing) {
    const m = /^u(\d+)$/.exec(e?.uid ?? '');
    if (m) uidSeq = Math.max(uidSeq, Number(m[1]) + 1);
  }
}

// 给条目补齐内部身份与修订号：
//   uid —— 稳定身份（删除后新建即使重用编号也会得到新 uid）
//   rev —— 修订计数；编号或正文的任何改动（含改回原样）都会令其 +1
function hydrateEntry(e) {
  const uid = typeof e.uid === 'string' && e.uid ? e.uid : makeUid();
  return {
    uid,
    rev: Number.isInteger(e.rev) ? e.rev : 0,
    id: String(e.id ?? ''),
    text: String(e.text ?? ''),
  };
}

function defaultEntries() {
  return [
    { id: '1', text: '本图录为分页校样演示。正文可引用其他条目，写作 [[编号]]，例如：相关条目[[2]]与[[3]]，页码由系统自动填入。' },
    { id: '2', text: '增删或修改条目后，全卷立即重新分页，引用处的页码随之更新；页码位数变宽导致换行时，引用与分页仍保持一致。' },
    { id: '3', text: '在校样中点按“见第N页”可跳转到目标条目；打印沿用屏幕上的分页结果。' },
  ].map(hydrateEntry);
}

function loadEntries() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return null;
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr) || !arr.length) return null;
    if (!arr.every((e) => e && typeof e.id === 'string' && typeof e.text === 'string')) return null;
    const sliced = arr.slice(0, MAX_ENTRIES);
    bumpUidSeq(sliced); // 先推进序号，再补 uid，确保不撞号
    return sliced.map(hydrateEntry);
  } catch {
    return null;
  }
}

let entries = loadEntries() || defaultEntries();
let lastResult = null;

// —— 圈选锚点 ——
// { uid, start, end, snapshotId, snapshotText, rev, at }
// 记录的是“这份校样排出时”的条目身份与原文偏移；重排后据此回到原处。
let anchor = loadAnchor();

function loadAnchor() {
  try {
    const raw = localStorage.getItem(LS_ANCHOR_KEY);
    if (!raw) return null;
    const a = JSON.parse(raw);
    if (!a || typeof a.uid !== 'string' || typeof a.start !== 'number' || typeof a.end !== 'number') return null;
    if (typeof a.snapshotText !== 'string' || typeof a.snapshotId !== 'string') return null;
    return a;
  } catch {
    return null;
  }
}

function persistAnchor() {
  try {
    if (anchor) localStorage.setItem(LS_ANCHOR_KEY, JSON.stringify(anchor));
    else localStorage.removeItem(LS_ANCHOR_KEY);
  } catch {
    /* 存储不可用时忽略 */
  }
}

function save() {
  try {
    localStorage.setItem(LS_KEY, JSON.stringify(entries));
  } catch {
    /* 存储不可用时忽略 */
  }
}

// —— 编辑器 ——
function nextId() {
  const used = new Set(entries.map((e) => e.id));
  for (let i = 1; ; i++) if (!used.has(String(i))) return String(i);
}

function autoGrow(ta) {
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 400) + 'px';
}

function rebuildEditor() {
  editorEl.innerHTML = '';
  entries.forEach((entry, idx) => {
    const row = document.createElement('div');
    row.className = 'ed-row';
    row.dataset.id = entry.id;
    row.dataset.uid = entry.uid;

    const head = document.createElement('div');
    head.className = 'ed-head';

    const idInput = document.createElement('input');
    idInput.className = 'ed-id';
    idInput.value = entry.id;
    idInput.title = '条目编号（引用时用）';
    idInput.addEventListener('input', () => {
      const next = idInput.value.trim();
      if (next === entry.id) return;
      entry.id = next;
      entry.rev += 1; // 编号改动即修订（改回原样也一样）
      row.dataset.id = entry.id;
      scheduleLayout();
    });

    const flag = document.createElement('span');
    flag.className = 'ed-flag';
    flag.hidden = true;

    const del = document.createElement('button');
    del.className = 'ed-del';
    del.type = 'button';
    del.textContent = '删除';
    del.addEventListener('click', () => {
      entries.splice(idx, 1);
      if (!entries.length) entries.push(hydrateEntry({ id: '1', text: '' }));
      rebuildEditor();
      layout();
    });

    head.append(idInput, flag, del);

    const ta = document.createElement('textarea');
    ta.className = 'ed-text';
    ta.rows = 4;
    ta.value = entry.text;
    ta.placeholder = '正文。引用其他条目写作 [[编号]]，例如：相关条目[[7]]。';
    ta.addEventListener('input', () => {
      if (ta.value === entry.text) return;
      entry.text = ta.value;
      entry.rev += 1; // 正文改动即修订（改回原样也一样）
      autoGrow(ta);
      scheduleLayout();
    });

    row.append(head, ta);
    editorEl.appendChild(row);
    autoGrow(ta);
  });
  counterEl.textContent = `${entries.length} / ${MAX_ENTRIES} 条`;
  btnAdd.disabled = entries.length >= MAX_ENTRIES;
}

// —— 排版 ——
let layoutTimer = 0;
function scheduleLayout() {
  clearTimeout(layoutTimer);
  layoutTimer = setTimeout(layout, 120);
}

function layout() {
  const result = computePagination({
    entries,
    measureAll,
    capacity: capacityPx(),
    gap: gapPx(),
  });
  lastResult = result;
  renderProof(result);
  renderProblems(result);
  save();
}

function renderProof(result) {
  const { pages, pageMap, heights } = result;
  if (!entries.length) {
    proofEl.innerHTML = '<p class="empty">暂无条目</p>';
    statusEl.textContent = '';
    return;
  }
  const cap = capacityPx();
  const pageOf = (id) => pageMap.get(id) ?? null;
  proofEl.innerHTML = pages
    .map((idxs, pi) => {
      const overflow = idxs.some((i) => heights[i] > cap);
      const items = idxs.map((i) => renderEntryHtml(entries[i], pageOf)).join('');
      return (
        `<section class="page${overflow ? ' page-overflow' : ''}">` +
        `<div class="content">${items}</div>` +
        `<footer class="page-no">第 ${pi + 1} 页</footer>` +
        `</section>`
      );
    })
    .join('');
  statusEl.textContent =
    `共 ${pages.length} 页 · 分页迭代 ${result.iterations} 次` +
    (result.stable ? '收敛' : '（未收敛）');
  // 重排后 DOM 已重建：若圈选锚点仍有效，按原文偏移重新高亮
  applyAnchorHighlight();
}

function renderProblems(result) {
  const { problems, canPrint } = result;
  document.body.classList.toggle('print-paused', !canPrint);
  btnPrint.disabled = !canPrint;
  btnPrint.title = canPrint ? '' : '存在问题条目，已暂停打印';

  if (problems.length) {
    problemsEl.hidden = false;
    problemsEl.innerHTML =
      '<strong>发现问题，已暂停打印：</strong><ul>' +
      problems.map((p) => `<li>${escapeHtml(p.message)}</li>`).join('') +
      '</ul>';
  } else {
    problemsEl.hidden = true;
    problemsEl.innerHTML = '';
  }

  const badIds = new Set(problems.filter((p) => p.entryId != null).map((p) => p.entryId));
  editorEl.querySelectorAll('.ed-row').forEach((row) => {
    const isBad = badIds.has(row.dataset.id);
    row.classList.toggle('ed-bad', isBad);
    const flag = row.querySelector('.ed-flag');
    flag.hidden = !isBad;
    if (isBad) flag.textContent = '⚠ 有问题';
  });
}

// —— 工具栏 ——
btnAdd.addEventListener('click', () => {
  if (entries.length >= MAX_ENTRIES) return;
  entries.push(hydrateEntry({ id: nextId(), text: '' }));
  rebuildEditor();
  layout();
  const areas = editorEl.querySelectorAll('.ed-text');
  areas[areas.length - 1]?.focus();
});

btnSample.addEventListener('click', () => {
  if (!window.confirm('载入示例将覆盖当前全部条目，继续？')) return;
  replaceAllEntries(buildSample());
});

btnClear.addEventListener('click', () => {
  if (!window.confirm('清空全部条目？')) return;
  replaceAllEntries([{ id: '1', text: '' }]);
});

// 整体替换条目（载入示例/清空/测试钩子）：旧 uid 全部作废，
// 即使编号与正文与之前相同，旧圈选锚点也不能再用，必须重新圈选。
function replaceAllEntries(list) {
  entries = list.slice(0, MAX_ENTRIES).map((e) =>
    hydrateEntry({ id: String(e.id), text: String(e.text) }));
  clearAnchor();
  rebuildEditor();
  layout();
}

btnPrint.addEventListener('click', () => {
  if (!lastResult?.canPrint) return;
  window.print();
});

// —— 圈选锚点：记录 / 校验 / 回正文 ——
const btnBack = document.getElementById('btnBack');
const anchorMsgEl = document.getElementById('anchorMsg');
let msgTimer = 0;

function showAnchorMsg(text, kind = 'info') {
  anchorMsgEl.hidden = false;
  anchorMsgEl.className = `anchor-msg anchor-${kind}`;
  anchorMsgEl.textContent = text;
  clearTimeout(msgTimer);
  if (kind === 'info') {
    msgTimer = setTimeout(() => {
      anchorMsgEl.hidden = true;
      anchorMsgEl.textContent = '';
    }, 4000);
  }
}

function clearAnchorMsg() {
  clearTimeout(msgTimer);
  anchorMsgEl.hidden = true;
  anchorMsgEl.textContent = '';
  anchorMsgEl.className = 'anchor-msg';
}

function syncBackButton() {
  btnBack.disabled = !anchor;
  btnBack.title = anchor ? '' : '先在校样中圈出要修改的文字';
}

function clearAnchor() {
  anchor = null;
  persistAnchor();
  unwrapMarks(proofEl); // 移除校样高亮
  syncBackButton();
  clearAnchorMsg();
  window.getSelection()?.removeAllRanges();
}

// 校验锚点是否仍可回到“原处”。返回 { ok, entry, reason }。
// 失效条件（任一成立即要求重新圈选）：
//   1) 圈中的条目已删除（uid 不存在；删除后重用编号也一样，因为 uid 是新的）
//   2) 条目编号或正文在校样排出后被改过（rev 变化；改回原样也一样）
function resolveAnchor() {
  if (!anchor) return { ok: false, reason: 'none' };
  const entry = entries.find((e) => e.uid === anchor.uid);
  if (!entry) return { ok: false, reason: 'deleted' };
  if (entry.rev !== anchor.rev) return { ok: false, reason: 'changed' };
  // 双保险：rev 相同时快照必然一致；不一致说明数据被外部改写
  if (entry.id !== anchor.snapshotId || entry.text !== anchor.snapshotText) {
    return { ok: false, reason: 'changed' };
  }
  if (anchor.start < 0 || anchor.end > entry.text.length || anchor.start >= anchor.end) {
    return { ok: false, reason: 'changed' };
  }
  return { ok: true, entry };
}

// 校样重排后按原文偏移重新高亮圈选处；锚点失效则移除高亮（提示在点击回改时给出）
function applyAnchorHighlight() {
  unwrapMarks(proofEl);

  if (!anchor) {
    syncBackButton();
    return;
  }
  const state = resolveAnchor();
  if (!state.ok) {
    syncBackButton();
    return;
  }
  const entryEl = proofEl.querySelector(`.entry[data-uid="${CSS.escape(anchor.uid)}"]`);
  const bodyEl = entryEl?.querySelector('.entry-body');
  if (!entryEl || !bodyEl) {
    syncBackButton();
    return;
  }
  const range = sourceOffsetsToRange(bodyEl, state.entry.text, anchor.start, anchor.end);
  if (!range) return;
  try {
    // surroundContents 不能跨节点，抽取节点后包裹 mark
    const frag = range.extractContents();
    const mark = document.createElement('mark');
    mark.className = 'circle';
    mark.appendChild(frag);
    range.insertNode(mark);
  } catch {
    // 个别边界（恰好跨 br）退化为原生选区高亮
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }
  syncBackButton();
}

// 记录校样中的当前选区为圈选锚点
function captureSelection() {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return; // 纯点击/失焦：不动现有锚点
  const range = sel.getRangeAt(0);
  const located = locateEntry(range.startContainer);
  if (!located || !located.body) {
    showAnchorMsg('请在单条条目正文内圈选（条目编号不可圈选）。', 'warn');
    return;
  }
  if (!located.body.contains(range.endContainer)) {
    showAnchorMsg('一次只能圈选同一条条目正文中的一处。', 'warn');
    return;
  }
  const entry = entries.find((e) => e.uid === located.entry.dataset.uid);
  if (!entry) return;
  // 先把旧高亮解包为规范结构，再读取偏移（mark 会改变 DOM 层级，干扰分段映射）
  unwrapMarks(located.body);
  const off = rangeToSourceOffsets(located.body, entry.text, range);
  if (!off || off.collapsed) {
    if (off?.collapsed) showAnchorMsg('圈选内容为空，请重新拖选要修改的文字。', 'warn');
    return;
  }
  anchor = {
    uid: entry.uid,
    start: off.start,
    end: off.end,
    snapshotId: entry.id,
    snapshotText: entry.text,
    rev: entry.rev,
    at: Date.now(),
  };
  persistAnchor();
  syncBackButton();
  showAnchorMsg(`已圈选条目 ${entry.id} 的一处文字（${off.end - off.start} 字），可点「回正文修改」。`, 'info');
  // 先清掉浏览器活动选区：高亮由 applyAnchorHighlight 依据锚点偏移另建独立 Range，
  // 不能在活动 Range 上抽取 DOM（会抽走边界节点、令选区塌缩并被后续事件误判为空圈选）
  window.getSelection()?.removeAllRanges();
  applyAnchorHighlight();
}

// 「回正文修改」：回到编辑器，在原文 textarea 中精确选中圈处
function backToEditor() {
  if (!anchor) {
    showAnchorMsg('请先在校样中圈出要修改的文字。', 'warn');
    return;
  }
  const state = resolveAnchor();
  if (!state.ok) {
    const reason = state.reason === 'deleted'
      ? '所圈条目已删除（或编号已被其他条目重用），请重新圈选。'
      : '所圈条目的编号或正文自这份校样排出后已改过（即使改回原样也需重圈），请重新圈选。';
    showAnchorMsg(reason, 'error');
    // 失效锚点不再保留高亮
    unwrapMarks(proofEl);
    return;
  }
  const row = editorEl.querySelector(`.ed-row[data-uid="${CSS.escape(anchor.uid)}"]`);
  const ta = row?.querySelector('.ed-text');
  if (!row || !ta) {
    showAnchorMsg('编辑器中找不到对应条目，请重新圈选。', 'error');
    return;
  }
  row.scrollIntoView({ behavior: 'smooth', block: 'center' });
  ta.focus();
  ta.setSelectionRange(anchor.start, anchor.end);
  // textarea 的选择不会自动滚动到可视位置
  const approxLine = ta.value.slice(0, anchor.start).split('\n').length;
  const lineHeight = ta.scrollHeight / Math.max(1, ta.value.split('\n').length);
  ta.scrollTop = Math.max(0, (approxLine - 2) * lineHeight);
  row.classList.remove('ed-target');
  void row.offsetWidth;
  row.classList.add('ed-target');
  showAnchorMsg(`已在编辑器选中条目 ${state.entry.id} 的圈选文字，可直接修改。`, 'info');
}

// —— 校样交互：圈选记录 + 引用跳转 ——
// 拖选结束（鼠标/触摸/键盘）时记录圈选；纯点击（无选区）不影响引用跳转。
proofEl.addEventListener('mouseup', () => {
  // 等待浏览器把当前选区落地
  setTimeout(captureSelection, 0);
});
proofEl.addEventListener('keyup', (ev) => {
  if (ev.shiftKey || ev.key.startsWith('Arrow')) captureSelection();
});
proofEl.addEventListener('touchend', () => {
  setTimeout(captureSelection, 0);
});

btnBack.addEventListener('click', backToEditor);

proofEl.addEventListener('click', (ev) => {
  // 正在拖选（存在非折叠选区）时不做引用跳转
  const sel = window.getSelection();
  if (sel && !sel.isCollapsed) return;
  const a = ev.target.closest('a.ref');
  if (!a) return;
  const id = a.dataset.ref;
  const target = proofEl.querySelector(`[data-entry-id="${CSS.escape(id)}"]`);
  if (!target) return;
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  target.classList.remove('flash');
  void target.offsetWidth; // 重新触发动画
  target.classList.add('flash');
});

window.addEventListener('beforeprint', () => {
  if (lastResult && !lastResult.canPrint) {
    // 打印内容已由 CSS 切换为“打印已暂停”提示页
    console.warn('存在问题条目，打印已暂停。');
  }
});

// 字体加载完成后重排一次，避免字体替换造成的高度误差
if (document.fonts?.ready) {
  document.fonts.ready.then(() => layout());
}

rebuildEditor();
layout();
syncBackButton();

// 测试钩子：供端到端脚本驱动与读取排版结果
window.__proof = {
  setEntries(list) {
    replaceAllEntries(
      list.map((e) => ({ id: String(e.id), text: String(e.text) })),
    );
  },
  get result() {
    return lastResult;
  },
  // 圈选/回改测试钩子
  get anchor() {
    return anchor;
  },
  // 用原始正文偏移直接记录圈选（模拟拖选）
  setAnchorByOffsets(uid, start, end) {
    const entry = entries.find((e) => e.uid === uid);
    if (!entry) return false;
    anchor = {
      uid: entry.uid,
      start,
      end,
      snapshotId: entry.id,
      snapshotText: entry.text,
      rev: entry.rev,
      at: Date.now(),
    };
    persistAnchor();
    applyAnchorHighlight();
    return true;
  },
  backToEditor,
  resolveAnchor,
  clearAnchor,
  // 模拟一次真实拖选：在指定条目的正文 DOM 上按偏移建立选区并触发记录。
  // 偏移落在引用标记内部时，先按原子规则扩展到整个 [[..]]，与真实拖选一致。
  captureFromOffsets(uid, start, end) {
    const entry = entries.find((e) => e.uid === uid);
    const entryEl = proofEl.querySelector(`.entry[data-uid="${CSS.escape(uid)}"]`);
    const bodyEl = entryEl?.querySelector('.entry-body');
    if (!entry || !bodyEl) return false;
    unwrapMarks(bodyEl); // 还原规范结构后再按偏移建 Range
    const atom = expandSelectionToAtoms(entry.text, start, end);
    const range = sourceOffsetsToRange(bodyEl, entry.text, atom.start, atom.end);
    if (!range) return false;
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    captureSelection();
    return true;
  },
  entryByUid(uid) {
    return entries.find((e) => e.uid === uid) ?? null;
  },
  anchorMessage() {
    return { hidden: anchorMsgEl.hidden, kind: anchorMsgEl.className, text: anchorMsgEl.textContent };
  },
};
