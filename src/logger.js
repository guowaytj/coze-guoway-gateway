const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

function stringify(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return `${value.name}: ${value.message}`;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * 极简 logger：级别过滤 + 密钥脱敏。
 * secrets 里任何 >=6 字符的串在输出中都会被替换为 ***。
 */
export function createLogger({ level = 'info', prefix = '', secrets = [] } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const secretList = secrets.filter((s) => typeof s === 'string' && s.length >= 6);

  const scrub = (text) => {
    let out = text;
    for (const secret of secretList) out = out.split(secret).join('***');
    return out;
  };

  const emit = (lvl, args) => {
    if (LEVELS[lvl] < threshold) return;
    const body = args.map(stringify).join(' ');
    const line = `${new Date().toISOString()} ${lvl.toUpperCase().padEnd(5)} ${prefix}${body}`;
    const target = lvl === 'debug' ? console.log : console[lvl];
    target(scrub(line));
  };

  return {
    level,
    debug: (...a) => emit('debug', a),
    info: (...a) => emit('info', a),
    warn: (...a) => emit('warn', a),
    error: (...a) => emit('error', a),
    child: (childPrefix) => createLogger({ level, prefix: `${prefix}${childPrefix}`, secrets: secretList }),
  };
}
