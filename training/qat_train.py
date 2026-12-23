#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""量化感知训练（QAT）：假量化（fake quantization）+ 直通估计（STE）+ PEFT LoRA。

背景：LLaMA-Factory 0.9.5 只提供 QLoRA / GPTQ / AWQ 等训练后量化，没有 QAT。
本脚本在 LoRA 微调时把每个 Linear 层权重实时假量化（8-bit 按输出通道对称量化，
4-bit 按输入通道分组对称量化），反向传播用 STE 直接把梯度透传给全精度权重，
让 LoRA adapter 学到对「量化后基座」更鲁棒的增量。

产物：标准 PEFT LoRA 目录（adapter_config.json + adapter_model.safetensors），
放在 --output（平台约定 saves/<jobId>），因此仍可被平台的导出合并、评估、
对话、模型登记复用（LLaMA-Factory export / eval 按 finetuning_type lora 加载）。

日志格式与 LLaMA-Factory 保持一致，平台 refreshJobStatus 可解析：
  {'loss': '1.234', 'epoch': '0.50'}
  adapter_model.safetensors
用法示例：
  python qat_train.py --model /path/Qwen3-0.6B --data data/ds.jsonl \
    --output saves/job-xxx --bits 8 --epochs 2 --batch-size 1 --grad-accum 2 \
    --max-len 512 --lr 5e-5 --lora-rank 8 --lora-alpha 16 --lora-target all
