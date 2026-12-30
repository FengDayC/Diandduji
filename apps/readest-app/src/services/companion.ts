import { createCompanionPage } from '@/app/reader/utils/companionPage';
import type { CompanionJob, CompanionResult } from '@/libs/companionTypes';
import type { FoliateView } from '@/types/view';

export async function connectCompanion(
  view: FoliateView,
  title: string,
  accessToken: string,
  signal: AbortSignal,
  onDisconnect: () => void,
) {
  // Never use the cloud API fallback or follow redirects with private page data.
  if (location.protocol !== 'https:' || !accessToken) throw new Error('HTTPS and sign-in required');
  const url = location.origin + '/api/companion';
  const connection = new AbortController();
  const post = async (action: string, token: string, body: object = {}) => {
    const closing = action === 'close';
    const response = await fetch(url, {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'origin',
      keepalive: closing,
      headers: {
        'Content-Type': 'application/json',
        'X-Reader-Action': action,
        Authorization: 'Bearer ' + token,
      },
      body: JSON.stringify(body),
      signal: closing
        ? AbortSignal.timeout(5000)
        : AbortSignal.any([signal, connection.signal, AbortSignal.timeout(25_000)]),
    });
    // A cancelled or timed-out MCP call may no longer be awaiting its reply.
    if (!response.ok && !(action === 'reply' && response.status === 409)) {
      throw new Error('Companion request failed');
    }
    return response;
  };

  const cancelOpen = () => connection.abort();
  window.addEventListener('pagehide', cancelOpen, { once: true });
  let pair: { reader: string; agent: string };
  try {
    pair = await (await post('open', accessToken)).json();
    signal.throwIfAborted();
    connection.signal.throwIfAborted();
  } finally {
    window.removeEventListener('pagehide', cancelOpen);
  }
  const { reader, agent } = pair;
  const page = createCompanionPage(view, title);

  const stop = () => {
    if (connection.signal.aborted) return;
    connection.abort();
    signal.removeEventListener('abort', stop);
    window.removeEventListener('pagehide', stop);
    page.dispose();
    void post('close', reader).catch(() => {});
    if (!signal.aborted) onDisconnect();
  };
  signal.addEventListener('abort', stop, { once: true });
  window.addEventListener('pagehide', stop, { once: true });

  const unavailable = { error: 'Page unavailable.' };
  const answer = async ({ id, command }: CompanionJob) => {
    let result: CompanionResult = unavailable;
    if (!document.hidden) {
      result = await page.run(command).catch(() => unavailable);
    }
    if (connection.signal.aborted) return;
    await post('reply', reader, { id, result: document.hidden ? unavailable : result });
  };
  const listen = async () => {
    while (!connection.signal.aborted) {
      const job: CompanionJob | null = await (await post('poll', reader)).json();
      if (job && !connection.signal.aborted) void answer(job).catch(stop);
    }
  };
  void listen().catch(stop);
  return { url, token: agent };
}
