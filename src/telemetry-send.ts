import { postReport } from './telemetry-post.js';

try {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const { endpoint, body } = JSON.parse(input);
  await postReport(endpoint, body);
} catch {}
