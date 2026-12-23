// ═══ 数据集工具路由（模块A：导入质检转换 / 模块B：自动合成）═══
const STORE = require('./json-store');
// 挂载点：server.js 在 model-training 路由之前调用 handleDatasetToolsRequest
function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json;charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function parseRequestBody(req, maxSize) {
  maxSize = maxSize || 50 * 1024 * 1024;
  return new Promise(function (resolve) {
    var chunks = [];
    var totalLen = 0;
    req.on('data', function (chunk) {
      totalLen += chunk.length;
      if (totalLen > maxSize) { req.destroy(); resolve({ error: 'Request body too large' }); return; }
      chunks.push(chunk);
    });
    req.on('end', function () {
      try { resolve({ data: JSON.parse(Buffer.concat(chunks).toString('utf8')) }); }
      catch (e) { resolve({ error: (e && e.message) || 'invalid json' }); }
    });
    req.on('error', function () { resolve({ error: 'request aborted' }); });
  });
}
const { sniffLayout, normalize, qualityFunnelAsync, convertTo, parseFile, LAYOUTS } = require('./dataset-tools');
const { synthesize, listEngines, createLlmJudge, startSynthTask, getSynthTask, stopSynthTask, listSynthTasks } = require('./dataset-synthesis');
const { embedderFromParams } = require('./embedding-dedup');
const synthTemplates = require('./synth-templates');
const { guardImportPath } = require('./path-guard');
const { normalizeProvenance, parseDatasetFile } = require('./model-training');  // 导入与合成注册共用同一套血缘规范
const CD = require('./cross-dataset-dedup');
const USERS = require('./users');
const crypto = require('node:crypto');

// 质检参数统一构造：导入与合成共用同一套 7 段漏斗，避免两处阈值漂移
function buildFunnelOptions(p, sniff, targetKind) {
  return {
    targetKind,
    targetLang: p.targetLang || null,
    minLen: p.minLen, maxLen: p.maxLen, minScore: p.minScore,
    semanticThreshold: p.semanticThreshold,
    dedupStrategy: p.dedupStrategy === 'merge' ? 'merge' : 'drop',
    embedder: embedderFromParams(p),
    judge: createLlmJudge(Object.assign({}, p, { targetKind })),
    judgeLimit: p.judgeLimit, judgeBatchSize: p.judgeBatchSize, judgeThreshold: p.judgeThreshold,
  };
}
function summarizeFunnel(funnel) {
  return {
    total: funnel.total, passed: funnel.passed, passRate: funnel.passRate,
    stages: funnel.stages, quality: funnel.quality || null, llmJudge: funnel.llmJudge || null,
    embeddingDedup: funnel.embeddingDedup || null,
    dedupStrategy: funnel.dedupStrategy || 'drop',
    mergedCount: funnel.mergedCount || 0,
    merged: funnel.merged || [],
    mergedTruncated: !!funnel.mergedTruncated,
  };
}

const JSON_LIMIT = 200 * 1024 * 1024;  // 200MB

