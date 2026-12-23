/**
 * 多模态（VLM/音频/视频）与量化参数测试：
 *  1) 模块：sniffLayout 识别多模态布局；normalize 保留媒体列并归一化角色；
 *     validateMultimodalSample 校验必填结构；convertTo('multimodal') 校验；
 *     qualityFunnel 对多模态样本的长度/语言/语义去重/结构/质量评分生效；
 *  2) 真实 server.js：
 *     - POST /datasets 支持 kind=multimodal（校验非法样本 400、默认 formatting=sharegpt）；
 *     - POST /config/preview 输出多模态参数（media_dir/image_max_pixels/audio_sampling_rate/
 *       freeze_vision_tower 等）与 QLoRA 量化参数（quantization_method=bnb、quantization_type）。
 */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const DT = require('../routes/dataset-tools');

const repoRoot = path.join(__dirname, '..');
const STORE_DIR = path.join(repoRoot, 'data', 'model-training');
const SERVERS_FILE = path.join(STORE_DIR, 'servers.json');
const JOBS_DIR = path.join(STORE_DIR, 'jobs');
const DATASETS_DIR = path.join(STORE_DIR, 'datasets');

const serversBackup = fs.existsSync(SERVERS_FILE) ? fs.readFileSync(SERVERS_FILE, 'utf8') : null;
function listDir(d) { try { return new Set(fs.readdirSync(d)); } catch (e) { return new Set(); } }
const jobsBefore = listDir(JOBS_DIR);
const dsBefore = listDir(DATASETS_DIR);
function cleanup() {
  try {
    if (serversBackup != null) fs.writeFileSync(SERVERS_FILE, serversBackup);
    else { try { fs.unlinkSync(SERVERS_FILE); } catch (e) {} }
  } catch (e) {}
  for (const [dir, before] of [[JOBS_DIR, jobsBefore], [DATASETS_DIR, dsBefore]]) {
    for (const f of listDir(dir)) if (!before.has(f)) { try { fs.rmSync(path.join(dir, f), { recursive: true, force: true }); } catch (e) {} }
  }
}

let passed = 0, failed = 0;
async function check(name, fn) {
  try { await fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ' → ' + e.message); }
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function request(port, method, p, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const data = opts.body ? JSON.stringify(opts.body) : null;
    const headers = Object.assign({}, opts.headers || {});
    if (data) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = Buffer.byteLength(data); }
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, res => {
      let buf = '';
      res.on('data', c => { buf += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: buf }));
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

const imgSample = {
  messages: [{ role: 'user', content: '这张图里有什么？' }, { role: 'assistant', content: '一只橘猫趴在窗台上。' }],
  images: ['images/cat.jpg'],
};
const audioSample = {
  messages: [{ role: 'user', content: '把这段录音转写成文字。' }, { role: 'assistant', content: '今天天气不错。' }],
  audios: ['audios/a.wav'],
};
const videoSample = {
  messages: [{ role: 'user', content: '视频里发生了什么？' }, { role: 'assistant', content: '一个人在跑步。' }],
  videos: ['videos/run.mp4'],
};
const sharegptMedia = {
  conversations: [{ from: 'human', value: '这是什么动物？' }, { from: 'gpt', value: '一只小狗。' }],
  images: ['images/dog.png'],
};

