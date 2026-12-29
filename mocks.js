export const config = { enabled: true, environment: 'staging', supabaseUrl: 'https://fictional-staging.supabase.co', supabasePublicKey: 'sb_publishable_fictional_test_only', portalUrl: 'https://portal.example.test/account' };
export function backend() {
  const calls = [];
  const state = { simulated: true, identity: { user_id: 'staff-1', email: 'staff@example.test', display_name: 'Fictional Staff', needs_setup: false, platform_owner: false, memberships: [{ clinic_id: 'brightsmile', clinic_name: 'Smile Dental Clinic', role: 'staff', status: 'active' }] }, appointments: [], events: [] };
  const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body); calls.push({ url, options, body });
    if (url.includes('/auth/v1/token')) return response({ access_token: 'fictional-access', refresh_token: 'fictional-refresh', expires_in: 3600 });
    if (url.includes('/auth/v1/logout')) return response({});
    if (!url.endsWith('/functions/v1/cws-api') || options.headers.Authorization !== 'Bearer fictional-access') return response({ error: 'Unauthorized' }, 401);
    if (body.action === 'whoami') return response(structuredClone(state.identity));
    if (body.action === 'clinics') return response({ clinics: [{ id: 'brightsmile', name: 'Smile Dental Clinic' }, { id: 'other', name: 'Other fictional clinic' }] });
    if (body.clinic_id !== 'brightsmile' || state.identity.needs_setup || state.identity.memberships[0].status !== 'active') return response({ error: 'Forbidden' }, 403);
    if (body.action === 'list') return response(structuredClone({ appointments: state.appointments, events: state.events, simulated: state.simulated }));
    if (body.action === 'add') { state.appointments.push({ id: `a-${state.appointments.length + 1}`, external_ref: body.external_ref, starts_at: body.starts_at, status: 'pending', consent: body.consent, opted_out: body.opted_out, sms_status: null, request_id: null }); return response({ status: 'pending' }); }
    const a = state.appointments.find(item => item.id === body.appointment_id);
    if (!a) return response({ error: 'Appointment not found' }, 404);
    if (body.action === 'complete') a.status = 'completed';
    else if (body.action === 'no_show') a.status = 'no_show';
    else if (body.action === 'request') {
      if (a.status !== 'completed' || !a.consent || a.opted_out || a.request_id) return response({ error: 'Not eligible or duplicate' }, 409);
      a.request_id = 'fictional-request'; a.sms_status = 'queued';
    } else if (body.action === 'retry') {
      if (!['failed', 'undelivered'].includes(a.sms_status) || !a.consent || a.opted_out) return response({ error: 'Retry denied' }, 409);
      a.sms_status = 'queued';
    } else if (body.action === 'simulate') a.sms_status = body.outcome;
    else return response({ error: 'Unsupported action' }, 400);
    state.events.push({ at: '2026-12-29T12:00:00Z', message: `${body.action}: ${a.id}`, appointment_id: a.id });
    return response({ status: a.sms_status || a.status });
  };
  return { calls, state, fetchImpl };
}
class Node {
  constructor(tag = 'div') { this.tagName = tag; this.children = []; this.listeners = {}; this.attributes = {}; this.dataset = {}; this.hidden = false; this.disabled = false; this.value = ''; this.checked = false; this._text = ''; this.className = ''; this.classList = { toggle: (name, enabled) => { const classes = new Set(this.className.split(' ').filter(Boolean)); if (enabled) classes.add(name); else classes.delete(name); this.className = [...classes].join(' '); } }; }
  set textContent(text) { this._text = String(text); this.children = []; }
  get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
  append(...nodes) { this.children.push(...nodes); if (this.tagName === 'select' && !this.value && nodes[0]) this.value = nodes[0].value; }
  replaceChildren(...nodes) { this.children = []; this._text = ''; if (this.tagName === 'select') this.value = ''; this.append(...nodes); }
  setAttribute(key, value) { this.attributes[key] = value; }
  addEventListener(name, fn) { (this.listeners[name] ||= []).push(fn); }
  fire(name) { for (const fn of this.listeners[name] || []) fn({ preventDefault() {} }); }
  get selectedOptions() { return this.children.filter(n => n.value === this.value); }
  querySelector(selector) { return selector === 'button' ? this.button : null; }
  reset() { for (const field of Object.values(this.fields || {})) { field.value = ''; field.checked = false; } }
}
export function mockDocument(html) {
  const nodes = {};
  for (const match of html.matchAll(/<([a-z]+)[^>]*\bid="([^"]+)"[^>]*>/g)) nodes[match[2]] = new Node(match[1]);
  for (const id of ['login-form', 'add-form']) {
    nodes[id].button = new Node('button'); nodes[id].fields = {};
    const names = id === 'login-form' ? ['email', 'password'] : ['external_ref', 'starts_at', 'phone', 'consent', 'opted_out'];
    for (const name of names) nodes[id].fields[name] = new Node('input');
    nodes[id].elements = { namedItem: name => nodes[id].fields[name] };
  }
  const filters = ['all', 'pending', 'completed', 'no_show', 'today'].map(value => { const node = new Node('button'); node.dataset.filter = value; return node; });
  return { nodes, filters, title: '', createElement: tag => new Node(tag), getElementById: id => { if (!nodes[id]) throw Error(`Missing markup id: ${id}`); return nodes[id]; }, querySelectorAll: () => filters };
}
export async function settle() { for (let i = 0; i < 12; i++) await new Promise(resolve => setImmediate(resolve)); }
