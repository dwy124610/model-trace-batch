const status = document.querySelector('#status');
const retry = document.querySelector('#retry');
retry.onclick = () => location.reload();
async function connect() {
  await window.magpie.ready;
  const saved = await window.magpie.options.get();
  const port = Number(saved?.port ?? 45676);
  const service = new URL(window.magpie.service || `http://127.0.0.1:${port}/`);
  if (!['127.0.0.1', 'localhost'].includes(service.hostname)) {
    location.replace(service);
    return;
  }
  service.hostname = '127.0.0.1';
  for (let i = 0; i < 25; i++) {
    const ping = await fetch(new URL('style.css', service), { cache: 'no-store', method: 'HEAD',
      signal: AbortSignal.timeout(500), redirect: 'error' }).catch(() => null);
    if (ping?.ok && ping.headers.get('content-type')?.startsWith('text/css')) {
      location.replace(service);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw new Error('unavailable');
}
connect().catch(() => { status.textContent = '暂时无法连接模型指纹服务。'; retry.hidden = false; });