"""
import argparse
import json
import math
import os
import random
import sys
import time

import torch
import torch.nn as nn
import torch.nn.functional as F


def log(msg):
    print(msg, flush=True)


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description='QAT (fake-quant + STE + LoRA) trainer')
    ap.add_argument('--model', required=True, help='base model path or HF repo id')
    ap.add_argument('--data', required=True, help='training data (json array or jsonl)')
    ap.add_argument('--output', required=True, help='output dir for PEFT adapter')
    ap.add_argument('--bits', type=int, default=8, choices=[4, 8], help='fake-quant bits')
    ap.add_argument('--group-size', type=int, default=64, help='int4 group size along input dim')
    ap.add_argument('--epochs', type=float, default=2.0)
    ap.add_argument('--batch-size', type=int, default=1)
    ap.add_argument('--grad-accum', type=int, default=1)
    ap.add_argument('--max-len', type=int, default=512)
    ap.add_argument('--lr', type=float, default=5e-5)
    ap.add_argument('--lora-rank', type=int, default=8)
    ap.add_argument('--lora-alpha', type=int, default=16)
    ap.add_argument('--lora-dropout', type=float, default=0.05)
    ap.add_argument('--lora-target', default='all', help="'all' or comma list of suffixes")
    ap.add_argument('--logging-steps', type=int, default=5)
    ap.add_argument('--save-steps', type=int, default=0)
    ap.add_argument('--max-steps', type=int, default=0, help='0 = epochs*steps')
    ap.add_argument('--warmup-steps', type=int, default=0)
    ap.add_argument('--seed', type=int, default=42)
    ap.add_argument('--device', default='', help='cuda / cpu / empty=auto')
    ap.add_argument('--grad-checkpoint', action='store_true')
    ap.add_argument('--no-lora', action='store_true', help='train fake-quant full weights')
    return ap.parse_args(argv)


# ── 假量化（STE）──────────────────────────────────────────────────────────
class FakeQuantSTE(torch.autograd.Function):
    """对称量化 + 直通估计：forward 量化-反量化，backward 恒等透传梯度。"""

    @staticmethod
    def forward(ctx, weight, bits, group_size):
        w = weight.detach().float()
        if bits == 8:
            maxv = w.abs().amax(dim=1, keepdim=True).clamp(min=1e-8)
            scale = maxv / 127.0
            q = torch.clamp(torch.round(w / scale), -127.0, 127.0)
            out = q * scale
        else:
            if w.dim() == 2 and w.shape[1] % max(1, group_size) == 0:
                gs = max(1, group_size)
                g = w.view(w.shape[0], w.shape[1] // gs, gs)
                maxv = g.abs().amax(dim=2, keepdim=True).clamp(min=1e-8)
                scale = maxv / 7.0
                q = torch.clamp(torch.round(g / scale), -7.0, 7.0)
                out = (q * scale).view_as(w)
            else:
                maxv = w.abs().amax(dim=1, keepdim=True).clamp(min=1e-8)
                scale = maxv / 7.0
                out = torch.clamp(torch.round(w / scale), -7.0, 7.0) * scale
        return out.to(weight.dtype)

    @staticmethod
    def backward(ctx, grad_output):
        return grad_output, None, None


class QatLinear(nn.Linear):
    """Linear 子类：前向对权重做假量化，保持 isinstance(nn.Linear)，PEFT 可正常包装为 LoRA。"""

    def __init__(self, in_features, out_features, bias=True, bits=8, group_size=64, device=None, dtype=None):
        super().__init__(in_features, out_features, bias=bias, device=device, dtype=dtype)
        self.qat_bits = int(bits)
        self.qat_group_size = int(group_size)

    def forward(self, input):
        w = FakeQuantSTE.apply(self.weight, self.qat_bits, self.qat_group_size)
        return F.linear(input, w, self.bias)


def quantize_named_linears(module, bits, group_size, prefix=''):
    """递归把 nn.Linear（除 lm_head / 输出头）替换为 QatLinear；返回替换数量。"""
    count = 0
    for name, child in list(module.named_children()):
        full = (prefix + '.' + name) if prefix else name
        if name in ('lm_head', 'output') or full.endswith('lm_head'):
            continue
        if isinstance(child, nn.Linear) and not isinstance(child, QatLinear):
            new = QatLinear(child.in_features, child.out_features, child.bias is not None,
                            bits=bits, group_size=group_size,
                            device=child.weight.device, dtype=child.weight.dtype)
            with torch.no_grad():
                new.weight.copy_(child.weight)
                if child.bias is not None:
                    new.bias.copy_(child.bias)
            setattr(module, name, new)
            count += 1
        else:
            count += quantize_named_linears(child, bits, group_size, full)
    return count


def resolve_lora_targets(model, spec):
    if spec and spec.lower() != 'all':
        return [s.strip() for s in spec.split(',') if s.strip()]
    suffixes = []
    for name, mod in model.named_modules():
        if isinstance(mod, nn.Linear) and not name.endswith('lm_head') and 'output' not in name.split('.'):
            leaf = name.split('.')[-1]
            if leaf not in suffixes:
                suffixes.append(leaf)
    return suffixes


# ── 数据 ──────────────────────────────────────────────────────────────────
def load_samples(path):
    if not os.path.exists(path):
        raise SystemExit('数据文件不存在: ' + path)
    text = open(path, 'r', encoding='utf-8').read().strip()
    if not text:
        raise SystemExit('数据文件为空: ' + path)
    try:
        obj = json.loads(text)
        if isinstance(obj, list):
            return [x for x in obj if isinstance(x, dict)]
    except Exception:
        pass
    out = []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            x = json.loads(line)
            if isinstance(x, dict):
                out.append(x)
        except Exception:
            continue
    return out


def sample_to_prompt_response(s, tokenizer):
    """把样本规整为 (prompt_text, response_text)；支持 messages / conversations / alpaca / text。"""
    msgs = None
    if isinstance(s.get('messages'), list) and s['messages']:
        msgs = s['messages']
    elif isinstance(s.get('conversations'), list) and s['conversations']:
        role_map = {'human': 'user', 'gpt': 'assistant', 'assistant': 'assistant', 'user': 'user',
                    'system': 'system', 'from': 'user', 'value': 'assistant'}
        msgs = []
        for m in s['conversations']:
            if not isinstance(m, dict):
                continue
            fr = str(m.get('from') or m.get('role') or 'human')
            role = role_map.get(fr, fr if fr in ('user', 'assistant', 'system') else 'user')
            content = m.get('value') if 'value' in m else m.get('content', '')
            msgs.append({'role': role, 'content': str(content)})
    if msgs:
        clean = []
        for m in msgs:
            if not isinstance(m, dict):
                continue
            role = str(m.get('role') or m.get('from') or 'user')
            if role in ('human',):
                role = 'user'
            if role in ('gpt',):
                role = 'assistant'
            if role == 'from':
                role = 'user'
            content = m.get('content') if 'content' in m else m.get('value', '')
            clean.append({'role': role, 'content': str(content)})
        if not clean:
            return None
        if len(clean) >= 2 and clean[-1]['role'] == 'assistant':
            prompt_msgs = clean[:-1]
            response = clean[-1]['content']
            prompt = ''
            try:
                if getattr(tokenizer, 'chat_template', None):
                    prompt = tokenizer.apply_chat_template(prompt_msgs, tokenize=False, add_generation_prompt=True)
            except Exception:
                prompt = ''
            if not prompt:
                prompt = '\n'.join(('%s: %s' % (m['role'], m['content'])) for m in prompt_msgs) + '\nassistant: '
            return prompt, response
        # 仅一条消息或末尾不是 assistant：整段作为文本预训练
        try:
            t = tokenizer.apply_chat_template(clean, tokenize=False, add_generation_prompt=False)
        except Exception:
            t = '\n'.join(('%s: %s' % (m['role'], m['content'])) for m in clean)
        return '', t
    if s.get('instruction') is not None or s.get('output') is not None:
        inst = str(s.get('instruction') or '')
        inp = str(s.get('input') or '')
        outp = str(s.get('output') or '')
        prompt = '### Instruction:\n' + inst + '\n'
        if inp:
            prompt += '\n### Input:\n' + inp + '\n'
        prompt += '\n### Response:\n'
        return prompt, outp
    if s.get('text') is not None:
        return '', str(s.get('text'))
    return None


def build_tokenized(samples, tokenizer, max_len):
    eos = tokenizer.eos_token or ''
    out = []
    skipped = 0
    for s in samples:
        pr = sample_to_prompt_response(s, tokenizer)
        if not pr:
            skipped += 1
            continue
        prompt, resp = pr
        if not resp.strip():
            skipped += 1
            continue
        ids_p = tokenizer(prompt, add_special_tokens=False)['input_ids'] if prompt else []
        ids_r = tokenizer(resp + eos, add_special_tokens=False)['input_ids']
        if not ids_r:
            skipped += 1
            continue
        if len(ids_p) >= max_len:
            ids_p = ids_p[:max_len - 1]
        ids_r = ids_r[:max_len - len(ids_p)]
        full = ids_p + ids_r
        labels = [-100] * len(ids_p) + ids_r
        if len(full) < 2:
            skipped += 1
            continue
        out.append({'input_ids': full, 'labels': labels})
    return out, skipped


def collate(batch, pad_id):
    maxlen = max(len(x['input_ids']) for x in batch)
    input_ids, labels, attn = [], [], []
    for x in batch:
        pad = maxlen - len(x['input_ids'])
        input_ids.append(x['input_ids'] + [pad_id] * pad)
        labels.append(x['labels'] + [-100] * pad)
        attn.append([1] * len(x['input_ids']) + [0] * pad)
    return (torch.tensor(input_ids, dtype=torch.long),
            torch.tensor(labels, dtype=torch.long),
            torch.tensor(attn, dtype=torch.long))


def main(argv=None):
    args = parse_args(argv)
    random.seed(args.seed)
    torch.manual_seed(args.seed)
    if torch.cuda.is_available() and args.device != 'cpu':
        device = 'cuda'
        torch.cuda.manual_seed_all(args.seed)
    else:
        device = 'cpu'
    if args.device and args.device not in ('', 'auto'):
        device = args.device

    from transformers import AutoModelForCausalLM, AutoTokenizer
    from peft import LoraConfig, get_peft_model

    dtype = torch.bfloat16 if device == 'cuda' and torch.cuda.is_bf16_supported() else (torch.float32 if device == 'cpu' else torch.float16)
    log('QAT start | bits=%d group=%d device=%s dtype=%s' % (args.bits, args.group_size, device, dtype))
    tok = AutoTokenizer.from_pretrained(args.model, trust_remote_code=True)
    try:
        model = AutoModelForCausalLM.from_pretrained(args.model, dtype=dtype, trust_remote_code=True)
    except TypeError:
        model = AutoModelForCausalLM.from_pretrained(args.model, torch_dtype=dtype, trust_remote_code=True)
    if tok.pad_token is None:
        tok.pad_token = tok.eos_token or tok.unk_token
    pad_id = tok.pad_token_id if tok.pad_token_id is not None else 0

    model.to(device)
    if args.grad_checkpoint:
        try:
            model.gradient_checkpointing_enable(gradient_checkpointing_kwargs={'use_reentrant': False})
        except TypeError:
            model.gradient_checkpointing_enable()
        try:
            model.enable_input_require_grads()
        except Exception:
            pass

    samples = load_samples(args.data)
    data, skipped = build_tokenized(samples, tok, args.max_len)
    if not data:
        raise SystemExit('没有可用样本（解析后 = 0，原始 = %d）' % len(samples))
    log('data samples=%d usable=%d skipped=%d max_len=%d' % (len(samples), len(data), skipped, args.max_len))

    # 1) 冻结全部基座参数，2) 用假量化 Linear 替换，3) 包裹 PEFT LoRA
    for p in model.parameters():
        p.requires_grad = False
    qn = quantize_named_linears(model, args.bits, args.group_size)
    log('fake-quant linear layers replaced: %d' % qn)
    if qn == 0:
        raise SystemExit('模型中没有可替换的 Linear 层（不是受支持的因果语言模型）')

    trainable = []
    if args.no_lora:
        # 全参 QAT：解冻替换后的 QatLinear 权重
        for name, mod in model.named_modules():
            if isinstance(mod, QatLinear):
                mod.weight.requires_grad = True
                if mod.bias is not None:
                    mod.bias.requires_grad = True
                trainable.append(mod.weight)
                if mod.bias is not None:
                    trainable.append(mod.bias)
    else:
        targets = resolve_lora_targets(model, args.lora_target)
        if not targets:
            raise SystemExit('无法解析 LoRA target modules')
        lcfg = LoraConfig(r=args.lora_rank, lora_alpha=args.lora_alpha,
                          target_modules=targets, lora_dropout=args.lora_dropout,
                          bias='none', task_type='CAUSAL_LM')
        model = get_peft_model(model, lcfg)
        trainable = [p for p in model.parameters() if p.requires_grad]
        if not trainable:
            raise SystemExit('LoRA 没有可训练参数（targets=%s）' % ','.join(targets))
        log('LoRA targets: %s | rank=%d alpha=%d' % (','.join(targets), args.lora_rank, args.lora_alpha))
    total_trainable = sum(p.numel() for p in trainable)
    log('trainable params: %d' % total_trainable)

    bs = max(1, args.batch_size)
    accum = max(1, args.grad_accum)
    steps_per_epoch = max(1, math.ceil(len(data) / (bs * accum)))
    total_steps = int(args.max_steps) if args.max_steps and args.max_steps > 0 else max(1, int(math.ceil(steps_per_epoch * args.epochs)))
    log('total steps=%d (steps/epoch=%d, epochs=%s)' % (total_steps, steps_per_epoch, args.epochs))

    opt = torch.optim.AdamW(trainable, lr=args.lr, weight_decay=0.01)
    warmup = max(0, min(args.warmup_steps, total_steps))

    def lr_at(step):
        if warmup > 0 and step < warmup:
            return args.lr * (step + 1) / warmup
        prog = (step - warmup) / max(1, total_steps - warmup)
        prog = min(1.0, max(0.0, prog))
        return args.lr * (0.1 + 0.9 * 0.5 * (1.0 + math.cos(math.pi * prog)))

    os.makedirs(args.output, exist_ok=True)
    rng = random.Random(args.seed)
    model.train()
    step = 0
    loss_sum = 0.0
    loss_cnt = 0
    micro_in_step = 0
    opt.zero_grad(set_to_none=True)
    t0 = time.time()
    last_loss = 0.0

    while step < total_steps:
        order = list(range(len(data)))
        rng.shuffle(order)
        for bi in range(0, len(order), bs * accum):
            if step >= total_steps:
                break
            micro = 0
            for mi in range(accum):
                start = bi + mi * bs
                if start >= len(order):
                    break
                chunk = [data[order[k]] for k in range(start, min(start + bs, len(order)))]
                ids, labels, attn = collate(chunk, pad_id)
                ids = ids.to(device); labels = labels.to(device); attn = attn.to(device)
                out = model(input_ids=ids, attention_mask=attn, labels=labels)
                loss = out.loss
                (loss / accum).backward()
                loss_sum += float(loss.detach().item())
                loss_cnt += 1
                last_loss = float(loss.detach().item())
                micro += 1
            if micro == 0:
                continue
            for pg in opt.param_groups:
                pg['lr'] = lr_at(step)
            torch.nn.utils.clip_grad_norm_(trainable, 1.0)
            opt.step()
            opt.zero_grad(set_to_none=True)
            step += 1
            micro_in_step = 0
            if step % max(1, args.logging_steps) == 0 or step == total_steps:
                avg = loss_sum / max(1, loss_cnt)
                loss_sum, loss_cnt = 0.0, 0
                ep = step / max(1, steps_per_epoch)
                log("{'loss': '%.4f', 'epoch': '%.2f'}" % (avg, ep))
                log('%d%%| %d/%d [%.1fs] loss=%.4f' % (int(step * 100 / total_steps), step, total_steps, time.time() - t0, avg))
            if args.save_steps and args.save_steps > 0 and step % args.save_steps == 0 and step < total_steps:
                ckpt = os.path.join(args.output, 'checkpoint-%d' % step)
                if args.no_lora:
                    os.makedirs(ckpt, exist_ok=True)
                    torch.save(model.state_dict(), os.path.join(ckpt, 'pytorch_model.bin'))
                else:
                    model.save_pretrained(ckpt)
                log('saved checkpoint: ' + ckpt)
            if step >= total_steps:
                break

    if args.no_lora:
        os.makedirs(args.output, exist_ok=True)
        torch.save(model.state_dict(), os.path.join(args.output, 'pytorch_model.bin'))
        log('saved full QAT state: ' + os.path.join(args.output, 'pytorch_model.bin'))
    else:
        model.save_pretrained(args.output)
    meta = {
        'method': 'qat', 'bits': args.bits, 'group_size': args.group_size,
        'steps': step, 'samples': len(data), 'skipped': skipped, 'epochs': args.epochs,
        'loss': last_loss, 'base_model': args.model, 'lora': (not args.no_lora),
        'lora_rank': args.lora_rank, 'lora_alpha': args.lora_alpha,
        'duration_sec': round(time.time() - t0, 2),
    }
    with open(os.path.join(args.output, 'qat_meta.json'), 'w', encoding='utf-8') as f:
        json.dump(meta, f, ensure_ascii=False, indent=2)
    log('QAT_DONE ' + json.dumps(meta, ensure_ascii=False))
    log('adapter_model.safetensors')  # 平台 refreshJobStatus 用该文件名判断产物完成
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        sys.exit(130)
