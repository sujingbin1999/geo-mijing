#!/usr/bin/env node
/**
 * 在线版专业版激活码与备份管理小工具（三个项目通用，零依赖，Node >= 20）
 *
 * 用法（Windows PowerShell 或 Git Bash 均可设置环境变量）：
 *   export BASE_URL="https://你的在线链接/?sharecode=XXXX"
 *   export ADMIN_KEY="部署时设置的管理密钥"
 *
 *   node scripts/online_codes.js generate 0 10        # 在线生成 10 个永久激活码（直接在线上生效，无需重新部署；天数填 0 = 永久）
 *   node scripts/online_codes.js list               # 查看激活码列表与绑定状态
 *   node scripts/online_codes.js backup             # 下载专业版数据备份到本地 pro_backup_日期.json（建议定期执行）
 *   node scripts/online_codes.js restore 文件名.json # 把备份恢复到线上（沙盒数据若意外丢失时使用）
 */
'use strict';
const fs = require('fs');
const path = require('path');

const rawBase = process.env.BASE_URL || process.argv[2] || '';
const ADMIN_KEY = process.env.ADMIN_KEY || '';
if (!rawBase || !ADMIN_KEY) {
  console.error('请设置环境变量 BASE_URL（线上链接，含 sharecode）和 ADMIN_KEY（管理密钥）');
  process.exit(1);
}
const u = new URL(rawBase);
const baseOrigin = u.origin;
const shareQs = u.search || ''; // 保留 ?sharecode=...

async function call(body) {
  const sep = shareQs ? shareQs + '&' : '?';
  const r = await fetch(baseOrigin + '/api/admin/pro' + sep + '_=' + Date.now(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-admin-key': ADMIN_KEY },
    body: JSON.stringify(body),
  });
  const j = await r.json();
  if (!r.ok || j.ok === false) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
}

(async function main() {
  const cmd = process.argv[2] || '';
  if (cmd === 'generate') {
    const days = process.argv[3] === undefined ? 0 : Number(process.argv[3]);
    const count = Number(process.argv[4]) || 10;
    const j = await call({ action: 'generate', days, count });
    console.log(`已在线上生成 ${j.made.length} 个${days > 0 ? ' ' + days + ' 天' : '永久'}激活码：`);
    j.made.forEach((c) => console.log('  ' + c));
    console.log(`线上激活码总数：${j.total}`);
  } else if (cmd === 'list') {
    const j = await call({ action: 'list' });
    console.log('共 ' + j.total + ' 个激活码：');
    j.list.forEach((x) => console.log(`  ${x.code}  ${x.days > 0 ? x.days + '天' : '永久'}  ${x.activated ? '已激活' : '未激活'}  ${x.planUntil ? '到期:' + new Date(x.planUntil).toLocaleDateString('zh-CN') : ''}`));
  } else if (cmd === 'backup') {
    const j = await call({ action: 'export' });
    const d = new Date();
    const fn = `pro_backup_${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}_${Date.now()}.json`;
    const out = path.resolve(process.cwd(), fn);
    fs.writeFileSync(out, JSON.stringify(j, null, 2), 'utf8');
    console.log('已保存线上专业版备份到：' + out);
  } else if (cmd === 'restore') {
    const file = process.argv[3];
    if (!file || !fs.existsSync(file)) throw new Error('找不到备份文件：' + file);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    await call({ action: 'import', data });
    console.log('已恢复备份到线上。');
  } else {
    console.log('支持命令：generate <天数 0=永久> <数量> | list | backup | restore <备份文件>');
  }
})().catch((e) => { console.error('操作失败：' + e.message); process.exit(1); });
