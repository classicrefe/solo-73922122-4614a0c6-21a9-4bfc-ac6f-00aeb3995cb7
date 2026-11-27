// 真实浏览器中复现“页码变宽导致换行”的临界场景：
// 条目 1 末尾引用条目 12，其正文宽度被精确调到行边界——页码从 1 位变 2 位时
// “见第N页”变宽，条目 1 多出一行，整条稿件顺延一页（11→12 页）。
// 分页核心应迭代 3 次收敛，且最终全部引用与分页一致。
// 运行：先启动预览服务，再 BASE=http://127.0.0.1:5211 node scripts/demo-digit-width.mjs
import { chromium } from 'playwright';

const BASE = process.env.BASE || 'http://127.0.0.1:4173';

let failures = 0;
function check(name, cond, detail = '') {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? ` —— ${detail}` : ''}`);
  if (!cond) failures++;
}

const browser = await chromium.launch({
  args: process.env.LOW_PIDS
    ? ['--no-sandbox', '--disable-gpu', '--single-process', '--no-zygote', '--disable-dev-shm-usage']
    : ['--no-sandbox'],
});
const page = await browser.newPage();
await page.goto(BASE, { waitUntil: 'networkidle' });

// 构造：条目 2..12 各 30 行（恰与 9 行的条目 1 同页放得下，10 行则放不下）；
// 条目 1 的引用放在末尾，末行宽度被调到“再宽一个数字就换行”的临界点。
// 注意编号位数影响首行容量：两位编号的条目少填一个字。
const fillerFor = (i) => '文'.repeat(i >= 10 ? 1378 : 1379); // 各 30 行
async function probe(k, latin) {
  return page.evaluate(([k, latin]) => {
    const entries = [{ id: '1', text: `${'文'.repeat(k)}${'a'.repeat(latin)}[[12]]` }];
    for (let i = 2; i <= 12; i++) {
      entries.push({ id: String(i), text: '文'.repeat(i >= 10 ? 1378 : 1379) });
    }
    window.__proof.setEntries(entries);
    const r = window.__proof.result;
    return { pages: r.pages.length, iterations: r.iterations, stable: r.stable, canPrint: r.canPrint };
  }, [k, latin]);
}

// 扫描临界：迭代 3 次即“1 位页码假设 → 2 位页码变宽 → 再次重排”发生过的标志
let found = null;
outer:
for (let k = 380; k <= 430; k++) {
  for (let latin = 0; latin <= 6; latin++) {
    const p = await probe(k, latin);
    if (p.iterations === 3 && p.stable) { found = { k, latin, ...p }; break outer; }
  }
}
check('找到“页码变宽引发换行”的临界稿件（迭代 3 次收敛）', !!found,
  found ? `k=${found.k}, latin=${found.latin}, 页数=${found.pages}` : '未找到');

if (found) {
  const dom = await page.evaluate(() => {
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
    const ref1 = document.querySelector('.proof .entry a.ref')?.textContent;
    return { pageCount: pages.length, pageOf12: pageOf['12'], bad: bad.length, ref1 };
  });
  check('临界稿件排为 12 页，条目 12 落在第 12 页', dom.pageCount === 12 && dom.pageOf12 === 12,
    `页数=${dom.pageCount}，条目12在第${dom.pageOf12}页`);
  check('条目 1 的引用显示“见第12页”（两位页码）', dom.ref1 === '见第12页', `实际：${dom.ref1}`);
  check('临界状态下全部引用与分页一致', dom.bad === 0);
  check('临界稿件可正常打印', found.canPrint === true);

  // 对照：同一稿件若页码不变宽（删掉一个填充字使末行留出余量），应为 11 页
  const before = await probe(found.k - 1, found.latin);
  check('对照稿件（少一字）排为 11 页', before.pages === 11, `页数=${before.pages}`);
}

await browser.close();
console.log(failures ? `\n${failures} 项未通过` : '\n全部通过');
process.exit(failures ? 1 : 0);
