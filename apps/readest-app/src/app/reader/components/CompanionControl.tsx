import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { MdStop } from 'react-icons/md';
import { useRouter } from 'next/navigation';
import Dialog from '@/components/Dialog';
import ModalPortal from '@/components/ModalPortal';
import { useAuth } from '@/context/AuthContext';
import { useTranslation } from '@/hooks/useTranslation';
import { connectCompanion } from '@/services/companion';
import type { FoliateView } from '@/types/view';
import { eventDispatcher } from '@/utils/event';
import { navigateToLogin } from '@/utils/nav';

interface CompanionControlProps {
  bookKey: string;
  title: string;
  view: FoliateView;
  isOpen: boolean;
  onClose: () => void;
  style?: CSSProperties;
}

export default function CompanionControl({
  bookKey,
  title,
  view,
  isOpen,
  onClose,
  style,
}: CompanionControlProps) {
  const _ = useTranslation();
  const router = useRouter();
  const { user, token } = useAuth();
  const owner = token && user?.id;
  const controller = useRef<AbortController | null>(null);
  const link = useRef<Awaited<ReturnType<typeof connectCompanion>> | null>(null);
  const [phase, setPhase] = useState<'idle' | 'starting' | 'active' | 'failed'>('idle');
  const sharing = phase === 'active' || phase === 'starting';

  const stop = useCallback(() => {
    controller.current?.abort();
    controller.current = null;
    link.current = null;
    setPhase('idle');
  }, []);

  // A recreated Foliate viewer loses the grant even if it opens the same book.
  // A routine token refresh for the same account does not change the owner.
  useLayoutEffect(() => stop, [bookKey, owner, stop, view]);

  const start = async () => {
    if (!owner || !token || controller.current) return;
    const session = new AbortController();
    controller.current = session;
    setPhase('starting');
    try {
      const credentials = await connectCompanion(view, title, token, session.signal, () => {
        if (session.signal.aborted) return;
        stop();
        eventDispatcher.dispatch('toast', { type: 'error', message: _('Page sharing ended') });
      });
      if (session.signal.aborted) return;
      link.current = credentials;
      setPhase('active');
    } catch {
      if (session.signal.aborted) return;
      stop();
      setPhase('failed');
    }
  };

  const copy = async (field: 'url' | 'token') => {
    if (!link.current) return;
    try {
      // No textarea fallback: the token must never enter the DOM.
      await navigator.clipboard.writeText(link.current[field]);
      eventDispatcher.dispatch('toast', { type: 'info', message: _('Copied to clipboard') });
    } catch {
      eventDispatcher.dispatch('toast', { type: 'error', message: _('Could not copy to clipboard') });
    }
  };

  if (!isOpen) {
    return sharing ? (
      <button
        type='button'
        className='btn btn-contrast btn-sm touch-target pointer-events-auto absolute! z-[11] rounded-full'
        style={style}
        onClick={stop}
      >
        <MdStop aria-hidden='true' />
        {_('Stop sharing')}
      </button>
    ) : null;
  }

  return (
    <ModalPortal showOverlay={false}>
      <Dialog
        isOpen={isOpen}
        onClose={onClose}
        snapHeight={0.7}
        title={_('Reading companion')}
        boxClassName='sm:min-w-[520px]! sm:h-auto'
      >
        <div className='mb-5 flex flex-col gap-3 text-start text-sm leading-relaxed'>
          <strong dir='auto' className='break-words'>
            {title}
          </strong>
          <p>
            {_(
              'The agent can read the title, chapter, visible text and selection as you turn pages. It can mark text temporarily.',
            )}
          </p>
          <p>
            {_(
              'Use HTTPS. Sharing pauses in the background and ends after 60 minutes or when you leave this book.',
            )}
          </p>
          {location.protocol !== 'https:' ? (
            <p role='alert'>{_('Open your library over HTTPS to share a page')}</p>
          ) : !owner ? (
            <button
              type='button'
              className='btn btn-contrast'
              onClick={() => navigateToLogin(router)}
            >
              {_('Sign in to share this page')}
            </button>
          ) : (
            <>
              {phase === 'failed' && (
                <p role='alert'>
                  {_('Could not start sharing. Check your sign-in, HTTPS and server settings.')}
                </p>
              )}
              {phase === 'starting' && <p role='status'>{_('Starting page sharing…')}</p>}
              {phase === 'active' && (
                <>
                  <p role='status'>
                    {_(
                      'Sharing is on. Only paste the URL and Bearer token into a trusted MCP client. Keep the token private.',
                    )}
                  </p>
                  <div className='flex flex-wrap gap-2'>
                    <button
                      type='button'
                      className='btn btn-ghost eink-bordered bg-base-200 grow'
                      onClick={() => copy('url')}
                    >
                      {_('Copy MCP URL')}
                    </button>
                    <button
                      type='button'
                      className='btn btn-ghost eink-bordered bg-base-200 grow'
                      onClick={() => copy('token')}
                    >
                      {_('Copy session token')}
                    </button>
                  </div>
                </>
              )}
              <button type='button' className='btn btn-contrast' onClick={sharing ? stop : start}>
                {sharing ? _('Stop sharing') : _('Start sharing')}
              </button>
            </>
          )}
        </div>
      </Dialog>
    </ModalPortal>
  );
}
