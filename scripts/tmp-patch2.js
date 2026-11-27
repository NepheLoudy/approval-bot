// 一次性：stub-test-delivery 两段漂移断言改 v109-D 幂等口径（用完即删）
const fs = require('fs');
const FILE = 'scripts/stub-test-delivery.js';
let s = fs.readFileSync(FILE, 'utf8');

const a1old = `  uploaded.length = 0;
  const driftRes = await batchService.regenerateBatchFiles('27漂移批次1');
  assert.deepEqual(
    driftRes.amountDrift && { recorded: driftRes.amountDrift.recorded, current: Math.round(driftRes.amountDrift.current * 100) / 100 },
    { recorded: 999, current: 112.93 },
    'regen 金额与锁定值不一致时返回 amountDrift{recorded,current}'
  );`;
const a1new = `  uploaded.length = 0;
  const driftRes = await batchService.regenerateBatchFiles('27漂移批次1');
  assert.deepEqual(
    driftRes.amountDrift && { recorded: driftRes.amountDrift.recorded, current: Math.round(driftRes.amountDrift.current * 100) / 100 },
    { recorded: 999, current: 112.93 },
    'regen 金额与锁定值不一致时返回 amountDrift{recorded,current}'
  );
  // v109-D：漂移时顺带刷新「张数/金额合计」为现值（异步补采并票后批次表与台账/额度同源）
  assert.equal(
    Number(batchRows.find(b => b.record_id === 'bat_drift').fields['金额合计']),
    112.93,
    '漂移时批次表金额合计刷新为实际值（v109）'
  );`;
if (!s.includes(a1old)) { console.log('A1 anchor NOT FOUND'); process.exit(1); }
s = s.replace(a1old, a1new);

const a2old = `  const driftReply = await chatServiceFresh.executeCommand('/approval-batch', ['regen', '27漂移批次1']);
  assert.match(driftReply, /⚠️ regen 后金额合计 ¥112\.93 与批次锁定值 ¥999\.00 不一致/, 'regen 回执带金额漂移警示');`;
const a2new = `  const driftReply = await chatServiceFresh.executeCommand('/approval-batch', ['regen', '27漂移批次1']);
  // v109-D 幂等语义：首次 regen 已把批次表金额刷新为实际值——二次 regen 无漂移警示是正确行为
  // （漂移警示的首次暴露已由上一段 driftRes.amountDrift 断言覆盖）
  assert.ok(!/金额合计.*不一致/.test(driftReply), '二次 regen 无漂移警示（批次表已同步）');`;
if (!s.includes(a2old)) { console.log('A2 anchor NOT FOUND'); process.exit(1); }
s = s.replace(a2old, a2new);

fs.writeFileSync(FILE, s);
console.log('两段断言已改');
