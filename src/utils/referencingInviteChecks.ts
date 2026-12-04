/**
 * What a tenant still has to fill in before an invite application can go to
 * the landlord. Mirrors the server's check in ReferencingService.submitApplication,
 * so the form never lets someone reach Submit only to be refused.
 */

export const RESIDENTIAL_STATUS_OPTIONS = [
  'Renting',
  'Living with family or friends',
  'Homeowner',
  'Student accommodation',
  'Other',
] as const;

type AnyRecord = Record<string, any>;

const filled = (v: unknown) => String(v ?? '').trim() !== '';

/** A document counts once it has been uploaded, not while only a local preview exists. */
export function isUploaded(doc: unknown): boolean {
  if (!doc || typeof doc !== 'object') return false;
  const url = String((doc as AnyRecord).url || (doc as AnyRecord).dataUrl || '');
  return Boolean((doc as AnyRecord).name) && url !== '' && !url.startsWith('blob:');
}

/** Students, retired and unemployed applicants have no employer to name. */
export function hasEmployer(employmentStatus: unknown): boolean {
  const s = String(employmentStatus || '').toLowerCase();
  return s !== '' && !/unemploy|retire|student/.test(s);
}

/** Labels of the required fields still missing on one step (1–5). */
export function inviteStepMissing(form: AnyRecord, step: number): string[] {
  const missing: string[] = [];
  const need = (ok: boolean, label: string) => { if (!ok) missing.push(label); };

  switch (step) {
    case 1: {
      const id = form.identity || {};
      need(filled(id.firstName), 'First name');
      need(filled(id.lastName), 'Last name');
      need(filled(id.email), 'Email address');
      need(filled(id.phoneNumber), 'Phone number');
      need(filled(id.dateOfBirth), 'Date of birth');
      need(filled(id.nationality), 'Nationality');
      need(isUploaded(id.identityProof), 'Proof of ID');
      break;
    }
    case 2: {
      const emp = form.employment || {};
      need(filled(emp.employmentStatus), 'Employment status');
      if (hasEmployer(emp.employmentStatus)) need(filled(emp.companyDetails), 'Employer name');
      need(isUploaded(emp.proofDocument), 'Proof of employment or study');
      break;
    }
    case 3: {
      const res = form.residential || {};
      need(filled(res.currentAddress), 'Current address');
      need(filled(res.durationAtCurrentAddress), 'Time at current address');
      need(filled(res.residentialStatus), 'Living situation');
      need(isUploaded(res.proofDocument), 'Proof of address');
      break;
    }
    case 4: {
      const fin = form.financial || {};
      need(filled(fin.monthlyIncome), 'Monthly income');
      need(filled(fin.proofOfIncomeType), 'Proof of income type');
      need(isUploaded(fin.proofOfIncomeDocument), 'Proof of income');
      break;
    }
    default:
      // The guarantor step is optional.
      break;
  }
  return missing;
}

/** The first step (1–4) that is not ready, or null when the application can be submitted. */
export function firstIncompleteInviteStep(form: AnyRecord): number | null {
  for (const step of [1, 2, 3, 4]) {
    if (inviteStepMissing(form, step).length > 0) return step;
  }
  return null;
}
