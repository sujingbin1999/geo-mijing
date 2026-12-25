/**
 * verify_theme_morandi.js — 课时页莫兰迪主题层验收
 * 检查：21 页均注入 /theme-morandi.css 且位于内联 <style> 之后；主题文件关键覆盖齐全；
 *      首页/看板仍引用 theme-v2.css 未被误改。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const LESSONS = path.join(ROOT, 'lessons');
const CSS = path.join(ROOT, 'public', 'theme-morandi.css');

let pass = 0, fail = 0;
function T(name, cond, extra) {
  if (cond) { pass++; console.log('  ✅ [PASS] ' + name + (extra ? '  —— ' + extra : '')); }
  else { fail++; console.log('  ❌ [FAIL] ' + name + (extra ? '  —— ' + extra : '')); }
}

console.log('▶ 1. 主题文件');
const css = fs.existsSync(CSS) ? fs.readFileSync(CSS, 'utf8') : '';
T('1a theme-morandi.css 存在且非空', css.length > 3000, css.length + ' 字节');
T('1b 定义了莫兰迪主色与画布变量', /--c-brand:#5F7D95/.test(css) && /--c-bg:#F5F3EF/.test(css));
const must = [
  ['header.top', /header\.top\{[^}]*linear-gradient\(135deg, #46596C/],
  ['body 光晕', /body\{[\s\S]{0,400}#DCE6EB/],
  ['五关选中态', /\.gnav\.on\[data-k="g1"\]\{ background:linear-gradient\(135deg, #6E8CA4/],
  ['按钮', /\.btn\{[\s\S]{0,200}#5F7D95/],
  ['卡片', /\.card\{[\s\S]{0,120}var\(--c-surface\)/],
  ['选项选中/正确/错误', { test: function () { return /\.qopt\.ok/.test(css) && /\.qopt\.no/.test(css) && /\.qopt\.sel/.test(css); } }],
  ['选择/滚动条', { test: function () { return /::selection/.test(css) && /::-webkit-scrollbar-thumb/.test(css); } }],
];
must.forEach(function (m, i) {
  T('1c-' + (i + 1) + ' 覆盖 ' + m[0], m[1].test(css));
});
T('1d 含 reduced-motion 收敛', /prefers-reduced-motion/.test(css));

console.log('\n▶ 2. 21 个课时页注入');
const dirs = fs.readdirSync(LESSONS).filter(function (d) {
  return fs.existsSync(path.join(LESSONS, d, 'index.html'));
});
let injected = 0, ordered = 0, bad = [];
dirs.forEach(function (d) {
  const html = fs.readFileSync(path.join(LESSONS, d, 'index.html'), 'utf8');
  const head = html.slice(0, html.toLowerCase().indexOf('</head>'));
  const li = head.indexOf('theme-morandi.css');
  const ls = head.lastIndexOf('</style>');
  if (li > 0) injected++;
  if (li > ls && li > 0) ordered++; else bad.push(d);
});
T('2a 全部课时页引用 /theme-morandi.css', injected === dirs.length, injected + '/' + dirs.length);
T('2b 引用位置在内联 <style> 之后（保证覆盖生效）', ordered === dirs.length, bad.length ? '异常：' + bad.join('、') : 'all ok');
T('2c 仅注入一次（无重复 link）', dirs.every(function (d) {
  const html = fs.readFileSync(path.join(LESSONS, d, 'index.html'), 'utf8');
  return (html.match(/theme-morandi\.css/g) || []).length === 1;
}));

console.log('\n▶ 3. 主界面未被误改');
['index.html', 'hub.html', 'admin.html'].forEach(function (f) {
  const html = fs.readFileSync(path.join(ROOT, 'public', f), 'utf8');
  T('3-' + f + ' 仍引用 theme-v2.css 且不含 morandi', /theme-v2\.css/.test(html) && !/theme-morandi/.test(html));
});

console.log('\n════════════════════════════════════════');
console.log('莫兰迪主题验收：PASS ' + pass + ' 项，FAIL ' + fail + ' 项');
console.log('════════════════════════════════════════');
process.exit(fail ? 1 : 0);
