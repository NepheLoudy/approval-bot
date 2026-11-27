// 一次性：stub-test-delivery A2 断言行级替换（v109-D 幂等口径，用完即删）
const fs = require('fs');
const FILE = 'scripts/stub-test-delivery.js';
const lines = fs.readFileSync(FILE, 'utf8').split(/\r?\n/);

const startIdx = lines.findIndex(l => l.includes("assert.match(driftReply, /⚠️ regen 后金额合计"));
if (startIdx < 0) { console.log('A2 start line NOT FOUND'); process.exit(1); }
// 找到该 assert 块的结束行（'金额漂移备注留痕' 那行之后的 });
let endIdx = -1;
for (let i = startIdx; i < lines.length; i++) {
  if (lines[i].includes("'金额漂移备注留痕'")) { endIdx = i; break; }
}
if (endIdx < 0) { console.log('A2 end line NOT FOUND'); process.exit(1); }
// endIdx 行应包含 ');'（assert.ok 结束）——向后找收尾行
let closeIdx = endIdx;
while (closeIdx < lines.length && !lines[closeIdx].includes(');')) closeIdx++;

const replacement = [
  "  // v109-D 幂等语义：首次 regen 已把批次表金额刷新为实际值——二次 regen 无漂移警示是正确行为",
  "  assert.ok(!/金额合计.*不一致/.test(driftReply), '二次 regen 无漂移警示（批次表已同步）');",
  "  assert.ok(",
  "    String(batchRows.find(b => b.record_id === 'bat_drift').fields['备注'] || '').includes('已按实际刷新张数/金额'),",
  "    '金额漂移备注留痕（v109 刷新口径）'",
  "  );",
];
lines.splice(startIdx, closeIdx - startIdx + 1, ...replacement);
fs.writeFileSync(FILE, lines.join('\n'));
console.log('A2 行级替换完成（替换', closeIdx - startIdx + 1, '行 →', replacement.length, '行）');
