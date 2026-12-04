import {
  Injectable,
  Logger,
  Optional,
  HttpException,
  InternalServerErrorException,
  BadRequestException,
  NotFoundException,
  ConflictException,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as admin from 'firebase-admin';
import * as path from 'path';
import { randomBytes, randomUUID } from 'crypto';
import { EmailService } from './email.service';
import { renderProptiiEmail } from '../utils/emailLayout';
import { ComplianceTransformService } from '../gov-data/services/compliance-transform.service';
import { validateFileContent } from '../utils/file-content-validator';
import {
  getSignedDownloadUrl,
  uploadBase64ToStorage,
  uploadBufferToStorage,
  deleteFromStorage,
  isBase64DataUri,
} from '../utils/firebase-storage';

// ─── File field names per section ────────────────────────────────────────────
// These are the keys inside each section payload that may contain a base64
// data URI. When found they are lifted out, uploaded to Firebase Storage,
// and replaced with a { url, storagePath, contentType, size } object so
// Firestore only ever stores small metadata, never raw bytes.

const SECTION_FILE_FIELDS: Record<string, string[]> = {
  identity:    ['identityProof'],
  employment:  ['proofDocument'],
  residential: ['proofDocument'],
  financial:   ['proofOfIncomeDocument'],
  guarantor:   ['identityDocument'],
  creditCheck: ['additionalDocument'],
};

/** How long a tenant's referencing invite link stays usable. */
const REFERENCING_INVITE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

@Injectable()
export class ReferencingService {
  private readonly logger = new Logger(ReferencingService.name);

  constructor(
    private readonly emailService: EmailService,
    @Optional() private readonly complianceTransform?: ComplianceTransformService,
  ) {}

  // ── Firestore helpers ──────────────────────────────────────────────────────

  private get db() {
    if (!admin.apps.length) return null;
    try { return admin.firestore(); } catch { return null; }
  }

  private get collection() {
    const db = this.db;
    return db ? db.collection('referencing') : null;
  }

  private get filesCollection() {
    const db = this.db;
    return db ? db.collection('referencing_files') : null;
  }

  private get sharesCollection() {
    const db = this.db;
    return db ? db.collection('referencing_shares') : null;
  }

  // ── Storage helpers ────────────────────────────────────────────────────────

  /**
   * Scans a section data object for base64 data URI values, uploads each one
   * to Firebase Storage, and replaces the raw bytes with a small metadata
   * object: { url, storagePath, contentType, size }.
   *
   * Storage path pattern: referencing/{userId}/{section}/{fieldName}/{uuid}.{ext}
   */
  private async uploadSectionFiles(
    userId: string,
    section: string,
    data: Record<string, any>,
  ): Promise<Record<string, any>> {
    const fields = SECTION_FILE_FIELDS[section] ?? [];
    if (!fields.length) return data;

    const result = { ...data };

    for (const field of fields) {
      const value = result[field];
      if (!value) continue;

      let rawDataUri: string | null = null;
      if (typeof value === 'string' && isBase64DataUri(value)) {
        rawDataUri = value;
      } else if (typeof value === 'object') {
        const potential = value.dataUrl || value.content || value.base64 || value.fileData;
        if (typeof potential === 'string' && isBase64DataUri(potential)) {
          rawDataUri = potential;
        }
      }

      if (!rawDataUri) continue;

      try {
        const match = rawDataUri.match(/^data:([^;]+);base64,(.+)$/);
        if (!match) continue;
        const declaredMime = match[1];
        const buffer = Buffer.from(match[2], 'base64');
        if (buffer.length > 25 * 1024 * 1024) {
          this.logger.warn(`File for ${section}.${field} exceeds 25MB limit`);
          continue;
        }
        const validation = validateFileContent(buffer, undefined, declaredMime);
        if (!validation.valid) {
          this.logger.warn(`File for ${section}.${field} prohibited content: ${validation.error}`);
          continue;
        }
        const safeUserId = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
        const safeSection = section.replace(/[^a-zA-Z0-9_-]/g, '_');
        const safeField = field.replace(/[^a-zA-Z0-9_-]/g, '_');
        const ext = (validation.detectedType.includes('/') ? validation.detectedType.split('/')[1] : declaredMime.split('/')[1] || 'bin').replace(/[^a-z0-9]/g, '');
        const storagePath = `referencing/${safeUserId}/${safeSection}/${safeField}/${randomUUID()}.${ext}`;
        const uploaded = await uploadBase64ToStorage(rawDataUri, storagePath, `${safeSection}_${safeField}.${ext}`);

        // Replace raw base64 with metadata object preserving existing fields
        result[field] = {
          ...(typeof value === 'object' ? value : {}),
          url:         uploaded.downloadUrl,
          dataUrl:     uploaded.downloadUrl, // Keep URL in dataUrl so existing preview bindings resolve
          storagePath: uploaded.storagePath,
          contentType: uploaded.contentType,
          size:        uploaded.size,
        };
      } catch (err: any) {
        this.logger.error(
          `Failed to upload ${section}.${field} for user ${userId}: ${err?.message || err}`,
        );
        if (typeof value === 'object') {
          // Keep object metadata but delete raw bytes to protect Firestore
          const cleanedObj = { ...value };
          delete cleanedObj.dataUrl;
          delete cleanedObj.content;
          delete cleanedObj.base64;
          delete cleanedObj.fileData;
          result[field] = cleanedObj;
        } else {
          delete result[field];
        }
      }
    }

    return result;
  }

  /**
   * Recursively scan any object for leftover base64 data URIs and remove them.
   * Acts as a safety net so nothing large ever reaches Firestore even if a new
   * field is added without being listed in SECTION_FILE_FIELDS.
   */
  private stripRawBase64(obj: any): any {
    if (!obj || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) return obj.map(i => this.stripRawBase64(i));
    const out: any = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v === undefined) continue;
      if (isBase64DataUri(v)) {
        this.logger.warn(`Stripping unexpected base64 field "${k}" before Firestore write`);
        // Keep a placeholder so the client knows a file was present
        out[k] = '[file removed — re-upload required]';
      } else {
        out[k] = this.stripRawBase64(v);
      }
    }
    return out;
  }

  /** Strip base64 blobs for public-facing responses (passport view). */
  private stripBlobs(obj: any): any {
    if (!obj || typeof obj !== 'object') return obj;
    if (Array.isArray(obj)) return obj.map(i => this.stripBlobs(i));
    const out: any = {};
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string' && v.startsWith('data:')) {
        out[k] = '[document uploaded]';
      } else {
        out[k] = this.stripBlobs(v);
      }
    }
    return out;
  }

  // ── Form data ──────────────────────────────────────────────────────────────

  async getFormData(userId: string) {
    const col = this.collection;
    if (!col) return {};
    try {
      const doc = await col.doc(userId).get();
      return doc.exists ? (doc.data() || {}) : {};
    } catch (err: any) {
      this.logger.warn(`getFormData failed for ${userId}: ${err?.message || err}`);
      return {};
    }
  }

  async saveSectionData(userId: string, section: string, data: any) {
    const col = this.collection;

    // 1. Upload any base64 files to Firebase Storage → replace with metadata
    const sectionWithUrls = await this.uploadSectionFiles(userId, section, data ?? {});

    // 2. Strip any remaining raw base64 (safety net)
    const safeSection = this.stripRawBase64(sectionWithUrls);
    const emailLower = section === 'identity'
      ? this.normalizedEmail(safeSection?.email)
      : '';

    const payload: Record<string, any> = {
      userId,
      [section]: safeSection,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };
    // Lookup key for the landlord/agent status query. The visible identity
    // email is left as the tenant typed it.
    if (emailLower) payload.email = emailLower;

    if (!col) return { success: true, section, data: safeSection };

    try {
      await col.doc(userId).set(payload, { merge: true });
      return { success: true, section, data: safeSection };
    } catch (err: any) {
      this.logger.warn(`saveSectionData failed for ${section}/${userId}: ${err?.message || err}`);
      return { success: true, section, data: safeSection };
    }
  }

  async saveFormData(formId: string, data: any) {
    const col = this.collection;
    if (!col) return { success: true };

    try {
      // Upload files for every section present in the payload
      const safeData: any = {};
      for (const [key, value] of Object.entries(data ?? {})) {
        if (value && typeof value === 'object' && SECTION_FILE_FIELDS[key]) {
          safeData[key] = await this.uploadSectionFiles(formId, key, value as any);
          safeData[key] = this.stripRawBase64(safeData[key]);
        } else {
          safeData[key] = this.stripRawBase64(value);
        }
      }

      const emailLower = this.normalizedEmail(
        safeData?.email,
        safeData?.identity?.email,
        safeData?.formData?.identity?.email,
      );
      const payload = {
        ...safeData,
        ...(emailLower ? { email: emailLower } : {}),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };

      await col.doc(formId).set(payload, { merge: true });
      return { success: true };
    } catch (err: any) {
      this.logger.error(`saveFormData failed for ${formId}: ${err?.message || err}`);
      throw new InternalServerErrorException(`Failed to save referencing draft: ${err?.message || err}`);
    }
  }

  async submitApplication(userId: string, formData: any) {
    const col = this.collection;

    // Run file uploads for any sections bundled in the submit payload
    const safeFormData: any = {};
    for (const [key, value] of Object.entries(formData ?? {})) {
      if (value && typeof value === 'object' && SECTION_FILE_FIELDS[key]) {
        safeFormData[key] = await this.uploadSectionFiles(userId, key, value as any);
        safeFormData[key] = this.stripRawBase64(safeFormData[key]);
      } else {
        safeFormData[key] = this.stripRawBase64(value);
      }
    }

    const emailLower = this.normalizedEmail(
      safeFormData?.email,
      safeFormData?.identity?.email,
      safeFormData?.formData?.identity?.email,
    );
    const payload = {
      userId,
      ...safeFormData,
      ...(emailLower ? { email: emailLower } : {}),
      status: 'submitted',
      submittedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt:   admin.firestore.FieldValue.serverTimestamp(),
    };

    if (!col) {
      this.logger.error(`submitApplication failed for ${userId}: Database connection unavailable`);
      throw new InternalServerErrorException('Database service is unavailable');
    }

    // Merge existing stored sections on the document with submitted payload
    let existingData: any = {};
    try {
      const existingDoc = await col.doc(userId).get();
      if (existingDoc && existingDoc.exists) {
        existingData = existingDoc.data() || {};
      }
    } catch {}

    const merged = { ...existingData, ...safeFormData };
    const missing: string[] = [];

    const identity = merged?.identity || merged?.formData?.identity || {};
    if (!identity.fullName && !identity.firstName && !identity.name) missing.push('identity.fullName');
    if (!identity.email && !merged.email) missing.push('identity.email');
    if (!identity.dateOfBirth && !identity.dob) missing.push('identity.dateOfBirth');
    if (!identity.identityProof && !identity.proofDocument && !identity.idDocument) missing.push('identity.identityProof');

    const residential = merged?.residential || merged?.formData?.residential || {};
    if (!residential.currentAddress && !residential.address && !residential.street) missing.push('residential.currentAddress');
    if (!residential.residentialStatus && !residential.status) missing.push('residential.residentialStatus');
    if (!residential.proofDocument && !residential.proofOfAddress) missing.push('residential.proofDocument');

    const employment = merged?.employment || merged?.formData?.employment || {};
    const financial = merged?.financial || merged?.formData?.financial || {};
    const employmentStatus = String(employment.employmentStatus || employment.status || '').toLowerCase();
    if (!employmentStatus) missing.push('employment.employmentStatus');
    // Students, retired and unemployed applicants have no employer to name.
    // Everyone else does, whatever the wording ("Employed", "Full-time", "Self-employed"...).
    const hasEmployer = Boolean(employmentStatus) && !/unemploy|retire|student/.test(employmentStatus);
    if (hasEmployer && !employment.employerName && !employment.companyName && !employment.companyDetails && !employment.accountantName) {
      missing.push('employment.employerName');
    }
    // Income can come from the employment step or the financial step.
    if (hasEmployer && !employment.annualIncome && !employment.salary && !employment.income
      && !financial.monthlyIncome && !financial.annualIncome && !financial.income) {
      missing.push('employment.annualIncome');
    }
    if (!employment.proofDocument && !employment.payslip && !employment.employmentContract) missing.push('employment.proofDocument');

    if (!financial.monthlyIncome && !financial.annualIncome && !financial.income && !financial.bankName) missing.push('financial.incomeDetails');
    if (!financial.proofOfIncomeDocument && !financial.proofDocument && !financial.bankStatement) missing.push('financial.proofOfIncomeDocument');

    const requiresGuarantor = merged?.requiresGuarantor || merged?.hasGuarantor || identity?.requiresGuarantor;
    const guarantor = merged?.guarantor || merged?.formData?.guarantor;
    if (requiresGuarantor && !guarantor?.name && !guarantor?.fullName && !guarantor?.email) {
      missing.push('guarantor.details (guarantor required)');
    }

    if (missing.length > 0) {
      throw new BadRequestException(
        `Referencing application is incomplete. All 5 stages and required documents must be provided before submission: ${missing.join(', ')}`,
      );
    }

    try {
      await col.doc(userId).set(payload, { merge: true });
      return { success: true, message: 'Application submitted successfully', status: 'submitted' };
    } catch (err: any) {
      if (err instanceof BadRequestException) throw err;
      this.logger.error(`submitApplication failed for ${userId}: ${err?.message || err}`);
      throw new InternalServerErrorException(`Failed to submit referencing application: ${err?.message || err}`);
    }
  }

  private normalizedEmail(...values: unknown[]): string {
    for (const value of values) {
      if (typeof value !== 'string') continue;
      const email = value.trim().toLowerCase();
      if (email.includes('@')) return email;
    }
    return '';
  }

  private emailCandidates(email: string): string[] {
    const raw = (email || '').trim();
    const lower = raw.toLowerCase();
    return [...new Set([lower, raw].filter((value) => value.includes('@')))];
  }

  /** Section saves live on the document root. Submit nests the same sections under formData. */
  private flattenPassportForm(doc: any): Record<string, any> {
    if (!doc || typeof doc !== 'object') return {};
    const nested = doc.formData && typeof doc.formData === 'object' && !Array.isArray(doc.formData)
      ? doc.formData
      : {};
    const keys = ['identity', 'employment', 'residential', 'financial', 'guarantor', 'creditCheck', 'agentDetails'];
    const form: Record<string, any> = {};
    for (const key of keys) {
      const top = doc[key];
      const inner = nested[key];
      const topObj = top && typeof top === 'object' && !Array.isArray(top) ? top : null;
      const innerObj = inner && typeof inner === 'object' && !Array.isArray(inner) ? inner : null;
      if (topObj || innerObj) form[key] = { ...(innerObj || {}), ...(topObj || {}) };
    }
    return this.stripBlobs(form);
  }

  private sectionHasContent(section: any): boolean {
    if (!section || typeof section !== 'object') return false;
    return Object.values(section).some((value) => {
      if (value == null || value === '' || value === false) return false;
      if (typeof value === 'object') return Object.keys(value).length > 0;
      return true;
    });
  }

  private passportIsComplete(doc: any, form: Record<string, any>): boolean {
    const raw = String(doc?.status || '').toLowerCase();
    if (doc?.isSubmitted === true || raw === 'submitted' || raw === 'complete') return true;
    const steps = doc?.stepStatus;
    if (steps && [1, 2, 3, 4].every((step) => steps[step] === 'complete')) return true;
    const identity = form.identity || {};
    const employment = form.employment || {};
    const residential = form.residential || {};
    const financial = form.financial || {};
    return Boolean(
      identity.firstName && identity.lastName && identity.email
      && (employment.employmentStatus || employment.companyDetails || employment.jobPosition)
      && residential.currentAddress
      && (financial.monthlyIncome || financial.proofOfIncomeDocument || financial.proofOfIncomeType),
    );
  }

  private landlordStatus(doc: any, form: Record<string, any>): 'not-started' | 'in-progress' | 'complete' {
    if (!doc) return 'not-started';
    if (this.passportIsComplete(doc, form)) return 'complete';
    const raw = String(doc.status || '').toLowerCase();
    const filled = ['identity', 'employment', 'residential', 'financial', 'guarantor']
      .some((key) => this.sectionHasContent(form[key]));
    if (filled || raw === 'draft' || raw === 'in-progress' || raw === 'partial') return 'in-progress';
    return 'not-started';
  }

  private passportEnvelope(id: string, doc: any) {
    const formData = this.flattenPassportForm(doc);
    const status = this.landlordStatus(doc, formData);
    return {
      status,
      submissionId: id,
      data: {
        userId: doc.userId || id,
        propertyId: doc.propertyId || '',
        formData,
        isSubmitted: status === 'complete',
        currentStep: doc.currentStep ?? 0,
        stepStatus: doc.stepStatus || {},
        createdAt: doc.createdAt || null,
        updatedAt: doc.updatedAt || null,
        submittedAt: doc.submittedAt || null,
        lastSaved: doc.updatedAt || doc.lastSaved || null,
      },
    };
  }

  private scorePassport(doc: any): number {
    const form = this.flattenPassportForm(doc);
    const status = this.landlordStatus(doc, form);
    const sections = ['identity', 'employment', 'residential', 'financial', 'guarantor']
      .filter((key) => this.sectionHasContent(form[key])).length;
    return (status === 'complete' ? 100 : status === 'in-progress' ? 10 : 0) + sections;
  }

  private async readReferencingDoc(docId: string): Promise<{ id: string; data: any } | null> {
    const col = this.collection;
    if (!col || !docId) return null;
    try {
      const snap = await col.doc(docId).get();
      if (!snap.exists) return null;
      return { id: snap.id, data: snap.data() };
    } catch (err: any) {
      this.logger.warn(`readReferencingDoc failed for ${docId}: ${err?.message || err}`);
      return null;
    }
  }

  /**
   * Tenant applications are stored by user id, with the email nested in
   * identity — not as a top-level email the old query expected.
   */
  private async findReferencingByEmail(email: string): Promise<{ id: string; data: any } | null> {
    const col = this.collection;
    const db = this.db;
    if (!col || !db) return null;

    const candidates = this.emailCandidates(email);
    if (!candidates.length) return null;

    const found = new Map<string, any>();
    const remember = (id: string, data: any) => {
      if (id && data) found.set(id, data);
    };

    for (const candidate of candidates) {
      try {
        const users = await db.collection('users').where('email', '==', candidate).limit(5).get();
        for (const user of users.docs) {
          for (const docId of [user.id, `general_${user.id}`]) {
            const doc = await this.readReferencingDoc(docId);
            if (doc) remember(doc.id, doc.data);
          }
        }
      } catch (err: any) {
        this.logger.warn(`users email lookup failed: ${err?.message || err}`);
      }
    }

    const fields = ['email', 'tenantEmail', 'identity.email', 'formData.identity.email'];
    for (const field of fields) {
      for (const candidate of candidates) {
        try {
          const snap = await col.where(field, '==', candidate).limit(5).get();
          snap.docs.forEach((doc) => remember(doc.id, doc.data()));
        } catch (err: any) {
          this.logger.warn(`referencing query ${field} failed: ${err?.message || err}`);
        }
      }
    }

    let best: { id: string; data: any; score: number } | null = null;
    for (const [id, data] of found) {
      const score = this.scorePassport(data);
      if (!best || score > best.score) best = { id, data, score };
    }
    return best ? { id: best.id, data: best.data } : null;
  }

  private async passportForUser(userId?: string) {
    if (!userId) return null;
    let best: { id: string; data: any; score: number } | null = null;
    for (const docId of [userId, `general_${userId}`]) {
      const doc = await this.readReferencingDoc(docId);
      if (!doc) continue;
      const score = this.scorePassport(doc.data);
      if (!best || score > best.score) best = { id: doc.id, data: doc.data, score };
    }
    return best ? this.passportEnvelope(best.id, best.data) : null;
  }

  async getReferencingStatusByEmail(email: string) {
    const empty = { status: 'not-started' as const, submissionId: null, data: null };
    if (!this.collection) return empty;
    try {
      const match = await this.findReferencingByEmail(email);
      if (!match) return empty;
      return this.passportEnvelope(match.id, match.data);
    } catch (err: any) {
      this.logger.warn(`getReferencingStatusByEmail failed for ${email}: ${err?.message || err}`);
      return empty;
    }
  }

  // ── File records (metadata only — bytes live in Firebase Storage) ──────────

  async getUserFiles(userId: string) {
    const col = this.filesCollection;
    if (!col) return [];
    try {
      const snapshot = await col.where('userId', '==', userId).get();
      return snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
    } catch {
      return [];
    }
  }

  /**
   * Save a file record. Accepts either:
   *   a) { base64: '<data URI>', section, field, fileName } — uploads to Storage first
   *   b) { url, storagePath, contentType, size, section, field } — already uploaded
   */
  async saveUserFile(userId: string, file: Express.Multer.File | undefined, fileData: any) {
    const col = this.filesCollection;
    const docId = `${userId}_${Date.now()}`;

    let storageResult: any = null;

    if (file) {
      if (!file.buffer || file.buffer.length === 0) {
        throw new BadRequestException('Uploaded file is empty');
      }
      if (file.size > 25 * 1024 * 1024) {
        throw new BadRequestException('File exceeds maximum size limit of 25MB');
      }
      const validation = validateFileContent(file.buffer, file.originalname, file.mimetype);
      if (!validation.valid) {
        this.logger.warn(`saveUserFile prohibited upload for ${userId}: ${validation.error}`);
        throw new BadRequestException(validation.error || 'Prohibited or unsupported file format');
      }

      const safeOriginalName = path.basename(file.originalname).replace(/[^a-zA-Z0-9._-]/g, '_') || 'document';
      const rawExt = path.extname(safeOriginalName).replace(/^\./, '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const ext = rawExt || (validation.detectedType.includes('/') ? validation.detectedType.split('/')[1] : 'bin');
      const section = (fileData?.section || fileData?.category || 'general').replace(/[^a-zA-Z0-9_-]/g, '_');
      const field = (fileData?.field || 'document').replace(/[^a-zA-Z0-9_-]/g, '_');
      const safeUserId = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const storagePath = `referencing/${safeUserId}/${section}/${field}/${randomUUID()}.${ext}`;

      try {
        storageResult = await uploadBufferToStorage(file.buffer, storagePath, validation.detectedType || file.mimetype, safeOriginalName);
      } catch (err: any) {
        this.logger.error(`saveUserFile upload failed for ${userId}: ${err?.message || err}`);
      }
    } else if (isBase64DataUri(fileData?.base64 || fileData?.fileData || fileData?.content || fileData?.dataUrl || fileData?.url)) {
      // Fallback for old base64 payloads if still used anywhere internally
      const raw = fileData.base64 || fileData.fileData || fileData.content || fileData.dataUrl || fileData.url;
      const match = typeof raw === 'string' ? raw.match(/^data:([^;]+);base64,(.+)$/) : null;
      if (!match) {
        throw new BadRequestException('Invalid base64 document format');
      }
      const declaredMime = match[1];
      const buffer = Buffer.from(match[2], 'base64');
      if (buffer.length > 25 * 1024 * 1024) {
        throw new BadRequestException('Uploaded file exceeds maximum limit of 25MB');
      }
      const safeOriginalName = path.basename(fileData?.fileName || fileData?.name || 'document').replace(/[^a-zA-Z0-9._-]/g, '_');
      const validation = validateFileContent(buffer, safeOriginalName, declaredMime);
      if (!validation.valid) {
        this.logger.warn(`saveUserFile base64 prohibited upload for ${userId}: ${validation.error}`);
        throw new BadRequestException(validation.error || 'Prohibited or unsupported file format');
      }

      const rawExt = path.extname(safeOriginalName).replace(/^\./, '').toLowerCase().replace(/[^a-z0-9]/g, '');
      const ext = rawExt || (validation.detectedType.includes('/') ? validation.detectedType.split('/')[1] : 'bin');
      const section = (fileData?.section || fileData?.category || 'general').replace(/[^a-zA-Z0-9_-]/g, '_');
      const field = (fileData?.field || 'document').replace(/[^a-zA-Z0-9_-]/g, '_');
      const safeUserId = userId.replace(/[^a-zA-Z0-9_-]/g, '_');
      const storagePath = `referencing/${safeUserId}/${section}/${field}/${randomUUID()}.${ext}`;

      try {
        storageResult = await uploadBase64ToStorage(raw, storagePath, safeOriginalName);
      } catch (err: any) {
        this.logger.error(`saveUserFile upload failed for ${userId}: ${err?.message || err}`);
      }
    }

    // Build the Firestore metadata record — never store raw bytes
    const cleanFileName = (file?.originalname ? path.basename(file.originalname) : (fileData?.fileName || fileData?.name || 'document')).replace(/[^a-zA-Z0-9._-]/g, '_');
    const payload: any = {
      id: docId,
      userId,
      section:     fileData?.section     || fileData?.category    || 'general',
      category:    fileData?.category    || fileData?.section     || 'general',
      field:       fileData?.field       || 'document',
      fileName:    cleanFileName,
      name:        cleanFileName,
      contentType: file?.mimetype       || fileData?.contentType || fileData?.type || fileData?.mimeType || storageResult?.contentType || 'application/octet-stream',
      type:        file?.mimetype       || fileData?.contentType || fileData?.type || fileData?.mimeType || storageResult?.contentType || 'application/octet-stream',
      size:        file?.size           || fileData?.size        || storageResult?.size || 0,
      url:         storageResult?.downloadUrl || (fileData?.url && !isBase64DataUri(fileData.url) ? fileData.url : '') || '',
      storagePath: storageResult?.storagePath || fileData?.storagePath || '',
      createdAt:   admin.firestore.FieldValue.serverTimestamp(),
    };

    if (col) {
      try {
        await col.doc(docId).set(payload);
      } catch (err: any) {
        this.logger.warn(`saveUserFile Firestore write failed: ${err?.message || err}`);
      }
    }

    // ── Compliance flag derivation (non-fatal, fire-and-forget) ──────────────
    // Derives a compliance flag from the saved document and upserts it into
    // the propertyFacts collection. Failures here must never break the upload.
    if (this.complianceTransform) {
      this.complianceTransform.deriveAndUpsert({ ...payload, userId }).catch((err: any) => {
        this.logger.warn(`ComplianceTransform.deriveAndUpsert failed (non-fatal): ${err?.message || err}`);
      });
    }

    return { ...payload, id: docId };
  }

  async deleteUserFile(userId: string, fileId: string) {
    const col = this.filesCollection;
    if (!col) return { success: true };

    try {
      // Fetch the record first so we can delete from Storage too
      const doc = await col.doc(fileId).get();
      if (doc.exists) {
        const data = doc.data() as any;
        if (data?.storagePath) {
          await deleteFromStorage(data.storagePath);
        }
      }
      await col.doc(fileId).delete();
      return { success: true };
    } catch (err: any) {
      this.logger.warn(`deleteUserFile failed for ${fileId}: ${err?.message || err}`);
      return { success: true };
    }
  }

  /**
   * Generate a fresh signed download URL for a stored file.
   * The URL stored in Firestore expires after 7 days — callers should use
   * this endpoint whenever they need to present a download/view link.
   */
  async refreshFileDownloadUrl(userId: string, fileId: string) {
    const col = this.filesCollection;
    if (!col) throw new ServiceUnavailableException('Database service is unavailable');

    try {
      const doc = await col.doc(fileId).get();
      if (!doc.exists) throw new NotFoundException('File not found');

      const data = doc.data() as any;
      if (!data?.storagePath) throw new NotFoundException('No storage path on record');

      const { getSignedDownloadUrl } = await import('../utils/firebase-storage');
      const url = await getSignedDownloadUrl(data.storagePath);

      // Update the cached URL in Firestore so short-lived fetches stay fresh
      await col.doc(fileId).set({ url }, { merge: true });

      return { success: true, url, fileName: data.fileName, contentType: data.contentType };
    } catch (err: any) {
      if (err instanceof NotFoundException || err instanceof ServiceUnavailableException) throw err;
      this.logger.error(`refreshFileDownloadUrl failed for ${fileId}: ${err?.message || err}`);
      throw new InternalServerErrorException(`Failed to generate signed download URL: ${err?.message || err}`);
    }
  }

  // ── Passport sharing ───────────────────────────────────────────────────────

  async shareReferencingPassport(userId: string, shareData: any) {
    const col = this.sharesCollection;
    const db  = this.db;

    const viewToken  = randomUUID();
    const claimToken = randomUUID();
    const shareId    = viewToken;
    const expiresAt  = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    const recipientEmail = (shareData.recipientEmail || '').toLowerCase().trim();

    let tenantName  = shareData.tenantName  || '';
    let tenantEmail = shareData.tenantEmail || '';
    if (db && (!tenantName || !tenantEmail)) {
      try {
        const userDoc = await db.collection('users').doc(userId).get();
        if (userDoc.exists) {
          const u = userDoc.data() as any;
          if (!tenantName) tenantName = u.name || u.displayName || '';
          if (!tenantEmail) tenantEmail = u.email || '';
        }
      } catch { /* non-blocking */ }
    }
    if (!tenantName || !tenantEmail) {
      try {
        const form = this.flattenPassportForm(await this.getFormData(userId));
        const identity = form.identity || {};
        if (!tenantName) {
          tenantName = [identity.firstName, identity.lastName].filter(Boolean).join(' ').trim();
        }
        if (!tenantEmail) tenantEmail = identity.email || '';
      } catch { /* non-blocking */ }
    }
    if (!tenantName) tenantName = tenantEmail;

    let hasAccount = false;
    if (db && recipientEmail) {
      try {
        const snap = await db.collection('users')
          .where('email', '==', recipientEmail)
          .limit(1)
          .get();
        hasAccount = !snap.empty;
      } catch { /* non-blocking */ }
    }

    const payload = {
      id: shareId,
      userId,
      tenantName,
      tenantEmail,
      recipientName:   shareData.recipientName   || '',
      recipientEmail,
      recipientPhone:  shareData.recipientPhone  || '',
      recipientRole:   shareData.recipientRole   || 'agent',
      agencyName:      shareData.agencyName      || '',
      propertyAddress: shareData.propertyAddress || '',
      notes:           shareData.notes           || '',
      viewToken,
      claimToken,
      expiresAt,
      hasAccount,
      status:    'sent',
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    };

    if (!col) {
      throw new ServiceUnavailableException('Could not save this referencing link. Database unavailable.');
    }
    try {
      await col.doc(shareId).set(payload);
    } catch (err: any) {
      this.logger.warn(`shareReferencingPassport Firestore write failed: ${err?.message || err}`);
      throw new InternalServerErrorException('Could not save this referencing link. Please try again.');
    }

    this.emailService.sendReferencingShareNotification({
      recipientEmail,
      recipientName:   shareData.recipientName   || '',
      tenantName,
      propertyAddress: shareData.propertyAddress || '',
      notes:           shareData.notes           || '',
      viewToken,
      claimToken,
      expiresAt,
      hasAccount,
    }).catch(err => {
      this.logger.error(`Referencing share email failed: ${err?.message || err}`);
    });

    return {
      success: true,
      share:   { ...payload, id: shareId, createdAt: new Date().toISOString() },
      viewToken,
      claimToken,
      expiresAt,
    };
  }

  async getPublicPassportByToken(viewToken: string) {
    const col = this.sharesCollection;
    if (!col) return null;

    try {
      let shareDoc: FirebaseFirestore.DocumentSnapshot | null = null;
      const direct = await col.doc(viewToken).get();
      if (direct.exists) {
        shareDoc = direct;
      } else {
        try {
          const snap = await col.where('viewToken', '==', viewToken).limit(1).get();
          if (!snap.empty) shareDoc = snap.docs[0];
        } catch (err: any) {
          this.logger.warn(`passport token query failed: ${err?.message || err}`);
        }
      }
      if (!shareDoc?.exists) return null;

      const shareData = shareDoc.data() as any;

      if (shareData.expiresAt && new Date(shareData.expiresAt) < new Date()) {
        return { expired: true };
      }

      if (shareData.status === 'sent') {
        shareDoc.ref
          .set({ status: 'viewed', updatedAt: admin.firestore.FieldValue.serverTimestamp() }, { merge: true })
          .catch(() => {});
      }

      const rawForm      = await this.getFormData(shareData.userId).catch(() => ({})) as any;
      const safeFormData = this.flattenPassportForm(rawForm);

      return {
        expired: false,
        share: {
          id:              shareDoc.id,
          tenantName:      shareData.tenantName,
          recipientName:   shareData.recipientName,
          propertyAddress: shareData.propertyAddress,
          notes:           shareData.notes,
          status:          shareData.status === 'sent' ? 'viewed' : shareData.status,
          expiresAt:       shareData.expiresAt,
          claimToken:      shareData.claimToken,
        },
        formData: safeFormData,
      };
    } catch (err: any) {
      this.logger.warn(`getPublicPassportByToken error: ${err?.message || err}`);
      return null;
    }
  }

  /**
   * Finds the referencing request (or share claim) behind an invite token.
   * Tokens are random values stored on the record; request document IDs are
   * not accepted as tokens because they are predictable.
   */
  private async findInviteByToken(token: string): Promise<
    | { found: true; expired: boolean; ref: FirebaseFirestore.DocumentReference | null; meta: Record<string, any> }
    | { found: false }
  > {
    const db = this.db;
    if (!db || !token || token.length < 32) return { found: false };

    const reqSnap = await db.collection('referencing_requests').where('inviteToken', '==', token).limit(1).get();
    if (!reqSnap.empty) {
      const doc = reqSnap.docs[0];
      const d = doc.data() as any;
      const expiresAt = d.expiresAt || '';
      return {
        found: true,
        expired: Boolean(expiresAt) && new Date(expiresAt).getTime() < Date.now(),
        ref: doc.ref,
        meta: {
          requestId: doc.id,
          tenantName: d.tenantName || '',
          tenantEmail: d.tenantEmail || '',
          propertyAddress: d.propertyAddress || '',
          landlordName: d.landlordName || 'Landlord',
          landlordId: d.landlordId || '',
          status: d.status || 'sent',
          expiresAt,
        },
      };
    }

    const shareSnap = await db.collection('referencing_shares').where('claimToken', '==', token).limit(1).get();
    if (!shareSnap.empty) {
      const doc = shareSnap.docs[0];
      const d = doc.data() as any;
      const expiresAt = d.expiresAt || '';
      return {
        found: true,
        expired: Boolean(expiresAt) && new Date(expiresAt).getTime() < Date.now(),
        ref: null,
        meta: {
          requestId: doc.id,
          tenantName: d.tenantName || '',
          tenantEmail: d.recipientEmail || '',
          propertyAddress: d.propertyAddress || '',
          landlordName: d.tenantName || 'Applicant',
          landlordId: d.userId || '',
          status: 'valid',
          expiresAt,
        },
      };
    }

    return { found: false };
  }

  async validateInviteToken(token: string) {
    if (!token) return { valid: false, error: 'No token provided' };
    try {
      const invite = await this.findInviteByToken(token);
      if (!invite.found) {
        return { valid: false, error: 'This referencing link is not valid. Ask your landlord or agent to send a new one.' };
      }
      if (invite.expired) {
        return { valid: false, expired: true, error: 'This referencing link has expired. Ask your landlord or agent to send a new one.' };
      }
      return { valid: true, inviteToken: token, ...invite.meta };
    } catch (err: any) {
      this.logger.warn(`validateInviteToken failed: ${err?.message || err}`);
      return { valid: false, error: 'We could not check this link just now. Please try again in a minute.' };
    }
  }

  /**
   * Submit from the public invite page. A token, when given, must belong to a
   * live request; the request is then marked submitted so the landlord sees it.
   */
  async submitInviteApplication(token: string | undefined, formData: any) {
    if (!token) {
      return this.submitApplication(`tenant_${Date.now()}`, formData);
    }
    const invite = await this.findInviteByToken(token);
    if (!invite.found) {
      throw new BadRequestException('This referencing link is not valid. Ask your landlord or agent to send a new one.');
    }
    if (invite.expired) {
      throw new BadRequestException('This referencing link has expired. Ask your landlord or agent to send a new one.');
    }
    const result = await this.submitApplication(token, formData);
    if (invite.ref) {
      const shareId = await this.deliverInviteToLandlord(token, invite.meta, formData);
      try {
        await invite.ref.set(
          { status: 'submitted', submittedAt: new Date().toISOString(), ...(shareId ? { shareId } : {}) },
          { merge: true },
        );
      } catch (err: any) {
        this.logger.warn(`Could not mark referencing request ${invite.meta.requestId} submitted: ${err?.message || err}`);
      }
    }
    return result;
  }

  /**
   * An invite submission is for the landlord who sent the invite. Their
   * "Received referencing" list reads share records, so create one addressed to
   * them (by account ID and profile email) and send the usual notification.
   * One share per request: a resubmission updates it rather than adding another.
   */
  private async deliverInviteToLandlord(applicationId: string, meta: Record<string, any>, formData: any): Promise<string | null> {
    const col = this.sharesCollection;
    const db = this.db;
    if (!col || !meta?.requestId) return null;

    const shareId = `invite_${meta.requestId}`;
    const identity = formData?.identity || {};
    const tenantName = [identity.firstName, identity.lastName].filter(Boolean).join(' ').trim() || meta.tenantName || '';
    const tenantEmail = this.normalizedEmail(identity.email, meta.tenantEmail);

    let recipientEmail = '';
    if (db && meta.landlordId) {
      try {
        const userDoc = await db.collection('users').doc(meta.landlordId).get();
        recipientEmail = this.normalizedEmail(userDoc.exists ? (userDoc.data() as any)?.email : '');
      } catch { /* non-blocking: claimedBy still finds it */ }
    }

    let existing: any = null;
    try {
      const doc = await col.doc(shareId).get();
      existing = doc.exists ? doc.data() : null;
    } catch { /* treat as new */ }

    const viewToken = existing?.viewToken || randomUUID();
    const claimToken = existing?.claimToken || randomUUID();
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
    try {
      await col.doc(shareId).set({
        id: shareId,
        userId: applicationId,
        source: 'invite',
        requestId: meta.requestId,
        tenantName,
        tenantEmail,
        recipientName: meta.landlordName || '',
        recipientEmail,
        recipientRole: 'landlord',
        claimedBy: meta.landlordId || '',
        propertyAddress: meta.propertyAddress || '',
        notes: '',
        viewToken,
        claimToken,
        expiresAt,
        hasAccount: true,
        status: 'sent',
        ...(existing ? {} : { createdAt: admin.firestore.FieldValue.serverTimestamp() }),
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });
    } catch (err: any) {
      this.logger.error(`Could not deliver referencing request ${meta.requestId} to the landlord: ${err?.message || err}`);
      return null;
    }

    if (recipientEmail) {
      this.emailService.sendReferencingShareNotification({
        recipientEmail,
        recipientName: meta.landlordName || '',
        tenantName,
        propertyAddress: meta.propertyAddress || '',
        notes: '',
        viewToken,
        claimToken,
        expiresAt,
        hasAccount: true,
      }).catch((err: any) => {
        this.logger.error(`Referencing received email failed for request ${meta.requestId}: ${err?.message || err}`);
      });
    }
    return shareId;
  }

  async validateClaimToken(claimToken: string) {
    const col = this.sharesCollection;
    if (!col) return { valid: false };
    try {
      const snap = await col.where('claimToken', '==', claimToken).limit(1).get();
      if (snap.empty) return { valid: false };
      const d = snap.docs[0].data() as any;
      if (d.expiresAt && new Date(d.expiresAt) < new Date()) return { valid: false, expired: true };
      if (d.claimedBy) return { valid: false, alreadyClaimed: true };
      return {
        valid:           true,
        tenantName:      d.tenantName      || '',
        recipientName:   d.recipientName   || '',
        propertyAddress: d.propertyAddress || '',
        expiresAt:       d.expiresAt       || '',
        shareId:         snap.docs[0].id,
      };
    } catch (err: any) {
      this.logger.warn(`validateClaimToken error: ${err?.message || err}`);
      return { valid: false };
    }
  }

  async claimShare(claimToken: string, landlordId: string, landlordEmail: string) {
    const col = this.sharesCollection;
    const db  = this.db;
    if (!col || !db) throw new ServiceUnavailableException('Service unavailable');

    try {
      const snap = await col.where('claimToken', '==', claimToken).limit(1).get();
      if (snap.empty) throw new NotFoundException('Invalid claim token');

      const shareDoc  = snap.docs[0];
      const shareData = shareDoc.data() as any;

      if (shareData.expiresAt && new Date(shareData.expiresAt) < new Date()) {
        throw new BadRequestException('This invitation has expired');
      }
      if (shareData.claimedBy) throw new ConflictException('Already claimed');

      await shareDoc.ref.set({
        claimedBy:    landlordId,
        claimedEmail: landlordEmail,
        status:       'claimed',
        claimedAt:    admin.firestore.FieldValue.serverTimestamp(),
        updatedAt:    admin.firestore.FieldValue.serverTimestamp(),
      }, { merge: true });

      const userRef = db.collection('users').doc(landlordId);
      const existingUser = await userRef.get();
      const profileData = existingUser.exists ? (existingUser.data() as any) : {};
      const existingRole = String(profileData.role || '').toLowerCase();
      const existingRoles = Array.isArray(profileData.roles)
        ? profileData.roles.map((role: unknown) => String(role).toLowerCase())
        : [];
      const alreadyTenant = existingRole === 'tenant' || existingRoles.includes('tenant');
      const alreadyManager = existingRole === 'landlord' || existingRole === 'agent'
        || existingRoles.includes('landlord') || existingRoles.includes('agent');
      const profile: Record<string, unknown> = {
        uid: landlordId,
        email: landlordEmail,
        updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      };
      if (!alreadyTenant && !alreadyManager) profile.role = 'landlord';
      await userRef.set(profile, { merge: true });

      const tenantId      = shareData.userId;
      const propertyTitle = shareData.propertyAddress || 'Rental Application';
      let conversationId  = '';

      const convCol  = db.collection('conversations');
      const existing = await convCol
        .where('tenantId',   '==', tenantId)
        .where('landlordId', '==', landlordId)
        .limit(1)
        .get();

      if (!existing.empty) {
        conversationId = existing.docs[0].id;
      } else {
        conversationId = randomUUID();
        await convCol.doc(conversationId).set({
          id:              conversationId,
          tenantId,
          landlordId,
          propertyTitle,
          tenantName:      shareData.tenantName || '',
          createdAt:       new Date().toISOString(),
          updatedAt:       new Date().toISOString(),
          lastMessageAt:   new Date().toISOString(),
          isDeleted:       false,
          fromReferencing: true,
        });
      }

      return {
        success:         true,
        conversationId,
        tenantName:      shareData.tenantName      || '',
        propertyAddress: shareData.propertyAddress || '',
      };
    } catch (err: any) {
      if (err instanceof HttpException) {
        throw err;
      }
      this.logger.warn(`claimShare error: ${err?.message || err}`);
      throw new InternalServerErrorException(err?.message || 'Failed to claim share');
    }
  }

  async getReferencingShares(userId: string) {
    const col = this.sharesCollection;
    if (!col) return { success: true, data: [] };
    try {
      const snapshot = await col.where('userId', '==', userId).get();
      const shares = snapshot.docs.map(doc => {
        const d = doc.data();
        return {
          id: doc.id,
          ...d,
          createdAt: (d.createdAt as any)?.toDate
            ? (d.createdAt as any).toDate().toISOString()
            : d.createdAt || new Date().toISOString(),
        };
      });
      return { success: true, data: shares };
    } catch (err: any) {
      this.logger.warn(`getReferencingShares failed for ${userId}: ${err?.message || err}`);
      return { success: true, data: [] };
    }
  }

  async deleteReferencingShare(userId: string, shareId: string) {
    const col = this.sharesCollection;
    if (!col) return { success: true };
    try {
      await col.doc(shareId).delete();
      return { success: true };
    } catch (err: any) {
      this.logger.warn(`deleteReferencingShare failed for ${shareId}: ${err?.message || err}`);
      return { success: true };
    }
  }

  // ── Referencing request (landlord → tenant) ───────────────────────────────

  /**
   * Sends an email to a tenant asking them to complete their Proptii
   * referencing form. The email opens the tenant referencing page.
   * Persists a lightweight request record in `referencing_requests` so
   * landlords can see what they've already sent.
   */
  async sendReferencingRequest(payload: {
    tenantEmail:     string;
    tenantName:      string;
    propertyAddress: string;
    landlordName:    string;
    landlordId:      string;
  }) {
    const { tenantEmail, tenantName, propertyAddress, landlordName, landlordId } = payload;

    if (!tenantEmail) {
      return { success: false, error: 'tenantEmail is required' };
    }

    const frontendUrl = (process.env.FRONTEND_URL || 'https://proptii.co').replace(/\/+$/, '');
    // A random token lets the tenant open the form and start without an account.
    const inviteToken = randomBytes(24).toString('hex');
    const referencingUrl = `${frontendUrl}/referencing/invite?token=${inviteToken}`;
    const reqId = `req_${landlordId}_${Date.now()}`;

    // Save the request before sending so the link works the moment the email lands.
    const db = this.db;
    const reqRef = db ? db.collection('referencing_requests').doc(reqId) : null;
    if (reqRef) {
      try {
        await reqRef.set({
          id:              reqId,
          landlordId,
          landlordName,
          tenantEmail:     tenantEmail.toLowerCase().trim(),
          tenantName,
          propertyAddress,
          inviteToken,
          expiresAt:       new Date(Date.now() + REFERENCING_INVITE_TTL_MS).toISOString(),
          status:          'sending',
          createdAt:       admin.firestore.FieldValue.serverTimestamp(),
        });
      } catch (err: any) {
        this.logger.warn(`Failed to save referencing request ${reqId}: ${err?.message}`);
      }
    }

    const esc = (value: string) => String(value ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    const safeLandlord = esc(landlordName);
    const addressLine = propertyAddress
      ? `<p style="margin:0 0 16px;">They are requesting your referencing details in connection with the property at <strong>${esc(propertyAddress)}</strong>.</p>`
      : '';

    const html = renderProptiiEmail({
      title: 'Referencing Request',
      buttonLabel: 'Start My Referencing',
      buttonHref: referencingUrl,
      bodyHtml: `
        <p style="margin:0 0 16px;">Hello ${esc(tenantName)},</p>
        <p style="margin:0 0 16px;">
          <strong>${safeLandlord}</strong> has asked you to complete your referencing on Proptii.
        </p>
        ${addressLine}
        <p style="margin:0 0 24px;">
          You can start straight away from the link below. No account is needed to begin.
          Fill it in once and share it with as many landlords or agents as you need.
        </p>
        <p style="font-size:13px;color:#6b7280;">
          If the button doesn't work, copy this link into your browser:<br/>
          <a href="${referencingUrl}" style="color:#136C9E;">${referencingUrl}</a>
        </p>
        <p style="font-size:12px;color:#9ca3af;">
          This link expires in 30 days. This request was sent via Proptii on behalf of ${safeLandlord}.
          If you did not expect this email you can safely ignore it.
        </p>
      `,
    });

    try {
      const { sendEmail } = await import('../utils/resend');
      const id = await sendEmail({
        to:      tenantEmail,
        subject: `${landlordName} has requested your referencing on Proptii`,
        html,
      });
      this.logger.log(`Referencing request ${reqId} sent [${id}]`);
      if (reqRef) {
        await reqRef.set({ status: 'sent', sentAt: new Date().toISOString() }, { merge: true }).catch(() => undefined);
      }
      return { success: true, requestId: reqId, message: 'Referencing request sent successfully' };
    } catch (err: any) {
      this.logger.error(`Referencing request ${reqId} email failed: ${err?.message || err}`);
      if (reqRef) {
        await reqRef.set(
          { status: 'send_failed', failedAt: new Date().toISOString(), sendError: String(err?.message || err).slice(0, 300) },
          { merge: true },
        ).catch(() => undefined);
      }
      return { success: false, error: err?.message || 'Failed to send email' };
    }
  }

  async getSentReferencingRequests(landlordId: string) {
    const db = this.db;
    if (!db || !landlordId) return { success: true, data: [] };
    try {
      const snap = await db.collection('referencing_requests').where('landlordId', '==', landlordId).get();
      const data = snap.docs.map((doc) => {
        const row = doc.data() as any;
        return {
          id: doc.id,
          tenantEmail: row.tenantEmail || '',
          tenantName: row.tenantName || '',
          propertyAddress: row.propertyAddress || '',
          landlordName: row.landlordName || '',
          status: row.status || 'sent',
          createdAt: row.createdAt?.toDate
            ? row.createdAt.toDate().toISOString()
            : row.createdAt || new Date().toISOString(),
        };
      }).sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      return { success: true, data };
    } catch (err: any) {
      this.logger.warn(`getSentReferencingRequests failed for ${landlordId}: ${err?.message || err}`);
      return { success: true, data: [] };
    }
  }

  private async recipientEmailsForLandlord(recipientEmail: string, landlordId?: string): Promise<Set<string>> {
    const emails = new Set<string>();
    for (const candidate of this.emailCandidates(recipientEmail)) emails.add(candidate);

    const db = this.db;
    if (!db || !landlordId) return emails;

    try {
      const userDoc = await db.collection('users').doc(landlordId).get();
      const profileEmail = this.normalizedEmail(userDoc.exists ? (userDoc.data() as any)?.email : '');
      if (profileEmail) emails.add(profileEmail);
    } catch { /* non-blocking */ }

    try {
      if (admin.apps.length) {
        const record = await admin.auth().getUser(landlordId);
        const authEmail = this.normalizedEmail(
          record.email,
          record.providerData?.map((provider) => provider.email).find(Boolean),
        );
        if (authEmail) emails.add(authEmail);
      }
    } catch { /* mock users and missing auth records are expected */ }

    return emails;
  }

  async getReceivedReferencings(recipientEmail: string, landlordId?: string) {
    const col = this.sharesCollection;
    if (!col) return { success: true, data: [] };

    try {
      const emails = await this.recipientEmailsForLandlord(recipientEmail, landlordId);
      const byId = new Map<string, any>();

      for (const email of emails) {
        try {
          const snap = await col.where('recipientEmail', '==', email).get();
          snap.docs.forEach((doc) => byId.set(doc.id, doc));
        } catch (err: any) {
          this.logger.warn(`received share lookup failed for ${email}: ${err?.message || err}`);
        }
      }

      if (landlordId) {
        try {
          const claimed = await col.where('claimedBy', '==', landlordId).get();
          claimed.docs.forEach((doc) => byId.set(doc.id, doc));
        } catch (err: any) {
          this.logger.warn(`claimed share lookup failed for ${landlordId}: ${err?.message || err}`);
        }
      }

      const shares = await Promise.all([...byId.values()].map(async (doc) => {
        const d = doc.data() as any;
        const passport = await this.passportForUser(d.userId);
        const formData = passport?.data?.formData || {};
        const identity = formData.identity || {};
        const identityName = [identity.firstName, identity.lastName].filter(Boolean).join(' ').trim();
        return {
          id:              doc.id,
          userId:          d.userId          || '',
          tenantName:      d.tenantName      || identityName || '',
          tenantEmail:     d.tenantEmail     || identity.email || '',
          phone:           identity.phoneNumber || identity.phone || '',
          propertyAddress: d.propertyAddress || '',
          notes:           d.notes           || '',
          recipientRole:   d.recipientRole   || 'landlord',
          status:          d.status          || 'sent',
          passportStatus:  passport?.status  || 'not-started',
          formData,
          viewToken:       d.viewToken       || '',
          claimToken:      d.claimToken      || '',
          expiresAt:       d.expiresAt       || '',
          claimedBy:       d.claimedBy       || null,
          createdAt:       d.createdAt?.toDate
            ? d.createdAt.toDate().toISOString()
            : d.createdAt || new Date().toISOString(),
        };
      }));

      return {
        success: true,
        data: shares.sort(
          (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
        ),
      };
    } catch (err: any) {
      this.logger.warn(`getReceivedReferencings error for ${recipientEmail}: ${err?.message || err}`);
      return { success: true, data: [] };
    }
  }

  // ── AI Document Extraction ────────────────────────────────────────────────
  async extractDocumentData(file?: Express.Multer.File, body?: any) {
    let cleanBase64 = '';
    let cleanMimeType = 'image/jpeg';

    if (file && file.buffer) {
      if (file.buffer.length === 0) {
        return { success: false, error: 'Document file is empty' };
      }
      const validation = validateFileContent(file.buffer, file.originalname, file.mimetype);
      if (!validation.valid) {
        return { success: false, error: validation.error || 'Prohibited or unsupported file format' };
      }
      cleanBase64 = file.buffer.toString('base64');
      cleanMimeType = validation.detectedType || file.mimetype || 'image/jpeg';
    } else if (body?.base64Data || body?.fileData || body?.base64) {
      const raw = body.base64Data || body.fileData || body.base64;
      if (typeof raw === 'string' && raw.includes(',')) {
        cleanBase64 = raw.split(',')[1];
        cleanMimeType = raw.split(',')[0].split(':')[1]?.split(';')[0] || body?.mimeType || 'image/jpeg';
      } else if (typeof raw === 'string') {
        cleanBase64 = raw;
        cleanMimeType = body?.mimeType || 'image/jpeg';
      }
      if (cleanBase64) {
        const buffer = Buffer.from(cleanBase64, 'base64');
        const validation = validateFileContent(buffer, undefined, cleanMimeType);
        if (!validation.valid) {
          return { success: false, error: validation.error || 'Prohibited or unsupported file format' };
        }
        cleanMimeType = validation.detectedType || cleanMimeType;
      }
    }

    if (!cleanBase64) {
      return { success: false, error: 'No document data provided' };
    }

    const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
    const openRouterKey = process.env.OPENROUTER_API_KEY;

    // OpenRouter is the main route for auto-fill; Gemini direct is the fallback.
    let openRouterOutOfCredit = false;
    if (openRouterKey) {
      const viaOpenRouter = await this.extractWithOpenRouter(openRouterKey, cleanBase64, cleanMimeType);
      if (viaOpenRouter.data) {
        return { success: true, data: viaOpenRouter.data };
      }
      openRouterOutOfCredit = viaOpenRouter.outOfCredit;
    }

    let geminiBusy = false;
    // 402 means the Google AI Studio prepaid credit is used up: every model on
    // that account will refuse, so stop trying and say auto-fill is unavailable.
    let geminiOutOfCredit = false;
    if (geminiKey) {
      const interactionsResult = await this.extractWithGeminiInteractions(geminiKey, cleanBase64, cleanMimeType);
      if (interactionsResult.data) {
        return { success: true, data: interactionsResult.data };
      }
      geminiBusy = interactionsResult.busy;
    }

    if (geminiKey) {
      const candidateModels = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-1.5-flash'];
      for (const model of candidateModels) {
        try {
          const response = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiKey}`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                contents: [
                  {
                    parts: [
                      {
                        text: `Analyze this uploaded applicant document (passport, UK driving licence, payslip, utility bill, or employment contract) and extract any recognizable applicant referencing details.
Return strictly a valid JSON object matching this structure (use empty strings for unknown fields):
{
  "firstName": "",
  "lastName": "",
  "email": "",
  "phoneNumber": "",
  "dateOfBirth": "YYYY-MM-DD",
  "nationality": "",
  "employmentStatus": "Employed" | "Self-Employed" | "Student" | "Retired",
  "jobPosition": "",
  "companyDetails": "",
  "currentAddress": "",
  "monthlyIncome": ""
}`
                      },
                      {
                        inlineData: {
                          mimeType: cleanMimeType,
                          data: cleanBase64
                        }
                      }
                    ]
                  }
                ],
                generationConfig: {
                  responseMimeType: "application/json"
                }
              })
            }
          );

          if (response.ok) {
            const json = await response.json();
            const text = json.candidates?.[0]?.content?.parts?.[0]?.text;
            if (text) {
              const parsed = JSON.parse(text);
              this.logger.log(`AI Document Extraction succeeded with model ${model}`);
              return { success: true, data: parsed };
            }
          } else {
            const detail = await response.text().catch(() => '');
            if (response.status === 402) {
              geminiOutOfCredit = true;
              this.logger.error('Gemini AI extraction refused: the Google AI Studio prepaid credit is used up. Top it up to restore referencing auto-fill.');
              break;
            }
            this.logger.warn(`Gemini AI extraction HTTP ${response.status} with model ${model}: ${detail.slice(0, 300)}`);
          }
        } catch (err: any) {
          this.logger.warn(`Gemini AI extraction error with model ${model}: ${err?.message || err}`);
        }
      }
    }

    if (!geminiKey && !openRouterKey) {
      this.logger.warn('AI extraction skipped: no GEMINI_API_KEY, GOOGLE_API_KEY or OPENROUTER_API_KEY is configured');
      return { success: false, error: 'AI auto-fill is not configured on the server' };
    }

    if (geminiOutOfCredit || (openRouterOutOfCredit && !geminiKey)) {
      return { success: false, error: 'Auto-fill is unavailable right now', reason: 'ai_unavailable' };
    }

    if (geminiBusy) {
      return { success: false, error: 'The AI service is busy right now. Please try again in a minute' };
    }

    return { success: false, error: 'AI could not read this document' };
  }

  /**
   * Gemini Interactions API (POST /v1beta/interactions). New API keys can no longer use
   * gemini-2.x via :generateContent, so this is tried first. Models are tried in order
   * because individual models intermittently return 503 under high demand.
   */
  /**
   * Reads applicant details from a document through OpenRouter. Images go as
   * image_url parts; PDFs as file parts, which OpenRouter parses for us.
   * The model can be changed with OPENROUTER_MODEL.
   */
  private async extractWithOpenRouter(
    apiKey: string,
    base64: string,
    mimeType: string,
  ): Promise<{ data: Record<string, string> | null; outOfCredit: boolean }> {
    const model = process.env.OPENROUTER_MODEL || 'google/gemini-2.5-flash';
    const dataUrl = `data:${mimeType};base64,${base64}`;
    const documentPart = mimeType === 'application/pdf'
      ? { type: 'file', file: { filename: 'document.pdf', file_data: dataUrl } }
      : { type: 'image_url', image_url: { url: dataUrl } };
    try {
      const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
          'X-Title': 'Proptii referencing auto-fill',
        },
        body: JSON.stringify({
          model,
          response_format: { type: 'json_object' },
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: 'Extract applicant details from this document (passport, driving licence, ID card, payslip, bank statement, utility bill or employment letter). '
                    + 'Return ONLY valid JSON with these keys, using empty strings for anything not shown: firstName, lastName, email, phoneNumber, '
                    + 'dateOfBirth (YYYY-MM-DD), nationality, employmentStatus, jobPosition, companyDetails, currentAddress, monthlyIncome.',
                },
                documentPart,
              ],
            },
          ],
        }),
      });

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        if (response.status === 402) {
          this.logger.error('OpenRouter AI extraction refused: the OpenRouter account is out of credit. Top it up to restore referencing auto-fill.');
          return { data: null, outOfCredit: true };
        }
        this.logger.warn(`OpenRouter AI extraction HTTP ${response.status} with model ${model}: ${detail.slice(0, 300)}`);
        return { data: null, outOfCredit: false };
      }

      const json = await response.json();
      const content = json.choices?.[0]?.message?.content;
      const match = typeof content === 'string' ? content.match(/\{[\s\S]*\}/) : null;
      if (!match) {
        this.logger.warn(`OpenRouter AI extraction returned no JSON with model ${model}`);
        return { data: null, outOfCredit: false };
      }
      this.logger.log(`AI Document Extraction succeeded via OpenRouter with model ${model}`);
      return { data: JSON.parse(match[0]), outOfCredit: false };
    } catch (err: any) {
      this.logger.warn(`OpenRouter AI extraction error: ${err?.message || err}`);
      return { data: null, outOfCredit: false };
    }
  }

  private async extractWithGeminiInteractions(
    apiKey: string,
    base64: string,
    mimeType: string,
  ): Promise<{ data: Record<string, string> | null; busy: boolean }> {
    // busy stays true only if every attempt failed due to overload, rate limiting or timeout.
    let busy = true;
    const configured = (process.env.GEMINI_MODEL || '').split(',').map((m) => m.trim()).filter(Boolean);
    const models = configured.length
      ? configured
      : [
          'gemini-3.8-flash',
          'gemini-3.5-flash',
          'gemini-3.5-flash-lite',
          'gemini-3.1-flash-lite',
          'gemini-2.5-flash-lite',
          'gemini-flash-latest',
        ];
    // Stay under the frontend's 90s request timeout.
    const deadline = Date.now() + 75000;

    const fields = [
      'firstName', 'lastName', 'email', 'phoneNumber', 'dateOfBirth', 'nationality',
      'employmentStatus', 'jobPosition', 'companyDetails', 'currentAddress', 'monthlyIncome',
    ];
    const schema = {
      type: 'object',
      properties: Object.fromEntries(fields.map((f) => [f, { type: 'string' }])),
    };
    const mediaType = mimeType === 'application/pdf' ? 'document' : 'image';
    const prompt = `Analyze this uploaded applicant document (passport, UK driving licence, national ID, payslip, P60, bank statement, utility bill, council tax bill, tenancy agreement, or employment contract) and extract any recognizable applicant referencing details.
Use empty strings for anything not present. Format dateOfBirth as YYYY-MM-DD. employmentStatus must be one of "Employed", "Self-Employed", "Student", "Retired" or empty. monthlyIncome is the gross monthly amount as digits only. currentAddress is the full postal address on one line.`;

    for (const model of models) {
      const remaining = deadline - Date.now();
      if (remaining < 5000) {
        this.logger.warn('Gemini Interactions: time budget exhausted before trying all models');
        break;
      }
      try {
        const response = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey,
            'Api-Revision': '2026-05-20',
          },
          body: JSON.stringify({
            model,
            store: false,
            input: [
              { type: mediaType, data: base64, mime_type: mimeType },
              { type: 'text', text: prompt },
            ],
            response_format: { type: 'text', mime_type: 'application/json', schema },
          }),
          signal: AbortSignal.timeout(Math.min(45000, remaining)),
        });

        if (!response.ok) {
          const detail = await response.text().catch(() => '');
          this.logger.warn(`Gemini Interactions HTTP ${response.status} with model ${model}: ${detail.slice(0, 300)}`);
          if (response.status !== 503 && response.status !== 429) busy = false;
          continue;
        }

        const json: any = await response.json();
        const outputs = (json.steps || []).filter((s: any) => s?.type === 'model_output');
        const text = outputs.length
          ? (outputs[outputs.length - 1].content || []).find((c: any) => c?.type === 'text')?.text
          : undefined;
        if (!text) {
          this.logger.warn(`Gemini Interactions returned no text with model ${model}`);
          busy = false;
          continue;
        }

        const parsed = JSON.parse(text);
        this.logger.log(`AI Document Extraction succeeded with model ${model} (Interactions API)`);
        return { data: parsed, busy: false };
      } catch (err: any) {
        this.logger.warn(`Gemini Interactions error with model ${model}: ${err?.message || err}`);
        if (err?.name !== 'TimeoutError') busy = false;
      }
    }

    return { data: null, busy };
  }
}
