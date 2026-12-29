import type { FrameEntry } from './frames';

const REQUEST = 'nf-download:request';
const MODE = 'nf-download:mode';
const READY = 'nf-download:ready';

export function isIOSStandalone(win: Window): boolean {
  const nav = win.navigator as Navigator & { standalone?: boolean };
  const ios = /iPhone|iPad|iPod/i.test(nav.userAgent) || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
  return win === win.top && ios && (nav.standalone === true || win.matchMedia?.('(display-mode: standalone)').matches === true);
}

/** Called only for entries surviving the current grant, identity and open-tab filters. */
export function downloadFrameOrigin(frame: FrameEntry): string | null {
  try {
    const source = new URL(frame.target);
    return source.protocol === 'https:' && source.origin === new URL(frame.browserBaseUrl).origin ? source.origin : null;
  } catch { return null; }
}

export function bindDownloadMode(win: Window, frame: HTMLIFrameElement, origin: string, iosStandalone: boolean) {
  let lastNonce: string | undefined;
  const live = () => frame.isConnected && new URL(frame.src).origin === origin;
  const reply = (nonce: string, mode: boolean) => frame.contentWindow?.postMessage({ v: 1, type: MODE, nonce, iosStandalone: mode }, origin);
  const onMessage = (event: MessageEvent) => {
    const data = event.data;
    if (event.source !== frame.contentWindow || event.origin !== origin || !live() ||
        data?.v !== 1 || data.type !== REQUEST || typeof data.nonce !== 'string' || !/^[a-f0-9]{32}$/.test(data.nonce)) return;
    lastNonce = data.nonce;
    reply(data.nonce, iosStandalone);
  };
  win.addEventListener('message', onMessage);
  // The NF document may have loaded before this listener was attached.
  if (live()) frame.contentWindow?.postMessage({ v: 1, type: READY }, origin);
  return () => {
    win.removeEventListener('message', onMessage);
    if (lastNonce && live()) reply(lastNonce, false);
  };
}
