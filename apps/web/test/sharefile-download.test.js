import { expect, test } from 'bun:test';
import { bindDownloadMode, downloadFrameOrigin, isIOSStandalone } from '../src/lib/downloadMode.ts';
import { connectDownloadMode, prepareShareFile, shareAvailable, shareFileHref, shareFromClick } from '../../../deploy/nf-pwa-download.js';

const hub = 'https://hub.example.test', nf = 'https://nf.example.test';
const href = nf + '/api/shares/test-1_A';
const phone = { userAgent: 'iPhone', platform: 'iPhone', maxTouchPoints: 5 };
function view(navigator = phone) {
  const listeners = new Map(), timers = new Map();
  let timerId = 0;
  const win = {
    navigator, crypto, matchMedia: () => ({ matches: false }),
    addEventListener: (key, fn) => listeners.set(key, fn), removeEventListener: key => listeners.delete(key),
    emit: (key, event) => listeners.get(key)?.(event),
    setTimeout: fn => { timers.set(++timerId, fn); return timerId; }, clearTimeout: id => timers.delete(id),
    advance: () => { const next = timers.entries().next().value; if (next) { timers.delete(next[0]); next[1](); } },
  };
  win.top = win.parent = win;
  return win;
}

test('only a plain same-origin ShareFile download matches', () => {
  expect(shareFileHref('/api/shares/test-1_A', nf + '/chat', nf)).toBe(href);
  expect(shareFileHref(href, nf, nf)).toBe(href);
  for (const raw of [href + '/preview', href + '/preview-info', href + '/', href + '?token=sample', href + '#', href + '/..', '/api/shares/a%2fb', '/api/fs/download', 'blob:' + href, href.replace(nf, hub)]) {
    expect(shareFileHref(raw, nf, nf)).toBeNull();
  }
});

test('ordinary browser and desktop stay in native link mode; home-screen iPhone and touch iPad opt in', () => {
  for (const [nav, media, expected] of [[phone, false, false], [{ ...phone, standalone: true }, false, true], [{ userAgent: 'Safari', platform: 'MacIntel', maxTouchPoints: 5 }, true, true], [{ userAgent: 'Safari', platform: 'MacIntel', maxTouchPoints: 0 }, true, false]]) {
    const win = view(nav), modes = [];
    win.matchMedia = () => ({ matches: media });
    expect(isIOSStandalone(win)).toBe(expected);
    connectDownloadMode(win, hub, enabled => modes.push(enabled));
    expect(modes.includes(true)).toBe(expected);
  }
});

test('only the live iframe window at its granted origin receives a mode', () => {
  const win = view(), messages = [];
  const entry = { target: nf + '/chats/1', browserBaseUrl: nf };
  expect(downloadFrameOrigin(entry)).toBe(nf);
  expect(downloadFrameOrigin({ ...entry, target: hub })).toBeNull();
  const source = { postMessage: (...args) => messages.push(args) };
  const frame = { src: entry.target, isConnected: true, contentWindow: source };
  const remove = bindDownloadMode(win, frame, downloadFrameOrigin(entry), true);
  messages.length = 0;
  const nonce = 'a'.repeat(32), data = { v: 1, type: 'nf-download:request', nonce };
  win.emit('message', { data, source: {}, origin: nf });
  win.emit('message', { data, source, origin: hub });
  frame.isConnected = false;
  win.emit('message', { data, source, origin: nf });
  expect(messages).toHaveLength(0);
  frame.isConnected = true;
  win.emit('message', { data, source, origin: nf });
  expect(messages).toEqual([[{ v: 1, type: 'nf-download:mode', nonce, iosStandalone: true }, nf]]);
  remove();
  expect(messages[1][0].iosStandalone).toBe(false);
  win.emit('message', { data, source, origin: nf });
  expect(messages).toHaveLength(2);
});

test('child handshake has bounded retries and accepts only its parent, configured origin and fresh nonce', () => {
  const win = view(), messages = [], modes = [];
  win.parent = win.top = { postMessage: (...args) => messages.push(args) };
  connectDownloadMode(win, hub, m => modes.push(m));
  for (let i = 0; i < 8; i++) win.advance();
  expect(messages).toHaveLength(4);
  expect(messages.every(([, target]) => target === hub)).toBe(true);
  const old = { v: 1, type: 'nf-download:mode', nonce: messages[0][0].nonce, iosStandalone: true };
  win.emit('message', { data: old, source: win.parent, origin: hub });
  win.emit('message', { data: { v: 1, type: 'nf-download:ready' }, source: win.parent, origin: hub });
  const data = { ...old, nonce: messages[4][0].nonce };
  win.emit('message', { data, source: {}, origin: hub });
  win.emit('message', { data, source: win.parent, origin: nf });
  win.emit('message', { data: old, source: win.parent, origin: hub });
  expect(modes).toEqual([false]);
  win.emit('message', { data, source: win.parent, origin: hub });
  expect(modes).toEqual([false, true]);
});

