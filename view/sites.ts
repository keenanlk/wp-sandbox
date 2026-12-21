import { App, applyDocumentTheme, applyHostFonts, applyHostStyleVariables, type McpUiHostContext } from '@modelcontextprotocol/ext-apps';

interface Site {
  slug: string;
  status: string;
  running: boolean;
  url: string;
  admin_url: string;
  admin_user: string;
  admin_password: string;
  title: string;
  php_version: string | null;
  wp_version: string | null;
  note: string | null;
  expires_at: string;
}

const app = new App({ name: 'wp-sandbox-sites', version: '1.0.0' });
const list = document.getElementById('list')!;
const count = document.getElementById('count')!;

// Built with textContent throughout: titles and notes come from callers.
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

// The view is a sandboxed iframe: links go through the host, not window.open.
function link(text: string, url: string): HTMLAnchorElement {
  const a = el('a', undefined, text);
  a.href = url;
  a.addEventListener('click', e => {
    e.preventDefault();
    void app.openLink({ url });
  });
  return a;
}

async function copy(text: string, btn: HTMLButtonElement): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const t = el('textarea');
    t.value = text;
    t.style.position = 'fixed';
    t.style.opacity = '0';
    document.body.append(t);
    t.select();
    const ok = document.execCommand('copy');
    t.remove();
    if (!ok) {
      btn.textContent = 'select it';
      return;
    }
  }
  btn.textContent = 'copied';
  btn.classList.add('done');
  setTimeout(() => {
    btn.textContent = 'copy';
    btn.classList.remove('done');
  }, 1200);
}

function cred(box: HTMLElement, key: string, value: string): void {
  const b = el('button', undefined, 'copy');
  b.type = 'button';
  b.addEventListener('click', () => void copy(value, b));
  box.append(el('span', 'k', key), el('span', 'v', value), b);
}

function remaining(iso: string): string {
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return 'expiring';
  const m = Math.floor(ms / 60_000);
  const h = Math.floor(m / 60);
  const d = Math.floor(h / 24);
  return d ? `${d}d ${h % 24}h left` : h ? `${h}h ${m % 60}m left` : `${m}m left`;
}

function render(sites: Site[]): void {
  count.textContent = `${sites.length} active`;
  if (!sites.length) {
    list.replaceChildren(el('div', 'empty', 'No sites right now.'));
    return;
  }
  const wrap = el('div', 'sites');
  for (const s of sites) {
    const left = el('div');
    const name = el('div', 'name');
    name.append(link(s.slug, s.url), el('span', `tag ${s.status}`, s.status));
    if (s.status === 'ready' && !s.running) name.append(el('span', 'tag stopped', 'stopped'));
    const links = el('div', 'links');
    links.append(link(s.url.replace(/^https?:\/\//, ''), s.url), link('wp-admin ↗', s.admin_url));
    left.append(name, links);
    if (s.note) left.append(el('div', 'note', s.note));

    const creds = el('div', 'creds');
    cred(creds, 'user', s.admin_user);
    cred(creds, 'pass', s.admin_password);

    const meta = el('div', 'meta');
    const soon = new Date(s.expires_at).getTime() - Date.now() < 6 * 3_600_000;
    meta.append(el('div', soon ? 'soon' : undefined, remaining(s.expires_at)), el('div', undefined, `WP ${s.wp_version ?? '?'} · PHP ${s.php_version ?? '?'}`));

    const row = el('div', 'site');
    row.append(left, creds, meta);
    wrap.append(row);
  }
  list.replaceChildren(wrap);
}

function fromResult(r: { structuredContent?: unknown; isError?: boolean; content?: unknown }): void {
  const sites = (r.structuredContent as { sites?: Site[] } | undefined)?.sites;
  if (r.isError || !Array.isArray(sites)) {
    list.replaceChildren(el('div', 'empty', 'Could not load sites.'));
    return;
  }
  render(sites);
}

function theme(ctx: McpUiHostContext | undefined): void {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx?.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
}

app.ontoolresult = fromResult;
app.onhostcontextchanged = ctx => theme({ ...app.getHostContext(), ...ctx });

document.getElementById('refresh')!.addEventListener('click', async () => {
  try {
    fromResult(await app.callServerTool({ name: 'list_sites', arguments: {} }));
  } catch {
    list.replaceChildren(el('div', 'empty', 'Refresh failed.'));
  }
});

await app.connect();
theme(app.getHostContext());
