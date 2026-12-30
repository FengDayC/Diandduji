// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import CompanionControl from '@/app/reader/components/CompanionControl';
import type { FoliateView } from '@/types/view';

const h = vi.hoisted(() => ({
  account: 'reader' as string | null,
  connect: vi.fn(),
  dispatch: vi.fn(),
  copy: vi.fn(),
}));

vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (key: string) => key }));
vi.mock('next/navigation', () => ({ useRouter: () => ({}) }));
vi.mock('@/utils/nav', () => ({ navigateToLogin: vi.fn() }));
vi.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ user: h.account ? { id: h.account } : null, token: 'sign-in' }),
}));
vi.mock('@/services/companion', () => ({ connectCompanion: h.connect }));
vi.mock('@/utils/event', () => ({ eventDispatcher: { dispatch: h.dispatch } }));
vi.mock('@/components/ModalPortal', () => ({
  default: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/Dialog', () => ({
  default: ({ children }: { children: ReactNode }) => <div role='dialog'>{children}</div>,
}));

const link = { url: 'https://library.example/api/companion', token: 'test-agent-token' };
const props = {
  bookKey: 'book-a',
  title: 'A',
  view: {} as FoliateView,
  isOpen: true,
  onClose: vi.fn(),
};
const button = (name: string) => screen.getByRole('button', { name });
const start = () => fireEvent.click(button('Start sharing'));
const signal = (): AbortSignal => h.connect.mock.calls[0]![3];

beforeEach(() => {
  vi.stubGlobal('location', { protocol: 'https:' });
  vi.stubGlobal('navigator', { clipboard: { writeText: h.copy } });
  h.account = 'reader';
  h.connect.mockResolvedValue(link);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

it('does not invite a user to sign in or start sharing over HTTP', () => {
  vi.stubGlobal('location', { protocol: 'http:' });
  const { rerender } = render(<CompanionControl {...props} />);
  expect(screen.queryByRole('button', { name: 'Start sharing' })).toBeNull();
  h.account = null;
  rerender(<CompanionControl {...props} />);
  expect(screen.queryByRole('button', { name: 'Sign in to share this page' })).toBeNull();
  expect(screen.getByRole('alert').textContent).toContain('HTTPS');
  expect(h.connect).not.toHaveBeenCalled();
});

it('requires sign-in and explicit consent, then copies only the requested credentials', async () => {
  h.account = null;
  const { rerender } = render(<CompanionControl {...props} />);
  expect(screen.queryByRole('button', { name: 'Start sharing' })).toBeNull();
  h.account = 'reader';
  rerender(<CompanionControl {...props} />);
  expect(h.connect).not.toHaveBeenCalled();
  start();
  await screen.findByText('Copy MCP URL');
  expect(h.connect).toHaveBeenCalledWith(props.view, 'A', 'sign-in', signal(), expect.any(Function));
  expect(document.body.innerHTML).not.toContain(link.token);
  expect(h.copy).not.toHaveBeenCalled();
  fireEvent.click(button('Copy MCP URL'));
  expect(h.copy).toHaveBeenLastCalledWith(link.url);
  fireEvent.click(button('Copy session token'));
  expect(h.copy).toHaveBeenLastCalledWith(link.token);
  rerender(<CompanionControl {...props} isOpen={false} />);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(signal().aborted).toBe(false);
  fireEvent.click(button('Stop sharing'));
  expect(signal().aborted).toBe(true);
  rerender(<CompanionControl {...props} />);
  expect(screen.queryByText('Copy session token')).toBeNull();
});

it.each(['view', 'book', 'account', 'logout', 'unmount'])('revokes on %s change', async (reason) => {
  const { rerender, unmount } = render(<CompanionControl {...props} />);
  start();
  await screen.findByText('Copy session token');
  if (reason === 'account') h.account = 'other-reader';
  if (reason === 'logout') h.account = null;
  if (reason === 'unmount') unmount();
  else {
    rerender(
      <CompanionControl
        {...props}
        view={reason === 'view' ? ({} as FoliateView) : props.view}
        bookKey={reason === 'book' ? 'book-b' : props.bookKey}
      />,
    );
  }
  expect(signal().aborted).toBe(true);
  expect(screen.queryByText('Copy session token')).toBeNull();
});

it('discards a late handshake and an old disconnect after a restart', async () => {
  let finish!: (value: typeof link) => void;
  h.connect.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  render(<CompanionControl {...props} />);
  start();
  fireEvent.click(button('Stop sharing'));
  expect(signal().aborted).toBe(true);
  start();
  await screen.findByText('Copy session token');
  await act(async () => {
    finish({ ...link, token: 'old-token' });
    h.connect.mock.calls[0]![4]();
  });
  fireEvent.click(button('Copy session token'));
  expect(h.copy).toHaveBeenLastCalledWith(link.token);
  act(() => h.connect.mock.calls[1]![4]());
  expect(screen.queryByText('Copy session token')).toBeNull();
  expect(h.dispatch).toHaveBeenCalledWith('toast', expect.objectContaining({ type: 'error' }));
});

it('offers a retry without exposing an exception or credentials', async () => {
  h.connect.mockRejectedValueOnce(new Error(link.token));
  render(<CompanionControl {...props} />);
  start();
  await screen.findByRole('alert');
  expect(document.body.innerHTML).not.toContain(link.token);
  expect(button('Start sharing')).toBeTruthy();
});
