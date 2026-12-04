import { describe, expect, it } from 'vitest';
import { firstIncompleteInviteStep, inviteStepMissing, isUploaded } from '../referencingInviteChecks';

const doc = (name: string) => ({ name, type: 'application/pdf', url: `https://storage.example/${name}` });

const completeForm = () => ({
  identity: {
    firstName: 'Jordan', lastName: 'Testperson', email: 'jordan@example.com', phoneNumber: '07123 456789',
    dateOfBirth: '1994-03-14', nationality: 'British', identityProof: doc('id.jpg'),
  },
  employment: { employmentStatus: 'Full-time', companyDetails: 'Example Widgets Ltd', proofDocument: doc('letter.pdf') },
  residential: {
    currentAddress: '10 Sample Road', durationAtCurrentAddress: '1-2 years', residentialStatus: 'Renting',
    proofDocument: doc('bill.pdf'),
  },
  financial: { monthlyIncome: '2493.76', proofOfIncomeType: 'Payslip', proofOfIncomeDocument: doc('payslip.pdf') },
  guarantor: {},
});

describe('invite referencing checks', () => {
  it('lets a complete application through', () => {
    expect(firstIncompleteInviteStep(completeForm())).toBeNull();
  });

  it('does not count a document that is still only a local preview', () => {
    expect(isUploaded({ name: 'id.jpg', url: 'blob:http://localhost/abc' })).toBe(false);
    const form = completeForm();
    form.identity.identityProof = { name: 'id.jpg', type: 'image/jpeg', url: 'blob:http://localhost/abc' };
    expect(inviteStepMissing(form, 1)).toEqual(['Proof of ID']);
  });

  it('asks a full-time worker for their employer but not a student', () => {
    const worker = completeForm();
    worker.employment.companyDetails = '';
    expect(inviteStepMissing(worker, 2)).toEqual(['Employer name']);

    const student = completeForm();
    student.employment = { employmentStatus: 'Student', companyDetails: '', proofDocument: doc('student-letter.pdf') };
    expect(inviteStepMissing(student, 2)).toEqual([]);
  });

  it('needs the living situation the server requires', () => {
    const form = completeForm();
    form.residential.residentialStatus = '';
    expect(inviteStepMissing(form, 3)).toEqual(['Living situation']);
    expect(firstIncompleteInviteStep(form)).toBe(3);
  });

  it('treats the guarantor step as optional', () => {
    expect(inviteStepMissing(completeForm(), 5)).toEqual([]);
  });
});
