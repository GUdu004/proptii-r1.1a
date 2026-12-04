import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AdminDesignPartner } from '../../../services/adminDashboardService';

const designPartners = vi.fn();
const updateDesignPartner = vi.fn();
vi.mock('../../../services/adminDashboardService', () => ({
  default: {
    designPartners: (...a: unknown[]) => designPartners(...a),
    updateDesignPartner: (...a: unknown[]) => updateDesignPartner(...a),
  },
}));

import { DesignPartnersView } from '../DesignPartnersView';

const row: AdminDesignPartner = {
  uid: 'dp-1',
  name: 'Nia Partner',
  since: '2026-11-12T10:00:00.000Z',
  inChannel: true,
  consent: false,
  consentAt: null,
  nextReminder: { slot: 'Week 2', due: '2026-11-26' },
  lastReminder: { slot: 'w1', outcome: 'refused', at: '2026-11-19T10:00:00.000Z', reason: 'no_consent' },
};

const renderView = () => render(<MemoryRouter><DesignPartnersView /></MemoryRouter>);

describe('DesignPartnersView', () => {
  beforeEach(() => {
    designPartners.mockReset();
    updateDesignPartner.mockReset();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
  });

  it('shows each partner with consent and reminder status', async () => {
    designPartners.mockResolvedValue([row]);
    renderView();
    expect(await screen.findByText('Nia Partner')).toBeInTheDocument();
    expect(screen.getByText('Joined via design partner link')).toBeInTheDocument();
    expect(screen.getByText('Not recorded')).toBeInTheDocument();
    expect(screen.getByText('no consent recorded')).toBeInTheDocument();
    expect(screen.getByText(/Week 2, 26 Nov 2026/)).toBeInTheDocument();
  });

  it('records consent after confirming', async () => {
    designPartners.mockResolvedValueOnce([row]).mockResolvedValueOnce([{ ...row, consent: true, consentAt: '2026-11-24T10:00:00.000Z' }]);
    updateDesignPartner.mockResolvedValue({ success: true });
    renderView();
    fireEvent.click(await screen.findByRole('checkbox'));
    expect(window.confirm).toHaveBeenCalled();
    await waitFor(() => expect(updateDesignPartner).toHaveBeenCalledWith('dp-1', { feedbackReminderConsent: true }));
    expect(await screen.findByText(/Yes, recorded/)).toBeInTheDocument();
  });

  it('adds a partner by account ID', async () => {
    designPartners.mockResolvedValue([]);
    updateDesignPartner.mockResolvedValue({ success: true });
    renderView();
    fireEvent.change(await screen.findByLabelText('Account ID'), { target: { value: ' abc123 ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(updateDesignPartner).toHaveBeenCalledWith('abc123', { designPartner: true }));
  });
});
