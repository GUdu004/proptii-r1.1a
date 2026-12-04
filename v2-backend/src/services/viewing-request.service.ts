import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  InternalServerErrorException,
  ConflictException,
  BadRequestException,
  GoneException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import * as admin from 'firebase-admin';
import { CreateViewingDto } from '../dto/viewing.dto';

/** How long a tenant's viewing link stays usable. */
const VIEWING_INVITE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const VIEWING_STATUSES = new Set([
  'requested',
  'pending',
  'confirmed',
  'completed',
  'cancelled',
  'rescheduled',
]);

@Injectable()
export class ViewingRequestService {
  private get db(): admin.firestore.Firestore | null {
    if (!admin.apps.length) return null;
    try { return admin.firestore(); } catch { return null; }
  }

  private get collection() {
    const db = this.db;
    return db ? db.collection('viewings') : null;
  }

  private canonicalStatus(value: unknown, fallback = 'pending'): string {
    const raw = String(value || '').trim().toLowerCase();
    if (!raw) return fallback;
    if (raw === 'canceled') return 'cancelled';
    if (raw === 'request') return 'requested';
    return VIEWING_STATUSES.has(raw) ? raw : fallback;
  }

  private filled(...values: unknown[]): string {
    for (const value of values) {
      const text = String(value ?? '').trim();
      if (text) return text;
    }
    return '';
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

  private async collectEmails(email: string, userId?: string): Promise<Set<string>> {
    const emails = new Set<string>(this.emailCandidates(email));
    const db = this.db;
    if (!db || !userId) return emails;

    try {
      const userDoc = await db.collection('users').doc(userId).get();
      const profileEmail = this.normalizedEmail(userDoc.exists ? (userDoc.data() as any)?.email : '');
      if (profileEmail) emails.add(profileEmail);
    } catch { /* profile lookup is optional */ }

    try {
      if (admin.apps.length) {
        const record = await admin.auth().getUser(userId);
        const authEmail = this.normalizedEmail(
          record.email,
          record.providerData?.map((provider) => provider.email).find(Boolean),
        );
        if (authEmail) emails.add(authEmail);
      }
    } catch { /* mock users have no auth record */ }

    return emails;
  }

  /** Older rows stored only requestedDate/propertyTitle. Both UIs read property and viewingDetails. */
  private presentViewing(id: string, data: any) {
    // Token hashes for tenant links never leave the server.
    const { inviteTokenHashes: _inviteTokenHashes, ...source } = data || {};
    const storedProperty = source.property && typeof source.property === 'object' ? source.property : null;
    const property = {
      street: storedProperty?.street || source.propertyTitle || 'Property viewing',
      town: storedProperty?.town || '',
      city: storedProperty?.city || '',
      postcode: storedProperty?.postcode || '',
      agent: {
        id: storedProperty?.agent?.id || source.agentId || '',
        name: storedProperty?.agent?.name || '',
        email: this.normalizedEmail(
          storedProperty?.agent?.email,
          source.agentEmail,
          source.landlordEmail,
        ),
        phone: storedProperty?.agent?.phone || '',
        company: storedProperty?.agent?.company || '',
      },
    };

    const details = source.viewingDetails && typeof source.viewingDetails === 'object' ? source.viewingDetails : {};
    const userDetails = details.userDetails || {};
    const agentMail = property.agent.email;
    const writtenContact = this.normalizedEmail(userDetails.email);
    const storedTenant = this.normalizedEmail(source.tenantEmail);
    const tenantMail = writtenContact && writtenContact !== agentMail
      ? writtenContact
      : (storedTenant && storedTenant !== agentMail ? storedTenant : (writtenContact && !agentMail ? writtenContact : ''));
    const viewingDetails: any = {
      date: this.filled(details.date, source.requestedDate, source.viewing_date),
      time: this.filled(details.time, source.requestedTime, source.viewing_time),
      preference: details.preference || 'In-Person Viewing',
      userDetails: {
        fullName: userDetails.fullName || '',
        email: tenantMail,
        phoneNumber: userDetails.phoneNumber || '',
      },
    };
    if (details.whatsappNumber) viewingDetails.whatsappNumber = details.whatsappNumber;

    const propertyAddress = source.propertyAddress || [property.street, property.town, property.postcode].filter(Boolean).join(', ') || source.propertyTitle || '';
    const propertyPrice = source.propertyPrice ?? source.property?.price ?? null;
    const propertyPhoto = source.propertyPhoto || (Array.isArray(source.property?.images) && source.property.images[0]) || source.property?.photo || '';
    const tenantName = source.tenantName || viewingDetails.userDetails?.fullName || '';
    const tenantPhone = source.tenantPhone || viewingDetails.userDetails?.phoneNumber || '';

    return {
      ...source,
      id: source.id || id,
      userId: source.userId || source.tenantId || '',
      property,
      propertyAddress,
      propertyPrice,
      propertyPhoto,
      tenantName,
      tenantPhone,
      viewingDetails,
      status: this.canonicalStatus(source.status),
    };
  }

  async createViewing(callerId: string, callerEmailRaw: string, data: CreateViewingDto) {
    const col = this.collection;
    const callerEmail = this.normalizedEmail(callerEmailRaw);
    const legacyDetails = data?.viewing_date || data?.viewing_time || data?.preference
      ? {
          date: data.viewing_date || '',
          time: data.viewing_time || '',
          preference: data.preference || 'In-Person Viewing',
          userDetails: data.userDetails || { fullName: '', email: callerEmail, phoneNumber: '' },
          ...(data.whatsappNumber ? { whatsappNumber: data.whatsappNumber } : {}),
        }
      : null;
    const details = data?.viewingDetails && typeof data.viewingDetails === 'object'
      ? data.viewingDetails
      : legacyDetails;
    const rawProperty = data?.property && typeof data.property === 'object' ? data.property : null;
    const legacyAgent = data?.agent && typeof data.agent === 'object' ? data.agent : null;
    const property = rawProperty ? { ...rawProperty } : null;
    if (property && !property.agent && legacyAgent) {
      property.agent = {
        id: legacyAgent.id || '',
        name: legacyAgent.name || '',
        email: legacyAgent.email || '',
        phone: legacyAgent.phone || '',
        company: legacyAgent.company || '',
      };
    }
    if (property && property.agent === undefined) delete property.agent;
    const applicantEmail = this.normalizedEmail(details?.userDetails?.email, data?.tenantEmail);
    const agentEmail = this.normalizedEmail(data?.agentEmail, property?.agent?.email, legacyAgent?.email);
    const explicitManager = Boolean(data?.landlordId || data?.agentId || agentEmail);
    const callerIsManager = Boolean(
      (applicantEmail && callerEmail && applicantEmail !== callerEmail && explicitManager)
      || (agentEmail && callerEmail && agentEmail === callerEmail),
    );

    const tenantEmail = applicantEmail && applicantEmail !== agentEmail
      ? applicantEmail
      : (applicantEmail || (!callerIsManager ? callerEmail : ''));
    const callerMatchesAgent = Boolean(agentEmail && callerEmail && agentEmail === callerEmail);
    const fromAgentEmail = agentEmail ? await this.managerIdForEmail(agentEmail) : '';
    const providedManagerId = String(data?.landlordId || data?.agentId || '').trim();
    const providedIsAccount = /^[A-Za-z0-9]{20,}$/.test(providedManagerId);
    const resolvedManagerId = fromAgentEmail || (providedIsAccount ? providedManagerId : '');
    const landlordId = resolvedManagerId || (callerIsManager || callerMatchesAgent ? callerId : '') || '';
    const agentId = resolvedManagerId || '';
    const landlordEmail = callerIsManager || callerMatchesAgent
      ? callerEmail
      : this.normalizedEmail(data?.landlordEmail, agentEmail);
    const requestedDate = data?.requestedDate || details?.date || '';
    const requestedTime = data?.requestedTime || details?.time || '';
    const rawStatus = typeof data?.status === 'string' ? data.status.toLowerCase() : '';
    const status = VIEWING_STATUSES.has(rawStatus) ? rawStatus : 'pending';
    const propertyTitle = data?.propertyTitle
      || [property?.street, property?.town, property?.postcode].filter(Boolean).join(', ')
      || 'Property Viewing';
    const propertyTitleKey = String(property?.street || propertyTitle).trim().toLowerCase();
    const tenantAccountId = tenantEmail ? await this.accountIdForEmail(tenantEmail) : '';
    const tenantId = callerIsManager
      ? (tenantAccountId || String(data?.tenantId || ''))
      : (tenantAccountId || callerId);
    const id = `viewing_${tenantId || callerId}_${Date.now()}`;
    const now = new Date().toISOString();

    const propertyId = data?.propertyId || null;

    // Denormalize property fields directly onto the viewing record to eliminate N+1 queries
    let propertyAddress = data?.propertyAddress || data?.address || '';
    let propertyPrice = data?.propertyPrice ?? data?.price ?? null;
    let propertyPhoto = data?.propertyPhoto || data?.photo || data?.image || '';

    if (propertyId && (!propertyAddress || propertyPrice === null || !propertyPhoto) && this.db) {
      try {
        const pDoc = await this.db.collection('properties').doc(propertyId).get();
        if (pDoc.exists) {
          const pData = pDoc.data() || {};
          propertyAddress = propertyAddress || pData.address || pData.fullAddress || [pData.street, pData.town, pData.postcode].filter(Boolean).join(', ') || pData.title || '';
          propertyPrice = propertyPrice ?? pData.price ?? pData.rentAmount ?? pData.rent ?? null;
          propertyPhoto = propertyPhoto || (Array.isArray(pData.images) && pData.images[0]) || (Array.isArray(pData.photos) && pData.photos[0]) || pData.coverImage || pData.photo || '';
        }
      } catch {}
    }

    if (!propertyAddress && property) {
      propertyAddress = [property.street, property.town, property.postcode].filter(Boolean).join(', ') || property.title || property.address || '';
    }
    if (!propertyPhoto && property) {
      propertyPhoto = (Array.isArray(property.images) && property.images[0]) || (Array.isArray(property.photos) && property.photos[0]) || property.photo || property.image || '';
    }
    if (propertyPrice === null && property) {
      propertyPrice = property.price ?? property.rentAmount ?? property.rent ?? null;
    }

    const tenantName = details?.userDetails?.fullName || data?.tenantName || data?.applicantName || '';
    const tenantPhone = details?.userDetails?.phoneNumber || data?.tenantPhone || '';

    // Prevent double-booking: check if confirmed/booked viewing already exists for this slot
    if (col && (propertyId || propertyTitleKey) && requestedDate && requestedTime && (status === 'confirmed' || status === 'booked')) {
      try {
        const query = propertyId
          ? col.where('propertyId', '==', propertyId)
          : col.where('propertyTitleKey', '==', propertyTitleKey);
        const existingSnap = await query.where('status', 'in', ['confirmed', 'booked']).limit(20).get();
        const conflict = existingSnap.docs.some(doc => {
          const d = doc.data();
          const dDate = d.requestedDate || d.viewingDetails?.date || d.viewing_date;
          const dTime = d.requestedTime || d.viewingDetails?.time || d.viewing_time;
          return dDate === requestedDate && dTime === requestedTime;
        });
        if (conflict) {
          throw new ConflictException('This viewing slot is already booked for this property. Please choose another date or time.');
        }
      } catch (err: any) {
        if (err instanceof ConflictException) throw err;
      }
    }

    const payload: any = {
      id,
      userId: callerIsManager ? (data?.userId || callerId) : callerId,
      tenantEmail,
      tenantName,
      tenantPhone,
      propertyId,
      propertyTitle,
      propertyAddress,
      propertyPrice,
      propertyPhoto,
      requestedDate,
      requestedTime,
      status,
      notes: data?.notes || '',
      createdAt: now,
      updatedAt: now,
    };
    if (tenantId) payload.tenantId = tenantId;
    if (propertyTitleKey) payload.propertyTitleKey = propertyTitleKey;
    if (landlordId) payload.landlordId = landlordId;
    if (landlordEmail) payload.landlordEmail = landlordEmail;
    if (agentId) payload.agentId = agentId;
    if (agentEmail) payload.agentEmail = agentEmail;
    if (property && agentEmail) {
      property.agent = {
        ...(property.agent || {}),
        email: property.agent?.email || agentEmail,
      };
    }
    if (details && tenantEmail) {
      details.userDetails = {
        ...(details.userDetails || {}),
        email: tenantEmail,
      };
    }
    if (property) payload.property = property;
    if (details) payload.viewingDetails = details;
    if (data?.agentNotes) payload.agentNotes = data.agentNotes;

    if (!col) {
      throw new InternalServerErrorException('Database service is unavailable');
    }

    try {
      await col.doc(id).set(payload);
    } catch (err: any) {
      console.error('[ViewingRequestService] createViewing error:', err?.message || err);
      throw new InternalServerErrorException(`Failed to save viewing request: ${err?.message || err}`);
    }
    return this.presentViewing(id, payload);
  }

  async getViewingRequests(userId: string, _role: string, email?: string) {
    const col = this.collection;
    if (!col || !userId) return [];
    try {
      const emails = await this.collectEmails(email || '', userId);
      const tasks: Promise<Array<{ id: string; data: any }>>[] = [];
      for (const field of ['tenantId', 'userId', 'landlordId', 'agentId']) {
        tasks.push(this.docsFor(field, userId));
      }
      for (const address of emails) {
        for (const field of ['tenantEmail', 'landlordEmail', 'agentEmail']) {
          tasks.push(this.docsFor(field, address));
        }
      }
      const owned = await this.ownedProperties(userId, emails);
      for (const propertyId of owned.ids) {
        tasks.push(this.docsFor('propertyId', propertyId));
      }
      for (const title of owned.titles) {
        tasks.push(this.docsFor('propertyTitle', title));
        tasks.push(this.docsFor('propertyTitleKey', title.toLowerCase()));
        tasks.push(this.docsFor('property.street', title));
      }

      const groups = await Promise.all(tasks);
      const byId = new Map<string, any>();
      const addRow = (id: string, data: any) => {
        if (data?.deleted === true) return;
        if (!byId.has(id)) byId.set(id, this.presentViewing(id, data));
      };
      for (const group of groups) {
        for (const row of group) addRow(row.id, row.data);
      }
      for (const row of await this.recentViewingsForOwner(owned.titles, emails)) {
        addRow(row.id, row.data);
      }

      return Array.from(byId.values())
        .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
        .slice(0, 100);
    } catch (err: any) {
      console.warn('[ViewingRequestService] getViewingRequests error:', err?.message || err);
      return [];
    }
  }

  /** A typed dashboard address has no listing id. Match it to a property this account owns. */
  private async ownedProperties(userId: string, emails: Set<string>): Promise<{ ids: string[]; titles: string[] }> {
    const db = this.db;
    if (!db) return { ids: [], titles: [] };
    const col = db.collection('properties');
    const ids = new Set<string>();
    const titles = new Set<string>();
    const addDoc = (doc: FirebaseFirestore.QueryDocumentSnapshot) => {
      ids.add(doc.id);
      const data = doc.data() || {};
        for (const value of [data.address, data.street, data.title, data.name, data.propertyAddress, data.fullAddress]) {
        const text = String(value || '').trim();
        if (text.length < 4 || text.toLowerCase() === 'property viewing') continue;
        titles.add(text);
        const firstLine = text.split(',')[0].trim();
        if (firstLine.length >= 4) titles.add(firstLine);
      }
    };
    const collect = async (field: string, value: string) => {
      if (!value) return;
      try {
        const snapshot = await col.where(field, '==', value).limit(50).get();
        snapshot.docs.forEach(addDoc);
      } catch (err: any) {
        console.warn(`[ViewingRequestService] property query ${field} failed:`, err?.message || err);
      }
    };

    const tasks = [
      collect('userId', userId),
      collect('landlordId', userId),
    ];
    for (const address of emails) {
      tasks.push(collect('ownerEmail', address));
      tasks.push(collect('landlordEmail', address));
      tasks.push(collect('email', address));
      tasks.push(collect('userId', address));
      tasks.push(collect('landlordId', address));
      tasks.push(collect('agent.email', address));
    }
    await Promise.all(tasks);
    return {
      ids: Array.from(ids).slice(0, 40),
      titles: Array.from(titles).slice(0, 40),
    };
  }

  /** Firebase uid for the applicant, so their viewing list matches tenantId. */
  private async accountIdForEmail(email: string): Promise<string> {
    const normalized = this.normalizedEmail(email);
    if (!normalized) return '';
    if (admin.apps.length) {
      try {
        const record = await admin.auth().getUserByEmail(normalized);
        if (record?.uid) return record.uid;
      } catch {
        /* this address may not have a Proptii login */
      }
    }
    const db = this.db;
    if (!db) return '';
    try {
      const snapshot = await db.collection('users').where('email', '==', normalized).limit(5).get();
      const tenant = snapshot.docs.find((doc) => (doc.data() as any)?.role === 'tenant');
      return tenant?.id || snapshot.docs[0]?.id || '';
    } catch (err: any) {
      console.warn('[ViewingRequestService] applicant lookup failed:', err?.message || err);
      return '';
    }
  }

  private async managerIdForEmail(email: string): Promise<string> {
    const db = this.db;
    if (!db || !email) return '';
    try {
      const snapshot = await db.collection('users').where('email', '==', email).limit(5).get();
      const matches = snapshot.docs.map((doc) => ({ id: doc.id, ...(doc.data() as any) }));
      const manager = matches.find((user) => user.role === 'landlord' || user.role === 'agent')
        || matches.find((user) => user.role !== 'tenant');
      return manager?.id || '';
    } catch (err: any) {
      console.warn('[ViewingRequestService] manager email lookup failed:', err?.message || err);
      return '';
    }
  }

  private titleKey(value: unknown): string {
    return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  /** Older saves have no landlord id. Match a recent viewing to an owned address or agent email. */
  private async recentViewingsForOwner(titles: string[], emails: Set<string>): Promise<Array<{ id: string; data: any }>> {
    const col = this.collection;
    if (!col || (titles.length === 0 && emails.size === 0)) return [];
    const titleKeys = new Set(titles.map((title) => this.titleKey(title)).filter((title) => title.length >= 4));
    let docs: Array<{ id: string; data: any }> = [];
    try {
      const snapshot = await col.orderBy('createdAt', 'desc').limit(100).get();
      docs = snapshot.docs.map((doc) => ({ id: doc.id, data: doc.data() }));
    } catch {
      try {
        const snapshot = await col.limit(100).get();
        docs = snapshot.docs.map((doc) => ({ id: doc.id, data: doc.data() }));
      } catch (err: any) {
        console.warn('[ViewingRequestService] recent viewing lookup failed:', err?.message || err);
        return [];
      }
    }

    return docs.filter((row) => {
      const data = row.data || {};
      const agent = this.titleKey(data.agentEmail || data.property?.agent?.email || data.landlordEmail);
      if (agent && emails.has(agent)) return true;
      const title = this.titleKey(data.propertyTitle || data.property?.street || data.address);
      const firstLine = title.split(',')[0].trim();
      const candidates = [title, firstLine].filter((value) => value.length >= 4);
      return candidates.some((candidate) => [...titleKeys].some((owned) => {
        if (owned === candidate) return true;
        const shorter = owned.length < candidate.length ? owned : candidate;
        const longer = owned.length < candidate.length ? candidate : owned;
        return shorter.length >= 8 && longer.includes(shorter);
      }));
    });
  }

  private async docsFor(field: string, value: string): Promise<Array<{ id: string; data: any }>> {
    const col = this.collection;
    if (!col || !value) return [];
    try {
      const snapshot = await col.where(field, '==', value).limit(100).get();
      return snapshot.docs.map((doc) => ({ id: doc.id, data: doc.data() }));
    } catch (err: any) {
      console.warn(`[ViewingRequestService] query ${field} failed:`, err?.message || err);
      return [];
    }
  }

  /** Same people who can see a viewing on the landlord list can confirm or decline it. */
  private async assertCanManage(data: any, user: any, viewingId?: string) {
    try {
      this.assertViewingAccess(data, user);
      return;
    } catch (err: any) {
      const code = typeof err?.getStatus === 'function' ? err.getStatus() : err?.status;
      if (code !== 403) throw err;
    }

    const userId = String(user?.uid || '');
    const emails = await this.collectEmails(user?.email || '', userId);
    const listedEmail = [
      data?.tenantEmail,
      data?.landlordEmail,
      data?.agentEmail,
      data?.viewingDetails?.userDetails?.email,
      data?.property?.agent?.email,
    ].some((value) => emails.has(this.normalizedEmail(value)));
    if (listedEmail) return;

    const owned = await this.ownedProperties(userId, emails);
    const propertyId = String(data?.propertyId || '');
    if (propertyId && owned.ids.includes(propertyId)) return;

    const title = this.titleKey(data?.propertyTitle || data?.property?.street || data?.address);
    const firstLine = title.split(',')[0].trim();
    const ownedKeys = new Set(
      owned.titles.map((item) => this.titleKey(item)).filter((item) => item.length >= 4),
    );
    const candidates = [title, firstLine].filter((value) => value.length >= 4);
    const matches = candidates.some((candidate) => [...ownedKeys].some((ownedTitle) => {
      if (ownedTitle === candidate) return true;
      const shorter = ownedTitle.length < candidate.length ? ownedTitle : candidate;
      const longer = ownedTitle.length < candidate.length ? candidate : ownedTitle;
      return shorter.length >= 8 && longer.includes(shorter);
    }));
    if (matches) return;

    const visibleId = String(viewingId || data?.id || '');
    if (visibleId) {
      const visible = await this.getViewingRequests(userId, user?.role || '', user?.email);
      if (visible.some((row) => row.id === visibleId)) return;
    }
    throw new ForbiddenException('You are not authorized to access or modify this viewing request');
  }

  private assertViewingAccess(viewing: any, user?: any) {
    if (!user) return;
    const isAdmin = user.admin === true || user.role === 'admin';
    if (isAdmin) return;
    const email = typeof user.email === 'string' ? user.email.toLowerCase() : '';
    const sameEmail = (value: unknown) =>
      typeof value === 'string' && email && value.toLowerCase() === email;
    const isOwner =
      viewing?.tenantId === user.uid ||
      viewing?.userId === user.uid ||
      viewing?.landlordId === user.uid ||
      viewing?.agentId === user.uid ||
      viewing?.property?.agent?.id === user.uid ||
      sameEmail(viewing?.tenantEmail) ||
      sameEmail(viewing?.landlordEmail) ||
      sameEmail(viewing?.agentEmail) ||
      sameEmail(viewing?.viewingDetails?.userDetails?.email) ||
      sameEmail(viewing?.property?.agent?.email);
    if (!isOwner) {
      throw new ForbiddenException('You are not authorized to access or modify this viewing request');
    }
  }

  async getViewingById(id: string, user?: any) {
    const col = this.collection;
    if (!col) throw new NotFoundException('Viewing request not found');
    try {
      const doc = await col.doc(id).get();
      if (!doc.exists || doc.data()?.deleted === true) throw new NotFoundException('Viewing request not found');
      const data = doc.data();
      this.assertViewingAccess(data, user);
      return this.presentViewing(doc.id, data);
    } catch (err: any) {
      if (err?.status === 403 || err?.status === 404) throw err;
      console.warn('[ViewingRequestService] getViewingById error:', err?.message || err);
      throw new NotFoundException('Viewing request not found');
    }
  }

  async updateViewingStatus(
    id: string,
    userId: string,
    status: string,
    notes?: string,
    user?: any,
    extras?: { agentNotes?: string; viewingDetails?: any },
  ) {
    const col = this.collection;
    if (!col) return { id, status };
    try {
      const docRef = col.doc(id);
      const doc = await docRef.get();
      if (!doc.exists || doc.data()?.deleted === true) throw new NotFoundException('Viewing request not found');
      const data = doc.data() || {};
      await this.assertCanManage(data, user || { uid: userId, email: user?.email }, id);

      const requested = String(status || '').trim();
      if (!requested) {
        throw new ForbiddenException('A viewing status is required');
      }
      const nextStatus = this.canonicalStatus(requested);
      const now = new Date().toISOString();
      const payload: any = { status: nextStatus, updatedAt: now };
      const callerEmail = this.normalizedEmail(user?.email);
      const tenantEmail = this.normalizedEmail(data.tenantEmail);
      const callerIsApplicant = (Boolean(data.tenantId) && data.tenantId === userId) || (Boolean(callerEmail) && Boolean(tenantEmail) && tenantEmail === callerEmail);

      if (callerIsApplicant && nextStatus !== 'cancelled') {
        throw new ForbiddenException('Applicants may only cancel a viewing request. Only the property landlord or agent can approve, confirm, or complete viewings.');
      }

      if (!callerIsApplicant && userId) {
        if (!data.landlordId) payload.landlordId = userId;
        if (!data.agentId) payload.agentId = userId;
        if (!this.normalizedEmail(data.agentEmail) && callerEmail) payload.agentEmail = callerEmail;
        if (!this.normalizedEmail(data.landlordEmail) && callerEmail) payload.landlordEmail = callerEmail;
      }
      if (notes) payload.notes = notes;
      if (extras?.agentNotes) payload.agentNotes = extras.agentNotes;
      if (extras?.viewingDetails && typeof extras.viewingDetails === 'object') {
        const previous = data.viewingDetails && typeof data.viewingDetails === 'object' ? data.viewingDetails : {};
        const nextDetails = { ...previous, ...extras.viewingDetails };
        payload.viewingDetails = nextDetails;
        const date = this.filled(nextDetails.date);
        const time = this.filled(nextDetails.time);
        if (date) {
          payload.requestedDate = date;
          payload.viewing_date = date;
        }
        if (time) {
          payload.requestedTime = time;
          payload.viewing_time = time;
        }
      }
      if (nextStatus === 'confirmed') {
        payload.confirmedAt = now;

        const targetDate = payload.requestedDate || data.requestedDate || data.viewingDetails?.date || data.viewing_date;
        const targetTime = payload.requestedTime || data.requestedTime || data.viewingDetails?.time || data.viewing_time;
        const targetPropId = data.propertyId;
        const targetTitleKey = data.propertyTitleKey;

        if (col && (targetPropId || targetTitleKey) && targetDate && targetTime) {
          try {
            const query = targetPropId
              ? col.where('propertyId', '==', targetPropId)
              : col.where('propertyTitleKey', '==', targetTitleKey);
            const existingSnap = await query.where('status', 'in', ['confirmed', 'booked']).limit(20).get();
            const conflict = existingSnap.docs.some(dDoc => {
              if (dDoc.id === id) return false;
              const d = dDoc.data();
              const dDate = d.requestedDate || d.viewingDetails?.date || d.viewing_date;
              const dTime = d.requestedTime || d.viewingDetails?.time || d.viewing_time;
              return dDate === targetDate && dTime === targetTime;
            });
            if (conflict) {
              throw new ConflictException('This viewing slot is already confirmed for another applicant. Please select a different time slot.');
            }
          } catch (err: any) {
            if (err instanceof ConflictException) throw err;
          }
        }
      }
      if (nextStatus === 'completed') payload.completedAt = now;
      if (nextStatus === 'cancelled') payload.cancelledAt = now;
      if (nextStatus === 'rescheduled') payload.rescheduledAt = now;

      await docRef.update(payload);
      return this.presentViewing(id, { ...data, ...payload });
    } catch (err: any) {
      const code = typeof err?.getStatus === 'function' ? err.getStatus() : err?.status;
      if (code === 400 || code === 403 || code === 404 || code === 409) throw err;
      console.warn('[ViewingRequestService] updateViewingStatus error:', err?.message || err);
      throw err;
    }
  }

  private httpStatus(err: any): number | undefined {
    if (typeof err?.getStatus === 'function') return err.getStatus();
    return typeof err?.status === 'number' ? err.status : undefined;
  }

  /**
   * Landlord delete removes a booking from the list. Older rows were saved in
   * viewingBookings, sometimes under a different document id than the id field.
   * A deleted flag survives a later list refresh merging the old copy back.
   */
  private async copiesOf(id: string): Promise<Array<{ ref: FirebaseFirestore.DocumentReference; data: any }>> {
    const db = this.db;
    if (!db || !id) return [];
    const found = new Map<string, { ref: FirebaseFirestore.DocumentReference; data: any }>();
    const add = (doc: FirebaseFirestore.DocumentSnapshot) => {
      if (!doc?.exists) return;
      if (found.has(doc.ref.path)) return;
      found.set(doc.ref.path, { ref: doc.ref, data: doc.data() || {} });
    };
    for (const name of ['viewings', 'viewingBookings']) {
      const col = db.collection(name);
      try {
        add(await col.doc(id).get());
      } catch (err: any) {
        console.warn(`[ViewingRequestService] delete lookup ${name}/${id} failed:`, err?.message || err);
      }
      try {
        const snapshot = await col.where('id', '==', id).limit(10).get();
        snapshot.docs.forEach((doc) => add(doc));
      } catch (err: any) {
        console.warn(`[ViewingRequestService] delete query ${name} failed:`, err?.message || err);
      }
    }
    return Array.from(found.values());
  }

  async cancelViewing(id: string, userId: string, user?: any) {
    if (!this.db) return { success: true, message: 'Viewing request removed' };
    try {
      const copies = await this.copiesOf(id);
      if (copies.length === 0) throw new NotFoundException('Viewing request not found');
      const caller = user || { uid: userId, email: user?.email };
      const allowed: Array<{ ref: FirebaseFirestore.DocumentReference; data: any }> = [];
      let denied: any = null;
      for (const copy of copies) {
        try {
          await this.assertCanManage(copy.data, caller, id);
          allowed.push(copy);
        } catch (err: any) {
          if (this.httpStatus(err) === 403) {
            denied = err;
            continue;
          }
          throw err;
        }
      }
      if (allowed.length !== copies.length) {
        throw denied || new ForbiddenException('You are not authorized to access or modify this viewing request');
      }
      const now = new Date().toISOString();
      await Promise.all(allowed.map((copy) => copy.ref.update({
        deleted: true,
        deletedAt: now,
        status: 'cancelled',
        cancelledAt: copy.data?.cancelledAt || now,
        updatedAt: now,
      })));
      return { success: true, message: 'Viewing request removed' };
    } catch (err: any) {
      const code = this.httpStatus(err);
      if (code === 403 || code === 404) throw err;
      console.warn('[ViewingRequestService] cancelViewing error:', err?.message || err);
      throw err;
    }
  }

  // ─── Tenant invite links ──────────────────────────────────────────────────
  // A landlord or agent asks for a link to put in the viewing email. The tenant
  // opens it without an account and can confirm, ask to reschedule or cancel.
  // Only a hash of each token is stored; the raw token lives in the email.

  private static hashInviteToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  async createInviteLink(id: string, user: any): Promise<{ url: string; expiresAt: string }> {
    const col = this.collection;
    if (!col) throw new NotFoundException('Viewing request not found');
    const docRef = col.doc(id);
    const doc = await docRef.get();
    if (!doc.exists || doc.data()?.deleted === true) throw new NotFoundException('Viewing request not found');
    const data = doc.data() || {};
    await this.assertCanManage(data, user, id);

    const callerEmail = this.normalizedEmail(user?.email);
    const callerIsApplicant =
      (Boolean(data.tenantId) && data.tenantId === user?.uid && data.landlordId !== user?.uid && data.agentId !== user?.uid) ||
      (Boolean(callerEmail) && callerEmail === this.normalizedEmail(data.viewingDetails?.userDetails?.email));
    if (callerIsApplicant) {
      throw new ForbiddenException('Only the landlord or agent can create a tenant link for this viewing');
    }

    const token = randomBytes(24).toString('hex');
    const expiresAt = new Date(Date.now() + VIEWING_INVITE_TTL_MS).toISOString();
    await docRef.update({
      inviteTokenHashes: admin.firestore.FieldValue.arrayUnion(ViewingRequestService.hashInviteToken(token)),
      inviteExpiresAt: expiresAt,
      updatedAt: new Date().toISOString(),
    });
    const frontendUrl = (process.env.FRONTEND_URL || 'https://proptii.co').replace(/\/+$/, '');
    return { url: `${frontendUrl}/viewing-invite?token=${token}`, expiresAt };
  }

  private async findByInviteToken(token: string) {
    const col = this.collection;
    if (!col || typeof token !== 'string' || !/^[a-f0-9]{48}$/.test(token)) {
      throw new NotFoundException('This viewing link is not valid');
    }
    const snap = await col
      .where('inviteTokenHashes', 'array-contains', ViewingRequestService.hashInviteToken(token))
      .limit(1)
      .get();
    const doc = snap.docs[0];
    if (!doc || doc.data()?.deleted === true) throw new NotFoundException('This viewing link is not valid');
    const data = doc.data() || {};
    if (data.inviteExpiresAt && new Date(data.inviteExpiresAt).getTime() < Date.now()) {
      throw new GoneException('This viewing link has expired');
    }
    return { ref: doc.ref, id: doc.id, data };
  }

  /** What the tenant sees on the public page. No email addresses or phone numbers. */
  private publicInviteView(id: string, data: any) {
    const view = this.presentViewing(id, data);
    const firstName = String(view.viewingDetails?.userDetails?.fullName || view.tenantName || '').trim().split(/\s+/)[0] || '';
    return {
      status: view.status,
      date: view.viewingDetails?.date || '',
      time: view.viewingDetails?.time || '',
      preference: view.viewingDetails?.preference || 'In-Person Viewing',
      property: {
        street: view.property.street,
        town: view.property.town,
        postcode: view.property.postcode,
      },
      hostName: view.property.agent?.name || data.landlordName || '',
      tenantFirstName: firstName,
      tenantResponse: data.tenantResponse || null,
      rescheduleRequest: data.rescheduleRequest || null,
    };
  }

  async getByInviteToken(token: string) {
    const { id, data } = await this.findByInviteToken(token);
    return this.publicInviteView(id, data);
  }

  async respondToInvite(
    token: string,
    body: { action: 'attending' | 'reschedule' | 'cancel'; proposedDate?: string; proposedTime?: string; message?: string },
  ) {
    const { ref, id, data } = await this.findByInviteToken(token);
    const status = this.canonicalStatus(data.status);
    if (status === 'cancelled' || status === 'completed') {
      throw new ConflictException(`This viewing is already ${status}`);
    }

    const now = new Date().toISOString();
    const message = typeof body.message === 'string' ? body.message.trim().slice(0, 500) : '';
    const payload: Record<string, any> = { updatedAt: now, tenantRespondedAt: now };

    if (body.action === 'attending') {
      payload.tenantResponse = 'attending';
    } else if (body.action === 'cancel') {
      payload.tenantResponse = 'cancelled';
      payload.status = 'cancelled';
      payload.cancelledAt = now;
      payload.cancelledBy = 'tenant';
      if (message) payload.cancelMessage = message;
    } else if (body.action === 'reschedule') {
      const date = String(body.proposedDate || '');
      const time = String(body.proposedTime || '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
        throw new BadRequestException('Choose a new date and time');
      }
      if (new Date(`${date}T${time}:00`).getTime() < Date.now()) {
        throw new BadRequestException('Choose a date and time in the future');
      }
      payload.tenantResponse = 'reschedule_requested';
      payload.rescheduleRequest = { date, time, message, requestedAt: now };
    } else {
      throw new BadRequestException('Unknown action');
    }

    await ref.update(payload);
    const updated = { ...data, ...payload };
    return {
      viewing: this.publicInviteView(id, updated),
      notify: {
        viewingId: id,
        landlordId: data.landlordId || data.agentId || data.property?.agent?.id || '',
        managerEmail: this.normalizedEmail(data.agentEmail, data.landlordEmail, data.property?.agent?.email),
        action: body.action,
      },
    };
  }
}
