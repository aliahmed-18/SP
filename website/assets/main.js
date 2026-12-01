// Fills every page from site.config.js and runs the mobile menu and the contact form.
(function () {
  const cfg = window.GETIT_SITE || {};
  const isSet = (v) => typeof v === 'string' && v.trim() && !/^\[.*\]$/.test(v.trim());

  // Mobile menu
  const btn = document.querySelector('.menu-btn');
  const links = document.querySelector('.nav-links');
  if (btn && links) {
    btn.addEventListener('click', () => {
      const open = links.classList.toggle('open');
      btn.setAttribute('aria-expanded', String(open));
    });
  }

  // Email everywhere
  document.querySelectorAll('[data-email]').forEach((el) => {
    el.textContent = cfg.email || '';
    if (el.tagName === 'A' && isSet(cfg.email)) el.href = 'mailto:' + cfg.email;
  });

  // Live app links
  document.querySelectorAll('[data-app-url]').forEach((el) => {
    if (isSet(cfg.appUrl)) el.href = cfg.appUrl;
    else el.setAttribute('aria-disabled', 'true');
  });
  document.querySelectorAll('[data-app-host]').forEach((el) => {
    el.textContent = isSet(cfg.appUrl) ? new URL(cfg.appUrl).host : 'the live app';
  });

  // Optional repository / company LinkedIn
  document.querySelectorAll('[data-repo]').forEach((el) => {
    if (isSet(cfg.repoUrl)) el.href = cfg.repoUrl;
    else el.closest('[data-optional]')?.remove();
  });
  document.querySelectorAll('[data-company-linkedin]').forEach((el) => {
    if (isSet(cfg.companyLinkedin)) el.href = cfg.companyLinkedin;
    else el.closest('[data-optional]')?.remove();
  });

  // Team
  const team = document.querySelector('[data-team]');
  if (team && Array.isArray(cfg.team)) {
    const li =
      '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M4.98 3.5a2.5 2.5 0 1 1 0 5 2.5 2.5 0 0 1 0-5zM3 9h4v12H3zM9 9h3.8v1.7h.05c.53-1 1.83-2.05 3.77-2.05 4.03 0 4.78 2.65 4.78 6.1V21h-4v-5.5c0-1.31-.02-3-1.83-3-1.83 0-2.11 1.43-2.11 2.9V21H9z"/></svg>';
    team.innerHTML = cfg.team
      .map((m) => {
        const initials = m.name
          .replace(/[[\]]/g, '')
          .split(/\s+/)
          .filter(Boolean)
          .slice(0, 2)
          .map((w) => w[0].toUpperCase())
          .join('');
        const link = isSet(m.linkedin)
          ? `<a class="linkedin" href="${m.linkedin}" target="_blank" rel="noopener">${li} LinkedIn</a>`
          : '';
        return `<div class="card team-card"><div class="avatar" aria-hidden="true">${initials || '•'}</div><h3>${m.name}</h3><p class="role">${m.role}</p>${link}</div>`;
      })
      .join('');
  }
  const teamLinks = document.querySelector('[data-team-links]');
  if (teamLinks && Array.isArray(cfg.team)) {
    teamLinks.innerHTML = cfg.team
      .filter((m) => isSet(m.linkedin))
      .map((m) => `<li><a href="${m.linkedin}" target="_blank" rel="noopener">${m.name} — LinkedIn</a></li>`)
      .join('');
    if (!teamLinks.innerHTML) teamLinks.closest('[data-optional]')?.remove();
  }

  // Contact form → the domain email (FormSubmit: no server needed; the first message asks you to confirm the address)
  const form = document.querySelector('[data-contact-form]');
  if (form) {
    const status = form.querySelector('[data-form-status]');
    if (isSet(cfg.email)) {
      form.action = 'https://formsubmit.co/' + encodeURIComponent(cfg.email);
      const next = form.querySelector('input[name="_next"]');
      if (next) next.value = location.href.split('?')[0] + '?sent=1';
    } else {
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        status.textContent = 'The contact email is not configured yet (site.config.js).';
      });
    }
    if (new URLSearchParams(location.search).get('sent') === '1') {
      status.textContent = 'Thank you — your message was sent. We will reply soon.';
    }
  }

  document.querySelectorAll('[data-year]').forEach((el) => (el.textContent = new Date().getFullYear()));
})();
