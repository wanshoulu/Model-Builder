/**
 * 语义去重阈值自动推荐测试（dataset-tools 质量漏斗 ④）：
 *  - 结果里始终带 suggestedThreshold（候选阈值之一）与 similarityCounts 分布
 *  - 没有近似重复样本时回落到默认 0.85
 *  - 存在明显的高相似重复簇时，建议阈值落在簇边界
 *  - 合并策略下同样输出建议
 */
'use strict';
const assert = require('assert');
const DT = require('../routes/dataset-tools');

let passed = 0, failed = 0;
function check(name, fn) {
  try { fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; console.log('  FAIL ' + name + ' → ' + e.message); }
}
const CANDS = [0.6, 0.7, 0.75, 0.8, 0.85, 0.9, 0.92, 0.95, 0.98];
function semStage(rep) { return (rep.stages || []).filter(s => s.stage === 'semantic_dedup')[0]; }

const nearA = { instruction: '请介绍一下你的训练数据来源和评估方法', output: '我们的训练数据来自公开语料和内部审核过的业务问答记录，评估方法包括自动指标和人工抽检能力。' };
const nearB = { instruction: nearA.instruction, output: nearA.output.slice(0, -1) + '！' };

function distinct(n) {
  const tails = ['天气晴朗适合户外活动', '编程语言各有不同的适用场景', '城市交通规划需要长期投入', '学术论文写作强调逻辑与证据',
    '海洋生态系统的平衡十分脆弱', '历史研究需要辨别史料真伪', '音乐作品的情感表达方式多样', '体育运动有助于身心健康',
    '农业生产依赖气候与土壤条件', '建筑设计要兼顾美观与实用'];
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push({ instruction: '问题' + i + '：' + tails[i % tails.length], output: '回答' + i + '：' + tails[(i + 3) % tails.length] + '，第' + i + '号说明' });
  }
  return out;
}

check('无近似重复时给出默认建议 0.85 且带分布', function () {
  const rep = DT.qualityFunnel(distinct(10), { targetKind: 'sft' });
  const st = semStage(rep);
  assert.ok(st, '缺少 semantic_dedup 阶段');
  assert.strictEqual(typeof st.suggestedThreshold, 'number');
  assert.strictEqual(st.suggestedThreshold, 0.85);
  assert.ok(st.similarityCounts && typeof st.similarityCounts === 'object');
  assert.strictEqual(st.similarityCounts['0.95'], 0);
});

check('高相似重复簇：建议阈值落在簇边界（≥0.9）', function () {
  const rep = DT.qualityFunnel([nearA, nearB].concat(distinct(8)), { targetKind: 'sft' });
  const st = semStage(rep);
  assert.ok(st, '缺少 semantic_dedup 阶段');
  assert.ok(st.removed >= 1, '近似重复未被拦截');
  assert.ok(CANDS.indexOf(st.suggestedThreshold) >= 0, '建议值不在候选集：' + st.suggestedThreshold);
  assert.ok(st.suggestedThreshold >= 0.9, '建议值应落在高相似簇边界，实际 ' + st.suggestedThreshold);
  assert.ok(st.similarityCounts['0.6'] >= 1);
});

check('合并策略下同样输出建议', function () {
  const rep = DT.qualityFunnel([nearA, nearB].concat(distinct(8)), { targetKind: 'sft', dedupStrategy: 'merge' });
  const st = semStage(rep);
  assert.ok(st && typeof st.suggestedThreshold === 'number');
  assert.strictEqual(st.strategy, 'merge');
  assert.ok(rep.mergedCount >= 1);
});

check('阈值 1.01 关闭语义去重时仍保留建议（仅作提示）', function () {
  const rep = DT.qualityFunnel([nearA, nearB].concat(distinct(8)), { targetKind: 'sft', semanticThreshold: 1.01 });
  const st = semStage(rep);
  assert.ok(st && typeof st.suggestedThreshold === 'number');
  assert.strictEqual(st.removed, 0);
});

console.log('\n=== 结果：' + passed + ' passed, ' + failed + ' failed ===');
process.exit(failed ? 1 : 0);
