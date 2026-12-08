const status = document.querySelector('#status');
const retry = document.querySelector('#retry');
retry.onclick = () => location.reload();
function unavailable() {
  status.textContent = '暂时无法连接模型指纹服务。';
  retry.hidden = false;
}
const timer = setTimeout(unavailable, 6000);
async function connect() {
  await window.magpie?.ready;
  const service = window.magpie?.service;
  if (typeof service === 'string' && /^https?:\/\//.test(service)) {
    location.replace(service);
    return;
  }
  const saved = await window.magpie?.options?.get?.();
  const customPort = Number(saved?.port);
  const port = Number.isInteger(customPort) && customPort >= 1024 && customPort <= 65535 ? customPort : 45676;
  clearTimeout(timer);
  status.textContent = '正在连接本机模型指纹服务…';
  retry.hidden = true;
  const url = `http://127.0.0.1:${port}/`;
  // WebKit can leave the boot document in place if the service is still starting.
  const deadline = performance.now() + 9000;
  while (performance.now() < deadline) {
    const response = await fetch(url + 'style.css', { method: 'HEAD', credentials: 'omit', redirect: 'error',
      signal: AbortSignal.timeout(750) }).catch(() => null);
    if (response?.ok && response.headers.get('content-type')?.startsWith('text/css')) {
      location.replace(url);
      return;
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  unavailable();
}
connect().catch(unavailable).finally(() => clearTimeout(timer));
