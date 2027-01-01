export async function postReport(endpoint: string, body: string) {
  try {
    const response = await fetch(endpoint, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body,
      redirect: 'error', signal: AbortSignal.timeout(2500),
    });
    await response.body?.cancel();
  } catch {}
}
