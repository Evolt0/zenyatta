const form = document.querySelector('#login');
const password = document.querySelector('#password');
const error = document.querySelector('#error');
form.addEventListener('submit', async event => {
  event.preventDefault();
  const button = form.querySelector('button');
  button.disabled = true;
  error.hidden = true;
  try {
    const response = await fetch('/api/login', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: password.value }) });
    if (!response.ok) throw new Error((await response.json()).error);
    password.value = '';
    location.reload();
  } catch (e) {
    error.textContent = e instanceof TypeError ? '未能连接到本机服务。' : e.message || '登录未完成。';
    error.hidden = false;
    password.select();
  } finally { button.disabled = false; }
});
