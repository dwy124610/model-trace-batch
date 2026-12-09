const status = document.querySelector('#status');
const retry = document.querySelector('#retry');
retry.onclick = () => location.reload();
function unavailable() {
  status.textContent = '暂时无法连接 gpt 降智指纹服务。';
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
  status.textContent = '正在连接本机 gpt 降智指纹服务…';
  // Magpie's sandbox lets this document navigate its own frame without opening network access.
  location.replace(`http://127.0.0.1:${port}/`);
}
connect().catch(() => { clearTimeout(timer); unavailable(); });
