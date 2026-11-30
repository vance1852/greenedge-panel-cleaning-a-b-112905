import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// 项目边界纪律：只做合成遥测、配对测证与工单验收，不控制任何实体设备。
// 除回环网关测试外，业务模块不得引入 net/tls/http 等外联能力或下发指令的抽象。
const FORBIDDEN = [
  /node:net/,
  /node:tls/,
  /node:http/,
  /node:https/,
  /node:dgram/,
  /node:child_process/,
  /\bconnect\s*\(/,
  /createSocket/,
  /sendCommand/,
  /writeRegister/,
  /modbus/,
  /mqtt/,
];

test('业务模块不包含任何外联或设备控制能力', async () => {
  const files = (await readdir('.')).filter(
    name => name.endsWith('.mjs') && !name.endsWith('.test.mjs') && name !== 'wire.test.mjs'
  );
  const violations = [];
  for (const file of files) {
    const source = await readFile(file, 'utf8');
    for (const pattern of FORBIDDEN) {
      if (pattern.test(source)) violations.push(`${file}: ${pattern}`);
    }
  }
  assert.deepEqual(violations, []);
});

test('唯一网络使用是回环地址上的合成报文重放', async () => {
  const source = await readFile('wire.test.mjs', 'utf8');
  assert.ok(source.includes("host:'127.0.0.1'"));
  assert.ok(!/(^|\W)0\.0\.0\.0|(^|\W)[a-z0-9.-]+\.(com|cn|net|org)(\W|$)/.test(source));
});

test('网关编解码模块只做字节与 JSON 转换，没有连接抽象', async () => {
  const source = await readFile(join('.', 'wire-codec.mjs'), 'utf8');
  assert.ok(!source.includes('node:net'));
  assert.ok(!/createServer|connect\(/.test(source));
});
