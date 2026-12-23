'use strict';
/**
 * 前端源码读取辅助（tests 共用）：
 * 页面已拆分为 HTML + /tools/js/*.js + /tools/css/app.css，
 * 这里按页面里的 <script> 顺序收集本地脚本（默认跳过 vendor/plotly 与 i18n），
 * 供需要正则或 vm 执行前端代码的测试使用。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

function readFrontend(opts) {
  opts = opts || {};
  const rel = opts.html || 'tools/model-training.html';
  const htmlPath = path.join(ROOT, rel);
  const html = fs.readFileSync(htmlPath, 'utf8');
  const skip = opts.skip || ['vendor/plotly.min.js', '/tools/i18n.js'];
  const scripts = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) {
    const attrs = m[1] || '';
    const src = /src\s*=\s*"([^"]+)"/.exec(attrs);
    if (src) {
      const ref = src[1];
      if (/^https?:/i.test(ref)) continue;
      if (skip.some(s => ref === s || ref.endsWith('/' + s.replace(/^\//, '')))) continue;
      const p = ref.startsWith('/') ? path.join(ROOT, ref.slice(1)) : path.join(path.dirname(htmlPath), ref);
      scripts.push({ src: ref, file: p, code: fs.readFileSync(p, 'utf8') });
    } else {
      scripts.push({ src: null, file: htmlPath, code: m[2] });
    }
  }
  return { html, scripts, js: scripts.map(s => s.code).join('\n;\n') };
}

module.exports = { readFrontend, ROOT };
