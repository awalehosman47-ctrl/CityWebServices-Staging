import { CwsAdapter, canRequest, canRetry, summarize, isToday } from './cws-adapter.js';

export function mountAdmin(doc, config, dependencies = {}) {
  const el = id => doc.getElementById(id);
  const filters = [...doc.querySelectorAll('[data-filter]')];
  let adapter, appointments = [], events = [], simulated = false, loaded = false, busy = false, filter = 'all';
  const notify = (message, error = false) => {
    el('notice').textContent = message;
    el('notice').classList.toggle('error', error);
  };
  const make = (tag, text, className) => {
    const node = doc.createElement(tag);
    if (text !== undefined) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  };
  const formatDate = value => {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? 'Date unavailable' : date.toLocaleString();
  };
  function clearData() {
    appointments = []; events = []; loaded = false; simulated = false;
    el('appointments').replaceChildren(); el('events').replaceChildren();
    ['pending-count', 'completed-count', 'no-show-count'].forEach(id => { el(id).textContent = '—'; });
    el('updated').textContent = ''; el('data-mode').textContent = 'No data available yet.';
    el('empty').hidden = false; el('empty').textContent = 'Loading appointments…';
    el('add-form').hidden = true; el('add-form').reset(); el('add-toggle').setAttribute('aria-expanded', 'false');
    el('add-toggle').disabled = true;
  }
  function signedOut(message = 'Sign in to access your clinic.') {
    clearData(); el('workspace').hidden = true; el('login').hidden = false;
    el('clinic-select').replaceChildren(); el('account-name').textContent = '';
    notify(message);
  }
  function setBusy(value) {
    busy = value;
    el('refresh').disabled = value;
    el('clinic-select').disabled = value;
    el('add-toggle').disabled = value || !loaded || !simulated;
    el('login-form').querySelector('button').disabled = value;
    el('add-form').querySelector('button').disabled = value || !loaded || !simulated;
    if (loaded) render();
  }
  function actionButton(label, action, appointment, allowed = true, outcome) {
    const button = make('button', label, 'secondary'); button.type = 'button';
    button.disabled = busy || !simulated || !allowed;
    button.addEventListener('click', () => run(async () => {
      await adapter.transition(action, appointment.id, outcome);
      await refreshData();
      notify('Backend state refreshed. Completing an appointment never sends an invitation by itself.');
    }, true));
    return button;
  }
  function render() {
    if (!loaded) return;
    const counts = summarize(appointments);
    el('pending-count').textContent = counts.pending;
    el('completed-count').textContent = counts.completed;
    el('no-show-count').textContent = counts.no_show;
    el('data-mode').textContent = simulated
      ? 'Simulated SMS · appointment totals calculated from this clinic’s backend records.'
      : 'Backend did not confirm simulation. Read-only: all appointment changes and SMS actions are disabled.';
    const visible = appointments.filter(a => filter === 'all' || (filter === 'today' ? isToday(a.starts_at) : a.status === filter));
    el('appointments').replaceChildren();
    for (const a of visible) {
      const row = make('tr');
      row.append(make('td', a.external_ref || a.id), make('td', formatDate(a.starts_at)));
      const status = make('td'); status.append(make('span', a.status === 'completed' ? 'Done' : a.status === 'no_show' ? 'No Show' : 'Pending', `badge ${a.status}`));
      const sms = make('td'); sms.append(make('span', a.sms_status || 'Not requested', `badge ${a.sms_status || 'unknown'}`));
      const actions = make('td'), controls = make('div', undefined, 'row-actions');
      controls.append(actionButton('Done', 'complete', a, a.status === 'pending'), actionButton('No Show', 'no_show', a, a.status === 'pending'),
        actionButton('Request review', 'request', a, canRequest(a)), actionButton('Retry', 'retry', a, canRetry(a)));
      if (simulated && a.request_id && ['queued','sent'].includes(a.sms_status)) {
        const outcome = make('select'); outcome.setAttribute('aria-label', `Simulated SMS outcome for ${a.external_ref || a.id}`);
        ['sent', 'delivered', 'failed', 'undelivered'].forEach(value => { const option = make('option', value); option.value = value; outcome.append(option); });
        outcome.disabled = busy;
        const simulate = make('button', 'Simulate status', 'secondary'); simulate.type = 'button'; simulate.disabled = busy;
        simulate.addEventListener('click', () => run(async () => { await adapter.simulate(a.id, outcome.value); await refreshData(); notify('Simulated delivery state refreshed from the backend.'); }, true));
        controls.append(outcome, simulate);
      }
      actions.append(controls); row.append(status, sms, actions); el('appointments').append(row);
    }
    el('empty').hidden = visible.length > 0;
    el('empty').textContent = appointments.length === 0 ? 'No data available yet. Add a fictional appointment in simulation mode.' : 'No appointments match this filter.';
    el('events').replaceChildren();
    if (!events.length) el('events').append(make('li', 'No activity available yet.'));
    for (const event of events) {
      const item = make('li'); item.append(make('time', formatDate(event.at)), make('span', event.message || 'Activity recorded'));
      el('events').append(item);
    }
  }
  async function refreshData() {
    clearData();
    const data = await adapter.list();
    appointments = data.appointments; events = data.events; simulated = data.simulated; loaded = true;
    el('updated').textContent = `Last refreshed: ${new Date().toLocaleString()}`;
    render();
  }
  async function run(operation, invalidateOnFailure = false) {
    if (busy) return;
    setBusy(true);
    try { await operation(); }
    catch (error) {
      if (invalidateOnFailure) { clearData(); el('empty').textContent = 'Error retrieving data. Refresh to verify backend state before another action.'; }
      if (!adapter?.authenticated) signedOut('Your session ended. Sign in again.');
      notify(error.message || 'Error retrieving data.', true);
    } finally { setBusy(false); }
  }
  async function loadClinics(identity) {
    clearData();
    if (identity.needs_setup) {
      await adapter.signOut(); signedOut('Complete first-time password setup in the clinic portal, then sign in here.'); return;
    }
    const clinics = await adapter.clinics();
    const permitted = clinics.filter(c => typeof c.id === 'string' && (identity.platform_owner === true || identity.memberships.some(m => m.clinic_id === c.id && m.status === 'active' && ['clinic_owner', 'staff'].includes(m.role))));
    if (!permitted.length) { await adapter.signOut(); signedOut('No active clinic access. Ask your clinic owner to check your membership.'); return; }
    const previous = adapter.clinicId;
    el('clinic-select').replaceChildren();
    for (const clinic of permitted) { const option = make('option', clinic.name || 'Clinic'); option.value = clinic.id; el('clinic-select').append(option); }
    el('clinic-select').value = permitted.some(c => c.id === previous) ? previous : permitted[0].id;
    el('account-name').textContent = identity.display_name || identity.email || 'Staff account';
    el('login').hidden = true; el('workspace').hidden = false;
    await selectClinic();
  }
  async function selectClinic() {
    clearData(); adapter.selectClinic(el('clinic-select').value);
    el('clinic-title').textContent = el('clinic-select').selectedOptions[0]?.textContent || 'Clinic';
    doc.title = `${el('clinic-title').textContent} — Appointment Management`;
    await refreshData(); notify('Clinic loaded. SMS simulation only; no production cutover.');
  }
  try {
    adapter = new CwsAdapter(config, { ...dependencies, onSessionExpired: () => signedOut('Your session expired. Sign in again.') });
    for (const id of ['account-link', 'portal-link']) { el(id).href = adapter.config.portalUrl; el(id).hidden = false; el(id).rel = 'noopener noreferrer'; }
    signedOut();
  } catch (error) {
    el('login').hidden = true; el('workspace').hidden = true; notify(error.message, true);
    return { adapter: null };
  }
  el('login-form').addEventListener('submit', event => {
    event.preventDefault();
    const form = el('login-form');
    const email = form.elements.namedItem('email').value, password = form.elements.namedItem('password').value;
    form.elements.namedItem('password').value = '';
    void run(async () => { const identity = await adapter.signIn(email, password); await loadClinics(identity); });
  });
  el('refresh').addEventListener('click', () => run(async () => { await loadClinics(await adapter.whoami()); }, true));
  el('clinic-select').addEventListener('change', () => run(selectClinic, true));
  el('signout').addEventListener('click', () => {
    // Remove local data immediately, even while an earlier request is in flight.
    void adapter.signOut(); signedOut('Signed out.');
  });
  el('add-toggle').addEventListener('click', () => {
    el('add-form').hidden = !el('add-form').hidden;
    el('add-toggle').setAttribute('aria-expanded', String(!el('add-form').hidden));
  });
  el('add-form').addEventListener('submit', event => {
    event.preventDefault();
    const field = name => el('add-form').elements.namedItem(name);
    const payload = { external_ref: field('external_ref').value, starts_at: field('starts_at').value, phone: field('phone').value, consent: field('consent').checked, opted_out: field('opted_out').checked };
    // Minimize phone retention; never print phone values to the page or console.
    field('phone').value = '';
    void run(async () => { await adapter.add(payload); el('add-form').reset(); await refreshData(); notify('Appointment saved. No SMS was sent by adding it.'); }, true);
  });
  for (const button of filters) button.addEventListener('click', () => {
    filter = button.dataset.filter;
    filters.forEach(b => { b.classList.toggle('active', b === button); b.setAttribute('aria-pressed', String(b === button)); });
    render();
  });
  return { adapter, refresh: () => run(async () => loadClinics(await adapter.whoami()), true) };
}

if (typeof document !== 'undefined') mountAdmin(document, window.CWS_ADMIN_CONFIG);