test('one same-origin GET preserves file bytes, media type and a safe UTF-8 basename', async () => {
  const requests = [], bytes = new Uint8Array([1, 127, 255]);
  const file = await prepareShareFile(href, new AbortController(), async (...args) => {
    requests.push(args);
    return new Response(bytes, { headers: { 'Content-Disposition': "attachment; filename=backup.pdf; filename*=UTF-8''dir%2F%E5%9B%BE%0A.pdf", 'Content-Type': 'application/pdf', 'Content-Length': '3' } });
  });
  expect(requests).toHaveLength(1);
  expect(requests[0][0]).toBe(href);
  expect(requests[0][1]).toMatchObject({ method: 'GET', mode: 'same-origin', credentials: 'same-origin', redirect: 'error' });
  expect(file.name).toBe('图.pdf'); expect(file.type).toBe('application/pdf');
  expect(new Uint8Array(await file.arrayBuffer())).toEqual(bytes);
});

test('HTTP errors, partial responses and non-attachments never become files', async () => {
  for (const [status, disposition] of [[401, 'attachment'], [404, 'attachment'], [206, 'attachment'], [200, 'inline'], [200, '']]) {
    const fetchFile = () => new Response('example', { status, headers: { 'Content-Disposition': disposition } });
    await expect(prepareShareFile(href, new AbortController(), fetchFile)).rejects.toThrow();
  }
});

test('size limit cancels immediately on declared length or while reading a body without length', async () => {
  const piece = new Uint8Array(4 * 1024 * 1024);
  for (const declared of [true, false]) {
    let pulls = 0, cancelled = false;
    const stream = new ReadableStream({ pull(c) { pulls++; c.enqueue(piece); }, cancel() { cancelled = true; } }, { highWaterMark: 0 });
    const headers = new Headers({ 'Content-Disposition': 'attachment' });
    if (declared) headers.set('Content-Length', String(32 * 1024 * 1024 + 1));
    const controller = new AbortController();
    await expect(prepareShareFile(href, controller, () => new Response(stream, { headers }))).rejects.toThrow('32 MiB');
    expect(controller.signal.aborted && cancelled).toBe(true);
    expect(pulls).toBe(declared ? 0 : 9);
  }
});

test('closing an in-flight request releases a pending reader', async () => {
  let started, cancelled = false;
  const reading = new Promise(resolve => { started = resolve; });
  const stream = new ReadableStream({ pull() { started(); }, cancel() { cancelled = true; } }, { highWaterMark: 0 });
  const controller = new AbortController();
  const preparing = prepareShareFile(href, controller, () => new Response(stream, { headers: { 'Content-Disposition': 'attachment' } }));
  await reading;
  controller.abort();
  await expect(preparing).rejects.toMatchObject({ name: 'AbortError' });
  expect(cancelled && !stream.locked).toBe(true);
});

test('unknown policy feature names defer to native canShare, while a recognized denial is respected', () => {
  const nav = { canShare() {}, share() {} };
  const gate = features => shareAvailable({ File, navigator: nav, document: { featurePolicy: { features: () => features, allowsFeature: () => false } } });
  expect(gate([])).toBe(true);
  expect(gate(['web-share'])).toBe(false);
});

test('share starts during the click, passes only the file and permits another attempt after cancellation', async () => {
  const file = new File(['fixture'], 'example.txt', { type: 'text/plain' });
  let calls = 0;
  const nav = { canShare: () => true, share(data) { expect(data).toEqual({ files: [file] }); calls++; return calls === 1 ? Promise.reject(new DOMException('cancel', 'AbortError')) : Promise.resolve(); } };
  const pending = shareFromClick(nav, file);
  expect(calls).toBe(1);
  expect(await pending).toContain('已取消');
  expect(await shareFromClick(nav, file)).toContain('已交给系统');
  await expect(shareFromClick({ ...nav, canShare: () => false }, file)).rejects.toThrow();
  expect(calls).toBe(2);
});
