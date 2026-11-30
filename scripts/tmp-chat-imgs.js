// 临时只读脚本：拉审批群最近消息+下载图片（用完即删）
process.env.FORM_ALERT_DISABLED = '1';
const config = require('../src/config');
const client = require('../src/feishu/client');
const fs = require('fs');
const path = require('path');

function parseContent(m) {
  try {
    return typeof m.body?.content === 'string' ? JSON.parse(m.body.content) : (m.body?.content || {});
  } catch { return {}; }
}

(async () => {
  const query = new URLSearchParams({
    container_id_type: 'chat',
    container_id: config.bot.chatId,
    sort_type: 'ByCreateTimeDesc',
    page_size: '50',
    end_time: String(Math.floor(Date.now() / 1000)),
  });
  const res = await client.requestAPI('GET', `/im/v1/messages?${query.toString()}`);
  if (res.code !== 0) throw new Error('拉取失败: ' + res.msg);
  const items = (res.data.items || []).slice(0, 40).reverse(); // 时间正序，取最近 40 条

  const imgDir = path.join(__dirname, '..', '.audit', 'imgs-' + Date.now());
  fs.mkdirSync(imgDir, { recursive: true });

  let n = 0;
  for (const m of items) {
    const ts = new Date(Number(m.create_time)).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
    const sender = m.sender?.sender_type === 'app' ? '🤖' : (m.sender?.id || '?').slice(-6);
    const c = parseContent(m);
    let text = '';
    if (m.msg_type === 'text') text = (c.text || '').replace(/\s+/g, ' ').slice(0, 120);
    else if (m.msg_type === 'image') text = '[图片]';
    else if (m.msg_type === 'post') {
      const parts = [];
      for (const row of c.content || []) for (const seg of row || []) {
        if (seg.text) parts.push(seg.text);
        else if (seg.tag === 'at') parts.push('@');
      }
      text = parts.join('').slice(0, 120);
    } else text = `[${m.msg_type}]`;
    console.log(`${ts} | ${sender} | ${text}`);

    if (m.msg_type === 'image') {
      n++;
      try {
        const buf = await client.downloadImage(m.message_id, c.image_key);
        const f = path.join(imgDir, `img-${n}-${Number(m.create_time)}.jpg`);
        fs.writeFileSync(f, buf);
        console.log(`   ↳ 已存 ${f} (${(buf.length / 1024).toFixed(0)}KB)`);
      } catch (e) { console.log('   ↳ 下载失败: ' + e.message.slice(0, 60)); }
    }
  }
  console.log('\n图片目录:', imgDir);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
