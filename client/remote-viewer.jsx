// DSH Pairlink viewer page: configure another desktop's dsh-pocket address and
// display it through the loopback reverse proxy (lib/remote.mjs) inside a webview.

import { createElement as h, useEffect, useRef, useState } from 'react';
import { POCKET_ENDPOINTS } from './api.js';

const ui = {
  root: {
    height: '100%', minHeight: 0, display: 'flex', flexDirection: 'column',
    background: 'var(--dsw-alias-bg-base,#fff)', color: 'var(--dsw-alias-label-primary,inherit)',
    fontSize: 13, boxSizing: 'border-box',
  },
  scroll: { flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '40px 20px' },
  card: {
    width: '100%', maxWidth: 560, background: 'var(--dsw-alias-bg-layer-1,#fff)',
    border: '1px solid var(--dsw-alias-border-l2,#e5e7eb)', borderRadius: 14, padding: '24px 26px',
    boxShadow: '0 6px 24px rgba(15,23,42,.06)', boxSizing: 'border-box',
  },
  title: { margin: 0, fontSize: 20, fontWeight: 600, letterSpacing: '-.01em' },
  subtitle: { margin: '8px 0 18px', color: 'var(--dsw-alias-label-secondary,#6b7280)', fontSize: 13, lineHeight: 1.6 },
  label: { display: 'block', fontSize: 12, fontWeight: 500, color: 'var(--dsw-alias-label-secondary,#6b7280)', marginBottom: 5 },
  input: {
    width: '100%', height: 36, boxSizing: 'border-box', padding: '0 11px', font: 'inherit',
    border: '1px solid var(--dsw-alias-border-l2,#d1d5db)', borderRadius: 8,
    background: 'var(--dsw-alias-bg-layer-1,#fff)', color: 'var(--dsw-alias-label-primary,inherit)', outline: 'none',
  },
  btn: {
    font: 'inherit', cursor: 'pointer', border: '1px solid var(--dsw-alias-border-l2,#d1d5db)',
    background: 'var(--dsw-alias-bg-layer-1,#fff)', color: 'var(--dsw-alias-label-primary,inherit)',
    height: 28, padding: '0 11px', borderRadius: 999, fontSize: 12, whiteSpace: 'nowrap',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
  },
  primary: {
    font: 'inherit', cursor: 'pointer', border: 'none', height: 34, padding: '0 18px', borderRadius: 999,
    background: 'var(--dsw-alias-button-primary-fill,var(--dsw-alias-brand-primary,#4f6ef7))',
    color: 'var(--dsw-alias-label-primary-foreground,#fff)', fontSize: 13, fontWeight: 500,
  },
  muted: { color: 'var(--dsw-alias-label-tertiary,#8b93a1)', fontSize: 12, lineHeight: 1.55 },
  error: { color: 'var(--dsw-alias-state-error-primary,#dc2626)', fontSize: 12, lineHeight: 1.55, marginTop: 8, overflowWrap: 'anywhere' },
  toolbar: {
    display: 'flex', alignItems: 'center', gap: 8, padding: '7px 10px', minHeight: 44, boxSizing: 'border-box',
    borderBottom: '1px solid var(--dsw-alias-border-l1,#e5e7eb)', background: 'var(--dsw-alias-bg-layer-1,#fff)', flexShrink: 0,
  },
  url: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'ui-monospace,Menlo,monospace', fontSize: 11.5, color: 'var(--dsw-alias-label-secondary,#6b7280)' },
  pill: { display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11, whiteSpace: 'nowrap', color: 'var(--dsw-alias-state-success-primary,#15803d)' },
  pillErr: { color: 'var(--dsw-alias-state-error-primary,#dc2626)' },
  frame: { flex: 1, minHeight: 0, width: '100%', border: 0, display: 'block', background: '#fff' },
  center: { flex: 1, minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, textAlign: 'center', color: 'var(--dsw-alias-label-secondary,#6b7280)' },
};

function messageOf(err) {
  if (!err) return '';
  if (typeof err === 'string') return err;
  return err.message ?? err.code ?? String(err);
}

