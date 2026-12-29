// Served as a same-origin ES module by the optional NF PWA bridge.
const MAX_BYTES = 32 * 1024 * 1024;
const BLOCK_BYTES = 64 * 1024;
const TOO_LARGE = '文件超过 32 MiB，请复制下载链接。';
const UNSUPPORTED = '此处无法分享这个文件，请复制下载链接。';
class DownloadError extends Error {}

export function shareFileHref(raw, base, origin) {
  if (!raw || /[\s\\?#%]/.test(raw) || /(?:^|\/)\.{1,2}(?:\/|$)/.test(raw)) return null;
  try {
    const url = new URL(raw, base);
    if (url.protocol === 'https:' && url.href === origin + url.pathname && /^\/api\/shares\/[A-Za-z0-9_-]+$/.test(url.pathname)) return url.href;
  } catch { /* The original link keeps its normal behavior. */ }
  return null;
}

function attachmentName(header) {
  const params = /;\s*([^\s=;]+)\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;\s]+))\s*/gy;
  params.lastIndex = header.indexOf(';');
  let plain, extended, match;
  while ((match = params.exec(header))) {
    const key = match[1].toLowerCase();
    const value = match[2] === undefined ? match[3] : match[2].replace(/\\(.)/g, '$1');
    if (key === 'filename*' && extended === undefined) {
      const utf8 = /^utf-8'[A-Za-z0-9-]*'((?:[A-Za-z0-9!#$&+.^_`|~-]|%[\da-f]{2})+)$/i.exec(value);
      if (utf8) try { extended = decodeURIComponent(utf8[1]); } catch { /* Try the ASCII fallback. */ }
    } else if (key === 'filename' && plain === undefined && /^[\x20-\x7e]+$/.test(value)) plain = value;
  }
  const name = (extended || plain || '').split(/[/\\]/).pop()
    .replace(/[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[<>:"|?*]/g, '_').replace(/^[.\s]+|[.\s]+$/g, '');
  return Array.from(name).slice(0, 150).join('') || '下载文件';
}

export async function prepareShareFile(href, controller, fetchFile = fetch) {
  const { signal } = controller;
  const blocks = [];
  let response, reader, finished = false;
  function cancelBody() {
    blocks.length = 0;
    if (reader) void reader.cancel().catch(() => {});
    else if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {});
  }
  const checkAbort = () => { if (signal.aborted) throw new DOMException('Cancelled', 'AbortError'); };
  signal.addEventListener('abort', cancelBody, { once: true });
  try {
    checkAbort();
    response = await fetchFile(href, { method: 'GET', mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer', signal });
    checkAbort();
    if (response.status === 401 || response.status === 403) throw new DownloadError('没有下载权限，请确认原站登录状态。');
    if (response.status === 404 || response.status === 410) throw new DownloadError('文件链接已失效，请重新获取。');
    const disposition = (response.headers.get('Content-Disposition') || '').trim();
    if (response.status !== 200 || !/^attachment\s*(?:;|$)/i.test(disposition)) throw new DownloadError('未收到文件，请确认下载链接。');
    const rawLength = response.headers.get('Content-Length');
    const length = rawLength !== null && /^\d+$/.test(rawLength) ? Number(rawLength) : null;
    if (length !== null && length > MAX_BYTES) throw new DownloadError(TOO_LARGE);
    if (!response.body?.getReader) throw new DownloadError(UNSUPPORTED);

    reader = response.body.getReader();
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      checkAbort();
      if (done) break;
      if (value.byteLength > MAX_BYTES - total) throw new DownloadError(TOO_LARGE);
      // A sender can choose tiny chunks. Keep at most 512 blocks, independent of their number.
      for (let start = 0; start < value.byteLength;) {
        const offset = total % BLOCK_BYTES;
        if (!offset) blocks.push(new Uint8Array(BLOCK_BYTES));
        const count = Math.min(value.byteLength - start, BLOCK_BYTES - offset);
        blocks[blocks.length - 1].set(value.subarray(start, start + count), offset);
        start += count;
        total += count;
      }
    }
    const encoding = response.headers.get('Content-Encoding');
    if (length !== null && (!encoding || encoding.toLowerCase() === 'identity') && total !== length) throw new DownloadError('文件传输不完整，请关闭后重试。');
    if (total % BLOCK_BYTES) blocks[blocks.length - 1] = blocks[blocks.length - 1].subarray(0, total % BLOCK_BYTES);
    const type = (response.headers.get('Content-Type') || '').split(';')[0].trim() || 'application/octet-stream';
    const file = new File(blocks, attachmentName(disposition), { type });
    finished = true;
    return file;
  } finally {
    if (!finished) {
      if (signal.aborted) cancelBody();
      else controller.abort();
    }
    signal.removeEventListener('abort', cancelBody);
    reader?.releaseLock();
    blocks.length = 0;
  }
}

export function connectDownloadMode(win, hubOrigin, setEnabled) {
  const nav = win.navigator;
  const ios = /iPhone|iPad|iPod/i.test(nav.userAgent) || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
  if (!ios) return;
  if (win === win.parent) {
    const update = () => setEnabled(nav.standalone === true || win.matchMedia?.('(display-mode: standalone)').matches === true);
    update();
    win.addEventListener('pagehide', () => setEnabled(false));
    win.addEventListener('pageshow', update);
    return;
  }
  try {
    const trusted = new URL(hubOrigin);
    if (trusted.protocol !== 'https:' || trusted.origin !== hubOrigin) return;
  } catch { return; }
  const parent = win.parent;
  let nonce, timer;
  function requestMode() {
    win.clearTimeout(timer);
    nonce = Array.from(win.crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    let attempts = 0;
    function send() {
      parent.postMessage({ v: 1, type: 'nf-download:request', nonce }, hubOrigin);
      if (++attempts < 4) timer = win.setTimeout(send, attempts * 250);
      else timer = win.setTimeout(() => { nonce = undefined; setEnabled(false); }, 1000);
    }
    send();
  }
  win.addEventListener('message', event => {
    const data = event.data;
    if (event.source !== parent || event.origin !== hubOrigin || data?.v !== 1) return;
    if (data.type === 'nf-download:ready') { requestMode(); return; }
    if (data.type !== 'nf-download:mode' || !nonce || data.nonce !== nonce || typeof data.iosStandalone !== 'boolean') return;
    win.clearTimeout(timer);
    setEnabled(data.iosStandalone);
  });
  win.addEventListener('pagehide', () => { win.clearTimeout(timer); nonce = undefined; setEnabled(false); });
  win.addEventListener('pageshow', event => { if (event.persisted) requestMode(); });
  requestMode();
}

export function shareAvailable(win) {
  const policy = win.document.permissionsPolicy || win.document.featurePolicy;
  try {
    if (typeof win.File !== 'function' || typeof win.navigator.share !== 'function' || typeof win.navigator.canShare !== 'function') return false;
    // Legacy policy introspection can return false for an unknown name even when canShare(files) permits it.
    const recognized = policy?.features?.().includes('web-share');
    return !recognized || !policy?.allowsFeature || policy.allowsFeature('web-share');
  } catch { return false; }
}

function canShareFile(nav, data) {
  try { return nav.canShare(data); } catch { return false; }
}

export async function shareFromClick(nav, file) {
  const data = { files: [file] };
  if (!canShareFile(nav, data)) throw new DownloadError(UNSUPPORTED);
  try {
    // Start the native share sheet synchronously inside this button's user activation.
    await nav.share(data);
    return '文件已交给系统。';
  } catch (error) {
    if (error?.name === 'AbortError') return '已取消分享，可以再试一次。';
    throw new DownloadError('系统未能分享，可重试或复制下载链接。');
  }
}

function createDialog(doc) {
  const dialog = doc.createElement('dialog');
  dialog.setAttribute('role', 'dialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.setAttribute('aria-labelledby', 'nf-sharefile-download-title');
  Object.assign(dialog.style, {
    boxSizing: 'border-box', width: 'min(22rem, calc(100% - 1rem))', maxHeight: 'calc(100% - 1rem)', overflow: 'auto',
    margin: 'auto', padding: '1rem', border: '1px solid var(--mantine-color-default-border, GrayText)', borderRadius: '0.8rem',
    color: 'var(--mantine-color-text, CanvasText)', background: 'var(--mantine-color-body, Canvas)',
    fontFamily: 'inherit', fontSize: '1rem', boxShadow: '0 8px 36px #0004',
  });
  const title = doc.createElement('h2');
  title.id = 'nf-sharefile-download-title';
  title.textContent = '下载文件';
  Object.assign(title.style, { margin: '0', fontSize: '1.12em' });
  const name = doc.createElement('div');
  name.dir = 'auto';
  name.hidden = true;
  Object.assign(name.style, { overflowWrap: 'anywhere', marginTop: '0.5em' });
  const status = doc.createElement('p');
  status.setAttribute('role', 'status');
  status.textContent = '正在准备文件…';
  status.style.margin = '0.6em 0 1em';
  const manual = doc.createElement('input');
  manual.readOnly = true;
  manual.hidden = true;
  manual.inputMode = 'none';
  manual.setAttribute('aria-label', '下载链接，长按复制');
  Object.assign(manual.style, { boxSizing: 'border-box', width: '100%', fontSize: '16px', marginBottom: '0.6em' });
  const actions = doc.createElement('div');
  Object.assign(actions.style, { display: 'flex', flexWrap: 'wrap', gap: '0.5em' });
  function button(label) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.textContent = label;
    Object.assign(button.style, { minHeight: '44px', borderRadius: '0.5rem', padding: '0.3em 0.8em', font: 'inherit', cursor: 'pointer', color: 'inherit', background: 'var(--mantine-color-default, ButtonFace)', border: '1px solid var(--mantine-color-default-border, GrayText)' });
    actions.append(button);
    return button;
  }
  const save = button('保存或分享'), copy = button('复制下载链接'), close = button('取消');
  save.hidden = copy.hidden = true;
  Object.assign(save.style, { color: 'white', background: 'var(--mantine-primary-color-filled, #24666a)' });
  dialog.append(title, name, status, manual, actions);
  doc.body.append(dialog);
  let root = dialog;
  try { dialog.showModal(); } catch { /* Older WebKit needs the in-page modal below. */ }
  if (!dialog.open) {
    root = doc.createElement('div');
    Object.assign(root.style, { position: 'fixed', inset: '0', display: 'grid', placeItems: 'center', zIndex: '2147483647', background: '#0006' });
    dialog.setAttribute('open', '');
    dialog.style.position = 'static';
    root.append(dialog);
    doc.body.append(root);
    dialog.addEventListener('keydown', event => {
      if (event.key !== 'Tab') return;
      const buttons = [manual, save, copy, close].filter(el => !el.hidden && !el.disabled);
      const edge = event.shiftKey ? buttons[0] : buttons[buttons.length - 1];
      if (doc.activeElement === edge) { event.preventDefault(); (event.shiftKey ? buttons[buttons.length - 1] : buttons[0]).focus(); }
    });
  }
  close.focus({ preventScroll: true });
  return { root, dialog, name, status, manual, save, copy, close };
}

function openDownload(win, trigger, href, onClose) {
  const { dialog, root, name, status, manual, save, copy, close } = createDialog(win.document);
  const nav = win.navigator;
  const controller = new AbortController();
  let closed = false, timedOut = false, file, timer;
  function dismiss() {
    if (closed) return;
    closed = true;
    win.clearTimeout(timer);
    controller.abort();
    file = undefined;
    manual.value = '';
    root.remove();
    onClose();
    if (trigger.isConnected) trigger.focus({ preventScroll: true });
  }
  function fallback(message) {
    file = undefined;
    save.hidden = true;
    copy.hidden = false;
    close.textContent = '关闭';
    status.textContent = message;
  }
  function expireFile() {
    win.clearTimeout(timer);
    timer = win.setTimeout(() => fallback('文件准备已过期，请重新点下载链接。'), 5 * 60_000);
  }
  close.addEventListener('click', dismiss);
  dialog.addEventListener('close', dismiss);
  dialog.addEventListener('cancel', event => { event.preventDefault(); dismiss(); });
  dialog.addEventListener('keydown', event => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); dismiss(); } });
  save.addEventListener('click', async () => {
    if (!file || save.disabled) return;
    win.clearTimeout(timer);
    save.disabled = true;
    try {
      const result = await shareFromClick(nav, file);
      if (!closed) status.textContent = result;
    } catch (error) {
      if (!closed) { status.textContent = error instanceof DownloadError ? error.message : UNSUPPORTED; copy.hidden = false; }
    } finally {
      if (!closed) { save.disabled = false; expireFile(); }
    }
  });
  copy.addEventListener('click', async () => {
    try {
      await nav.clipboard.writeText(href);
      if (!closed) status.textContent = '已复制，持有链接的人可以访问文件。';
    } catch {
      if (closed) return;
      manual.value = href;
      manual.hidden = false;
      status.textContent = '长按下方链接复制，持有链接的人可以访问文件。';
      manual.focus(); manual.select();
    }
  });
  if (shareAvailable(win)) {
    timer = win.setTimeout(() => { timedOut = true; controller.abort(); fallback('准备超时，可复制链接或关闭后重试。'); }, 60_000);
    void prepareShareFile(href, controller).then(prepared => {
      if (closed || controller.signal.aborted) return;
      win.clearTimeout(timer);
      if (!canShareFile(nav, { files: [prepared] })) { fallback(UNSUPPORTED); return; }
      file = prepared;
      name.textContent = file.name;
      name.hidden = save.hidden = false;
      close.textContent = '关闭';
      status.textContent = '文件已准备好。';
      expireFile();
    }).catch(error => {
      if (closed || timedOut) return;
      win.clearTimeout(timer);
      fallback(error instanceof DownloadError ? error.message : '准备失败，可复制链接或关闭后重试。');
    });
  } else fallback(UNSUPPORTED);
  return dismiss;
}

function install(win, hubOrigin) {
  const doc = win.document;
  let dismiss;
  function onClick(event) {
    if (!event.isTrusted || !event.cancelable || event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.shiftKey || event.metaKey) return;
    const link = event.target?.closest?.('a[href]');
    if (!link || link.isContentEditable) return;
    // Markdown links use _blank and the preview fallback sets download. The ShareFile URL identifies both.
    const href = shareFileHref(link.getAttribute('href'), link.baseURI, win.location.origin);
    if (!href) return;
    event.preventDefault();
    event.stopPropagation();
    if (!dismiss) dismiss = openDownload(win, link, href, () => { dismiss = undefined; });
  }
  connectDownloadMode(win, hubOrigin, enabled => {
    if (enabled) doc.addEventListener('click', onClick, true);
    else { doc.removeEventListener('click', onClick, true); dismiss?.(); }
  });
}

if (typeof document !== 'undefined') {
  const script = Array.from(document.scripts).find(tag => tag.type === 'module' && tag.src === import.meta.url && tag.hasAttribute('data-nf-hub-origin'));
  if (script) install(window, script.dataset.nfHubOrigin);
}
