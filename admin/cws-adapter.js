/* Browser ES module; no SDK, secrets, persistent tokens, or sending-provider calls. */
export class CwsError extends Error {
  constructor(message, code = 'API_ERROR', status = 0) {
    super(message); this.name = 'CwsError'; this.code = code; this.status = status;
  }
}

export function validateConfig(input) {
  if (!input || input.enabled !== true || input.environment !== 'staging') {
    throw new CwsError('Staging integration is disabled. Configure admin/config.js before signing in.', 'CONFIG');
  }
  let url;
  try { url = new URL(input.supabaseUrl); } catch { throw new CwsError('A staging Supabase HTTPS URL is required.', 'CONFIG'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/' || !url.hostname.endsWith('.supabase.co')) {
    throw new CwsError('Use the root HTTPS URL of your staging Supabase project.', 'CONFIG');
  }
  const key = input.supabasePublicKey;
  if (typeof key !== 'string' || !key || /EXAMPLE|REPLACE|YOUR_/i.test(key) || key.startsWith('sb_secret_')) {
    throw new CwsError('Use only a Supabase publishable or legacy anon key.', 'CONFIG');
  }
  if (!key.startsWith('sb_publishable_')) {
    try {
      const claims = JSON.parse(atob(key.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
      if (claims.role !== 'anon') throw new Error('Not anon');
    } catch { throw new CwsError('The configured key is not a publishable/anon key.', 'CONFIG'); }
  }
  let portal;
  try { portal = new URL(input.portalUrl); } catch { throw new CwsError('Configure the trusted portal account URL.', 'CONFIG'); }
  if (portal.protocol !== 'https:' || portal.username || portal.password || portal.search || portal.hash) {
    throw new CwsError('The trusted account portal must use HTTPS without credentials or tokens.', 'CONFIG');
  }
  return Object.freeze({ ...input, supabaseUrl: url.origin, portalUrl: portal.href });
}

const appointmentStates = new Set(['pending', 'completed', 'no_show']);
const smsStates = new Set(['queued', 'sent', 'delivered', 'undelivered', 'failed', 'not_eligible', 'processing', 'unknown']);
export function canRequest(a) {
  return a.status === 'completed' && a.consent === true && a.opted_out === false && !a.request_id &&
    !a.sms_status;
}
export function canRetry(a) {
  return a.status === 'completed' && a.consent === true && a.opted_out === false &&
    a.retry_safe === true && a.sms_status === 'failed';
}
export function summarize(appointments) {
  return appointments.reduce((counts, a) => {
    if (appointmentStates.has(a.status)) counts[a.status]++;
    return counts;
  }, { pending: 0, completed: 0, no_show: 0 });
}
export function isToday(iso, now = new Date()) {
  const d = new Date(iso);
  return !Number.isNaN(d.getTime()) && d.toDateString() === now.toDateString();
}

export class CwsAdapter {
  constructor(config, { fetchImpl = globalThis.fetch.bind(globalThis), now = () => Date.now(), onSessionExpired = () => {} } = {}) {
    this.config = validateConfig(config); this.fetch = fetchImpl; this.now = now;
    this.onSessionExpired = onSessionExpired; this.session = null; this.identity = null;
    this.clinicId = null; this.refreshPromise = null; this.locks = new Set(); this.generation = 0;
    this.simulatedClinicId = null;
  }
  get authenticated() { return !!this.session; }
  clearSession() { this.generation++; this.session = null; this.identity = null; this.clinicId = null; this.simulatedClinicId = null; }
  expire() { this.clearSession(); this.onSessionExpired(); }
  async transport(path, body, token) {
    let response;
    try {
      response = await this.fetch(`${this.config.supabaseUrl}${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', apikey: this.config.supabasePublicKey,
          ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body), cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(20000)
      });
    } catch { throw new CwsError('Connection failed. Refresh to verify the latest state before retrying.', 'NETWORK'); }
    let data;
    try { data = await response.json(); } catch { throw new CwsError('Backend returned an invalid response.', 'RESPONSE', response.status); }
    if (!response.ok || data?.error) {
      const message = typeof data?.error === 'string' ? data.error : (data?.error_description || data?.msg || 'Request failed.');
      throw new CwsError(message, response.status === 401 ? 'SESSION' : 'API_ERROR', response.status);
    }
    return data;
  }
  installSession(data) {
    if (typeof data?.access_token !== 'string' || typeof data?.refresh_token !== 'string' || !(Number(data.expires_in) > 0)) {
      throw new CwsError('Authentication returned an invalid session.', 'SESSION');
    }
    this.session = { accessToken: data.access_token, refreshToken: data.refresh_token, expiresAt: this.now() + Number(data.expires_in) * 1000 };
  }
  async signIn(email, password) {
    this.clearSession(); const generation = this.generation;
    try {
      const data = await this.transport('/auth/v1/token?grant_type=password', { email: email.trim(), password });
      if (generation !== this.generation) throw new CwsError('Sign-in was cancelled.', 'SESSION');
      this.installSession(data);
      return await this.whoami();
    } catch (error) { if (generation === this.generation) this.clearSession(); throw error; }
  }
  async refreshSession() {
    if (!this.session) throw new CwsError('Sign in again to continue.', 'SESSION', 401);
    if (!this.refreshPromise) {
      const token = this.session.refreshToken; const generation = this.generation;
      this.refreshPromise = (async () => {
        try {
          const data = await this.transport('/auth/v1/token?grant_type=refresh_token', { refresh_token: token });
          if (generation !== this.generation) throw new CwsError('Session changed. Sign in again.', 'SESSION');
          this.installSession(data);
        } catch (error) { if (generation === this.generation) this.expire(); throw error; }
        finally { this.refreshPromise = null; }
      })();
    }
    return this.refreshPromise;
  }
  async signOut() {
    const token = this.session?.accessToken;
    this.clearSession();
    if (token) { try { await this.transport('/auth/v1/logout', {}, token); } catch { /* local credentials are already removed */ } }
  }
  async invoke(action, payload = {}) {
    if (!this.session) throw new CwsError('Sign in to continue.', 'SESSION', 401);
    const generation = this.generation;
    if (this.session.expiresAt <= this.now() + 30000) await this.refreshSession();
    try {
      const data = await this.transport('/functions/v1/cws-api', { ...payload, action, require_simulation:true }, this.session.accessToken);
      if (generation !== this.generation) throw new CwsError('Session changed. Sign in again.', 'SESSION');
      return data;
    } catch (error) {
      if (error.status !== 401 || generation !== this.generation) throw error;
      await this.refreshSession();
      try {
        const data = await this.transport('/functions/v1/cws-api', { ...payload, action, require_simulation:true }, this.session.accessToken);
        if (generation !== this.generation) throw new CwsError('Session changed. Sign in again.', 'SESSION');
        return data;
      } catch (retryError) { if (retryError.status === 401) this.expire(); throw retryError; }
    }
  }
  async whoami() {
    const data = await this.invoke('whoami');
    if (!data || !Array.isArray(data.memberships) || typeof data.user_id !== 'string') throw new CwsError('Invalid account response.', 'RESPONSE');
    this.identity = data;
    return data;
  }
  async clinics() {
    const data = await this.invoke('clinics');
    if (!Array.isArray(data?.clinics)) throw new CwsError('Invalid clinic response.', 'RESPONSE');
    return data.clinics;
  }
  selectClinic(id) {
    const permitted = this.identity?.memberships?.some(m => m.clinic_id === id && m.status === 'active' && ['clinic_owner', 'staff'].includes(m.role));
    if (!this.identity || this.identity.needs_setup || (!this.identity.platform_owner && !permitted) || !id) {
      throw new CwsError('An active clinic membership and completed account setup are required.', 'FORBIDDEN', 403);
    }
    if (this.clinicId !== id) this.simulatedClinicId = null;
    this.clinicId = id;
  }
  scope() {
    if (!this.clinicId) throw new CwsError('Select an authorized clinic first.', 'FORBIDDEN', 403);
    this.selectClinic(this.clinicId); return this.clinicId;
  }
  async list() {
    const clinicId = this.scope();
    this.simulatedClinicId = null;
    const data = await this.invoke('list', { clinic_id: clinicId });
    if (clinicId !== this.clinicId) throw new CwsError('Clinic changed. Refresh the selected clinic.', 'RESPONSE');
    if (!Array.isArray(data?.appointments) || !Array.isArray(data?.events) || typeof data.simulated !== 'boolean') {
      throw new CwsError('Invalid appointment response; no operational data displayed.', 'RESPONSE');
    }
    if (data.appointments.some(a => !a || typeof a.id !== 'string' || !appointmentStates.has(a.status) || (a.sms_status && !smsStates.has(a.sms_status)))) {
      throw new CwsError('Unsupported appointment or SMS state returned.', 'RESPONSE');
    }
    if (data.simulated === true) this.simulatedClinicId = clinicId;
    return data;
  }
  simulationScope() {
    const id = this.scope();
    if (this.simulatedClinicId !== id) throw new CwsError('Changes are disabled until the backend confirms SMS simulation for this clinic. Refresh first.', 'SIMULATION_REQUIRED', 403);
    return id;
  }
  async add({ external_ref, starts_at, phone, consent, opted_out }) {
    if (!external_ref?.trim() || external_ref.length > 100 || !/^\+[1-9]\d{7,14}$/.test(phone) || Number.isNaN(new Date(starts_at).getTime()) || typeof consent !== 'boolean' || typeof opted_out !== 'boolean') {
      throw new CwsError('Enter a reference, valid date/time, E.164 phone, and explicit consent/opt-out values.', 'VALIDATION');
    }
    return this.invoke('add', { clinic_id: this.simulationScope(), external_ref: external_ref.trim(), starts_at: new Date(starts_at).toISOString(), phone, consent, opted_out });
  }
  async transition(action, appointmentId, outcome) {
    if (!['complete', 'no_show', 'request', 'retry', 'simulate'].includes(action) || typeof appointmentId !== 'string' || !appointmentId) throw new CwsError('Invalid appointment action.', 'VALIDATION');
    if (action === 'simulate' && !['sent', 'delivered', 'failed', 'undelivered'].includes(outcome)) throw new CwsError('Invalid simulated outcome.', 'VALIDATION');
    const clinicId = this.simulationScope(); const lock = `${clinicId}:${appointmentId}`;
    if (this.locks.has(lock)) throw new CwsError('An operation is already in progress for this appointment.', 'BUSY');
    this.locks.add(lock);
    try { return await this.invoke(action, { clinic_id: clinicId, appointment_id: appointmentId, ...(action === 'simulate' ? { outcome } : {}) }); }
    finally { this.locks.delete(lock); }
  }
  complete(id) { return this.transition('complete', id); }
  noShow(id) { return this.transition('no_show', id); }
  request(id) { return this.transition('request', id); }
  retry(id) { return this.transition('retry', id); }
  simulate(id, outcome) { return this.transition('simulate', id, outcome); }
}
