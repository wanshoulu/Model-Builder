#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本地 embedding 脚本（被 routes/embedding-dedup.js 以子进程方式调用）。

stdin: {"model": "...", "texts": ["...", ...], "batchSize": 16, "pooling": "mean"|"cls"|""}
stdout: {"vectors": [[...], ...], "dim": N, "backend": "sentence_transformers"|"transformers",
         "model": "...", "pooling": "mean"|"cls", "device": "cpu"|"cuda"}
stderr: 进度/警告（Node 端只在失败时读取尾部用于报错）

后端优先级：
  1) sentence_transformers（若已安装）——按其模型配置做池化与归一化；
  2) transformers + torch —— 手写池化（默认 mean；名称含 bge 时默认 cls，对齐 BGE 官方用法），
     输出做 L2 归一化，与 Node 端 normalizeVec 一致。
失败时向 stderr 打印错误并以非 0 退出。
"""
import json
import sys


def fail(msg, code=1):
    sys.stderr.write(str(msg) + "\n")
    sys.stderr.flush()
    sys.exit(code)


def main():
    try:
        req = json.load(sys.stdin)
    except Exception as e:  # noqa: BLE001
        fail("stdin 不是合法 JSON: %s" % e, 2)
    model = str(req.get("model") or "").strip()
    texts = req.get("texts")
    if not model:
        fail("缺少 model 参数（本地模型目录或 HuggingFace 名称）", 2)
    if not isinstance(texts, list) or not texts:
        fail("texts 必须是非空字符串数组", 2)
    texts = [str(t) for t in texts]
    try:
        batch_size = int(req.get("batchSize") or 16)
    except Exception:  # noqa: BLE001
        batch_size = 16
    batch_size = max(1, min(256, batch_size))
    pooling = str(req.get("pooling") or "").strip().lower()
    if pooling not in ("", "mean", "cls"):
        pooling = ""
    device = str(req.get("device") or "").strip().lower()

    try:
        import sentence_transformers  # noqa: F401
    except Exception:  # noqa: BLE001
        sentence_transformers = None

    if sentence_transformers is not None:
        try:
            from sentence_transformers import SentenceTransformer
            try:
                import torch
                dev = device or ("cuda" if torch.cuda.is_available() else "cpu")
            except Exception:  # noqa: BLE001
                dev = device or "cpu"
            mdl = SentenceTransformer(model, device=dev)
            vecs = mdl.encode(
                texts,
                batch_size=batch_size,
                normalize_embeddings=True,
                convert_to_numpy=True,
                show_progress_bar=False,
            )
            vectors = [[float(x) for x in v] for v in vecs]
            out = {
                "vectors": vectors,
                "dim": len(vectors[0]) if vectors else 0,
                "backend": "sentence_transformers",
                "model": model,
                "pooling": "st-config",
                "device": dev,
            }
            sys.stdout.write(json.dumps(out))
            return
        except SystemExit:
            raise
        except Exception as e:  # noqa: BLE001
            # sentence_transformers 已安装但加载失败时，回退到 transformers 路径再试一次
            sys.stderr.write("[local-embed] sentence_transformers 失败，回退 transformers: %s\n" % e)

    try:
        import torch
        from transformers import AutoModel, AutoTokenizer
    except Exception as e:  # noqa: BLE001
        fail("缺少本地 embedding 依赖：请安装 sentence-transformers 或 transformers + torch（%s）" % e)

    mode = pooling or ("cls" if "bge" in model.lower() else "mean")
    dev = device or ("cuda" if torch.cuda.is_available() else "cpu")
    try:
        tok = AutoTokenizer.from_pretrained(model)
        mdl = AutoModel.from_pretrained(model)
        mdl = mdl.to(dev)
        mdl.eval()
    except Exception as e:  # noqa: BLE001
        fail("加载本地模型失败（%s）：%s" % (model, e))

    vectors = []
    with torch.no_grad():
        for i in range(0, len(texts), batch_size):
            batch = texts[i:i + batch_size]
            enc = tok(batch, padding=True, truncation=True, max_length=512, return_tensors="pt")
            enc = {k: v.to(dev) for k, v in enc.items()}
            out = mdl(**enc)
            h = out.last_hidden_state
            if mode == "cls":
                pooled = h[:, 0]
            else:
                mask = enc.get("attention_mask")
                if mask is None:
                    pooled = h.mean(dim=1)
                else:
                    m = mask.unsqueeze(-1).to(h.dtype)
                    pooled = (h * m).sum(dim=1) / m.sum(dim=1).clamp(min=1e-9)
            pooled = torch.nn.functional.normalize(pooled, p=2, dim=1)
            vectors.extend([[float(x) for x in row] for row in pooled.cpu().tolist()])

    out = {
        "vectors": vectors,
        "dim": len(vectors[0]) if vectors else 0,
        "backend": "transformers",
        "model": model,
        "pooling": mode,
        "device": dev,
    }
    sys.stdout.write(json.dumps(out))


if __name__ == "__main__":
    main()
