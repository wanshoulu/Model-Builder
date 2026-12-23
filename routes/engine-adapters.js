'use strict';
/**
 * 训练引擎适配器 SPI（Engine Adapter SPI）
 * ---------------------------------------------------------------------------
 * 平台原本只有内置 LLaMA-Factory 训练链路（model-training.js 的常规分支）。
 * 本模块提供可插拔的训练引擎注册表，让同一套任务/队列/GPU/配额/评估
 * 体系能驱动其他训练框架：
 *
 *   - llamafactory : 默认引擎（链路由 model-training.js 现有分支实现）
 *   - unsloth      : 生成自包含的 Unsloth + trl SFTTrainer LoRA 脚本
 *   - axolotl      : 生成 Axolotl YAML 配置，用 python -m axolotl.cli.train 启动
 *
 * 每个适配器实现统一接口：
 *   { id, label, kind, description, capabilities }
 *   validate(cfg, ds)           -> string[] 错误列表（空 = 通过）
 *   buildFiles(ctx)             -> [{ rel, content }] 需要上传到工作目录的文件
 *   buildCommand(ctx)           -> { executable:'python', args:[...] }（python 由调用方解析）
 *   detectCommand(pyBin, shq)   -> shell 片段（输出 __ENGINE_OK__ / __NO_ENGINE__）
 *
 * ctx = { jobId, cfg, ds, server }
 * 纯函数模块：无第三方依赖、无 I/O（方便单测）。
 */
const DEFAULT_ENGINE = 'llamafactory';

