import './style.css';
import {
  MAX_ENTRIES,
  computePagination,
  renderEntryHtml,
  escapeHtml,
} from './paginate.js';
import { buildSample } from './sample.js';

const LS_KEY = 'catalog-proof.entries.v1';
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
function defaultEntries() {
  return [
    { id: '1', text: '本图录为分页校样演示。正文可引用其他条目，写作 [[编号]]，例如：相关条目[[2]]与[[3]]，页码由系统自动填入。' },
    { id: '2', text: '增删或修改条目后，全卷立即重新分页，引用处的页码随之更新；页码位数变宽导致换行时，引用与分页仍保持一致。' },
    { id: '3', text: '在校样中点按“见第N页”可跳转到目标条目；打印沿用屏幕上的分页结果。' },
  ];
}

function loadEntries() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (!raw) return null;
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr) || !arr.length) return null;
    if (!arr.every((e) => e && typeof e.id === 'string' && typeof e.text === 'string')) return null;
    return arr.slice(0, MAX_ENTRIES);
  } catch {
    return null;
  }
}

let entries = loadEntries() || defaultEntries();
let lastResult = null;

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

    const head = document.createElement('div');
    head.className = 'ed-head';

    const idInput = document.createElement('input');
    idInput.className = 'ed-id';
    idInput.value = entry.id;
    idInput.title = '条目编号（引用时用）';
    idInput.addEventListener('input', () => {
      entry.id = idInput.value.trim();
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
      if (!entries.length) entries.push({ id: '1', text: '' });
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
      entry.text = ta.value;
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
  entries.push({ id: nextId(), text: '' });
  rebuildEditor();
  layout();
  const areas = editorEl.querySelectorAll('.ed-text');
  areas[areas.length - 1]?.focus();
});

btnSample.addEventListener('click', () => {
  if (!window.confirm('载入示例将覆盖当前全部条目，继续？')) return;
  entries = buildSample();
  rebuildEditor();
  layout();
});

btnClear.addEventListener('click', () => {
  if (!window.confirm('清空全部条目？')) return;
  entries = [{ id: '1', text: '' }];
  rebuildEditor();
  layout();
});

btnPrint.addEventListener('click', () => {
  if (!lastResult?.canPrint) return;
  window.print();
});

// —— 引用跳转 ——
proofEl.addEventListener('click', (ev) => {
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

// 测试钩子：供端到端脚本驱动与读取排版结果
window.__proof = {
  setEntries(list) {
    entries = list.slice(0, MAX_ENTRIES).map((e) => ({ id: String(e.id), text: String(e.text) }));
    rebuildEditor();
    layout();
  },
  get result() {
    return lastResult;
  },
};
