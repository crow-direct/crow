import { button, dialog } from './brand/kit.mjs';

export const JOIN_URL = 'https://join.crow.direct/early-access';

const DRAWER_HTML = dialog({
  id: 'join-drawer',
  titleId: 'drawer-title',
  title: 'Get in touch',
  formHtml: '<p class="ck-dialog-lede"><span>Tell us what your agents buy or sell,</span> <span>and we’ll help you set it up.</span></p>'
    + '<label class="ck-label" for="drawer-name">Name</label>'
    + '<input class="ck-field" id="drawer-name" name="name" autocomplete="name" maxlength="100">'
    + '<label class="ck-label" for="drawer-email">Email</label>'
    + '<input class="ck-field" id="drawer-email" name="email" type="email" autocomplete="email" spellcheck="false" required aria-describedby="drawer-error">'
    + '<p class="ck-error" id="drawer-error" role="alert"></p>'
    + '<label class="ck-label" for="drawer-note">Message <span>(optional)</span></label>'
    + '<textarea class="ck-field" id="drawer-note" name="note" rows="4" maxlength="2000"></textarea>'
    + '<input class="ck-hp" name="company" tabindex="-1" autocomplete="off" aria-hidden="true">'
    + '<p class="ck-dialog-msg" role="status"></p>'
    + button({ label: 'Send', type: 'submit' }),
});

export const drawerScript = (): string => String.raw`(function () {
  var opens = document.querySelectorAll('[data-join]');
  if (!opens.length || typeof HTMLDialogElement !== 'function') return; // the controls stay links
  var box = document.createElement('div');
  box.innerHTML = ${JSON.stringify(DRAWER_HTML)};
  var d = box.firstChild;
  document.body.appendChild(d);
  var form = d.querySelector('form'), name = d.querySelector('#drawer-name'), email = d.querySelector('#drawer-email'), note = d.querySelector('#drawer-note'), error = d.querySelector('.ck-error'), msg = d.querySelector('.ck-dialog-msg'), send = d.querySelector('.ck-btn'), opener = null;
  var done = document.createElement('div');
  done.className = 'ck-dialog-done'; done.hidden = true;
  done.innerHTML = '<h2 class="ck-dialog-title" tabindex="-1">Thank you</h2><p class="ck-dialog-lede"></p><button class="ck-btn" type="button">Close</button>';
  d.appendChild(done);
  var phone = window.matchMedia('(max-width: 640px)'), head = d.querySelector('.ck-dialog-head'), title = d.querySelector('.ck-dialog-title');
  title.tabIndex = -1;
  var say = function (text) { error.textContent = text; if (text) { email.setAttribute('aria-invalid', 'true'); email.focus(); } else email.removeAttribute('aria-invalid'); };
  var show = function () {
    if (d.open) return;
    form.hidden = false; done.hidden = true; say(''); msg.textContent = '';
    d.showModal();
    (phone.matches ? title : name).focus(); // a phone's keyboard waits for a tap
  };
  var open = function (e) { e.preventDefault(); e.stopPropagation(); opener = e.currentTarget; show(); };
  var linked = function () { if (/^#(get-in-touch|join-form)$/.test(location.hash)) { show(); requestAnimationFrame(function () { window.scrollTo(0, 0); }); } }; // join-form: the link older pages carry
  for (var i = 0; i < opens.length; i++) opens[i].addEventListener('click', open);
  window.addEventListener('hashchange', linked);
  var close = function () { d.close(); };
  d.querySelector('.ck-dialog-close').addEventListener('click', close);
  done.querySelector('button').addEventListener('click', close);
  var outside = false; // a press that starts and ends outside the sheet
  d.addEventListener('pointerdown', function (e) { outside = e.target === d; });
  d.addEventListener('click', function (e) { if (outside && e.target === d) d.close(); });
  d.addEventListener('close', function () { if (opener) opener.focus(); });
  var from = null, moved = 0, since = 0; // on a phone the sheet follows the finger: a pull of 90 px or a quick flick closes it
  head.addEventListener('pointerdown', function (e) { if (!phone.matches || e.target.closest('button')) return; from = e.clientY; moved = 0; since = Date.now(); head.setPointerCapture(e.pointerId); d.style.transition = 'none'; });
  head.addEventListener('pointermove', function (e) { if (from === null) return; moved = e.clientY - from; d.style.translate = '0 ' + (moved < 0 ? -1.6 * Math.sqrt(-moved) : moved) + 'px'; });
  var drop = function (e) { if (from === null) return; from = null; d.style.transition = ''; d.style.translate = ''; if (e.type === 'pointerup' && (moved > 90 || (moved > 12 && moved / Math.max(1, Date.now() - since) > 0.4))) d.close(); };
  head.addEventListener('pointerup', drop); head.addEventListener('pointercancel', drop);
  form.addEventListener('input', function () { say(''); msg.textContent = ''; });
  form.addEventListener('submit', function (e) {
    e.preventDefault(); msg.textContent = '';
    var address = email.value.trim(), wrote = name.value.trim() !== '' || note.value.trim() !== '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(address)) { say('Enter your email, like you@company.com.'); return; }
    send.setAttribute('aria-busy', 'true'); send.disabled = true; send.textContent = 'Sending…';
    fetch('${JOIN_URL}', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: address, name: name.value, note: note.value, company: form.company.value, page: location.pathname }) })
      .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, b: b || {} }; }); })
      .then(function (x) {
        if (!x.ok) { msg.textContent = x.b.error || 'That didn’t go through. Please try again.'; return; }
        if (wrote && !x.b.message) { msg.textContent = 'We have your address, but not your message. Please try again later.'; return; }
        done.querySelector('p').textContent = 'We’ll reply to ' + address + '.';
        form.reset(); form.hidden = true; done.hidden = false; done.querySelector('h2').focus();
      })
      .catch(function () { msg.textContent = 'That didn’t go through. Check your connection and try again.'; })
      .then(function () { send.removeAttribute('aria-busy'); send.disabled = false; send.textContent = 'Send'; });
  });
  linked();
})();
`;
