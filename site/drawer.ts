import { button, dialog } from './brand/kit.mjs';

export const JOIN_URL = 'https://join.crow.direct/early-access';

const DRAWER_HTML = dialog({
  id: 'join-drawer',
  titleId: 'drawer-title',
  title: 'Request early access',
  formHtml: '<p class="ck-dialog-lede">Crow is in early access on test money. Leave your work email and we will write when your team can start.</p>'
    + '<label class="ck-dialog-label" for="drawer-email">Work email</label>'
    + '<input id="drawer-email" name="email" type="email" autocomplete="email" required placeholder="you@company.com">'
    + '<input class="ck-hp" name="company" tabindex="-1" autocomplete="off" aria-hidden="true">'
    + button({ label: 'Request early access', type: 'submit' })
    + '<p class="ck-dialog-msg" role="status"></p>',
});

export const drawerScript = (): string => String.raw`(function () {
  var opens = document.querySelectorAll('[data-join]');
  if (!opens.length || typeof HTMLDialogElement !== 'function') return; // the controls stay links to a visible form
  var box = document.createElement('div');
  box.innerHTML = ${JSON.stringify(DRAWER_HTML)};
  var d = box.firstChild;
  document.body.appendChild(d);
  var form = d.querySelector('form'), email = d.querySelector('#drawer-email'), msg = d.querySelector('.ck-dialog-msg'), send = d.querySelector('.ck-btn'), opener = null;
  var open = function (e) { e.preventDefault(); e.stopPropagation(); opener = e.currentTarget; msg.textContent = ''; d.showModal(); email.focus(); };
  for (var i = 0; i < opens.length; i++) opens[i].addEventListener('click', open);
  d.querySelector('.ck-dialog-close').addEventListener('click', function () { d.close(); });
  d.addEventListener('click', function (e) { if (e.target === d) d.close(); }); // a click outside the sheet
  d.addEventListener('close', function () { if (opener) opener.focus(); });
  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var address = email.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(address)) { msg.textContent = 'Please enter a full email address, like you@company.com.'; return; }
    send.disabled = true; msg.textContent = 'Sending…';
    fetch('${JOIN_URL}', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: address, company: form.company.value, page: location.pathname }) })
      .then(function (r) { return r.json().then(function (b) { return { ok: r.ok, b: b }; }); })
      .then(function (x) { msg.textContent = x.ok ? 'Thank you. We’ll be in touch at ' + address + '.' : (x.b && x.b.error) || 'That didn’t go through. Please try again.'; if (x.ok) email.value = ''; })
      .catch(function () { msg.textContent = 'That didn’t go through here. You can also sign up at crow.direct.'; })
      .then(function () { send.disabled = false; });
  });
})();
`;
