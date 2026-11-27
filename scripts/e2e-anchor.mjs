// 端到端实测：校样圈选 → 回正文定位。
// 覆盖：
//  1) 圈普通文字（相同字句多次出现，按圈到的位置区分）
//  2) 版面自动折行不算正文换行（跨视觉行拖选仍精确定位）
//  3) 圈到引用任一字符 → 选中整个 [[编号]]（含原有空格）
//  4) 别的条目改动导致重排/挪页/页码变化后，仍可回到原处
//  5) 换页（圈选条目被排到另一页）后的定位
//  6) 所圈条目正文改过（含改回原样）→ 提示重新圈选
//  7) 所圈条目编号改过 → 提示重新圈选
//  8) 条目删除、编号被重用 → 提示重新圈选
//  9) 校样引用跳转仍然可用
// 运行：先启动预览服务（npm run preview -- --port 4173），再 node scripts/e2e-anchor.mjs
import { chromium } from 'playwright';

const BASE = process.env.BASE || 'http://127.0.0.1:4173';

let failures = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ` —— ${detail}` : ''}`);
  if (!cond) failures++;
}

function waitForServer(url, timeoutMs = 20000) {
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      try {
        const r = await fetch(url);
        if (r.ok) return resolve();
      } catch { /* 未就绪 */ }
      if (Date.now() - t0 > timeoutMs) return reject(new Error('server timeout'));
      setTimeout(tick, 300);
    };
    tick();
  });
}

await waitForServer(BASE);
// 受 cgroup pids.max 限制的环境（如受限容器）可设 LOW_PIDS=1，
// 用单进程模式把线程数压到配额内；正常环境使用默认多进程启动。
const launchArgs = process.env.LOW_PIDS
  ? ['--no-sandbox', '--disable-gpu', '--single-process', '--no-zygote', '--disable-dev-shm-usage']
  : ['--no-sandbox', '--font-render-hint=none'];
const browser = await chromium.launch({ args: launchArgs });
const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
page.on('dialog', (d) => d.accept());
await page.goto(BASE, { waitUntil: 'networkidle' });

// —— 构造可控稿件：多条含相同字句；条目 1 引用条目 3（带空格，验证含空格选中）——
await page.evaluate(() => {
  window.__proof.setEntries([
    { id: '1', text: '相同字句在这里第一次出现，参见[[ 3 ]]。后面再说一次相同字句。' },
    { id: '2', text: '第二条正文，用于把版面撑出换页效果。' + '填充文字。'.repeat(40) },
    { id: '3', text: '被引用的目标条目。' },
    { id: '4', text: '第四条，含相同字句用于重复匹配验证。' },
  ]);
});
await page.waitForTimeout(300);

const domInfo = await page.evaluate(() => {
  const pages = [...document.querySelectorAll('.proof .page')];
  const pageOf = {};
  pages.forEach((p, i) => p.querySelectorAll('.entry').forEach((e) => {
    pageOf[e.dataset.entryId] = i + 1;
  }));
  return { pageCount: pages.length, pageOf };
});
check('稿件正常排入校样', domInfo.pageCount >= 1, `页数=${domInfo.pageCount}`);

const uid1 = await page.evaluate(() => window.__proof.entryByUid
  ? document.querySelector('.ed-row[data-uid]').dataset.uid
  : null);
check('条目具有稳定内部 uid', !!uid1, `uid1=${uid1}`);

// —— 场景 1+2：圈普通文字（第二处“相同字句”），跨视觉折行也按原文偏移 ——
const phrase = '相同字句';
const offsets = await page.evaluate((phrase) => {
  const e = window.__proof.entryByUid(document.querySelector('.ed-row[data-uid]').dataset.uid);
  const first = e.text.indexOf(phrase);
  const second = e.text.indexOf(phrase, first + 1);
  return { first, second, len: phrase.length };
}, phrase);
check('同一条目内相同字句出现两次', offsets.first >= 0 && offsets.second > offsets.first,
  `first=${offsets.first} second=${offsets.second}`);

const cap1 = await page.evaluate(({ second, len }) =>
  window.__proof.captureFromOffsets(
    document.querySelector('.ed-row[data-uid]').dataset.uid, second, second + len),
  offsets);
check('按偏移记录第二处“相同字句”圈选成功', cap1 === true);

const anchor1 = await page.evaluate(() => window.__proof.anchor);
check('锚点记录的是第二处字句的位置', anchor1.start === offsets.second && anchor1.end === offsets.second + offsets.len,
  `start=${anchor1?.start} end=${anchor1?.end}`);
const markText = await page.evaluate(() => document.querySelector('mark.circle')?.textContent);
check('校样高亮的正是第二处“相同字句”', markText === phrase, `高亮=${markText}`);

// 回正文：textarea 应精确选中第二处
await page.click('#btnBack');
await page.waitForTimeout(200);
const sel1 = await page.evaluate(() => {
  const ta = document.querySelector('.ed-row[data-uid] .ed-text');
  return {
    selected: ta.value.slice(ta.selectionStart, ta.selectionEnd),
    start: ta.selectionStart,
    end: ta.selectionEnd,
    rowTarget: !!ta.closest('.ed-row').classList.contains('ed-target'),
  };
});
check('回正文后编辑器选中第二处“相同字句”（按位置区分重复字句）',
  sel1.selected === phrase && sel1.start === offsets.second,
  `选中=${sel1.selected}@${sel1.start}`);
check('定位后编辑器目标行有定位闪烁样式', sel1.rowTarget === true);

// —— 场景 3：圈引用任一字符 → 整个 [[ 3 ]]（含空格）——
const refCap = await page.evaluate(() => {
  const uid = document.querySelector('.ed-row[data-uid]').dataset.uid;
  const e = window.__proof.entryByUid(uid);
  const idx = e.text.indexOf('[[ 3 ]]');
  // 只圈引用内部的一个字符（编号 3 的位置）
  return window.__proof.captureFromOffsets(uid, idx + 3, idx + 4);
});
check('从引用内部单字符发起圈选成功', refCap === true);
const refAnchor = await page.evaluate(() => window.__proof.anchor);
const refCheck = await page.evaluate((a) => {
  const e = window.__proof.entryByUid(a.uid);
  return { raw: e.text.slice(a.start, a.end), mark: document.querySelector('mark.circle')?.textContent };
}, refAnchor);
check('圈引用任一字符，原文选中整段标记（含原有空格）',
  refCheck.raw === '[[ 3 ]]', `原文选中=${JSON.stringify(refCheck.raw)}`);
check('校样高亮覆盖整条“见第N页”链接', /^见第\d+页$/.test(refCheck.mark ?? ''), `高亮=${refCheck.mark}`);

// —— 场景 3b：带着旧高亮（mark 已改变 DOM 层级）在同一条目重新拖选 ——
// 这是回归测试：mark 会把文本节点包成后代，分段映射若不解包会错位
const reselect = await page.evaluate(() => {
  const uid = document.querySelector('.ed-row[data-uid]').dataset.uid;
  const hasMarkBefore = !!document.querySelector('mark.circle');
  const e = window.__proof.entryByUid(uid);
  // 改圈开头第一处“相同字句”（offset 0..4），与当前高亮的引用位置不同
  const ok = window.__proof.captureFromOffsets(uid, 0, 4);
  const a = window.__proof.anchor;
  const markAfter = document.querySelector('mark.circle')?.textContent;
  const markCount = document.querySelectorAll('mark.circle').length;
  return {
    hasMarkBefore,
    ok,
    start: a?.start,
    end: a?.end,
    selected: a ? e.text.slice(a.start, a.end) : null,
    markAfter,
    markCount,
  };
});
check('重新拖选前校样确有旧高亮（验证缺陷前提）', reselect.hasMarkBefore === true);
check('带旧高亮时重新拖选成功且只有一处高亮', reselect.ok === true && reselect.markCount === 1);
check('重新拖选后锚点切换到新位置（开头第一处）',
  reselect.start === 0 && reselect.end === 4 && reselect.selected === '相同字句',
  `选中=${reselect.selected}@${reselect.start}`);
check('新高亮文字与新选区一致', reselect.markAfter === '相同字句', `高亮=${reselect.markAfter}`);

// —— 场景 3c：正文真实换行（\n → <br>），版面折行不算正文换行 ——
const nl = await page.evaluate(() => {
  window.__proof.setEntries([
    { id: '1', text: '第一行文字\n第二行引用[[2]]结尾\n第三行' },
    { id: '2', text: '目标。' },
  ]);
  return true;
});
await page.waitForTimeout(300);
const nlCheck = await page.evaluate(() => {
  const uid = document.querySelector('.ed-row[data-uid]').dataset.uid;
  const e = window.__proof.entryByUid(uid);
  // 圈选跨越真实换行：从“第二行”到换行后的“结尾”（含 \n）
  const s = e.text.indexOf('第二行');
  const en = e.text.indexOf('结尾') + '结尾'.length;
  const brCount = document.querySelectorAll(`.entry[data-uid="${uid}"] br`).length;
  const ok = window.__proof.captureFromOffsets(uid, s, en);
  const a = window.__proof.anchor;
  return {
    brCount,
    ok,
    rawSelected: a ? e.text.slice(a.start, a.end) : null,
    anchorSpan: a ? [a.start, a.end] : null,
    expected: e.text.slice(s, en),
  };
});
check('正文真实换行渲染为 <br>（区别于版面自动折行）', nlCheck.brCount === 2, `br 数=${nlCheck.brCount}`);
check('跨真实换行的圈选偏移往返正确',
  nlCheck.ok && nlCheck.rawSelected === nlCheck.expected,
  `选中=${JSON.stringify(nlCheck.rawSelected)} 期望=${JSON.stringify(nlCheck.expected)}`);
// 回正文：textarea 中应选中含 \n 的同一段
await page.click('#btnBack');
const nlSel = await page.evaluate(() => {
  const ta = document.querySelector('.ed-row[data-uid] .ed-text');
  return ta.value.slice(ta.selectionStart, ta.selectionEnd);
});
check('回正文后选中内容保留真实换行', nlSel === nlCheck.expected, `选中=${JSON.stringify(nlSel)}`);

// —— 场景 4：别的条目改动引发重排（页码/位置变化），圈选条目本身未动 ——
// 在条目 1 上固定圈一处普通文字（用当前条目的实际文字，不依赖固定关键词）
const anchorWord = await page.evaluate(() => {
  const uid = document.querySelector('.ed-row[data-uid]').dataset.uid;
  const e = window.__proof.entryByUid(uid);
  const word = '第一行文字'; // 来自场景 3c 条目 1 的开头
  const i = e.text.indexOf(word);
  window.__proof.setAnchorByOffsets(uid, i, i + word.length);
  return { uid, word };
});
const anchorBefore = await page.evaluate(() => window.__proof.anchor);
// 改动“别的条目”（条目 2），触发重排与页码变化
await page.evaluate(() => {
  const rows = [...document.querySelectorAll('.ed-row')];
  const ta2 = rows[1].querySelector('.ed-text');
  ta2.value = ta2.value + '别的条目改动，撑动版面。'.repeat(10);
  ta2.dispatchEvent(new Event('input', { bubbles: true }));
});
await page.waitForTimeout(400);
const afterRelayout = await page.evaluate((anchorBefore) => {
  const a = window.__proof.anchor;
  const still = a && a.start === anchorBefore.start && a.end === anchorBefore.end && a.uid === anchorBefore.uid;
  const mark = document.querySelector('mark.circle')?.textContent;
  const res = window.__proof.resolveAnchor();
  return { still, mark, resolvable: res.ok, uidMatch: a?.uid === anchorBefore.uid };
}, anchorBefore);
check('别的条目改动重排后，锚点 uid 与偏移不变', afterRelayout.still === true);
check('重排后校样仍高亮原处文字', afterRelayout.mark === anchorWord.word, `高亮=${afterRelayout.mark}`);
check('重排后锚点仍可回正文（所圈条目本身未改）', afterRelayout.resolvable === true);
await page.click('#btnBack');
const selAfter = await page.evaluate(() => {
  const ta = document.querySelector('.ed-row[data-uid] .ed-text');
  return ta.value.slice(ta.selectionStart, ta.selectionEnd);
});
check('重排后回正文仍精确选中圈处', selAfter === anchorWord.word, `选中=${selAfter}`);

// —— 场景 5：换页后的定位（把圈选条目本身用长文推到下一页不现实，
//    改为验证圈选条目在多页版面中的 DOM 定位与回改；用示例大稿件确保跨页）——
await page.evaluate(() => {
  // 构造必然两页以上的稿件，并圈定排在靠后页的条目
  const list = [
    { id: '1', text: '首条。' },
    ...Array.from({ length: 6 }, (_, i) => ({
      id: String(i + 2),
      text: `第${i + 2}条。` + '撑页文字。'.repeat(120),
    })),
    { id: '8', text: '靠后页的目标圈选文字。' },
  ];
  window.__proof.setEntries(list);
});
await page.waitForTimeout(400);
const pageLayout = await page.evaluate(() => {
  const pages = [...document.querySelectorAll('.proof .page')];
  const pageOf = {};
  pages.forEach((p, i) => p.querySelectorAll('.entry').forEach((e) => {
    pageOf[e.dataset.entryId] = i + 1;
  }));
  return { pageCount: pages.length, pageOf };
});
check('换页场景：稿件排为多页', pageLayout.pageCount >= 2, `页数=${pageLayout.pageCount}`);
const targetPage = pageLayout.pageOf['8'];
check('圈选目标条目 8 不在首页（换页）', targetPage >= 2, `条目8在第${targetPage}页`);

const capPage = await page.evaluate(() => {
  const row = [...document.querySelectorAll('.ed-row')].find((r) => r.dataset.id === '8');
  const uid = row.dataset.uid;
  const e = window.__proof.entryByUid(uid);
  const i = e.text.indexOf('目标圈选文字');
  return window.__proof.captureFromOffsets(uid, i, i + '目标圈选文字'.length);
});
check('跨页条目圈选成功', capPage === true);
const markPage = await page.evaluate(() => {
  const mark = document.querySelector('mark.circle');
  if (!mark) return null;
  const page = mark.closest('.page');
  return [...document.querySelectorAll('.proof .page')].indexOf(page) + 1;
});
check('圈选高亮出现在条目 8 实际所在页', markPage === targetPage, `高亮页=${markPage} 目标页=${targetPage}`);
await page.click('#btnBack');
const selPage = await page.evaluate(() => {
  const row = [...document.querySelectorAll('.ed-row')].find((r) => r.dataset.id === '8');
  const ta = row.querySelector('.ed-text');
  return ta.value.slice(ta.selectionStart, ta.selectionEnd);
});
check('换页后回正文仍精确选中圈处文字', selPage === '目标圈选文字', `选中=${selPage}`);

// —— 场景 6a：所圈条目正文被改 → 提示重新圈选 ——
await page.evaluate(() => {
  const row = [...document.querySelectorAll('.ed-row')].find((r) => r.dataset.id === '8');
  const ta = row.querySelector('.ed-text');
  ta.value = ta.value + '追加改动';
  ta.dispatchEvent(new Event('input', { bubbles: true }));
});
await page.waitForTimeout(300);
const changed = await page.evaluate(() => {
  window.__proof.backToEditor();
  return window.__proof.anchorMessage();
});
check('所圈条目正文改动后回改 → 提示重新圈选',
  changed.hidden === false && /重新圈选/.test(changed.text), changed.text);
check('失效后校样圈选高亮被移除',
  (await page.evaluate(() => document.querySelectorAll('mark.circle').length)) === 0);

// —— 场景 6b：改回原样 → 仍然要求重新圈选 ——
await page.evaluate(() => {
  // 重新圈选，再把正文改成别的，然后改回原样
  const row = [...document.querySelectorAll('.ed-row')].find((r) => r.dataset.id === '8');
  const uid = row.dataset.uid;
  const e = window.__proof.entryByUid(uid);
  const i = e.text.indexOf('目标圈选文字');
  window.__proof.setAnchorByOffsets(uid, i, i + '目标圈选文字'.length);
  const ta = row.querySelector('.ed-text');
  const original = ta.value;
  ta.value = original + '临时改动';
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  return { uid, original };
});
await page.waitForTimeout(200);
await page.evaluate(() => {
  const row = [...document.querySelectorAll('.ed-row')].find((r) => r.dataset.id === '8');
  const ta = row.querySelector('.ed-text');
  // 改回原样
  ta.value = '靠后页的目标圈选文字。';
  ta.dispatchEvent(new Event('input', { bubbles: true }));
});
await page.waitForTimeout(300);
const reverted = await page.evaluate(() => {
  window.__proof.backToEditor();
  return window.__proof.anchorMessage();
});
check('正文改回原样后回改 → 仍提示重新圈选',
  reverted.hidden === false && /重新圈选/.test(reverted.text), reverted.text);

// —— 场景 7：所圈条目编号被改 → 提示重新圈选 ——
await page.evaluate(() => {
  const row = [...document.querySelectorAll('.ed-row')].find((r) => r.dataset.id === '8');
  const uid = row.dataset.uid;
  const e = window.__proof.entryByUid(uid);
  const i = e.text.indexOf('目标圈选文字');
  window.__proof.setAnchorByOffsets(uid, i, i + '目标圈选文字'.length);
  const idInput = row.querySelector('.ed-id');
  idInput.value = '88';
  idInput.dispatchEvent(new Event('input', { bubbles: true }));
});
await page.waitForTimeout(300);
const idChanged = await page.evaluate(() => {
  window.__proof.backToEditor();
  return window.__proof.anchorMessage();
});
check('所圈条目编号改动后回改 → 提示重新圈选',
  idChanged.hidden === false && /重新圈选/.test(idChanged.text), idChanged.text);

// —— 场景 8：条目删除后重用编号 → 提示重新圈选（uid 已不同）——
await page.evaluate(() => {
  // 先在条目 88 上建立圈选
  const row = [...document.querySelectorAll('.ed-row')].find((r) => r.dataset.id === '88');
  const uid = row.dataset.uid;
  const e = window.__proof.entryByUid(uid);
  const i = e.text.indexOf('目标圈选文字');
  window.__proof.setAnchorByOffsets(uid, i, i + '目标圈选文字'.length);
});
const staleUid = await page.evaluate(() => window.__proof.anchor.uid);
await page.evaluate(() => {
  const row = [...document.querySelectorAll('.ed-row')].find((r) => r.dataset.id === '88');
  row.querySelector('.ed-del').click();
});
await page.waitForTimeout(300);
// 新建一条并重用编号 88
await page.evaluate(() => {
  document.getElementById('btnAdd').click();
});
await page.waitForTimeout(200);
await page.evaluate(() => {
  const rows = [...document.querySelectorAll('.ed-row')];
  const last = rows[rows.length - 1];
  const idInput = last.querySelector('.ed-id');
  idInput.value = '88';
  idInput.dispatchEvent(new Event('input', { bubbles: true }));
  const ta = last.querySelector('.ed-text');
  ta.value = '这是重用编号 88 的新条目，目标圈选文字。';
  ta.dispatchEvent(new Event('input', { bubbles: true }));
});
await page.waitForTimeout(300);
const reuse = await page.evaluate((staleUid) => {
  const before = window.__proof.anchor.uid;
  window.__proof.backToEditor();
  const msg = window.__proof.anchorMessage();
  const newRow = [...document.querySelectorAll('.ed-row')].find((r) => r.dataset.id === '88');
  return {
    msg,
    uidChanged: before === staleUid && newRow && newRow.dataset.uid !== staleUid,
  };
}, staleUid);
check('删除后重用编号：新条目 uid 与圈选锚点不同', reuse.uidChanged === true);
check('重用编号后回改 → 提示重新圈选（不会误选新条目）',
  reuse.msg.hidden === false && /重新圈选/.test(reuse.msg.text), reuse.msg.text);

// —— 场景 9：校样引用跳转仍然可用 ——
await page.evaluate(() => {
  window.__proof.setEntries([
    { id: '1', text: '跳转测试，参见[[2]]。' },
    { id: '2', text: '目标条目。' },
  ]);
});
await page.waitForTimeout(300);
const jumpBefore = await page.evaluate(() => {
  const t = document.querySelector('[data-entry-id="2"]');
  return t.getBoundingClientRect().top;
});
await page.click('.proof a.ref');
let jump = null;
for (let i = 0; i < 20; i++) {
  await page.waitForTimeout(200);
  jump = await page.evaluate(() => {
    const t = document.querySelector('[data-entry-id="2"]');
    const r = t.getBoundingClientRect();
    return { inView: r.top > -r.height && r.top < window.innerHeight, flashing: t.classList.contains('flash') };
  });
  if (jump.inView) break;
}
check('圈选功能上线后，引用点击跳转仍可用', jump?.inView === true, `inView=${jump?.inView}`);
check('跳转目标仍有闪烁提示', jump?.flashing === true);

// —— 场景 10：刷新页面后，未改动条目的圈选锚点仍在并可回正文（持久化）——
await page.evaluate(() => {
  window.__proof.setEntries([
    { id: '1', text: '持久化测试文字，刷新后仍应能回到这里。' },
    { id: '2', text: '另一条。' },
  ]);
});
await page.waitForTimeout(300);
const persistWord = '刷新后仍应能回到这里';
const persistInfo = await page.evaluate((word) => {
  const uid = document.querySelector('.ed-row[data-uid]').dataset.uid;
  const e = window.__proof.entryByUid(uid);
  const i = e.text.indexOf(word);
  window.__proof.setAnchorByOffsets(uid, i, i + word.length);
  return { uid, start: i, end: i + word.length, stored: !!localStorage.getItem('catalog-proof.anchor.v1') };
}, persistWord);
check('圈选锚点已写入 localStorage', persistInfo.stored === true);

await page.reload({ waitUntil: 'networkidle' });
await page.waitForTimeout(400);
const afterReload = await page.evaluate((info) => {
  const a = window.__proof.anchor;
  const mark = document.querySelector('mark.circle')?.textContent;
  const res = window.__proof.resolveAnchor();
  return {
    anchorKept: a && a.uid === info.uid && a.start === info.start && a.end === info.end,
    mark,
    resolvable: res.ok,
    btnEnabled: !document.getElementById('btnBack').disabled,
  };
}, persistInfo);
check('刷新后锚点保留且校样自动重新高亮',
  afterReload.anchorKept && afterReload.mark === persistWord && afterReload.btnEnabled,
  `高亮=${afterReload.mark}`);
await page.click('#btnBack');
const persistSel = await page.evaluate(() => {
  const ta = document.querySelector('.ed-row[data-uid] .ed-text');
  return ta.value.slice(ta.selectionStart, ta.selectionEnd);
});
check('刷新后回正文仍精确选中圈处', persistSel === persistWord, `选中=${persistSel}`);

// 清空锚点后按钮恢复禁用
await page.evaluate(() => window.__proof.clearAnchor());
const btnState = await page.evaluate(() => ({
  disabled: document.getElementById('btnBack').disabled,
  markLeft: document.querySelectorAll('mark.circle').length,
}));
check('清除圈选后「回正文修改」按钮禁用且高亮移除',
  btnState.disabled === true && btnState.markLeft === 0);

await browser.close();
console.log(failures ? `\n${failures} 项未通过` : '\n全部通过');
process.exit(failures ? 1 : 0);
