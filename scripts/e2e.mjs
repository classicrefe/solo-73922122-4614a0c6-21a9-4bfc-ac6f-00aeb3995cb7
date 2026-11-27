// 端到端实测：真实 Chromium 中载入示例稿件（跨两位页码），核对
// 1) 引用处页码与目标条目实际页码一致；2) 点击引用跳转；
// 3) 打印 PDF 页数与校样页数一致；4) 问题条目暂停打印。
// 运行：先启动预览服务（npm run preview -- --port 4173），再 node scripts/e2e.mjs
import { chromium } from 'playwright';

const PORT = process.env.PORT || 4173;
const BASE = `http://localhost:${PORT}`;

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

function pdfPageCount(buf) {
  const s = buf.toString('latin1');
  const counts = [...s.matchAll(/\/Count\s+(\d+)/g)].map((m) => Number(m[1]));
  return counts.length ? Math.max(...counts) : -1;
}

let failures = 0;
function check(name, cond, detail = '') {
  const ok = !!cond;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` —— ${detail}` : ''}`);
  if (!ok) failures++;
}

const server = null; // 服务由外部启动

try {
  await waitForServer(BASE);
  // 受 cgroup pids.max 限制的环境可设 LOW_PIDS=1，用单进程模式收敛线程数
  const launchArgs = process.env.LOW_PIDS
    ? ['--no-sandbox', '--disable-gpu', '--single-process', '--no-zygote', '--disable-dev-shm-usage']
    : ['--no-sandbox', '--font-render-hinting=none'];
  const browser = await chromium.launch({
    args: launchArgs,
  });
  const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
  page.on('dialog', (d) => d.accept());
  await page.goto(BASE, { waitUntil: 'networkidle' });

  // —— 载入示例（40 条，跨两位页码） ——
  await page.click('#btnSample');
  await page.waitForTimeout(600);

  const info = await page.evaluate(() => {
    const pages = [...document.querySelectorAll('.proof .page')];
    const pageOf = {};
    pages.forEach((p, i) => {
      p.querySelectorAll('.entry').forEach((e) => { pageOf[e.dataset.entryId] = i + 1; });
    });
    const badRefs = [];
    let refCount = 0;
    document.querySelectorAll('a.ref').forEach((a) => {
      refCount++;
      const m = a.textContent.match(/见第(\d+)页/);
      if (!m || Number(m[1]) !== pageOf[a.dataset.ref]) badRefs.push(a.outerHTML);
    });
    const footers = [...document.querySelectorAll('.page-no')].map((f) => f.textContent.trim());
    return {
      pageCount: pages.length,
      entryCount: document.querySelectorAll('.proof .entry').length,
      refCount,
      badRefs,
      footers,
      twoDigitRefs: [...document.querySelectorAll('a.ref')].filter((a) => /见第\d{2}页/.test(a.textContent)).length,
      status: document.getElementById('status').textContent,
      paused: document.body.classList.contains('print-paused'),
    };
  });

  check('示例稿件 40 条全部排入', info.entryCount === 40, `条目数=${info.entryCount}`);
  check('页数跨入两位（≥10 页）', info.pageCount >= 10, `页数=${info.pageCount}`);
  check('存在指向两位页码的引用', info.twoDigitRefs > 0, `两位页码引用数=${info.twoDigitRefs}`);
  check(`全部 ${info.refCount} 处引用页码与分页一致`, info.badRefs.length === 0,
    info.badRefs.length ? info.badRefs[0] : `状态栏：${info.status}`);
  check('页脚页码连续', info.footers.every((t, i) => t === `第 ${i + 1} 页`));
  check('无问题时未暂停打印', info.paused === false);

  // —— 点击引用跳转 ——
  const before = await page.evaluate(() => {
    const t = document.querySelector('[data-entry-id="40"]');
    return t.getBoundingClientRect().top;
  });
  await page.click('.proof .page:first-child a.ref');
  // 平滑滚动距离可能较长，轮询等待目标进入视口
  let jump = null;
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(300);
    jump = await page.evaluate(() => {
      const t = document.querySelector('[data-entry-id="40"]');
      const r = t.getBoundingClientRect();
      return { top: r.top, inView: r.top > -r.height && r.top < window.innerHeight, flashing: t.classList.contains('flash') };
    });
    if (jump.inView) break;
  }
  check('点击引用后目标条目进入视口', jump.inView, `跳转前 top=${Math.round(before)}，跳转后 top=${Math.round(jump.top)}`);

  // —— 打印：PDF 页数与校样一致 ——
  await page.emulateMedia({ media: 'print' });
  const pdf = await page.pdf({ preferCSSPageSize: true });
  const pdfPages = pdfPageCount(pdf);
  check('打印 PDF 页数与校样页数一致', pdfPages === info.pageCount, `PDF=${pdfPages} 页，校样=${info.pageCount} 页`);
  await page.emulateMedia({ media: 'screen' });

  // —— 改稿重排：删除第 1 条后引用仍一致 ——
  await page.click('.ed-row:first-child .ed-del');
  await page.waitForTimeout(500);
  const after = await page.evaluate(() => {
    const pages = [...document.querySelectorAll('.proof .page')];
    const pageOf = {};
    pages.forEach((p, i) => {
      p.querySelectorAll('.entry').forEach((e) => { pageOf[e.dataset.entryId] = i + 1; });
    });
    const bad = [];
    document.querySelectorAll('a.ref').forEach((a) => {
      const m = a.textContent.match(/见第(\d+)页/);
      if (!m || Number(m[1]) !== pageOf[a.dataset.ref]) bad.push(a.outerHTML);
    });
    return { pageCount: pages.length, bad: bad.length };
  });
  check('删除条目后重排，引用仍全部一致', after.bad === 0, `页数 ${info.pageCount}→${after.pageCount}`);

  // —— 引用目标缺失：暂停打印 ——
  await page.click('#btnSample'); // 重置为示例
  await page.waitForTimeout(500);
  await page.fill('.ed-row:first-child .ed-text', '此条引用了不存在的条目[[99]]。');
  await page.waitForTimeout(500);
  const missing = await page.evaluate(() => ({
    paused: document.body.classList.contains('print-paused'),
    btnDisabled: document.getElementById('btnPrint').disabled,
    banner: document.getElementById('problems').textContent,
    rowMarked: document.querySelector('.ed-row:first-child').classList.contains('ed-bad'),
  }));
  check('缺失引用时暂停打印（按钮禁用）', missing.paused && missing.btnDisabled);
  check('问题横幅指出条目与缺失编号', /条目 1.*99/.test(missing.banner), missing.banner.slice(0, 60));
  check('编辑器中问题条目被标记', missing.rowMarked);
  await page.emulateMedia({ media: 'print' });
  const pdfBlocked = await page.pdf({ preferCSSPageSize: true });
  check('暂停时打印输出为提示页（1 页）', pdfPageCount(pdfBlocked) === 1, `PDF=${pdfPageCount(pdfBlocked)} 页`);
  await page.emulateMedia({ media: 'screen' });

  // —— 条目超出一页：暂停打印 ——
  await page.click('#btnSample');
  await page.waitForTimeout(500);
  await page.fill('.ed-row:first-child .ed-text', '文'.repeat(20000));
  await page.waitForTimeout(600);
  const oversize = await page.evaluate(() => ({
    paused: document.body.classList.contains('print-paused'),
    banner: document.getElementById('problems').textContent,
    overflowPage: !!document.querySelector('.page.page-overflow'),
  }));
  check('条目超页时暂停打印并红框标记页面', oversize.paused && oversize.overflowPage, oversize.banner.slice(0, 60));

  await browser.close();
} finally {
  // 服务进程由外部管理，这里无需清理
}

console.log(failures ? `\n${failures} 项未通过` : '\n全部通过');
process.exit(failures ? 1 : 0);
