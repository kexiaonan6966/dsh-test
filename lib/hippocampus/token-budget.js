// 局部文字的可重复估算。ASCII 按连续片段计，汉字和标点至少 1，扩展字符按码点处理。
// 不假定宿主 estimateMessage 使用了当前模型的分词器。
export function estimateTokens(text) {
  let count = 0, run = 0;
  for (const c of String(text ?? '')) {
    const n = c.codePointAt(0);
    if (n >= 32 && n < 127) {
      if (run++ % 3 === 0) count++;
    } else {
      run = 0;
      count += n > 0xffff ? 3 : 1;
    }
  }
  return count;
}

export const TOKEN_DEFAULTS = Object.freeze({
  total:2400, window:900, direct:800, handoff:240, recent:180, connect:100, group:180,
  summary:1200, delta:true
});
export const LAYERS = ['window','direct','handoff','recent','connect','group'];

export function tokenSettings(raw, strict = false) {
  if (strict && (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      Object.keys(raw).some(key=>!Object.hasOwn(TOKEN_DEFAULTS,key)))) throw new Error('请提交完整的 Token 设置');
  const result = {};
  for (const [key,fallback] of Object.entries(TOKEN_DEFAULTS)) {
    const value = raw?.[key];
    const valid = key === 'delta' ? typeof value === 'boolean' : Number.isSafeInteger(value)
      && value >= (key === 'total' || key === 'summary' ? 128 : 0) && value <= (key === 'summary' ? 4096 : 8192);
    if (!valid && strict) throw new Error('请检查 Token 设置的范围和格式');
    result[key] = valid ? value : fallback;
  }
  return result;
}