(async function main() {
  console.log('=== 1. 模块：布局嗅探 / 归一化 / 校验 ===');
  await check('sniffLayout 识别 messages + images 为 multimodal_sharegpt', () => {
    const r = DT.sniffLayout([imgSample]);
    assert.strictEqual(r.layout, 'multimodal_sharegpt');
    assert.ok(r.confidence >= 0.9);
  });
  await check('sniffLayout 识别 conversations + audios/videos 为 multimodal_sharegpt', () => {
    assert.strictEqual(DT.sniffLayout([sharegptMedia]).layout, 'multimodal_sharegpt');
    assert.strictEqual(DT.sniffLayout([audioSample]).layout, 'multimodal_sharegpt');
    assert.strictEqual(DT.sniffLayout([videoSample]).layout, 'multimodal_sharegpt');
  });
  await check('sniffLayout 无媒体字段的 messages/conversations 仍按原布局识别', () => {
    assert.strictEqual(DT.sniffLayout([{ messages: [{ role: 'user', content: 'hi' }] }]).layout, 'openai_messages');
    assert.strictEqual(DT.sniffLayout([{ conversations: [{ from: 'human', value: 'hi' }, { from: 'gpt', value: 'yo' }] }]).layout, 'sharegpt');
  });
  await check('normalize 保留媒体列并归一化角色（human/gpt → user/assistant）', () => {
    const out = DT.normalize([sharegptMedia], 'multimodal_sharegpt');
    assert.strictEqual(out.length, 1);
    assert.deepStrictEqual(out[0].messages, [
      { role: 'user', content: '这是什么动物？' },
      { role: 'assistant', content: '一只小狗。' },
    ]);
    assert.deepStrictEqual(out[0].images, ['images/dog.png']);
    assert.strictEqual(out[0].conversations, undefined);
  });
  await check('normalize 同时保留 images/videos/audios 三种媒体列', () => {
    const all = { messages: imgSample.messages, images: ['a.jpg'], videos: ['b.mp4'], audios: ['c.wav'] };
    const out = DT.normalize([all], 'multimodal_sharegpt');
    assert.deepStrictEqual(out[0].images, ['a.jpg']);
    assert.deepStrictEqual(out[0].videos, ['b.mp4']);
    assert.deepStrictEqual(out[0].audios, ['c.wav']);
  });
  await check('validateMultimodalSample：合法样本通过，缺字段/空内容/非法媒体列被拒', () => {
    assert.strictEqual(DT.validateMultimodalSample(imgSample), '');
    assert.strictEqual(DT.validateMultimodalSample(audioSample), '');
    assert.strictEqual(DT.validateMultimodalSample(videoSample), '');
    // 角色别名（from human/gpt）
    assert.strictEqual(DT.validateMultimodalSample({ messages: [{ from: 'human', value: '问' }, { from: 'gpt', value: '答' }], images: ['a.jpg'] }), '');
    // 缺 messages
    assert.ok(/messages/.test(DT.validateMultimodalSample({ images: ['a.jpg'] })));
    // 缺 user 角色
    assert.ok(/user/.test(DT.validateMultimodalSample({ messages: [{ role: 'assistant', content: '答' }] })));
    // 缺 assistant 角色
    assert.ok(/assistant/.test(DT.validateMultimodalSample({ messages: [{ role: 'user', content: '问' }] })));
    // 空 message 内容
    assert.ok(/内容为空/.test(DT.validateMultimodalSample({ messages: [{ role: 'user', content: '  ' }, { role: 'assistant', content: '答' }] })));
    // 媒体列不是非空字符串数组
    assert.ok(/images/.test(DT.validateMultimodalSample(Object.assign({}, imgSample, { images: [123] }))));
    assert.ok(/videos/.test(DT.validateMultimodalSample(Object.assign({}, imgSample, { videos: [''] }))));
    assert.ok(/audios/.test(DT.validateMultimodalSample(Object.assign({}, imgSample, { audios: 'a.wav' }))));
  });
  await check('hasMedia / messagesText / MEDIA_KEYS 行为', () => {
    assert.deepStrictEqual(DT.MEDIA_KEYS, ['images', 'videos', 'audios']);
    assert.strictEqual(DT.hasMedia(imgSample), true);
    assert.strictEqual(DT.hasMedia({ messages: imgSample.messages }), false);
    assert.strictEqual(DT.hasMedia({ images: [] }), false);
    assert.ok(DT.messagesText(imgSample).includes('这张图里有什么？'));
    assert.ok(DT.messagesText(imgSample).includes('一只橘猫趴在窗台上。'));
  });
  await check('convertTo("multimodal")：保留 messages + 媒体列；非多模态来源被拒', () => {
    const norm = DT.normalize([imgSample], 'multimodal_sharegpt');
    const out = DT.convertTo(norm, 'multimodal');
    assert.strictEqual(out.length, 1);
    assert.deepStrictEqual(out[0].images, ['images/cat.jpg']);
    assert.strictEqual(out[0].messages.length, 2);
    // alpaca 归一化后再转 multimodal 缺 messages → 必须抛错，避免空数据入训练集
    const alp = DT.normalize([{ instruction: 'hi', input: '', output: 'ok' }], 'alpaca');
    assert.throws(() => DT.convertTo(alp, 'multimodal'), /messages|多模态/);
  });

  console.log('=== 2. 模块：多模态样本过质检漏斗 ===');
  await check('length_filter / language_check 使用 messages 文本', () => {
    const samples = [imgSample, { messages: [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }], images: ['a.jpg'] }, {
      messages: [{ role: 'user', content: 'What is this animal in the picture?' }, { role: 'assistant', content: 'It is a red panda on the grass.' }],
      images: ['b.jpg'],
    }];
    const rep = DT.qualityFunnel(samples, { targetLang: 'zh', targetKind: 'multimodal' });
    const length = rep.stages.find(s => s.stage === 'length_filter');
    assert.ok(length && length.removed >= 1, '过短样本应被长度过滤');
    const lang = rep.stages.find(s => s.stage === 'language_check');
    assert.ok(lang && lang.removed >= 1, '英文样本应在中文目标语言检查被拦');
    assert.strictEqual(rep.samples.length, 1);
    assert.strictEqual(rep.samples[0].images[0], 'images/cat.jpg');
  });
  await check('exact_dedup / semantic_dedup 基于 messages + 媒体指纹', () => {
    const dup = JSON.parse(JSON.stringify(imgSample));
    const near = { messages: [{ role: 'user', content: '这张图里有什么？' }, { role: 'assistant', content: '一只橘猫趴在窗台上!' }], images: ['images/cat.jpg'] };
    const other = { messages: [{ role: 'user', content: '这段录音讲了什么？' }, { role: 'assistant', content: '会议纪要要点。' }], audios: ['a.wav'] };
    const rep = DT.qualityFunnel([imgSample, dup, near, other], { targetKind: 'multimodal', semanticThreshold: 0.8 });
    const exact = rep.stages.find(s => s.stage === 'exact_dedup');
    assert.strictEqual(exact.removed, 1);
    const sem = rep.stages.find(s => s.stage === 'semantic_dedup');
    assert.ok(sem.removed >= 1, '标点差异的近重复样本应被语义去重');
    assert.strictEqual(rep.samples.length, 2);
  });
  await check('dedupStrategy=merge 合并重复样本并记录 merged 明细', () => {
    const dup = JSON.parse(JSON.stringify(imgSample));
    const rep = DT.qualityFunnel([imgSample, dup], { targetKind: 'multimodal', dedupStrategy: 'merge' });
    assert.strictEqual(rep.dedupStrategy, 'merge');
    assert.strictEqual(rep.mergedCount, 1);
    assert.ok(rep.merged.length >= 1 && rep.merged[0].stage === 'exact_dedup');
    assert.strictEqual(rep.samples.length, 1);
  });
  await check('structure_check 拦截非法多模态样本（缺 assistant / 非法媒体列）', () => {
    const bad1 = { messages: [{ role: 'user', content: '只有提问没有回答' }], images: ['a.jpg'] };
    const bad2 = { messages: imgSample.messages, images: [123] };
    const rep = DT.qualityFunnel([imgSample, bad1, bad2], { targetKind: 'multimodal' });
    const sc = rep.stages.find(s => s.stage === 'structure_check');
    assert.ok(sc && sc.removed === 2, '结构校验应移除 2 条非法样本');
    assert.strictEqual(rep.samples.length, 1);
  });
  await check('scoreSample 对多模态样本不把 messages 当空文本误杀', () => {
    const s = DT.scoreSample(imgSample);
    assert.ok(s && Number.isFinite(s.score), 'scoreSample 应返回数值评分');
  });

  console.log('=== 3. 真实服务：数据集注册 + YAML 预览 ===');
  const port = 4600 + Math.floor(Math.random() * 200);
  const TOKEN = 'mm-test-token-1234567890';
  const env = Object.assign({}, process.env, {
    PORT: String(port), HOST: '127.0.0.1',
    MT_TOKEN: TOKEN, MT_USERNAME: 'mmadmin', MT_PASSWORD: 'mm-pass-1234567890', MT_TRUST_PROXY: '0',
  });
  const child = spawn(process.execPath, ['server.js'], { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let up = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await request(port, 'GET', '/tools/login.html'); if (r.status === 200) { up = true; break; } } catch (e) {}
    await sleep(100);
  }
  if (!up) { child.kill(); cleanup(); throw new Error('server did not start'); }
  const H = { 'X-Auth-Token': TOKEN };
  const api = (method, p, body) => request(port, method, p, { headers: H, body });

  try {
    await check('POST /datasets 多模态：合法样本 200，默认 formatting=sharegpt', async () => {
      const r = await api('POST', '/api/model-training/datasets', {
        name: 'mm_test_' + Date.now(), kind: 'multimodal', samples: [imgSample, audioSample, videoSample],
      });
      assert.strictEqual(r.status, 200, r.body);
      const ds = JSON.parse(r.body).dataset;
      assert.strictEqual(ds.kind, 'multimodal');
      assert.strictEqual(ds.formatting, 'sharegpt');
      assert.strictEqual(ds.count, 3);
    });
    await check('POST /datasets 多模态：非法样本 400 并指出第几条/原因', async () => {
      const r = await api('POST', '/api/model-training/datasets', {
        name: 'mm_bad_' + Date.now(), kind: 'multimodal',
        samples: [imgSample, { messages: [{ role: 'user', content: '缺回答' }], images: ['a.jpg'] }],
      });
      assert.strictEqual(r.status, 400, r.body);
      assert.ok(/第 2 条多模态样本非法/.test(r.body), r.body);
      assert.ok(/assistant/.test(r.body), r.body);
    });
    await check('POST /config/preview 透传多模态参数', async () => {
      const r = await api('POST', '/api/model-training/config/preview', {
        modelName: 'Qwen/Qwen2.5-VL-3B-Instruct', template: 'qwen2_vl', stage: 'sft', finetuningType: 'lora',
        mediaDir: 'media', imageMaxPixels: 262144, videoMaxPixels: 65536, audioSamplingRate: 16000,
        useAudioInVideo: true, freezeVisionTower: true, freezeMultiModalProjector: false,
        loraTarget: 'all', loraRank: 8, loraAlpha: 16, cutoffLen: 2048, loggingSteps: 5, saveSteps: 100,
        batchSize: 1, gradAccum: 2, learningRate: 5e-5, epochs: 1, dataset: 'd', outputDir: 'saves/x',
      });
      assert.strictEqual(r.status, 200, r.body);
      const yaml = JSON.parse(r.body).yaml;
      assert.ok(/media_dir: media/.test(yaml), yaml);
      assert.ok(/image_max_pixels: 262144/.test(yaml), yaml);
      assert.ok(/video_max_pixels: 65536/.test(yaml), yaml);
      assert.ok(/audio_sampling_rate: 16000/.test(yaml), yaml);
      assert.ok(/use_audio_in_video: true/.test(yaml), yaml);
      assert.ok(/freeze_vision_tower: true/.test(yaml), yaml);
      assert.ok(/freeze_multi_modal_projector: false/.test(yaml), yaml);
    });
    await check('POST /config/preview QLoRA 量化参数：quantization_method=bnb 且透传 quantization_type', async () => {
      const r = await api('POST', '/api/model-training/config/preview', {
        modelName: 'Qwen/Qwen3-0.6B', template: 'qwen3_nothink', stage: 'sft', finetuningType: 'qlora',
        quantizationBit: 4, quantizationMethod: 'bnb', quantizationType: 'nf4',
        loraTarget: 'all', loraRank: 8, loraAlpha: 16, cutoffLen: 1024, loggingSteps: 5, saveSteps: 100,
        batchSize: 1, gradAccum: 2, learningRate: 5e-5, epochs: 1, dataset: 'd', outputDir: 'saves/x',
      });
      assert.strictEqual(r.status, 200, r.body);
      const yaml = JSON.parse(r.body).yaml;
      assert.ok(/quantization_bit: 4/.test(yaml), yaml);
      assert.ok(/quantization_method: bnb/.test(yaml), yaml);
      assert.ok(/quantization_type: nf4/.test(yaml), yaml);
      assert.ok(!/quantization_method: bitsandbytes/.test(yaml), yaml);
      // 非 qlora 不应带量化字段
      const r2 = await api('POST', '/api/model-training/config/preview', {
        modelName: 'm', template: 't', stage: 'sft', finetuningType: 'lora', quantizationType: 'nf4', dataset: 'd', outputDir: 'saves/x',
      });
      assert.strictEqual(r2.status, 200, r2.body);
      const yaml2 = JSON.parse(r2.body).yaml;
      assert.ok(!/quantization_method/.test(yaml2), yaml2);
      assert.ok(!/quantization_type/.test(yaml2), yaml2);
    });
  } finally {
    child.kill();
    cleanup();
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); child && child.kill && child.kill(); cleanup(); process.exit(1); });
