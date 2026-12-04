import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({
  getReferencingForm: vi.fn(async () => ({ success: false })),
  saveReferencingForm: vi.fn(async () => ({ success: true })),
}));

// A landlord testing their own invite link may be signed in; invite mode must ignore that account.
vi.mock('../../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'signed-in-landlord', name: 'Sam Host', email: 'sam@example.com' } }),
}));
vi.mock('../../services/firestoreService', () => ({
  firestoreService: {
    getReferencingForm: h.getReferencingForm,
    saveReferencingForm: h.saveReferencingForm,
    inviteGuarantor: vi.fn(),
  },
}));
vi.mock('../../services/storageService', () => ({ uploadToFirebaseStorage: vi.fn() }));
vi.mock('../../services/referencingService', () => ({ default: {} }));
vi.mock('../../config/apiBaseUrl', () => ({ getResolvedApiBaseUrl: () => 'http://api.test/api' }));
vi.mock('../referencing/ui/QuickFillBanner', () => ({ default: () => null }));
vi.mock('../referencing/SendReferencingModal', () => ({ default: () => null }));
vi.mock('sonner', () => ({ toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }) }));

import ReferencingModal from '../ReferencingModalLegacy';

const TOKEN = 'a'.repeat(48);
const DRAFT_KEY = `referencing_invite_${TOKEN}_formData`;
const doc = (name: string) => ({ name, type: 'application/pdf', size: 10, lastModified: 1, url: `https://storage.example/${name}` });

const completeDraft = {
  identity: {
    firstName: 'Jordan', lastName: 'Testperson', email: 'jordan@example.com', phoneNumber: '07123 456789',
    dateOfBirth: '1994-03-14', nationality: 'British', isBritish: true, identityProof: doc('id.jpg'),
  },
  employment: { employmentStatus: 'Full-time', companyDetails: 'Example Widgets Ltd', proofDocument: doc('letter.pdf') },
  residential: {
    currentAddress: '10 Sample Road', durationAtCurrentAddress: '1-2 years', residentialStatus: 'Renting',
    proofDocument: doc('bill.pdf'),
  },
  financial: { monthlyIncome: '2493.76', proofOfIncomeType: 'Payslip', proofOfIncomeDocument: doc('payslip.pdf') },
};

const renderInvite = (onInviteSubmitted = vi.fn()) => {
  render(
    <ReferencingModal
      isOpen
      onClose={() => undefined}
      mode="invite"
      inviteToken={TOKEN}
      inviteMeta={{ landlordName: 'Sam Host', tenantName: 'Tara Tenant', tenantEmail: 'tara@example.com', propertyAddress: '1 High St' }}
      onInviteSubmitted={onInviteSubmitted}
    />,
  );
  return onInviteSubmitted;
};

describe('ReferencingModal in invite mode', () => {
  beforeEach(() => {
    localStorage.clear();
    h.getReferencingForm.mockClear();
    h.saveReferencingForm.mockClear();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ success: true }) })));
  });

  it('shows the dashboard form as a page, filled from the invite, never touching the signed-in account', () => {
    renderInvite();
    expect(screen.getByText('Tenant Referencing Passport')).toBeTruthy();
    expect(screen.getByDisplayValue('Tara')).toBeTruthy();
    expect(screen.getByDisplayValue('tara@example.com')).toBeTruthy();
    expect(screen.queryByDisplayValue('sam@example.com')).toBeNull();
    expect(screen.queryByLabelText('Close modal')).toBeNull();
    expect(screen.queryByText('Save & Close')).toBeNull();
    expect(h.getReferencingForm).not.toHaveBeenCalled();
  });

  it('stays on a step and says what is missing', () => {
    renderInvite();
    fireEvent.click(screen.getByText('Continue'));
    expect(screen.getByRole('alert').textContent).toContain('Phone number');
    expect(screen.getByRole('alert').textContent).toContain('Proof of ID');
    expect(screen.getByText('1. Identity Verification')).toBeTruthy();
    expect(h.saveReferencingForm).not.toHaveBeenCalled();
  });

  it('asks for the living situation and hides the guarantor invite', () => {
    renderInvite();
    fireEvent.click(screen.getByText('Residential'));
    expect(screen.getByText('Your Living Situation *')).toBeTruthy();
    fireEvent.click(screen.getByText('Guarantor'));
    expect(screen.queryByText('Send Email Invite / Share Link')).toBeNull();
    expect(screen.getByText('Submit Application')).toBeTruthy();
  });

  it('submits a finished application to the landlord and clears the draft', async () => {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(completeDraft));
    const onInviteSubmitted = renderInvite();
    await waitFor(() => expect(screen.getByDisplayValue('Jordan')).toBeTruthy());

    fireEvent.click(screen.getByText('Guarantor'));
    fireEvent.click(screen.getByText('Submit Application'));

    await waitFor(() => expect(onInviteSubmitted).toHaveBeenCalled());
    const [url, init] = (fetch as any).mock.calls[0];
    expect(url).toBe('http://api.test/api/referencing/invite/submit');
    const body = JSON.parse(init.body);
    expect(body.token).toBe(TOKEN);
    expect(body.formData.residential.residentialStatus).toBe('Renting');
    expect(body.formData.employment.companyDetails).toBe('Example Widgets Ltd');
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(h.saveReferencingForm).not.toHaveBeenCalled();
  });

  it('does not submit an unfinished application and jumps to the first gap', async () => {
    localStorage.setItem(DRAFT_KEY, JSON.stringify({ ...completeDraft, residential: { ...completeDraft.residential, residentialStatus: '' } }));
    const onInviteSubmitted = renderInvite();
    await waitFor(() => expect(screen.getByDisplayValue('Jordan')).toBeTruthy());

    fireEvent.click(screen.getByText('Guarantor'));
    fireEvent.click(screen.getByText('Submit Application'));

    expect(fetch).not.toHaveBeenCalled();
    expect(onInviteSubmitted).not.toHaveBeenCalled();
    expect(screen.getByText('3. Residential History')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Living situation');
  });

  it('keeps the dashboard version unchanged', () => {
    render(<ReferencingModal isOpen onClose={() => undefined} />);
    expect(screen.getByText('Save & Close')).toBeTruthy();
    expect(screen.getByLabelText('Close modal')).toBeTruthy();
    expect(screen.queryByText('Your Living Situation *')).toBeNull();
  });
});
