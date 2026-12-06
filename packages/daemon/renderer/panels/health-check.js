// The tray popover's Health tab (F027), plain JS: the handle field (offered back the handle last run with), the exact
// text a run sends, Run (aria-disabled while a run runs), a live status line and the outcome line. It announces a run's
// start and end on the shell's status line, never for the first snapshot after a page load. Text is set with textContent.
(() => {
  const api = window.popover.healthCheck;
  const { el, stateView, field } = Popover.ui;
  const ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path d="M10 16.5s-6.5-3.7-6.5-8.4A3.4 3.4 0 0 1 10 6.3a3.4 3.4 0 0 1 6.5 1.8c0 4.7-6.5 8.4-6.5 8.4z"/><path d="M6 10h2l1-2 2 4 1-2h2"/></svg>';
  const REFUSED = 'Enter one phone number or email, on one line.';

  Popover.addPanel({ id: 'healthCheck', label: 'Health', icon: ICON, order: 120, css: 'panels/health-check.css', render: renderPanel });

  function renderPanel(section, shell) {
    const frame = stateView(section, { title: 'Health Check' });
    const form = el('form', 'hc-form');
    form.noValidate = true;
    const input = field(form, 'hc-handle', 'Send one test text to', Object.assign(el('input', 'panel-input'), { type: 'text', spellcheck: false, autocomplete: 'off', placeholder: 'A phone number or email you own' }));
    const error = el('p', 'panel-error');
    error.setAttribute('role', 'alert');
    const text = el('p', 'panel-text hc-text');
    const run = el('button', 'panel-button panel-default', 'Run');
    run.type = 'submit';
    const status = el('p', 'panel-muted');
    const outcome = el('p', 'hc-outcome');
    form.append(error, el('p', 'panel-muted', 'The text sent:'), text, run, status, outcome);
    frame.body.replaceChildren(form);
    let previous;

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (run.getAttribute('aria-disabled') === 'true') return;
      const answer = await api.run({ handle: input.value });
      error.textContent = answer?.ok ? '' : REFUSED;
    });

    api.onSnapshot((snapshot) => {
      if (!frame.show(snapshot)) return;
      if (previous === undefined && input.value === '') input.value = snapshot.handle ?? '';
      if (previous && previous.running !== snapshot.running) {
        shell.announce(snapshot.running ? 'Health check started' : `Health check ended: ${snapshot.message ?? ''}`, snapshot.outcome === 'failed');
      }
      previous = snapshot;
      text.textContent = snapshot.text;
      run.setAttribute('aria-disabled', String(snapshot.running));
      status.textContent = snapshot.status ? `Status: ${snapshot.status.replace('_', ' ')}` : snapshot.running ? 'Running…' : '';
      outcome.textContent = snapshot.running ? '' : (snapshot.message ?? '');
      outcome.classList.toggle('panel-error', snapshot.outcome === 'failed');
    });
  }
})();
