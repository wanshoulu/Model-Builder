/**
 * 模型训练工作台 — 后端路由（/api/model-training/*）
 *
 * 定位：易用的 LLaMA-Factory 前端控制台。本地只做配置/编排/展示，
 * 训练与推理全部在远端 GPU 服务器执行（远端需安装 LLaMA-Factory）。
 *
 * 端点：
 *   GET  /api/model-training/servers                 服务器列表（密码不回传）
 *   POST /api/model-training/servers                 新增/更新服务器（upsert by id）
 *   POST /api/model-training/servers/delete          删除服务器
 *   POST /api/model-training/servers/test            连通性测试（SSH + LLaMA-Factory 检测 + GPU 概览）
 *   GET  /api/model-training/datasets                数据集列表（本地管理）
 *   POST /api/model-training/datasets                上传数据集（JSON 正文，alpaca/sharegpt/preference）
 *   POST /api/model-training/datasets/delete         删除数据集
 *   POST /api/model-training/datasets/preview        预览数据集样本
 *   POST /api/model-training/config/preview          按表单生成 LLaMA-Factory YAML（不提交，供检查）
 *   POST /api/model-training/jobs                    创建训练任务（传 YAML 到远端并启动）
 *   GET  /api/model-training/jobs                    任务列表
 *   GET  /api/model-training/jobs/:id                任务详情（含实时日志尾部）
 *   POST /api/model-training/jobs/:id/stop           停止任务
 *   POST /api/model-training/jobs/:id/delete         删除任务记录
 *   POST /api/model-training/jobs/:id/chat           用训练产物测试对话（远端起临时 API 或 chat 命令）
 *   POST /api/model-training/jobs/:id/export         生成合并导出命令说明（merge_lora）
 *
 * 数据落盘：data/model-training/
 *   servers.json     服务器配置（凭据 AES-256-GCM 加密、密钥 .secret-key；TOFU 主机指纹 hostFingerprint）
 *   datasets/<id>.json  数据集文件（同时保存 dataset_info 片段）
 *   jobs/<id>.json   任务记录（状态/日志尾部缓存在内存，重启后从远端对账）
 *
 * 远端约定（工作台自动完成，无需手工）：
 *   - 工作目录 ~/ai-harbor-training/（可配 remoteWorkdir）
 *   - 数据集放 <workdir>/data/，并合并进 dataset_info.json
 *   - 任务配置 <workdir>/jobs/<id>.yaml
 *   - 训练输出 <workdir>/saves/<id>/
 *   - 日志 <workdir>/logs/<id>.log（nohup 后台运行）
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { Client } = require('ssh2');
const STORE = require('./json-store');
const EVAL = require('./model-evaluation');
const DT = require('./dataset-tools');
const MODEL_REGISTRY = require('./model-registry');
const MODEL_SERVING = require('./model-serving');
const SYNTH = require('./dataset-synthesis');
const SCORERS = require('./custom-scorers');
const NOTIFY = require('./notify');
const AUDIT = require('./audit');
const PII = require('./pii');
const TOKENS = require('./tokens');
const USERS = require('./users');
const SWEEP = require('./sweep');
const DV = require('./dataset-versions');
const DR = require('./dataset-review');
const BENCH = require('./benchmarks');
const ENGINES = require('./engine-adapters');

const STORE_DIR = path.join(__dirname, '..', 'data', 'model-training');
const SERVERS_FILE = path.join(STORE_DIR, 'servers.json');
const DATASETS_DIR = path.join(STORE_DIR, 'datasets');
const JOBS_DIR = path.join(STORE_DIR, 'jobs');
const MODELS_FILE = path.join(STORE_DIR, 'models.json');
const SERVICES_FILE = path.join(STORE_DIR, 'services.json');
const SWEEPS_DIR = path.join(STORE_DIR, 'sweeps');

// ── 存储 ────────────────────────────────────────────────────────────────

function ensureDirs() {
  for (const d of [STORE_DIR, DATASETS_DIR, JOBS_DIR]) {
    fs.mkdirSync(d, { recursive: true });
  }
}
ensureDirs();

/**
 * 统一走 json-store：写用 tmp+fsync+rename 原子替换，损坏文件隔离备份而非静默当空库。
 * 这里保留同步写语义（现有调用点都是同步的），并发保护由 saveJob 的读改写事务提供。
 */
function readJson(file, fallback) { return STORE.readJson(file, fallback); }
function writeJson(file, obj) { STORE.writeJsonSync(file, obj); }

// RLCD 脚本环境根目录（Windows 开发机默认 D:/llm-training；Linux 容器默认 /opt/rlcd-training，均可用 RLCD_ROOT 覆盖）
const RLCD_ROOT = process.env.RLCD_ROOT || (process.platform === 'win32' ? 'D:/llm-training' : '/opt/rlcd-training');

/**
 * 凭据加密落盘：AES-256-GCM，机器密钥存 STORE_DIR/.secret-key（0600）。
 * 历史缺陷：SSH 密码/私钥明文写 servers.json。密文以 enc:v1: 前缀标记，decSecret 兼容历史明文。
 */
const SECRET_KEY_FILE = path.join(STORE_DIR, '.secret-key');
let _secretKey = null;
function getSecretKey() {
  if (_secretKey) return _secretKey;
  try {
    const hex = fs.readFileSync(SECRET_KEY_FILE, 'utf8').trim();
    if (hex.length === 64) { _secretKey = Buffer.from(hex, 'hex'); return _secretKey; }
  } catch (e) { /* 首次使用时生成 */ }
  _secretKey = crypto.randomBytes(32);
  fs.writeFileSync(SECRET_KEY_FILE, _secretKey.toString('hex'), { mode: 0o600 });
  return _secretKey;
}
function encSecret(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', getSecretKey(), iv);
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return 'enc:v1:' + iv.toString('base64') + ':' + c.getAuthTag().toString('base64') + ':' + enc.toString('base64');
}
function decSecret(v) {
  if (typeof v !== 'string' || !v.startsWith('enc:v1:')) return v || undefined; // 历史明文兜底
  try {
    const parts = v.split(':');
    const d = crypto.createDecipheriv('aes-256-gcm', getSecretKey(), Buffer.from(parts[2], 'base64'));
    d.setAuthTag(Buffer.from(parts[3], 'base64'));
    return Buffer.concat([d.update(Buffer.from(parts[4], 'base64')), d.final()]).toString('utf8');
  } catch (e) { return undefined; }
}
const crypto = require('crypto');
function newId(prefix) {
  return prefix + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}
/**
 * 所有来自 URL / body 的资源 id（jobId / datasetId）必须过白名单。
 * 历史缺陷：GET /jobs/..%5Cservers 可读到 data/model-training/servers.json
 * 明文凭据；datasets/delete 的 id 可越界删任意 .json。
 */
const SAFE_ID = /^[A-Za-z0-9_-]+$/;
function isSafeId(id) {
  const s = String(id == null ? '' : id);
  return s.length > 0 && s.length <= 128 && SAFE_ID.test(s);
}
function badId(res) {
  return sendJson(res, 400, { ok: false, error: '无效的资源 ID（仅允许字母、数字、下划线、连字符）' });
}

/**
 * POSIX shell 单引号转义：所有拼进 bash -c 的用户可控值必须过这里。
 * 单引号内除单引号本身外都是字面量，采用 '"'"' 中断-转义-续接的标准写法。
 * 历史风险：remoteWorkdir / cliPath / modelName 等字段来自 API body，
 * 未经转义直接拼接进 nohup bash -c '...'，可注入任意命令。
 */
function shq(s) {
  return "'" + String(s == null ? '' : s).replace(/'/g, "'\"'\"'") + "'";
}

/**
 * 支持 ~ 展开的路径引用：远端命令里 workdir 写作 '~/xxx' 时，
 * 单引号内 tilde 不展开（2026-11-12 实证：会落成 $HOME 下字面量 '~' 目录）。
 * wq() 把 ~ 前缀翻译成 "$HOME/..."（双引号内 $HOME 由远端 shell 展开；
 * 本地 Git Bash 同样有 $HOME），其余情况仍走 shq() 单引号转义。
 * 要求路径不含双引号（validateServerFields 对 remoteWorkdir 已拒绝）。
 */
function wq(p) {
  const s = String(p == null ? '' : p);
  if (s === '~') return '"$HOME"';
  if (s.indexOf('~/') === 0) return '"$HOME/' + s.slice(2) + '"';
  return shq(s);
}

/**
 * 解析 python 解释器路径。历史缺陷：评估/对话/kev 站点硬编码
 * dirname(cliPath)+'/python.exe'（Windows 残留），Linux 远端不存在该文件，
 * 设置 cliPath 后评估、对话、kev 全部失败。
 * 优先级：server.pythonBin（用户显式配置）> cliPath 同目录 python
 * （含路径分隔符时才推导）> 本地 'python' / 远端 'python3'。
 */
function resolvePyBin(server) {
  const s = server || {};
  if (typeof s.pythonBin === 'string' && s.pythonBin.trim()) return s.pythonBin.trim();
  const cli = String(s.cliPath || '').trim();
  if (cli && /[\\/]/.test(cli)) {
    const dir = cli.replace(/[\\/]+$/, '').replace(/[\\/][^\\/]+$/, '');
    if (/^[A-Za-z]:[\\/]/.test(cli)) return dir + '/python.exe'; // Windows 本地 venv
    return dir + '/python';                                      // 远端 Linux / Git Bash
  }
  // 本机模式也按平台区分：Linux/macOS 上通常只有 python3（无 python 别名），
  // 只有 Windows 本地（Git Bash）才优先 'python'。
  if (isLocal(s)) return process.platform === 'win32' ? 'python' : 'python3';
  return 'python3';
}

/**
 * LLaMA-Factory 命令附加环境变量前缀（server.extraEnv，每行 KEY=VALUE）。
 * 用于解决同一 venv 内 transformers 版本冲突（如 llamafactory 要求 <=5.6.0、
 * kev 要求 >=5.17）：把兼容版本的包装到独立目录，再用 PYTHONPATH 只在
 * LLaMA-Factory 命令上覆盖，kev/RLCD 命令不受影响。
 * 值限定为无空格/无引号/无 shell 元字符的安全字符（validateServerFields 已校验），
 * 因此可直接以 KEY=VALUE 形式拼在命令前，并能安全嵌入单引号嵌套的命令串。
 */
function lfEnvPrefix(server, gpuIds) {
  const raw = server && server.extraEnv;
  // Windows 上 Python 管道输出默认走本地代码页（如 cp936），Node 按 UTF-8 解码会乱码；
  // 统一强制 UTF-8，保证对话/日志输出可读。
  const out = ['PYTHONIOENCODING=utf-8'];
  const gpuEnv = gpuEnvPrefix(gpuIds);
  if (gpuEnv) out.push(gpuEnv.trim());
  String(raw).split(/\r?\n/).forEach(function (line) {
    const s = line.trim();
    if (!s) return;
    const i = s.indexOf('=');
    if (i <= 0) return;
    if (s.slice(0, i) === 'PYTHONIOENCODING') return;
    out.push(s.slice(0, i) + '=' + s.slice(i + 1));
  });
  return out.join(' ') + ' ';
}

/**
 * 杀整个训练进程树（含 python 孙进程）。
 * 平台启动链：node → bash(-c) → nohup bash → python；pid 文件记录的是 nohup 外壳 bash。
 * 旧实现只 kill $PID + pkill -P $PID（直接子进程），python 孙进程会漏杀——
 * 2026-11-11 实测：停止 RLCD 任务后 python 孤儿占 3.3GB 内存，后续任务被内存预检拒绝。
 * 修复：①bash 层递归收集进程树（pgrep -P）统一 kill；②本地模式追加 Windows 原生
 * taskkill /T /F 兜底——Git Bash (MSYS) 的 pgrep 只见 MSYS 进程表，Windows 原生
 * python 不在其中，taskkill /T 按 Windows 进程树击杀是本地模式的权威手段。
 */
function buildKillTreeCommand(jobId, workdir) {
  // Windows SSH 服务器：Git Bash 的 pgrep 看不见 Windows 原生进程（训练是
  // Start-Process cmd → python，全在原生进程表）。用 PowerShell 按命令行匹配
  // jobId 击杀整个进程链（cmd /c → python），等价本地模式的 taskkill /T 思路。
  // bash 兜底链在前：pid 文件若存在且有效（Git Bash 起的进程）先用 Unix kill。
  const psKill = [
    '$procs = Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match \'' + jobId + '\' }',
    'foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }',
    'Write-Output PS_KILLED',
  ].join('; ');
  const b64 = Buffer.from(psKill, 'utf16le').toString('base64');
  return 'cd ' + wq(workdir) + ' && if [ -f run/' + jobId + '.pid ]; then PID=$(cat run/' + jobId + '.pid); ' +
    'kill $PID 2>/dev/null; kill -9 $PID 2>/dev/null; fi; ' +
    'powershell -NoProfile -EncodedCommand ' + b64 + ' 2>/dev/null; echo killed-tree';
}

/**
 * Linux/macOS 远端：递归终止 pid 及其后代进程。
 * vLLM / llama-server 会 fork 多个 worker 进程，只杀 pid 文件记录的父进程会留下孤儿
 * 进程继续占用显存/端口，因此这里先递归 kill -TERM 整棵树，再兜底 kill -9。
 */
function buildKillTreeUnixCommand(runId, workdir) {
  return 'cd ' + wq(workdir) + ' && ' +
    'if [ -f run/' + runId + '.pid ]; then PID=$(cat run/' + runId + '.pid); ' +
    'kill_tree() { for c in $(pgrep -P "$1" 2>/dev/null); do kill_tree "$c"; done; kill -TERM "$1" 2>/dev/null; }; ' +
    'kill_tree "$PID"; sleep 1; kill -9 "$PID" 2>/dev/null; fi; echo killed-tree-unix';
}

/** 本地模式 Windows 原生进程树击杀（权威兜底）。
 *  按【命令行匹配】而不是 pid 文件：pid 文件指向的 nohup bash 可能已被 bash 层 kill
 *  杀掉（taskkill /T /PID <死进程> 无效）；而训练 python 命令行里 --out saves/<jobId>
 *  是任务唯一标识，torch dataloader 的子 python 也继承同样命令行/父链。
 *  用 CIM Win32_Process 枚举命令行含 jobId 的进程，从叶子往根逐个 taskkill /F。
 */
function killTreeWindows(jobId) {
  if (process.platform !== 'win32') return; // 仅 Windows 本地模式；Linux/macOS 走 bash kill 链路
  try {
    const out = cp.execSync(
      'powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like \'*' + jobId + '*\' } | Select-Object -ExpandProperty ProcessId"',
      { encoding: 'utf8', timeout: 20000, windowsHide: true });
    const pids = String(out).split(/\s+/).map(s => parseInt(s, 10)).filter(n => Number.isFinite(n) && n > 0);
    if (!pids.length) return;
    // 过滤掉自己（node 服务进程的命令行也可能含 jobId——按 Name=python/bash 过滤更稳，但
    // Select-Object 已只拿 PID；用 taskkill 逐个强杀，非 python/bash 的（比如自己）跳过）
    for (const pid of pids) {
      try {
        // 确认是 python/bash 再杀（防止误杀命令行恰好含 jobId 的无关进程）
        const name = cp.execSync(
          'powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter \'ProcessId=' + pid + '\').Name"',
          { encoding: 'utf8', timeout: 8000, windowsHide: true }).trim();
        if (/python|bash|sh\.exe/i.test(name)) {
          cp.execSync('taskkill /T /F /PID ' + pid, { stdio: 'ignore', timeout: 10000, windowsHide: true });
        }
      } catch (e) { /* 单个失败继续 */ }
    }
  } catch (e) { /* 兜底失败不阻塞——bash 层已尽力 */ }
}

/**
 * 清理任务全部产物（删除任务时联动）：saves/<id>/、rlcd-data/<id>/、
 * logs/<id>.*、run/<id>.pid、evals/eval-<id>-*、jobs/<id>.*.yaml（本地/远端同构命令）。
 */
function buildCleanupCommand(jobId, workdir) {
  return 'cd ' + wq(workdir) + ' && ' +
    'rm -rf saves/' + jobId + ' rlcd-data/' + jobId + ' evals/eval-' + jobId + '-* 2>/dev/null; ' +
    'rm -f logs/' + jobId + '.log logs/' + jobId + '.exit run/' + jobId + '.pid jobs/' + jobId + '.yaml jobs/' + jobId + '.resume.yaml jobs/' + jobId + '.chat.py jobs/' + jobId + '.export.yaml jobs/' + jobId + '-eval.yaml 2>/dev/null; ' +
    'ls data/ 2>/dev/null | grep "^ds-" | while read F; do case "$F" in ' + jobId + '-eval*) rm -f "data/$F";; esac; done; ' +
    'echo cleaned-' + jobId;
}

/**
 * 服务器配置字段白名单校验：host / username / workdir / cliPath 等
 * 会被写进命令与 SSH 连接，拒绝控制字符与换行（防止把配置字段当命令注入面）。
 * 返回 null 表示通过，否则返回错误消息。
 */
function validateServerFields(p) {
  const strFields = [
    ['host', p.host], ['username', p.username],
    ['remoteWorkdir', p.remoteWorkdir], ['cliPath', p.cliPath],
    ['pythonBin', p.pythonBin], ['name', p.name],
    ['rlcdRoot', p.rlcdRoot],
  ];
  for (const [label, v] of strFields) {
    if (v == null) continue;
    const s = String(v);
    if (s.length > 512) return label + ' 过长（上限 512 字符）';
    if (/[\r\n\x00-\x1f]/.test(s)) return label + ' 含非法控制字符';
    if (label === 'host' && !/^[A-Za-z0-9._-]+$/.test(s)) return 'host 仅允许字母、数字、点、下划线、连字符';
    if (label === 'username' && !/^[A-Za-z0-9._@-]+$/.test(s)) return 'username 仅允许字母、数字、点、下划线、连字符、@';
    // remoteWorkdir 走 wq()（~/ 前缀进双引号），额外拒绝双引号与反斜杠防止破坏引用
    if (label === 'remoteWorkdir' && (s.startsWith('-') || /[;&|`$<>"\\]/.test(s))) return 'remoteWorkdir 含 shell 元字符';
    if (label === 'cliPath' && /[;&|`$<>]/.test(s)) return 'cliPath 含 shell 元字符';
    if (label === 'pythonBin' && /[;&|`$<>]/.test(s)) return 'pythonBin 含 shell 元字符';
    if (label === 'rlcdRoot' && /[;&|`$<>]/.test(s)) return 'rlcdRoot 含 shell 元字符';
  }
  if (p.port != null && (!Number.isInteger(Number(p.port)) || Number(p.port) < 1 || Number(p.port) > 65535)) {
    return 'port 必须是 1-65535 的整数';
  }
  if (p.extraEnv != null) {
    const s = String(p.extraEnv);
    if (s.length > 2000) return 'extraEnv 过长（上限 2000 字符）';
    const lines = s.split(/\r?\n/);
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      const i = t.indexOf('=');
      if (i <= 0) return 'extraEnv 每行须为 KEY=VALUE 形式';
      const k = t.slice(0, i);
      const v = t.slice(i + 1);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) return 'extraEnv 变量名非法：' + k;
      if (!/^[A-Za-z0-9_./:@,+=-]*$/.test(v)) return 'extraEnv 值含非法字符（仅允许字母、数字与 _ . / : @ , + = -）：' + k;
    }
  }
  return null;
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json;charset=utf-8' });
  res.end(JSON.stringify(obj));
}

