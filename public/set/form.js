const form = document.getElementById('set-form'),
  ok = document.getElementById('set-ok'),
  success = document.getElementById('set-success'),
  err = document.getElementById('set-error'),
  email = document.getElementById('set-email'),
  button = form.querySelector('button[type=submit]'),
  label = form.querySelector('.set-submit-label'),
  fallback = '送信できませんでした。時間をおいてもう一度お試しください。',
  busy = '短い時間に送信が続いたため受け付けを止めています。10分ほどおいてもう一度お試しください。';
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  err.textContent = '';
  email.removeAttribute('aria-invalid');
  email.removeAttribute('aria-describedby');
  if (!form.reportValidity()) return;
  const f = new FormData(form),
    idle = label.textContent;
  button.disabled = true;
  label.textContent = '送信しています';
  try {
    const r = await fetch('/api/set-requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({
        email: f.get('email'),
        plan: f.get('plan'),
        sets: f.get('sets'),
        useCase: f.get('useCase'),
        message: f.get('message') || undefined,
        consent: f.get('consent') === 'on',
        hp_field: f.get('hp_field') || undefined,
      }),
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok) {
      form.reset();
      form.hidden = true;
      ok.textContent = '登録しました。販売開始のお知らせをお送りします。';
      success.hidden = false;
      success.focus();
    } else if (r.status === 400 && data.error) {
      err.textContent = data.error;
      if (data.error.includes('メール')) {
        email.setAttribute('aria-invalid', 'true');
        email.setAttribute('aria-describedby', 'set-error');
        email.focus();
      } else err.focus();
    } else {
      err.textContent = r.status === 429 ? busy : fallback;
      err.focus();
    }
  } catch {
    err.textContent = fallback;
    err.focus();
  } finally {
    button.disabled = false;
    label.textContent = idle;
  }
});
