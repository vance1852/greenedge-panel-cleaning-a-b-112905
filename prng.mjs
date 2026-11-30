// 确定性伪随机源：所有合成遥测只依赖种子，保证同种子逐字节可复算、可重跑。
// 本项目不连接任何实体设备，随机数仅用于生成合成读数与报文分片。

export function hashSeed(input) {
  let h = 2166136261 >>> 0;
  const s = String(input);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function mulberry32(seed) {
  let a = (typeof seed === 'number' ? seed : hashSeed(seed)) >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function between(rng, min, max) {
  return min + rng() * (max - min);
}

export function round2(value) {
  return Math.round(value * 100) / 100;
}
