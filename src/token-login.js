const input = document.getElementById('token');
const statusEl = document.getElementById('status');
const submitBtn = document.getElementById('submit');
const cancelBtn = document.getElementById('cancel');

function setStatus(text, kind) {
  statusEl.textContent = text || '';
  statusEl.className = 'status' + (kind ? ' ' + kind : '');
}

async function submit() {
  const token = input.value.trim();
  if (!token) {
    setStatus('Paste the oauth_token value first.', 'error');
    input.focus();
    return;
  }
  submitBtn.disabled = true;
  cancelBtn.disabled = true;
  input.disabled = true;
  setStatus('Checking token…', 'busy');
  try {
    const res = await window.tokenLogin.submit(token);
    if (res && res.ok) {
      setStatus(res.username ? `Signed in as ${res.username}.` : 'Signed in.', 'ok');
      setTimeout(() => window.tokenLogin.close(), 900);
      return;
    }
    setStatus((res && res.error) || 'Sign-in failed.', 'error');
  } catch (err) {
    setStatus('Sign-in failed: ' + (err && err.message ? err.message : err), 'error');
  }
  submitBtn.disabled = false;
  cancelBtn.disabled = false;
  input.disabled = false;
  input.focus();
}

submitBtn.addEventListener('click', submit);
cancelBtn.addEventListener('click', () => window.tokenLogin.close());
document.getElementById('open-sc').addEventListener('click', () => window.tokenLogin.openSoundCloud());
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') submit();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') window.tokenLogin.close();
});
input.focus();
