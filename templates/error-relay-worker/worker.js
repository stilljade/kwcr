const limits = { version: 64, command: 32, nodeVersion: 64, platform: 32, arch: 32,
  errorName: 64, errorCode: 64, message: 1024, stack: 8192 };
const feedbackLimits = { category: 7, version: 64, platform: 32, arch: 32, nodeVersion: 64, contact: 200, message: 4000 };
const semver = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-((?:[\w-]+\.)*[\w-]+))?(?:\+[\w-]+(?:\.[\w-]+)*)?$/;
function validFeedback({ version, category, message }) {
  const match = semver.exec(version);
  return match && !version.includes('_') && !match[1]?.split('.').some(id => /^0\d+$/.test(id))
    && ['bug', 'feature', 'ux', 'other'].includes(category) && message.trim();
}
const clients = new Map();
const reply = status => new Response(null, { status });

function allowed(ip, now) {
  const previous = clients.get(ip);
  if (previous && previous.until > now) return ++previous.count <= 5;
  if (clients.size >= 4096) {
    for (const [key, value] of clients) if (value.until <= now) clients.delete(key);
    if (clients.size >= 4096) return false;
  }
  clients.set(ip, { count: 1, until: now + 60000 });
  return true;
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    const feedback = path === '/feedback';
    if (!feedback && path !== '/report') return reply(404);
    if (request.method !== 'POST') return reply(405);
    if (Number(request.headers.get('content-length')) > 16384) return reply(413);
    if (!/^application\/json(?:;|$)/i.test(request.headers.get('content-type') || '')) return reply(415);
    if (!allowed(request.headers.get('CF-Connecting-IP') || 'unknown', Date.now())) return reply(429);
    let report;
    try {
      const buffer = new Uint8Array(16384);
      let length = 0;
      for await (const chunk of request.body) {
        if (length + chunk.length > buffer.length) return reply(413);
        buffer.set(chunk, length);
        length += chunk.length;
      }
      report = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)));
    } catch { return reply(400); }
    const fields = feedback ? feedbackLimits : limits;
    if (feedback && report && typeof report === 'object' && !Object.hasOwn(report, 'contact')) report.contact = '';
    if (!report || Object.keys(report).length !== Object.keys(fields).length) return reply(400);
    for (const [key, max] of Object.entries(fields)) {
      if (typeof report[key] !== 'string') return reply(400);
      if (report[key].length > max) return reply(feedback && key !== 'category' ? 413 : 400);
      report[key] = report[key].replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
    }
    if (feedback ? !validFeedback(report) : !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(report.version) || !/^[A-Za-z]+$/.test(report.errorName)) return reply(400);
    if (!env.RESEND_API_KEY || !env.ALERT_EMAIL) return reply(503);
    try {
      const result = await fetch('https://api.resend.com/emails', {
        method: 'POST', headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: env.FROM_EMAIL || 'onboarding@resend.dev', to: [env.ALERT_EMAIL],
          subject: feedback ? '[kwcr-feedback] v' + report.version + ' [' + report.category + ']'
            : '[kwcr-error] v' + report.version + ' ' + report.errorName,
          text: Object.keys(fields).map(key => key + ': ' + report[key]).join('\n'),
        }),
      });
      return reply(result.ok ? 204 : 502);
    } catch { return reply(502); }
  },
};
