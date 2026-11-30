// 网关报文编解码：通道消息按换行分隔的 JSON 编码，TCP 分片边界没有消息含义。
// 只在回环地址上重放合成字节，不向任何实体设备发送指令。

export function encodeMessage(envelope) {
  return Buffer.from(JSON.stringify(envelope) + '\n', 'utf8');
}

// 每条连接对应一个分片数组（十六进制），连接内消息按 session 聚合，与 wire.json 约定一致。
export function encodeSessions(envelopes, { splitEvery = 40, rng } = {}) {
  const groups = new Map();
  let index = 0;
  for (const envelope of envelopes) {
    const key = envelope.session ?? `s${index++}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(encodeMessage(envelope));
  }
  const sessions = [];
  for (const bytes of groups.values()) {
    const stream = Buffer.concat(bytes);
    const chunks = [];
    let cursor = 0;
    while (cursor < stream.length) {
      const step = rng
        ? Math.min(stream.length - cursor, 2 + Math.floor(rng() * splitEvery))
        : splitEvery;
      chunks.push(stream.subarray(cursor, cursor + step).toString('hex'));
      cursor += step;
    }
    sessions.push(chunks);
  }
  return sessions;
}

function decodeBuffers(buffers) {
  const text = Buffer.concat(buffers).toString('utf8');
  const lines = text.split('\n');
  const messages = [];
  // 最后一段若非完整行则报错：截断报文不得静默丢弃。
  const tail = lines.pop();
  for (const line of lines) {
    if (line.length === 0) continue;
    messages.push(JSON.parse(line));
  }
  if (tail.length > 0) throw new Error('报文流在消息中途截断');
  return messages;
}

// 逐连接解码：输入 wire.json 形态的十六进制分片二维数组。
export function decodeSessions(sessions) {
  const messages = [];
  for (const chunks of sessions) {
    messages.push(...decodeBuffers(chunks.map(c => Buffer.from(c, 'hex'))));
  }
  return messages;
}

// 流式解码：按任意分片边界喂入字节，与真实 TCP 到达方式一致。
export function createStreamDecoder(onMessage) {
  let buffered = Buffer.alloc(0);
  return {
    push(chunk) {
      buffered = Buffer.concat([buffered, chunk]);
      let newline;
      while ((newline = buffered.indexOf(0x0a)) !== -1) {
        const line = buffered.subarray(0, newline);
        buffered = buffered.subarray(newline + 1);
        if (line.length > 0) onMessage(JSON.parse(line.toString('utf8')));
      }
    },
    end() {
      if (buffered.length > 0) throw new Error('报文流在消息中途截断');
    },
  };
}