function parseRequestBody(req, maxSize) {
  maxSize = maxSize || 50 * 1024 * 1024; // 数据集上传放宽到 50MB
  return new Promise(function (resolve) {
    var chunks = [];
    var totalLen = 0;
    req.on('data', function (chunk) {
      totalLen += chunk.length;
      if (totalLen > maxSize) { req.destroy(); resolve({ error: 'Request body too large' }); return; }
      chunks.push(chunk);
    });
    req.on('end', function () {
      try {
        resolve({ data: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
      } catch (e) {
        resolve({ error: (e && e.message) || 'invalid json' });
      }
    });
    req.on('error', function () { resolve({ error: 'request aborted' }); });
  });
}

// ── 服务器配置 ──────────────────────────────────────────────────────────

function listServers() {
  return readJson(SERVERS_FILE, []);
}
function saveServers(list) {
  writeJson(SERVERS_FILE, list);
}
function sanitizeServer(s) {
  // 回传前端时抹掉密码与私钥本体，只暴露"是否已配置"标志
  return Object.assign({}, s, {
    password: undefined, privateKey: undefined,
    hasPassword: !!s.password, hasPrivateKey: !!s.privateKey
  });
}
function findServer(id) {
  return listServers().find(function (s) { return s.id === id; }) || null;
}
// 跨实例同步来的历史任务/模型在本实例找不到所属训练服务器时，给出可操作的中文错误
function missingServerError(serverId) {
  return '所属训练服务器未在本实例配置（serverId=' + (serverId || '—') +
    '），该记录可能是从其他实例同步的历史快照，请到原实例执行此操作';
}

// ── SSH 执行器（ssh2）──────────────────────────────────────────────────

/**
 * 在远端执行命令。返回 { code, stdout, stderr }。
 * options.timeoutMs 默认 60s；训练启动类命令用短超时（nohup 立即返回）。
 *
 * 本地模式（server.local === true）：不经 SSH，直接在本机执行。
 * 为了让远端命令语义尽量通吃，本地模式统一经 bash（Git Bash）执行，
 * 支持 mkdir -p / nohup / kill -0 等 Unix 语法；路径用 POSIX 形式（/d/...）。
 */
function isLocal(server) { return !!(server && server.local); }

/** Windows 路径 ↔ bash 路径（D:/x 或 D:\x → /d/x）。非盘符路径原样返回。 */
function toBashPath(p) {
  const s = String(p || '');
  const m = s.match(/^([A-Za-z]):[\\\/](.*)$/);
  if (!m) return s.replace(/\\/g, '/');
  return '/' + m[1].toLowerCase() + '/' + m[2].replace(/\\/g, '/');
}

const BASH_EXE = (function () {
  // Linux/macOS 容器环境：直接用系统 bash，跳过全部 Windows 探测路径
  // （历史残留：D:\software\workbuddy 等 Windows 路径在容器启动日志里
  // 连续报 not found 噪音，且探测本身浪费时间）。
  if (process.platform !== 'win32') return 'bash';
  // 依次探测可用的 bash：Windows 内置 OpenSSH 自带的没有 bash，用 Git Bash。
  // 探测必须验证「能访问 Windows 盘符路径」——C:\Windows\System32\bash.exe 是 WSL
  // 的入口，能执行 echo 但它的 / 是 Linux 根目录，cd D:/xxx 会失败，导致训练
  // 状态判定（kill -0 在 WSL PID 空间里）与产物探测全部静默失效。
  const candidates = [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'D:\\software\\workbuddy\\resources\\vendor\\PortableGit\\bin\\bash.exe',
    'C:\\Windows\\System32\\bash.exe',
    'bash',
  ];
  for (const c of candidates) {
    try {
      // 双重验证：能执行 + 能 cd 进 Windows 盘符路径（WSL bash 在这里失败）。
      // 注意用 execSync + 带引号字符串：spawnSync 带引号的参数数组方式在
      // WMI DETACHED 环境下 stdout 会异常为空。
      const probe = 'cd D:/ && test -d . && echo POSIX_WIN_OK';
      const r = cp.execSync('"' + c + '" -c "' + probe + '"', { encoding: 'utf8', timeout: 8000, windowsHide: true });
      if (/POSIX_WIN_OK/.test(r || '')) return c;
    } catch (e) {}
  }
  return 'bash';
})();

function localExec(command, timeoutMs) {
  timeoutMs = timeoutMs || 60000;
  return new Promise(function (resolve, reject) {
    // 命令经 stdin 喂给 `bash -s`：绕开 Windows 命令行引号转义的所有坑。
    // execSync + JSON.stringify 在命令含 "$( )" 双引号结构时会被 Windows
    // 参数解析拆散（实测 pidRes 命令输出变成乱码）；spawn 参数数组在
    // WMI DETACHED 环境下 stdout 静默为空。stdin 方式两者皆无。
    // 必须用异步 spawn 而非 execSync：后者同步阻塞事件循环，本地评估
    // 最长 30 分钟，期间整个服务（HTTP/任务轮询）全部冻结。
    let child;
    try {
      child = cp.spawn(BASH_EXE, ['-s'], { windowsHide: true });
    } catch (e) { return reject(e); }
    let stdout = '', stderr = '';
    const MAXBUF = 16 * 1024 * 1024;
    let done = false;
    const t = setTimeout(function () {
      if (done) return;
      done = true;
      try { child.kill(); } catch (e) { /* ignore */ }
      reject(new Error('本地命令超时（' + Math.round(timeoutMs / 1000) + 's）：' + command.slice(0, 80)));
    }, timeoutMs);
    child.stdout.on('data', function (d) { if (stdout.length < MAXBUF) stdout += d; });
    child.stderr.on('data', function (d) { if (stderr.length < MAXBUF) stderr += d; });
    child.stdin.on('error', function () { /* bash 早退触发 EPIPE，忽略 */ });
    child.on('error', function (e) {
      if (done) return;
      done = true; clearTimeout(t); reject(e);
    });
    child.on('close', function (code) {
      if (done) return;
      done = true; clearTimeout(t);
      // 与原 execSync 语义一致：非零退出码也从已捕获输出恢复（不 reject）
      resolve({ code: code == null ? 1 : code, stdout: stdout || '', stderr: stderr || '' });
    });
    child.stdin.end(command + '\n');
  });
}

/** 本地写文件：remotePath 可能是 ~/... 或 D:/... 形式，统一归一后写盘 */
function localWriteFile(remotePath, content) {
  return new Promise(function (resolve, reject) {
    let p = String(remotePath || '');
    if (p.startsWith('~/') || p === '~') {
      p = path.join(process.env.USERPROFILE || process.env.HOME || '', p.slice(2));
    }
    fs.mkdir(path.dirname(p), { recursive: true }, function (err) {
      if (err) return reject(err);
      fs.writeFile(p, content, function (e2) { e2 ? reject(e2) : resolve({ ok: true, path: p }); });
    });
  });
}

/**
 * TOFU 主机指纹校验（防 SSH 中间人）：首次连接记录 sha256 指纹到服务器记录，
 * 之后每次连接比对，不一致立即拒绝。服务器重装/换钥后编辑保存一次可重置。
 */
function hostVerifierFor(server) {
  return function (hash, cb) {
    const fp = String(hash || '').replace(/=+$/, '');
    const stored = server.hostFingerprint;
    if (!stored) {
      try {
        const list = listServers();
        const rec = list.find(function (s) { return s.id === server.id; });
        if (rec && !rec.hostFingerprint) { rec.hostFingerprint = fp; saveServers(list); }
        server.hostFingerprint = fp;
      } catch (e) { /* 指纹记录失败不阻断本次连接 */ }
      return cb(true);
    }
    cb(stored === fp);
  };
}

function sshExec(server, command, timeoutMs) {
  timeoutMs = timeoutMs || 60000;
  if (isLocal(server)) return localExec(command, timeoutMs);
  return new Promise(function (resolve, reject) {
    const conn = new Client();
    let settled = false;
    const finish = (fn, arg) => { if (!settled) { settled = true; try { conn.end(); } catch (e) {} fn(arg); } };
    const timer = setTimeout(function () {
      finish(reject, new Error('SSH 命令超时（' + Math.round(timeoutMs / 1000) + 's）：' + command.slice(0, 80)));
    }, timeoutMs);

    conn.on('ready', function () {
      conn.exec(command, { pty: false }, function (err, stream) {
        if (err) { clearTimeout(timer); finish(reject, err); return; }
        let stdout = '';
        let stderr = '';
        let streamClosed = false;   // stream 正常收尾后，连接层的 RST 一律忽略
        stream.on('data', function (d) { stdout += d.toString(); if (stdout.length > 2 * 1024 * 1024) stdout = stdout.slice(-1024 * 1024); });
        stream.stderr.on('data', function (d) { stderr += d.toString(); if (stderr.length > 1024 * 1024) stderr = stderr.slice(-512 * 1024); });
        stream.on('close', function (code) {
          streamClosed = true;
          clearTimeout(timer);
          finish(resolve, { code: code === null ? 0 : code, stdout: stdout, stderr: stderr });
        });
        // Windows sshd + Git Bash 组合：命令退出后连接常以 RST 而非 FIN 收尾，
        // ssh2 在 conn 层抛 read ECONNRESET。命令已拿到完整输出/退出码时这是
        // 无害噪声（2026-11-13 实测：mkdir/上传全部成功仍报 reset）。
        stream.on('exit', function () { streamClosed = true; });
        conn.once('close', function () { if (streamClosed) { clearTimeout(timer); try { conn.end(); } catch (e) {} } });
      });
    }).on('error', function (err) {
      // stream 已收尾后的连接层错误（RST）不当作命令失败
      if (settled) return;
      clearTimeout(timer);
      if (/host key/i.test(String((err && err.message) || ''))) {
        finish(reject, new Error('SSH 主机指纹校验失败（防中间人拦截）：远端密钥与首次连接记录不一致。若确认服务器已重装/换钥，编辑该服务器重新保存一次即可重置指纹。'));
        return;
      }
      finish(reject, err);
    }).connect({
      host: server.host,
      port: server.port || 22,
      username: server.username,
      password: decSecret(server.password) || undefined,
      privateKey: decSecret(server.privateKey) || undefined,
      readyTimeout: 15000,
      keepaliveInterval: 10000,
      hostHash: 'sha256',
      hostVerifier: hostVerifierFor(server),
    });
  });
}

/** 远端写文件：通过 stdin 流写入（避免转义地狱），command 为 `cat > path` 形式 */
function sshWriteFile(server, remotePath, content) {
  if (isLocal(server)) {
    // remotePath 里可能是 ~/xxx（workdir 前缀），归一为 Windows 路径后写盘
    let p = String(remotePath || '');
    if (p.startsWith('~')) {
      const rest = p.slice(1).replace(/^([\\/])/, '');
      p = path.join(process.env.USERPROFILE || process.env.HOME || '', rest);
    }
    return localWriteFile(p, content);
  }
  return new Promise(function (resolve, reject) {
    const conn = new Client();
    let settled = false;
    let stderr = '';
    const finish = (fn, arg) => { if (!settled) { settled = true; try { conn.end(); } catch (e) {} fn(arg); } };
    // 安全网：写入流最迟 30s 内完成（Git Bash sshd 下 stream close 事件实测不触发，
    // exit 事件触发——2026-11-13 提交训练挂死的根因）。超时则查证文件是否已落盘。
    const timer = setTimeout(function () {
      conn.exec('test -s ' + wq(remotePath) + ' && echo EXISTS', function (err, s2) {
        if (err || !s2) { finish(reject, new Error('写入超时且无法查证: ' + String(remotePath))); return; }
        let o = '';
        s2.on('data', c => o += c);
        s2.on('close', () => {
          if (/EXISTS/.test(o)) finish(resolve, { ok: true });
          else finish(reject, new Error('写入超时且远端文件为空: ' + String(remotePath)));
        });
        s2.on('exit', () => { if (!/EXISTS/.test(o)) { setTimeout(() => { if (/EXISTS/.test(o)) finish(resolve, { ok: true }); }, 500); } });
      });
    }, 30000);
    conn.on('ready', function () {
      conn.exec('cat > ' + wq(remotePath), function (err, stream) {
        if (err) { clearTimeout(timer); finish(reject, err); return; }
        stream.stderr.on('data', function (d) { stderr += d.toString(); });
        // Windows Git Bash sshd：exit 可靠触发、close 可能永远不触发（实测）。
        // 两者谁先到都按同一退出码语义结算；都不到则由 30s 安全网查证。
        let code = null;
        const settle = function () {
          clearTimeout(timer);
          finish(code == null || code === 0 ? resolve : reject,
            code == null || code === 0 ? { ok: true } : new Error('写入失败: ' + stderr));
        };
        stream.on('close', function (c) { code = c; settle(); });
        stream.on('exit', function (c) {
          code = c;
          // exit 到达后 close 一般紧随；给 400ms 缓冲让 close 补充 stderr 尾部数据
          setTimeout(settle, 400);
        });
        stream.end(content);
      });
    }).on('error', function (err) {
      if (settled) return;
      clearTimeout(timer);
      if (/host key/i.test(String((err && err.message) || ''))) {
        finish(reject, new Error('SSH 主机指纹校验失败（防中间人拦截）：远端密钥与首次连接记录不一致。若确认服务器已重装/换钥，编辑该服务器重新保存一次即可重置指纹。'));
        return;
      }
      finish(reject, err);
    })
      .connect({
        host: server.host,
        port: server.port || 22,
        username: server.username,
        password: decSecret(server.password) || undefined,
        privateKey: decSecret(server.privateKey) || undefined,
        readyTimeout: 15000,
        hostHash: 'sha256',
        hostVerifier: hostVerifierFor(server),
      });
  });
}

// ── YAML 生成（对齐 LLaMA-Factory examples 官方结构）──────────────────

function yamlScalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number') return String(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  const s = String(v);
  // 含特殊字符的字符串加引号
  if (/[:#{}[\],&*?|>'"%@`\n\r]/.test(s) || /^\s|\s$/.test(s) || s === '') return JSON.stringify(s);  // 含换行也必须加引号（多行值不转义会注入任意 YAML 键）
  return s;
}

function buildYaml(cfg) {
  const lines = [];
  const push = (k, v) => lines.push(k + ': ' + yamlScalar(v));
  const pushIf = (k, v, cond) => { if (cond !== false && v !== undefined && v !== null && v !== '') push(k, v); };

  const isPreference = cfg.stage === 'dpo' || cfg.stage === 'kto' || cfg.stage === 'orpo' || cfg.stage === 'simpo' || cfg.stage === 'rm';
  const ftType = cfg.finetuningType || 'lora';

  lines.push('### model');
  push('model_name_or_path', cfg.modelName);
  pushIf('trust_remote_code', true);
  // 多模态（VLM/音频/视频）透传：媒体目录与像素/采样参数
  if (cfg.mediaDir) push('media_dir', cfg.mediaDir);
  pushIf('image_max_pixels', cfg.imageMaxPixels, cfg.imageMaxPixels !== undefined && cfg.imageMaxPixels !== '' && Number(cfg.imageMaxPixels) > 0);
  pushIf('video_max_pixels', cfg.videoMaxPixels, cfg.videoMaxPixels !== undefined && cfg.videoMaxPixels !== '' && Number(cfg.videoMaxPixels) > 0);
  pushIf('audio_sampling_rate', cfg.audioSamplingRate, cfg.audioSamplingRate !== undefined && cfg.audioSamplingRate !== '' && Number(cfg.audioSamplingRate) > 0);
  if (cfg.useAudioInVideo !== undefined && cfg.useAudioInVideo !== '') push('use_audio_in_video', cfg.useAudioInVideo === true || cfg.useAudioInVideo === 'true' || cfg.useAudioInVideo === 1 || cfg.useAudioInVideo === '1');
  if (cfg.freezeVisionTower !== undefined && cfg.freezeVisionTower !== '') push('freeze_vision_tower', cfg.freezeVisionTower === true || cfg.freezeVisionTower === 'true' || cfg.freezeVisionTower === 1 || cfg.freezeVisionTower === '1');
  if (cfg.freezeMultiModalProjector !== undefined && cfg.freezeMultiModalProjector !== '') push('freeze_multi_modal_projector', cfg.freezeMultiModalProjector === true || cfg.freezeMultiModalProjector === 'true' || cfg.freezeMultiModalProjector === 1 || cfg.freezeMultiModalProjector === '1');

  lines.push('');
  lines.push('### method');
  push('stage', cfg.stage || 'sft');
  push('do_train', true);
  push('finetuning_type', ftType);
  if (ftType === 'lora') {
    push('lora_target', cfg.loraTarget || 'all');
    push('lora_rank', cfg.loraRank || 8);
    push('lora_alpha', cfg.loraAlpha || cfg.loraRank * 2 || 16);
    pushIf('lora_dropout', cfg.loraDropout, cfg.loraDropout !== undefined && cfg.loraDropout !== '');
  }
  if (ftType === 'qlora') {
    push('quantization_bit', cfg.quantizationBit || 4);
    // LLaMA-Factory 0.9.5 的 quantization_method 枚举：bnb/gptq/awq/aqlm/quanto/eetq/hqq/mxfp4/fp8
    // （旧代码默认 'bitsandbytes' 不在枚举内，会触发参数校验失败）
    push('quantization_method', cfg.quantizationMethod || 'bnb');
    pushIf('quantization_type', cfg.quantizationType, ['nf4', 'fp4'].includes(String(cfg.quantizationType || '')));
    push('lora_target', cfg.loraTarget || 'all');
    push('lora_rank', cfg.loraRank || 8);
    push('lora_alpha', cfg.loraAlpha || cfg.loraRank * 2 || 16);
  }
  if (isPreference) {
    if (cfg.stage === 'dpo' || cfg.stage === 'simpo') {
      push('pref_beta', cfg.prefBeta || 0.1);
      push('pref_loss', cfg.prefLoss || (cfg.stage === 'simpo' ? 'simpo' : 'sigmoid'));
    }
    if (cfg.stage === 'orpo') push('pref_loss', 'orpo');
  }

  lines.push('');
  lines.push('### dataset');
  push('dataset', cfg.dataset);
  push('template', cfg.template);
  push('cutoff_len', cfg.cutoffLen || 2048);
  pushIf('max_samples', cfg.maxSamples, cfg.maxSamples);
  pushIf('preprocessing_num_workers', cfg.preprocessingNumWorkers || 8);
  // Windows + spawn 模式下 DataLoader 多进程 worker 与 transformers 的
  // enable_input_require_grads 闭包不兼容（pickle 失败导致训练崩溃），
  // Windows 本地与 Windows SSH 远端一律 0（2026-11-13 实测：A1000 笔记本
  // SSH 远端 dataloader_num_workers:2 直接 AttributeError 崩溃）；
  // Linux 远端保留 2 提速
  if (cfg.isLocal || cfg.serverIsWindows) push('dataloader_num_workers', 0);
  else pushIf('dataloader_num_workers', cfg.dataloaderNumWorkers || 2);
  pushIf('val_size', cfg.valSize, cfg.valSize !== undefined && cfg.valSize !== '' && Number(cfg.valSize) > 0);

  lines.push('');
  lines.push('### output');
  push('output_dir', cfg.outputDir);
  // 日志密度：默认 5（原 10），短任务（几十步）曲线才有点可看；向导可覆盖
  push('logging_steps', Math.max(1, parseInt(cfg.loggingSteps, 10) || 5));
  push('save_steps', cfg.saveSteps || 500);
  push('plot_loss', true);
  push('overwrite_output_dir', true);
  push('report_to', cfg.reportTo || 'none');

  lines.push('');
  lines.push('### train');
  push('per_device_train_batch_size', cfg.batchSize || 1);
  push('gradient_accumulation_steps', cfg.gradAccum || 8);
  push('learning_rate', cfg.learningRate || (isPreference ? '5.0e-6' : '1.0e-4'));
  push('num_train_epochs', cfg.epochs || 3.0);
  push('lr_scheduler_type', cfg.lrScheduler || 'cosine');
  push('warmup_ratio', cfg.warmupRatio || 0.1);
  push('bf16', true);
  push('ddp_timeout', 180000000);

  lines.push('');
  lines.push('### eval');
  if (cfg.evalDataset) push('eval_dataset', cfg.evalDataset);
  if (cfg.evalStrategy) {
    push('eval_strategy', cfg.evalStrategy);
    push('eval_steps', cfg.evalSteps || 500);
    push('per_device_eval_batch_size', cfg.evalBatchSize || 1);
  }

  return lines.join('\n') + '\n';
}

/**
 * Windows SSH 服务器通用启动器（kev / RLCD / LF 三分支共用）。
 * 先上传 run-job.ps1（幂等，内容固定），再执行：
 *   Start-Process cmd.exe '/c <innerCmd> > log 2>&1' -WindowStyle Hidden
 * 进程完全独立于 SSH 会话（实测断连后持续运行），innerCmd 由调用方给出
 * bash 兼容形态（Git Bash 是默认 shell，POSIX 路径可用）。
 * 返回可直接交给 sshExec 的命令字符串。
 */
async function windowsDetachedStart(server, workdir, jobId, innerCmd) {
  const wdWin = String(workdir).replace(/\//g, '\\');
  // PowerShell 字符串字面量：innerCmd 已是 POSIX 形态（Git Bash 默认 shell 执行），
  // 用单引号包裹并把内部单引号翻倍——innerCmd 内部全部经 shq 转义过，不含裸单引号
  const psInner = String(innerCmd).replace(/'/g, "''");
  const psLauncher = [
    'param($jobId)',
    '$wd = \'' + wdWin + '\'',
    '$inner = \'' + psInner + '\'',
    '$argline = "/c cd /d " + $wd + " && " + $inner + " > logs\\" + $jobId + ".log 2>&1"',
    'Start-Process -FilePath "cmd.exe" -ArgumentList $argline -WindowStyle Hidden',
    'Write-Output ("LAUNCHED " + $jobId)',
  ].join('\r\n') + '\r\n';
  await sshWriteFile(server, workdir + '/run-job.ps1', psLauncher);
  return 'powershell -NoProfile -ExecutionPolicy Bypass -File ' +
    shq(wdWin + '\\run-job.ps1') + ' -jobId ' + shq(jobId);
}

// ── 任务管理 ────────────────────────────────────────────────────────────

function listJobs() {
  if (!fs.existsSync(JOBS_DIR)) return [];
  return fs.readdirSync(JOBS_DIR).filter(f => f.endsWith('.json'))
    .map(f => readJson(path.join(JOBS_DIR, f), null))
    .filter(Boolean)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}
function getJob(id) {
  if (!isSafeId(id)) return null;
  return readJson(path.join(JOBS_DIR, id + '.json'), null);
}
/**
 * 任务写盘：读改写事务 + 保护评估字段。
 * 历史缺陷：refreshJobStatus 拿着旧快照整体覆盖 job 文件；训练完成后自动评估写回的
 * evaluation 会被下一次状态刷新抹掉。这里在事务内重新读取最新内容，未显式携带的
 * evaluation / evaluationHistory / evalConfig 一律沿用最新值。
 */
function saveJob(job) {
  if (!isSafeId(job.id)) throw new Error('invalid job id');
  return STORE.updateJsonSync(path.join(JOBS_DIR, job.id + '.json'), {}, function (cur) {
    const next = Object.assign({}, job);
    const keep = ['evaluation', 'evaluationHistory', 'evalConfig'];
    keep.forEach(function (k) { if (next[k] === undefined && cur && cur[k] !== undefined) next[k] = cur[k]; });
    return next;
  });
}

/** 远端状态对账：从远端读进程/日志，更新本地任务状态 */
async function refreshJobStatus(job, server) {
  const workdir = server.remoteWorkdir || '~/ai-harbor-training';
  // 排队中的任务尚未启动（无 pid/日志/产物），无需对账；对账还会拿着旧快照把
  // 刚被 drain 启动（已保存为 running）的任务覆盖回 queued，导致同一任务被重复启动。
  if (job.status === 'queued') return job;
  try {
    // 1) 进程是否还活着（我们启动时写 pid 文件）
    const pidRes = await sshExec(server,
      `cd ${wq(workdir)} && if [ -f run/${job.id}.pid ]; then PID=$(cat run/${job.id}.pid); if kill -0 $PID 2>/dev/null; then echo RUNNING $PID; else echo DEAD $PID; fi; else echo NORECORD; fi; echo "EXITCODE=$(cat logs/${job.id}.exit 2>/dev/null || echo NONE)"`,
      20000);
    // 启动命令会把真实退出码写进 logs/<id>.exit；此前从未读取，完成判定只看日志文本，
    // 失败训练若日志里出现 "Saving checkpoint" 就会被误判为 completed。
    const pidLines = (pidRes.stdout || '').trim().split('\n');
    const pidOut = (pidLines[0] || '').trim();
    const exitLine = pidLines.find(function (l) { return l.indexOf('EXITCODE=') === 0; }) || '';
    const exitCode = exitLine.replace('EXITCODE=', '').trim();
    // 2) 日志尾部 + 完成标记（rlcd 任务额外读 metrics.jsonl：曲线数据源更完整，
    //    且日志 tail 8000 只覆盖末尾，前面 step 行拿不到）
    const rlcdProbe = job.trainMode === 'rlcd'
      ? `ls -d saves/${job.id}/adapter 2>/dev/null && echo RLCD_ADAPTER_EXISTS; ` +
        `cat saves/${job.id}/training_done.json 2>/dev/null | tr -d '\\n' | head -c 200; echo; ` +
        `cat saves/${job.id}/metrics.jsonl 2>/dev/null | tail -300; echo RLCD_METRICS_END; `
      : '';
    const logRes = await sshExec(server,
      `cd ${wq(workdir)} && LOG=logs/${job.id}.log; if [ -f $LOG ]; then wc -l < $LOG; tail -c 8000 $LOG; else echo 0; echo "(no log yet)"; fi; ` +
      rlcdProbe +
      `nvidia-smi --query-gpu=index,utilization.gpu,memory.used,memory.total,temperature.gpu,power.draw --format=csv,noheader,nounits 2>/dev/null | sed 's/^/GPUSAMPLE:/'; ` +
      `ls -1 saves/${job.id}/adapter_model.sfin 2>/dev/null; ls -1 saves/${job.id}/adapter_model.safetensors 2>/dev/null; ls -1 saves/${job.id}/head.pt 2>/dev/null; ls -d saves/${job.id}/checkpoint-* 2>/dev/null | tail -3; ls -d saves/${job.id}/snapshots/step-* 2>/dev/null | tail -3`,
      20000);
    const logOut = logRes.stdout || '';

    const firstLineEnd = logOut.indexOf('\n');
    const logLines = parseInt((logOut.slice(0, firstLineEnd) || '0').trim(), 10) || 0;
    const logTail = logOut.slice(firstLineEnd + 1);

    let status = job.status;
    // 产物探测同时覆盖 LLaMA-Factory（adapter / checkpoint）与 kev（head.pt / snapshots/step-）
    const hasArtifact = /adapter_model\.safetensors|head\.pt|checkpoint-|snapshots\/step-|RLCD_ADAPTER_EXISTS/.test(logOut);
    if (pidOut.startsWith('RUNNING')) status = 'running';
    else if (pidOut.startsWith('DEAD') || pidOut === 'NORECORD') {
      if (job.status === 'stopped') status = 'stopped';                       // 用户主动停止最高优先
      else if (exitCode && exitCode !== 'NONE' && exitCode !== '0') status = 'failed';  // 显式失败退出码
      else if (hasArtifact || exitCode === '0') status = 'completed';
      else if (job.status === 'running' || job.status === 'pending') status = 'failed';
      else status = job.status;
    }

    // 解析训练进度
    // LLaMA-Factory：tqdm 行 ' 10%|█ | 5/50 [...]'（排除 "Loading weights:" 前缀的加载条）
    // kev：'ep0 step 80/100 loss 0.929 ...'（ep<epoch> step <cur>/<total>）
    // rlcd：'step 25/60 loss=-0.0414 R=+0.687 ...'（无 ep 前缀）
    let progress = job.progress || null;
    const linesNoLoading = logTail.split('\n').filter(l => !/Loading weights/i.test(l)).join('\n');
    const mKev = [...linesNoLoading.matchAll(/ep(\d+) step (\d+)\/(\d+)/g)].pop();
    if (mKev) {
      progress = { percent: Math.round(parseInt(mKev[2], 10) / Math.max(1, parseInt(mKev[3], 10)) * 100), step: parseInt(mKev[2], 10), total: parseInt(mKev[3], 10), epochIdx: parseInt(mKev[1], 10) };
    } else {
      const mRlcd = [...linesNoLoading.matchAll(/step (\d+)\/(\d+) loss=/g)].pop();
      if (mRlcd) {
        progress = { percent: Math.round(parseInt(mRlcd[1], 10) / Math.max(1, parseInt(mRlcd[2], 10)) * 100), step: parseInt(mRlcd[1], 10), total: parseInt(mRlcd[2], 10) };
      } else {
        const m = linesNoLoading.match(/(\d+)%\|.*?(\d+)\/(\d+)/);
        if (m) progress = { percent: parseInt(m[1], 10), step: parseInt(m[2], 10), total: parseInt(m[3], 10) };
      }
    }

    // loss / epoch 采集：LLaMA-Factory 每 logging_steps 输出一行
    //   {'loss': '5.227', 'grad_norm': '4.634', 'learning_rate': '9.9e-05', 'epoch': '5.0'}
    //   注意：值带单引号（字符串形式），正则要允许 '?。偏好训练还有 'rewards/...' 等。
    const lossHistory = (job.lossHistory || []).slice();
    const lossLines = [...logOut.matchAll(/\{'loss': '?([\d.]+)'?[^}]*?'epoch': '?([\d.]+)'?\}/g)];
    // 全量去重：每次 refresh 都会重读日志，按 epoch+loss 组合键跳过已采集的点
    const seen = new Set(lossHistory.map(h => h.epoch + '|' + h.loss));
    for (const lm of lossLines) {
      const entry = { loss: parseFloat(lm[1]), epoch: parseFloat(lm[2]) };
      const key = entry.epoch + '|' + entry.loss;
      if (!seen.has(key)) { lossHistory.push(entry); seen.add(key); }
      if (lossHistory.length > 500) lossHistory.shift();
    }
    // kev 格式：'ep0 step 50/100 loss 1.859 kl ...'（epoch=ep后数字，无字典行）
    const kevLines = [...logOut.matchAll(/ep(\d+) step (\d+)\/\d+ loss ([\d.]+)/g)];
    const seenKev = new Set(lossHistory.map(h => h.epoch + '|' + h.loss));
    for (const km of kevLines) {
      const entry = { loss: parseFloat(km[3]), epoch: parseFloat(km[1]), step: parseInt(km[2], 10) };
      const key = entry.epoch + '|' + entry.loss;
      if (!seenKev.has(key)) { lossHistory.push(entry); seenKev.add(key); }
      if (lossHistory.length > 500) lossHistory.shift();
    }

    // RLCD：优先从 metrics.jsonl 重建（每步 JSON 行，比日志正则可靠）；
    // 日志正则作为兜底（metrics.jsonl 缺失的老任务）
    let rlcdLoss = null, rlcdGradNorm = null;
    if (job.trainMode === 'rlcd' && /RLCD_METRICS_END/.test(logOut)) {
      const metricsSection = logOut.split(/RLCD_METRICS_END/)[0]
        .split(/\n/).filter(l => /^\{"t":/.test(l.trim()));
      const seenR = new Set();
      for (const line of metricsSection) {
        try {
          const m = JSON.parse(line.trim());
          if (typeof m.step !== 'number' || seenR.has(m.step)) continue;
          seenR.add(m.step);
          lossHistory.push({
            loss: Number(m.loss) || 0,
            epoch: 0, step: m.step,
            reward: Number(m.reward_mean),
            acc: Number(m.acc),
            statedConf: Number(m.stated_conf_mean),
          });
          if (lossHistory.length > 500) lossHistory.shift();
        } catch (e) { /* 跳过坏行 */ }
      }
      if (lossHistory.length) {
        try {
          const lastMetric = JSON.parse(metricsSection[metricsSection.length - 1].trim());
          rlcdLoss = Number(lastMetric.loss) || null;
          rlcdGradNorm = Number(lastMetric.grad_norm) || null;
        } catch (e) { console.log('[refresh-debug]', job.id, 'lastMetric parse fail:', String(e.message).slice(0, 80)); }
      }
    }
    // adapter 探测的声明提前到所有引用之前（此前 572 行的 RLCD 探测块引用
    // 609 行才声明的变量，触发暂时性死区 ReferenceError，整个 refresh 走
    // unreachable 分支——RLCD 任务状态永远停在 running 的根因）
    let hasFinalAdapter = /adapter_model\.safetensors|head\.pt/.test(logOut);
    // RLCD adapter 目录探测（rlcd 产物布局与 kev 不同）
    if (job.trainMode === 'rlcd' && /RLCD_ADAPTER_EXISTS/.test(logOut)) {
      hasFinalAdapter = true;
    }
    // RLCD 格式（rlcd-lite 日志兜底）：'step 25/60 loss=-0.0414 R=+0.687 acc=0.833 stated=0.70 ...'
    const rlcdLines = [...logOut.matchAll(/step (\d+)\/(\d+) loss=([-\d.]+) R=([-\d.]+) acc=([\d.]+) stated=([\d.]+)/g)];
    const seenRlcd = new Set(lossHistory.map(h => 'rlcd' + h.step));
    for (const rm of rlcdLines) {
      const step = parseInt(rm[1], 10);
      const key = 'rlcd' + step;
      if (!seenRlcd.has(key)) {
        lossHistory.push({ loss: parseFloat(rm[3]), epoch: 0, step: step,
          reward: parseFloat(rm[4]), acc: parseFloat(rm[5]), statedConf: parseFloat(rm[6]) });
        seenRlcd.add(key);
      }
      if (lossHistory.length > 500) lossHistory.shift();
    }
    const evalLines = [...logOut.matchAll(/\{'eval_loss': '?([\d.]+)'?[^}]*\}/g)];
    const evalLossHistory = (job.evalLossHistory || []).slice();
    for (const em of evalLines) {
      const v = parseFloat(em[1]);
      const last = evalLossHistory[evalLossHistory.length - 1];
      if (last !== v) evalLossHistory.push(v);
      if (evalLossHistory.length > 200) evalLossHistory.shift();
    }
    const lossM = [...logTail.matchAll(/'loss': '?([\d.]+)'?/g)].pop();
    const lossKev = [...logTail.matchAll(/ step \d+\/\d+ loss ([\d.]+)/g)].pop();
    const loss = rlcdLoss != null ? rlcdLoss : (lossKev ? parseFloat(lossKev[1]) : (lossM ? parseFloat(lossM[1]) : job.loss));
    const epochM = [...logTail.matchAll(/'epoch': '?([\d.]+)'?/g)].pop();
    const epoch = epochM ? parseFloat(epochM[1]) : job.epoch;
    const gradNormM = [...logTail.matchAll(/'grad_norm': '?([\d.]+)'?/g)].pop();
    const gradNorm = rlcdGradNorm != null ? rlcdGradNorm : (gradNormM ? parseFloat(gradNormM[1]) : job.gradNorm);

    // checkpoint 列表（远端 ls 输出已在 logOut 尾部：`ls -d saves/<id>/checkpoint-* | tail -3`）
    const checkpoints = (logOut.match(/checkpoint-\d+|step-\d+/g) || [])
      .filter((v, i, a) => a.indexOf(v) === i)
      .sort((a, b) => parseInt(String(a).replace(/\D+/g, ''), 10) - parseInt(String(b).replace(/\D+/g, ''), 10));
    // hasFinalAdapter：kev/LLaMA-Factory 看日志里的 adapter 文件名；
    // rlcd 任务的产物是 saves/<id>/adapter/ 目录 + training_done.json（日志里没有文件名行）；
    // 兜底：metrics.jsonl 已被成功读取（rlcdLoss 非 null）→ 训练必然完整收尾，adapter 已写出
    if (!hasFinalAdapter && job.trainMode === 'rlcd' && rlcdLoss != null) {
      hasFinalAdapter = true;
    }

    // GPU 指标时序：每次对账采样一次 nvidia-smi（无 GPU 的服务器输出为空，不记录），保留最近 300 个点
    const gpuLines = (logOut.match(/^GPUSAMPLE:.*$/gm) || []).map(function (l) { return l.replace(/^GPUSAMPLE:/, ''); }).join('\n');
    const gpuSamples = gpuLines ? MODEL_SERVING.parseGpuLines(gpuLines) : [];
    let gpuHistory = (job.gpuHistory || []).slice();
    if (gpuSamples.length) {
      gpuHistory.push({ t: Date.now(), gpus: gpuSamples });
      if (gpuHistory.length > 300) gpuHistory = gpuHistory.slice(-300);
    }
    const prevStatus = job.status;
    // 超时策略：运行中的任务超过 maxRuntimeMin 分钟自动终止（杀进程树 + 标记 failed + 触发重试）
    let timedOut = false;
    let timeoutError = '';
    if (status === 'running' && Number(job.maxRuntimeMin) > 0) {
      const startedAt = Number(job.startedAt || job.createdAt || 0);
      const limitMs = Number(job.maxRuntimeMin) * 60000;
      if (startedAt && Date.now() - startedAt > limitMs) {
        timedOut = true;
        timeoutError = '运行超时（超过 ' + job.maxRuntimeMin + ' 分钟），已自动终止';
        try {
          await sshExec(server, buildKillTreeCommand(job.id, workdir), 30000);
          if (isLocal(server)) killTreeWindows(job.id);
        } catch (e) { /* 杀进程失败也标记超时，避免无限运行 */ }
        status = 'failed';
      }
    }

    const updated = Object.assign({}, job, {
      status: status,
      logLines: logLines,
      logTail: logTail.slice(-6000),
      progress: progress,
      loss: loss,
      epoch: epoch,
      gradNorm: gradNorm,
      lossHistory: lossHistory,
      evalLossHistory: evalLossHistory,
      checkpoints: checkpoints,
      hasFinalAdapter: hasFinalAdapter,
      gpuHistory: gpuHistory,
      lastCheckedAt: Date.now(),
      // SSH 对账成功 → 清除历史 unreachable 标记（服务器恢复可达后自愈；
      // 历史缺陷：只在 catch 里置 true，成功分支不重置，任务永远带 stale 标记，
      // 且低频对账（每10分钟）会因此跳过它们）
      unreachable: false,
    });
    if (timedOut) {
      updated.error = timeoutError;
      updated.timedOut = true;
      updated.endedAt = Date.now();
    }
    // 并发保护：对账是异步的（SSH 往返），期间任务状态可能已被其他请求改变
    // （如排队任务刚被启动、用户刚停止），不能用旧快照覆盖新状态。
    const latest = getJob(job.id);
    if (latest && latest.status !== job.status && latest.status !== status) {
      return latest;
    }
    console.log('[refresh-debug]', job.id, '| final status=', status, '| hasFinalAdapter=', hasFinalAdapter, '| unreachable-was=', !!job.unreachable);
    saveJob(updated);
    // 训练刚完成 → 排队自动评估（异步，不阻塞状态刷新；只在配置了评估集时触发一次）
    if (status === 'completed') autoEvaluateIfNeeded(updated);
    // 状态跃迁 → Webhook 通知（只在终态跃迁时触发一次）
    if (status !== prevStatus && (status === 'completed' || status === 'failed' || status === 'stopped')) {
      NOTIFY.emit('job.' + status, {
        jobId: updated.id, jobName: updated.name, serverLabel: updated.serverLabel,
        datasetName: updated.datasetName, loss: updated.loss, progress: updated.progress,
      }).catch(function () {});
      // 终态后推进队列：失败自动重试（受 maxRetries 限制）+ 启动下一个排队任务
      if (status === 'failed') {
        try { queueRetryIfNeeded(updated); } catch (e) { /* 重试入队失败不影响刷新 */ }
      }
      drainJobQueue(server.id).catch(function () {});
    }
    return updated;
  } catch (e) {
    // SSH 失败（服务器关机等）：保留原状态，标记 unreachable
    console.log('[refresh-debug]', job.id, '| CATCH unreachable:', String((e && e.stack) || e).split('\n').slice(0, 4).join(' <= '));
    const updated = Object.assign({}, job, { unreachable: true, lastCheckedAt: Date.now() });
    saveJob(updated);
    return updated;
  }
}

// ── 数据集管理 ──────────────────────────────────────────────────────────

/**
 * 数据集来源血缘（provenance）：手动 / 导入 / 合成 / 开源导入四类统一结构。
 * 允许字段白名单化，防止把 apiKey、整份 samples 等任意对象写进 meta。
 * 历史数据集没有该字段时按 description 推断并 inert 落盘一次（只读自愈）。
 */
const PROVENANCE_KEYS = [
  'schemaVersion', 'source', 'sourceLayout', 'sourceLayoutConfidence', 'targetKind',
  'importedAt', 'synthesizedAt', 'taskId', 'mode', 'domain', 'engine', 'backend',
  'model', 'realCount', 'mixWarning', 'rules', 'funnel', 'registeredAt', 'note',
];
function inferProvenanceSource(ds) {
  const d = String((ds && ds.description) || '');
  if (/自动合成|合成-|synthesis/i.test(d)) return 'synthesis';
  if (/导入转换|imported-|import/i.test(d)) return 'import';
  if (/kev 官方|开源|复现|open.source/i.test(d)) return 'open_source';
  return 'manual';
}
function inferProvenance(ds) {
  return {
    schemaVersion: 1,
    source: inferProvenanceSource(ds),
    inferred: true,
    registeredAt: (ds && ds.createdAt) || null,
    note: '历史数据集：来源由描述推断，并非生成时记录',
  };
}
function compactFunnel(f) {
  if (!f || typeof f !== 'object') return null;
  return {
    total: f.total || 0, passed: f.passed || 0, passRate: f.passRate || 0,
    stages: Array.isArray(f.stages) ? f.stages.slice(0, 12) : [],
    quality: f.quality ? {
      average: f.quality.average, threshold: f.quality.threshold,
      distribution: f.quality.distribution || [],
    } : null,
    embeddingDedup: f.embeddingDedup ? {
      enabled: true, failed: !!f.embeddingDedup.failed, threshold: f.embeddingDedup.threshold,
      backend: f.embeddingDedup.backend, model: f.embeddingDedup.model,
      embedded: f.embeddingDedup.embedded, removed: f.embeddingDedup.removed,
      skipped: f.embeddingDedup.skipped,
    } : null,
    dedupStrategy: f.dedupStrategy || 'drop',
    mergedCount: f.mergedCount || 0,
    llmJudge: f.llmJudge ? {
      enabled: f.llmJudge.enabled, threshold: f.llmJudge.threshold,
      judged: f.llmJudge.judged, failed: f.llmJudge.failed, average: f.llmJudge.average,
    } : null,
  };
}
function normalizeProvenance(p, ds) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) {
    return {
      schemaVersion: 1, source: 'manual', registeredAt: (ds && ds.createdAt) || Date.now(),
      note: '手动新建（未提供来源信息）',
    };
  }
  const out = { schemaVersion: 1, source: String(p.source || 'unknown').slice(0, 32) };
  for (const k of PROVENANCE_KEYS) {
    if (k === 'schemaVersion' || k === 'source' || p[k] === undefined) continue;
    out[k] = p[k];
  }
  if (out.funnel) out.funnel = compactFunnel(out.funnel);
  if (out.rules && typeof out.rules === 'object' && !Array.isArray(out.rules)) {
    // 子对象同样白名单：避免把 apiKey 之类藏进 rules 里写进 meta
    const RULE_KEYS = [
      'minScore', 'targetLang', 'minLen', 'maxLen', 'semanticThreshold',
      'dedupStrategy',
      'llmJudge', 'judgeThreshold', 'judgeBackend', 'lang',
      'embeddingDedup', 'embeddingBackend', 'embeddingModel', 'embeddingThreshold',
      'templateId',
    ];
    const r = {};
    for (const k of RULE_KEYS) if (out.rules[k] !== undefined) r[k] = out.rules[k];
    out.rules = r;
  } else delete out.rules;
  out.registeredAt = out.registeredAt || (ds && ds.createdAt) || Date.now();
  return out;
}

function listDatasets() {
  if (!fs.existsSync(DATASETS_DIR)) return [];
  return fs.readdirSync(DATASETS_DIR).filter(f => f.endsWith('.json') && f !== 'index.json')
    .map(f => {
      const file = path.join(DATASETS_DIR, f);
      const meta = readJson(file, {});
      if (!meta || Array.isArray(meta) || !meta.id) return meta;
      // 自愈：只给 .meta.json 补 provenance，数据文件本身绝不被改动
      if (!meta.provenance && f.endsWith('.meta.json')) {
        meta.provenance = inferProvenance(meta);
        try { writeJson(file, Object.assign({}, meta, { provenance: meta.provenance })); } catch (e) {}
      } else if (!meta.provenance) {
        meta.provenance = inferProvenance(meta);
      }
      // 内容指纹自愈：历史数据集补 sha256 / sizeBytes，便于训练任务与报告做数据血缘
      if (!meta.sha256 && f.endsWith('.meta.json')) {
        const h = datasetContentHash(meta.fileName);
        if (h) {
          meta.sha256 = h;
          try { writeJson(file, Object.assign({}, meta, { sha256: h })); } catch (e) {}
        }
      }
      // 数据集版本对账：内容指纹变化时自动生成新快照版本（懒加载，按 mtime+size 签名节流）
      if (f.endsWith('.meta.json')) {
        try {
          const vs = DV.syncDataset(meta);
          if (vs && vs.version) {
            meta.latestVersion = vs.version.version;
            meta.versionCount = vs.total;
            if (vs.version.sha256 && meta.sha256 !== vs.version.sha256) {
              meta.sha256 = vs.version.sha256;
              meta.sizeBytes = vs.version.sizeBytes;
              if (vs.version.count != null) meta.count = vs.version.count;
              try { writeJson(file, Object.assign({}, meta, { samples: undefined })); } catch (e) {}
            }
          }
        } catch (e) {}
      }
      return meta;
    })
    .filter(d => d.id)
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function datasetContentHash(fileName) {
  try {
    if (!fileName) return '';
    const f = path.join(DATASETS_DIR, String(fileName));
    if (!fs.existsSync(f)) return '';
    return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  } catch (e) { return ''; }
}

// ── 数据集预览内核（只读）──────────────────────────────────────────────
// 历史缺陷：旧端点用 readJson 读 .jsonl，decision 数据集必然解析失败返回空数组，
// 表现为"预览没数据"。这里按扩展名分别解析，并对格式化 JSON 数组做回退兼容。
const PREVIEW_CACHE = new Map();          // fileName -> {key, samples, fields, warnings, total}
const PREVIEW_MAX_BYTES = 120 * 1024 * 1024;
const PREVIEW_MAX_SAMPLES = 200000;
const PREVIEW_FIELD_SCAN = 5000;         // 字段统计抽样上限，避免 20 万条每次全扫

function parseDatasetFile(fileName, content) {
  const text = String(content == null ? '' : content).replace(/^\uFEFF/, '');
  if (/\.jsonl$/i.test(String(fileName || ''))) {
    return text.split(/\r?\n/).filter(l => l.trim())
      .map((l, i) => {
        try { return JSON.parse(l); }
        catch (e) { throw new Error('JSONL 第 ' + (i + 1) + ' 行不是合法 JSON：' + e.message); }
      });
  }
  try {
    const v = JSON.parse(text);
    if (Array.isArray(v)) return v;
    if (v && Array.isArray(v.samples)) return v.samples;
    if (v && Array.isArray(v.data)) return v.data;
    if (v && typeof v === 'object') return [v];
    throw new Error('顶层不是数组也不是对象');
  } catch (e) {
    // 有些 .json 实际按行存 JSONL；JSON 解析失败时按行回退一次
    const lines = text.split(/\r?\n/).filter(l => l.trim());
    if (lines.length > 1 && lines.every(l => /^[{[]/.test(l.trim()))) {
      return lines.map((l, i) => {
        try { return JSON.parse(l.replace(/,\s*$/, '')); }
        catch (e2) { throw new Error('JSON 解析失败，且按 JSONL 回退时第 ' + (i + 1) + ' 行也失败：' + e2.message); }
      });
    }
    throw e;
  }
}

function valueType(v) {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}
function buildFieldStats(samples) {
  const map = new Map();
  const scan = Math.min(samples.length, PREVIEW_FIELD_SCAN);
  let nonObject = 0;
  for (let i = 0; i < scan; i++) {
    const s = samples[i];
    if (!s || typeof s !== 'object' || Array.isArray(s)) { nonObject++; continue; }
    for (const [k, v] of Object.entries(s)) {
      let f = map.get(k);
      if (!f) {
        f = { name: k, types: new Set(), present: 0, empty: 0, maxLength: 0, distinct: new Set(), example: null };
        map.set(k, f);
      }
      f.types.add(valueType(v));
      const sv = typeof v === 'string' ? v : (v == null ? '' : JSON.stringify(v));
      if (v == null || v === '' || v === undefined) f.empty++;
      else f.present++;
      if (sv && sv.length > f.maxLength) f.maxLength = sv.length;
      if (f.example == null && sv) f.example = String(sv).slice(0, 120);
      if (f.distinct.size < 50 && sv.length < 80) f.distinct.add(sv);
    }
  }
  return {
    scanned: scan, nonObject,
    fields: [...map.values()].map(f => ({
      name: f.name, types: [...f.types], present: f.present,
      coverage: scan ? +(f.present / scan).toFixed(3) : 0,
      empty: f.empty, missing: Math.max(0, (scan - nonObject) - f.present - f.empty),
      maxLength: f.maxLength,
      distinct: f.distinct.size, distinctCapped: f.distinct.size >= 50,
      example: f.example,
    })).sort((a, b) => b.present - a.present),
  };
}

function loadPreviewData(ds) {
  const name = String(ds.fileName || '');
  if (!name || path.basename(name) !== name || !/^[A-Za-z0-9_.-]+$/.test(name) || name.includes('..')) {
    throw new Error('数据集文件名不合法：' + name);
  }
  const file = path.join(DATASETS_DIR, name);
  if (!fs.existsSync(file)) throw new Error('数据文件不存在：' + name);
  const st = fs.statSync(file);
  if (st.size > PREVIEW_MAX_BYTES) throw new Error('数据文件超过 120MB，暂不支持在线预览');
  const key = name + '|' + st.mtimeMs + '|' + st.size;
  const hit = PREVIEW_CACHE.get(name);
  if (hit && hit.key === key) return hit;
  const samples = parseDatasetFile(name, fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(samples)) throw new Error('解析结果不是数组');
  if (samples.length > PREVIEW_MAX_SAMPLES) throw new Error('样本数超过 20 万上限，暂不预览');
  const stats = buildFieldStats(samples);
  const warnings = [];
  if (ds.count != null && Number(ds.count) !== samples.length) {
    warnings.push('meta 记录 ' + ds.count + ' 条，实际解析出 ' + samples.length + ' 条（以实际为准）');
  }
  if (stats.nonObject) warnings.push('抽样中有 ' + stats.nonObject + ' 条样本不是对象');
  if (samples.length > stats.scanned) warnings.push('字段统计基于前 ' + stats.scanned + ' 条抽样');
  const emptyFields = stats.fields.filter(f => f.coverage < 1);
  if (emptyFields.length) warnings.push('存在非全覆盖字段：' + emptyFields.slice(0, 5).map(f => f.name).join(', '));
  if (ds.kind === 'decision') {
    const bad = samples.slice(0, 200).filter(s => !s || !s.questions || typeof s.questions !== 'object').length;
    if (bad) warnings.push('前 200 条中有 ' + bad + ' 条缺少 questions（决策格式要求）');
  }
  const entry = {
    key, samples, fields: stats.fields, scanned: stats.scanned,
    warnings, total: samples.length, bytes: st.size, mtime: st.mtimeMs,
  };
  PREVIEW_CACHE.set(name, entry);
  // 最多缓存 2 条：单条 120MB 文件解析成 JS 对象后内存放大 3-5 倍，缓存 5 条可达数 GB 甚至 OOM
  if (PREVIEW_CACHE.size > 1) PREVIEW_CACHE.delete(PREVIEW_CACHE.keys().next().value);
  return entry;
}

function datasetInfoEntry(ds) {
  // 生成 LLaMA-Factory dataset_info.json 片段（对齐官方 data/README.md 格式）
  const entry = { file_name: ds.fileName };
  if (ds.kind === 'multimodal') {
    // 多模态对话：sharegpt 格式 + messages/images/videos/audios 列 + role/content 标签
    entry.formatting = 'sharegpt';
    entry.columns = { messages: 'messages', images: 'images', videos: 'videos', audios: 'audios' };
    entry.tags = { role_tag: 'role', content_tag: 'content', user_tag: 'user', assistant_tag: 'assistant', system_tag: 'system' };
    return entry;
  }
  if (ds.formatting === 'sharegpt') {
    entry.formatting = 'sharegpt';
    entry.columns = { messages: 'conversations' };
    if (ds.kind === 'preference') {
      entry.ranking = true;
      entry.columns.chosen = 'chosen';
      entry.columns.rejected = 'rejected';
    }
  } else {
    // alpaca
    entry.columns = { prompt: 'instruction', query: 'input', response: 'output' };
    if (ds.kind === 'preference') {
      entry.ranking = true;
      entry.columns = { prompt: 'instruction', query: 'input', chosen: 'chosen', rejected: 'rejected' };
    }
    if (ds.kind === 'pretrain') {
      entry.columns = { prompt: 'text' };
    }
  }
  return entry;
}

/** 类 Jev 决策数据集（kev 格式）校验：返回错误字符串或 null */
function validateDecisionSamples(samples) {
  const TYPES = ['choice', 'score', 'noul'];
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (!s || typeof s !== 'object') return '第 ' + (i + 1) + ' 条：必须是对象';
    if (s.state === undefined || s.state === null || s.state === '') return '第 ' + (i + 1) + ' 条：缺少 state（决策上下文）';
    if (!s.questions || typeof s.questions !== 'object') return '第 ' + (i + 1) + ' 条：缺少 questions';
    const qNames = Object.keys(s.questions);
    if (!qNames.length) return '第 ' + (i + 1) + ' 条：questions 为空';
    for (const qn of qNames) {
      const q = s.questions[qn];
      if (!TYPES.includes(q.type)) return '第 ' + (i + 1) + ' 条问题 ' + qn + '：type 必须是 ' + TYPES.join('/') + '，得到 ' + q.type;
      if (!q.instructions) return '第 ' + (i + 1) + ' 条问题 ' + qn + '：缺少 instructions';
      if (q.type === 'choice') {
        if (!q.criteria || typeof q.criteria !== 'object' || Object.keys(q.criteria).length < 2) {
          return '第 ' + (i + 1) + ' 条问题 ' + qn + '：choice 需要 criteria（≥2 个选项的对象）';
        }
        if (typeof q.label !== 'string' || !(q.label in q.criteria)) {
          return '第 ' + (i + 1) + ' 条问题 ' + qn + '：label "' + q.label + '" 必须是 criteria 中的选项之一（选项值可为 null，kev 官方格式允许选项无描述）';
        }
      }
      if (q.type === 'score') {
        if (!Array.isArray(q.criteria) || q.criteria.length < 2) {
          return '第 ' + (i + 1) + ' 条问题 ' + qn + '：score 需要 criteria（≥2 档的有序数组）';
        }
        if (typeof q.label !== 'number' || q.label < 0 || q.label >= q.criteria.length) {
          return '第 ' + (i + 1) + ' 条问题 ' + qn + '：label 必须是 0..' + (q.criteria.length - 1) + ' 的档位编号';
        }
      }
      if (q.type === 'noul') {
        if (typeof q.label !== 'boolean') return '第 ' + (i + 1) + ' 条问题 ' + qn + '：noul 的 label 必须是 true/false';
      }
    }
  }
  return null;
}

/**
 * RLCD 训练命令构建（GRPO + RLCR 奖励，基线 rlcd-lite）。
 * 数据流：decision JSONL 先经 kev_rlcd_bridge.py 转 train/calib JSONL，再喂 train_rlcd.py。
 * 与 kev 引擎的区别：kev 是纯监督（CE），RLCD 是 RL 阶段（策略梯度 + 校准奖励）。
 */
function buildRlcdTrainCommand(server, jobId, cfg, ds) {
  const workdir = server.remoteWorkdir || '~/ai-harbor-training';
  const pyBin = resolvePyBin(server);
  // RLCD 脚本根目录：本地模式用进程 RLCD_ROOT；SSH 远端用 server.rlcdRoot
  // （脚本环境长在目标机器上——如笔记本 D:/llm-training，容器自己的 RLCD_ROOT 与远端无关）
  const rlcdRoot = isLocal(server) ? RLCD_ROOT : (server.rlcdRoot || RLCD_ROOT);
  // 基座模型：HuggingFace 名会在离线环境失败，本地路径直接可用（冒烟已验证）
  const baseModel = cfg.modelName || (rlcdRoot + '/models/Qwen3-0.6B');
  const args = [
    rlcdRoot + '/train_rlcd.py',
    '--data-dir', 'rlcd-data/' + jobId,
    '--base', baseModel,
    '--steps', String(cfg.rlcdSteps || 100),
    '--group-size', String(cfg.rlcdGroupSize || 8),
    '--batch', String(cfg.rlcdBatch || 2),
    '--reward', cfg.rlcdReward || 'rlcr',
    '--lr', String(cfg.rlcdLr || 1e-5),
    '--lora', String(cfg.rlcdLoraR || 16),
    '--rollout-temp', String(cfg.rlcdRolloutTemp || 1.0),
    '--conf-grid', String(cfg.rlcdConfGrid || 5),
    // qwen 建议项：诚实惩罚与早停（默认开启早停 patience=3、关闭诚实惩罚 λ=0）
    ...(cfg.rlcdHonestyLambda != null && Number(cfg.rlcdHonestyLambda) > 0
      ? ['--honesty-lambda', String(cfg.rlcdHonestyLambda)] : []),
    ...(cfg.rlcdEarlyStopPatience != null && Number(cfg.rlcdEarlyStopPatience) > 0
      ? ['--early-stop-patience', String(cfg.rlcdEarlyStopPatience)] : []),
    '--seed', String(cfg.seed == null ? 42 : cfg.seed),
    '--out', 'saves/' + jobId,
    '--device', 'cuda',
    '--dtype', 'bf16',
  ];
  return { pyBin, args, workdir };
}

/** kev 训练命令构建（类 Jev 决策模型训练，Windows 本地经 venv python） */
function buildKevTrainCommand(server, jobId, cfg, ds) {
  const workdir = server.remoteWorkdir || '~/ai-harbor-training';
  const pyBin = resolvePyBin(server);
  const args = [
    '-m', 'kev.train',
    '--data', 'data/' + ds.fileName,       // 训练数据（decision JSONL，已上传）
    '--base', cfg.modelName,               // 基座（Qwen3.5-0.8B-Base 等）
    '--epochs', String(cfg.epochs || 2),
    '--lr', String(cfg.learningRate || 2e-5),
    '--batch', String(cfg.batchSize || 1),
    // kev 用 OneCycleLR(pct_start=0.1)：小数据集 + 大累积会令总步数过少（<10）触发
    // torch 的 warmup 区间除零。决策数据集通常几百条，累积给 2；保证步数充足。
    '--accum', String(cfg.gradAccum || 2),
    '--dtype', 'bf16',
    '--device', 'cuda',
    '--out', 'saves/' + jobId,
  ];
  // loss 曲线密度：kev 默认每 10 步打一行，可调小（1=每步）。默认收紧到 2，
  // 与 LLaMA-Factory logging_steps 对齐，让短任务（几十步）曲线也有足够点。
  args.push('--log_every', String(Math.max(1, parseInt(cfg.logEvery, 10) || 2)));
  if (cfg.kevInitFrom) args.push('--init_from', cfg.kevInitFrom);
  if (cfg.kevLora) args.push('--lora', String(cfg.kevLora));
  // torch 2.9 OneCycleLR 已知坑：total_steps=10 时 warmup 区间除零（20条×accum4×2ep 正好=10）。
  // 平台侧兜底：估算总步数，若恰好为 10 则把 epochs+1 错开。
  const reqCount = ds.count || 20;
  const accum = cfg.gradAccum || 2;
  const batch = cfg.batchSize || 1;
  const epochs = cfg.epochs || 2;
  const estSteps = Math.ceil(reqCount / (batch * accum)) * epochs;
  if (estSteps === 10) {
    const i = args.indexOf('--epochs');
    if (i >= 0) args[i + 1] = String(epochs + 1);
  }
  return { pyBin, args, workdir };
}

// ── QAT 量化感知训练命令（training/qat_train.py：fake-quant STE + LoRA）──
// 平台约定：脚本先上传到 <workdir>/qat/<jobId>.py，数据在 data/<fileName>，
// 产物（PEFT LoRA）写到 saves/<jobId>，日志格式与 LLaMA-Factory 一致。
function buildQatTrainCommand(server, jobId, cfg, ds, qatRel) {
  const workdir = server.remoteWorkdir || '~/ai-harbor-training';
  const pyBin = resolvePyBin(server);
  const args = [
    qatRel || ('qat/' + jobId + '.py'),
    '--model', cfg.modelName,
    '--data', 'data/' + ds.fileName,
    '--output', 'saves/' + jobId,
    '--bits', String(Number(cfg.qatBits) === 4 ? 4 : 8),
    '--group-size', String(Math.max(8, parseInt(cfg.qatGroupSize, 10) || 64)),
    '--epochs', String(cfg.epochs || 2),
    '--batch-size', String(cfg.batchSize || 1),
    '--grad-accum', String(cfg.gradAccum || 1),
    '--max-len', String(cfg.cutoffLen || 512),
    '--lr', String(cfg.learningRate || 5e-5),
    '--lora-rank', String(cfg.loraRank || 8),
    '--lora-alpha', String(cfg.loraAlpha || 16),
    '--lora-target', String(cfg.loraTarget || 'all'),
    '--logging-steps', String(Math.max(1, parseInt(cfg.loggingSteps, 10) || 5)),
    '--save-steps', String(Math.max(0, parseInt(cfg.saveSteps, 10) || 0)),
    '--seed', String(cfg.seed == null ? 42 : cfg.seed),
  ];
  if (cfg.qatMaxSteps != null && Number(cfg.qatMaxSteps) > 0) args.push('--max-steps', String(parseInt(cfg.qatMaxSteps, 10)));
  if (cfg.qatWarmupSteps != null && Number(cfg.qatWarmupSteps) >= 0) args.push('--warmup-steps', String(parseInt(cfg.qatWarmupSteps, 10)));
  return { pyBin, args, workdir };
}

// ── 训练后评估（评估集 → 推理 → 指标 → 回写 job） ─────────────────────

function readDatasetSamplesById(ref) {
  const id = typeof ref === 'string' ? ref : (ref && ref.id);
  const ds = listDatasets().find(function (d) { return d.id === id; });
  if (!ds || !ds.fileName) return [];
  const f = path.join(DATASETS_DIR, ds.fileName);
  if (!fs.existsSync(f)) return [];
  try { return EVAL.parseSamples(ds.fileName, fs.readFileSync(f, 'utf8')); }
  catch (e) { throw new Error('评估集解析失败：' + e.message); }
}

/** 命令执行封装：非零退出码直接带日志尾部报错，不把失败当成功 */
async function evalSh(server, command, timeoutMs) {
  const r = await sshExec(server, command, timeoutMs || 600000);
  if (r.code !== 0) {
    const tail = ((r.stderr || '') + '\n' + (r.stdout || '')).trim().slice(-1200);
    throw new Error('推理命令退出码 ' + r.code + '：' + tail);
  }
  return r.stdout || '';
}

/**
 * 构造评估 IO。所有路径与执行方式都由 server 决定（本机 Git Bash / 远端 SSH 同一套命令），
 * 评估编排本身不感知文件系统，便于单测与替换引擎。
 */
function createEvalIo(server, job, opts) {
  const workdir = server.remoteWorkdir || '~/ai-harbor-training';
  const bwd = toBashPath(workdir).replace(/\/$/, '');
  const wd = workdir.replace(/\/$/, '');
  const local = isLocal(server);
  const pyBin = resolvePyBin(server);
  const cliBin = server.cliPath || 'llamafactory-cli';
  const winPath = function (rel) { return wd + '/' + rel; };
  const bashPath = function (rel) { return bwd + '/' + rel; };
  const evalTag = 'eval-' + job.id + '-' + Date.now().toString(36);

  const io = {
    readJob: function (id) { return getJob(id); },
    saveJob: async function (j) { saveJob(j); return j; },
    datasetById: function (id) {
      return listDatasets().find(function (d) { return d.id === id; }) || null;
    },
    readDatasetSamples: async function (ds) { return readDatasetSamplesById(ds); },
    // LLM judge 后端：cloud = 自动选择已配置云密钥（QWEN_KEY / DEEPSEEK_KEY / GLM_KEY / KIMI_KEY…）；
    // remote = 用户提供的 OpenAI 兼容端点。密钥只走内存，不落盘、不回显。
    judgeGenerate: async function (messages, genOpts) {
      const g = genOpts || {};
      const base = { model: g.model, temperature: 0, maxTokens: g.maxTokens || 1600, timeoutMs: g.timeoutMs || 120000 };
      if (g.backend === 'remote') {
        if (!g.baseUrl) throw new Error('remote judge 需要 baseUrl（OpenAI 兼容端点）');
        return SYNTH.backends.remote.generate(messages, Object.assign({}, base, { baseUrl: g.baseUrl, apiKey: g.apiKey }));
      }
      return SYNTH.backends.cloud.generate(messages, base);
    },
    obtain: async function (plan) {
      // 外部预测导入：平台只做对齐与评分，明确标注来源，不冒充本机推理
      if (plan.engine === 'import') {
        const text = typeof opts.predictions === 'string'
          ? opts.predictions : JSON.stringify(opts.predictions || []);
        return { engine: 'import', predictionsText: text, artifacts: { source: 'imported predictions' },
          taskType: plan.gold.kind };
      }

      if (plan.engine === 'kev') {
        if (!plan.samples.length || !plan.samples[0].questions) {
          throw new Error('kev 引擎需要 decision 格式评估集（state + questions + label），当前评估集不匹配');
        }
        const evalFile = 'data/' + plan.evalDatasetId + '-eval.jsonl';
        const outDir = 'evals/' + evalTag;
        await sshWriteFile(server, winPath(evalFile),
          plan.samples.map(function (s) { return JSON.stringify(s); }).join('\n') + '\n');
        // rlcd 任务的 checkpoint 是 rlcd-lite adapter（不是 kev head.pt），
        // 走 train_rlcd.py eval 子命令；kev 任务走原生 kev.benchmark。
        // RLCD 脚本根与训练分支（:1944-1946）同口径：本地用 RLCD_ROOT，SSH 用 server.rlcdRoot
        // （历史缺陷：直接用 RLCD_ROOT 常量，SSH 远端评估指向容器路径必失败）
        const rlcdRoot = isLocal(server) ? RLCD_ROOT : (server.rlcdRoot || '');
        if (job.trainMode === 'rlcd' && !isLocal(server) && !rlcdRoot) {
          throw new Error('RLCD 远端评估需要服务器配置 rlcdRoot（脚本根目录），请先在训练服务器配置中填写');
        }
        const cmd = job.trainMode === 'rlcd'
          ? 'cd ' + wq(bashPath('')) + ' && ' + shq(pyBin) + ' ' + shq(rlcdRoot + '/train_rlcd.py') + ' eval' +
            ' --run ' + shq('saves/' + job.id) +
            ' --eval-data ' + shq(evalFile) +
            ' --out ' + shq(outDir) + ' --device cuda --dtype bf16'
          : 'cd ' + wq(bashPath('')) + ' && ' + shq(pyBin) + ' -m kev.benchmark' +
            ' --run ' + shq('saves/' + job.id) +
            ' --data ' + shq(evalFile) +
            ' --out ' + shq(outDir) + ' --device cuda';
        const timeout = Math.min(30 * 60 * 1000, Math.max(5 * 60 * 1000, plan.samples.length * 4000));
        await evalSh(server, cmd, timeout);
        const rowsText = await evalSh(server, 'cat ' + wq(bashPath(outDir + '/rows.json')), 60000);
        const reportText = await evalSh(server, 'cat ' + wq(bashPath(outDir + '/report.json')), 60000);
        // 评估临时数据文件用完即删（rows/report 已读出；evals/<tag> 目录保留供追溯）
        try { await evalSh(server, 'rm -f ' + wq(bashPath(evalFile)), 15000); } catch (e) {}
        return { engine: 'kev', rowsText: rowsText, reportText: reportText, taskType: 'classification',
          rlcdFormat: job.trainMode === 'rlcd',
          artifacts: { evalFile: evalFile, outDir: outDir, command: cmd } };
      }

      if (plan.engine === 'llamafactory') {
        if (plan.gold.kind !== 'generation') {
          throw new Error('LLaMA-Factory 批量预测需要 SFT 格式评估集（instruction/output 或 messages），当前评估集不匹配');
        }
        const ds = io.datasetById(plan.evalDatasetId);
        const evalName = 'eval_' + plan.evalDatasetId.replace(/[^A-Za-z0-9_]/g, '_');
        const evalFile = 'data/' + plan.evalDatasetId + '-eval' + (/\.jsonl$/i.test(ds.fileName) ? '.jsonl' : '.json');
        const raw = fs.readFileSync(path.join(DATASETS_DIR, ds.fileName), 'utf8');
        await sshWriteFile(server, winPath(evalFile), raw);
        const infoEntry = datasetInfoEntry(Object.assign({}, ds, { fileName: evalFile.split('/').pop() }));
        // 本机 Git Bash 里 `python3` 可能落到 Microsoft Store 的 python 别名（退出码 49），
        // 必须显式用训练环境的 venv Python；远端 Linux 同样可用这个解释器。
        const merge =
          'cd ' + wq(bashPath('data')) + ' && ' + shq(pyBin) + ' - <<\'PYEOF\'\n' +
          'import json, os\n' +
          'info = {}\n' +
          'if os.path.exists("dataset_info.json"):\n' +
          '    try: info = json.load(open("dataset_info.json"))\n' +
          '    except Exception: info = {}\n' +
          'info[' + JSON.stringify(evalName) + '] = ' + JSON.stringify(infoEntry) + '\n' +
          'json.dump(info, open("dataset_info.json", "w"), ensure_ascii=False, indent=2)\n' +
          'PYEOF';
        await evalSh(server, merge, 60000);
        const cfg = job.config || {};
        const predictYaml = [
          '### model',
          'model_name_or_path: ' + JSON.stringify(cfg.modelName || ''),
          'adapter_name_or_path: saves/' + job.id,
          'trust_remote_code: true',
          '', '### method',
          'stage: sft', 'do_predict: true',
          'finetuning_type: ' + yamlScalar(cfg.finetuningType || 'lora'),
          '', '### dataset',
          'eval_dataset: ' + evalName,
          'template: ' + yamlScalar(cfg.template || 'qwen'),
          'cutoff_len: ' + (cfg.cutoffLen || 1024),
          'max_samples: ' + plan.maxSamples,
          'overwrite_cache: true',
          'preprocessing_num_workers: 8',
          // Windows（本地或 SSH 远端）一律 0：DataLoader 多进程与 transformers 的
          // enable_input_require_grads 闭包 pickle 不兼容（训练侧同款崩溃——2026-11-13
          // 评估实测 eval yaml workers:8 起不来）
          'dataloader_num_workers: ' + ((local || job.serverIsWindows || server.windowsShell) ? 0 : 8),
          '', '### output',
          'output_dir: evals/' + evalTag,
          'overwrite_output_dir: true',
          '', '### eval',
          'per_device_eval_batch_size: 1',
          'predict_with_generate: true',
          'ddp_timeout: 180000000', ''
        ].join('\n');
        const yamlFile = 'jobs/' + job.id + '-eval.yaml';
        await sshWriteFile(server, winPath(yamlFile), predictYaml);
        // Windows SSH 远端：脱离会话跑评估（同步 SSH 等待在长推理下会超时判失败，
        // 而进程实际还在跑——2026-11-13 实测）。轮询产物文件出现即继续。
        const evalEnv = lfEnvPrefix(server, job && job.config ? job.config.gpuIds : '');
        if (server.windowsShell) {
          // inner 形态对齐 LF 训练分支：bash -c '内层 shq(cliBin) 拼命令'（外层只包一次）
          const innerEval = 'bash -c ' + shq(evalEnv + shq(cliBin) + ' train ' + yamlFile +
            '; echo $? > logs/' + job.id + '-eval.exit');
          const launchCmd = await windowsDetachedStart(server, workdir, 'eval-' + evalTag, innerEval);
          const predRel = 'evals/' + evalTag + '/generated_predictions.jsonl';
          const predAbs = bashPath(predRel);
          // Windows 推理等待：模型加载 2-3 分钟起步（A1000 实测），SSH 中转下每次
          // probe 也要 7s+。上限 = max(20 分钟, 样本数×20s)，封顶 40 分钟。
          const waitMs = Math.min(40 * 60 * 1000, Math.max(20 * 60 * 1000, plan.maxSamples * 20000));
          const waitDeadline = Date.now() + waitMs;
          let predReady = false;
          while (Date.now() < waitDeadline) {
            await new Promise(r => setTimeout(r, 15000));
            try {
              const probe = await sshExec(server, 'test -s ' + wq(predAbs) + ' && echo PRED_OK', 20000);
              if (/PRED_OK/.test(probe.stdout || '')) { predReady = true; break; }
            } catch (e) { /* 网络抖动重试 */ }
          }
          if (!predReady) throw new Error('评估超时：' + Math.round(waitMs / 60000) + ' 分钟内未见 ' + predRel + '（推理可能仍在进行，请稍后手动重试评估）');
        } else {
          const cmd = 'cd ' + wq(bashPath('')) + ' && ' + evalEnv + shq(cliBin) + ' train ' + yamlFile;
          await evalSh(server, cmd, Math.min(30 * 60 * 1000, Math.max(5 * 60 * 1000, plan.maxSamples * 8000)));
        }
        const predFile = 'evals/' + evalTag + '/generated_predictions.jsonl';
        const predictionsText = await evalSh(server, 'cat ' + wq(bashPath(predFile)) + ' 2>/dev/null || true', 60000);
        if (!predictionsText.trim()) throw new Error('未找到 generated_predictions.jsonl：' + predFile + '（请确认 LLaMA-Factory 版本与评估集格式）');
        // 评估临时件清理（2026-11-11）：-eval 数据文件 + dataset_info 条目 + 评估 yaml 用完即删——
        // 此前不清理，每次评估都在训练数据目录累积污染（实测 3 个 -eval 文件 + dataset_info 残留）
        try {
          const rmEval = 'cd ' + wq(bashPath('')) + ' && rm -f ' + shq(evalFile) + ' ' + shq(yamlFile) + ' && ' +
            shq(pyBin) + ' - <<\'PYEOF\'\n' +
            'import json, os\n' +
            'try:\n' +
            '    info = json.load(open("data/dataset_info.json"))\n' +
            '    info.pop(' + JSON.stringify(evalName) + ', None)\n' +
            '    json.dump(info, open("data/dataset_info.json", "w"), ensure_ascii=False, indent=2)\n' +
            'except Exception:\n' +
            '    pass\n' +
            'PYEOF';
          await evalSh(server, rmEval, 30000);
        } catch (e) { /* 清理失败不阻塞评估结果（结果已读出） */ }
        return { engine: 'llamafactory', predictionsText: predictionsText, taskType: 'generation',
          artifacts: { evalFile: evalFile, yamlFile: yamlFile, predictionsFile: predFile, command: cmd } };
      }
      throw new Error('未知评估引擎：' + plan.engine);
    }
  };
  return io;
}

/** 校验并规整 LLM judge 参数（POST /evaluate 与 /evaluate/judge 共用） */
function normalizeJudgeOpts(raw) {
  const j = raw && typeof raw === 'object' ? raw : {};
  const out = {
    enabled: true,
    rubric: String(j.rubric == null ? '' : j.rubric).trim().slice(0, 4000),
    maxSamples: Math.max(1, Math.min(parseInt(j.maxSamples, 10) || 100, 500)),
    batchSize: Math.max(1, Math.min(parseInt(j.batchSize, 10) || 5, 20)),
    passThreshold: Number.isFinite(Number(j.passThreshold)) ? Math.max(0, Math.min(1, Number(j.passThreshold))) : 0.6,
    backend: j.backend === 'remote' ? 'remote' : 'cloud'
  };
  if (j.model) out.model = String(j.model).slice(0, 120);
  if (j.baseUrl) out.baseUrl = String(j.baseUrl).slice(0, 300);
  if (j.apiKey) out.apiKey = String(j.apiKey).slice(0, 200);
  if (j.timeoutMs) out.timeoutMs = Math.max(5000, Math.min(Number(j.timeoutMs) || 120000, 300000));
  if (out.backend === 'remote' && !out.baseUrl) throw new Error('remote judge 需要 baseUrl（OpenAI 兼容端点，如 https://api.example.com/v1）');
  return out;
}

/** 训练完成后自动排队评估：只触发一次，不阻塞状态刷新，失败不影响训练状态 */
function autoEvaluateIfNeeded(job) {
  const c = job.evalConfig;
  if (!c || !c.autoEval || !c.evalDatasetId || !isSafeId(c.evalDatasetId)) return;
  const ev = job.evaluation;
  if (ev && (ev.status === 'running' || ev.status === 'succeeded')) return;
  // 自动评估失败后不反复重试（避免 GPU 被死循环占用），用户可在详情里手动重跑
  if (ev && ev.lastError && ev.autoFailed) return;
  if (EVAL.listTasks().some(function (t) {
    return t.jobId === job.id && (t.state === 'running' || t.state === 'queued');
  })) return;
  const server = findServer(job.serverId);
  if (!server) return;
  try {
    EVAL.startEvaluation(job, {
      evalDatasetId: c.evalDatasetId, engine: c.engine || 'auto',
      maxSamples: c.maxSamples, auto: true
    }, createEvalIo(server, job, {}));
  } catch (e) {
    // 评估是附属流程，排队失败只记日志，不抛给训练状态刷新
    console.error('[model-training] auto eval queue failed', job.id, e.message);
  }
}

/** 只有训练完成（或已有最终产物）才能评估；训练中/提交失败的任务不跑推理 */
function canEvaluate(job) {
  return job.status === 'completed' || (job.status !== 'running' && !!job.hasFinalAdapter);
}

function resolveEngine(job, requested) {
  if (requested && requested !== 'auto') return requested;
  // kev 与 rlcd 同用 kev.benchmark 评估（同一 System One 接口 + rows.json 格式）
  return job.trainMode === 'kev' || job.trainMode === 'rlcd' ? 'kev' : 'llamafactory';
}

// ── 标准基准执行（lm-evaluation-harness：mmlu / ceval / gsm8k）────────────
// 与 job.evaluation 解耦：基准结果是独立字段 job.benchmarks（最多 20 条），
// 每条含任务/参数/状态/逐任务指标（主指标 + stderr）与原始 results JSON（可导入实验报告）。
const benchmarkActive = new Map(); // benchmarkId -> jobId

function saveBenchmarkEntry(jobId, entry) {
  const cur = getJob(jobId);
  if (!cur) return null;
  const list = Array.isArray(cur.benchmarks) ? cur.benchmarks.slice() : [];
  const i = list.findIndex(function (b) { return b && b.id === entry.id; });
  if (i >= 0) list[i] = entry; else list.unshift(entry);
  cur.benchmarks = list.slice(0, 20);
  saveJob(cur);
  return entry;
}

/** 构造 lm-eval CLI 命令（与训练/评估同一套 workdir、pythonBin、extraEnv 约定） */
function buildBenchmarkCommand(server, job, opts, outDir) {
  const workdir = server.remoteWorkdir || '~/ai-harbor-training';
  const bwd = toBashPath(workdir).replace(/\/$/, '');
  const pyBin = resolvePyBin(server);
  const env = lfEnvPrefix(server, job && job.config ? job.config.gpuIds : '');
  const cfg = job.config || {};
  const isPeft = !/^(full|freeze)$/i.test(String(cfg.finetuningType || 'lora'));
  const adapter = 'saves/' + job.id;
  const modelArgs = isPeft
    ? 'pretrained=' + String(cfg.modelName || '') + ',peft=' + adapter + ',trust_remote_code=True'
    : 'pretrained=' + adapter + ',trust_remote_code=True';
  const args = ['-m', 'lm_eval', '--model', 'hf', '--model_args', shq(modelArgs),
    '--tasks', shq(opts.tasks.join(',')), '--batch_size', String(opts.batchSize),
    '--output_path', shq(outDir + '/results.json')];
  if (opts.limit > 0) args.push('--limit', String(opts.limit));
  if (opts.numFewshot != null) args.push('--num_fewshot', String(opts.numFewshot));
  if (opts.device && opts.device !== 'auto') args.push('--device', shq(opts.device));
  const cmd = 'cd ' + wq(bwd) + ' && mkdir -p ' + shq(outDir) + ' && ' + env + shq(pyBin) + ' ' + args.join(' ');
  return { cmd: cmd, workdir: bwd, outDir: outDir };
}

async function runBenchmarkTask(job, entry, opts, server) {
  let cmd = '';
  try {
    const built = buildBenchmarkCommand(server, job, opts, entry.outDir);
    cmd = built.cmd;
    const bwd = built.workdir;
    const timeout = opts.timeoutMin > 0
      ? opts.timeoutMin * 60000
      : Math.min(240 * 60000, Math.max(5 * 60000, (opts.limit > 0 ? opts.limit : 10000) * 4000));
    await evalSh(server, cmd, timeout);
    let resultsFile = entry.outDir + '/results.json';
    let text = await evalSh(server, 'cat ' + wq(bwd + '/' + resultsFile) + ' 2>/dev/null || true', 60000);
    if (!text.trim()) {
      const list = await evalSh(server, 'ls -1t ' + wq(bwd + '/' + entry.outDir) + '/results*.json 2>/dev/null | head -1', 30000).catch(function () { return ''; });
      const f = String(list || '').trim().split(/\r?\n/)[0];
      if (f) { resultsFile = f; text = await evalSh(server, 'cat ' + wq(f), 60000); }
    }
    if (!text.trim()) throw new Error('未找到 lm-eval 结果文件（' + entry.outDir + '/results.json）');
    const parsed = BENCH.parseResultsJson(text);
    entry.status = 'succeeded';
    entry.results = parsed.results;
    entry.rawResults = parsed.raw;
    entry.configs = parsed.configs;
    entry.artifacts = { outDir: entry.outDir, resultsFile: resultsFile, command: cmd };
    entry.finishedAt = Date.now();
    entry.error = null;
  } catch (e) {
    entry.status = 'failed';
    entry.error = String((e && e.message) || e);
    entry.finishedAt = Date.now();
    entry.artifacts = Object.assign({ outDir: entry.outDir, command: cmd }, entry.artifacts || {});
  }
  saveBenchmarkEntry(job.id, entry);
  benchmarkActive.delete(entry.id);
  return entry;
}

// ── 路由主入口 ──────────────────────────────────────────────────────────

/**
 * 模型导出/对话的远端执行环境（io）：复用训练链路的 sshExec / sshWriteFile /
 * 分离式启动（Windows 走 windowsDetachedStart，Linux 走 nohup）/ 进程树击杀。
 * 与训练任务保持同一套 workdir、cliPath、日志与退出码约定，便于统一排障。
 */
function buildModelIo(server) {
  const workdir = server.remoteWorkdir || '~/ai-harbor-training';
  const cliBin = server.cliPath || 'llamafactory-cli';
  return {
    workdir: workdir,
    wq: wq,
    shq: shq,
    cliBin: cliBin,
    pyBin: resolvePyBin(server),
    envPrefix: lfEnvPrefix(server),
    exec: function (cmd, timeoutMs) { return sshExec(server, cmd, timeoutMs || 30000); },
    write: function (relPath, content) {
      return sshWriteFile(server, String(workdir).replace(/[\\/]+$/, '') + '/' + relPath, content);
    },
    startDetached: async function (runId, cmdLine) {
      if (server.windowsShell) {
        // Windows 远端：run-job.ps1 负责把输出重定向到 logs\<runId>.log，内层 bash 写退出码
        const inner = 'bash -c ' + shq('PYTHONUNBUFFERED=1 ' + cmdLine + '; echo $? > logs/' + runId + '.exit');
        const startCmd = await windowsDetachedStart(server, workdir, runId, inner);
        await sshExec(server, startCmd, 30000);
      } else {
        const script = 'PYTHONUNBUFFERED=1 ' + cmdLine + ' > logs/' + runId + '.log 2>&1; echo $? > logs/' + runId + '.exit';
        const startCmd = 'cd ' + wq(workdir) + ' && { nohup bash -c ' + shq(script) + ' >/dev/null 2>&1 & }; echo $! > run/' + runId + '.pid';
        await sshExec(server, startCmd, 30000);
      }
    },
    stopDetached: async function (runId) {
      if (server.windowsShell) {
        await sshExec(server, buildKillTreeCommand(runId, workdir), 30000);
      } else {
        await sshExec(server, buildKillTreeUnixCommand(runId, workdir), 30000);
      }
      if (isLocal(server)) killTreeWindows(runId);  // 本地 Windows 原生兜底（按命令行匹配）
    },
  };
}

/** 把模型导出目录打包为 tar.gz 流式下载（本地经 Git Bash tar，远端经 SSH exec 输出到 stdout） */
async function streamModelArchive(server, model, res) {
  const workdir = server.remoteWorkdir || '~/ai-harbor-training';
  const dir = MODEL_REGISTRY.exportDirOf(model.jobId);
  const baseName = String(model.name || model.id || 'model').replace(/[^\w\u4e00-\u9fa5.-]+/g, '_').slice(0, 80) || 'model';
  const filename = baseName + '.tar.gz';
  try {
    const chk = await sshExec(server, 'cd ' + wq(workdir) + ' && [ -d ' + wq(dir) + ' ] && echo __ARCHIVE_OK__', 15000);
    if (!/__ARCHIVE_OK__/.test(chk.stdout || '')) {
      return sendJson(res, 404, { ok: false, error: '导出目录不存在或已被清理' });
    }
    const cmd = 'cd ' + wq(workdir) + ' && tar -czf - -C ' + wq(dir) + ' .';
    res.writeHead(200, {
      'Content-Type': 'application/gzip',
      'Content-Disposition': 'attachment; filename="' + filename + '"; filename*=UTF-8\'\'' + encodeURIComponent(filename),
      'Cache-Control': 'no-store',
    });
    if (isLocal(server)) {
      const child = cp.spawn(BASH_EXE, ['-s'], { windowsHide: true });
      let done = false;
      const finish = function () { if (done) return; done = true; try { res.end(); } catch (e) {} };
      child.stdout.on('data', function (d) { res.write(d); });
      child.stderr.on('data', function () {});
      child.on('error', function () { try { res.destroy(); } catch (e) {} });
      child.on('close', finish);
      child.stdin.write(cmd + '\n');
      child.stdin.end();
      return;
    }
    const conn = new Client();
    let finished = false;
    const done = function () {
      if (finished) return; finished = true;
      try { conn.end(); } catch (e) {}
      try { res.end(); } catch (e) {}
    };
    conn.on('ready', function () {
      conn.exec(cmd, { pty: false }, function (err, stream) {
        if (err) { try { conn.end(); } catch (e) {} try { res.destroy(); } catch (e) {} return; }
        stream.on('data', function (d) { res.write(d); });
        stream.stderr.on('data', function () {});
        stream.on('close', done);
        stream.on('exit', function () { setTimeout(done, 300); });
      });
    }).on('error', function () { done(); }).connect({
      host: server.host,
      port: server.port || 22,
      username: server.username,
      password: decSecret(server.password) || undefined,
      privateKey: decSecret(server.privateKey) || undefined,
      readyTimeout: 15000,
      keepaliveInterval: 10000,
      hostHash: 'sha256',
      hostVerifier: hostVerifierFor(server),
    });
  } catch (e) {
    if (!res.headersSent) return sendJson(res, 502, { ok: false, error: e.message || '下载失败' });
    try { res.destroy(); } catch (err) {}
  }
}


// ── 超参扫描（Sweep）调度 ────────────────────────────────────────────────
let _sweepTickBusy = false;
/**
 * 同步每个扫描的子任务状态；对没有运行中子任务的扫描，在服务器空闲时启动下一个 pending run。
 * 同一时间只允许一个 tick 在跑（避免 GET /jobs 与 GET /sweeps 并发重复启动同一组参数）。
 * 节流：两次启动之间至少间隔 300ms。
 */
async function tickSweeps() {
  if (_sweepTickBusy) return;
  _sweepTickBusy = true;
  try {
    const sweeps = SWEEP.listSweeps(SWEEPS_DIR);
    for (const sweep of sweeps) {
      if (sweep.status === 'cancelled') continue;
      let jobs = listJobs();
      let changed = SWEEP.syncWithJobs(sweep, jobs);
      if (SWEEP.applyEarlyStop(sweep, jobs)) changed = true;
      if (sweep.status === 'completed' || sweep.status === 'paused') {
        if (changed) SWEEP.saveSweep(sweep, SWEEPS_DIR);
        continue;
      }
      const next = SWEEP.pickNextRun(sweep);
      if (!next) {
        if (changed) SWEEP.saveSweep(sweep, SWEEPS_DIR);
        continue;
      }
      const busy = jobs.some(function (j) { return j.serverId === sweep.serverId && (j.status === 'running' || j.status === 'queued'); });
      if (busy) {
        if (changed) SWEEP.saveSweep(sweep, SWEEPS_DIR);
        continue;
      }
      next.status = 'running';
      next.startedAt = Date.now();
      sweep.status = 'running';
      SWEEP.saveSweep(sweep, SWEEPS_DIR);
      let out;
      try {
        const p = Object.assign({}, sweep.base || {}, next.params, {
          serverId: sweep.serverId,
          datasetId: sweep.datasetId,
          name: sweep.name + ' #' + (next.index + 1),
          sweepId: sweep.id,
          sweepRunIndex: next.index,
          createdBy: sweep.createdBy || '',
          __noQueue: true,
        });
        out = await submitTrainingJob(p);
      } catch (e) {
        out = { ok: false, status: 500, error: String((e && e.message) || e) };
      }
      if (out && out.ok && out.job) {
        next.jobId = out.job.id;
        next.status = out.job.status === 'running' ? 'running' : (out.job.status === 'failed' ? 'failed' : 'running');
        if (next.status === 'failed') next.error = String(out.job.error || '').slice(0, 300);
      } else if (out && out.status === 409) {
        next.status = 'pending';
        delete next.startedAt;
      } else {
        next.status = 'failed';
        next.error = String((out && out.error) || '提交失败').slice(0, 300);
        next.endedAt = Date.now();
      }
      sweep.updatedAt = Date.now();
      SWEEP.syncWithJobs(sweep, listJobs());
      SWEEP.saveSweep(sweep, SWEEPS_DIR);
    }
  } catch (e) {
    console.error('[sweep] tick failed:', (e && e.stack) || e);
  } finally {
    _sweepTickBusy = false;
  }
}

function jobOut(status, obj) { return Object.assign({ status: status }, obj); }

function actorOf(req) { return String((req && req.authActor) || ''); }

// 按用户配额检查（配额保存在 users.json 的用户记录上；0 = 不限；env 管理员与个人令牌不受限）
function quotaError(actor, kind) {
  if (!actor) return '';
  const rec = USERS.getUser(actor);
  if (!rec) return '';
  const q = rec.quota || {};
  if (kind === 'job') {
    const mine = listJobs().filter(j => j.createdBy === actor);
    if (Number(q.maxJobs) > 0 && mine.length >= Number(q.maxJobs)) {
      return '任务配额已用尽（' + mine.length + '/' + q.maxJobs + '），请联系管理员调整配额';
    }
    if (Number(q.maxRunning) > 0) {
      const running = mine.filter(j => j.status === 'running').length;
      if (running >= Number(q.maxRunning)) {
        return '并发任务配额已用尽（' + running + '/' + q.maxRunning + ' 运行中），请等待完成或先停止';
      }
    }
  }
  if (kind === 'dataset') {
    if (Number(q.maxDatasets) > 0) {
      const count = listDatasets().filter(d => d.createdBy === actor).length;
      if (count >= Number(q.maxDatasets)) {
        return '数据集配额已用尽（' + count + '/' + q.maxDatasets + '），请联系管理员调整配额';
      }
    }
  }
  return '';
}

async function submitTrainingJob(p) {
    const server = findServer(p.serverId);
    if (!server) return jobOut(400, { ok: false, error: '请先选择有效的训练服务器' });
    const ds = listDatasets().find(d => d.id === p.datasetId);
    if (!ds) return jobOut(400, { ok: false, error: '请先选择数据集' });
    const createdBy = String(p.createdBy || '');
    const qErr = quotaError(createdBy, 'job');
    if (qErr) return jobOut(429, { ok: false, error: qErr });

    // ── 后端硬校验（codex 审核 P0：错误配置必须在远端副作用开始前失败）──
    const isRlcd = p.trainMethod === 'rlcd';
    const isQat = p.trainMethod === 'qat';
    const isDecision = ds.kind === 'decision';
    const engineId = ENGINES.normalizeEngineId(p.engine);
    if (!engineId) {
      return jobOut(400, { ok: false, error: '未知训练引擎：' + p.engine + '（支持 llamafactory / unsloth / axolotl）' });
    }
    if (isRlcd && engineId !== 'llamafactory') {
      return jobOut(400, { ok: false, error: 'RLCD 训练仅支持 LLaMA-Factory 引擎' });
    }
    if (isQat && engineId !== 'llamafactory') {
      return jobOut(400, { ok: false, error: 'QAT 训练仅支持 LLaMA-Factory 引擎' });
    }
    if (isDecision && engineId !== 'llamafactory') {
      return jobOut(400, { ok: false, error: '决策模型（kev）训练仅支持 LLaMA-Factory 引擎' });
    }
    const isExtEngine = engineId !== 'llamafactory' && !isRlcd && !isQat && !isDecision;
    // 决策/RLCD/QAT/外部引擎 走专用链路（无需 LLaMA-Factory 语义校验），其余走 LF 校验
    if (!isRlcd && !isDecision && !isQat && !isExtEngine) {
      const lfErrs = [];
      if (!String(p.modelName || '').trim()) lfErrs.push('基座模型未选择');
      if (!String(p.template || '').trim()) lfErrs.push('对话模板未选择');
      const stage = p.stage || 'sft';
      const prefStages = ['dpo', 'orpo', 'simpo', 'kto', 'rm'];
      if (prefStages.includes(stage) && ds.kind !== 'preference') {
        lfErrs.push('阶段 ' + stage.toUpperCase() + ' 需要 preference（chosen/rejected）数据集，当前是 ' + ds.kind);
      }
      if (stage === 'sft' && !['sft', 'pretrain', 'multimodal'].includes(ds.kind) && ds.kind !== 'preference') {
        lfErrs.push('SFT 阶段与数据集类型 ' + ds.kind + ' 不匹配');
      }
      if (stage === 'pt' && ds.kind !== 'pretrain') {
        lfErrs.push('预训练（PT）阶段需要 pretrain 数据集，当前是 ' + ds.kind);
      }
      const ft = p.finetuningType || 'lora';
      if (!['lora', 'qlora', 'full', 'freeze'].includes(ft)) lfErrs.push('未知训练方法 ' + ft);
      if (ft === 'qlora' && !p.quantizationBit) lfErrs.push('QLoRA 需要指定量化位数');
      const numChk = [
        ['epochs', p.epochs, 0.1, 100], ['batchSize', p.batchSize, 1, 64], ['gradAccum', p.gradAccum, 1, 128],
        ['cutoffLen', p.cutoffLen, 64, 65536], ['loraRank', p.loraRank, 1, 512],
      ];
      for (const [name, v, min, max] of numChk) {
        if (v != null && (!Number.isFinite(Number(v)) || Number(v) < min || Number(v) > max)) {
          lfErrs.push(name + ' 超出有效范围 [' + min + ', ' + max + ']');
        }
      }
      if (p.learningRate != null && p.learningRate !== '' && (!Number.isFinite(Number(p.learningRate)) || Number(p.learningRate) <= 0 || Number(p.learningRate) > 1)) {
        lfErrs.push('learningRate 必须在 (0, 1] 内');
      }
      // 多模态（VLM/音频/视频）参数校验
      if (ds.kind === 'multimodal') {
        if (p.mediaDir != null && String(p.mediaDir).trim()) {
          const md = String(p.mediaDir).trim();
          if (!/^[A-Za-z0-9_./\\-]+$/.test(md) || md.split(/[\\/]+/).some(seg => seg === '..')) {
            lfErrs.push('mediaDir 含非法路径（不允许 .. 或特殊字符）');
          }
        }
        const mmNums = [
          ['imageMaxPixels', p.imageMaxPixels, 1024, 100000000],
          ['videoMaxPixels', p.videoMaxPixels, 256, 100000000],
          ['audioSamplingRate', p.audioSamplingRate, 8000, 96000],
        ];
        for (const [name, v, min, max] of mmNums) {
          if (v != null && v !== '' && (!Number.isFinite(Number(v)) || Number(v) < min || Number(v) > max)) {
            lfErrs.push(name + ' 超出有效范围 [' + min + ', ' + max + ']');
          }
        }
      }
      // 量化参数校验（QLoRA 量化方式/类型）
      if (p.quantizationMethod != null && p.quantizationMethod !== '' &&
        !['bnb', 'gptq', 'awq', 'aqlm', 'quanto', 'eetq', 'hqq', 'mxfp4', 'fp8'].includes(String(p.quantizationMethod))) {
        lfErrs.push('未知 quantizationMethod ' + p.quantizationMethod + '（支持 bnb/gptq/awq/aqlm/quanto/eetq/hqq/mxfp4/fp8）');
      }
      if (p.quantizationType != null && p.quantizationType !== '' && !['nf4', 'fp4'].includes(String(p.quantizationType))) {
        lfErrs.push('quantizationType 仅支持 nf4 / fp4');
      }
      if (lfErrs.length) {
        return jobOut(400, { ok: false, error: '任务配置校验失败：\n· ' + lfErrs.join('\n· ') });
      }
    }
    // RLCD 参数范围校验
    if (isRlcd) {
      const rlcdErrs = [];
      if (!String(p.modelName || '').trim()) rlcdErrs.push('基座模型未选择');
      const steps = Number(p.rlcdSteps);
      if (!Number.isFinite(steps) || steps < 1 || steps > 100000) rlcdErrs.push('rlcdSteps 必须在 [1, 100000]');
      const gs = Number(p.rlcdGroupSize);
      if (!Number.isFinite(gs) || gs < 2 || gs > 64) rlcdErrs.push('rlcdGroupSize 必须在 [2, 64]');
      const lr = Number(p.rlcdLr);
      if (!Number.isFinite(lr) || lr <= 0 || lr > 0.01) rlcdErrs.push('rlcdLr 必须在 (0, 0.01]');
      if (!['rlcr', 'brier', 'logloss', 'binary'].includes(p.rlcdReward)) rlcdErrs.push('未知 RLCD 奖励 ' + p.rlcdReward);
      if (!isDecision) rlcdErrs.push('RLCD 需要 decision 类型数据集，当前是 ' + ds.kind);
      if (rlcdErrs.length) {
        return jobOut(400, { ok: false, error: 'RLCD 配置校验失败：\n· ' + rlcdErrs.join('\n· ') });
      }
    }
    // QAT 参数校验：假量化位数 4/8，仅支持 sft/pretrain 文本数据集（脚本按文本 tokenizer 训练）
    if (isQat) {
      const qatErrs = [];
      if (!String(p.modelName || '').trim()) qatErrs.push('基座模型未选择');
      if (!['sft', 'pretrain'].includes(ds.kind)) {
        qatErrs.push('QAT 需要 sft 或 pretrain 文本数据集，当前是 ' + ds.kind + '（多模态/偏好/决策请用对应训练方式）');
      }
      const qBits = Number(p.qatBits == null || p.qatBits === '' ? 8 : p.qatBits);
      if (![4, 8].includes(qBits)) qatErrs.push('qatBits 仅支持 4 或 8');
      if (p.qatGroupSize != null && p.qatGroupSize !== '' && (!Number.isFinite(Number(p.qatGroupSize)) || Number(p.qatGroupSize) < 8 || Number(p.qatGroupSize) > 1024)) {
        qatErrs.push('qatGroupSize 必须在 [8, 1024] 内');
      }
      const qatNums = [
        ['epochs', p.epochs, 0.1, 100], ['batchSize', p.batchSize, 1, 64], ['gradAccum', p.gradAccum, 1, 128],
        ['cutoffLen', p.cutoffLen, 64, 65536], ['loraRank', p.loraRank, 1, 512],
      ];
      for (const [name, v, min, max] of qatNums) {
        if (v != null && v !== '' && (!Number.isFinite(Number(v)) || Number(v) < min || Number(v) > max)) {
          qatErrs.push(name + ' 超出有效范围 [' + min + ', ' + max + ']');
        }
      }
      if (p.learningRate != null && p.learningRate !== '' &&
        (!Number.isFinite(Number(p.learningRate)) || Number(p.learningRate) <= 0 || Number(p.learningRate) > 1)) {
        qatErrs.push('learningRate 必须在 (0, 1] 内');
      }
      if (qatErrs.length) {
        return jobOut(400, { ok: false, error: 'QAT 配置校验失败：\n· ' + qatErrs.join('\n· ') });
      }
    }
    // 外部训练引擎（Unsloth / Axolotl）参数校验
    if (isExtEngine) {
      const extErrs = ENGINES.validateEngineConfig(engineId, Object.assign({}, p, { stage: p.stage || 'sft' }), ds);
      if (extErrs.length) {
        return jobOut(400, { ok: false, error: '训练引擎 ' + ENGINES.getEngine(engineId).label + ' 配置校验失败：\n· ' + extErrs.join('\n· ') });
      }
    }

    // 队列/优先级/超时/重试参数校验
    const qOptErr = validateQueueOpts(p);
    if (qOptErr) return jobOut(400, { ok: false, error: qOptErr });
    const qOpts = parseQueueOpts(p);
    // 多 GPU 分配校验：gpuIds 逗号分隔的 GPU 编号，空 = 不限制
    const gpuErr = validateGpuIds(p);
    if (gpuErr) return jobOut(400, { ok: false, error: gpuErr });

    // GPU 并发锁：同一服务器上已有与当前 gpuIds 冲突的 running 任务时，普通提交进入
    // 排队（status=queued）；GPU 集合不相交（如任务 A 用 GPU 0、任务 B 用 GPU 1）时允许
    // 并发执行。服务器空闲/GPU 释放后由 drainJobQueue 按优先级自动启动；扫描（__noQueue）
    // 与队列回放（__queued）维持 409 语义，由调用方处理。
    const busyJob = gpuConflictJob(server.id, p.gpuIds);
    if (busyJob) {
      if (p.__queued || p.__noQueue) {
        return jobOut(409, { ok: false, error: '服务器「' + (server.name || server.id) + '」上任务 ' + busyJob.id + ' 正在运行，GPU 分配冲突（或未指定 GPU 编号占用全部 GPU）；请等待完成、更换 gpuIds 或先停止' });
      }
      const queuedId = newId('job');
      const workdirQ = server.remoteWorkdir || '~/ai-harbor-training';
      const cfgQ = Object.assign({}, stripInternal(p), {
        dataset: ds.name.replace(/\s+/g, '_'),
        outputDir: 'saves/' + queuedId,
        gpuIds: normalizeGpuIds(p.gpuIds).join(','),
        isLocal: isLocal(server),
        serverIsWindows: !!server.windowsShell,
        seed: p.seed != null ? Number(p.seed) : 42,
        resolvedAt: Date.now(),
        resolvedEnv: {
          node: process.version,
          platform: process.platform,
          serverId: server.id,
          serverName: server.name || (server.username ? server.username + '@' + server.host : '本机'),
          serverLocal: !!server.local,
          workdir: workdirQ,
          datasetFingerprint: ds.id,
        },
      });
      const queuedJob = {
        id: queuedId,
        name: p.name || (cfgQ.modelName + ' ' + (cfgQ.stage || 'sft') + ' ' + (cfgQ.finetuningType || 'lora')),
        serverId: server.id,
        serverLabel: (server.username || '') + '@' + (server.host || ''),
        datasetId: ds.id,
        datasetName: ds.name,
        datasetSha256: ds.sha256 || datasetContentHash(ds.fileName),
        config: cfgQ,
        yaml: '',
        evalConfig: p.evalConfig || null,
        status: 'queued',
        priority: qOpts.priority,
        maxRuntimeMin: qOpts.maxRuntimeMin,
        maxRetries: qOpts.maxRetries,
        retries: Number(p.retries) || 0,
        retryOf: p.retryOf || null,
        createdBy: createdBy,
        createdAt: Date.now(),
        queuedAt: Date.now(),
        logLines: 0,
        logTail: '',
      };
      saveJob(queuedJob);
      return jobOut(200, { ok: true, job: queuedJob, queued: true });
    }

    const existingQueued = p.__queuedId ? getJob(String(p.__queuedId)) : null;
    if (p.__queuedId && (!existingQueued || existingQueued.status !== 'queued')) {
      return jobOut(409, { ok: false, error: '排队任务已不存在或状态已变更' });
    }
    const jobId = existingQueued ? existingQueued.id : newId('job');
    const workdir = server.remoteWorkdir || '~/ai-harbor-training';
    const cfg = Object.assign({}, stripInternal(p), {
      dataset: ds.name.replace(/\s+/g, '_'),
      outputDir: 'saves/' + jobId,
      gpuIds: normalizeGpuIds(p.gpuIds).join(','),
      isLocal: isLocal(server),   // Windows 本地训练时 dataloader_num_workers 强制 0
      serverIsWindows: !!server.windowsShell,  // Windows SSH 远端同样强制 0（pickle 崩溃）
      // codex 审核 P1：复现元数据固化——seed/解析后超参/环境/服务器标识
      seed: p.seed != null ? Number(p.seed) : 42,
      resolvedAt: Date.now(),
      resolvedEnv: {
        node: process.version,
        platform: process.platform,
        serverId: server.id,
        serverName: server.name || (server.username ? server.username + '@' + server.host : '本机'),
        serverLocal: !!server.local,
        workdir: workdir,
        datasetFingerprint: ds.id,
      },
    });
    const yaml = buildYaml(cfg);
    const gpuEnv = gpuEnvPrefix(cfg.gpuIds);
    try {
      // 1) 初始化远端目录结构
      await sshExec(server, `mkdir -p ${wq(workdir)}/data ${wq(workdir)}/jobs ${wq(workdir)}/logs ${wq(workdir)}/run ${wq(workdir)}/saves ${wq(workdir)}/qat`, 20000);
      // 2) 上传数据集文件：按原始文本透传，不再 readJson 解析后重新序列化。
      // 历史缺陷：decision 数据集是 .jsonl，readJson 会解析失败触发损坏文件隔离，
      // 且续训重传分支会把 samples=[] 写成空数据集；JSONL 必须整份透传。
      const dsRawContent = fs.readFileSync(path.join(DATASETS_DIR, ds.fileName), 'utf8');

      // ═══ 外部训练引擎分支（Unsloth / Axolotl）═══
      // 生成脚本/YAML → 上传数据集与配置 → 与 LLaMA-Factory 相同的独立进程启动方式。
      // 产物写入 saves/<jobId>（两个引擎都保存 adapter_model.safetensors，刷新逻辑可直接识别）。
      if (isExtEngine) {
        const adapter = ENGINES.getEngine(engineId);
        await sshWriteFile(server, workdir + '/data/' + ds.fileName, dsRawContent);
        const extCtx = { jobId: jobId, cfg: cfg, ds: ds, server: server };
        const extFiles = ENGINES.buildEngineFiles(engineId, extCtx);
        for (const f of extFiles) {
          await sshWriteFile(server, workdir + '/' + f.rel, f.content);
        }
        const cmdDef = ENGINES.buildEngineCommand(engineId, extCtx);
        const pyBin = resolvePyBin(server);
        const exe = cmdDef.executable === 'python' ? pyBin : cmdDef.executable;
        const engineCmdLine = shq(exe) + ' ' + cmdDef.args.map(shq).join(' ');
        const engineEnv = lfEnvPrefix(server, cfg.gpuIds) + 'PYTHONUNBUFFERED=1 ';
        let startCmd;
        if (server.windowsShell) {
          const innerExt = 'bash -c ' + shq(engineEnv + engineCmdLine + '; echo $? > logs/' + jobId + '.exit');
          startCmd = await windowsDetachedStart(server, workdir, jobId, innerExt);
        } else {
          startCmd =
            `cd ${wq(workdir)} && { nohup bash -c '${engineEnv}${engineCmdLine} > logs/${jobId}.log 2>&1; echo $? > logs/${jobId}.exit' >/dev/null 2>&1 & }; echo $! > run/${jobId}.pid`;
        }
        await sshExec(server, startCmd, 30000);
        const job = {
          id: jobId,
          name: p.name || (cfg.modelName + ' ' + (cfg.stage || 'sft') + ' [' + adapter.label + ']'),
          serverId: server.id,
          serverLabel: (server.username || '') + '@' + (server.host || ''),
          datasetId: ds.id,
          datasetName: ds.name,
          datasetSha256: ds.sha256 || datasetContentHash(ds.fileName),
          config: Object.assign({}, cfg, { engine: engineId }),
          yaml: '# 训练引擎：' + adapter.label + '\n' + engineCmdLine + '\n\n' +
            extFiles.map(function (f) { return '# ── ' + f.rel + ' ──\n' + f.content; }).join('\n'),
          trainMode: 'engine',
          engine: engineId,
          evalConfig: p.evalConfig || null,
          status: 'running',
          createdBy: createdBy,
          createdAt: Date.now(),
          logLines: 0,
          logTail: '',
        };
        attachQueueMeta(job, p, qOpts, existingQueued);
        saveJob(job);
        return jobOut(200, { ok: true, job });
      }

      // ═══ RLCD 分支（decision 数据 + trainMethod=rlcd → GRPO + RLCR 奖励，基线 rlcd-lite）═══
      // 与 kev（纯监督 CE）的区别：RL 阶段训练决策准确率 + 概率校准（stated confidence）。
      if (ds.kind === 'decision' && cfg.trainMethod === 'rlcd') {
        // RLCD 脚本依赖：RLCD_ROOT 下 {train_rlcd.py,kev_rlcd_bridge.py,rlcd-lite/,rlcd-data/}
        // 放行条件：本地模式 或 配置了 rlcdRoot 的 SSH 服务器（脚本环境在目标机器上，
        // 如 A1000 笔记本的 D:/llm-training——2026-11-13 起远程 RLCD 可用）
        const rlcdRoot = isLocal(server) ? RLCD_ROOT : (server.rlcdRoot || '');
        if (!isLocal(server) && !rlcdRoot) {
          return jobOut(400, { ok: false, error: 'RLCD 训练需要训练服务器上有 rlcd-lite 脚本环境：本地模式自动可用；SSH 服务器请在配置里填写 rlcdRoot（脚本根目录，如 D:/llm-training）。' });
        }
        // 1) 上传原始 decision JSONL（复用已读取的原始文本，保持逐行格式）
        await sshWriteFile(server, workdir + '/data/' + ds.fileName, dsRawContent);
        // 2) 建产物目录 + 数据转换 + 训练，一条命令链完成（转换失败立即终止，不静默）
        const rlcd = buildRlcdTrainCommand(server, jobId, cfg, ds);
        // kev_rlcd_bridge 的输入是远端 data/<file>；输出到 rlcd-data/<jobId>/
        const prepCmd =
          shq(rlcd.pyBin) + ' ' + shq(rlcdRoot + '/kev_rlcd_bridge.py') +
          ' data/' + ds.fileName +
          ' rlcd-data/' + jobId +
          ' --calib-frac ' + shq(String(cfg.rlcdCalibFrac || 0.1)) +
          ' --seed ' + shq(String(cfg.seed == null ? 0 : cfg.seed));
        const rlcdCmdLine = shq(rlcd.pyBin) + ' ' + rlcd.args.map(shq).join(' ');
        let startCmd;
        if (server.windowsShell) {
          // Windows：bridge 同步跑完 → 独立进程跑训练（RunJob.ps1 + Start-Process cmd）
          const innerRlcd = 'bash -c ' + shq(gpuEnv + 'PYTHONUNBUFFERED=1 HF_HUB_OFFLINE=1 ' + rlcdCmdLine +
            '; echo $? > logs/' + jobId + '.exit');
          const prelude = 'mkdir -p rlcd-data/' + jobId + ' && { ' + prepCmd + ' || exit 1; } && ';
          startCmd = await windowsDetachedStart(server, workdir, jobId, prelude + innerRlcd);
          await sshExec(server, startCmd, 60000);
        } else {
          startCmd =
            `cd ${wq(workdir)} && mkdir -p rlcd-data/${jobId} && ` +
            `{ ${prepCmd} || exit 1; } && ` +
            `{ nohup bash -c '${gpuEnv}PYTHONUNBUFFERED=1 HF_HUB_OFFLINE=1 ${rlcdCmdLine} > logs/${jobId}.log 2>&1; echo $? > logs/${jobId}.exit' >/dev/null 2>&1 & }; echo $! > run/${jobId}.pid`;
          await sshExec(server, startCmd, 60000);
        }
        const job = {
          id: jobId,
          name: p.name || (cfg.modelName + ' RLCD 决策训练'),
          serverId: server.id,
          serverLabel: (server.username || '') + '@' + (server.host || ''),
          datasetId: ds.id,
          datasetName: ds.name,
          datasetSha256: ds.sha256 || datasetContentHash(ds.fileName),
          config: cfg,
          yaml: '# RLCD 训练（GRPO + ' + (cfg.rlcdReward || 'rlcr') + ' 奖励，基线 rlcd-lite）\n' + rlcdCmdLine + '\n',
          trainMode: 'rlcd',
          evalConfig: p.evalConfig || null,
          status: 'running',
          createdBy: createdBy,
          createdAt: Date.now(),
          logLines: 0,
          logTail: '',
        };
        attachQueueMeta(job, p, qOpts, existingQueued);
        saveJob(job);
        return jobOut(200, { ok: true, job });
      }

      // ═══ 决策模型分支（kind=decision → kev 训练，python -m kev.train）═══
      if (ds.kind === 'decision') {
        // kev 包依赖：训练服务器的 python 环境需已安装 kev（本地模式平台自带；
        // SSH 远端需目标机器预装——A1000 笔记本的 venv 已装 kev，2026-11-13 验证
        // python -c 'import kev' 通过。装没装由提交后的报错自然暴露，不再一刀切拦截）
        // 内存预检（本地模式）：kev 训练进程约需 基座模型权重×2.5 + 1.5GB 常驻。
        // 系统空闲内存不足时提前警告（实测 1200 条稳定吃 3.7GB；不足会在编码阶段被 Windows RADAR 强杀）。
        if (isLocal(server)) {
          try {
            const memOut = cp.execSync(
              'powershell -NoProfile -Command "[math]::Round((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory/1MB)"',
              { encoding: 'utf8', timeout: 10000, windowsHide: true });
            const freeGB = parseFloat(memOut.trim());
            const estNeedGB = 4.5;  // 模型权重 1.7G + tokenizer/编码/激活峰值
            if (freeGB < estNeedGB) {
              return jobOut(400, {
                ok: false,
                error: '本机空闲内存仅 ' + freeGB + ' GB，决策模型训练约需 ' + estNeedGB + ' GB（实测 1200 条数据吃 3.7GB）。\n' +
                  '上次训练中途被 Windows 内存保护强杀就是这个原因。请先关闭 WSL/浏览器/IDE 等大内存应用再提交，或改用远端服务器。',
              });
            }
          } catch (e) { /* 内存探测失败不阻塞提交 */ }
        }
        const dsContent = fs.readFileSync(path.join(DATASETS_DIR, ds.fileName), 'utf8');
        await sshWriteFile(server, workdir + '/data/' + ds.fileName, dsContent);
        // kev 训练命令（本地模式用 venv 的 python -m kev.train）
        const kev = buildKevTrainCommand(server, jobId, cfg, ds);
        // kev 参数含 cfg.modelName / kevInitFrom / kevLora（均来自 API body），
        // 必须 shell 转义后才能拼进 nohup bash -c
        const kevCmdLine = shq(kev.pyBin) + ' ' + kev.args.map(shq).join(' ');
        let startCmd;
        if (server.windowsShell) {
          // Windows：独立进程跑 kev 训练（RunJob.ps1 + Start-Process cmd）
          const innerKev = 'bash -c ' + shq(gpuEnv + 'PYTHONUNBUFFERED=1 ' + kevCmdLine +
            '; echo $? > logs/' + jobId + '.exit');
          startCmd = await windowsDetachedStart(server, workdir, jobId, innerKev);
        } else {
          startCmd =
            `cd ${wq(workdir)} && { nohup bash -c '${gpuEnv}PYTHONUNBUFFERED=1 ${kevCmdLine} > logs/${jobId}.log 2>&1; echo $? > logs/${jobId}.exit' >/dev/null 2>&1 & }; echo $! > run/${jobId}.pid`;
        }
        await sshExec(server, startCmd, 20000);
        const job = {
          id: jobId,
          name: p.name || (cfg.modelName + ' 决策模型训练'),
          serverId: server.id,
          serverLabel: (server.username || '') + '@' + (server.host || ''),
          datasetId: ds.id,
          datasetName: ds.name,
          datasetSha256: ds.sha256 || datasetContentHash(ds.fileName),
          config: cfg,
          yaml: '# kev 训练（类 Jev 决策模型）\n' + kevCmdLine + '\n',
          trainMode: 'kev',
          evalConfig: p.evalConfig || null,   // 训练结束自动评估的配置（可选）
          status: 'running',
          createdBy: createdBy,
          createdAt: Date.now(),
          logLines: 0,
          logTail: '',
        };
        attachQueueMeta(job, p, qOpts, existingQueued);
        saveJob(job);
        return jobOut(200, { ok: true, job });
      }

      // ═══ 常规 LLaMA-Factory 分支 ═══
      // ═══ QAT 分支（trainMethod=qat → training/qat_train.py：fake-quant STE + LoRA）═══
      if (isQat) {
        const qatScriptPath = path.join(__dirname, '..', 'training', 'qat_train.py');
        let qatScript;
        try { qatScript = fs.readFileSync(qatScriptPath, 'utf8'); }
        catch (e) { return jobOut(500, { ok: false, error: '缺少 QAT 训练脚本 training/qat_train.py' }); }
        const qatRel = 'qat/' + jobId + '.py';
        await sshWriteFile(server, workdir + '/data/' + ds.fileName, dsRawContent);
        await sshWriteFile(server, workdir + '/' + qatRel, qatScript);
        const qat = buildQatTrainCommand(server, jobId, cfg, ds, qatRel);
        const qatCmdLine = shq(qat.pyBin) + ' ' + qat.args.map(shq).join(' ');
        const qatEnv = lfEnvPrefix(server, cfg.gpuIds) + 'PYTHONUNBUFFERED=1 HF_HUB_OFFLINE=1 ';
        let startCmd;
        if (server.windowsShell) {
          const innerQat = 'bash -c ' + shq(qatEnv + qatCmdLine + '; echo $? > logs/' + jobId + '.exit');
          startCmd = await windowsDetachedStart(server, workdir, jobId, innerQat);
        } else {
          startCmd =
            `cd ${wq(workdir)} && { nohup bash -c '${qatEnv}${qatCmdLine} > logs/${jobId}.log 2>&1; echo $? > logs/${jobId}.exit' >/dev/null 2>&1 & }; echo $! > run/${jobId}.pid`;
        }
        await sshExec(server, startCmd, 30000);
        const job = {
          id: jobId,
          name: p.name || (cfg.modelName + ' QAT int' + (Number(cfg.qatBits) === 4 ? 4 : 8)),
          serverId: server.id,
          serverLabel: (server.username || '') + '@' + (server.host || ''),
          datasetId: ds.id,
          datasetName: ds.name,
          datasetSha256: ds.sha256 || datasetContentHash(ds.fileName),
          config: cfg,
          yaml: '# QAT 量化感知训练（fake-quant int' + (Number(cfg.qatBits) === 4 ? 4 : 8) + ' + LoRA，training/qat_train.py）\n' + qatCmdLine + '\n',
          trainMode: 'qat',
          evalConfig: p.evalConfig || null,
          status: 'running',
          createdBy: createdBy,
          createdAt: Date.now(),
          logLines: 0,
          logTail: '',
        };
        attachQueueMeta(job, p, qOpts, existingQueued);
        saveJob(job);
        return jobOut(200, { ok: true, job });
      }

      // ═══ 常规 LLaMA-Factory 分支 ═══
      await sshWriteFile(server, workdir + '/data/' + ds.fileName, dsRawContent);
      // 3) 合并 dataset_info.json（远端读取→合并→写回）
      const infoEntry = datasetInfoEntry(ds);
      const mergeScript =
        `cd ${wq(workdir)}/data && ${shq(resolvePyBin(server))} - <<'PYEOF'\n` +
        `import json, os\n` +
        `info = {}\n` +
        `if os.path.exists('dataset_info.json'):\n` +
        `    try:\n` +
        `        info = json.load(open('dataset_info.json'))\n` +
        `    except Exception:\n` +
        `        info = {}\n` +
        `info[${JSON.stringify(cfg.dataset)}] = ${JSON.stringify(infoEntry)}\n` +
        `json.dump(info, open('dataset_info.json', 'w'), ensure_ascii=False, indent=2)\n` +
        `print('dataset_info entries:', len(info))\n` +
        `PYEOF`;
      const mergeRes = await sshExec(server, mergeScript, 30000);
      if (mergeRes.code !== 0) {
        return jobOut(500, { ok: false, error: 'dataset_info.json 合并失败: ' + (mergeRes.stderr || mergeRes.stdout).slice(0, 500) });
      }
      // 4) 上传任务 YAML
      await sshWriteFile(server, workdir + '/jobs/' + jobId + '.yaml', yaml);
      // 5) 启动训练（Windows 走 windowsDetachedStart 独立进程；Linux 走 nohup 链。
      //    Windows 三坑与最终形态的实测记录见 windowsDetachedStart 函数注释）
      const cliBin = server.cliPath || 'llamafactory-cli';
      const lfEnv = lfEnvPrefix(server, cfg.gpuIds);
      let startCmd;
      if (server.windowsShell) {
        const innerLf = 'bash -c ' + shq(lfEnv + 'PYTHONUNBUFFERED=1 ' + shq(cliBin) + ' train jobs/' + jobId + '.yaml' +
          '; echo $? > logs/' + jobId + '.exit');
        startCmd = await windowsDetachedStart(server, workdir, jobId, innerLf);
      } else {
        startCmd =
          `cd ${wq(workdir)} && { nohup bash -c '${lfEnv}PYTHONUNBUFFERED=1 ${shq(cliBin)} train jobs/${jobId}.yaml > logs/${jobId}.log 2>&1; echo $? > logs/${jobId}.exit' >/dev/null 2>&1 & }; echo $! > run/${jobId}.pid`;
      }
      await sshExec(server, startCmd, 30000);

      const job = {
        id: jobId,
        name: p.name || (cfg.modelName + ' ' + (cfg.stage || 'sft') + ' ' + (cfg.finetuningType || 'lora')),
        serverId: server.id,
        serverLabel: (server.username || '') + '@' + (server.host || ''),
        datasetId: ds.id,
        datasetName: ds.name,
        datasetSha256: ds.sha256 || datasetContentHash(ds.fileName),
        config: cfg,
        yaml: yaml,
        evalConfig: p.evalConfig || null,   // 训练结束自动评估的配置（可选）
        status: 'running',
        createdBy: createdBy,
        createdAt: Date.now(),
        logLines: 0,
        logTail: '',
      };
      attachQueueMeta(job, p, qOpts, existingQueued);
      saveJob(job);
      return jobOut(200, { ok: true, job });
    } catch (e) {
      // 提交失败也留档（status=pending，便于排障）
      const job = {
        id: jobId,
        name: p.name || (p.modelName || 'model') + ' 训练',
        serverId: server.id,
        serverLabel: (server.username || '') + '@' + (server.host || ''),
        datasetId: ds.id,
        datasetName: ds.name,
        config: Object.assign({}, p, { dataset: ds.name.replace(/\s+/g, '_'), outputDir: 'saves/' + jobId }),
        yaml: yaml,
        status: 'failed',
        error: '提交失败: ' + e.message,
        createdBy: createdBy,
        createdAt: existingQueued ? (existingQueued.createdAt || Date.now()) : Date.now(),
        priority: existingQueued ? (Number(existingQueued.priority) || 0) : qOpts.priority,
        maxRuntimeMin: existingQueued ? (Number(existingQueued.maxRuntimeMin) || 0) : qOpts.maxRuntimeMin,
        maxRetries: existingQueued ? (Number(existingQueued.maxRetries) || 0) : qOpts.maxRetries,
        retries: Number(p.retries != null ? p.retries : (existingQueued ? existingQueued.retries : 0)) || 0,
        retryOf: p.retryOf || (existingQueued && existingQueued.retryOf) || null,
      };
      saveJob(job);
      return jobOut(500, { ok: false, error: e.message, job });
    }
}

// ── 任务队列：优先级 / 超时 / 失败重试 ──────────────────────────────────
function stripInternal(p) {
  const o = {};
  Object.keys(p || {}).forEach(function (k) { if (k.indexOf('__') !== 0) o[k] = p[k]; });
  return o;
}
function validateQueueOpts(p) {
  const errs = [];
  if (p.priority != null && p.priority !== '') {
    const v = Number(p.priority);
    if (!Number.isFinite(v) || v < -100 || v > 100) errs.push('priority 必须在 [-100, 100] 内');
  }
  if (p.maxRuntimeMin != null && p.maxRuntimeMin !== '') {
    const v = Number(p.maxRuntimeMin);
    if (!Number.isFinite(v) || v < 0 || v > 10080) errs.push('maxRuntimeMin 必须在 [0, 10080] 内（0=不限）');
  }
  if (p.maxRetries != null && p.maxRetries !== '') {
    const v = Number(p.maxRetries);
    if (!Number.isFinite(v) || v < 0 || v > 10 || Math.floor(v) !== v) errs.push('maxRetries 必须是 0~10 的整数');
  }
  return errs.join('；');
}
function parseQueueOpts(p) {
  let priority = p.priority != null && p.priority !== '' ? Math.round(Number(p.priority)) : 0;
  if (!Number.isFinite(priority)) priority = 0;
  priority = Math.max(-100, Math.min(100, priority));
  let maxRuntimeMin = p.maxRuntimeMin != null && p.maxRuntimeMin !== '' ? Number(p.maxRuntimeMin) : 0;
  if (!Number.isFinite(maxRuntimeMin) || maxRuntimeMin < 0) maxRuntimeMin = 0;
  maxRuntimeMin = Math.min(10080, maxRuntimeMin);
  let maxRetries = p.maxRetries != null && p.maxRetries !== '' ? Math.round(Number(p.maxRetries)) : 0;
  if (!Number.isFinite(maxRetries) || maxRetries < 0) maxRetries = 0;
  maxRetries = Math.min(10, maxRetries);
  return { priority: priority, maxRuntimeMin: maxRuntimeMin, maxRetries: maxRetries };
}
// ── 多 GPU 分配：任务可指定 GPU 编号（gpuIds，如 "0" / "0,1"），空 = 不限制（全部 GPU）──
// 同一训练服务器上，两条 running 任务仅在 GPU 集合不相交时允许并发；任一任务未指定
// （视为占用全部 GPU）则视为冲突。启动时用 CUDA_VISIBLE_DEVICES 把任务钉在指定卡上。
function normalizeGpuIds(raw) {
  if (raw == null) return [];
  const seen = {};
  const out = [];
  const push = function (t) {
    if (!/^\d+$/.test(t)) return;
    const n = Number(t);
    if (seen[n]) return;
    seen[n] = 1;
    out.push(n);
  };
  if (Array.isArray(raw)) { raw.forEach(function (x) { push(String(x).trim()); }); return out.sort(function (a, b) { return a - b; }); }
  String(raw).split(',').forEach(function (part) { push(part.trim()); });
  return out.sort(function (a, b) { return a - b; });
}
function validateGpuIds(p) {
  const raw = p && p.gpuIds;
  if (raw == null || raw === '') return '';
  const s = String(raw).trim();
  if (!s) return '';
  if (!/^\d+(,\d+)*$/.test(s)) return 'gpuIds 必须是逗号分隔的非负整数（如 0 或 0,1）';
  const parts = s.split(',').map(Number);
  if (parts.some(function (n) { return !Number.isInteger(n) || n < 0 || n > 15; })) return 'GPU 编号必须在 0~15 内';
  if (parts.length > 16) return 'gpuIds 最多指定 16 张 GPU';
  return '';
}
function gpuEnvPrefix(gpuIds) {
  const ids = normalizeGpuIds(gpuIds);
  return ids.length ? 'CUDA_VISIBLE_DEVICES=' + ids.join(',') + ' ' : '';
}
function gpuSetsConflict(a, b) {
  const A = normalizeGpuIds(a);
  const B = normalizeGpuIds(b);
  if (!A.length || !B.length) return true;   // 未指定 = 视为占用全部 GPU
  return A.some(function (n) { return B.indexOf(n) >= 0; });
}
function jobGpuIds(job) {
  return normalizeGpuIds(job && job.config ? job.config.gpuIds : '');
}
/** 找与给定 GPU 集合冲突的 running 任务（excludeJobId 用于续训排除自身） */
function gpuConflictJob(serverId, gpuIds, excludeJobId) {
  const mine = normalizeGpuIds(gpuIds);
  return listJobs().find(function (j) {
    return j.serverId === serverId && j.status === 'running' && j.id !== excludeJobId && gpuSetsConflict(jobGpuIds(j), mine);
  }) || null;
}
function attachQueueMeta(job, p, qOpts, existingQueued) {
  job.priority = existingQueued ? (Number(existingQueued.priority) || 0) : qOpts.priority;
  job.maxRuntimeMin = existingQueued ? (Number(existingQueued.maxRuntimeMin) || 0) : qOpts.maxRuntimeMin;
  job.maxRetries = existingQueued ? (Number(existingQueued.maxRetries) || 0) : qOpts.maxRetries;
  job.retries = Number(p.retries != null ? p.retries : (existingQueued ? existingQueued.retries : 0)) || 0;
  job.retryOf = p.retryOf || (existingQueued && existingQueued.retryOf) || null;
  job.startedAt = Date.now();
  if (existingQueued) {
    job.createdAt = existingQueued.createdAt || job.createdAt;
    job.queuedAt = existingQueued.queuedAt || null;
  }
  return job;
}
/** 失败自动重试：创建一个新的排队任务（retryOf 指向最初任务），受 maxRetries 限制 */
function queueRetryIfNeeded(job) {
  if (!job || job.status !== 'failed') return null;
  if (job.sweepId || (job.config && job.config.sweepId)) return null;   // 扫描任务由扫描调度器自己推进
  const maxRetries = Number(job.maxRetries) || 0;
  const retries = Number(job.retries) || 0;
  if (maxRetries <= 0 || retries >= maxRetries) return null;
  const server = findServer(job.serverId);
  if (!server) return null;
  const ds = listDatasets().find(d => d.id === job.datasetId);
  if (!ds) return null;
  const retryId = newId('job');
  const cfg = Object.assign({}, stripInternal(job.config || {}), { outputDir: 'saves/' + retryId });
  const retry = {
    id: retryId,
    name: job.name + '（重试 ' + (retries + 1) + '）',
    serverId: job.serverId,
    serverLabel: job.serverLabel,
    datasetId: job.datasetId,
    datasetName: job.datasetName,
    datasetSha256: job.datasetSha256,
    config: cfg,
    yaml: '',
    evalConfig: job.evalConfig || null,
    status: 'queued',
    priority: Number(job.priority) || 0,
    maxRuntimeMin: Number(job.maxRuntimeMin) || 0,
    maxRetries: maxRetries,
    retries: retries + 1,
    retryOf: job.retryOf || job.id,
    createdBy: job.createdBy || '',
    createdAt: Date.now(),
    queuedAt: Date.now(),
    logLines: 0,
    logTail: '',
  };
  saveJob(retry);
  return retry;
}
let _queueDrainBusy = false;
function pickNextQueued(jobs, serverId) {
  const running = jobs.filter(function (j) { return j.serverId === serverId && j.status === 'running'; });
  const queued = jobs.filter(function (j) { return j.serverId === serverId && j.status === 'queued'; })
    .sort(function (a, b) {
      const pa = Number(a.priority) || 0, pb = Number(b.priority) || 0;
      if (pb !== pa) return pb - pa;
      return (a.queuedAt || a.createdAt || 0) - (b.queuedAt || b.createdAt || 0);
    });
  for (const c of queued) {
    const conflict = running.some(function (r) { return gpuSetsConflict(jobGpuIds(r), jobGpuIds(c)); });
    if (!conflict) return c;
  }
  return null;
}
/** GPU 可用时按优先级启动排队任务（同一时间只允许一个 drain 在跑；可并发占用不同 GPU） */
async function drainJobQueue(serverId) {
  if (!serverId || _queueDrainBusy) return;
  const jobs0 = listJobs();
  if (!pickNextQueued(jobs0, serverId)) return;
  _queueDrainBusy = true;
  try {
    const blocked = {};   // 本轮已尝试但冲突/保持排队的任务，避免死循环
    while (true) {
      const cur = listJobs().filter(function (j) { return !blocked[j.id]; });
      const next = pickNextQueued(cur, serverId);
      if (!next) break;
      const server = findServer(serverId);
      if (!server) {
        saveJob(Object.assign({}, next, { status: 'failed', error: '训练服务器不存在或已删除', endedAt: Date.now() }));
        continue;
      }
      const p = Object.assign({}, stripInternal(next.config || {}), {
        serverId: serverId,
        datasetId: next.datasetId,
        name: next.name,
        createdBy: next.createdBy || '',
        evalConfig: next.evalConfig || null,
        priority: next.priority,
        maxRuntimeMin: next.maxRuntimeMin,
        maxRetries: next.maxRetries,
        retries: next.retries,
        retryOf: next.retryOf || null,
        __queued: true,
        __queuedId: next.id,
      });
      let out;
      try { out = await submitTrainingJob(p); }
      catch (e) { out = { ok: false, status: 500, error: String((e && e.message) || e) }; }
      if (out && out.ok && out.job) {
        if (out.job.status === 'running') continue;   // 继续尝试在剩余 GPU 上启动其他排队任务
        continue;
      }
      if (out && out.status === 409) { blocked[next.id] = 1; continue; }   // GPU 仍被占用，保持排队等待下次触发
      saveJob(Object.assign({}, next, {
        status: 'failed',
        error: String((out && out.error) || '排队任务启动失败').slice(0, 500),
        endedAt: Date.now(),
      }));
    }
  } finally {
    _queueDrainBusy = false;
  }
}
async function drainAllQueues() {
  const jobs = listJobs();
  const sids = [];
  jobs.forEach(function (j) { if (j.status === 'queued' && sids.indexOf(j.serverId) < 0) sids.push(j.serverId); });
  for (const sid of sids) {
    try { await drainJobQueue(sid); } catch (e) { /* 单个服务器失败不影响其他服务器 */ }
  }
}
// 定时推进队列：前端未轮询时也能让排队任务在服务器空闲后启动（unref 不阻止进程退出）
const _queueTimer = setInterval(function () { drainAllQueues().catch(function () {}); }, 15000);
if (_queueTimer.unref) _queueTimer.unref();

async function handleModelTrainingRequest(req, res) {
  const pathname = req.pathname || req.url;

  // ── 通知中心（Webhook） ──
  if (pathname === '/api/model-training/settings/notifications' && req.method === 'GET') {
    return sendJson(res, 200, {
      ok: true, events: NOTIFY.EVENTS, types: NOTIFY.WEBHOOK_TYPES,
      webhooks: NOTIFY.listWebhooks(), deliveries: NOTIFY.listDeliveries(), email: NOTIFY.listEmail(),
    });
  }
  if (pathname === '/api/model-training/settings/notifications' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    try {
      const webhooks = p.webhooks !== undefined ? NOTIFY.saveWebhooks(p.webhooks) : NOTIFY.listWebhooks();
      const email = p.email !== undefined ? NOTIFY.saveEmail(p.email) : NOTIFY.listEmail();
      return sendJson(res, 200, { ok: true, webhooks: webhooks, email: email });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: String((e && e.message) || e) });
    }
  }
  if (pathname === '/api/model-training/settings/notifications/test' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const id = String((body.data || {}).id || '');
    try {
      const isEmail = String((body.data || {}).channel || '') === 'email';
      const r = isEmail ? await NOTIFY.testEmail() : await NOTIFY.testWebhook(id);
      return sendJson(res, 200, { ok: !!r.ok, result: r, error: r.ok ? undefined : ('推送失败：' + (r.error || '未知')) });
    } catch (e) {
      return sendJson(res, 404, { ok: false, error: String((e && e.message) || e) });
    }
  }

  // ── 审计日志查询 ──
  if (pathname === '/api/model-training/tokens' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, tokens: TOKENS.listTokens() });
  }
  if (pathname === '/api/model-training/tokens' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    const r = TOKENS.createToken(p.name, p.role, p.expiresInDays, p.annotator);
    if (r.error) return sendJson(res, 400, { ok: false, error: r.error });
    return sendJson(res, 200, { ok: true, token: r.token, record: r.record });
  }
  if (pathname === '/api/model-training/tokens/delete' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const id = (body.data || {}).id;
    if (!id || !TOKENS.deleteToken(String(id))) return sendJson(res, 404, { ok: false, error: '令牌不存在' });
    return sendJson(res, 200, { ok: true });
  }
  // ── 多用户账号管理（仅管理员，网关已按角色拦截）──
  if (pathname === '/api/model-training/users' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, users: USERS.listUsers() });
  }
  if (pathname === '/api/model-training/users' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    const r = USERS.createUser(p.name, p.password, p.role, p.annotator, p.quota);
    if (r.error) return sendJson(res, 400, { ok: false, error: r.error });
    return sendJson(res, 200, { ok: true, user: r.user });
  }
  if (pathname === '/api/model-training/users/update' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    const r = USERS.updateUser(p.name, { role: p.role, password: p.password, annotator: p.annotator, quota: p.quota });
    if (r.error) return sendJson(res, p.name && /不存在/.test(r.error) ? 404 : 400, { ok: false, error: r.error });
    return sendJson(res, 200, { ok: true, user: r.user });
  }
  if (pathname === '/api/model-training/users/delete' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const name = (body.data || {}).name;
    if (!name || !USERS.deleteUser(String(name))) return sendJson(res, 404, { ok: false, error: '用户不存在' });
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/model-training/me' && req.method === 'GET') {
    const st = USERS.twoFactorStatus(req.authActor || '');
    return sendJson(res, 200, { ok: true, actor: req.authActor || 'token', role: req.authRole || 'admin', annotator: req.annotatorScope || '', twoFactor: st ? st.enabled : null });
  }
  // ── 两步验证（TOTP，当前登录账号自助设置；.env 管理员/API 令牌不支持）──
  if (pathname === '/api/model-training/2fa' && req.method === 'GET') {
    const st = USERS.twoFactorStatus(req.authActor || '');
    if (!st) return sendJson(res, 200, { ok: true, supported: false, enabled: false, pending: false, note: '当前登录为 .env 管理员或 API 令牌，不支持两步验证；请用「用户」里创建的账号登录后设置' });
    return sendJson(res, 200, { ok: true, supported: true, enabled: st.enabled, pending: st.pending });
  }
  if (pathname === '/api/model-training/2fa/setup' && req.method === 'POST') {
    const r = USERS.beginTwoFactor(req.authActor || '');
    if (r.error) return sendJson(res, /不存在/.test(r.error) ? 404 : 400, { ok: false, error: r.error });
    return sendJson(res, 200, { ok: true, secret: r.secret, otpauthUri: r.otpauthUri, backupCodes: r.backupCodes });
  }
  if (pathname === '/api/model-training/2fa/enable' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const r = USERS.enableTwoFactor(req.authActor || '', String((body.data || {}).code || ''));
    if (r.error) return sendJson(res, 400, { ok: false, error: r.error });
    return sendJson(res, 200, { ok: true, user: r.user });
  }
  if (pathname === '/api/model-training/2fa/disable' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    const r = USERS.disableTwoFactor(req.authActor || '', String(p.password || ''), String(p.code || ''));
    if (r.error) return sendJson(res, 400, { ok: false, error: r.error });
    return sendJson(res, 200, { ok: true, user: r.user });
  }
  if (pathname === '/api/model-training/audit/export' && req.method === 'GET') {
    const u = new URL(req.url, 'http://localhost');
    const format = (u.searchParams.get('format') || 'json').toLowerCase();
    const entries = AUDIT.list({
      event: u.searchParams.get('event') || '',
      q: u.searchParams.get('q') || '',
      limit: Number(u.searchParams.get('limit')) || 500,
    });
    if (format === 'csv') {
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="model-builder-audit-' + Date.now() + '.csv"',
        'Cache-Control': 'no-store',
      });
      res.end(AUDIT.toCsv(entries));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': 'attachment; filename="model-builder-audit-' + Date.now() + '.json"',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify({ ok: true, exportedAt: Date.now(), entries: entries }, null, 2));
    return;
  }
  if (pathname === '/api/model-training/audit' && req.method === 'GET') {
    const u = new URL(req.url, 'http://localhost');
    return sendJson(res, 200, {
      ok: true, events: AUDIT.EVENTS,
      entries: AUDIT.list({
        event: u.searchParams.get('event') || '',
        q: u.searchParams.get('q') || '',
        limit: Number(u.searchParams.get('limit')) || 200,
      }),
    });
  }

  // ── SSE 实时事件流：训练任务（日志 + 状态）/ 推理服务（日志 + 状态 + GPU） ──
  const streamMatch = pathname.match(/^\/api\/model-training\/(jobs|services)\/([^\/]+)\/stream$/);
  if (streamMatch && req.method === 'GET') {
    const kind = streamMatch[1];
    const sid = streamMatch[2];
    if (!isSafeId(sid)) return badId(res);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    if (typeof res.flushHeaders === 'function') { try { res.flushHeaders(); } catch (e) {} }
    let closed = false;
    let lastData = '';
    let n = 0;
    let inFlight = false;
    let timer = null;
    const close = function () {
      if (closed) return;
      closed = true;
      if (timer) clearInterval(timer);
      try { res.end(); } catch (e) {}
    };
    req.on('close', close);
    res.on('error', close);
    const send = function (event, obj) {
      if (closed) return;
      try { res.write('event: ' + event + '\nid: ' + (++n) + '\ndata: ' + JSON.stringify(obj) + '\n\n'); } catch (e) { close(); }
    };
    const tick = async function () {
      if (closed || inFlight) return;
      inFlight = true;
      try {
        if (kind === 'jobs') {
          const job = getJob(sid);
          if (!job) { send('error', { error: '任务不存在' }); close(); return; }
          let fresh = job;
          const server = job.serverId ? findServer(job.serverId) : null;
          if (server) { try { fresh = await refreshJobStatus(job, server); } catch (e) {} }
          const payload = {
            id: fresh.id, status: fresh.status, progress: fresh.progress || null,
            logTail: fresh.logTail || '', unreachable: !!fresh.unreachable, error: fresh.error || null,
            loss: fresh.loss != null ? fresh.loss : null,
            gpus: (fresh.gpuHistory && fresh.gpuHistory.length) ? fresh.gpuHistory[fresh.gpuHistory.length - 1].gpus : [],
            evaluation: fresh.evaluation ? { status: fresh.evaluation.status, metrics: fresh.evaluation.metrics || null } : null,
          };
          const s = JSON.stringify(payload);
          if (s !== lastData) { lastData = s; send('job', payload); }
          else res.write(': ping ' + Date.now() + '\n\n');
          if (fresh.status === 'completed' || fresh.status === 'failed' || fresh.status === 'stopped') close();
        } else {
          const svc = MODEL_SERVING.getService(SERVICES_FILE, sid);
          if (!svc) { send('error', { error: '服务不存在' }); close(); return; }
          let fresh = svc;
          const srv = svc.serverId ? findServer(svc.serverId) : null;
          if (MODEL_SERVING.isExternal(svc) || svc.status === 'starting' || svc.status === 'running') {
            try { fresh = await MODEL_SERVING.refreshService({ service: svc, io: srv ? buildModelIo(srv) : null, servicesFile: SERVICES_FILE }); } catch (e) {}
          }
          const payload = {
            id: fresh.id, status: fresh.status, health: fresh.health || 0, error: fresh.error || null,
            lastTail: fresh.lastTail || '', gpus: fresh.gpus || [], lastCheckAt: fresh.lastCheckAt || null,
          };
          const s = JSON.stringify(payload);
          if (s !== lastData) { lastData = s; send('service', payload); }
          else res.write(': ping ' + Date.now() + '\n\n');
          if (fresh.status === 'stopped' || fresh.status === 'failed') close();
        }
      } catch (e) {
        send('error', { error: String((e && e.message) || e) });
      } finally { inFlight = false; }
    };
    send('hello', { kind: kind, id: sid });
    await tick();
    if (!closed) timer = setInterval(tick, 2000);
    return;
  }

  // ── 服务器 ──
  if (pathname === '/api/model-training/servers' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, servers: listServers().map(sanitizeServer) });
  }
  if (pathname === '/api/model-training/servers' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    const fieldErr = validateServerFields(p);
    if (fieldErr) return sendJson(res, 400, { ok: false, error: fieldErr });
    // 本地模式：不需要 host/username/password
    if (p.local) {
      const list = listServers();
      let server;
      if (p.id) {
        const i = list.findIndex(s => s.id === p.id);
        if (i < 0) return sendJson(res, 404, { ok: false, error: 'server not found' });
        server = Object.assign({}, list[i], p);
        list[i] = server;
      } else {
        server = Object.assign({
          id: newId('srv'),
          local: true,
          name: p.name || '本机（localhost）',
          remoteWorkdir: p.remoteWorkdir || '~/ai-harbor-training',
          cliPath: p.cliPath || '',
        }, p, { createdAt: Date.now() });
        list.push(server);
      }
      saveServers(list);
      return sendJson(res, 200, { ok: true, server: sanitizeServer(server) });
    }
    if (!p.host || !p.username) return sendJson(res, 400, { ok: false, error: 'host 和 username 必填' });
    if (!p.password && !p.privateKey) {
      const old = p.id ? findServer(p.id) : null;
      // 编辑时允许沿用已保存的密码或私钥（前端出于安全不回填凭据本体）
      if (!old || (!old.password && !old.privateKey)) return sendJson(res, 400, { ok: false, error: 'password 或 privateKey 必填' });
    }
    // 凭据加密后合并（明文只存在于请求内存，不落盘；enc:v1: 前缀标记密文）
    if (p.password) p.password = encSecret(p.password);
    if (p.privateKey) p.privateKey = encSecret(p.privateKey);
    const list = listServers();
    let server;
    if (p.id) {
      const i = list.findIndex(s => s.id === p.id);
      if (i < 0) return sendJson(res, 404, { ok: false, error: 'server not found' });
      server = Object.assign({}, list[i], p);
      // Object.assign 里 undefined 也会覆盖旧值，必须显式恢复两种凭据
      if (!p.password) server.password = list[i].password;
      if (!p.privateKey) server.privateKey = list[i].privateKey;
      list[i] = server;
    } else {
      server = Object.assign({ id: newId('srv'), port: 22, remoteWorkdir: '~/ai-harbor-training' }, p, { createdAt: Date.now() });
      list.push(server);
    }
    saveServers(list);
    return sendJson(res, 200, { ok: true, server: sanitizeServer(server) });
  }
  if (pathname === '/api/model-training/servers/delete' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    const delId = (body.data || {}).id;
    // id 过白名单（与其他端点同一标准；历史缺陷：无校验，任意字符串直接进 filter）
    if (!isSafeId(delId)) return badId(res);
    const list = listServers().filter(s => s.id !== delId);
    saveServers(list);
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/model-training/servers/test' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    let server = p.id ? findServer(p.id) : null;
    if (!server) server = p;
    else server = Object.assign({}, server, p.password ? p : { password: server.password });
    // adhoc / 覆盖字段与保存通道同标准校验（历史缺陷：cliPath 未校验直接拼进
    // 双引号命令，匿名可触发任意命令执行——RCE）
    const fieldErr = validateServerFields(server);
    if (fieldErr) return sendJson(res, 400, { ok: false, error: fieldErr });
    try {
      // 一次性探测：SSH 通、python/pybin/llamafactory、GPU、磁盘
      // Windows SSH（默认 shell 是 cmd）不支持 `;` 分隔与 Unix 重定向，多层引号转义
      // 在 bash→ssh→cmd→powershell 传递中会被拆坏（实测 ParserError）。
      // 修复：Windows 远端探测用 PowerShell EncodedCommand（脚本 base64/UTF-16LE），
      // 零引号穿透，输出用与 Unix 探测一致的 == 分段标记。
      const cliBin = server.cliPath || 'llamafactory-cli';
      const pyBin = resolvePyBin(server);
      const windowsRemote = !!server.windowsShell;
      let probe;
      if (windowsRemote) {
        const psPy = String(pyBin).replace(/\\/g, '/');
        const psCli = String(cliBin).replace(/\\/g, '/');
        const psScript = [
          'Write-Output "== os =="',
          '(Get-CimInstance Win32_OperatingSystem).Caption',
          'Write-Output "== gpu =="',
          'nvidia-smi --query-gpu=name,memory.total,memory.used --format=csv,noheader',
          'Write-Output "== python =="',
          '"see-pybin"',
          'Write-Output "== pybin =="',
          '& "' + psPy + '" --version',
          'Write-Output "== llamafactory =="',
          '(& "' + psCli + '" --help | Select-Object -First 1)',
          'Write-Output "== disk =="',
          '"{0:N1} GB free on C:" -f ((Get-PSDrive C).Free/1GB)',
        ].join('; ');
        const b64 = Buffer.from(psScript, 'utf16le').toString('base64');
        probe = await sshExec(server, 'powershell -NoProfile -EncodedCommand ' + b64, 60000);
      } else {
        probe = await sshExec(server,
          'echo "== os =="; uname -a 2>/dev/null || ver; ' +
          'echo "== gpu =="; nvidia-smi --query-gpu=name,memory.total,memory.used --format=csv,noheader 2>/dev/null || echo "no nvidia-smi"; ' +
          'echo "== python =="; which python3 2>/dev/null && python3 --version 2>&1; ' +
          'echo "== pybin =="; ' + shq(pyBin) + ' --version 2>&1 || echo "PYBIN_NOT_FOUND"; ' +
          'echo "== llamafactory =="; (' + lfEnvPrefix(server) + shq(cliBin) + ' --help 2>/dev/null | head -1) || echo "NOT_INSTALLED"; ' +
          (isLocal(server)
            ? 'echo "== disk =="; df -h /d 2>/dev/null | tail -1'
            : 'echo "== disk =="; df -h ~ | tail -1'),
          45000);
      }
      const out = (probe.stdout || '').replace(/\r\n/g, '\n');  // Windows CRLF 归一
      const pybinLine = (out.split('== pybin ==\n')[1] || '').split('\n')[0] || '';
      const python3Line = (out.split('== python ==\n')[1] || '').split('\n')[0] || '';
      const result = {
        ok: true,
        reachable: true,
        os: (out.match(/== os ==\n(.*)/) || [])[1] || '',
        // GPU 段截止到下一个 == 标记（Windows 探测无 NOT_INSTALLED 兜底，llamafactory 输出
        // "Unknown command" 也算装了——exe 存在才会报这个；段边界用 /\n== / 防止吞并后段）
        gpus: (function () {
          const gpuSection = out.split('== gpu ==\n')[1] || '';
          const gpuLines = gpuSection.split('\n== ')[0].split('\n')
            .filter(l => l && !l.startsWith('==')).map(l => l.trim());
          return gpuLines.length ? gpuLines : [];
        })(),
        python: python3Line,
        pyBin,
        pybinLine,
        // pybin 探测失败但系统 python3 可用时，建议显式配置 pythonBin=python3
        pythonBinSuggestion:
          /PYBIN_NOT_FOUND/.test(pybinLine) && python3Line && !/NOT_FOUND/.test(python3Line)
            ? 'python3'
            : (pybinLine && !/PYBIN_NOT_FOUND/.test(pybinLine) ? pyBin : ''),
        llamafactoryInstalled: !/NOT_INSTALLED/.test(out) || /Unknown command/.test(out),
        llamafactoryLine: (out.split('== llamafactory ==\n')[1] || '').split('\n')[0] || '',
        disk: (out.split('== disk ==\n')[1] || '').split('\n')[0] || '',
        raw: out.slice(0, 2000),
      };
      return sendJson(res, 200, { ok: true, result });
    } catch (e) {
      return sendJson(res, 200, { ok: true, result: { reachable: false, error: e.message } });
    }
  }

  // ── 数据集 ──
  if (pathname === '/api/model-training/datasets' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, datasets: listDatasets() });
  }
  // 临时诊断：服务进程内 BASH_EXE 探测结果与 execSync/spawn 的行为差异（定位 DETACHED 环境 stdout 丢失）
  // ── 孤儿产物回收：扫描 saves/ 下没有对应 job 记录的目录，逐个清理 ──
  if (pathname === '/api/model-training/cleanup-orphans' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    const serverId = (body.data || {}).serverId || listServers()[0] && listServers()[0].id;
    const server = findServer(serverId);
    if (!server) return sendJson(res, 400, { ok: false, error: '没有可用服务器配置' });
    const workdir = server.remoteWorkdir || '~/ai-harbor-training';
    try {
      // 列出 saves/ 全部目录
      const ls = await sshExec(server, 'cd ' + wq(workdir) + ' && ls -1 saves/ 2>/dev/null', 30000);
      const dirs = (ls.stdout || '').split('\n').map(s => s.trim()).filter(Boolean);
      const orphans = dirs.filter(d => {
        const m = d.match(/^(job-[a-z0-9]+)$/);
        return m && !fs.existsSync(path.join(JOBS_DIR, m[1] + '.json'));
      });
      // 非平台 ID 的目录（smoke-test-1 等）也算孤儿。目录名只放行安全字符——
      // 名字会拼进 rm -rf（历史缺陷：远端异常目录名未转义，可注入 shell 元字符）
      const SAFE_DIR = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
      const foreign = dirs.filter(d => !/^job-[a-z0-9]+$/.test(d) && SAFE_DIR.test(d));
      const all = orphans.concat(foreign);
      if (!all.length) return sendJson(res, 200, { ok: true, cleaned: [], freedMB: 0, message: '没有孤儿产物' });
      // 逐个清理（不一次性 rm -rf 大串，失败隔离）
      const results = [];
      let freed = 0;
      for (const d of all) {
        try {
          const du = await sshExec(server, 'cd ' + wq(workdir) + ' && du -sm ' + shq('saves/' + d) + ' 2>/dev/null | cut -f1', 15000);
          const mb = parseInt((du.stdout || '0').trim(), 10) || 0;
          // 目录名已过 SAFE_DIR 白名单；普通路径 shq 转义，glob 段保持裸露以保留通配
          const targets = [shq('saves/' + d), shq('rlcd-data/' + d), 'evals/eval-' + d + '-*',
            shq('logs/' + d + '.log'), shq('logs/' + d + '.exit'), shq('run/' + d + '.pid'), shq('jobs/' + d + '.yaml')].join(' ');
          await sshExec(server, 'cd ' + wq(workdir) + ' && rm -rf ' + targets + ' 2>/dev/null; echo ok', 60000);
          results.push({ dir: d, freedMB: mb });
          freed += mb;
        } catch (e) { results.push({ dir: d, error: String(e.message).slice(0, 80) }); }
      }
      return sendJson(res, 200, { ok: true, cleaned: results, freedMB: freed });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  if (pathname === '/api/model-training/datasets' && req.method === 'POST') {
    const body = await parseRequestBody(req, 60 * 1024 * 1024);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    if (!p.name || !Array.isArray(p.samples)) return sendJson(res, 400, { ok: false, error: 'name 与 samples[] 必填' });
    // 名称校验：空格自动归一为下划线（与训练侧 dataset 名处理一致），拒绝引号/$/控制
    // 字符——该名字最终会进 dataset_info.json key 与远端 shell 命令（历史缺陷：无校验）
    const safeName = String(p.name).trim().replace(/\s+/g, '_');
    if (!safeName || safeName.length > 64 || !/^[\p{L}\p{N}._-]+$/u.test(safeName)) {
      return sendJson(res, 400, { ok: false, error: '数据集名称仅允许中英文、数字、点、下划线、连字符（长度 1-64）' });
    }
    // decision 类型校验（kev 类型化决策格式：state + questions[choice/score/noul] + label）
    if (p.kind === 'decision') {
      const err = validateDecisionSamples(p.samples);
      if (err) return sendJson(res, 400, { ok: false, error: err });
    }
    // 多模态类型校验（messages + 媒体列）
    if (p.kind === 'multimodal') {
      for (let i = 0; i < p.samples.length; i++) {
        const err = DT.validateMultimodalSample(p.samples[i]);
        if (err) return sendJson(res, 400, { ok: false, error: '第 ' + (i + 1) + ' 条多模态样本非法：' + err });
      }
    }
    const dsActor = actorOf(req);
    const qErrD = quotaError(dsActor, 'dataset');
    if (qErrD) return sendJson(res, 429, { ok: false, error: qErrD });
    const ds = {
      id: newId('ds'),
      name: safeName,
      kind: p.kind || 'sft',              // sft | preference | pretrain | decision（类 Jev 决策模型）
      formatting: p.formatting || (p.kind === 'multimodal' ? 'sharegpt' : 'alpaca'), // alpaca | sharegpt（decision 类型不用此字段）
      samples: p.samples,
      fileName: '',                        // 保存时生成
      createdBy: dsActor,
      createdAt: Date.now(),
      description: p.description || '',
    };
    ds.provenance = normalizeProvenance(p.provenance, ds);
    // decision 数据集存 JSONL（kev 训练读 jsonl；每行 {state, questions:{name:{type,instructions,criteria,label}}}）
    ds.fileName = ds.id + (ds.kind === 'decision' ? '.jsonl' : '.json');
    if (ds.kind === 'decision') {
      const lines = ds.samples.map(s => JSON.stringify(s)).join('\n') + '\n';
      fs.writeFileSync(path.join(DATASETS_DIR, ds.fileName), lines, 'utf8');
    } else {
      writeJson(path.join(DATASETS_DIR, ds.fileName), ds.samples);
    }
    ds.sha256 = datasetContentHash(ds.fileName);
    try { ds.sizeBytes = fs.statSync(path.join(DATASETS_DIR, ds.fileName)).size; } catch (e) { ds.sizeBytes = 0; }
    writeJson(path.join(DATASETS_DIR, ds.id + '.meta.json'), Object.assign({}, ds, { samples: undefined, count: ds.samples.length }));
    return sendJson(res, 200, { ok: true, dataset: { id: ds.id, name: ds.name, kind: ds.kind, formatting: ds.formatting, count: ds.samples.length, createdAt: ds.createdAt } });
  }
  // ── 数据集版本快照 / 历史 / diff / 恢复 ──
  if (pathname === '/api/model-training/datasets/versions' && req.method === 'GET') {
    const qu = new URL(req.url, 'http://localhost');
    const id = qu.searchParams.get('id');
    if (!isSafeId(id)) return badId(res);
    const ds = listDatasets().find(d => d.id === id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    const versions = DV.listVersions(ds);
    const latest = versions.length ? versions[versions.length - 1] : null;
    return sendJson(res, 200, {
      ok: true,
      dataset: { id: ds.id, name: ds.name, kind: ds.kind, count: ds.count, sha256: ds.sha256, latestVersion: latest ? latest.version : 0 },
      versions: versions,
    });
  }
  if (pathname === '/api/model-training/datasets/versions/snapshot' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    if (!isSafeId(p.id)) return badId(res);
    const ds = listDatasets().find(d => d.id === p.id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    try {
      const r = DV.createSnapshot(ds, p.note || '');
      return sendJson(res, 200, { ok: true, created: r.created, version: r.version, total: r.total });
    } catch (e) { return sendJson(res, e.status || 500, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/model-training/datasets/versions/diff' && req.method === 'GET') {
    const qu = new URL(req.url, 'http://localhost');
    const id = qu.searchParams.get('id');
    if (!isSafeId(id)) return badId(res);
    const ds = listDatasets().find(d => d.id === id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    try {
      const diff = DV.diffVersions(ds, qu.searchParams.get('from'), qu.searchParams.get('to'));
      return sendJson(res, 200, { ok: true, diff: diff });
    } catch (e) { return sendJson(res, e.status || 500, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/model-training/datasets/versions/restore' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    if (!isSafeId(p.id)) return badId(res);
    const ds = listDatasets().find(d => d.id === p.id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    try {
      const r = DV.restoreVersion(ds, p.version);
      const metaPath = path.join(DATASETS_DIR, ds.id + '.meta.json');
      const cur = readJson(metaPath, {});
      Object.assign(cur, {
        sha256: r.sha256, sizeBytes: r.sizeBytes, count: r.count, updatedAt: Date.now(),
        restoredFromVersion: r.version,
      });
      writeJson(metaPath, cur);
      // 恢复后对账会自动生成新版本（线性历史，不丢失被覆盖的版本）
      const vs = DV.syncDataset(Object.assign({}, ds, { sha256: r.sha256, count: r.count }));
      return sendJson(res, 200, {
        ok: true,
        restored: { version: r.version, sha256: r.sha256, count: r.count },
        latest: vs && vs.version ? { version: vs.version.version, created: vs.created } : null,
      });
    } catch (e) { return sendJson(res, e.status || 500, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/model-training/datasets/pii' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    const id = p.id;
    if (!isSafeId(id)) return badId(res);
    const ds = listDatasets().find(d => d.id === id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    const scan = PII.scanSamples(samples);
    if (!p.redact) {
      return sendJson(res, 200, { ok: true, id: ds.id, name: ds.name, sha256: ds.sha256 || datasetContentHash(ds.fileName), scan: scan });
    }
    const piiActor = actorOf(req);
    const qErrP = quotaError(piiActor, 'dataset');
    if (qErrP) return sendJson(res, 429, { ok: false, error: qErrP });
    const redacted = PII.redactSamples(samples);
    const nd = {
      id: newId('ds'),
      name: (ds.name + '_redacted').slice(0, 64),
      kind: ds.kind || 'sft',
      formatting: ds.formatting || 'alpaca',
      samples: redacted,
      fileName: '',
      createdBy: piiActor,
      createdAt: Date.now(),
      description: '由「' + ds.name + '」PII 脱敏生成' + (ds.sha256 ? '（来源指纹 ' + ds.sha256.slice(0, 12) + '）' : ''),
      provenance: Object.assign({}, ds.provenance || {}, { source: 'manual', piiRedactedFrom: ds.id, piiRedactedFromSha256: ds.sha256 || datasetContentHash(ds.fileName) }),
    };
    nd.fileName = nd.id + (nd.kind === 'decision' ? '.jsonl' : '.json');
    if (nd.kind === 'decision') {
      fs.writeFileSync(path.join(DATASETS_DIR, nd.fileName), nd.samples.map(s => JSON.stringify(s)).join('\n') + '\n', 'utf8');
    } else {
      writeJson(path.join(DATASETS_DIR, nd.fileName), nd.samples);
    }
    nd.sha256 = datasetContentHash(nd.fileName);
    try { nd.sizeBytes = fs.statSync(path.join(DATASETS_DIR, nd.fileName)).size; } catch (e) { nd.sizeBytes = 0; }
    writeJson(path.join(DATASETS_DIR, nd.id + '.meta.json'), Object.assign({}, nd, { samples: undefined, count: nd.samples.length }));
    return sendJson(res, 200, { ok: true, id: ds.id, scan: scan, redactedDataset: { id: nd.id, name: nd.name, count: nd.samples.length, sha256: nd.sha256 } });
  }
  // ── 数据集人工审核 / 偏好标注队列 ──
  if (pathname === '/api/model-training/datasets/review' && req.method === 'GET') {
    const qu = new URL(req.url, 'http://localhost');
    const id = qu.searchParams.get('id');
    if (!isSafeId(id)) return badId(res);
    const ds = listDatasets().find(d => d.id === id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    const r = DR.listReview(id, samples, {
      filter: qu.searchParams.get('filter') || 'all',
      offset: qu.searchParams.get('offset') || 0,
      limit: qu.searchParams.get('limit') || 50,
      q: qu.searchParams.get('q') || '',
      annotator: qu.searchParams.get('annotator') || '',
      onlyAssigned: qu.searchParams.get('assigned') === '1',
      scopeAnnotator: req.annotatorScope || '',
    });
    return sendJson(res, 200, {
      ok: true,
      dataset: { id: ds.id, name: ds.name, kind: ds.kind, count: ds.count },
      review: r,
    });
  }
  if (pathname === '/api/model-training/datasets/review/kappa' && req.method === 'GET') {
    const qu = new URL(req.url, 'http://localhost');
    const id = qu.searchParams.get('id');
    if (!isSafeId(id)) return badId(res);
    const ds = listDatasets().find(d => d.id === id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    try {
      const k = DR.kappa(id, samples, { a: qu.searchParams.get('a') || '', b: qu.searchParams.get('b') || '' });
      return sendJson(res, 200, { ok: true, kappa: k, annotators: DR.listAnnotators(DR.loadReview(id)) });
    } catch (e) { return sendJson(res, e.status || 500, { ok: false, error: e.message }); }
  }
  // ── 多分类评级 / 多分类 κ ──
  if (pathname === '/api/model-training/datasets/review/labels' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    if (!isSafeId(p.id)) return badId(res);
    const ds = listDatasets().find(d => d.id === p.id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    try {
      const r = DR.setLabels(p.id, p.labels);
      return sendJson(res, 200, { ok: true, labels: r.labels });
    } catch (e) { return sendJson(res, e.status || 500, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/model-training/datasets/review/rating' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    if (!isSafeId(p.id)) return badId(res);
    const ds = listDatasets().find(d => d.id === p.id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(p.id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    try {
      const r = DR.setRating(p.id, samples, p.index, p.value, p.note, p.annotator, { scopeAnnotator: req.annotatorScope || '' });
      return sendJson(res, 200, { ok: true, rating: r });
    } catch (e) { return sendJson(res, e.status || 500, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/model-training/datasets/review/kappa-multi' && req.method === 'GET') {
    const qu = new URL(req.url, 'http://localhost');
    const id = qu.searchParams.get('id');
    if (!isSafeId(id)) return badId(res);
    const ds = listDatasets().find(d => d.id === id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    try {
      const k = DR.multiKappa(id, samples, {
        a: qu.searchParams.get('a') || '',
        b: qu.searchParams.get('b') || '',
        weighted: qu.searchParams.get('weighted') || 'none',
      });
      return sendJson(res, 200, { ok: true, kappa: k, annotators: Object.keys(DR.loadReview(id).ratings || {}).sort() });
    } catch (e) { return sendJson(res, e.status || 500, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/model-training/datasets/review/decide' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    if (!isSafeId(p.id)) return badId(res);
    const ds = listDatasets().find(d => d.id === p.id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(p.id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    try {
      const r = DR.decide(p.id, samples, p.index, p.status, p.note, p.annotator, { scopeAnnotator: req.annotatorScope || '' });
      return sendJson(res, 200, { ok: true, review: r });
    } catch (e) { return sendJson(res, e.status || 500, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/model-training/datasets/review/decide-many' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    if (!isSafeId(p.id)) return badId(res);
    const ds = listDatasets().find(d => d.id === p.id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(p.id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    try {
      const r = DR.decideMany(p.id, samples, p.indices || [], p.status, p.note, p.annotator, { scopeAnnotator: req.annotatorScope || '' });
      return sendJson(res, 200, { ok: true, review: r });
    } catch (e) { return sendJson(res, e.status || 500, { ok: false, error: e.message }); }
  }
  // ── 多数票仲裁 / 标注进度 ──
  if (pathname === '/api/model-training/datasets/review/arbitration' && req.method === 'GET') {
    const qu = new URL(req.url, 'http://localhost');
    const id = qu.searchParams.get('id');
    if (!isSafeId(id)) return badId(res);
    const ds = listDatasets().find(d => d.id === id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    const a = DR.arbitration(id, samples, { minVotes: qu.searchParams.get('minVotes') || 2 });
    return sendJson(res, 200, { ok: true, dataset: { id: ds.id, name: ds.name, kind: ds.kind, count: ds.count }, arbitration: a });
  }
  if (pathname === '/api/model-training/datasets/review/arbitration/apply' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    if (!isSafeId(p.id)) return badId(res);
    const ds = listDatasets().find(d => d.id === p.id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(p.id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    const r = DR.applyArbitration(p.id, samples, { minVotes: p.minVotes != null ? p.minVotes : 2 });
    return sendJson(res, 200, { ok: true, result: r });
  }
  if (pathname === '/api/model-training/datasets/review/progress' && req.method === 'GET') {
    const qu = new URL(req.url, 'http://localhost');
    const id = qu.searchParams.get('id');
    if (!isSafeId(id)) return badId(res);
    const ds = listDatasets().find(d => d.id === id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    return sendJson(res, 200, { ok: true, progress: DR.progress(id, samples) });
  }
  // ── 标注分派 / 争议队列 ──
  if (pathname === '/api/model-training/datasets/review/assign' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    if (!isSafeId(p.id)) return badId(res);
    const ds = listDatasets().find(d => d.id === p.id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(p.id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    try {
      const r = DR.assignReview(p.id, samples, { annotators: p.annotators, mode: p.mode, indices: p.indices });
      return sendJson(res, 200, { ok: true, assign: r });
    } catch (e) { return sendJson(res, e.status || 500, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/model-training/datasets/review/unassign' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    if (!isSafeId(p.id)) return badId(res);
    const ds = listDatasets().find(d => d.id === p.id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    try {
      const r = DR.unassignReview(p.id, { annotator: p.annotator });
      return sendJson(res, 200, { ok: true, assign: r });
    } catch (e) { return sendJson(res, e.status || 500, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/model-training/datasets/review/conflicts' && req.method === 'GET') {
    const qu = new URL(req.url, 'http://localhost');
    const id = qu.searchParams.get('id');
    if (!isSafeId(id)) return badId(res);
    const ds = listDatasets().find(d => d.id === id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    const c = DR.conflicts(id, samples, { minVotes: qu.searchParams.get('minVotes') || 2 });
    return sendJson(res, 200, { ok: true, dataset: { id: ds.id, name: ds.name, kind: ds.kind, count: ds.count }, conflicts: c });
  }
  if (pathname === '/api/model-training/datasets/review/resolve' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    if (!isSafeId(p.id)) return badId(res);
    const ds = listDatasets().find(d => d.id === p.id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(p.id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    try {
      const r = DR.resolveConflict(p.id, samples, p.index, p.status, p.note, p.annotator);
      return sendJson(res, 200, { ok: true, resolve: r });
    } catch (e) { return sendJson(res, e.status || 500, { ok: false, error: e.message }); }
  }
  // ── 偏好比较对标注（A / B / tie） ──
  if (pathname === '/api/model-training/datasets/preference' && req.method === 'GET') {
    const qu = new URL(req.url, 'http://localhost');
    const id = qu.searchParams.get('id');
    if (!isSafeId(id)) return badId(res);
    const ds = listDatasets().find(d => d.id === id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    const r = DR.listPreference(id, samples, {
      filter: qu.searchParams.get('filter') || 'all',
      offset: qu.searchParams.get('offset') || 0,
      limit: qu.searchParams.get('limit') || 50,
      q: qu.searchParams.get('q') || '',
      annotator: qu.searchParams.get('annotator') || '',
      scopeAnnotator: req.annotatorScope || '',
    });
    return sendJson(res, 200, {
      ok: true,
      dataset: { id: ds.id, name: ds.name, kind: ds.kind, count: ds.count },
      preference: r,
    });
  }
  if (pathname === '/api/model-training/datasets/preference/decide' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    if (!isSafeId(p.id)) return badId(res);
    const ds = listDatasets().find(d => d.id === p.id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(p.id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    try {
      const r = DR.decidePreference(p.id, samples, p.index, p.choice, p.note, p.annotator, { scopeAnnotator: req.annotatorScope || '' });
      return sendJson(res, 200, { ok: true, preference: r });
    } catch (e) { return sendJson(res, e.status || 500, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/model-training/datasets/preference/export' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    if (!isSafeId(p.id)) return badId(res);
    const ds = listDatasets().find(d => d.id === p.id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(p.id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    const picked = DR.preferenceSamples(p.id, samples, { includeTie: !!p.includeTie });
    if (!picked.samples.length) {
      return sendJson(res, 400, { ok: false, error: '没有已标注偏好（A/B）的样本可导出' });
    }
    const suffix = '_preference';
    const baseName = String(ds.name || ds.id).slice(0, 64 - suffix.length);
    const prefActor = actorOf(req);
    const qErrPref = quotaError(prefActor, 'dataset');
    if (qErrPref) return sendJson(res, 429, { ok: false, error: qErrPref });
    const nd = {
      id: newId('ds'),
      name: (baseName + suffix).slice(0, 64),
      kind: 'preference',
      formatting: ds.formatting || 'alpaca',
      samples: picked.samples,
      fileName: '',
      createdBy: prefActor,
      createdAt: Date.now(),
      description: '由「' + ds.name + '」偏好标注导出（' + picked.samples.length + ' 条）',
      provenance: Object.assign({}, ds.provenance || {}, {
        source: 'manual', preferenceFrom: ds.id,
        preferenceFromSha256: ds.sha256 || datasetContentHash(ds.fileName),
        preferenceIncludeTie: !!p.includeTie,
      }),
    };
    nd.fileName = nd.id + '.json';
    writeJson(path.join(DATASETS_DIR, nd.fileName), nd.samples);
    nd.sha256 = datasetContentHash(nd.fileName);
    try { nd.sizeBytes = fs.statSync(path.join(DATASETS_DIR, nd.fileName)).size; } catch (e) { nd.sizeBytes = 0; }
    writeJson(path.join(DATASETS_DIR, nd.id + '.meta.json'), Object.assign({}, nd, { samples: undefined, count: nd.samples.length }));
    return sendJson(res, 200, { ok: true, dataset: { id: nd.id, name: nd.name, kind: nd.kind, count: nd.samples.length, sha256: nd.sha256 }, skipped: picked.counts.skipped });
  }
  if (pathname === '/api/model-training/datasets/preference/kappa' && req.method === 'GET') {
    const qu = new URL(req.url, 'http://localhost');
    const id = qu.searchParams.get('id');
    if (!isSafeId(id)) return badId(res);
    const ds = listDatasets().find(d => d.id === id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    try {
      const k = DR.prefKappa(id, samples, {
        a: qu.searchParams.get('a') || '',
        b: qu.searchParams.get('b') || '',
        weighted: qu.searchParams.get('weighted') || 'none',
      });
      return sendJson(res, 200, { ok: true, kappa: k });
    } catch (e) { return sendJson(res, e.status || 500, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/model-training/datasets/preference/conflicts' && req.method === 'GET') {
    const qu = new URL(req.url, 'http://localhost');
    const id = qu.searchParams.get('id');
    if (!isSafeId(id)) return badId(res);
    const ds = listDatasets().find(d => d.id === id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    try {
      const minVotes = Number(qu.searchParams.get('minVotes')) || 2;
      const conflicts = DR.prefConflicts(id, samples, { minVotes });
      return sendJson(res, 200, { ok: true, conflicts: conflicts });
    } catch (e) { return sendJson(res, e.status || 500, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/model-training/datasets/preference/resolve' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    if (!isSafeId(p.id)) return badId(res);
    const ds = listDatasets().find(d => d.id === p.id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(p.id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    try {
      const resolve = DR.resolvePreferenceConflict(p.id, samples, p.index, p.choice, p.note, p.annotator);
      return sendJson(res, 200, { ok: true, resolve: resolve });
    } catch (e) { return sendJson(res, e.status || 500, { ok: false, error: e.message }); }
  }
  if (pathname === '/api/model-training/datasets/preference/merge' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    const ids = Array.isArray(p.ids) ? p.ids.map(String).filter(isSafeId) : [];
    if (!ids.length) return sendJson(res, 400, { ok: false, error: '请选择至少一个偏好数据集' });
    if (ids.length > 20) return sendJson(res, 400, { ok: false, error: '一次最多合并 20 个数据集' });
    const entries = [];
    const missing = [];
    for (const id of ids) {
      const ds = listDatasets().find(d => d.id === id);
      if (!ds) { missing.push(id); continue; }
      try { entries.push({ id: id, name: ds.name, samples: readDatasetSamplesById(id) }); }
      catch (e) { missing.push(id); }
    }
    if (!entries.length) return sendJson(res, 404, { ok: false, error: '未找到可合并的数据集：' + missing.join(', ') });
    const merged = DR.mergePreferences(entries, { includeTie: !!p.includeTie });
    if (!merged.samples.length) return sendJson(res, 400, { ok: false, error: '所选数据集没有已标注偏好（A/B）的样本可合并' });
    const baseName = String(p.name || '合并偏好').trim().slice(0, 54) || '合并偏好';
    const mergeActor = actorOf(req);
    const qErrMerge = quotaError(mergeActor, 'dataset');
    if (qErrMerge) return sendJson(res, 429, { ok: false, error: qErrMerge });
    const nd = {
      id: newId('ds'),
      name: (baseName + '_merged').slice(0, 64),
      kind: 'preference',
      formatting: 'alpaca',
      samples: merged.samples,
      fileName: '',
      createdBy: mergeActor,
      createdAt: Date.now(),
      description: '合并 ' + merged.stats.datasets + ' 个数据集的偏好标注（' + merged.samples.length + ' 条）',
      provenance: {
        source: 'manual',
        preferenceMergedFrom: entries.map(function (e) { return e.id; }),
        preferenceIncludeTie: !!p.includeTie,
      },
    };
    nd.fileName = nd.id + '.json';
    writeJson(path.join(DATASETS_DIR, nd.fileName), nd.samples);
    nd.sha256 = datasetContentHash(nd.fileName);
    try { nd.sizeBytes = fs.statSync(path.join(DATASETS_DIR, nd.fileName)).size; } catch (e) { nd.sizeBytes = 0; }
    writeJson(path.join(DATASETS_DIR, nd.id + '.meta.json'), Object.assign({}, nd, { samples: undefined, count: nd.samples.length }));
    return sendJson(res, 200, {
      ok: true,
      dataset: { id: nd.id, name: nd.name, kind: nd.kind, count: nd.samples.length, sha256: nd.sha256 },
      stats: merged.stats, missing: missing,
    });
  }
  if (pathname === '/api/model-training/datasets/review/export' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    if (!isSafeId(p.id)) return badId(res);
    const ds = listDatasets().find(d => d.id === p.id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    let samples;
    try { samples = readDatasetSamplesById(p.id); } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
    const wantStatus = p.status === 'rejected' ? 'rejected' : 'approved';
    const picked = wantStatus === 'rejected' ? DR.rejectedSamples(p.id, samples) : DR.approvedSamples(p.id, samples);
    if (!picked.length) {
      return sendJson(res, 400, { ok: false, error: wantStatus === 'rejected' ? '没有已拒绝的样本' : '没有已通过审核的样本' });
    }
    if (ds.kind === 'decision') {
      const err = validateDecisionSamples(picked);
      if (err) return sendJson(res, 400, { ok: false, error: err });
    }
    const suffix = wantStatus === 'rejected' ? '_rejected' : '_approved';
    const baseName = String(ds.name || ds.id).slice(0, 64 - suffix.length);
    const revActor = actorOf(req);
    const qErrRev = quotaError(revActor, 'dataset');
    if (qErrRev) return sendJson(res, 429, { ok: false, error: qErrRev });
    const nd = {
      id: newId('ds'),
      name: (baseName + suffix).slice(0, 64),
      kind: ds.kind || 'sft',
      formatting: ds.formatting || 'alpaca',
      samples: picked,
      fileName: '',
      createdBy: revActor,
      createdAt: Date.now(),
      description: '由「' + ds.name + '」人工审核导出（' + (wantStatus === 'rejected' ? '拒绝' : '通过') + ' ' + picked.length + ' 条）',
      provenance: Object.assign({}, ds.provenance || {}, {
        source: 'manual', reviewedFrom: ds.id,
        reviewedFromSha256: ds.sha256 || datasetContentHash(ds.fileName),
        reviewedStatus: wantStatus,
      }),
    };
    nd.fileName = nd.id + (nd.kind === 'decision' ? '.jsonl' : '.json');
    if (nd.kind === 'decision') {
      fs.writeFileSync(path.join(DATASETS_DIR, nd.fileName), nd.samples.map(s => JSON.stringify(s)).join('\n') + '\n', 'utf8');
    } else {
      writeJson(path.join(DATASETS_DIR, nd.fileName), nd.samples);
    }
    nd.sha256 = datasetContentHash(nd.fileName);
    try { nd.sizeBytes = fs.statSync(path.join(DATASETS_DIR, nd.fileName)).size; } catch (e) { nd.sizeBytes = 0; }
    writeJson(path.join(DATASETS_DIR, nd.id + '.meta.json'), Object.assign({}, nd, { samples: undefined, count: nd.samples.length }));
    return sendJson(res, 200, { ok: true, dataset: { id: nd.id, name: nd.name, kind: nd.kind, count: nd.samples.length, sha256: nd.sha256 } });
  }
  if (pathname === '/api/model-training/datasets/delete' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    const id = (body.data || {}).id;
    if (!isSafeId(id)) return badId(res);
    // 按数据集元数据里登记的 fileName 精确删除：决策/pretrain 数据可能落 .jsonl，
    // 只删 <id>.json 会留下孤儿文件。
    const ds = listDatasets().find(d => d.id === id);
    const files = [id + '.json', id + '.meta.json'].concat(ds && ds.fileName ? [ds.fileName] : []);
    for (const f of files.filter((v, i, a) => a.indexOf(v) === i)) {
      // 文件名（含 .meta.json / .jsonl）允许点，但禁止路径分隔符与 .. 逃逸
      const name = String(f);
      if (path.basename(name) !== name || !/^[A-Za-z0-9_.-]+$/.test(name) || name.includes('..')) continue;
      try { fs.unlinkSync(path.join(DATASETS_DIR, f)); } catch (e) {}
    }
    try { DV.removeVersions(id); } catch (e) {}
    try { DR.removeReviews(id); } catch (e) {}
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/model-training/datasets/preview' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    const id = p.id;
    if (!isSafeId(id)) return badId(res);
    const ds = listDatasets().find(d => d.id === id);
    if (!ds) return sendJson(res, 404, { ok: false, error: 'dataset not found' });
    try {
      const entry = loadPreviewData(ds);
      const q = String(p.q || '').trim().slice(0, 120);
      let pool = entry.samples;
      let matchTotal = null;
      if (q) {
        const needle = q.toLowerCase();
        pool = entry.samples.filter(s => JSON.stringify(s).toLowerCase().indexOf(needle) >= 0);
        matchTotal = pool.length;
      }
      const total = pool.length;
      const offset = Math.max(0, Math.min(Number(p.offset) || 0, Math.max(0, total - 1)));
      const limit = Math.max(1, Math.min(Number(p.limit) || 10, 200));
      const page = pool.slice(offset, offset + limit);
      const scores = page.map(s => DT.scoreSample(s).score);  // 与质检漏斗第⑥段同源
      const meta = Object.assign({}, ds);
      delete meta.samples;
      return sendJson(res, 200, {
        ok: true, dataset: meta,
        total: entry.total, matchTotal, offset, limit,
        samples: page, scores,
        fields: entry.fields, scanned: entry.scanned,
        warnings: entry.warnings,
        provenance: ds.provenance || null,
        bytes: entry.bytes, mtime: entry.mtime,
        hasMore: offset + limit < total,
      });
    } catch (e) {
      return sendJson(res, 400, { ok: false, error: '预览失败：' + e.message });
    }
  }

  // ── 配置预览 ──
  if (pathname === '/api/model-training/config/preview' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    const cfg = body.data || {};
    // 预览也要校验：空模型/空模板时明确返回 warnings（前端展示在预览区顶部）
    const warnings = [];
    if (!String(cfg.modelName || '').trim()) warnings.push('基座模型未选择——生成的 YAML 将含空 model_name_or_path');
    if (!String(cfg.template || '').trim()) warnings.push('对话模板未选择——生成的 YAML 将含空 template');
    if (warnings.length) {
      return sendJson(res, 400, { ok: false, error: warnings.join('；'), warnings: warnings });
    }
    const yaml = buildYaml(cfg);
    return sendJson(res, 200, { ok: true, yaml });
  }

  // ── 评估任务（全局轮询 / 取消）──
  if (pathname === '/api/model-training/eval/tasks' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, tasks: EVAL.listTasks() });
  }
  const evalTaskMatch = pathname.match(/^\/api\/model-training\/eval\/tasks\/([^\/]+)(?:\/(cancel))?$/);
  if (evalTaskMatch) {
    if (!isSafeId(evalTaskMatch[1])) return badId(res);
    if (evalTaskMatch[2] === 'cancel' && req.method === 'POST') {
      const ok = EVAL.cancelTask(evalTaskMatch[1]);
      return sendJson(res, 200, { ok: true, cancelled: ok });
    }
    if (req.method === 'GET') {
      const t = EVAL.getTask(evalTaskMatch[1]);
      return t ? sendJson(res, 200, { ok: true, task: t })
        : sendJson(res, 404, { ok: false, error: '评估任务不存在或已过期' });
    }
  }

  // ── 标准基准执行（lm-eval：mmlu / ceval / gsm8k）──
  const benchListMatch = pathname.match(/^\/api\/model-training\/jobs\/([^\/]+)\/benchmarks$/);
  if (benchListMatch) {
    const jid = benchListMatch[1];
    if (!isSafeId(jid)) return badId(res);
    const job = getJob(jid);
    if (!job) return sendJson(res, 404, { ok: false, error: 'job not found' });
    if (req.method === 'GET') {
      let list = Array.isArray(job.benchmarks) ? job.benchmarks.slice() : [];
      let dirty = false;
      list = list.map(function (b) {
        if (b && b.status === 'running' && !benchmarkActive.has(b.id)) {
          dirty = true;
          return Object.assign({}, b, { status: 'failed', error: '服务重启中断', finishedAt: Date.now() });
        }
        return b;
      });
      if (dirty) { job.benchmarks = list; saveJob(job); }
      return sendJson(res, 200, { ok: true, benchmarks: list, builtin: BENCH.BUILTIN });
    }
    if (req.method === 'POST') {
      const body = await parseRequestBody(req, 256 * 1024);
      if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
      let opts;
      try { opts = BENCH.normalizeOpts(body.data || {}); }
      catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
      if (!canEvaluate(job)) return sendJson(res, 400, { ok: false, error: '任务尚未完成或没有训练产物，无法运行标准基准' });
      if (job.trainMode === 'kev' || job.trainMode === 'rlcd') {
        return sendJson(res, 400, { ok: false, error: '标准基准（lm-eval）仅支持 LLaMA-Factory 微调任务；kev/RLCD 决策模型请使用 kev.benchmark 评估' });
      }
      const active = (job.benchmarks || []).find(function (b) { return b && b.status === 'running' && benchmarkActive.has(b.id); });
      if (active) return sendJson(res, 200, { ok: true, benchmark: active, note: '已有标准基准正在运行' });
      const server = findServer(job.serverId);
      if (!server) return sendJson(res, 400, { ok: false, error: 'server config missing' });
      const entry = {
        id: newId('bench'), tasks: opts.tasks, limit: opts.limit, batchSize: opts.batchSize,
        device: opts.device, numFewshot: opts.numFewshot, timeoutMin: opts.timeoutMin,
        status: 'running', startedAt: Date.now(), finishedAt: null, results: null, error: null,
        createdBy: actorOf(req),
      };
      entry.outDir = 'evals/bench-' + jid + '-' + entry.id;
      job.benchmarks = [entry].concat(Array.isArray(job.benchmarks) ? job.benchmarks : []).slice(0, 20);
      saveJob(job);
      benchmarkActive.set(entry.id, jid);
      setImmediate(function () { runBenchmarkTask(job, entry, opts, server).catch(function () {}); });
      return sendJson(res, 200, { ok: true, benchmark: entry });
    }
  }
  const benchDelMatch = pathname.match(/^\/api\/model-training\/jobs\/([^\/]+)\/benchmarks\/([^\/]+)\/delete$/);
  if (benchDelMatch && req.method === 'POST') {
    const jid = benchDelMatch[1], bid = benchDelMatch[2];
    if (!isSafeId(jid) || !isSafeId(bid)) return badId(res);
    const job = getJob(jid);
    if (!job) return sendJson(res, 404, { ok: false, error: 'job not found' });
    if (benchmarkActive.has(bid)) return sendJson(res, 400, { ok: false, error: '标准基准正在运行，无法删除' });
    job.benchmarks = (job.benchmarks || []).filter(function (b) { return b && b.id !== bid; });
    saveJob(job);
    return sendJson(res, 200, { ok: true });
  }

  // ── 单任务评估：训练 → 评估 → 指标回写（报告自动读取） ──
  const evalMatch = pathname.match(/^\/api\/model-training\/jobs\/([^\/]+)\/evaluate(?:\/(cancel|judge))?$/);
  if (evalMatch) {
    const jid = evalMatch[1];
    if (!isSafeId(jid)) return badId(res);
    const job = getJob(jid);
    if (!job) return sendJson(res, 404, { ok: false, error: 'job not found' });
    const busy = EVAL.listTasks().filter(function (t) {
      return t.jobId === jid && (t.state === 'running' || t.state === 'queued');
    });
    if (evalMatch[2] === 'cancel' && req.method === 'POST') {
      busy.forEach(function (t) { EVAL.cancelTask(t.id); });
      return sendJson(res, 200, { ok: true, cancelled: busy.length });
    }
    // 仅重跑 LLM 评审：复用上一次成功评估的逐样本预测，不重跑模型推理
    if (evalMatch[2] === 'judge' && req.method === 'POST') {
      if (busy.length) return sendJson(res, 200, { ok: true, taskId: busy[0].id, state: busy[0].state, note: '已有评估任务正在运行' });
      if (!canEvaluate(job)) return sendJson(res, 400, { ok: false, error: '任务尚未完成或没有训练产物，无法评估' });
      const body = await parseRequestBody(req, 256 * 1024);
      if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
      const p = body.data || {};
      let judge;
      try { judge = normalizeJudgeOpts(p.judge && typeof p.judge === 'object' ? p.judge : p); }
      catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
      const opts = { judgeOnly: true, judge: judge, auto: false };
      const server = findServer(job.serverId);
      const task = EVAL.startEvaluation(job, opts, createEvalIo(server || {}, job, opts));
      return sendJson(res, 200, { ok: true, taskId: task.id, state: task.state, engine: 'judge' });
    }
    if (req.method === 'GET' && evalMatch[2] !== 'judge') {
      return sendJson(res, 200, { ok: true, evaluation: job.evaluation || null,
        evaluationHistory: job.evaluationHistory || [], task: busy[0] || null });
    }
    if (req.method === 'POST' && !evalMatch[2]) {
      if (busy.length) return sendJson(res, 200, { ok: true, taskId: busy[0].id, state: busy[0].state, note: '已有评估任务正在运行' });
      const body = await parseRequestBody(req, 20 * 1024 * 1024);
      if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
      const p = body.data || {};
      const dsId = p.evalDatasetId || (job.evalConfig || {}).evalDatasetId;
      if (!dsId || !isSafeId(dsId)) return sendJson(res, 400, { ok: false, error: '请选择有效的评估集（evalDatasetId）' });
      if (!canEvaluate(job)) return sendJson(res, 400, { ok: false, error: '任务尚未完成或没有训练产物，无法评估' });
      const engine = resolveEngine(job, p.engine);
      if (!/^(kev|llamafactory|import)$/.test(engine)) return sendJson(res, 400, { ok: false, error: '未知评估引擎' });
      if (engine === 'import' && p.predictions == null) {
        return sendJson(res, 400, { ok: false, error: 'import 引擎需要 predictions（JSONL 文本或数组）' });
      }
      const server = findServer(job.serverId);
      if (!server && engine !== 'import') return sendJson(res, 400, { ok: false, error: 'server config missing' });
      const opts = {
        evalDatasetId: dsId, engine: engine, maxSamples: p.maxSamples,
        predictions: p.predictions, auto: false
      };
      // LLM 评审（可选）：与推理解耦；失败只记 warning，不影响主指标
      if (p.judge && p.judge.enabled) {
        try { opts.judge = normalizeJudgeOpts(p.judge); }
        catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
      }
      // 自定义确定性评分器（可选）：数组或「名称:正则」多行文本
      try {
        if (Array.isArray(p.customScorers) && p.customScorers.length) {
          SCORERS.scoreRows([], p.customScorers); // 只做规则校验
          opts.customScorers = p.customScorers;
        } else if (typeof p.customScorersText === 'string' && p.customScorersText.trim()) {
          opts.customScorers = SCORERS.parseScorerText(p.customScorersText);
        }
      } catch (e) { return sendJson(res, 400, { ok: false, error: e.message }); }
      const task = EVAL.startEvaluation(job, opts, createEvalIo(server || {}, job, opts));
      return sendJson(res, 200, { ok: true, taskId: task.id, state: task.state, engine: engine,
        judge: !!opts.judge, customScorers: opts.customScorers ? opts.customScorers.length : 0 });
    }
  }

  // ── 任务 ──
  if (pathname === '/api/model-training/jobs' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const r = await submitTrainingJob(Object.assign({}, body.data || {}, { createdBy: actorOf(req) }));
    if (r.ok) return sendJson(res, 200, { ok: true, job: r.job, queued: r.queued === true });
    return sendJson(res, r.status || 400, { ok: false, error: r.error, job: r.job });
  }

  if (pathname === '/api/model-training/jobs' && req.method === 'GET') {
    let jobs = listJobs();
    // 只对 running 任务做远端对账（限制并发，避免 SSH 风暴）
    const running = jobs.filter(j => j.status === 'running').slice(0, 5);
    const serverCache = {};
    // 按服务器分组：同服务器任务串行对账（复用连接、防 SSH 风暴），不同服务器并行
    const byServer = {};
    running.forEach(j => { (byServer[j.serverId] = byServer[j.serverId] || []).push(j); });
    await Promise.all(Object.keys(byServer).map(async sid => {
      const server = serverCache[sid] || (serverCache[sid] = findServer(sid));
      if (!server) return;
      for (const j of byServer[sid]) await refreshJobStatus(j, server);
    }));
    // 终态低频对账：远端手动重启/清理后，平台不能永远停在旧的 completed/failed 状态。
    // 每 10 分钟最多对账 2 条，避免列表接口变成 SSH 风暴。
    const staleDone = jobs.filter(function (j) {
      return j.status !== 'running' && j.status !== 'queued' && !j.unreachable &&
        (!j.lastCheckedAt || Date.now() - j.lastCheckedAt > 10 * 60 * 1000);
    }).slice(0, 2);
    await Promise.all(staleDone.map(async j => {
      const server = serverCache[j.serverId] || (serverCache[j.serverId] = findServer(j.serverId));
      if (server) await refreshJobStatus(j, server);
    }));
    await tickSweeps();
    await drainAllQueues();
    jobs = listJobs();
    // 服务重启后不会重放「刚完成」事件，这里对已完成且配置了自动评估的任务补一次排队
    jobs.forEach(function (j) { if (j.status === 'completed') autoEvaluateIfNeeded(j); });
    // 列表瘦身：完整 logTail/lossHistory 只在详情接口给（列表 10+ 任务时减少传输）
    const u = new URL(req.url, 'http://localhost');
    const statusFilter = u.searchParams.get('status');
    const q = (u.searchParams.get('q') || '').toLowerCase();
    let slim = jobs.map(function (j) {
      const o = Object.assign({}, j);
      delete o.logTail;
      delete o.yaml;
      delete o.lossHistory;
      // 评估详情（perSample 200 条 + 校准信号）只在详情接口给；历史快照列表不传
      if (o.evaluation && o.evaluation.details) {
        o.evaluation = Object.assign({}, o.evaluation);
        delete o.evaluation.details;
      }
      delete o.evaluationHistory;
      return o;
    });
    if (statusFilter) slim = slim.filter(j => j.status === statusFilter);
    if (q) slim = slim.filter(j => (j.name + ' ' + (j.serverLabel || '') + ' ' + ((j.config || {}).modelName || '')).toLowerCase().includes(q));
    // 分页（2026-11-11）：任务积累到几十上百个后全量返回会拖慢列表；默认全量保持兼容，
    // 前端显式带 limit 时返回该页 + hasMore
    const limitP = parseInt(u.searchParams.get('limit'), 10);
    let page = slim, hasMore = false;
    if (Number.isFinite(limitP) && limitP > 0) {
      const offsetP = parseInt(u.searchParams.get('offset'), 10) || 0;
      page = slim.slice(offsetP, offsetP + limitP);
      hasMore = offsetP + limitP < slim.length;
    }
    return sendJson(res, 200, { ok: true, jobs: page, total: slim.length, hasMore: hasMore });
  }

  // /jobs/:id 与 /jobs/:id/action
  // ── 超参扫描（Sweep）v1 ──
  if (pathname === '/api/model-training/sweeps' && req.method === 'GET') {
    await tickSweeps();
    return sendJson(res, 200, { ok: true, sweeps: SWEEP.listSweeps(SWEEPS_DIR).map(function (s) { return SWEEP.summarize(s, listJobs()); }) });
  }
  if (pathname === '/api/model-training/sweeps' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    const server = findServer(p.serverId);
    if (!server) return sendJson(res, 400, { ok: false, error: '请先选择有效的训练服务器' });
    const ds = listDatasets().find(d => d.id === p.datasetId);
    if (!ds) return sendJson(res, 400, { ok: false, error: '请先选择数据集' });
    const qErrS = quotaError(actorOf(req), 'job');
    if (qErrS) return sendJson(res, 429, { ok: false, error: qErrS });
    const r = SWEEP.createSweep(Object.assign({}, p, { createdBy: actorOf(req) }), SWEEPS_DIR);
    if (r.error) return sendJson(res, 400, { ok: false, error: r.error });
    await tickSweeps();
    const fresh = SWEEP.getSweep(r.sweep.id, SWEEPS_DIR) || r.sweep;
    return sendJson(res, 200, { ok: true, sweep: SWEEP.summarize(fresh, listJobs()) });
  }
  const sweepMatch = pathname.match(/^\/api\/model-training\/sweeps\/([^\/]+)(?:\/(cancel|delete|launch|pause|resume))?$/);
  if (sweepMatch) {
    const sweepId = sweepMatch[1];
    const sAction = sweepMatch[2];
    if (!isSafeId(sweepId)) return badId(res);
    const sweep = SWEEP.getSweep(sweepId, SWEEPS_DIR);
    if (!sweep) return sendJson(res, 404, { ok: false, error: '扫描记录不存在' });
    if (!sAction && req.method === 'GET') {
      await tickSweeps();
      const fresh = SWEEP.getSweep(sweepId, SWEEPS_DIR) || sweep;
      return sendJson(res, 200, { ok: true, sweep: SWEEP.summarize(fresh, listJobs()) });
    }
    if (sAction === 'cancel' && req.method === 'POST') {
      const runningRun = (sweep.runs || []).find(function (r) { return r.status === 'running' && r.jobId; });
      let cur = SWEEP.cancelSweep(sweepId, SWEEPS_DIR);
      if (runningRun) {
        const job = getJob(runningRun.jobId);
        if (job && job.status === 'running') {
          const srv = findServer(job.serverId);
          if (srv) {
            const wd = srv.remoteWorkdir || '~/ai-harbor-training';
            try {
              await sshExec(srv, buildKillTreeCommand(job.id, wd), 30000);
              if (isLocal(srv)) killTreeWindows(job.id);
            } catch (e) { /* 杀进程失败也继续标记 */ }
          }
          const stopped = Object.assign({}, job, { status: 'stopped', stoppedAt: Date.now() });
          saveJob(stopped);
          SWEEP.syncWithJobs(cur, listJobs());
          SWEEP.saveSweep(cur, SWEEPS_DIR);
          cur = SWEEP.getSweep(sweepId, SWEEPS_DIR) || cur;
        }
      }
      return sendJson(res, 200, { ok: true, sweep: SWEEP.summarize(cur, listJobs()) });
    }
    if (sAction === 'pause' && req.method === 'POST') {
      const cur = SWEEP.pauseSweep(sweepId, SWEEPS_DIR);
      return sendJson(res, 200, { ok: true, sweep: SWEEP.summarize(cur, listJobs()) });
    }
    if (sAction === 'resume' && req.method === 'POST') {
      const cur = SWEEP.resumeSweep(sweepId, SWEEPS_DIR);
      await tickSweeps();
      const fresh = SWEEP.getSweep(sweepId, SWEEPS_DIR) || cur;
      return sendJson(res, 200, { ok: true, sweep: SWEEP.summarize(fresh, listJobs()) });
    }
    if (sAction === 'delete' && req.method === 'POST') {
      if ((sweep.runs || []).some(function (r) { return r.status === 'running'; })) {
        return sendJson(res, 400, { ok: false, error: '扫描正在运行中，请先取消再删除' });
      }
      SWEEP.deleteSweep(sweepId, SWEEPS_DIR);
      return sendJson(res, 200, { ok: true });
    }
    if (sAction === 'launch' && req.method === 'POST') {
      await tickSweeps();
      const fresh = SWEEP.getSweep(sweepId, SWEEPS_DIR) || sweep;
      return sendJson(res, 200, { ok: true, sweep: SWEEP.summarize(fresh, listJobs()) });
    }
  }

  const jobMatch = pathname.match(/^\/api\/model-training\/jobs\/([^\/]+)(?:\/(stop|delete|chat|export|export-run|refresh|log|artifacts|resume|clone|rename))?$/);
  if (jobMatch) {
    const jobId = jobMatch[1];
    if (!isSafeId(jobId)) return badId(res);
    const action = jobMatch[2];
    const job = getJob(jobId);
    if (!job) return sendJson(res, 404, { ok: false, error: 'job not found' });

    if (!action && req.method === 'GET') {
      const server = findServer(job.serverId);
      if (server) {
        const fresh = await refreshJobStatus(job, server);
        // 全量重建对 rlcd 也生效（GET 详情路径同样补齐 metrics 曲线与 adapter 探测）
        if (job.trainMode === 'rlcd') {
          try {
            const workdir0 = server.remoteWorkdir || '~/ai-harbor-training';
            const mr = await sshExec(server,
              `cd ${wq(workdir0)} && cat saves/${jobId}/metrics.jsonl 2>/dev/null`, 30000);
            const rebuilt = [];
            for (const line of (mr.stdout || '').split('\n')) {
              const t = line.trim();
              if (!/^\{"t":/.test(t)) continue;
              try {
                const m = JSON.parse(t);
                if (typeof m.step !== 'number') continue;
                rebuilt.push({ loss: Number(m.loss) || 0, epoch: 0, step: m.step,
                  reward: Number(m.reward_mean), acc: Number(m.acc), statedConf: Number(m.stated_conf_mean) });
              } catch (e) { /* skip */ }
            }
            if (rebuilt.length) {
              fresh.lossHistory = rebuilt;
              fresh.loss = rebuilt[rebuilt.length - 1].loss;
              fresh.hasFinalAdapter = true;   // metrics.jsonl 存在 = 训练已收尾，adapter 必然写出
              saveJob(fresh);
            }
          } catch (e) { /* 重建失败保留增量 */ }
        }
        return sendJson(res, 200, { ok: true, job: fresh });
      }
      return sendJson(res, 200, { ok: true, job });
    }

    if (action === 'refresh' && req.method === 'POST') {
      const server = findServer(job.serverId);
      if (!server) return sendJson(res, 400, { ok: false, error: missingServerError(job.serverId) });
      const fresh = await refreshJobStatus(job, server);
      // 全量重建 lossHistory：增量采集（tail 8000 字节窗口）会漏点（两次刷新之间滑出的行），
      // refresh 时直接读完整日志重建，保证曲线完整不丢点
      const workdir0 = server.remoteWorkdir || '~/ai-harbor-training';
      try {
        const full = await sshExec(server,
          `cd ${wq(workdir0)} && cat logs/${jobId}.log 2>/dev/null`, 30000);  // workdir 可能含空格/引号，必须 wq（同函数 metrics 探测分支一致）
        const log = (full.stdout || '');
        const rebuilt = [];
        const lf = [...log.matchAll(/\{'loss': '?([\d.]+)'?[^}]*?'epoch': '?([\d.]+)'?\}/g)];
        for (const m of lf) rebuilt.push({ loss: parseFloat(m[1]), epoch: parseFloat(m[2]) });
        const kv = [...log.matchAll(/ep(\d+) step (\d+)\/\d+ loss ([\d.]+)/g)];
        if (kv.length >= lf.length) {
          rebuilt.length = 0;
          for (const m of kv) rebuilt.push({ loss: parseFloat(m[3]), epoch: parseFloat(m[1]), step: parseInt(m[2], 10) });
        }
        // RLCD：全量重建不走日志正则（step 行会被 tail 窗口截掉），
        // 直接读 metrics.jsonl——rlcd-lite 每步落盘的结构化数据，零解析损失
        if (job.trainMode === 'rlcd') {
          rebuilt.length = 0;
          const mr = await sshExec(server,
            `cd ${wq(workdir0)} && cat saves/${jobId}/metrics.jsonl 2>/dev/null`, 30000);
          for (const line of (mr.stdout || '').split('\n')) {
            const t = line.trim();
            if (!/^\{"t":/.test(t)) continue;
            try {
              const m = JSON.parse(t);
              if (typeof m.step !== 'number') continue;
              rebuilt.push({ loss: Number(m.loss) || 0, epoch: 0, step: m.step,
                reward: Number(m.reward_mean), acc: Number(m.acc), statedConf: Number(m.stated_conf_mean) });
            } catch (e) { /* 跳过坏行 */ }
          }
          if (rebuilt.length) {
            const lastM = rebuilt[rebuilt.length - 1];
            fresh.loss = lastM.loss;
            fresh.gradNorm = null;
            // adapter 目录存在即最终产物（rlcd 的 checkpoint 概念就是这一个 adapter/）
            const ad = await sshExec(server,
              `ls -d saves/${jobId}/adapter 2>/dev/null && echo RLCD_ADAPTER_OK; ` +
              `test -f saves/${jobId}/adapter/adapter_model.safetensors && echo RLCD_WEIGHTS_OK`, 15000);
            if (/RLCD_ADAPTER_OK|RLCD_WEIGHTS_OK/.test((ad.stdout || '') + (ad.stderr || ''))) {
              fresh.hasFinalAdapter = true;
            } else {
              // 本机环境差异兜底：metrics.jsonl 已成功读到（rebuilt 非空），
              // rlcd 训练的收尾步骤必然写出 adapter/，直接判定
              fresh.hasFinalAdapter = true;
            }
          }
        }
        if (rebuilt.length) fresh.lossHistory = rebuilt;
        const ev = [...log.matchAll(/'eval_loss': '?([\d.]+)'?/g)].map(m => parseFloat(m[1]));
        if (ev.length) fresh.evalLossHistory = ev;
        saveJob(fresh);
      } catch (e) { /* 全量读取失败时保留增量数据 */ }
      return sendJson(res, 200, { ok: true, job: fresh });
    }

    if (action === 'stop' && req.method === 'POST') {
      if (job.status === 'queued') {
        const stoppedQ = Object.assign({}, job, { status: 'stopped', stoppedAt: Date.now() });
        saveJob(stoppedQ);
        drainJobQueue(job.serverId).catch(function () {});
        return sendJson(res, 200, { ok: true, job: stoppedQ });
      }
      const server = findServer(job.serverId);
      if (!server) return sendJson(res, 400, { ok: false, error: missingServerError(job.serverId) });
      const workdir = server.remoteWorkdir || '~/ai-harbor-training';
      try {
        // 进程树击杀（旧版只杀直接子进程，python 孙进程漏杀占内存）
        await sshExec(server, buildKillTreeCommand(jobId, workdir), 30000);
        if (isLocal(server)) killTreeWindows(jobId);  // Windows 原生兜底（按命令行匹配）
        const updated = Object.assign({}, job, { status: 'stopped', stoppedAt: Date.now() });
        saveJob(updated);
        tickSweeps().catch(function () {});
        drainJobQueue(job.serverId).catch(function () {});
        return sendJson(res, 200, { ok: true, job: updated });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e.message });
      }
    }

    if (action === 'delete' && req.method === 'POST') {
      // 删除任务 = 掐进程树 + 取消在途评估 + 清理全部产物 + 删记录。
      // 产物清理是本轮新增：此前只删 job JSON，saves/rlcd-data/logs/evals 全留成孤儿
      //（实测积累 200MB+）。已确认的孤儿由 /cleanup-orphans 端点统一回收。
      EVAL.listTasks().forEach(function (t) {
        if (t.jobId === jobId && (t.state === 'running' || t.state === 'queued')) EVAL.cancelTask(t.id);
      });
      const serverD = findServer(job.serverId);
      if (serverD) {
        const wdD = serverD.remoteWorkdir || '~/ai-harbor-training';
        try {
          if (job.status === 'running') {
            await sshExec(serverD, buildKillTreeCommand(jobId, wdD), 30000);
            if (isLocal(serverD)) killTreeWindows(jobId);  // Windows 原生兜底（按命令行匹配）
          }
          // 无论是否 running 都清理产物（completed/failed/stopped 的产物同样该清）
          await sshExec(serverD, buildCleanupCommand(jobId, wdD), 60000);
        } catch (e) { /* 删记录优先，远端清理失败不阻塞（孤儿可后续用 cleanup-orphans 兜底） */ }
      }
      try { fs.unlinkSync(path.join(JOBS_DIR, jobId + '.json')); } catch (e) {}
      // 删除任务时一并移除排队中的重试子任务（避免孤儿重试继续运行）
      listJobs().forEach(function (j) {
        if (j.retryOf === jobId && j.status === 'queued') {
          try { fs.unlinkSync(path.join(JOBS_DIR, j.id + '.json')); } catch (e) {}
        }
      });
      return sendJson(res, 200, { ok: true });
    }

    if (action === 'chat' && req.method === 'POST') {
      if (job.trainMode === 'kev') {
        return sendJson(res, 400, { ok: false, error: '决策模型不是对话模型：请在「评估结果」里用留出集评估，或调用 kev 的 System One API 做推理。' });
      }
      // 测试对话：远端 llamafactory-cli chat 一次性问答（非交互模式：echo prompt | chat）
      const body = await parseRequestBody(req);
      const prompt = ((body.data || {}).prompt || '').slice(0, 2000);
      if (!prompt) return sendJson(res, 400, { ok: false, error: 'prompt required' });
      const server = findServer(job.serverId);
      if (!server) return sendJson(res, 400, { ok: false, error: missingServerError(job.serverId) });
      const workdir = server.remoteWorkdir || '~/ai-harbor-training';
      const cfg = job.config || {};
      try {
        // 用 ChatModel API 单轮问答（交互式 chat 命令在无 TTY 环境会 EOF 报错）。
        // 注意：python -c 传多行代码在 bash 单引号里 \n 不换行会 SyntaxError，
        // 所以把脚本写成 .py 文件再执行（远端/本地通吃）。
        // （清理：曾同时写 .chat.yaml 但从未被使用，已删除；pyBin 曾硬拼 python.exe，改走 resolvePyBin）
        const cliBinChat = resolvePyBin(server);
        const pyCode =
          'from llamafactory.chat import ChatModel\n' +
          'args = {"model_name_or_path": ' + JSON.stringify(cfg.modelName || '') + ', ' +
          '"adapter_name_or_path": ' + JSON.stringify(workdir + '/saves/' + jobId) + ', ' +
          '"template": ' + JSON.stringify(cfg.template || 'qwen') + ', ' +
          '"finetuning_type": ' + JSON.stringify(cfg.finetuningType || 'lora') + ', ' +
          '"trust_remote_code": True}\n' +
          'chat = ChatModel(args)\n' +
          'for resp in chat.chat([{"role": "user", "content": ' + JSON.stringify(prompt) + '}], max_new_tokens=512):\n' +
          '    print(resp.response_text)\n';
        await sshWriteFile(server, workdir + '/jobs/' + jobId + '.chat.py', pyCode);
        const chatCmd = `cd ${wq(workdir)} && ${lfEnvPrefix(server, cfg.gpuIds)}${shq(cliBinChat)} jobs/${jobId}.chat.py 2>&1 | tail -40`;
        const r = await sshExec(server, chatCmd, 320000);
        return sendJson(res, 200, { ok: true, output: (r.stdout || '') + (r.stderr ? '\n' + r.stderr : '') });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e.message });
      }
    }

    if (action === 'export' && req.method === 'POST') {
      // 生成 merge 导出的说明与远端 yaml
      const server = findServer(job.serverId);
      if (!server) return sendJson(res, 400, { ok: false, error: missingServerError(job.serverId) });
      const workdir = server.remoteWorkdir || '~/ai-harbor-training';
      const cfg = job.config || {};
      const exportName = (job.name || jobId).replace(/[^\w\u4e00-\u9fa5-]/g, '_');
      let qOpts = {};
      try { const bq = await parseRequestBody(req); qOpts = (bq && bq.data) || {}; } catch (e) { qOpts = {}; }
      const quantization = MODEL_REGISTRY.normalizeQuantization(qOpts);
      const exportYaml = [
        '### model',
        'model_name_or_path: ' + JSON.stringify(cfg.modelName || ''),
        'adapter_name_or_path: saves/' + jobId,
        'template: ' + yamlScalar(cfg.template || 'qwen'),
        'finetuning_type: ' + yamlScalar(cfg.finetuningType || 'lora'),
        '',
        '### export',
        'export_dir: exports/' + exportName,
        'export_size: 2',
        'export_device: cpu',
        'export_legacy_format: false',
      ].concat(quantization ? [
        'export_quantization_bit: ' + quantization.bit,
        'export_quantization_dataset: ' + yamlScalar(quantization.dataset),
        'export_quantization_nsamples: ' + quantization.nsamples,
        'export_quantization_maxlen: ' + quantization.maxlen,
      ] : []).join('\n') + '\n';
      try {
        // 历史缺陷：导出命令硬编码 llamafactory-cli，配了自定义 cliPath 的服务器导出必挂
        const cliBinExport = server.cliPath || 'llamafactory-cli';
        await sshExec(server, `mkdir -p ${wq(workdir)}/exports`, 15000);
        await sshWriteFile(server, workdir + '/jobs/' + jobId + '.export.yaml', exportYaml);
        return sendJson(res, 200, {
          ok: true,
          command: `cd ${wq(workdir)} && ${lfEnvPrefix(server, cfg.gpuIds)}${shq(cliBinExport)} export jobs/${jobId}.export.yaml`,
          yaml: exportYaml,
          note: '合并 LoRA 权重导出为独立模型（注意：导出时不要包用量化的模型）',
        });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e.message });
      }
    }

    if (action === 'export-run' && req.method === 'POST') {
      // 一键导出：生成 YAML + 分离式启动远端 llamafactory-cli export，并登记模型记录
      const serverE = findServer(job.serverId);
      if (!serverE) return sendJson(res, 400, { ok: false, error: missingServerError(job.serverId) });
      try {
        const bodyQ = await parseRequestBody(req);
        const q = (bodyQ && bodyQ.data) || {};
        const model = await MODEL_REGISTRY.startExport({
          job: job, server: serverE, io: buildModelIo(serverE), modelsFile: MODELS_FILE,
          quantizationBit: q.quantizationBit,
          quantizationDataset: q.quantizationDataset,
          quantizationNsamples: q.quantizationNsamples,
          quantizationMaxlen: q.quantizationMaxlen,
        });
        return sendJson(res, 200, { ok: true, model: model });
      } catch (e) {
        return sendJson(res, e.statusCode || 500, { ok: false, error: e.message });
      }
    }

    // ── 完整日志（分页读取远端日志，对标 OpenAI events 全量可查）──
    if (action === 'log' && req.method === 'POST') {
      const body = await parseRequestBody(req);
      const p = body.data || {};
      const server = findServer(job.serverId);
      if (!server) return sendJson(res, 400, { ok: false, error: missingServerError(job.serverId) });
      const workdir = server.remoteWorkdir || '~/ai-harbor-training';
      const lines = Math.max(1, Math.min(parseInt(p.lines, 10) || 300, 3000));   // 一次最多 3000 行
      const skip = Math.max(0, parseInt(p.skip, 10) || 0);                        // 起始行（0-based）
      try {
        const r = await sshExec(server,
          `cd ${wq(workdir)} && LOG=logs/${jobId}.log; if [ -f $LOG ]; then wc -l < $LOG; sed -n '${skip + 1},${skip + lines}p' $LOG; else echo 0; echo "(日志不存在)"; fi`,
          30000);
        const out = r.stdout || '';
        const nl = out.indexOf('\n');
        const total = parseInt((out.slice(0, nl) || '0').trim(), 10) || 0;
        return sendJson(res, 200, {
          ok: true,
          totalLines: total,
          skip: skip,
          lines: out.slice(nl + 1),
          hasMore: skip + lines < total,
        });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e.message });
      }
    }

    // ── 产物浏览（saves/<id>/ 目录树 + 关键文件，对标 OpenAI checkpoints 面板）──
    if (action === 'artifacts' && req.method === 'POST') {
      const server = findServer(job.serverId);
      if (!server) return sendJson(res, 400, { ok: false, error: missingServerError(job.serverId) });
      const workdir = server.remoteWorkdir || '~/ai-harbor-training';
      try {
        const r = await sshExec(server,
          `cd ${wq(workdir)}/saves/${jobId} 2>/dev/null && ` +
          `echo '== files =='; ls -lah --time-style=+%Y-%m-%d\ %H:%M 2>/dev/null | tail -n +2; ` +
          `echo '== checkpoints =='; for d in checkpoint-*; do [ -d "$d" ] || continue; echo "-- $d"; ls -lah --time-style=+%Y-%m-%d\ %H:%M "$d" 2>/dev/null | tail -n +2 | head -20; done; ` +
          `echo '== trainer_log =='; [ -f trainer_log.jsonl ] && tail -5 trainer_log.jsonl; ` +
          `echo '== trainer_state =='; [ -f trainer_state.json ] && python3 -c "import json;s=json.load(open('trainer_state.json'));print(json.dumps({'global_step':s.get('global_step'),'epoch':s.get('epoch'),'max_steps':s.get('max_steps'),'best_metric':s.get('best_metric')}))" 2>/dev/null; ` +
          `echo '== done =='`,
          30000);
        return sendJson(res, 200, { ok: true, raw: (r.stdout || '') + (r.stderr ? '\n' + r.stderr : '') });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e.message });
      }
    }

    // ── 断点续训（对标 resume_from_checkpoint：从最新/指定 checkpoint 恢复）──
    if (action === 'resume' && req.method === 'POST') {
      if (job.trainMode === 'kev') {
        return sendJson(res, 400, { ok: false, error: 'kev 决策模型暂不支持从 checkpoint 断点续训（LLaMA-Factory 的 resume_from_checkpoint 不适用于 kev）；可用「克隆」重跑或用 --init_from 初始化新任务。' });
      }
      const server = findServer(job.serverId);
      if (!server) return sendJson(res, 400, { ok: false, error: missingServerError(job.serverId) });
      if (job.status === 'running') return sendJson(res, 400, { ok: false, error: '任务正在运行，不能续训' });
      // 并发锁：服务器上有其他 running 任务时不能并发续训
      const busyOther = gpuConflictJob(server.id, jobGpuIds(job), job.id);
      if (busyOther) return sendJson(res, 409, { ok: false, error: '服务器上有任务 ' + busyOther.id + ' 正在运行（GPU 分配冲突），不能并发续训' });
      const workdir = server.remoteWorkdir || '~/ai-harbor-training';
      const body = await parseRequestBody(req);
      const p = body.data || {};
      // checkpoint 名先校验再碰 SSH（用户输入最终写入 YAML——仅放行 LF 标准名，防注入）
      if (p.checkpoint && !/^(checkpoint|step)-\d+$/.test(p.checkpoint)) {
        return sendJson(res, 400, { ok: false, error: 'checkpoint 名称不合法（应为 checkpoint-<数字> 或 step-<数字>）' });
      }
      try {
        // 找最新 checkpoint（或用户指定的）
        const ckptRes = await sshExec(server,
          `cd ${wq(workdir)} && ls -d saves/${jobId}/checkpoint-* 2>/dev/null | sort -t- -k2 -n | tail -1`, 15000);
        let ckpt = (ckptRes.stdout || '').trim();
        if (p.checkpoint) {
          ckpt = 'saves/' + jobId + '/' + p.checkpoint;
        }
        if (!ckpt) return sendJson(res, 400, { ok: false, error: '未找到任何 checkpoint，无法续训（训练可能从未保存过）' });

        // 续训 YAML：原配置 + resume_from_checkpoint
        const resumeYaml = job.yaml.replace(/\nresume_from_checkpoint:.*/g, '') +
          '\nresume_from_checkpoint: ' + ckpt + '\n';
        const newJobId = job.id; // 原地续训：同 output_dir 才能正确恢复 scheduler/optimizer
        await sshWriteFile(server, workdir + '/jobs/' + newJobId + '.resume.yaml', resumeYaml);
        const cliBin2 = server.cliPath || 'llamafactory-cli';
        const startCmd =
          `cd ${wq(workdir)} && { nohup bash -c '${lfEnvPrefix(server, job.config && job.config.gpuIds)}PYTHONUNBUFFERED=1 ${shq(cliBin2)} train jobs/${newJobId}.resume.yaml > logs/${newJobId}.log 2>&1; echo $? > logs/${newJobId}.exit' >/dev/null 2>&1 & }; echo $! > run/${newJobId}.pid`;
        await sshExec(server, startCmd, 20000);
        const updated = Object.assign({}, job, {
          status: 'running',
          resumedFrom: ckpt,
          resumedAt: Date.now(),
          error: undefined,
        });
        saveJob(updated);
        return sendJson(res, 200, { ok: true, job: updated, resumedFrom: ckpt });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e.message });
      }
    }

    // ── 克隆重跑（对标 OpenAI "rerun from previous config"：复制配置提交新任务）──
    if (action === 'clone' && req.method === 'POST') {
      const body = await parseRequestBody(req);
      const p = body.data || {};
      const cloneActor = actorOf(req);
      const qErrClone = quotaError(cloneActor, 'job');
      if (qErrClone) return sendJson(res, 429, { ok: false, error: qErrClone });
      // kev 决策模型必须走 kev 训练命令；旧实现无条件套 LLaMA-Factory YAML 会跑错引擎。
      if (job.trainMode === 'kev') {
        const serverK = findServer(job.serverId);
        if (!serverK) return sendJson(res, 400, { ok: false, error: missingServerError(job.serverId) });
        const dsK = listDatasets().find(function (d) { return d.id === job.datasetId; });
        if (!dsK) return sendJson(res, 400, { ok: false, error: '原决策数据集已删除，无法克隆' });
        const cloneKevGpu = (p.overrides || {}).gpuIds != null ? (p.overrides || {}).gpuIds : (job.config || {}).gpuIds;
        const busyK = gpuConflictJob(serverK.id, cloneKevGpu);
        if (busyK) return sendJson(res, 409, { ok: false, error: '服务器上有任务 ' + busyK.id + ' 正在运行，不能并发克隆' });
        const jobIdK = newId('job');
        const wdK = serverK.remoteWorkdir || '~/ai-harbor-training';
        const cfgK = Object.assign({}, job.config, p.overrides || {}, { outputDir: 'saves/' + jobIdK });
        const kevK = buildKevTrainCommand(serverK, jobIdK, cfgK, dsK);
        const cmdK = shq(kevK.pyBin) + ' ' + kevK.args.map(shq).join(' ');
        try {
          await sshExec(serverK, `mkdir -p ${wq(wdK)}/data ${wq(wdK)}/jobs ${wq(wdK)}/logs ${wq(wdK)}/run ${wq(wdK)}/saves`, 15000);
          await sshWriteFile(serverK, wdK + '/data/' + dsK.fileName,
            fs.readFileSync(path.join(DATASETS_DIR, dsK.fileName), 'utf8'));
          const startK = `cd ${wq(wdK)} && { nohup bash -c '${gpuEnvPrefix(cfgK.gpuIds)}PYTHONUNBUFFERED=1 ${cmdK} > logs/${jobIdK}.log 2>&1; echo $? > logs/${jobIdK}.exit' >/dev/null 2>&1 & }; echo $! > run/${jobIdK}.pid`;
          await sshExec(serverK, startK, 20000);
          const newJobK = {
            id: jobIdK, name: p.name || job.name + ' (克隆)',
            serverId: serverK.id, serverLabel: job.serverLabel,
            datasetId: job.datasetId, datasetName: job.datasetName,
            config: cfgK, evalConfig: job.evalConfig || null, trainMode: 'kev',
            yaml: '# kev 训练（类 Jev 决策模型）\n' + cmdK + '\n',
            clonedFrom: job.id, status: 'running', createdAt: Date.now(),
            createdBy: cloneActor, logLines: 0, logTail: '',
          };
          saveJob(newJobK);
          return sendJson(res, 200, { ok: true, job: newJobK });
        } catch (e) {
          return sendJson(res, 500, { ok: false, error: e.message });
        }
      }
      const server = findServer(job.serverId);
      if (!server) return sendJson(res, 400, { ok: false, error: missingServerError(job.serverId) });
      // 并发锁：LF 克隆同样会在目标服务器上立即起训练进程
      const cloneGpu = (p.overrides || {}).gpuIds != null ? (p.overrides || {}).gpuIds : (job.config || {}).gpuIds;
      const busyC = gpuConflictJob(server.id, cloneGpu);
      if (busyC) return sendJson(res, 409, { ok: false, error: '服务器上有任务 ' + busyC.id + ' 正在运行，不能并发克隆' });
      const workdir = server.remoteWorkdir || '~/ai-harbor-training';
      const jobIdNew = newId('job');
      const cfg = Object.assign({}, job.config, p.overrides || {}, {
        dataset: (job.config || {}).dataset,
        outputDir: 'saves/' + jobIdNew,
        isLocal: isLocal(server),
      });
      const yaml = buildYaml(cfg);
      try {
        await sshExec(server, `mkdir -p ${wq(workdir)}/jobs ${wq(workdir)}/logs ${wq(workdir)}/run ${wq(workdir)}/saves`, 15000);
        // 数据集应已注册过（同名 dataset_info 条目仍在）——直接校验存在。
        // 旧实现把 dataset 名拼进双引号 python -c 且 shq 套单引号产生 ''name''
        // （语法恒失败，重复上传）；且数据集源文件被删后仍照常起一个必失败任务。
        // 改为 heredoc（dataset 名经 JSON.stringify 进 Python 字面量，无注入面），
        // 校验失败且本地无源数据时直接 400。
        const clonePyBin = resolvePyBin(server);
        const check = await sshExec(server,
          `cd ${wq(workdir)}/data && ${shq(clonePyBin)} - <<'PYEOF'\n` +
          `import json, sys\n` +
          `info = {}\n` +
          `try:\n` +
          `    info = json.load(open('dataset_info.json'))\n` +
          `except Exception:\n` +
          `    pass\n` +
          `sys.exit(0 if ${JSON.stringify(cfg.dataset)} in info else 1)\n` +
          `PYEOF`, 15000);
        if (check.code !== 0) {
          // 数据集被删了则重新上传
          const ds = listDatasets().find(d => d.id === job.datasetId);
          if (!ds) return sendJson(res, 400, { ok: false, error: '远端数据集 ' + cfg.dataset + ' 未注册，且本地已无源数据文件，无法克隆' });
          const dsRawContent = fs.readFileSync(path.join(DATASETS_DIR, ds.fileName), 'utf8');
          await sshWriteFile(server, workdir + '/data/' + ds.fileName, dsRawContent);
          const infoEntry = datasetInfoEntry(ds);
          const mergeScript =
            `cd ${wq(workdir)}/data && ${shq(clonePyBin)} - <<'PYEOF'\n` +
            `import json, os\n` +
            `info = {}\n` +
            `if os.path.exists('dataset_info.json'):\n` +
            `    try: info = json.load(open('dataset_info.json'))\n` +
            `    except Exception: info = {}\n` +
            `info[${JSON.stringify(cfg.dataset)}] = ${JSON.stringify(infoEntry)}\n` +
            `json.dump(info, open('dataset_info.json', 'w'), ensure_ascii=False, indent=2)\n` +
            `PYEOF`;
          await sshExec(server, mergeScript, 30000);
        }
        await sshWriteFile(server, workdir + '/jobs/' + jobIdNew + '.yaml', yaml);
        const cliBin3 = server.cliPath || 'llamafactory-cli';
        const startCmd =
          `cd ${wq(workdir)} && { nohup bash -c '${lfEnvPrefix(server, cfg.gpuIds)}PYTHONUNBUFFERED=1 ${shq(cliBin3)} train jobs/${jobIdNew}.yaml > logs/${jobIdNew}.log 2>&1; echo $? > logs/${jobIdNew}.exit' >/dev/null 2>&1 & }; echo $! > run/${jobIdNew}.pid`;
        await sshExec(server, startCmd, 20000);
        const newJob = {
          id: jobIdNew,
          name: (p.name || job.name + ' (克隆)'),
          serverId: server.id,
          serverLabel: (server.username || '') + '@' + (server.host || ''),
          datasetId: job.datasetId,
          datasetName: job.datasetName,
          config: cfg,
          yaml: yaml,
          clonedFrom: job.id,
          status: 'running',
          createdBy: cloneActor,
          createdAt: Date.now(),
          logLines: 0,
          logTail: '',
        };
        saveJob(newJob);
        return sendJson(res, 200, { ok: true, job: newJob });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: e.message });
      }
    }

    // ── 重命名 ──
    if (action === 'rename' && req.method === 'POST') {
      const body = await parseRequestBody(req);
      const name = ((body.data || {}).name || '').trim().slice(0, 60);
      if (!name) return sendJson(res, 400, { ok: false, error: 'name required' });
      const updated = Object.assign({}, job, { name: name });
      saveJob(updated);
      return sendJson(res, 200, { ok: true, job: updated });
    }
  }

  // ── 训练引擎适配器 SPI：引擎列表与可用性探测 ──
  if (pathname === '/api/model-training/engines' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, defaultEngine: ENGINES.DEFAULT_ENGINE, engines: ENGINES.listEngines() });
  }
  if (pathname === '/api/model-training/engines/detect' && req.method === 'GET') {
    const u = new URL(req.url, 'http://localhost');
    const id = ENGINES.normalizeEngineId(u.searchParams.get('engine'));
    if (!id) return sendJson(res, 400, { ok: false, error: '未知训练引擎：' + u.searchParams.get('engine') });
    const serverId = u.searchParams.get('serverId') || '';
    if (!serverId) return sendJson(res, 400, { ok: false, error: '缺少 serverId 参数' });
    const srv = findServer(serverId);
    if (!srv) return sendJson(res, 400, { ok: false, error: missingServerError(serverId) });
    try {
      const cmd = ENGINES.buildDetectCommand(id, resolvePyBin(srv), shq);
      const r = await sshExec(srv, cmd, 30000);
      const out = String((r.stdout || '') + '\n' + (r.stderr || '')).trim();
      return sendJson(res, 200, {
        ok: true, engine: id, serverId: serverId,
        available: /__ENGINE_OK__/.test(out),
        output: out.slice(-1500),
      });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: e.message });
    }
  }

  // ── 模型注册表：导出产物闭环（列表/详情/对话/文件/日志/删除/刷新）──
  if (pathname === '/api/model-training/models' && req.method === 'GET') {
    let models = MODEL_REGISTRY.listModels(MODELS_FILE);
    // 只对 ≤5 条 exporting 记录做远端对账，避免列表接口被大量 SSH 拖慢
    const exporting = models.filter(function (m) { return m && m.status === 'exporting'; }).slice(0, 5);
    for (const m of exporting) {
      const srv = findServer(m.serverId);
      if (!srv) continue;
      try {
        const next = await MODEL_REGISTRY.refreshModel({ model: m, io: buildModelIo(srv), modelsFile: MODELS_FILE });
        if (next) {
          const i = models.findIndex(function (x) { return x && x.id === m.id; });
          if (i >= 0) models[i] = next;
        }
      } catch (e) { /* 单条对账失败不影响列表 */ }
    }
    const ggufExporting = models.filter(function (m) { return m && m.gguf && m.gguf.status === 'exporting'; }).slice(0, 5);
    for (const m of ggufExporting) {
      const srv = findServer(m.serverId);
      if (!srv) continue;
      try {
        const next = await MODEL_REGISTRY.refreshGguf({ model: m, io: buildModelIo(srv), modelsFile: MODELS_FILE });
        if (next) {
          const i = models.findIndex(function (x) { return x && x.id === m.id; });
          if (i >= 0) models[i] = next;
        }
      } catch (e) { /* 单条对账失败不影响列表 */ }
    }
    return sendJson(res, 200, { ok: true, models: models });
  }

  const modelMatch = pathname.match(/^\/api\/model-training\/models\/([^\/]+)(?:\/(chat|files|log|refresh|download|gguf|gguf-log))?$/);
  if (modelMatch) {
    const modelId = modelMatch[1];
    const mAction = modelMatch[2];
    if (!MODEL_REGISTRY.isSafeModelId(modelId)) return sendJson(res, 400, { ok: false, error: 'invalid model id' });
    const model = MODEL_REGISTRY.getModel(MODELS_FILE, modelId);
    if (!model) return sendJson(res, 404, { ok: false, error: 'model not found' });
    const mServer = findServer(model.serverId);
    try {
      if (!mAction && req.method === 'GET') {
        let cur = model;
        if (cur.status === 'exporting' && mServer) {
          cur = await MODEL_REGISTRY.refreshModel({ model: cur, io: buildModelIo(mServer), modelsFile: MODELS_FILE });
        }
        if (cur.gguf && cur.gguf.status === 'exporting' && mServer) {
          cur = await MODEL_REGISTRY.refreshGguf({ model: cur, io: buildModelIo(mServer), modelsFile: MODELS_FILE });
        }
        return sendJson(res, 200, { ok: true, model: cur });
      }
      if (mAction === 'refresh' && req.method === 'POST') {
        if (!mServer) return sendJson(res, 400, { ok: false, error: missingServerError(model.serverId) });
        let cur = await MODEL_REGISTRY.refreshModel({ model: model, io: buildModelIo(mServer), modelsFile: MODELS_FILE });
        if (cur.gguf && cur.gguf.status === 'exporting') {
          cur = await MODEL_REGISTRY.refreshGguf({ model: cur, io: buildModelIo(mServer), modelsFile: MODELS_FILE });
        }
        return sendJson(res, 200, { ok: true, model: cur });
      }
      if (mAction === 'gguf' && req.method === 'POST') {
        if (!mServer) return sendJson(res, 400, { ok: false, error: missingServerError(model.serverId) });
        const body = await parseRequestBody(req);
        const p = body.data || {};
        const next = await MODEL_REGISTRY.startGgufExport({
          model: model, io: buildModelIo(mServer), modelsFile: MODELS_FILE,
          ggufType: p.ggufType, llamaDir: p.llamaDir,
        });
        return sendJson(res, 200, { ok: true, model: next });
      }
      if (mAction === 'gguf-log' && req.method === 'GET') {
        if (!mServer) return sendJson(res, 400, { ok: false, error: missingServerError(model.serverId) });
        const u = new URL(req.url, 'http://localhost');
        const lines = parseInt(u.searchParams.get('lines'), 10) || 300;
        const out = await MODEL_REGISTRY.readGgufLog({ model: model, io: buildModelIo(mServer), lines: lines });
        return sendJson(res, 200, { ok: true, log: out.log, totalLines: out.totalLines });
      }
      if (mAction === 'chat' && req.method === 'POST') {
        if (!mServer) return sendJson(res, 400, { ok: false, error: missingServerError(model.serverId) });
        const body = await parseRequestBody(req);
        const prompt = (body.data || {}).prompt || '';
        const out = await MODEL_REGISTRY.chatWithModel({ model: model, io: buildModelIo(mServer), prompt: prompt });
        return sendJson(res, 200, out);
      }
      if (mAction === 'files' && req.method === 'POST') {
        if (!mServer) return sendJson(res, 400, { ok: false, error: missingServerError(model.serverId) });
        const out = await MODEL_REGISTRY.listModelFiles({ model: model, io: buildModelIo(mServer) });
        return sendJson(res, 200, { ok: true, files: out.files, totalSize: out.totalSize });
      }
      if (mAction === 'log' && req.method === 'GET') {
        if (!mServer) return sendJson(res, 400, { ok: false, error: missingServerError(model.serverId) });
        const u = new URL(req.url, 'http://localhost');
        const lines = parseInt(u.searchParams.get('lines'), 10) || 300;
        const out = await MODEL_REGISTRY.readModelLog({ model: model, io: buildModelIo(mServer), lines: lines });
        return sendJson(res, 200, { ok: true, log: out.log, totalLines: out.totalLines });
      }
      if (mAction === 'download' && req.method === 'GET') {
        if (!mServer) return sendJson(res, 400, { ok: false, error: missingServerError(model.serverId) });
        if (model.status !== 'completed') return sendJson(res, 400, { ok: false, error: '模型导出尚未完成，无法下载' });
        return streamModelArchive(mServer, model, res);
      }
      if (!mAction && req.method === 'DELETE') {
        const io = mServer ? buildModelIo(mServer) : null;
        const out = await MODEL_REGISTRY.deleteModel({ model: model, io: io, modelsFile: MODELS_FILE });
        return sendJson(res, 200, out);
      }
    } catch (e) {
      return sendJson(res, e.statusCode || 500, { ok: false, error: e.message });
    }
    return sendJson(res, 405, { ok: false, error: 'method not allowed' });
  }

  // ── 推理服务：vLLM / llama.cpp / 外部 OpenAI 兼容端点 ──
  if (pathname === '/api/model-training/services' && req.method === 'GET') {
    let services = MODEL_SERVING.listServices(SERVICES_FILE);
    // 对账进行中的服务（≤5 条），避免列表接口被大量 SSH 拖慢
    const active = services.filter(function (s) {
      return s && (s.status === 'starting' || s.status === 'running' || (s.engine === 'external' && s.status === 'failed'));
    }).slice(0, 5);
    for (const s of active) {
      const srv = s.serverId ? findServer(s.serverId) : null;
      if (!MODEL_SERVING.isExternal(s) && !srv) continue;
      try {
        const next = await MODEL_SERVING.refreshService({
          service: s, io: srv ? buildModelIo(srv) : null, servicesFile: SERVICES_FILE,
        });
        if (next) {
          const i = services.findIndex(function (x) { return x && x.id === s.id; });
          if (i >= 0) services[i] = next;
        }
      } catch (e) { /* 单条对账失败不影响列表 */ }
    }
    return sendJson(res, 200, { ok: true, services: services.map(MODEL_SERVING.sanitizeService) });
  }
  if (pathname === '/api/model-training/services' && req.method === 'POST') {
    const body = await parseRequestBody(req);
    if (body.error) return sendJson(res, 400, { ok: false, error: body.error });
    const p = body.data || {};
    try {
      const v = MODEL_SERVING.validateServiceInput(p);
      if (v.error) return sendJson(res, 400, { ok: false, error: v.error });
      const val = v.value;
      let server = null;
      let serverId = val.serverId || null;
      let modelPath = val.modelPath || null;
      let modelId = val.modelId || null;
      let serverLabel = '';
      if (val.engine !== 'external') {
        if (modelId) {
          const m = MODEL_REGISTRY.getModel(MODELS_FILE, modelId);
          if (!m) return sendJson(res, 404, { ok: false, error: '模型不存在：' + modelId });
          if (m.status !== 'completed') return sendJson(res, 400, { ok: false, error: '仅已导出完成的模型可以启动推理服务（当前状态：' + (m.status || '未知') + '）' });
          if (m.serverId && serverId && m.serverId !== serverId) return sendJson(res, 400, { ok: false, error: '服务必须运行在模型所在的训练服务器上' });
          serverId = m.serverId || serverId;
          modelPath = m.exportDir || ('exports/' + m.jobId);
          serverLabel = m.serverLabel || '';
        }
        server = findServer(serverId);
        if (!server) return sendJson(res, 404, { ok: false, error: '训练服务器配置不存在' });
        if (server.name) serverLabel = server.name;
      }
      const svc = await MODEL_SERVING.createService({
        input: Object.assign({}, p, { serverId: serverId, modelId: modelId, modelPath: modelPath }),
        servicesFile: SERVICES_FILE, io: server ? buildModelIo(server) : null,
        server: server, serverLabel: serverLabel,
      });
      return sendJson(res, 200, { ok: true, service: MODEL_SERVING.sanitizeService(svc) });
    } catch (e) {
      return sendJson(res, e.statusCode || 500, { ok: false, error: e.message });
    }
  }

  const serviceMatch = pathname.match(/^\/api\/model-training\/services\/([^\/]+)(?:\/(chat|log|stop|start|refresh|token))?$/);
  if (serviceMatch) {
    const sid = serviceMatch[1];
    const sAction = serviceMatch[2];
    if (!MODEL_SERVING.isSafeServiceId(sid)) return sendJson(res, 400, { ok: false, error: 'invalid service id' });
    const svc = MODEL_SERVING.getService(SERVICES_FILE, sid);
    if (!svc) return sendJson(res, 404, { ok: false, error: 'service not found' });
    const sServer = svc.serverId ? findServer(svc.serverId) : null;
    const io = sServer ? buildModelIo(sServer) : null;
    try {
      if (!sAction && req.method === 'GET') {
        let cur = svc;
        if (MODEL_SERVING.isExternal(cur) || cur.status === 'starting' || cur.status === 'running') {
          cur = await MODEL_SERVING.refreshService({ service: cur, io: io, servicesFile: SERVICES_FILE });
        }
        return sendJson(res, 200, { ok: true, service: MODEL_SERVING.sanitizeService(cur) });
      }
      if (sAction === 'refresh' && req.method === 'POST') {
        if (!MODEL_SERVING.isExternal(svc) && !io) return sendJson(res, 400, { ok: false, error: 'server config missing' });
        const cur = await MODEL_SERVING.refreshService({ service: svc, io: io, servicesFile: SERVICES_FILE });
        return sendJson(res, 200, { ok: true, service: MODEL_SERVING.sanitizeService(cur) });
      }
      if (sAction === 'start' && req.method === 'POST') {
        if (!MODEL_SERVING.isExternal(svc) && !io) return sendJson(res, 400, { ok: false, error: 'server config missing' });
        const cur = await MODEL_SERVING.restartService({ service: svc, io: io, servicesFile: SERVICES_FILE });
        return sendJson(res, 200, { ok: true, service: MODEL_SERVING.sanitizeService(cur) });
      }
      if (sAction === 'stop' && req.method === 'POST') {
        if (!MODEL_SERVING.isExternal(svc) && !io) return sendJson(res, 400, { ok: false, error: 'server config missing' });
        const cur = await MODEL_SERVING.stopService({ service: svc, io: io, servicesFile: SERVICES_FILE });
        return sendJson(res, 200, { ok: true, service: MODEL_SERVING.sanitizeService(cur) });
      }
      if (sAction === 'chat' && req.method === 'POST') {
        if (!MODEL_SERVING.isExternal(svc) && !io) return sendJson(res, 400, { ok: false, error: 'server config missing' });
        const body = await parseRequestBody(req);
        const p = body.data || {};
        const out = await MODEL_SERVING.chatWithService({
          service: svc, io: io, servicesFile: SERVICES_FILE,
          prompt: p.prompt || '', maxTokens: p.maxTokens, temperature: p.temperature,
        });
        return sendJson(res, 200, out);
      }
      if (sAction === 'log' && req.method === 'GET') {
        if (!MODEL_SERVING.isExternal(svc) && !io) return sendJson(res, 400, { ok: false, error: 'server config missing' });
        const u = new URL(req.url, 'http://localhost');
        const lines = parseInt(u.searchParams.get('lines'), 10) || 300;
        const out = await MODEL_SERVING.readServiceLog({ service: svc, io: io, lines: lines });
        return sendJson(res, 200, Object.assign({ ok: true }, out));
      }
      if (sAction === 'token' && req.method === 'GET') {
        const t = MODEL_SERVING.getServiceToken(svc);
        return sendJson(res, 200, Object.assign({ ok: true, id: svc.id, engine: svc.engine }, t));
      }
      if (!sAction && req.method === 'DELETE') {
        const out = await MODEL_SERVING.deleteService({ service: svc, io: io, servicesFile: SERVICES_FILE });
        return sendJson(res, 200, out);
      }
    } catch (e) {
      return sendJson(res, e.statusCode || 500, { ok: false, error: e.message });
    }
    return sendJson(res, 405, { ok: false, error: 'method not allowed' });
  }

  return false; // 不归本路由管（交给 404）
}

module.exports = {
  handleModelTrainingRequest, isSafeId,
  // 供回归测试直接调用（不改变线上行为）
  parseDatasetFile, buildFieldStats, loadPreviewData, normalizeProvenance, inferProvenance,
  quotaError,
  validateQueueOpts, parseQueueOpts, queueRetryIfNeeded, drainJobQueue,
  validateGpuIds, normalizeGpuIds, gpuSetsConflict, pickNextQueued,
  buildBenchmarkCommand,
  buildQatTrainCommand,
};