function q(s) { return "'" + String(s == null ? '' : s).replace(/'/g, "'\\''") + "'"; }

// ── Unsloth 适配器 ────────────────────────────────────────────────────────
function unslothScriptSource() {
  return [
    '#!/usr/bin/env python3',
    '"""Unsloth LoRA SFT 训练脚本（由 Model Builder 生成，勿手工修改）。',
    '',
    '依赖：pip install unsloth trl peft transformers datasets',
    '用法：python jobs/<jobId>.unsloth.py --model ... --dataset data/xxx.jsonl --output saves/<jobId> ...',
    '产物：saves/<jobId>/adapter_model.safetensors（平台按该文件判定训练完成）',
    '"""',
    'import argparse',
    'import json',
    'import os',
    'import sys',
    '',
    '',
    'def parse_args():',
    '    p = argparse.ArgumentParser()',
    "    p.add_argument('--model', required=True)",
    "    p.add_argument('--dataset', required=True)",
    "    p.add_argument('--output', required=True)",
    "    p.add_argument('--max-seq-length', type=int, default=2048)",
    "    p.add_argument('--epochs', type=float, default=1.0)",
    "    p.add_argument('--batch-size', type=int, default=1)",
    "    p.add_argument('--grad-accum', type=int, default=1)",
    "    p.add_argument('--lr', type=float, default=5e-5)",
    "    p.add_argument('--lora-r', type=int, default=8)",
    "    p.add_argument('--lora-alpha', type=int, default=16)",
    "    p.add_argument('--seed', type=int, default=42)",
    "    p.add_argument('--load-4bit', action='store_true')",
    '    return p.parse_args()',
    '',
    '',
    'def load_samples(path):',
    "    with open(path, encoding='utf-8') as f:",
    '        raw = f.read().strip()',
    '    if not raw:',
    '        return []',
    '    if raw.startswith(\'[\'):',
    '        return json.loads(raw)',
    '    out = []',
    '    for line in raw.splitlines():',
    '        line = line.strip()',
    '        if line:',
    '            out.append(json.loads(line))',
    '    return out',
    '',
    '',
    'def to_text(sample, tokenizer):',
    "    msgs = sample.get('messages') or sample.get('conversations')",
    '    if msgs:',
    "        norm = []",
    '        for m in msgs:',
    "            role = m.get('role') or m.get('from') or 'user'",
    "            content = m.get('content') or m.get('value') or ''",
    "            if role == 'human':",
    "                role = 'user'",
    "            elif role == 'gpt':",
    "                role = 'assistant'",
    '            norm.append({"role": role, "content": content})',
    "        return tokenizer.apply_chat_template(norm, tokenize=False, add_generation_prompt=False)",
    "    if sample.get('instruction'):",
    "        text = sample['instruction']",
    "        if sample.get('input'):",
    "            text += '\\n' + sample['input']",
    "        if sample.get('output'):",
    "            text += '\\n' + sample['output']",
    '        return text',
    "    return sample.get('text') or json.dumps(sample, ensure_ascii=False)",
    '',
    '',
    'def main():',
    '    args = parse_args()',
    '    try:',
    '        import torch',
    '        from datasets import Dataset',
    '        from unsloth import FastLanguageModel',
    '    except Exception as e:',
    "        print('ERROR: Unsloth 环境不可用：' + str(e), file=sys.stderr)",
    "        print('请先安装：pip install unsloth trl peft transformers datasets', file=sys.stderr)",
    '        sys.exit(2)',
    '    model, tokenizer = FastLanguageModel.from_pretrained(',
    '        model_name=args.model,',
    '        max_seq_length=args.max_seq_length,',
    '        dtype=None,',
    '        load_in_4bit=bool(args.load_4bit),',
    '    )',
    '    model = FastLanguageModel.get_peft_model(',
    '        model,',
    '        r=args.lora_r,',
    '        lora_alpha=args.lora_alpha,',
    '        lora_dropout=0.05,',
    "        target_modules=['q_proj', 'k_proj', 'v_proj', 'o_proj', 'gate_proj', 'up_proj', 'down_proj'],",
    "        use_gradient_checkpointing='unsloth',",
    '        random_state=args.seed,',
    '    )',
    '    samples = load_samples(args.dataset)',
    '    if not samples:',
    "        print('ERROR: 数据集为空：' + args.dataset, file=sys.stderr)",
    '        sys.exit(2)',
    '    texts = [to_text(s, tokenizer) for s in samples]',
    "    ds = Dataset.from_dict({'text': texts})",
    '    try:',
    '        from trl import SFTConfig, SFTTrainer',
    '        cfg = SFTConfig(',
    '            output_dir=args.output,',
    '            num_train_epochs=args.epochs,',
    '            per_device_train_batch_size=args.batch_size,',
    '            gradient_accumulation_steps=args.grad_accum,',
    '            learning_rate=args.lr,',
    '            max_seq_length=args.max_seq_length,',
    '            logging_steps=5,',
    '            save_strategy=\'epoch\',',
    '            seed=args.seed,',
    '            bf16=torch.cuda.is_available(),',
    '            fp16=False,',
    '            report_to=\'none\',',
    '        )',
    '        trainer = SFTTrainer(model=model, tokenizer=tokenizer, train_dataset=ds, dataset_text_field=\'text\', args=cfg)',
    '    except Exception:',
    '        # 兼容旧版 trl（<0.12）',
    '        from trl import SFTTrainer',
    '        from transformers import TrainingArguments',
    '        ta = TrainingArguments(',
    '            output_dir=args.output,',
    '            num_train_epochs=args.epochs,',
    '            per_device_train_batch_size=args.batch_size,',
    '            gradient_accumulation_steps=args.grad_accum,',
    '            learning_rate=args.lr,',
    '            logging_steps=5,',
    '            save_strategy=\'epoch\',',
    '            seed=args.seed,',
    '            bf16=torch.cuda.is_available(),',
    '            fp16=False,',
    '            report_to=\'none\',',
    '        )',
    '        trainer = SFTTrainer(model=model, tokenizer=tokenizer, train_dataset=ds, dataset_text_field=\'text\', max_seq_length=args.max_seq_length, args=ta)',
    '    trainer.train()',
    '    os.makedirs(args.output, exist_ok=True)',
    '    model.save_pretrained(args.output)',
    '    tokenizer.save_pretrained(args.output)',
    "    print('UNSLOTH_DONE output=' + args.output)",
    '',
    '',
    "if __name__ == '__main__':",
    '    main()',
    '',
  ].join('\n');
}

function datasetFormattingOf(ds, cfg) {
  if (ds && ds.formatting) return String(ds.formatting);
  if (cfg && cfg.formatting) return String(cfg.formatting);
  return 'alpaca';
}

function buildUnslothCommand(ctx) {
  const jobId = String(ctx.jobId);
  const cfg = ctx.cfg || {};
  const dsFile = ctx.ds ? ctx.ds.fileName : (cfg.dataset || 'dataset.jsonl');
  const args = [
    'jobs/' + jobId + '.unsloth.py',
    '--model', String(cfg.modelName || ''),
    '--dataset', 'data/' + dsFile,
    '--output', 'saves/' + jobId,
    '--max-seq-length', String(Number(cfg.cutoffLen) || 2048),
    '--epochs', String(Number(cfg.epochs) || 1),
    '--batch-size', String(Number(cfg.batchSize) || 1),
    '--grad-accum', String(Number(cfg.gradAccum) || 1),
    '--lr', String(Number(cfg.learningRate) || 5e-5),
    '--lora-r', String(Number(cfg.loraRank) || 8),
    '--lora-alpha', String(Number(cfg.loraAlpha) || 16),
    '--seed', String(cfg.seed == null ? 42 : Number(cfg.seed)),
  ];
  if ((cfg.quantizationBit || cfg.finetuningType === 'qlora')) args.push('--load-4bit');
  return { executable: 'python', args: args };
}

// ── Axolotl 适配器 ────────────────────────────────────────────────────────
function yamlStr(s) {
  const v = String(s == null ? '' : s);
  if (/^[A-Za-z0-9_./\-]+$/.test(v)) return v;
  return JSON.stringify(v);
}
function yamlScalar(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return yamlStr(v);
}

function buildAxolotlYaml(cfg, ds, jobId) {
  const isPref = cfg.stage === 'dpo' || cfg.stage === 'kto' || cfg.stage === 'orpo';
  const isMlx = (cfg.finetuningType || 'lora') === 'qlora' || !!cfg.quantizationBit;
  const lines = [];
  lines.push('# Axolotl 训练配置（由 Model Builder 生成）');
  lines.push('base_model: ' + yamlStr(cfg.modelName || ''));
  lines.push('model_type: AutoModelForCausalLM');
  lines.push('tokenizer_type: AutoTokenizer');
  lines.push('trust_remote_code: true');
  lines.push('load_in_4bit: ' + (isMlx ? 'true' : 'false'));
  lines.push('adapter: ' + (isMlx ? 'qlora' : 'lora'));
  lines.push('lora_r: ' + (Number(cfg.loraRank) || 8));
  lines.push('lora_alpha: ' + (Number(cfg.loraAlpha) || 16));
  lines.push('lora_dropout: 0.05');
  lines.push('lora_target_linear: true');
  lines.push('datasets:');
  lines.push('  - path: ' + yamlStr('data/' + (ds && ds.fileName ? ds.fileName : cfg.dataset)));
  const fmt = datasetFormattingOf(ds, cfg);
  if (isPref) {
    lines.push('    type: chat_template');
    lines.push('    field_messages: messages');
  } else if (fmt === 'sharegpt' || fmt === 'openai_messages') {
    lines.push('    type: sharegpt');
    lines.push('    conversation: chatml');
  } else {
    lines.push('    type: alpaca');
  }
  if (isPref) {
    lines.push('rl: ' + (cfg.stage === 'kto' ? 'kto' : (cfg.stage === 'orpo' ? 'orpo' : 'dpo')));
  }
  lines.push('dataset_prepared_path: last_run_prepared');
  lines.push('val_set_size: 0');
  lines.push('output_dir: ' + yamlStr('saves/' + jobId));
  lines.push('sequence_len: ' + (Number(cfg.cutoffLen) || 2048));
  lines.push('sample_packing: false');
  lines.push('micro_batch_size: ' + (Number(cfg.batchSize) || 1));
  lines.push('gradient_accumulation_steps: ' + (Number(cfg.gradAccum) || 1));
  lines.push('num_epochs: ' + (Number(cfg.epochs) || 1));
  lines.push('learning_rate: ' + (Number(cfg.learningRate) || 5e-5));
  lines.push('lr_scheduler: cosine');
  lines.push('warmup_steps: 10');
  lines.push('bf16: auto');
  lines.push('gradient_checkpointing: true');
  lines.push('logging_steps: 5');
  lines.push('save_strategy: epoch');
  lines.push('seed: ' + (cfg.seed == null ? 42 : Number(cfg.seed)));
  lines.push('datasets_seed: ' + (cfg.seed == null ? 42 : Number(cfg.seed)));
  lines.push('special_tokens:');
  lines.push('  pad_token: <|endoftext|>');
  lines.push('');
  return lines.join('\n');
}

function buildAxolotlCommand(ctx) {
  const jobId = String(ctx.jobId);
  return { executable: 'python', args: ['-m', 'axolotl.cli.train', 'jobs/' + jobId + '.axolotl.yml'] };
}

// ── 适配器定义 ────────────────────────────────────────────────────────────
const ADAPTERS = {
  llamafactory: {
    id: 'llamafactory',
    label: 'LLaMA-Factory（默认）',
    kind: 'builtin',
    description: '平台内置训练链路：SFT/PT/偏好/多模态/RLCD/kev/QAT 与导出/评估/推理服务闭环。',
    capabilities: {
      stages: ['sft', 'pt', 'dpo', 'orpo', 'simpo', 'kto', 'rm'],
      extras: ['rlcd', 'kev', 'qat'],
      quantization: true, multimodal: true, export: true, evaluate: true,
    },
    validate: function () { return []; },
    buildFiles: function () { return []; },
    buildCommand: function () { return null; },
  },
  unsloth: {
    id: 'unsloth',
    label: 'Unsloth',
    kind: 'external',
    description: '生成自包含 Unsloth + trl SFTTrainer LoRA/QLoRA 脚本（需训练服务器已安装 unsloth/trl/peft）。',
    capabilities: { stages: ['sft'], extras: [], quantization: true, multimodal: false, export: false, evaluate: false },
    validate: function (cfg, ds) {
      const errs = [];
      if (!String(cfg.modelName || '').trim()) errs.push('基座模型未选择');
      if (!ds || ds.kind !== 'sft') errs.push('Unsloth 适配器当前仅支持 sft 文本数据集，当前是 ' + (ds ? ds.kind : '无'));
      const stage = cfg.stage || 'sft';
      if (stage !== 'sft') errs.push('Unsloth 适配器仅支持 sft 阶段，当前是 ' + stage);
      const ft = cfg.finetuningType || 'lora';
      if (!['lora', 'qlora'].includes(ft)) errs.push('Unsloth 适配器仅支持 lora / qlora，当前是 ' + ft);
      pushNumericErrs(errs, cfg);
      return errs;
    },
    buildFiles: function (ctx) {
      return [{ rel: 'jobs/' + ctx.jobId + '.unsloth.py', content: unslothScriptSource() }];
    },
    buildCommand: buildUnslothCommand,
    detectModule: 'unsloth',
  },
  axolotl: {
    id: 'axolotl',
    label: 'Axolotl',
    kind: 'external',
    description: '生成 Axolotl YAML 配置，用 python -m axolotl.cli.train 启动（需训练服务器已安装 axolotl）。',
    capabilities: { stages: ['sft', 'dpo', 'kto', 'orpo'], extras: [], quantization: true, multimodal: false, export: false, evaluate: false },
    validate: function (cfg, ds) {
      const errs = [];
      if (!String(cfg.modelName || '').trim()) errs.push('基座模型未选择');
      const stage = cfg.stage || 'sft';
      if (!['sft', 'dpo', 'kto', 'orpo'].includes(stage)) errs.push('Axolotl 适配器仅支持 sft/dpo/kto/orpo，当前是 ' + stage);
      if (stage === 'sft' && (!ds || !['sft', 'pretrain'].includes(ds.kind))) errs.push('Axolotl sft 阶段需要 sft/pretrain 数据集，当前是 ' + (ds ? ds.kind : '无'));
      if (stage !== 'sft' && (!ds || ds.kind !== 'preference')) errs.push('Axolotl ' + stage.toUpperCase() + ' 阶段需要 preference 数据集，当前是 ' + (ds ? ds.kind : '无'));
      const ft = cfg.finetuningType || 'lora';
      if (!['lora', 'qlora'].includes(ft)) errs.push('Axolotl 适配器仅支持 lora / qlora，当前是 ' + ft);
      pushNumericErrs(errs, cfg);
      return errs;
    },
    buildFiles: function (ctx) {
      return [{ rel: 'jobs/' + ctx.jobId + '.axolotl.yml', content: buildAxolotlYaml(ctx.cfg, ctx.ds, ctx.jobId) }];
    },
    buildCommand: buildAxolotlCommand,
    detectModule: 'axolotl',
  },
};

function pushNumericErrs(errs, cfg) {
  const checks = [
    ['epochs', cfg.epochs, 0.1, 100, true],
    ['batchSize', cfg.batchSize, 1, 64, true],
    ['gradAccum', cfg.gradAccum, 1, 128, true],
    ['cutoffLen', cfg.cutoffLen, 64, 65536, true],
    ['loraRank', cfg.loraRank, 1, 512, true],
  ];
  for (const [name, v, min, max, optional] of checks) {
    if (optional && (v == null || v === '')) continue;
    if (!Number.isFinite(Number(v)) || Number(v) < min || Number(v) > max) errs.push(name + ' 超出有效范围 [' + min + ', ' + max + ']');
  }
  if (cfg.learningRate != null && cfg.learningRate !== '' &&
    (!Number.isFinite(Number(cfg.learningRate)) || Number(cfg.learningRate) <= 0 || Number(cfg.learningRate) > 1)) {
    errs.push('learningRate 必须在 (0, 1] 内');
  }
}

// ── 对外 API ──────────────────────────────────────────────────────────────
function normalizeEngineId(raw) {
  if (raw == null || raw === '') return DEFAULT_ENGINE;
  const id = String(raw).trim().toLowerCase();
  if (!id) return DEFAULT_ENGINE;
  return ADAPTERS[id] ? id : null;
}

function getEngine(id) {
  return ADAPTERS[normalizeEngineId(id) || ''] || null;
}

function listEngines() {
  return Object.keys(ADAPTERS).map(function (id) {
    const a = ADAPTERS[id];
    return {
      id: a.id, label: a.label, kind: a.kind, description: a.description,
      capabilities: JSON.parse(JSON.stringify(a.capabilities)),
    };
  });
}

function validateEngineConfig(engineId, cfg, ds) {
  const id = normalizeEngineId(engineId);
  if (!id) return ['未知训练引擎：' + engineId + '（支持 ' + Object.keys(ADAPTERS).join(' / ') + '）'];
  const a = ADAPTERS[id];
  return a.validate ? a.validate(cfg || {}, ds || null) : [];
}

function buildEngineFiles(engineId, ctx) {
  const id = normalizeEngineId(engineId);
  if (!id) throw new Error('未知训练引擎：' + engineId);
  const a = ADAPTERS[id];
  return a.buildFiles ? a.buildFiles(ctx) : [];
}

function buildEngineCommand(engineId, ctx) {
  const id = normalizeEngineId(engineId);
  if (!id) throw new Error('未知训练引擎：' + engineId);
  const a = ADAPTERS[id];
  return a.buildCommand ? a.buildCommand(ctx) : null;
}

function buildDetectCommand(engineId, pyBin, shqFn) {
  const id = normalizeEngineId(engineId);
  if (!id) throw new Error('未知训练引擎：' + engineId);
  const a = ADAPTERS[id];
  const quote = shqFn || q;
  if (!a.detectModule) {
    return 'echo __ENGINE_OK__';
  }
  const py = quote(pyBin || 'python');
  const code = 'import ' + a.detectModule + '; print("__ENGINE_OK__")';
  return py + ' -c ' + quote(code) + ' 2>&1 || echo __NO_ENGINE__';
}

// 可用性探测：运行时由 /engines/detect 路由调用 detectCommand，通过本地/SSH bash 执行。
module.exports = {
  DEFAULT_ENGINE,
  ADAPTERS,
  normalizeEngineId,
  getEngine,
  listEngines,
  validateEngineConfig,
  buildEngineFiles,
  buildEngineCommand,
  buildDetectCommand,
  buildUnslothScript: unslothScriptSource,
  buildUnslothCommand: buildUnslothCommand,
  buildAxolotlYaml: buildAxolotlYaml,
  buildAxolotlCommand: buildAxolotlCommand,
};