export function RemoteDshPage({ rpcCall, t }) {
  const [remote, setRemote] = useState(null);
  const [url, setUrl] = useState('');
  const [port, setPort] = useState('');
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const initialized = useRef(false);

  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const res = await rpcCall(POCKET_ENDPOINTS.remoteStatus, {});
        if (!alive) return;
        if (!res?.ok) throw new Error(res?.error?.message ?? 'RPC failed');
        const next = res.value;
        setRemote(next);
        if (!initialized.current) {
          initialized.current = true;
          setUrl(next?.url ?? '');
          setPort(String(next?.port ?? 3082));
          setEditing(!next?.url);
        }
      } catch (err) {
        if (alive && !initialized.current) setError(messageOf(err));
      }
    };
    load();
    const timer = setInterval(load, 4000);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  const save = async (event) => {
    event?.preventDefault?.();
    if (!url.trim()) { setError('Enter the remote DSH address.'); return; }
    setBusy(true); setError('');
    try {
      const res = await rpcCall(POCKET_ENDPOINTS.remoteSetConfig, { url: url.trim(), port: port.trim() });
      if (!res?.ok) throw new Error(res?.error?.message ?? 'RPC failed');
      const next = res.value?.remote ?? null;
      setRemote(next);
      if (next?.url) {
        setUrl(next.url);
        setPort(String(next.port ?? 3082));
        setEditing(false);
        setReloadKey((k) => k + 1);
      }
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setBusy(false);
    }
  };

  const running = remote?.running === true && !!remote?.localUrl;
  const showForm = editing || !remote?.url;

  if (showForm) {
    return h('div', { style: ui.root, 'data-dsh-pocket-remote': 'setup' },
      h('form', { style: ui.scroll, onSubmit: save },
        h('div', { style: ui.card },
          h('h1', { style: ui.title }, t('remoteTitle')),
          h('p', { style: ui.subtitle }, t('remoteSubtitle')),
          h('label', { style: ui.label, htmlFor: 'dshp-remote-url' }, t('remoteUrlLabel')),
          h('input', {
            id: 'dshp-remote-url', type: 'text', inputMode: 'url', spellCheck: false, autoCapitalize: 'none', autoCorrect: 'off',
            style: ui.input, placeholder: t('remoteUrlPlaceholder'), value: url,
            onChange: (e) => { setUrl(e.target.value); setError(''); },
          }),
          h('div', { style: { marginTop: 14, maxWidth: 170 } },
            h('label', { style: ui.label, htmlFor: 'dshp-remote-port' }, t('remotePortLabel')),
            h('input', {
              id: 'dshp-remote-port', type: 'number', inputMode: 'numeric', min: 1024, max: 65535,
              style: ui.input, placeholder: '3082', value: port,
              onChange: (e) => { setPort(e.target.value); setError(''); },
            }),
          ),
          h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 18, flexWrap: 'wrap' } },
            h('button', { type: 'submit', style: { ...ui.primary, opacity: busy ? .6 : 1 }, disabled: busy },
              busy ? t('remoteSaving') : t('remoteConnect')),
            editing && remote?.url ? h('button', {
              type: 'button', style: ui.btn,
              onClick: () => { setEditing(false); setUrl(remote.url ?? ''); setPort(String(remote.port ?? 3082)); setError(''); },
            }, t('remoteCancel')) : null,
            remote?.error && !error ? h('span', { style: { color: 'var(--dsw-alias-state-error-primary,#dc2626)', fontSize: 12 } }, remote.error) : null,
          ),
          error ? h('div', { style: ui.error, role: 'alert' }, error) : null,
          h('div', { style: { ...ui.muted, marginTop: 16, paddingTop: 14, borderTop: '1px solid var(--dsw-alias-border-l1,#e5e7eb)' } }, t('remoteHint')),
        ),
      ),
    );
  }

  return h('div', { style: ui.root, 'data-dsh-pocket-remote': 'viewer' },
    h('div', { style: ui.toolbar },
      h('strong', { style: { fontSize: 13, whiteSpace: 'nowrap' } }, t('remoteTitle')),
      h('span', { style: { ...ui.pill, ...(remote.error ? ui.pillErr : null) } },
        h('span', { style: { width: 6, height: 6, borderRadius: '50%', background: 'currentColor', display: 'inline-block' } }),
        running ? t('remoteRunning') : (remote.error ? t('remoteError') : t('remoteStarting'))),
      h('span', { style: ui.url, title: remote.url }, remote.url),
      h('button', { type: 'button', style: ui.btn, onClick: () => setReloadKey((k) => k + 1) }, t('remoteReload')),
      running ? h('button', {
        type: 'button', style: ui.btn,
        onClick: () => { try { window.open(remote.localUrl, '_blank', 'noopener,noreferrer'); } catch { /* ignore */ } },
      }, t('remoteOpenWindow')) : null,
      h('button', {
        type: 'button', style: ui.btn,
        onClick: () => { setUrl(remote.url ?? ''); setPort(String(remote.port ?? 3082)); setError(''); setEditing(true); },
      }, t('remoteEdit')),
    ),
    running
      ? h('iframe', {
        key: `${remote.localUrl}-${reloadKey}`,
        src: remote.localUrl,
        title: 'DSH Pairlink',
        style: ui.frame,
        sandbox: 'allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads allow-presentation allow-pointer-lock',
        allow: 'clipboard-read; clipboard-write; fullscreen; autoplay; camera; microphone; display-capture',
      })
      : h('div', { style: ui.center, role: 'status' },
        h('div', null,
          h('div', { style: { fontWeight: 500, marginBottom: 6 } }, remote.error ? t('remoteError') : t('remoteStarting')),
          remote.error ? h('div', { style: { ...ui.error, marginTop: 0 } }, remote.error) : null,
        )),
  );
}
