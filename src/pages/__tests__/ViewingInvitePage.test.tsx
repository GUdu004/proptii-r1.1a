import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import ViewingInvitePage, { type ViewingInvite } from '../ViewingInvitePage';

vi.mock('../../config/apiBaseUrl', () => ({ getResolvedApiBaseUrl: () => 'https://api.test/api' }));

const invite: ViewingInvite = {
  status: 'confirmed',
  date: '2026-12-01',
  time: '14:00',
  preference: 'In-Person Viewing',
  property: { street: '1 High St', town: 'Leeds', postcode: 'LS1 1AA' },
  hostName: 'Sam Host',
  tenantFirstName: 'Tara',
  tenantResponse: null,
  rescheduleRequest: null,
};

function json(status: number, body: unknown) {
  return Promise.resolve({ ok: status < 400, status, json: () => Promise.resolve(body) } as Response);
}

function renderAt(url: string) {
  return render(
    <MemoryRouter initialEntries={[url]}>
      <ViewingInvitePage />
    </MemoryRouter>,
  );
}

describe('ViewingInvitePage', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the viewing and lets the tenant confirm without an account', async () => {
    fetchMock
      .mockReturnValueOnce(json(200, invite))
      .mockReturnValueOnce(json(200, { ...invite, tenantResponse: 'attending' }));

    renderAt('/viewing-invite?token=abc');

    expect(await screen.findByText('1 High St, Leeds, LS1 1AA')).toBeInTheDocument();
    expect(screen.getByText('Arranged by Sam Host')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledWith('https://api.test/api/viewing-invites/abc');

    fireEvent.click(screen.getByRole('button', { name: "I'll be there" }));

    expect(await screen.findByText(/You confirmed you'll be there/)).toBeInTheDocument();
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe('https://api.test/api/viewing-invites/abc/respond');
    expect(JSON.parse((init as RequestInit).body as string)).toEqual({ action: 'attending' });
  });

  it('sends a reschedule request with the new slot', async () => {
    // Always a future date: the date picker refuses days in the past.
    const newDate = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    fetchMock
      .mockReturnValueOnce(json(200, invite))
      .mockReturnValueOnce(json(200, {
        ...invite,
        tenantResponse: 'reschedule_requested',
        rescheduleRequest: { date: newDate, time: '17:00' },
      }));

    renderAt('/viewing-invite?token=abc');
    fireEvent.click(await screen.findByRole('button', { name: 'Ask for a different time' }));
    fireEvent.change(screen.getByLabelText('New date'), { target: { value: newDate } });
    fireEvent.change(screen.getByLabelText('New time'), { target: { value: '17:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send request' }));

    expect(await screen.findByText(/You asked to move it to/)).toBeInTheDocument();
    expect(JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string)).toEqual({
      action: 'reschedule',
      proposedDate: newDate,
      proposedTime: '17:00',
    });
  });

  it('explains an expired link', async () => {
    fetchMock.mockReturnValueOnce(json(410, { message: 'This viewing link has expired' }));
    renderAt('/viewing-invite?token=old');
    expect(await screen.findByText(/This viewing link has expired. Ask your landlord/)).toBeInTheDocument();
  });

  it('hides the actions once the viewing is cancelled', async () => {
    fetchMock.mockReturnValueOnce(json(200, { ...invite, status: 'cancelled', tenantResponse: 'cancelled' }));
    renderAt('/viewing-invite?token=abc');
    expect(await screen.findByText('This viewing is cancelled.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: "I'll be there" })).toBeNull();
  });
});
