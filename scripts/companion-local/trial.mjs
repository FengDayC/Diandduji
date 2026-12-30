import { connectCompanion } from './companion.js';

const button = document.querySelector('#ddj-share');
const status = document.querySelector('#ddj-status');
const notice = document.querySelector('#ddj-notice');
let session;

function stop(message = '本机试读 · 未共享') {
  session?.abort();
  session = undefined;
  status.textContent = message;
  button.textContent = '开始共享';
  button.removeAttribute('data-sharing');
  button.disabled = false;
}

button.onclick = () => {
  if (session) return stop();
  notice.returnValue = '';
  notice.showModal();
};

notice.onclose = async () => {
  if (notice.returnValue !== 'allow' || session) return;
  button.disabled = true;
  status.textContent = '正在连接…';
  const current = new AbortController();
  session = current;
  try {
    await connectCompanion(globalThis.reader.view, document.title, '__GRANT__', current.signal,
      () => stop('已断开 · 可重新共享'));
    if (current.signal.aborted) return;
    button.disabled = false;
    button.dataset.sharing = 'true';
    button.textContent = '停止共享';
    status.textContent = '本机共享中';
  } catch {
    stop('连接失败 · 请查看终端');
  }
};

document.querySelector('#ddj-book').onclick = () => {
  stop();
  location.replace('/reader.html');
};