async function handleDatasetToolsRequest(req, res) {
  const u = new URL(req.url, 'http://localhost');
  const pathname = u.pathname;
  if (!pathname.startsWith('/api/dataset-tools/')) return false;

  // ── 读取文档全文（doc 合成模式的数据源：txt/md 文件或文件夹）──
  if (pathname === '/api/dataset-tools/read-doc' && req.method === 'POST') {
    const body = await parseRequestBody(req, 10 * 1024 * 1024);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    const rawPath = (p.path || '').trim();
    if (!rawPath) return sendJson(res, 400, { ok: false, error: 'path 必填' });
    try {
      const fsp = require('node:fs');
      const pathMod = require('node:path');
      const guard = guardImportPath(rawPath);
      if (!guard.ok) return sendJson(res, 403, { ok: false, error: guard.error });
      const abs = guard.abs;
      const st = fsp.statSync(abs);
      const DOCS = ['.txt', '.md', '.markdown'];
      let files = [];
      const collect = (dir, depth) => {
        if (depth > 5) return;
        for (const e of fsp.readdirSync(dir, { withFileTypes: true })) {
          if (e.name.startsWith('.') || e.name === 'node_modules') continue;
          const fp = pathMod.join(dir, e.name);
          if (e.isDirectory()) collect(fp, depth + 1);
          else if (DOCS.includes(pathMod.extname(e.name).toLowerCase())) files.push(fp);
        }
      };
      if (st.isDirectory()) collect(abs, 0);
      else if (DOCS.includes(pathMod.extname(abs).toLowerCase())) files.push(abs);
      else return sendJson(res, 400, { ok: false, error: '不支持的文档类型（支持 ' + DOCS.join('/') + '）' });
      if (!files.length) return sendJson(res, 400, { ok: false, error: '文件夹内没有 txt/md 文档' });
      if (files.length > 100) files = files.slice(0, 100);
      const parts = [];
      const names = [];
      let totalLen = 0;
      for (const f of files) {
        if (fsp.statSync(f).size > 20 * 1024 * 1024) continue;  // 单文件超 20MB 跳过（防大文件整读占满内存）
        const c = fsp.readFileSync(f, 'utf8');
        if (c.trim()) { parts.push(c); names.push(pathMod.basename(f)); totalLen += c.length; }
        if (totalLen > 20 * 1024 * 1024) break;  // 合计 20MB 上限
      }
      const text = parts.join('\n\n');
      if (!text.trim()) return sendJson(res, 400, { ok: false, error: '文档内容为空' });
      return sendJson(res, 200, { ok: true, text, files: files.length, names });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: '路径不存在或不可读：' + e.message.slice(0, 100) });
    }
  }

  // ── 拖拽多文件上传（Easy Dataset 对标：批量文件 → 解析合并）──
  if (pathname === '/api/dataset-tools/upload' && req.method === 'POST') {
    try {
      const formidable = require('formidable');
      const fsp = require('node:fs');
      const pathMod = require('node:path');
      const form = new (formidable.Formidable || formidable.IncomingForm || formidable)({ maxFileSize: 200 * 1024 * 1024 });
      const [fields, filesObj] = await new Promise((resolve, reject) => {
        form.parse(req, (err, fields, files) => err ? reject(err) : resolve([fields, files]));
      });
      // 兼容单文件字段 file 与多文件字段 files[]
      let uploads = [];
      for (const key of Object.keys(filesObj)) {
        const v = filesObj[key];
        if (Array.isArray(v)) uploads = uploads.concat(v); else uploads.push(v);
      }
      if (!uploads.length) return sendJson(res, 400, { ok: false, error: '未收到文件' });
      const EXTS = ['.jsonl', '.json', '.csv'];
      const samples = [];
      const fileReports = [];
      for (const f of uploads) {
        const name = f.originalFilename || f.name || 'unnamed';
        if (!EXTS.includes(pathMod.extname(name).toLowerCase())) {
          fileReports.push({ file: name, count: 0, error: '不支持的类型（仅 json/jsonl/csv）' });
          continue;
        }
        try {
          const content = fsp.readFileSync(f.filepath, 'utf8');
          const parsed = parseFile(content, name);
          for (const s of parsed) samples.push(s);  // spread 展开超 10 万元素会 RangeError
          fileReports.push({ file: name, count: parsed.length, error: null });
        } catch (e) {
          fileReports.push({ file: name, count: 0, error: e.message.slice(0, 100) });
        }
      }
      if (!samples.length) {
        return sendJson(res, 400, { ok: false, error: '0 条样本被解析', files: fileReports });
      }
      return sendJson(res, 200, { ok: true, samples, files: fileReports, totalFiles: uploads.length });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: '上传解析失败：' + e.message.slice(0, 150) });
    }
  }

  // ── 本地路径导入：扫描文件/文件夹（json/jsonl/csv，支持目录递归与多文件合并）──
  if (pathname === '/api/dataset-tools/import-path' && req.method === 'POST') {
    const body = await parseRequestBody(req, 10 * 1024 * 1024);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    const rawPath = (p.path || '').trim();
    if (!rawPath) return sendJson(res, 400, { ok: false, error: 'path 必填（本地文件或文件夹绝对路径）' });
    try {
      const fsp = require('node:fs');
      const pathMod = require('node:path');
      const guard = guardImportPath(rawPath);
      if (!guard.ok) return sendJson(res, 403, { ok: false, error: guard.error });
      const abs = guard.abs;
      const st = fsp.statSync(abs);
      // 收集目标文件
      let files = [];
      const EXTS = ['.jsonl', '.json', '.csv'];
      // 元数据/配置文件忽略清单（业界惯例：这些是数据集的"说明书"不是数据本身）
      const IGNORE_NAMES = ['manifest', 'dataset_info', 'meta', 'metadata', 'schema', 'config', 'index', 'readme', 'license', 'terms'];
      const isIgnored = (name) => {
        const base = name.toLowerCase().replace(/\.(json|jsonl|csv|md|txt)$/i, '');
        return IGNORE_NAMES.includes(base) || name.startsWith('.');
      };
      const collect = (dir, depth) => {
        if (depth > 5) return;  // 防深层递归
        for (const e of fsp.readdirSync(dir, { withFileTypes: true })) {
          if (isIgnored(e.name)) continue;
          const fp = pathMod.join(dir, e.name);
          if (e.isDirectory()) {
            if (e.name === 'node_modules') continue;
            collect(fp, depth + 1);
          } else if (EXTS.includes(pathMod.extname(e.name).toLowerCase())) {
            files.push(fp);
          }
        }
      };
      if (st.isDirectory()) collect(abs, 0);
      else if (EXTS.includes(pathMod.extname(abs).toLowerCase())) files.push(abs);
      else return sendJson(res, 400, { ok: false, error: '不支持的文件类型（支持 ' + EXTS.join('/') + '），路径：' + abs });
      if (!files.length) return sendJson(res, 400, { ok: false, error: '文件夹内没有 json/jsonl/csv 文件：' + abs });
      if (files.length > 100) files = files.slice(0, 100);  // 上限保护

      // 逐文件解析合并
      const samples = [];
      const fileReports = [];
      for (const f of files) {
        try {
          if (fsp.statSync(f).size > 200 * 1024 * 1024) throw new Error('单文件超过 200MB 上限');
          const content = fsp.readFileSync(f, 'utf8');
          const parsed = parseFile(content, pathMod.basename(f));
          for (const s of parsed) samples.push(s);  // spread 展开超 10 万元素会 RangeError
          fileReports.push({ file: pathMod.relative(abs, f) || pathMod.basename(f), count: parsed.length, error: null });
        } catch (e) {
          fileReports.push({ file: pathMod.basename(f), count: 0, error: e.message.slice(0, 100) });
        }
      }
      const totalOk = fileReports.filter(r => !r.error).length;
      if (!samples.length) {
        return sendJson(res, 400, {
          ok: false,
          error: '解析出 0 条样本（' + totalOk + '/' + files.length + ' 个文件解析失败）',
          files: fileReports,
        });
      }
      return sendJson(res, 200, {
        ok: true,
        samples,
        files: fileReports,
        path: abs,
        isDir: st.isDirectory(),
        totalFiles: files.length,
      });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: '路径不存在或不可读：' + e.message.slice(0, 120) });
    }
  }

  // ── 布局清单（前端下拉）──
  if (pathname === '/api/dataset-tools/layouts' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, layouts: LAYOUTS });
  }

  // ── 导入分析：嗅探 + 质检漏斗（纯只读分析，不保存）──
  if (pathname === '/api/dataset-tools/analyze' && req.method === 'POST') {
    const body = await parseRequestBody(req, JSON_LIMIT);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    try {
      // 输入二选一：rawContent+fileName（直接粘贴/上传）或 samples 数组
      let samples = p.samples;
      if (!samples && p.rawContent) samples = parseFile(p.rawContent, p.fileName || 'data.json');
      if (!Array.isArray(samples) || !samples.length) return sendJson(res, 400, { ok: false, error: 'samples 数组或 rawContent 必填' });
      if (samples.length > 200000) return sendJson(res, 400, { ok: false, error: '样本数超过 20 万上限' });

      const sniff = sniffLayout(samples);
      const targetKind = p.targetKind || (LAYOUTS[sniff.layout] ? LAYOUTS[sniff.layout].kind : undefined);
      const funnel = await qualityFunnelAsync(normalize(samples, sniff.layout), buildFunnelOptions(p, sniff, targetKind));
      return sendJson(res, 200, {
        ok: true,
        layout: sniff,
        suggestedKind: LAYOUTS[sniff.layout] ? LAYOUTS[sniff.layout].kind : 'sft',
        funnel: summarizeFunnel(funnel),
        preview: funnel.samples.slice(0, 5),  // 通过样本预览
        rejectedPreview: samples.slice(0, 3), // 原始样本预览
      });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: '解析失败：' + e.message });
    }
  }

  // ── 转换并注册：质检通过后转成目标格式，直接注册进工作台数据集 ──
  if (pathname === '/api/dataset-tools/convert' && req.method === 'POST') {
    const body = await parseRequestBody(req, JSON_LIMIT);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    try {
      let samples = p.samples;
      if (!samples && p.rawContent) samples = parseFile(p.rawContent, p.fileName || 'data.json');
      if (!Array.isArray(samples) || !samples.length) return sendJson(res, 400, { ok: false, error: 'samples 或 rawContent 必填' });
      if (samples.length > 200000) return sendJson(res, 400, { ok: false, error: '样本数超过 20 万上限（与 analyze 一致，防单请求拖死进程）' });

      const sniff = sniffLayout(samples);
      const targetKind = p.targetKind || (LAYOUTS[sniff.layout] ? LAYOUTS[sniff.layout].kind : 'sft');
      if (targetKind === 'decision' && sniff.layout !== 'decision_kev') {
        return sendJson(res, 400, { ok: false, error: '决策格式只能从 decision_kev 布局转换（源布局: ' + sniff.layout + '）' });
      }
      // 质检漏斗（转换前强制执行——脏数据进训练集是事故之源）
      const funnel = await qualityFunnelAsync(normalize(samples, sniff.layout), buildFunnelOptions(p, sniff, targetKind));
      if (!funnel.samples.length) return sendJson(res, 400, { ok: false, error: '质检后样本数为 0——全部被漏斗拦截，请检查数据或放宽阈值' });
      // 转换：funnel.samples 已是归一化后的内部格式，只做一次映射，禁止二次 normalize
      const converted = convertTo(funnel.samples, targetKind);
      // 注册（复用工作台数据集存储：走内部注册接口逻辑）
      const qErrReg = datasetQuotaError(req.authActor || '');
      if (qErrReg) return sendJson(res, 429, { ok: false, error: qErrReg });
      const reg = await registerDataset({
        name: p.name || ('imported-' + Date.now()),
        kind: targetKind,
        createdBy: req.authActor || '',
        description: p.description || ('导入转换自 ' + sniff.layout + '（漏斗通过率 ' + (funnel.passRate * 100).toFixed(1) + '%）'),
        samples: converted,
        provenance: {
          schemaVersion: 1,
          source: 'import',
          sourceLayout: sniff.layout,
          sourceLayoutConfidence: sniff.confidence,
          targetKind,
          importedAt: Date.now(),
          rules: {
            targetLang: p.targetLang || null,
            minLen: p.minLen || null, maxLen: p.maxLen || null,
            minScore: Number(p.minScore) || 0,
            semanticThreshold: p.semanticThreshold || null,
            dedupStrategy: p.dedupStrategy === 'merge' ? 'merge' : 'drop',
            llmJudge: !!p.llmJudge,
            embeddingDedup: !!p.embeddingDedup,
            embeddingBackend: p.embeddingDedup ? (['remote', 'local'].includes(p.embeddingBackend) ? p.embeddingBackend : 'cloud') : null,
            embeddingModel: p.embeddingDedup ? (p.embeddingModel || null) : null,
            embeddingThreshold: p.embeddingDedup ? (p.embeddingThreshold != null ? Number(p.embeddingThreshold) : null) : null,
          },
          funnel: summarizeFunnel(funnel),
        },
      });
      return sendJson(res, 200, { ok: true, dataset: reg, funnel: summarizeFunnel(funnel) });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // ── 合成引擎清单（模块B）──
  if (pathname === '/api/dataset-tools/engines' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, engines: listEngines() });
  }

  // ── 数据合成（模块B：同步版，小批量）──
  if (pathname === '/api/dataset-tools/synthesize' && req.method === 'POST') {
    const body = await parseRequestBody(req, JSON_LIMIT);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    try {
      const result = await synthesize(p);
      if (p.templateId) { try { synthTemplates.recordUse(p.templateId); } catch (e2) {} }
      return sendJson(res, 200, { ok: true, ...result });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // ── 合成任务历史（持久化：服务重启后可查、可回读结果重新注册）──
  // ── 合成模板（P1：可复用的合成配方）──
  if (pathname === '/api/dataset-tools/templates' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, templates: synthTemplates.listTemplates() });
  }
  if (pathname === '/api/dataset-tools/templates' && req.method === 'POST') {
    const body = await parseRequestBody(req, 1024 * 1024);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    try {
      const template = synthTemplates.saveTemplate(body.data || {}, { actor: req.authActor || '', role: req.authRole || 'admin' });
      return sendJson(res, 200, { ok: true, template });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }
  // 团队共享模板库：查询 / 发布共享 / 从共享库导入（复制到自己的模板库）
  if (pathname === '/api/dataset-tools/templates/shared' && req.method === 'GET') {
    try {
      return sendJson(res, 200, { ok: true, templates: synthTemplates.listShared({
        q: u.searchParams.get('q') || '', tag: u.searchParams.get('tag') || '',
      }) });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }
  if (pathname === '/api/dataset-tools/templates/share' && req.method === 'POST') {
    const body = await parseRequestBody(req, 1024 * 1024);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    try {
      const template = synthTemplates.setShared(p.id, !!p.shared, { actor: req.authActor || '', role: req.authRole || 'admin' });
      return sendJson(res, 200, { ok: true, template });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }
  if (pathname === '/api/dataset-tools/templates/import-shared' && req.method === 'POST') {
    const body = await parseRequestBody(req, 1024 * 1024);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    try {
      const template = synthTemplates.importShared(p.id, { actor: req.authActor || '', name: p.name });
      return sendJson(res, 200, { ok: true, template });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }
  if (pathname === '/api/dataset-tools/templates/delete' && req.method === 'POST') {
    const body = await parseRequestBody(req, 1024 * 1024);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    try {
      synthTemplates.deleteTemplate((body.data || {}).id, { actor: req.authActor || '', role: req.authRole || 'admin' });
      return sendJson(res, 200, { ok: true });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }
  if (pathname === '/api/dataset-tools/templates/export' && req.method === 'GET') {
    try {
      const includeBuiltin = u.searchParams.get('includeBuiltin') === '1';
      return sendJson(res, 200, { ok: true, export: synthTemplates.exportTemplates({ includeBuiltin }) });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }
  if (pathname === '/api/dataset-tools/templates/import' && req.method === 'POST') {
    const body = await parseRequestBody(req, 2 * 1024 * 1024);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const data = body.data || {};
    try {
      const payload = data.export !== undefined ? data.export : data;
      const result = synthTemplates.importTemplates(payload, { overwrite: !!data.overwrite, actor: req.authActor || '', role: req.authRole || 'admin' });
      return sendJson(res, 200, { ok: true, result });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }
  if (pathname === '/api/dataset-tools/templates/history' && req.method === 'GET') {
    try {
      return sendJson(res, 200, { ok: true, template: synthTemplates.templateHistory(u.searchParams.get('id')) });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }
  if (pathname === '/api/dataset-tools/templates/rollback' && req.method === 'POST') {
    const body = await parseRequestBody(req, 1024 * 1024);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    try {
      const template = synthTemplates.rollbackTemplate(p.id, p.version, { actor: req.authActor || '', role: req.authRole || 'admin' });
      return sendJson(res, 200, { ok: true, template });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
  }

  // ── 合成任务历史（持久化：服务重启后可查、可回读结果重新注册）──
  if (pathname === '/api/dataset-tools/synth-tasks' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, tasks: listSynthTasks(u.searchParams.get('limit')) });
  }

  // ── 合成任务（异步版：立返任务ID，后台跑，可查进度/中断——大批量用这个）──
  if (pathname === '/api/dataset-tools/synth-tasks' && req.method === 'POST') {
    const body = await parseRequestBody(req, JSON_LIMIT);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    try {
      const tp = synthTemplates.applyTemplate(p.templateId, p);
      if ((tp.count || 20) <= 30) return sendJson(res, 400, { ok: false, error: '小批量（≤30条）请用同步 synthesize 接口，秒级返回无需任务' });
      const task = startSynthTask(tp);
      if (p.templateId) { try { synthTemplates.recordUse(p.templateId); } catch (e2) {} }
      return sendJson(res, 200, { ok: true, task: { id: task.id, status: task.status, total: task.total } });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }
  const taskMatch = pathname.match(/^\/api\/dataset-tools\/synth-tasks\/([^\/]+)(?:\/(stop))?$/);
  if (taskMatch) {
    const task = getSynthTask(taskMatch[1]);
    if (!task) return sendJson(res, 404, { ok: false, error: 'task not found' });
    if (taskMatch[2] === 'stop' && req.method === 'POST') {
      if (task.status === 'running') {
        stopSynthTask(task.id);
        return sendJson(res, 200, { ok: true, task: Object.assign({}, task, { status: 'stopping' }) });
      }
      return sendJson(res, 200, { ok: true, task });
    }
    return sendJson(res, 200, { ok: true, task });
  }

  // ── 跨数据集去重：只读分析（report）或按优先级清理（apply）──
  if (pathname === '/api/dataset-tools/cross-dedup' && req.method === 'POST') {
    const body = await parseRequestBody(req, 10 * 1024 * 1024);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    const ids = Array.isArray(p.datasetIds) ? p.datasetIds.slice(0, 20) : [];
    if (ids.length < 2) return sendJson(res, 400, { ok: false, error: '至少选择两个数据集进行跨数据集去重' });
    if (ids.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(id) || id.includes('..'))) {
      return sendJson(res, 400, { ok: false, error: '非法数据集 ID' });
    }
    const apply = p.apply === true || p.mode === 'apply';
    let loaded;
    try {
      loaded = ids.map(id => {
        const metaFile = path.join(DATASETS_DIR, id + '.meta.json');
        if (!fs.existsSync(metaFile)) throw new Error('数据集不存在：' + id);
        const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
        const file = path.join(DATASETS_DIR, String(meta.fileName || ''));
        if (!meta.fileName || !fs.existsSync(file)) throw new Error('数据文件不存在：' + (meta.name || id));
        const samples = parseDatasetFile(meta.fileName, fs.readFileSync(file, 'utf8'));
        if (!Array.isArray(samples)) throw new Error('数据集解析结果不是数组：' + (meta.name || id));
        return { id: meta.id, name: meta.name, kind: meta.kind, formatting: meta.formatting, fileName: meta.fileName, meta, samples };
      });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: e.message });
    }
    if (loaded.some(d => d.samples.length > 200000)) return sendJson(res, 400, { ok: false, error: '单个数据集样本数超过 20 万上限' });
    const report = CD.scan(loaded, { threshold: p.threshold });
    let applied = null;
    if (apply && report.duplicateSamples > 0) {
      const kept = CD.applyMarks(loaded, report.marks);
      applied = [];
      for (let i = 0; i < loaded.length; i++) {
        const d = loaded[i], k = kept[i];
        if (!k.removed) { applied.push({ id: d.id, name: d.name, removed: 0, count: d.samples.length }); continue; }
        const file = path.join(DATASETS_DIR, d.fileName);
        if (/\.jsonl$/i.test(d.fileName)) {
          fs.writeFileSync(file, k.samples.map(s => JSON.stringify(s)).join('\n') + '\n', 'utf8');
        } else {
          STORE.writeJsonSync(file, k.samples);
        }
        const prov = Object.assign({}, d.meta.provenance || {}, {
          crossDedup: {
            at: Date.now(), removed: k.removed, before: k.before, after: k.after,
            datasetIds: ids, threshold: report.threshold, keptByOrder: true,
          },
        });
        const buf = fs.readFileSync(file);
        const newMeta = Object.assign({}, d.meta, {
          count: k.after, provenance: prov, sizeBytes: buf.length,
          sha256: crypto.createHash('sha256').update(buf).digest('hex'), updatedAt: Date.now(),
        });
        STORE.writeJsonSync(path.join(DATASETS_DIR, d.id + '.meta.json'), Object.assign({}, newMeta, { samples: undefined }));
        applied.push({ id: d.id, name: d.name, removed: k.removed, count: k.after });
      }
    }
    return sendJson(res, 200, {
      ok: true, applied,
      report: {
        threshold: report.threshold, datasetCount: report.datasetCount,
        totalSamples: report.totalSamples, duplicateSamples: report.duplicateSamples,
        pairCount: report.pairCount, truncated: report.truncated,
        byDataset: report.byDataset, pairs: report.pairs,
      },
    });
  }

  return false;
}

// 内部：注册数据集（复用 model-training 的存储路径与 meta 规范）
const fs = require('node:fs');
const path = require('node:path');
const DATASETS_DIR = path.join(__dirname, '..', 'data', 'model-training', 'datasets');
try { fs.mkdirSync(DATASETS_DIR, { recursive: true }); } catch (e) {}
// 按用户数据集配额（与 model-training.js 的 quotaError 同源：users.json 的 quota.maxDatasets，0=不限）
function datasetQuotaError(actor) {
  if (!actor) return '';
  const rec = USERS.getUser(actor);
  if (!rec) return '';
  const max = rec.quota ? Number(rec.quota.maxDatasets) : 0;
  if (!(max > 0)) return '';
  let n = 0;
  try {
    for (const f of fs.readdirSync(DATASETS_DIR)) {
      if (!f.endsWith('.meta.json')) continue;
      try {
        const m = STORE.readJson(path.join(DATASETS_DIR, f), {});
        if (m && m.createdBy === actor) n++;
      } catch (e) {}
    }
  } catch (e) {}
  if (n >= max) return '数据集配额已用尽（' + n + '/' + max + '），请联系管理员调整配额';
  return '';
}
function newId(prefix) {
  return prefix + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
async function registerDataset(ds) {
  ds.id = newId('ds');
  ds.fileName = ds.id + '.json';
  ds.createdAt = Date.now();
  if (!ds.formatting) ds.formatting = ds.kind === 'multimodal' ? 'sharegpt' : 'alpaca';
  ds.provenance = normalizeProvenance(ds.provenance, ds);
  // 原子写：避免注册过程中进程被杀留下半截数据集（旧 readJson 会把损坏文件当空库）
  STORE.writeJsonSync(path.join(DATASETS_DIR, ds.fileName), ds.samples);
  STORE.writeJsonSync(path.join(DATASETS_DIR, ds.id + '.meta.json'),
    Object.assign({}, ds, { samples: undefined, count: ds.samples.length }));
  return { id: ds.id, name: ds.name, kind: ds.kind, count: ds.samples.length, createdAt: ds.createdAt };
}

module.exports = { handleDatasetToolsRequest };
