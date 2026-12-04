import React, { useEffect, useMemo, useState } from 'react';
import {
  Calendar,
  Clock,
  CheckCircle,
  X,
  Send,
  Mail,
  User,
  Eye,
  MapPin,
  Search,
  Filter,
  Trash2,
  CheckSquare,
  Square,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  Settings,
  Bell,
  Sparkles,
  LayoutGrid,
  List,
  RotateCcw,
  MoreHorizontal,
} from 'lucide-react';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu';
import viewingService, { ViewingBooking, ViewingStats, viewingPollingCoordinator } from '../../../services/viewingService';
import { applyRememberedApplicant, isViewingRemoved, listViewingsForLandlord, rememberApplicant, rememberViewings } from '../../../services/viewingInboxService';
import {
  bookViewingRequestService,
  BookViewingRequest
} from '../../../services/bookViewingRequestService';
import emailService from '../../../services/emailService';
import { renderProptiiEmail } from '../../../utils/proptiiEmailLayout';
import landlordUserService from '../../../services/landlordUserService';
import { useIsMobile } from './ui/use-mobile';
import { Button } from './ui/button';
import { Card } from './ui/card';
import { trackEvent } from '../../../utils/analytics';
import { LandlordPageEmptyShell } from './LandlordPageEmptyShell';
import { Property, UserProfile } from '../App';
import { isPropertyArchived } from '../utils/portfolioStats';
import {
  isAgentTestAccount,
  mergeById,
} from '../data/agentTestPersona';
import '../styles/viewingsPage.css';
import {
  ViewingCalendar,
  startOfWeekMonday,
  addDays,
  toDateKey,
  sameDateKey,
  parseViewingHour,
  formatHourLabel,
  calendarEventColor,
  CALENDAR_HOURS,
  CALENDAR_EVENT_COLORS,
} from './viewings/ViewingCalendar';
import { ViewingTable, RowActionsMenu, type RowAction, type RowActionTone } from './viewings/ViewingTable';
import { RescheduleModal, type RescheduleFormState } from './viewings/RescheduleModal';

function bookingForTable(booking: ViewingBooking, managerEmail?: string | null): ViewingBooking {
  const withApplicant = applyRememberedApplicant(booking) as ViewingBooking;
  const manager = (managerEmail || '').trim().toLowerCase();
  const email = (withApplicant.viewingDetails?.userDetails?.email || '').trim().toLowerCase();
  if (!manager || !email || email !== manager) return withApplicant;
  return {
    ...withApplicant,
    viewingDetails: {
      ...withApplicant.viewingDetails,
      userDetails: {
        ...withApplicant.viewingDetails.userDetails,
        email: '',
      },
    },
  };
}

// ViewingsPage component for managing property viewings and requests

type TabKey = 'requests' | 'upcoming' | 'completed' | 'calendar';
type DisplayStyle = 'grid' | 'table';

interface ViewingsPageProps {
  managerId: string | null;
  managerName?: string;
  managerEmail?: string;
  userProfile?: UserProfile | null;
  properties?: Property[];
  onAddProperty?: () => void;
  onRefresh?: () => void;
  onViewSettings?: () => void;
  onViewNotifications?: () => void;
  onViewInsights?: () => void;
  openRequestOnMount?: boolean;
  onRequestOpenedOnMount?: () => void;
}

interface ScheduleFormState {
  date: string;
  time: string;
  preference: string;
  tenantName: string;
  tenantEmail: string;
  tenantPhone: string;
}

interface RequestViewingFormState {
  propertyId: string;
  date: string;
  time: string;
  preference: 'In-Person Viewing' | 'Virtual Viewing';
  notes: string;
  tenantName: string;
  tenantEmail: string;
  tenantPhone: string;
}

const initialScheduleForm: ScheduleFormState = {
  date: '',
  time: '',
  preference: 'In-Person Viewing',
  tenantName: '',
  tenantEmail: '',
  tenantPhone: ''
};

const initialRescheduleForm: RescheduleFormState = {
  date: '',
  time: '',
  message: ''
};

const initialRequestForm: RequestViewingFormState = {
  propertyId: '',
  date: '',
  time: '14:00',
  preference: 'In-Person Viewing',
  notes: '',
  tenantName: '',
  tenantEmail: '',
  tenantPhone: ''
};

const VIEWING_TIME_SLOTS = [
  { value: '10:00', label: '10:00 AM – 10:45 AM' },
  { value: '11:30', label: '11:30 AM – 12:15 PM' },
  { value: '14:00', label: '02:00 PM – 02:45 PM' },
  { value: '16:00', label: '04:00 PM – 04:45 PM' },
  { value: '18:00', label: '06:00 PM – 06:45 PM (Evening)' },
];

function propertyStreet(address?: string): string {
  if (!address) return 'Property';
  return (address.split(',')[0] || address).trim();
}

function statusDisplayLabel(status: ViewingBooking['status']): string {
  switch (status) {
    case 'confirmed':
      return 'Confirmed by Agent';
    case 'pending':
      return 'Awaiting Confirmation';
    case 'rescheduled':
      return 'Reschedule Proposed';
    case 'completed':
      return 'Completed';
    case 'cancelled':
      return 'Cancelled';
    default:
      return status;
  }
}

function formatLongDate(date: string) {
  if (!date) return 'TBD';
  try {
    return new Date(date).toLocaleDateString(undefined, {
      weekday: 'long',
      day: 'numeric',
      month: 'short',
      year: 'numeric',
    });
  } catch {
    return date;
  }
}



function formatDate(date: string) {
  if (!date) return 'TBD';
  try {
    return new Date(date).toLocaleDateString(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      year: 'numeric'
    });
  } catch {
    return date;
  }
}

function formatTime(time: string) {
  if (!time) return 'TBD';
  try {
    const [hour, minute] = time.split(':');
    const date = new Date();
    date.setHours(Number(hour), Number(minute));
    return date.toLocaleTimeString(undefined, {
      hour: 'numeric',
      minute: '2-digit'
    });
  } catch {
    return time;
  }
}

const ViewingsPage: React.FC<ViewingsPageProps> = ({
  managerId,
  managerName,
  managerEmail,
  userProfile,
  properties = [],
  onRefresh,
  onViewSettings,
  onViewNotifications,
  onViewInsights,
  openRequestOnMount = false,
  onRequestOpenedOnMount,
}) => {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<TabKey>('requests');
  const [displayStyle, setDisplayStyle] = useState<DisplayStyle>('table');
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [requests, setRequests] = useState<BookViewingRequest[]>([]);
  const [bookings, setBookings] = useState<ViewingBooking[]>([]);
  const [stats, setStats] = useState<ViewingStats>({ upcoming: 0, completed: 0, rescheduled: 0, total: 0 });
  const [isScheduleModalOpen, setIsScheduleModalOpen] = useState(false);
  const [isRescheduleModalOpen, setIsRescheduleModalOpen] = useState(false);
  const [isCancelModalOpen, setIsCancelModalOpen] = useState(false);
  const [isRequestModalOpen, setIsRequestModalOpen] = useState(false);
  const [isEventDetailOpen, setIsEventDetailOpen] = useState(false);
  const [isInsightsModalOpen, setIsInsightsModalOpen] = useState(false);

  useEffect(() => {
    if (openRequestOnMount) {
      setIsRequestModalOpen(true);
      onRequestOpenedOnMount?.();
    }
    const handleOpen = () => setIsRequestModalOpen(true);
    window.addEventListener('open-book-viewing', handleOpen);
    return () => window.removeEventListener('open-book-viewing', handleOpen);
  }, [openRequestOnMount, onRequestOpenedOnMount]);
  const [selectedRequest, setSelectedRequest] = useState<BookViewingRequest | null>(null);
  const [selectedViewing, setSelectedViewing] = useState<ViewingBooking | null>(null);
  const [scheduleForm, setScheduleForm] = useState<ScheduleFormState>(initialScheduleForm);
  const [rescheduleForm, setRescheduleForm] = useState<RescheduleFormState>(initialRescheduleForm);
  const [requestForm, setRequestForm] = useState<RequestViewingFormState>(initialRequestForm);
  const [cancelMessage, setCancelMessage] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(null);
  const [filterQuery, setFilterQuery] = useState('');
  const [filterType, setFilterType] = useState<'all' | 'name' | 'email' | 'date' | 'status'>('all');
  const [selectedViewings, setSelectedViewings] = useState<Set<string>>(new Set());
  const [isDeleting, setIsDeleting] = useState(false);
  const isMobile = useIsMobile();
  const isAuthenticatedUser = Boolean(userProfile);
  const [mobileDisplayStyle, setMobileDisplayStyle] = useState<DisplayStyle>('grid');
  const activeDisplayStyle = isMobile ? mobileDisplayStyle : displayStyle;
  const changeDisplayStyle = (style: DisplayStyle) => (isMobile ? setMobileDisplayStyle(style) : setDisplayStyle(style));
  const showAsTable = activeDisplayStyle === 'table';
  const isAgentPersona = isAgentTestAccount(managerId, managerEmail);

  const viewingStatus = (status?: string) => String(status || '').trim().toLowerCase();

  const statsFromBookings = (items: ViewingBooking[]): ViewingStats =>
    items.reduce<ViewingStats>(
      (acc, booking) => {
        acc.total++;
        if (['pending', 'confirmed'].includes(viewingStatus(booking.status))) acc.upcoming++;
        if (viewingStatus(booking.status) === 'completed') acc.completed++;
        if (viewingStatus(booking.status) === 'rescheduled') acc.rescheduled++;
        return acc;
      },
      { upcoming: 0, completed: 0, rescheduled: 0, total: 0 },
    );

  const handleHeaderRefresh = () => {
    setIsRefreshing(true);
    onRefresh?.();
    window.setTimeout(() => setIsRefreshing(false), 700);
  };

  const switchTab = (tab: TabKey) => {
    setActiveTab(tab);
    setSelectedViewings(new Set());
  };
  
  // Pagination state for each tab
  const [currentRequestsPage, setCurrentRequestsPage] = useState<number>(1);
  const [currentUpcomingPage, setCurrentUpcomingPage] = useState<number>(1);
  const [currentCompletedPage, setCurrentCompletedPage] = useState<number>(1);
  const [calendarWeekStart, setCalendarWeekStart] = useState<Date>(() => startOfWeekMonday(new Date()));
  
  const ITEMS_PER_PAGE = 10;
  const activeProperties = useMemo(() => (properties || []).filter((p) => !isPropertyArchived(p)), [properties]);
  const ownedAddresses = activeProperties.map((property) => property.address).filter(Boolean).join('\n');

  useEffect(() => {
    let unsubscribeBookings: (() => void) | undefined;
    let unsubscribeRequests: (() => void) | undefined;
    let unsubscribeStats: (() => void) | undefined;

    if (!isAuthenticatedUser) {
      // Don't proceed if not authenticated - empty state is shown instead
      setLoading(false);
      return;
    }

    const loadInitialData = async () => {
      try {
        setLoading(true);
        setError(null);

        // Look up the landlordUser record by email to get the correct landlordUser ID
        // This is important because the auth user ID might be different from the landlordUser ID
        let landlordUserId: string | null = null;
        let foundLandlordUser: any = null;
        
        if (managerEmail) {
          const lookupResult = await landlordUserService.getLandlordUserByEmail(managerEmail);
          if (lookupResult.success && lookupResult.user?.id) {
            landlordUserId = lookupResult.user.id;
            foundLandlordUser = lookupResult.user;
          }
        }

        // If we still don't have an ID after email lookup, use the managerId as fallback
        if (!landlordUserId) {
          landlordUserId = managerId;
        }

        if (!managerEmail) {
          setError('Unable to determine your email. Please sign in again.');
          setLoading(false);
          return;
        }

        const normalizedEmail = managerEmail.toLowerCase().trim();

        // PRIORITY: Always query by email first since it's more reliable
        // Email-based queries will find records regardless of ID mismatches
        const emailRequestsResult = await bookViewingRequestService.getRequestsByEmail(normalizedEmail);
        const emailBookingsResult = await viewingService.getViewingBookingsByEmail(normalizedEmail);

        // Also try ID-based queries (will be merged with email results)
        let requestsResultById: { success: boolean; requests?: BookViewingRequest[]; error?: string } = { success: true, requests: [] };
        let bookingsResultById: { success: boolean; bookings?: ViewingBooking[]; error?: string } = { success: true, bookings: [] };
        let statsResultById: { success: boolean; stats?: ViewingStats; error?: string } = { success: true, stats: { upcoming: 0, completed: 0, rescheduled: 0, total: 0 } };

        if (landlordUserId) {
          requestsResultById = await bookViewingRequestService.getManagerRequests(landlordUserId);
          bookingsResultById = await viewingService.getManagerViewingBookings(landlordUserId);
          statsResultById = await viewingService.getManagerViewingStats(landlordUserId);
        }

        // Merge email-based and ID-based results
        // Merge requests
        const requestsMap = new Map<string, BookViewingRequest>();
        if (emailRequestsResult.success && emailRequestsResult.requests) {
          emailRequestsResult.requests.forEach(req => requestsMap.set(req.id, req));
        }
        if (landlordUserId && requestsResultById?.success && requestsResultById.requests) {
          requestsResultById.requests.forEach(req => requestsMap.set(req.id, req));
        }

        // Merge bookings
        const bookingsMap = new Map<string, ViewingBooking>();
        if (emailBookingsResult.success && emailBookingsResult.bookings) {
          emailBookingsResult.bookings.forEach(booking => bookingsMap.set(booking.id, booking));
        }
        if (landlordUserId && bookingsResultById?.success && bookingsResultById.bookings) {
          bookingsResultById.bookings.forEach(booking => bookingsMap.set(booking.id, booking));
        }

        rememberViewings(viewingPollingCoordinator.getCachedData() || []);
        const linkedViewings = await listViewingsForLandlord({
          uid: managerId,
          extraIds: [landlordUserId],
          email: normalizedEmail,
          propertyTitles: ownedAddresses.split('\n').filter(Boolean),
        });
        linkedViewings.forEach((item) => {
          const incoming = viewingStatus(item.status);
          if (incoming === 'requested') {
            requestsMap.set(item.id, item);
            return;
          }
          const current = bookingsMap.get(item.id);
          const currentStatus = viewingStatus(current?.status);
          const settled = new Set(['confirmed', 'rescheduled', 'completed', 'cancelled']);
          if (current && settled.has(currentStatus) && !settled.has(incoming)) return;
          bookingsMap.set(item.id, item);
        });

        const mergedRequests = Array.from(requestsMap.values());
        const mergedBookings = Array.from(bookingsMap.values());

        // Calculate stats from merged bookings
        const stats = statsFromBookings(mergedBookings);

        const requestsResult = { success: true, requests: mergedRequests };
        const bookingsResult = { success: true, bookings: mergedBookings };
        const statsResult = { success: true, stats };

        if (requestsResult.success && requestsResult.requests) {
          setRequests(requestsResult.requests);
        }

        if (bookingsResult.success && bookingsResult.bookings) {
          setBookings(bookingsResult.bookings);
        }

        if (statsResult.success && statsResult.stats) {
          setStats(statsResult.stats);
        }

        setLoading(false);

        // Set up real-time subscriptions using both ID-based and email-based queries
        const bookingUnsubscribers: (() => void)[] = [];
        const requestUnsubscribers: (() => void)[] = [];
        const statsUnsubscribers: (() => void)[] = [];

        // ID-based subscriptions
        if (landlordUserId) {
          bookingUnsubscribers.push(
            viewingService.subscribeToManagerViewingBookings(
              landlordUserId,
              (items) => {
                // Merge with email-based results if available
                setBookings(prevBookings => {
                  const merged = new Map<string, ViewingBooking>();
                  // Add existing bookings from email subscription
                  prevBookings.forEach(b => merged.set(b.id, b));
                  // Add/update with ID-based bookings
                  items.forEach(b => merged.set(b.id, b));
                  return Array.from(merged.values());
                });
              },
              (err) => {
                console.error('Viewing bookings subscription error (ID-based):', err);
              }
            )
          );

          statsUnsubscribers.push(
            viewingService.subscribeToManagerViewingStats(
              landlordUserId,
              (nextStats) => {
                setStats(nextStats);
              },
              (err) => console.error('Viewing stats subscription error (ID-based):', err)
            )
          );

          requestUnsubscribers.push(
            bookViewingRequestService.subscribeToManagerRequests(
              landlordUserId,
              (items) => {
                // Merge with email-based results if available
                setRequests(prevRequests => {
                  const merged = new Map<string, BookViewingRequest>();
                  // Add existing requests from email subscription
                  prevRequests.forEach(r => merged.set(r.id, r));
                  // Add/update with ID-based requests
                  items.forEach(r => merged.set(r.id, r));
                  return Array.from(merged.values());
                });
              },
              (err) => console.error('Viewing requests subscription error (ID-based):', err)
            )
          );
        }

        // Email-based subscriptions as fallback/additional coverage
        if (managerEmail) {
          const normalizedEmailForSub = managerEmail.toLowerCase().trim();
          bookingUnsubscribers.push(
            viewingService.subscribeToViewingBookingsByEmail(
              normalizedEmailForSub,
              (items) => {
                // Merge with ID-based results
                setBookings(prevBookings => {
                  const merged = new Map<string, ViewingBooking>();
                  // Add existing bookings from ID subscription
                  prevBookings.forEach(b => merged.set(b.id, b));
                  // Add/update with email-based bookings
                  items.forEach(b => merged.set(b.id, b));
                  return Array.from(merged.values());
                });
              },
              (err) => {
                console.error('Viewing bookings subscription error (email-based):', err);
              }
            )
          );

          statsUnsubscribers.push(
            viewingService.subscribeToViewingStatsByEmail(
              normalizedEmailForSub,
              (nextStats) => {
                // Use email-based stats if ID-based stats are empty
                setStats(prevStats => {
                  if (prevStats.total === 0 && nextStats.total > 0) {
                    return nextStats;
                  }
                  return prevStats;
                });
              },
              (err) => console.error('Viewing stats subscription error (email-based):', err)
            )
          );

          requestUnsubscribers.push(
            bookViewingRequestService.subscribeToRequestsByEmail(
              normalizedEmailForSub,
              (items) => {
                // Merge with ID-based results
                setRequests(prevRequests => {
                  const merged = new Map<string, BookViewingRequest>();
                  // Add existing requests from ID subscription
                  prevRequests.forEach(r => merged.set(r.id, r));
                  // Add/update with email-based requests
                  items.forEach(r => merged.set(r.id, r));
                  return Array.from(merged.values());
                });
              },
              (err) => console.error('Viewing requests subscription error (email-based):', err)
            )
          );
        }

        // Create combined unsubscribe functions
        unsubscribeBookings = () => {
          bookingUnsubscribers.forEach(unsub => unsub());
        };

        unsubscribeStats = () => {
          statsUnsubscribers.forEach(unsub => unsub());
        };

        unsubscribeRequests = () => {
          requestUnsubscribers.forEach(unsub => unsub());
        };
      } catch (err) {
        console.error('Error loading manager viewings:', err);
        setError('Failed to load viewings data. Please try again later.');
        setLoading(false);
      }
    };

    loadInitialData();

    return () => {
      unsubscribeBookings?.();
      unsubscribeRequests?.();
      unsubscribeStats?.();
    };
  }, [managerId, managerEmail, isAuthenticatedUser, isAgentPersona, ownedAddresses]);

  useEffect(() => {
    const keep = <T extends { id: string }>(items: T[]) => {
      const next = items.filter((item) => !item?.id || !isViewingRemoved(item.id));
      return next.length === items.length && next.every((item, index) => item === items[index]) ? items : next;
    };
    setBookings((prev) => keep(prev));
    setRequests((prev) => keep(prev));
  }, [bookings, requests]);

  // Function to check if a viewing date/time has passed
  const isViewingDatePassed = (viewing: ViewingBooking): boolean => {
    if (!viewing.viewingDetails?.date || !viewing.viewingDetails?.time) {
      return false;
    }

    try {
      // Combine date and time
      const dateStr = viewing.viewingDetails.date;
      const timeStr = viewing.viewingDetails.time;
      
      // Parse date (assuming format YYYY-MM-DD)
      const [year, month, day] = dateStr.split('-').map(Number);
      const [hour, minute] = timeStr.split(':').map(Number);
      
      const viewingDateTime = new Date(year, month - 1, day, hour, minute);
      const now = new Date();
      
      return viewingDateTime < now;
    } catch (error) {
      console.error('Error parsing viewing date/time:', error);
      return false;
    }
  };

  // Auto-update past scheduled viewings to completed
  useEffect(() => {
    const updatePastViewings = async () => {
      const pastViewingsToUpdate = bookings.filter(
        (viewing) =>
          (viewing.status === 'confirmed' || viewing.status === 'rescheduled') &&
          isViewingDatePassed(viewing)
      );

      if (pastViewingsToUpdate.length > 0) {
        console.log(`🔄 Found ${pastViewingsToUpdate.length} past viewings to auto-complete`);
        
        // Update each past viewing to completed status
        const updatePromises = pastViewingsToUpdate.map((viewing) =>
          viewingService.updateViewingStatus(viewing.id, 'completed', undefined, 'Auto-completed: Viewing date has passed')
        );

        try {
          await Promise.all(updatePromises);
          console.log(`✅ Auto-completed ${pastViewingsToUpdate.length} past viewings`);
          
          // Refresh bookings to reflect updated statuses
          // The subscriptions will automatically update the state
        } catch (error) {
          console.error('Error auto-completing past viewings:', error);
        }
      }
    };

    // Only check if we have bookings and loading is complete
    if (!loading && bookings.length > 0) {
      updatePastViewings();
    }
  }, [bookings, loading]);

  const tableBookings = useMemo(
    () => bookings.map((booking) => bookingForTable(booking, managerEmail || userProfile?.email)),
    [bookings, managerEmail, userProfile?.email],
  );

  const upcomingViewings = useMemo(
    () =>
      tableBookings.filter((viewing) =>
        ['confirmed', 'rescheduled'].includes(viewingStatus(viewing.status))
      ),
    [tableBookings]
  );

  const pendingViewings = useMemo(
    () =>
      tableBookings.filter((viewing) => viewingStatus(viewing.status) === 'pending'),
    [tableBookings]
  );

  const incomingRequests = useMemo(
    () => requests.filter((request) => viewingStatus(request.status) === 'requested'),
    [requests],
  );

  const completedViewings = useMemo(
    () =>
      tableBookings.filter((viewing) => viewingStatus(viewing.status) === 'completed'),
    [tableBookings]
  );

  const calendarViewings = useMemo(
    () =>
      tableBookings.filter((viewing) =>
        ['confirmed', 'rescheduled', 'pending'].includes(viewingStatus(viewing.status)),
      ),
    [tableBookings],
  );

  const calendarDays = useMemo(
    () => Array.from({ length: 7 }, (_, index) => addDays(calendarWeekStart, index)),
    [calendarWeekStart],
  );

  const calendarMonthLabel = useMemo(() => {
    const end = addDays(calendarWeekStart, 6);
    const startLabel = calendarWeekStart.toLocaleDateString(undefined, {
      month: 'long',
      year: 'numeric',
    });
    const endLabel = end.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
    return startLabel === endLabel ? startLabel : `${startLabel} – ${endLabel}`;
  }, [calendarWeekStart]);

  const calendarWeekEvents = useMemo(() => {
    const dayKeys = new Set(calendarDays.map(toDateKey));
    return calendarViewings
      .filter((viewing) => {
        const date = viewing.viewingDetails?.date;
        if (!date) return false;
        const key = date.includes('T') ? date.slice(0, 10) : date.slice(0, 10);
        return dayKeys.has(key);
      })
      .filter((viewing) => {
        if (!filterQuery) return true;
        const query = filterQuery.toLowerCase();
        const propertyText = `${viewing.property.street} ${viewing.property.town || ''} ${viewing.property.city || ''}`.toLowerCase();
        const tenant = viewing.viewingDetails?.userDetails?.fullName?.toLowerCase() || '';
        return propertyText.includes(query) || tenant.includes(query);
      });
  }, [calendarViewings, calendarDays, filterQuery]);

  const summaryCards = useMemo(() => {
    const completedCount = bookings.filter((viewing) => viewing.status === 'completed').length;
    const rescheduledCount =
      bookings.filter((viewing) => viewing.status === 'rescheduled').length || stats.rescheduled;
    return [
      {
        key: 'requests' as TabKey,
        title: 'Pending Requests',
        value: incomingRequests.length + pendingViewings.length,
        hint: 'Awaiting your approval',
        icon: <Clock size={16} />,
        tone: 'is-amber',
      },
      {
        key: 'upcoming' as TabKey,
        title: 'Upcoming / Confirmed',
        value: upcomingViewings.length,
        hint: 'Next scheduled visits',
        icon: <Calendar size={16} />,
        tone: 'is-blue',
      },
      {
        key: 'completed' as TabKey,
        title: 'Completed',
        value: completedCount || stats.completed,
        hint: 'Total visits done',
        icon: <CheckCircle size={16} />,
        tone: 'is-green',
      },
      {
        key: 'upcoming' as TabKey,
        title: 'Rescheduled',
        value: rescheduledCount,
        hint: 'Needs new time slot',
        icon: <RotateCcw size={16} />,
        tone: 'is-orange',
      },
    ];
  }, [
    incomingRequests.length,
    pendingViewings.length,
    upcomingViewings.length,
    stats.completed,
    stats.rescheduled,
    bookings,
  ]);

  // Filter function
  const filterItems = <T extends { 
    property: { street: string; town: string; city: string }; 
    viewingDetails?: { date?: string; userDetails?: { fullName?: string; email?: string } };
    status?: string;
  }>(items: T[]) => {
    if (!filterQuery) return items;

    const query = filterQuery.toLowerCase();
    return items.filter((item) => {
      const propertyText = `${item.property.street} ${item.property.town} ${item.property.city}`.toLowerCase();
      const tenantName = item.viewingDetails?.userDetails?.fullName?.toLowerCase() || '';
      const tenantEmail = item.viewingDetails?.userDetails?.email?.toLowerCase() || '';
      const date = item.viewingDetails?.date || '';
      const status = (item as any).status?.toLowerCase() || '';

      switch (filterType) {
        case 'name':
          return tenantName.includes(query);
        case 'email':
          return tenantEmail.includes(query);
        case 'date':
          return date.includes(query);
        case 'status':
          return status.includes(query);
        case 'all':
        default:
          return propertyText.includes(query) || 
                 tenantName.includes(query) || 
                 tenantEmail.includes(query) || 
                 date.includes(query) || 
                 status.includes(query);
      }
    });
  };

  const filteredUpcomingViewings = useMemo(() => filterItems(upcomingViewings), [upcomingViewings, filterQuery, filterType]);
  const filteredPendingViewings = useMemo(() => filterItems(pendingViewings), [pendingViewings, filterQuery, filterType]);
  const filteredCompletedViewings = useMemo(() => filterItems(completedViewings), [completedViewings, filterQuery, filterType]);

  // Pagination for requests tab (combines requests and pending viewings)
  const allRequestsCount = incomingRequests.length + filteredPendingViewings.length;
  const totalRequestsPages = Math.ceil(allRequestsCount / ITEMS_PER_PAGE);
  const requestsStartIndex = (currentRequestsPage - 1) * ITEMS_PER_PAGE;
  const requestsEndIndex = requestsStartIndex + ITEMS_PER_PAGE;
  
  // Paginate requests and pending viewings separately but show together
  const paginatedRequests = useMemo(() => {
    if (requestsStartIndex < incomingRequests.length) {
      const requestsEnd = Math.min(incomingRequests.length, requestsEndIndex);
      const requestsSlice = incomingRequests.slice(requestsStartIndex, requestsEnd);
      const remainingSlots = ITEMS_PER_PAGE - requestsSlice.length;
      
      if (remainingSlots > 0 && requestsEndIndex > incomingRequests.length) {
        const pendingStart = Math.max(0, requestsStartIndex - incomingRequests.length);
        const pendingEnd = Math.min(filteredPendingViewings.length, pendingStart + remainingSlots);
        const pendingSlice = filteredPendingViewings.slice(pendingStart, pendingEnd);
        return { requests: requestsSlice, pendingViewings: pendingSlice };
      }
      return { requests: requestsSlice, pendingViewings: [] };
    } else {
      const pendingStart = requestsStartIndex - incomingRequests.length;
      const pendingEnd = Math.min(filteredPendingViewings.length, requestsEndIndex - incomingRequests.length);
      const pendingSlice = filteredPendingViewings.slice(pendingStart, pendingEnd);
      return { requests: [], pendingViewings: pendingSlice };
    }
  }, [incomingRequests, filteredPendingViewings, requestsStartIndex, requestsEndIndex]);

  const totalUpcomingPages = Math.ceil(filteredUpcomingViewings.length / ITEMS_PER_PAGE);
  const upcomingStartIndex = (currentUpcomingPage - 1) * ITEMS_PER_PAGE;
  const upcomingEndIndex = upcomingStartIndex + ITEMS_PER_PAGE;
  const paginatedUpcomingViewings = filteredUpcomingViewings.slice(upcomingStartIndex, upcomingEndIndex);

  const totalCompletedPages = Math.ceil(filteredCompletedViewings.length / ITEMS_PER_PAGE);
  const completedStartIndex = (currentCompletedPage - 1) * ITEMS_PER_PAGE;
  const completedEndIndex = completedStartIndex + ITEMS_PER_PAGE;
  const paginatedCompletedViewings = filteredCompletedViewings.slice(completedStartIndex, completedEndIndex);

  // Reset pagination when filters change
  useEffect(() => {
    setCurrentRequestsPage(1);
    setCurrentUpcomingPage(1);
    setCurrentCompletedPage(1);
  }, [filterQuery, filterType, activeTab]);

  // Pagination component helper
  const PaginationControls = ({ 
    currentPage, 
    totalPages, 
    onPageChange, 
    startIndex, 
    endIndex, 
    totalItems,
    itemName = 'items'
  }: {
    currentPage: number;
    totalPages: number;
    onPageChange: (page: number) => void;
    startIndex: number;
    endIndex: number;
    totalItems: number;
    itemName?: string;
  }) => {
    if (totalPages <= 1) return null;

    return (
      <div className="flex flex-col sm:flex-row items-center justify-between gap-4 bg-white border border-[#f3f3f3] rounded-lg p-4 mt-4">
        <div className="text-sm text-[#64748b]">
          Showing {startIndex + 1} to {Math.min(endIndex, totalItems)} of {totalItems} {itemName}
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => onPageChange(Math.max(1, currentPage - 1))}
            disabled={currentPage === 1}
            className="flex items-center gap-1"
          >
            <ChevronLeft className="h-4 w-4" />
            <span className="hidden sm:inline">Previous</span>
          </Button>
          <div className="flex items-center gap-1">
            {Array.from({ length: totalPages }, (_, i) => i + 1).map((page) => {
              // Show first page, last page, current page, and pages around current
              if (
                page === 1 ||
                page === totalPages ||
                (page >= currentPage - 1 && page <= currentPage + 1)
              ) {
                return (
                  <Button
                    key={page}
                    variant={currentPage === page ? "default" : "outline"}
                    size="sm"
                    onClick={() => onPageChange(page)}
                    className={`min-w-[40px] ${currentPage === page ? '!bg-[#DC5F12] !text-white hover:!bg-[#c4540f]' : ''}`}
                  >
                    {page}
                  </Button>
                );
              } else if (
                page === currentPage - 2 ||
                page === currentPage + 2
              ) {
                return (
                  <span key={page} className="text-muted-foreground px-2">
                    ...
                  </span>
                );
              }
              return null;
            })}
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => onPageChange(Math.min(totalPages, currentPage + 1))}
            disabled={currentPage === totalPages}
            className="flex items-center gap-1"
          >
            <span className="hidden sm:inline">Next</span>
            <ChevronRight className="h-4 w-4" />
          </Button>
        </div>
      </div>
    );
  };

  const handleScheduleRequest = (request: BookViewingRequest) => {
    setSelectedRequest(request);
    setScheduleForm({
      ...initialScheduleForm,
      tenantName: '',
      tenantEmail: '',
      tenantPhone: ''
    });
    setIsScheduleModalOpen(true);
  };

  const handleScheduleSubmit = async () => {
    if (!selectedRequest || !managerId) {
      return;
    }

    if (!scheduleForm.date || !scheduleForm.time || !scheduleForm.tenantEmail) {
      setFeedback({ type: 'error', message: 'Please provide date, time, and tenant email.' });
      return;
    }

    setIsProcessing(true);
    try {
      const viewingDetails: ViewingBooking['viewingDetails'] = {
        date: scheduleForm.date,
        time: scheduleForm.time,
        preference: scheduleForm.preference,
        userDetails: {
          fullName: scheduleForm.tenantName,
          email: scheduleForm.tenantEmail,
          phoneNumber: scheduleForm.tenantPhone
        }
      };

      // Update the existing viewing booking from 'pending' to 'confirmed' with new details
      const result = await viewingService.updateViewingStatus(
        selectedRequest.id,
        'confirmed',
        undefined,
        undefined,
        { viewingDetails }
      );

      if (!result.success) {
        throw new Error(result.error || 'Failed to schedule viewing');
      }

      if (scheduleForm.tenantEmail) {
        const inviteUrl = await viewingService.createTenantInviteLink(selectedRequest.id);
        const emailResult = await emailService.sendEmail({
          to: scheduleForm.tenantEmail,
          subject: `Viewing Scheduled - ${selectedRequest.property.street}`,
          formData: {
            inviteUrl,
            property: selectedRequest.property,
            viewing: viewingDetails,
            manager: {
              name: managerName,
              email: managerEmail
            },
            user: {
              name: scheduleForm.tenantName,
              email: scheduleForm.tenantEmail
            }
          },
          attachments: [],
          emailType: 'viewing-confirmed'
        });
        if (!emailResult.success) {
          setFeedback({
            type: 'error',
            message: `Viewing scheduled, but email to ${scheduleForm.tenantEmail} did not send: ${emailResult.error || 'Unknown error'}`
          });
          setIsScheduleModalOpen(false);
          setSelectedRequest(null);
          setScheduleForm(initialScheduleForm);
          return;
        }
      }

      trackEvent('landlord_viewing_scheduled');
      setFeedback({ type: 'success', message: 'Viewing scheduled and notification sent to tenant.' });
      setIsScheduleModalOpen(false);
      setSelectedRequest(null);
      setScheduleForm(initialScheduleForm);
    } catch (err) {
      console.error('Failed to schedule viewing request:', err);
      setFeedback({ type: 'error', message: 'Failed to schedule viewing. Please try again.' });
    } finally {
      setIsProcessing(false);
    }
  };

  const handleDeclineRequest = async (request: BookViewingRequest) => {
    try {
      // Update status from 'pending' to 'cancelled' in viewingBookings
      await viewingService.updateViewingStatus(request.id, 'cancelled', 'Declined by agent');
      trackEvent('landlord_viewing_declined');
      setFeedback({ type: 'success', message: 'Viewing request declined.' });
    } catch (err) {
      console.error('Failed to decline viewing request:', err);
      setFeedback({ type: 'error', message: 'Failed to decline request. Please try again.' });
    }
  };

  const handleConfirmViewing = async (viewing: ViewingBooking) => {
    try {
      setIsProcessing(true);
      const result = await viewingService.updateViewingStatus(viewing.id, 'confirmed');
      if (!result.success) {
        setFeedback({ type: 'error', message: result.error || 'Failed to confirm viewing. Please try again.' });
        return;
      }

      setBookings((prev) => prev.map((item) => (
        item.id === viewing.id ? { ...item, status: 'confirmed' } : item
      )));
      setRequests((prev) => prev.filter((item) => item.id !== viewing.id));

      const tenantEmail = viewing.viewingDetails?.userDetails?.email;
      if (tenantEmail) {
        try {
          const inviteUrl = await viewingService.createTenantInviteLink(viewing.id);
          const emailResult = await emailService.sendEmail({
            to: tenantEmail,
            subject: `Viewing Confirmed - ${viewing.property.street}`,
            formData: {
              inviteUrl,
              property: viewing.property,
              viewing: viewing.viewingDetails,
              manager: {
                name: managerName,
                email: managerEmail
              },
              user: {
                name: viewing.viewingDetails?.userDetails?.fullName,
                email: tenantEmail
              }
            },
            attachments: [],
            emailType: 'viewing-user'
          });
          if (!emailResult.success) {
            setFeedback({
              type: 'error',
              message: `Viewing confirmed, but email to ${tenantEmail} did not send: ${emailResult.error || 'Unknown error'}`
            });
            return;
          }
        } catch (emailError: any) {
          console.error('Viewing was confirmed, but the tenant email failed:', emailError);
          setFeedback({
            type: 'error',
            message: `Viewing confirmed, but email to ${tenantEmail} did not send: ${emailError?.message || 'Unknown error'}`
          });
          return;
        }
      }

      trackEvent('landlord_viewing_confirmed');
      setFeedback({ type: 'success', message: 'Viewing confirmed and tenant notified.' });
    } catch (err) {
      console.error('Failed to confirm viewing:', err);
      setFeedback({ type: 'error', message: 'Failed to confirm viewing. Please try again.' });
    } finally {
      setIsProcessing(false);
    }
  };

  const handleOpenReschedule = (viewing: ViewingBooking) => {
    setSelectedViewing(viewing);
    setIsEventDetailOpen(false);
    setRescheduleForm({
      date: viewing.viewingDetails?.date || '',
      time: viewing.viewingDetails?.time || '',
      message: ''
    });
    setIsRescheduleModalOpen(true);
  };

  const handleOpenEventDetail = (viewing: ViewingBooking) => {
    setSelectedViewing(viewing);
    setIsEventDetailOpen(true);
  };

  const handleOpenRequestModal = (
    propertyId?: string,
    slot?: { date?: string; time?: string },
  ) => {
    const list = activeProperties;
    setRequestForm({
      ...initialRequestForm,
      propertyId: propertyId || list[0]?.id || '',
      date: slot?.date || new Date().toISOString().slice(0, 10),
      time: slot?.time || '14:00',
    });
    setIsRequestModalOpen(true);
  };

  const handleRequestViewingSubmit = async () => {
    const property = activeProperties.find((p) => p.id === requestForm.propertyId);
    if (!property) {
      setFeedback({ type: 'error', message: 'Please select a property for the viewing.' });
      return;
    }
    if (!requestForm.date || !requestForm.time) {
      setFeedback({ type: 'error', message: 'Please provide a preferred date and time slot.' });
      return;
    }
    if (!requestForm.tenantEmail.includes('@')) {
      setFeedback({ type: 'error', message: 'Enter the applicant email so they receive this viewing.' });
      return;
    }

    const addressParts = property.address.split(',').map((part) => part.trim());
    const viewingDetails: ViewingBooking['viewingDetails'] = {
      date: requestForm.date,
      time: requestForm.time,
      preference: requestForm.preference,
      userDetails: {
        fullName: requestForm.tenantName || 'Prospective Tenant',
        email: requestForm.tenantEmail,
        phoneNumber: requestForm.tenantPhone,
      },
    };

    const propertyPayload: ViewingBooking['property'] = {
      street: addressParts[0] || property.address,
      town: addressParts[1],
      city: addressParts[2] || addressParts[1],
      postcode: addressParts[addressParts.length - 1],
      agent: {
        id: managerId || 'agent',
        name: managerName || userProfile?.name || 'Agent',
        email: managerEmail || userProfile?.email || '',
        phone: '',
        company: '',
      },
    };

    setIsProcessing(true);
    let emailedAddress = '';
    try {
      if (isAgentPersona) {
        const localBooking: ViewingBooking = {
          id: `demo-viewing-req-${Date.now()}`,
          userId: managerId || 'agent-demo',
          propertyId: property.id,
          agentId: managerId,
          agentEmail: managerEmail || null,
          property: propertyPayload,
          viewingDetails,
          status: 'confirmed',
          notes: requestForm.notes || undefined,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          confirmedAt: new Date().toISOString(),
        };
        rememberApplicant(localBooking.id, viewingDetails.userDetails, managerEmail || userProfile?.email);
        setBookings((prev) => [localBooking, ...prev]);
        setStats((prev) => ({
          ...prev,
          upcoming: prev.upcoming + 1,
          total: prev.total + 1,
        }));
      } else {
        if (!managerId) {
          throw new Error('Missing manager id');
        }
        const saveResult = await viewingService.saveViewingBooking(
          managerId,
          propertyPayload,
          viewingDetails,
          property.id,
          { agentId: managerId, landlordId: null },
        );
        if (!saveResult.success || !saveResult.bookingId) {
          throw new Error(saveResult.error || 'Failed to create viewing request');
        }
        await viewingService.updateViewingStatus(
          saveResult.bookingId,
          'confirmed',
          requestForm.notes || undefined,
          undefined,
          { viewingDetails },
        );
        if (requestForm.tenantEmail) {
          const applicantEmail = requestForm.tenantEmail.trim();
          const when = `${requestForm.date} at ${requestForm.time}`;
          const address = propertyStreet(property.address);
          const safe = (value: string) => value
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
          let emailSent = false;
          let emailErrorMsg = '';
          try {
            const inviteUrl = await viewingService.createTenantInviteLink(saveResult.bookingId);
            const emailResult = await emailService.sendEmail({
              to: applicantEmail,
              subject: `Your viewing is scheduled - ${address}`,
              html: renderProptiiEmail({
                title: 'Your viewing is scheduled',
                buttonLabel: inviteUrl ? 'Confirm, reschedule or cancel' : 'View My Viewings on Proptii',
                buttonHref: inviteUrl || `${(import.meta as any)?.env?.VITE_APP_URL || (typeof window !== 'undefined' && window.location.origin ? window.location.origin : 'https://proptii.co')}/dashboard/viewings`,
                bodyHtml: `
                  <p>Hi ${safe(requestForm.tenantName || 'there')},</p>
                  <p>${safe(managerName || 'Your landlord')} has scheduled a property viewing for you.</p>
                  <div class="details">
                    <p><strong>Property:</strong> ${safe(address)}</p>
                    <p><strong>When:</strong> ${safe(when)}</p>
                    <p><strong>Type:</strong> ${safe(requestForm.preference)}</p>
                  </div>
                  <p>${inviteUrl
                    ? 'Use the button below to confirm you can make it, ask for a different time, or cancel. No account is needed.'
                    : 'Sign in to Proptii to see it under Viewings.'}</p>
                `,
              }),
              formData: {
                property: propertyPayload,
                viewing: viewingDetails,
                manager: { name: managerName, email: managerEmail },
                user: { name: requestForm.tenantName, email: applicantEmail },
              },
              attachments: [],
              emailType: 'viewing-user',
            });
            emailSent = emailResult.success;
            if (emailSent) {
              emailedAddress = applicantEmail;
            } else if (emailResult.error) {
              emailErrorMsg = emailResult.error;
            }
          } catch (emailError: any) {
            console.error('Viewing email was not sent:', emailError);
            emailErrorMsg = emailError?.message || String(emailError);
          }
          if (!emailSent) {
            setFeedback({
              type: 'error',
              message: `Viewing scheduled, but the email to ${applicantEmail} did not send: ${emailErrorMsg || 'Unknown error'}`,
            });
            setIsRequestModalOpen(false);
            setRequestForm(initialRequestForm);
            switchTab('upcoming');
            return;
          }
        }
      }

      trackEvent('landlord_viewing_requested');
      setFeedback({
        type: 'success',
        message: emailedAddress
          ? `Viewing scheduled. An email was sent to ${emailedAddress}.`
          : 'Viewing request submitted and appointment confirmed.',
      });
      setIsRequestModalOpen(false);
      setRequestForm(initialRequestForm);
      switchTab('upcoming');
    } catch (err) {
      console.error('Failed to request viewing:', err);
      setFeedback({ type: 'error', message: 'Failed to submit viewing request. Please try again.' });
    } finally {
      setIsProcessing(false);
    }
  };

  const handleRescheduleSubmit = async () => {
    if (!selectedViewing) return;
    if (!rescheduleForm.date || !rescheduleForm.time) {
      setFeedback({ type: 'error', message: 'Please provide the new date and time.' });
      return;
    }

    setIsProcessing(true);
    try {
      const updatedDetails: ViewingBooking['viewingDetails'] = {
        ...selectedViewing.viewingDetails,
        date: rescheduleForm.date,
        time: rescheduleForm.time
      };

      const updated = await viewingService.updateViewingStatus(
        selectedViewing.id,
        'rescheduled',
        rescheduleForm.message ? `Reschedule requested: ${rescheduleForm.message}` : undefined,
        undefined,
        { viewingDetails: updatedDetails }
      );
      if (!updated.success) {
        setFeedback({ type: 'error', message: updated.error || 'Failed to reschedule viewing. Please try again.' });
        return;
      }

      setBookings((prev) => prev.map((item) => (
        item.id === selectedViewing.id
          ? { ...item, status: 'rescheduled', viewingDetails: updatedDetails }
          : item
      )));

      const tenantEmail = selectedViewing.viewingDetails?.userDetails?.email;
      if (tenantEmail) {
        const inviteUrl = await viewingService.createTenantInviteLink(selectedViewing.id);
        const emailResult = await emailService.sendEmail({
          to: tenantEmail,
          subject: `Viewing Rescheduled - ${selectedViewing.property.street}`,
          formData: {
            inviteUrl,
            property: selectedViewing.property,
            viewing: {
              ...updatedDetails,
              rescheduleMessage: rescheduleForm.message
            },
            manager: {
              name: managerName,
              email: managerEmail
            },
            user: {
              name: selectedViewing.viewingDetails?.userDetails?.fullName,
              email: tenantEmail
            }
          },
          attachments: [],
          emailType: 'viewing-reschedule'
        });
        if (!emailResult.success) {
          setFeedback({ type: 'error', message: `The viewing was rescheduled, but the email to the tenant did not send: ${emailResult.error || 'Unknown error'}` });
          setIsRescheduleModalOpen(false);
          setSelectedViewing(null);
          setRescheduleForm(initialRescheduleForm);
          return;
        }
      }

      trackEvent('landlord_viewing_rescheduled');
      setFeedback({ type: 'success', message: 'Reschedule request sent to tenant.' });
      setIsRescheduleModalOpen(false);
      setSelectedViewing(null);
      setRescheduleForm(initialRescheduleForm);
    } catch (err) {
      console.error('Failed to reschedule viewing:', err);
      setFeedback({ type: 'error', message: 'Failed to reschedule viewing. Please try again.' });
    } finally {
      setIsProcessing(false);
    }
  };

  const handleOpenCancel = (viewing: ViewingBooking) => {
    setSelectedViewing(viewing);
    setCancelMessage('');
    setIsCancelModalOpen(true);
  };

  const handleCancelSubmit = async () => {
    if (!selectedViewing) return;

    setIsProcessing(true);
    try {
      await viewingService.updateViewingStatus(
        selectedViewing.id,
        'cancelled',
        cancelMessage ? `Cancelled: ${cancelMessage}` : undefined,
        undefined
      );

      trackEvent('landlord_viewing_cancelled');
      const tenantEmail = selectedViewing.viewingDetails?.userDetails?.email;
      if (tenantEmail) {
        const emailResult = await emailService.sendEmail({
          to: tenantEmail,
          subject: `Viewing Cancelled - ${selectedViewing.property.street}`,
          formData: {
            property: selectedViewing.property,
            viewing: {
              ...selectedViewing.viewingDetails,
              cancelMessage
            },
            manager: {
              name: managerName,
              email: managerEmail
            },
            user: {
              name: selectedViewing.viewingDetails?.userDetails?.fullName,
              email: tenantEmail
            }
          },
          attachments: [],
          emailType: 'viewing-cancel'
        });
        if (!emailResult.success) {
          setFeedback({
            type: 'error',
            message: `Viewing cancelled, but email to tenant did not send: ${emailResult.error || 'Unknown error'}`
          });
          setIsCancelModalOpen(false);
          setSelectedViewing(null);
          setCancelMessage('');
          return;
        }
      }

      setFeedback({ type: 'success', message: 'Viewing cancelled and tenant notified.' });
      setIsCancelModalOpen(false);
      setSelectedViewing(null);
      setCancelMessage('');
    } catch (err) {
      console.error('Failed to cancel viewing:', err);
      setFeedback({ type: 'error', message: 'Failed to cancel viewing. Please try again.' });
    } finally {
      setIsProcessing(false);
    }
  };

  const handleToggleSelect = (viewingId: string) => {
    setSelectedViewings(prev => {
      const newSet = new Set(prev);
      if (newSet.has(viewingId)) {
        newSet.delete(viewingId);
      } else {
        newSet.add(viewingId);
      }
      return newSet;
    });
  };

  const handleSelectAll = (viewingsList: ViewingBooking[]) => {
    const allSelected = viewingsList.every(v => selectedViewings.has(v.id));
    if (allSelected) {
      // Deselect all in this list
      setSelectedViewings(prev => {
        const newSet = new Set(prev);
        viewingsList.forEach(v => newSet.delete(v.id));
        return newSet;
      });
    } else {
      // Select all in this list
      setSelectedViewings(prev => {
        const newSet = new Set(prev);
        viewingsList.forEach(v => newSet.add(v.id));
        return newSet;
      });
    }
  };

  const handleClearSelection = () => {
    setSelectedViewings(new Set());
  };

  const handleDeleteSelected = async () => {
    if (selectedViewings.size === 0) return;
    
    const confirmMessage = `Are you sure you want to delete ${selectedViewings.size} viewing(s)? This action cannot be undone.`;
    if (!window.confirm(confirmMessage)) return;

    setIsDeleting(true);
    try {
      const selectedIds = Array.from(selectedViewings);
      const deletePromises = selectedIds.map(async (itemId) => {
        // Check if it's a request or a booking
        const isRequest = requests.some(r => r.id === itemId);
        
        if (isRequest) {
          // Delete as a request
          return bookViewingRequestService.deleteRequest(itemId).catch(err => {
            console.error(`Error deleting request ${itemId}:`, err);
            return { success: false, error: err };
          });
        } else {
          // Delete as a booking
          return viewingService.deleteViewingBooking(itemId).catch(err => {
            console.error(`Error deleting viewing ${itemId}:`, err);
            return { success: false, error: err };
          });
        }
      });

      const results = await Promise.all(deletePromises);
      const removedIds = new Set(selectedIds.filter((id, index) => results[index]?.success));
      if (removedIds.size > 0) {
        setBookings((prev) => prev.filter((item) => !removedIds.has(item.id)));
        setRequests((prev) => prev.filter((item) => !removedIds.has(item.id)));
      }
      const failed = results.filter(r => !r.success);
      
      if (failed.length > 0) {
        setFeedback({ 
          type: 'error', 
          message: `Failed to delete ${failed.length} viewing(s). Please try again.` 
        });
      } else {
        setFeedback({ 
          type: 'success', 
          message: `Successfully deleted ${selectedViewings.size} viewing(s).` 
        });
      }
      
      // Clear selection
      setSelectedViewings(new Set());
    } catch (err) {
      console.error('Error deleting viewings:', err);
      setFeedback({ type: 'error', message: 'Failed to delete viewings. Please try again.' });
    } finally {
      setIsDeleting(false);
    }
  };

  // Show 4 summary cards + empty state for unauthenticated users
  if (!isAuthenticatedUser) {
    return <LandlordPageEmptyShell page="viewings" variant="guest" />;
  }

  if (loading) {
    return (
      <div className="ll-vw">
        <div className="ll-vw-loading">
          <div className="ll-vw-loading-inner">
            <div className="ll-vw-spinner" />
            <p style={{ color: '#64748b', fontSize: 13, margin: 0 }}>Loading viewings...</p>
          </div>
        </div>
      </div>
    );
  }

  if (error) {
    // If error is about authentication, keep users inside the unauthenticated empty state
    if (error.includes('Unable to determine your email') || error.includes('sign in') || error.includes('sign-in')) {
      return <LandlordPageEmptyShell page="viewings" variant="guest" />;
    }

    // For other errors, show the standard error message
    return (
      <div className="ll-vw">
        <div className="ll-vw-error">
          <h2>Unable to load viewings</h2>
          <p>{error}</p>
          <button type="button" className="ll-vw-btn-cta" onClick={() => window.location.reload()}>
            Retry
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="ll-vw">
      <header className="ll-vw-header">
        <div className="ll-vw-inner ll-vw-header-inner">
          <div className="ll-vw-header-copy">
            <h1>Viewings</h1>
            <p>Manage incoming requests, schedule property viewings, and keep tenants informed.</p>
          </div>

          <div className="ll-vw-header-actions">
            <button
              type="button"
              className={`ll-vw-header-icon hidden lg:inline-flex${isRefreshing ? ' refreshing' : ''}`}
              title="Refresh Portfolio Data"
              onClick={handleHeaderRefresh}
            >
              <RefreshCw size={16} />
            </button>
            <button
              type="button"
              className="ll-vw-header-icon hidden lg:inline-flex"
              title="Settings"
              onClick={onViewSettings}
            >
              <Settings size={18} />
            </button>
            <button
              type="button"
              className="ll-vw-header-icon hidden lg:inline-flex"
              title="Notifications"
              onClick={onViewNotifications}
            >
              <Bell size={18} />
              <span className="ll-vw-header-dot" />
            </button>
            <button
              type="button"
              className="ll-vw-btn-insights hidden lg:inline-flex"
              onClick={() => setIsInsightsModalOpen(true)}
            >
              <span className="ll-vw-insights-icon">
                <Sparkles size={12} />
              </span>
              <span className="hide-sm">Portfolio Insights</span>
            </button>
            <button
              type="button"
              className="ll-vw-btn-cta"
              onClick={() => handleOpenRequestModal()}
              disabled={activeProperties.length === 0}
            >
              <Eye size={16} />
              Request Viewing
            </button>
          </div>
        </div>
      </header>

      <div className="ll-vw-inner ll-vw-body">
      {feedback && (
        <div
          className={`ll-vw-feedback ${
            feedback.type === 'success' ? 'is-success' : 'is-error'
          }`}
        >
          {feedback.message}
        </div>
      )}

      <div className="ll-vw-kpi-grid">
        {summaryCards.map((card) => (
          <button
            key={card.title}
            type="button"
            className={`ll-vw-kpi${activeTab === card.key ? ' is-active' : ''}`}
            onClick={() => switchTab(card.key)}
          >
            <div className="ll-vw-kpi-top">
              <span className="ll-vw-kpi-label">{card.title}</span>
              <span className={`ll-vw-kpi-icon ${card.tone}`}>{card.icon}</span>
            </div>
            <div className="ll-vw-kpi-value">{card.value}</div>
            <div className="ll-vw-kpi-hint">{card.hint}</div>
          </button>
        ))}
      </div>

      {selectedViewings.size > 0 && (
        <div className="ll-vw-bulk">
          <div className="ll-vw-bulk-left">
            {selectedViewings.size} viewing{selectedViewings.size !== 1 ? 's' : ''} selected
          </div>
          <div className="ll-vw-bulk-actions">
            <button
              type="button"
              className="ll-vw-ghost-btn"
              onClick={handleClearSelection}
              disabled={isDeleting}
            >
              Clear Selection
            </button>
            <button
              type="button"
              className="ll-vw-danger-btn"
              onClick={handleDeleteSelected}
              disabled={isDeleting}
            >
              {isDeleting ? (
                <>
                  <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                  <span className="hidden sm:inline">Deleting...</span>
                </>
              ) : (
                <>
                  <Trash2 className="w-4 h-4" />
                  <span className="hidden sm:inline">Delete Selected</span>
                  <span className="sm:hidden">Delete</span>
                </>
              )}
            </button>
          </div>
        </div>
      )}

      <div>
        <div className="mb-5 flex flex-col gap-4">
          <div className="ll-vw-tabs">
            <div className="ll-vw-tabs-row" role="tablist" aria-label="Viewing sections">
              <button
                type="button"
                data-tab="requests"
                role="tab"
                aria-selected={activeTab === 'requests'}
                onClick={() => switchTab('requests')}
                className={`ll-vw-tab${activeTab === 'requests' ? ' is-active' : ''}`}
              >
                <span>Pending Requests</span>
                <span className="ll-vw-tab-count">{incomingRequests.length + pendingViewings.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'upcoming'}
                onClick={() => switchTab('upcoming')}
                className={`ll-vw-tab${activeTab === 'upcoming' ? ' is-active' : ''}`}
              >
                <span>Upcoming</span>
                <span className="ll-vw-tab-count">{upcomingViewings.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'completed'}
                onClick={() => switchTab('completed')}
                className={`ll-vw-tab${activeTab === 'completed' ? ' is-active' : ''}`}
              >
                <span>Past/Completed</span>
                <span className="ll-vw-tab-count">{completedViewings.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeTab === 'calendar'}
                onClick={() => switchTab('calendar')}
                className={`ll-vw-tab${activeTab === 'calendar' ? ' is-active' : ''}`}
              >
                <span>Calendar View</span>
                <span className="ll-vw-tab-count">{calendarWeekEvents.length}</span>
              </button>
            </div>
          </div>

          <div className="ll-vw-toolbar">
            <div className="ll-vw-search">
              <Search size={16} />
              <input
                type="search"
                placeholder="Search by applicant, property, or time..."
                value={filterQuery}
                onChange={(e) => setFilterQuery(e.target.value)}
                aria-label="Search viewings"
              />
            </div>
            <div className="ll-vw-toolbar-right">
              <div className="ll-vw-filter-wrap">
                <select
                  className="ll-vw-select"
                  value={filterType}
                  onChange={(e) => setFilterType(e.target.value as 'all' | 'name' | 'email' | 'date' | 'status')}
                  aria-label="Filter field"
                >
                  <option value="all">All Fields</option>
                  <option value="name">Name</option>
                  <option value="email">Email</option>
                  <option value="date">Date</option>
                  <option value="status">Status</option>
                </select>
                <Filter size={14} />
              </div>
              {activeTab !== 'calendar' && (
                <div className="ll-vw-display" role="group" aria-label="Display style">
                  <button
                    type="button"
                    className={`ll-vw-display-btn${activeDisplayStyle === 'grid' ? ' is-active' : ''}`}
                    onClick={() => changeDisplayStyle('grid')}
                    aria-pressed={activeDisplayStyle === 'grid'}
                    aria-label="Grid view"
                  >
                    <LayoutGrid size={14} />
                    <span className="hide-sm">Grid</span>
                  </button>
                  <button
                    type="button"
                    className={`ll-vw-display-btn${activeDisplayStyle === 'table' ? ' is-active' : ''}`}
                    onClick={() => changeDisplayStyle('table')}
                    aria-pressed={activeDisplayStyle === 'table'}
                    aria-label="Table view"
                  >
                    <List size={14} />
                    <span className="hide-sm">Table</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        </div>

        {activeTab === 'requests' && (
          <div className="ll-vw-panel">
            {allRequestsCount === 0 ? (
              <div className="ll-vw-empty">
                <div className="ll-vw-empty-icon">
                  <Mail size={24} />
                </div>
                <h3>No pending requests</h3>
                <p>New viewing requests will appear here for approval.</p>
              </div>
            ) : (
              <>
                {/* Desktop Table View */}
                {showAsTable && (
                  <div className="ll-vw-table-scroll"><div className="ll-vw-table-inner">
                    {/* Table Header */}
                    <div className="px-6 py-4 border-b border-gray-200 bg-gray-50">
                      <div className="grid grid-cols-12 gap-4 text-sm font-semibold text-gray-700">
                        <div className="col-span-1">Select</div>
                        <div className="col-span-2">Property</div>
                        <div className="col-span-2">Date & Time</div>
                        <div className="col-span-1">Status</div>
                        <div className="col-span-2">Tenant Name</div>
                        <div className="col-span-2">Tenant Email</div>
                        <div className="col-span-2 text-center whitespace-nowrap">Actions</div>
                      </div>
                    </div>

                    {/* Table Body */}
                    <div className="divide-y divide-gray-100">
                  {/* Unscheduled Requests */}
                  {paginatedRequests.requests.map((request) => (
                    <div key={request.id} className="px-6 py-4 hover:bg-gray-50 transition-colors">
                      <div className="grid grid-cols-12 gap-4 items-center">
                        {/* Checkbox */}
                        <div className="col-span-1">
                          <button
                            onClick={() => handleToggleSelect(request.id)}
                            className="flex items-center justify-center"
                            title={selectedViewings.has(request.id) ? 'Deselect' : 'Select'}
                          >
                            {selectedViewings.has(request.id) ? (
                              <CheckSquare className="w-5 h-5 text-orange-500" />
                            ) : (
                              <Square className="w-5 h-5 text-gray-400 border-2 border-gray-400 rounded" />
                            )}
                          </button>
                        </div>
                        {/* Property */}
                        <div className="col-span-2">
                          <h3 className="text-sm font-semibold text-gray-900 truncate">
                            {request.property.street}
                          </h3>
                          <p className="text-xs text-gray-500 truncate">
                            {request.property.town}, {request.property.city}
                          </p>
                        </div>

                        {/* Date & Time */}
                        <div className="col-span-2">
                          <span className="text-xs text-gray-500 italic">Not scheduled yet</span>
                        </div>

                        {/* Status */}
                        <div className="col-span-1">
                          <span className="inline-block px-2 py-1 rounded-full text-xs font-medium whitespace-nowrap bg-blue-100 text-blue-700">
                            New Request
                          </span>
                        </div>

                        {/* Tenant Name */}
                        <div className="col-span-2">
                          <span className="text-sm text-gray-500 italic">Not provided</span>
                        </div>

                        {/* Tenant Email */}
                        <div className="col-span-2">
                          <span className="text-sm text-gray-500 italic">Not provided</span>
                        </div>

                        {/* Actions */}
                        <div className="col-span-2 flex items-center justify-center">
                          <RowActionsMenu
                            actions={[
                              { label: 'Schedule', icon: Send, onSelect: () => handleScheduleRequest(request), tone: 'accent' },
                              { label: 'Decline', icon: X, onSelect: () => handleDeclineRequest(request), tone: 'neutral' },
                            ]}
                          />
                        </div>
                      </div>
                    </div>
                  ))}

                  {/* Pending Viewings (Scheduled but not confirmed) */}
                  {paginatedRequests.pendingViewings.map((viewing) => (
                    <div key={viewing.id} className="px-6 py-4 hover:bg-gray-50 transition-colors">
                      <div className="grid grid-cols-12 gap-4 items-center">
                        {/* Checkbox */}
                        <div className="col-span-1">
                          <button
                            onClick={() => handleToggleSelect(viewing.id)}
                            className="flex items-center justify-center"
                            title={selectedViewings.has(viewing.id) ? 'Deselect' : 'Select'}
                          >
                            {selectedViewings.has(viewing.id) ? (
                              <CheckSquare className="w-5 h-5 text-orange-500" />
                            ) : (
                              <Square className="w-5 h-5 text-gray-400 border-2 border-gray-400 rounded" />
                            )}
                          </button>
                        </div>
                        {/* Property */}
                        <div className="col-span-2">
                          <button
                            type="button"
                            className="text-left w-full"
                            onClick={() => handleOpenEventDetail(viewing)}
                          >
                            <h3 className="text-sm font-semibold text-gray-900 truncate hover:text-[#136C9E]">
                              {viewing.property.street}
                            </h3>
                            <p className="text-xs text-gray-500 truncate">
                              {viewing.property.town}, {viewing.property.city}
                            </p>
                          </button>
                        </div>

                        {/* Date & Time */}
                        <div className="col-span-2">
                          <div className="flex items-center text-xs text-gray-600 mb-1">
                            <Calendar className="w-3 h-3 mr-1 flex-shrink-0" />
                            <span className="truncate">{formatDate(viewing.viewingDetails?.date || '')}</span>
                          </div>
                          <div className="flex items-center text-xs text-gray-600">
                            <Clock className="w-3 h-3 mr-1 flex-shrink-0" />
                            <span>{formatTime(viewing.viewingDetails?.time || '')}</span>
                          </div>
                        </div>

                        {/* Status */}
                        <div className="col-span-1">
                          <span className="inline-block px-2 py-1 rounded-full text-xs font-medium whitespace-nowrap bg-orange-100 text-orange-700">
                            Pending
                          </span>
                        </div>

                        {/* Tenant Name */}
                        <div className="col-span-2">
                          <div className="flex items-center text-sm text-gray-900">
                            <User className="w-4 h-4 mr-2 flex-shrink-0 text-gray-400" />
                            <span className="truncate">
                              {viewing.viewingDetails?.userDetails?.fullName || 'Not provided'}
                            </span>
                          </div>
                        </div>

                        {/* Tenant Email */}
                        <div className="col-span-2">
                          <div className="flex items-center text-sm text-gray-600">
                            <Mail className="w-4 h-4 mr-2 flex-shrink-0 text-gray-400" />
                            <span className="truncate">
                              {viewing.viewingDetails?.userDetails?.email || 'Not provided'}
                            </span>
                          </div>
                        </div>

                        {/* Actions */}
                        <div className="col-span-2 flex items-center justify-center">
                          <RowActionsMenu
                            actions={[
                              { label: 'Confirm', icon: CheckCircle, onSelect: () => handleConfirmViewing(viewing), disabled: isProcessing, tone: 'success' },
                              { label: 'Reschedule', icon: Send, onSelect: () => handleOpenReschedule(viewing), disabled: isProcessing, tone: 'accent' },
                              { label: 'Cancel viewing', icon: X, onSelect: () => handleOpenCancel(viewing), disabled: isProcessing, tone: 'danger' },
                            ]}
                          />
                        </div>
                      </div>
                    </div>
                  ))}
                    </div>
                  </div></div>
                )}

                {/* Mobile Card View */}
                {!showAsTable && (
                  <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 p-4">
                    {/* Unscheduled Requests */}
                    {paginatedRequests.requests.map((request) => (
                      <div 
                        key={request.id} 
                        className={`bg-white border rounded-lg p-4 flex flex-col ${selectedViewings.has(request.id) ? 'border-orange-500 bg-orange-50/50' : 'border-gray-200'}`}
                      >
                        <div className="flex items-start justify-between mb-3">
                          <div className="flex items-start gap-3 flex-1 min-w-0">
                            <button
                              onClick={() => handleToggleSelect(request.id)}
                              className="mt-1 flex-shrink-0"
                            >
                              {selectedViewings.has(request.id) ? (
                                <CheckSquare className="w-5 h-5 text-orange-500" />
                              ) : (
                                <Square className="w-5 h-5 text-gray-400 border-2 border-gray-400 rounded" />
                              )}
                            </button>
                            <div className="flex-1 min-w-0">
                              <h3 className="text-sm font-semibold text-gray-900 mb-1">
                                {request.property.street}
                              </h3>
                              <p className="text-xs text-gray-500 mb-2">
                                {request.property.town}, {request.property.city}
                              </p>
                              <span className="inline-block px-2 py-1 rounded-full text-xs font-medium bg-blue-100 text-blue-700">
                                New Request
                              </span>
                            </div>
                          </div>
                        </div>

                        <div className="space-y-2 mb-3 text-sm">
                          <div>
                            <span className="text-muted-foreground">Date & Time:</span>
                            <p className="text-gray-500 italic">Not scheduled yet</p>
                          </div>
                          <div>
                            <span className="text-muted-foreground">Tenant:</span>
                            <p className="text-gray-500 italic">Not provided</p>
                          </div>
                        </div>

                        <div className="mt-auto flex items-center gap-2 pt-3 border-t">
                          <button
                            className="flex-1 inline-flex items-center justify-center px-3 py-2 rounded-lg bg-blue-600 text-white text-sm font-medium hover:bg-blue-700 transition"
                            onClick={() => handleScheduleRequest(request)}
                          >
                            <Send className="w-4 h-4 mr-2" />
                            Schedule
                          </button>
                          <button
                            className="inline-flex items-center justify-center px-3 py-2 rounded-lg border border-gray-300 text-sm font-medium text-gray-700 hover:bg-gray-50 transition"
                            onClick={() => handleDeclineRequest(request)}
                          >
                            <X className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    ))}

                    {/* Pending Viewings */}
                    {paginatedRequests.pendingViewings.map((viewing) => (
                      <div 
                        key={viewing.id} 
                        className={`bg-white border rounded-lg p-4 flex flex-col ${selectedViewings.has(viewing.id) ? 'border-orange-500 bg-orange-50/50' : 'border-gray-200'}`}
                      >
                        <div className="flex items-start justify-between mb-3">
                          <div className="flex items-start gap-3 flex-1 min-w-0">
                            <button
                              onClick={() => handleToggleSelect(viewing.id)}
                              className="mt-1 flex-shrink-0"
                            >
                              {selectedViewings.has(viewing.id) ? (
                                <CheckSquare className="w-5 h-5 text-orange-500" />
                              ) : (
                                <Square className="w-5 h-5 text-gray-400 border-2 border-gray-400 rounded" />
                              )}
                            </button>
                            <div className="flex-1 min-w-0">
                              <button
                                type="button"
                                className="text-left w-full"
                                onClick={() => handleOpenEventDetail(viewing)}
                              >
                                <h3 className="text-sm font-semibold text-gray-900 mb-1 hover:text-[#136C9E]">
                                  {viewing.property.street}
                                </h3>
                                <p className="text-xs text-gray-500 mb-2">
                                  {viewing.property.town}, {viewing.property.city}
                                </p>
                              </button>
                              <span className="inline-block px-2 py-1 rounded-full text-xs font-medium bg-orange-100 text-orange-700">
                                Pending
                              </span>
                            </div>
                          </div>
                        </div>

                        <div className="space-y-2 mb-3 text-sm">
                          <div>
                            <span className="text-muted-foreground">Date & Time:</span>
                            <div className="flex items-center gap-1 mt-0.5">
                              <Calendar className="h-3 w-3 text-muted-foreground" />
                              <p className="font-medium">{formatDate(viewing.viewingDetails?.date || '')}</p>
                            </div>
                            <div className="flex items-center gap-1 mt-0.5">
                              <Clock className="h-3 w-3 text-muted-foreground" />
                              <p className="font-medium">{formatTime(viewing.viewingDetails?.time || '')}</p>
                            </div>
                          </div>
                          <div>
                            <span className="text-muted-foreground">Tenant:</span>
                            <div className="flex items-center gap-1 mt-0.5">
                              <User className="h-3 w-3 text-muted-foreground" />
                              <p className="font-medium">{viewing.viewingDetails?.userDetails?.fullName || 'Not provided'}</p>
                            </div>
                            <div className="flex items-center gap-1 mt-0.5">
                              <Mail className="h-3 w-3 text-muted-foreground" />
                              <p className="text-sm text-gray-600 truncate">{viewing.viewingDetails?.userDetails?.email || 'Not provided'}</p>
                            </div>
                          </div>
                        </div>

                        <div className="mt-auto flex items-center gap-2 pt-3 border-t">
                          <button
                            className="flex-1 inline-flex items-center justify-center px-3 py-2 rounded-lg bg-green-600 text-white text-sm font-medium hover:bg-green-700 transition disabled:opacity-50"
                            onClick={() => handleConfirmViewing(viewing)}
                            disabled={isProcessing}
                          >
                            <CheckCircle className="w-4 h-4 mr-2" />
                            Confirm
                          </button>
                          <button
                            className="inline-flex items-center justify-center px-3 py-2 rounded-lg border border-[#136C9E]/40 text-sm font-medium text-[#136C9E] hover:bg-[#136C9E]/10 transition disabled:opacity-50"
                            onClick={() => handleOpenReschedule(viewing)}
                            disabled={isProcessing}
                          >
                            <Send className="w-4 h-4" />
                          </button>
                          <button
                            className="inline-flex items-center justify-center px-3 py-2 rounded-lg border border-red-300 text-sm font-medium text-red-600 hover:bg-red-50 transition disabled:opacity-50"
                            onClick={() => handleOpenCancel(viewing)}
                            disabled={isProcessing}
                          >
                            <X className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
            
            {/* Pagination Controls for Requests Tab */}
            <PaginationControls
              currentPage={currentRequestsPage}
              totalPages={totalRequestsPages}
              onPageChange={setCurrentRequestsPage}
              startIndex={requestsStartIndex}
              endIndex={requestsEndIndex}
              totalItems={allRequestsCount}
              itemName="requests"
            />
          </div>
        )}

        {activeTab === 'upcoming' && (
          <div className="ll-vw-panel">
            {filteredUpcomingViewings.length === 0 ? (
              <div className="ll-vw-empty">
                <div className="ll-vw-empty-icon">
                  <Calendar size={24} />
                </div>
                <h3>
                  {filterQuery ? 'No matching viewings' : 'No scheduled viewings'}
                </h3>
                <p>
                  {filterQuery
                    ? 'Try adjusting your search filters'
                    : 'Scheduled viewings will appear here once you confirm requests.'}
                </p>
                {!filterQuery && activeProperties.length > 0 && (
                  <button
                    type="button"
                    className="ll-vw-btn-cta"
                    style={{ marginTop: 12 }}
                    onClick={() => handleOpenRequestModal()}
                  >
                    <Eye size={16} />
                    Request Viewing
                  </button>
                )}
              </div>
            ) : (
              <>
                {/* Desktop Table View */}
                {showAsTable && (
                  <div className="ll-vw-table-scroll"><div className="ll-vw-table-inner">
                    {/* Table Header */}
                    <div className="px-6 py-4 border-b border-gray-200 bg-gray-50">
                      <div className="grid grid-cols-12 gap-4 text-sm font-semibold text-gray-700">
                        <div className="col-span-1">Select</div>
                        <div className="col-span-2">Property</div>
                        <div className="col-span-2">Date & Time</div>
                        <div className="col-span-1">Status</div>
                        <div className="col-span-2">Tenant Name</div>
                        <div className="col-span-2">Tenant Email</div>
                        <div className="col-span-2 text-center whitespace-nowrap">Actions</div>
                      </div>
                    </div>

                    {/* Table Body */}
                    <div className="divide-y divide-gray-100">
                  {paginatedUpcomingViewings.map((viewing) => (
                    <div key={viewing.id} className="px-6 py-4 hover:bg-gray-50 transition-colors">
                      <div className="grid grid-cols-12 gap-4 items-center">
                        {/* Checkbox */}
                        <div className="col-span-1">
                          <button
                            onClick={() => handleToggleSelect(viewing.id)}
                            className="flex items-center justify-center"
                            title={selectedViewings.has(viewing.id) ? 'Deselect' : 'Select'}
                          >
                            {selectedViewings.has(viewing.id) ? (
                              <CheckSquare className="w-5 h-5 text-orange-500" />
                            ) : (
                              <Square className="w-5 h-5 text-gray-400 border-2 border-gray-400 rounded" />
                            )}
                          </button>
                        </div>
                        {/* Property */}
                        <div className="col-span-2">
                          <button
                            type="button"
                            className="text-left w-full"
                            onClick={() => handleOpenEventDetail(viewing)}
                          >
                            <h3 className="text-sm font-semibold text-gray-900 truncate hover:text-[#136C9E]">
                              {viewing.property.street}
                            </h3>
                            <p className="text-xs text-gray-500 truncate">
                              {viewing.property.town}, {viewing.property.city}
                            </p>
                          </button>
                        </div>

                        {/* Date & Time */}
                        <div className="col-span-2">
                          <div className="flex items-center text-xs text-gray-600 mb-1">
                            <Calendar className="w-3 h-3 mr-1 flex-shrink-0" />
                            <span className="truncate">{formatDate(viewing.viewingDetails?.date || '')}</span>
                          </div>
                          <div className="flex items-center text-xs text-gray-600">
                            <Clock className="w-3 h-3 mr-1 flex-shrink-0" />
                            <span>{formatTime(viewing.viewingDetails?.time || '')}</span>
                          </div>
                        </div>

                        {/* Status */}
                        <div className="col-span-1">
                          <span
                            className={`inline-block px-2 py-1 rounded-full text-xs font-medium whitespace-nowrap ${
                              viewing.status === 'confirmed'
                                ? 'bg-green-100 text-green-700'
                                : viewing.status === 'rescheduled'
                                ? 'bg-yellow-100 text-yellow-700'
                                : 'bg-orange-100 text-orange-700'
                            }`}
                          >
                            {viewing.status.charAt(0).toUpperCase() + viewing.status.slice(1)}
                          </span>
                        </div>

                        {/* Tenant Name */}
                        <div className="col-span-2">
                          <div className="flex items-center text-sm text-gray-900">
                            <User className="w-4 h-4 mr-2 flex-shrink-0 text-gray-400" />
                            <span className="truncate">
                              {viewing.viewingDetails?.userDetails?.fullName || 'Not provided'}
                            </span>
                          </div>
                        </div>

                        {/* Tenant Email */}
                        <div className="col-span-2">
                          <div className="flex items-center text-sm text-gray-600">
                            <Mail className="w-4 h-4 mr-2 flex-shrink-0 text-gray-400" />
                            <span className="truncate">
                              {viewing.viewingDetails?.userDetails?.email || 'Not provided'}
                            </span>
                          </div>
                        </div>

                        {/* Actions */}
                        <div className="col-span-2 flex items-center justify-center">
                          <RowActionsMenu
                            actions={[
                              ...(viewing.status !== 'confirmed'
                                ? [{ label: 'Confirm', icon: CheckCircle, onSelect: () => handleConfirmViewing(viewing), disabled: isProcessing, tone: 'success' as const }]
                                : []),
                              { label: 'Reschedule', icon: Send, onSelect: () => handleOpenReschedule(viewing), disabled: isProcessing, tone: 'accent' as const },
                              { label: 'Cancel viewing', icon: X, onSelect: () => handleOpenCancel(viewing), disabled: isProcessing, tone: 'danger' as const },
                            ]}
                          />
                        </div>
                      </div>
                    </div>
                  ))}
                    </div>
                  </div></div>
                )}

                {/* Mobile Card View */}
                {!showAsTable && (
                  <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 p-4">
                    {paginatedUpcomingViewings.map((viewing) => (
                      <div 
                        key={viewing.id} 
                        className={`bg-white border rounded-lg p-4 flex flex-col ${selectedViewings.has(viewing.id) ? 'border-orange-500 bg-orange-50/50' : 'border-gray-200'}`}
                      >
                        <div className="flex items-start justify-between mb-3">
                          <div className="flex items-start gap-3 flex-1 min-w-0">
                            <button
                              onClick={() => handleToggleSelect(viewing.id)}
                              className="mt-1 flex-shrink-0"
                            >
                              {selectedViewings.has(viewing.id) ? (
                                <CheckSquare className="w-5 h-5 text-orange-500" />
                              ) : (
                                <Square className="w-5 h-5 text-gray-400 border-2 border-gray-400 rounded" />
                              )}
                            </button>
                            <div className="flex-1 min-w-0">
                              <button
                                type="button"
                                className="text-left w-full"
                                onClick={() => handleOpenEventDetail(viewing)}
                              >
                                <h3 className="text-sm font-semibold text-gray-900 mb-1 hover:text-[#136C9E]">
                                  {viewing.property.street}
                                </h3>
                                <p className="text-xs text-gray-500 mb-2">
                                  {viewing.property.town}, {viewing.property.city}
                                </p>
                              </button>
                              <span
                                className={`inline-block px-2 py-1 rounded-full text-xs font-medium ${
                                  viewing.status === 'confirmed'
                                    ? 'bg-green-100 text-green-700'
                                    : viewing.status === 'rescheduled'
                                    ? 'bg-yellow-100 text-yellow-700'
                                    : 'bg-orange-100 text-orange-700'
                                }`}
                              >
                                {viewing.status.charAt(0).toUpperCase() + viewing.status.slice(1)}
                              </span>
                            </div>
                          </div>
                        </div>

                        <div className="space-y-2 mb-3 text-sm">
                          <div>
                            <span className="text-muted-foreground">Date & Time:</span>
                            <div className="flex items-center gap-1 mt-0.5">
                              <Calendar className="h-3 w-3 text-muted-foreground" />
                              <p className="font-medium">{formatDate(viewing.viewingDetails?.date || '')}</p>
                            </div>
                            <div className="flex items-center gap-1 mt-0.5">
                              <Clock className="h-3 w-3 text-muted-foreground" />
                              <p className="font-medium">{formatTime(viewing.viewingDetails?.time || '')}</p>
                            </div>
                          </div>
                          <div>
                            <span className="text-muted-foreground">Tenant:</span>
                            <div className="flex items-center gap-1 mt-0.5">
                              <User className="h-3 w-3 text-muted-foreground" />
                              <p className="font-medium">{viewing.viewingDetails?.userDetails?.fullName || 'Not provided'}</p>
                            </div>
                            <div className="flex items-center gap-1 mt-0.5">
                              <Mail className="h-3 w-3 text-muted-foreground" />
                              <p className="text-sm text-gray-600 truncate">{viewing.viewingDetails?.userDetails?.email || 'Not provided'}</p>
                            </div>
                          </div>
                        </div>

                        <div className="mt-auto flex items-center gap-2 pt-3 border-t">
                          {viewing.status !== 'confirmed' && (
                            <button
                              className="flex-1 inline-flex items-center justify-center px-3 py-2 rounded-lg bg-green-600 text-white text-sm font-medium hover:bg-green-700 transition disabled:opacity-50"
                              onClick={() => handleConfirmViewing(viewing)}
                              disabled={isProcessing}
                            >
                              <CheckCircle className="w-4 h-4 mr-2" />
                              Confirm
                            </button>
                          )}
                          <button
                            className="inline-flex items-center justify-center px-3 py-2 rounded-lg border border-[#136C9E]/40 text-sm font-medium text-[#136C9E] hover:bg-[#136C9E]/10 transition disabled:opacity-50"
                            onClick={() => handleOpenReschedule(viewing)}
                            disabled={isProcessing}
                          >
                            <Send className="w-4 h-4" />
                          </button>
                          <button
                            className="inline-flex items-center justify-center px-3 py-2 rounded-lg border border-red-300 text-sm font-medium text-red-600 hover:bg-red-50 transition disabled:opacity-50"
                            onClick={() => handleOpenCancel(viewing)}
                            disabled={isProcessing}
                          >
                            <X className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
            
            {/* Pagination Controls for Upcoming Tab */}
            <PaginationControls
              currentPage={currentUpcomingPage}
              totalPages={totalUpcomingPages}
              onPageChange={setCurrentUpcomingPage}
              startIndex={upcomingStartIndex}
              endIndex={upcomingEndIndex}
              totalItems={filteredUpcomingViewings.length}
              itemName="viewings"
            />
          </div>
        )}

        {activeTab === 'completed' && (
          <div className="ll-vw-panel">
            {filteredCompletedViewings.length === 0 ? (
              <div className="ll-vw-empty">
                <div className="ll-vw-empty-icon">
                  <CheckCircle size={24} />
                </div>
                <h3>
                  {filterQuery ? 'No matching viewings' : 'No completed viewings'}
                </h3>
                <p>
                  {filterQuery ? 'Try adjusting your search filters' : 'Completed viewings will appear here once viewings are finished.'}
                </p>
              </div>
            ) : (
              <>
                {/* Desktop Table View */}
                {showAsTable && (
                  <div className="ll-vw-table-scroll"><div className="ll-vw-table-inner">
                    {/* Table Header */}
                    <div className="px-6 py-4 border-b border-gray-200 bg-gray-50">
                      <div className="grid grid-cols-12 gap-4 text-sm font-semibold text-gray-700">
                        <div className="col-span-1">Select</div>
                        <div className="col-span-2">Property</div>
                        <div className="col-span-2">Date & Time</div>
                        <div className="col-span-1">Status</div>
                        <div className="col-span-2">Tenant Name</div>
                        <div className="col-span-2">Tenant Email</div>
                        <div className="col-span-2">Notes</div>
                      </div>
                    </div>

                    {/* Table Body */}
                    <div className="divide-y divide-gray-100">
                  {paginatedCompletedViewings.map((viewing) => (
                    <div key={viewing.id} className="px-6 py-4 hover:bg-gray-50 transition-colors">
                      <div className="grid grid-cols-12 gap-4 items-center">
                        {/* Checkbox */}
                        <div className="col-span-1">
                          <button
                            onClick={() => handleToggleSelect(viewing.id)}
                            className="flex items-center justify-center"
                            title={selectedViewings.has(viewing.id) ? 'Deselect' : 'Select'}
                          >
                            {selectedViewings.has(viewing.id) ? (
                              <CheckSquare className="w-5 h-5 text-orange-500" />
                            ) : (
                              <Square className="w-5 h-5 text-gray-400 border-2 border-gray-400 rounded" />
                            )}
                          </button>
                        </div>
                        {/* Property */}
                        <div className="col-span-2">
                          <button
                            type="button"
                            className="text-left w-full"
                            onClick={() => handleOpenEventDetail(viewing)}
                          >
                            <h3 className="text-sm font-semibold text-gray-900 truncate hover:text-[#136C9E]">
                              {viewing.property.street}
                            </h3>
                            <p className="text-xs text-gray-500 truncate">
                              {viewing.property.town}, {viewing.property.city}
                            </p>
                          </button>
                        </div>

                        {/* Date & Time */}
                        <div className="col-span-2">
                          <div className="flex items-center text-xs text-gray-600 mb-1">
                            <Calendar className="w-3 h-3 mr-1 flex-shrink-0" />
                            <span className="truncate">{formatDate(viewing.viewingDetails?.date || '')}</span>
                          </div>
                          <div className="flex items-center text-xs text-gray-600">
                            <Clock className="w-3 h-3 mr-1 flex-shrink-0" />
                            <span>{formatTime(viewing.viewingDetails?.time || '')}</span>
                          </div>
                        </div>

                        {/* Status */}
                        <div className="col-span-1">
                          <span className="inline-block px-2 py-1 rounded-full text-xs font-medium whitespace-nowrap bg-green-100 text-green-700">
                            Completed
                          </span>
                        </div>

                        {/* Tenant Name */}
                        <div className="col-span-2">
                          <div className="flex items-center text-sm text-gray-900">
                            <User className="w-4 h-4 mr-2 flex-shrink-0 text-gray-400" />
                            <span className="truncate">
                              {viewing.viewingDetails?.userDetails?.fullName || 'Not provided'}
                            </span>
                          </div>
                        </div>

                        {/* Tenant Email */}
                        <div className="col-span-2">
                          <div className="flex items-center text-sm text-gray-600">
                            <Mail className="w-4 h-4 mr-2 flex-shrink-0 text-gray-400" />
                            <span className="truncate">
                              {viewing.viewingDetails?.userDetails?.email || 'Not provided'}
                            </span>
                          </div>
                        </div>

                        {/* Notes */}
                        <div className="col-span-2 min-w-0">
                          <p
                            className="text-xs text-gray-600 leading-snug line-clamp-2 break-words"
                            title={viewing.notes || viewing.agentNotes || undefined}
                          >
                            {viewing.notes || viewing.agentNotes || '—'}
                          </p>
                        </div>
                      </div>
                    </div>
                  ))}
                    </div>
                  </div></div>
                )}

                {/* Mobile Card View */}
                {!showAsTable && (
                  <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 p-4">
                    {paginatedCompletedViewings.map((viewing) => (
                      <div 
                        key={viewing.id} 
                        className={`bg-white border rounded-lg p-4 flex flex-col ${selectedViewings.has(viewing.id) ? 'border-orange-500 bg-orange-50/50' : 'border-gray-200'}`}
                      >
                        <div className="flex items-start justify-between mb-3">
                          <div className="flex items-start gap-3 flex-1 min-w-0">
                            <button
                              onClick={() => handleToggleSelect(viewing.id)}
                              className="mt-1 flex-shrink-0"
                            >
                              {selectedViewings.has(viewing.id) ? (
                                <CheckSquare className="w-5 h-5 text-orange-500" />
                              ) : (
                                <Square className="w-5 h-5 text-gray-400 border-2 border-gray-400 rounded" />
                              )}
                            </button>
                            <div className="flex-1 min-w-0">
                              <button
                                type="button"
                                className="text-left w-full"
                                onClick={() => handleOpenEventDetail(viewing)}
                              >
                                <h3 className="text-sm font-semibold text-gray-900 mb-1 hover:text-[#136C9E]">
                                  {viewing.property.street}
                                </h3>
                                <p className="text-xs text-gray-500 mb-2">
                                  {viewing.property.town}, {viewing.property.city}
                                </p>
                              </button>
                              <span className="inline-block px-2 py-1 rounded-full text-xs font-medium bg-green-100 text-green-700">
                                Completed
                              </span>
                            </div>
                          </div>
                        </div>

                        <div className="space-y-2 mb-3 text-sm">
                          <div>
                            <span className="text-muted-foreground">Date & Time:</span>
                            <div className="flex items-center gap-1 mt-0.5">
                              <Calendar className="h-3 w-3 text-muted-foreground" />
                              <p className="font-medium">{formatDate(viewing.viewingDetails?.date || '')}</p>
                            </div>
                            <div className="flex items-center gap-1 mt-0.5">
                              <Clock className="h-3 w-3 text-muted-foreground" />
                              <p className="font-medium">{formatTime(viewing.viewingDetails?.time || '')}</p>
                            </div>
                          </div>
                          <div>
                            <span className="text-muted-foreground">Tenant:</span>
                            <div className="flex items-center gap-1 mt-0.5">
                              <User className="h-3 w-3 text-muted-foreground" />
                              <p className="font-medium">{viewing.viewingDetails?.userDetails?.fullName || 'Not provided'}</p>
                            </div>
                            <div className="flex items-center gap-1 mt-0.5">
                              <Mail className="h-3 w-3 text-muted-foreground" />
                              <p className="text-sm text-gray-600 truncate">{viewing.viewingDetails?.userDetails?.email || 'Not provided'}</p>
                            </div>
                          </div>
                          <div>
                            <span className="text-muted-foreground">Notes:</span>
                            <p className="text-xs text-gray-500 mt-0.5 break-words">
                              {viewing.notes || viewing.agentNotes || '—'}
                            </p>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
            
            {/* Pagination Controls for Completed Tab */}
            <PaginationControls
              currentPage={currentCompletedPage}
              totalPages={totalCompletedPages}
              onPageChange={setCurrentCompletedPage}
              startIndex={completedStartIndex}
              endIndex={completedEndIndex}
              totalItems={filteredCompletedViewings.length}
              itemName="viewings"
            />
          </div>
        )}

        {activeTab === 'calendar' && (
          <ViewingCalendar
            calendarMonthLabel={calendarMonthLabel}
            calendarWeekStart={calendarWeekStart}
            setCalendarWeekStart={setCalendarWeekStart}
            calendarDays={calendarDays}
            calendarWeekEvents={calendarWeekEvents}
            onOpenEventDetail={handleOpenEventDetail}
            onOpenRequestModal={handleOpenRequestModal}
            formatTime={formatTime}
          />
        )}
      </div>
      </div>

      {/* Schedule Modal */}
      {isScheduleModalOpen && selectedRequest && (
        <div className="ll-vw-modal-backdrop" role="dialog" aria-modal="true">
          <div className="ll-vw-modal ll-vw-modal-lg" onClick={(e) => e.stopPropagation()}>
            <div className="ll-vw-modal-head">
              <div className="ll-vw-modal-head-copy">
                <div className="ll-vw-modal-icon is-blue">
                  <Calendar size={16} />
                </div>
                <div>
                  <h3>Schedule Viewing</h3>
                  <p>Confirm a slot for {selectedRequest.property.street}</p>
                </div>
              </div>
              <button
                type="button"
                className="ll-vw-modal-close"
                onClick={() => {
                  setIsScheduleModalOpen(false);
                  setSelectedRequest(null);
                  setScheduleForm(initialScheduleForm);
                }}
              >
                <X size={16} />
              </button>
            </div>
            <div className="ll-vw-modal-body">
              <label className="ll-vw-field">
                <span>Date</span>
                <input
                  type="date"
                  value={scheduleForm.date}
                  onChange={(e) => setScheduleForm((prev) => ({ ...prev, date: e.target.value }))}
                />
              </label>
              <label className="ll-vw-field">
                <span>Time</span>
                <input
                  type="time"
                  value={scheduleForm.time}
                  onChange={(e) => setScheduleForm((prev) => ({ ...prev, time: e.target.value }))}
                />
              </label>
              <label className="ll-vw-field">
                <span>Viewing Preference</span>
                <select
                  value={scheduleForm.preference}
                  onChange={(e) => setScheduleForm((prev) => ({ ...prev, preference: e.target.value }))}
                >
                  <option>In-Person Viewing</option>
                  <option>Virtual Viewing</option>
                  <option>Phone Consultation</option>
                </select>
              </label>
              <div className="ll-vw-field-grid">
                <label className="ll-vw-field">
                  <span>Tenant Name</span>
                  <input
                    type="text"
                    value={scheduleForm.tenantName}
                    onChange={(e) => setScheduleForm((prev) => ({ ...prev, tenantName: e.target.value }))}
                  />
                </label>
                <label className="ll-vw-field">
                  <span>Tenant Phone</span>
                  <input
                    type="tel"
                    value={scheduleForm.tenantPhone}
                    onChange={(e) => setScheduleForm((prev) => ({ ...prev, tenantPhone: e.target.value }))}
                  />
                </label>
              </div>
              <label className="ll-vw-field">
                <span>Tenant Email *</span>
                <input
                  type="email"
                  value={scheduleForm.tenantEmail}
                  onChange={(e) => setScheduleForm((prev) => ({ ...prev, tenantEmail: e.target.value }))}
                />
              </label>
            </div>
            <div className="ll-vw-modal-footer">
              <button
                type="button"
                className="ll-vw-modal-secondary"
                onClick={() => {
                  setIsScheduleModalOpen(false);
                  setSelectedRequest(null);
                  setScheduleForm(initialScheduleForm);
                }}
                disabled={isProcessing}
              >
                Cancel
              </button>
              <button
                type="button"
                className="ll-vw-modal-primary"
                onClick={handleScheduleSubmit}
                disabled={isProcessing}
              >
                {isProcessing ? 'Scheduling…' : 'Schedule Viewing'}
              </button>
            </div>
          </div>
        </div>
      )}

      <RescheduleModal
        isOpen={isRescheduleModalOpen}
        viewing={selectedViewing}
        form={rescheduleForm}
        onFormChange={setRescheduleForm}
        onSubmit={handleRescheduleSubmit}
        onClose={() => {
          setIsRescheduleModalOpen(false);
          setSelectedViewing(null);
          setRescheduleForm(initialRescheduleForm);
        }}
        isProcessing={isProcessing}
      />

      {/* Cancel Modal */}
      {isCancelModalOpen && selectedViewing && (
        <div className="ll-vw-modal-backdrop" role="dialog" aria-modal="true">
          <div className="ll-vw-modal" onClick={(e) => e.stopPropagation()}>
            <div className="ll-vw-modal-head">
              <div className="ll-vw-modal-head-copy">
                <div className="ll-vw-modal-icon is-red">
                  <X size={16} />
                </div>
                <div>
                  <h3>Cancel Viewing</h3>
                  <p>Notify the tenant that this appointment will not go ahead</p>
                </div>
              </div>
              <button
                type="button"
                className="ll-vw-modal-close"
                onClick={() => {
                  setIsCancelModalOpen(false);
                  setSelectedViewing(null);
                  setCancelMessage('');
                }}
              >
                <X size={16} />
              </button>
            </div>
            <div className="ll-vw-modal-body">
              <p className="ll-vw-modal-note">
                An email notification will be sent to the tenant letting them know this viewing has been
                cancelled.
              </p>
              <label className="ll-vw-field">
                <span>Optional message to tenant</span>
                <textarea
                  rows={3}
                  value={cancelMessage}
                  onChange={(e) => setCancelMessage(e.target.value)}
                />
              </label>
            </div>
            <div className="ll-vw-modal-footer">
              <button
                type="button"
                className="ll-vw-modal-secondary"
                onClick={() => {
                  setIsCancelModalOpen(false);
                  setSelectedViewing(null);
                  setCancelMessage('');
                }}
                disabled={isProcessing}
              >
                Keep Viewing
              </button>
              <button
                type="button"
                className="ll-vw-modal-danger"
                onClick={handleCancelSubmit}
                disabled={isProcessing}
              >
                {isProcessing ? 'Cancelling…' : 'Cancel Viewing'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Request Viewing Modal */}
      {isRequestModalOpen && (
        <div
          className="ll-vw-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onClick={() => setIsRequestModalOpen(false)}
        >
          <div className="ll-vw-modal ll-vw-modal-lg" onClick={(e) => e.stopPropagation()}>
            <div className="ll-vw-modal-head">
              <div className="ll-vw-modal-head-copy">
                <div className="ll-vw-modal-icon is-orange">
                  <Eye size={16} />
                </div>
                <div>
                  <h3>Request a Property Viewing</h3>
                  <p>Coordinate an in-person or virtual walkthrough with a lettings agent</p>
                </div>
              </div>
              <button
                type="button"
                className="ll-vw-modal-close"
                onClick={() => setIsRequestModalOpen(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="ll-vw-modal-body">
              <label className="ll-vw-field">
                <span>Select Property</span>
                <select
                  value={requestForm.propertyId}
                  onChange={(e) =>
                    setRequestForm((prev) => ({ ...prev, propertyId: e.target.value }))
                  }
                >
                  <option value="" disabled>
                    Choose a property
                  </option>
                  {activeProperties.map((property) => (
                    <option key={property.id} value={property.id}>
                      {propertyStreet(property.address)} — {property.address} (£
                      {property.rent.toLocaleString()}/mo)
                    </option>
                  ))}
                </select>
              </label>
              <div className="ll-vw-field-grid">
                <label className="ll-vw-field">
                  <span>Preferred Date</span>
                  <input
                    type="date"
                    value={requestForm.date}
                    onChange={(e) => setRequestForm((prev) => ({ ...prev, date: e.target.value }))}
                  />
                </label>
                <label className="ll-vw-field">
                  <span>Time Slot</span>
                  <select
                    value={requestForm.time}
                    onChange={(e) => setRequestForm((prev) => ({ ...prev, time: e.target.value }))}
                  >
                    {VIEWING_TIME_SLOTS.map((slot) => (
                      <option key={slot.value} value={slot.value}>
                        {slot.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <div className="ll-vw-field">
                <span>Viewing Type</span>
                <div className="ll-vw-type-grid">
                  <label
                    className={`ll-vw-type-option${
                      requestForm.preference === 'In-Person Viewing' ? ' is-active' : ''
                    }`}
                  >
                    <input
                      type="radio"
                      name="viewingType"
                      checked={requestForm.preference === 'In-Person Viewing'}
                      onChange={() =>
                        setRequestForm((prev) => ({ ...prev, preference: 'In-Person Viewing' }))
                      }
                    />
                    <span>In-Person Accompanied</span>
                  </label>
                  <label
                    className={`ll-vw-type-option${
                      requestForm.preference === 'Virtual Viewing' ? ' is-active' : ''
                    }`}
                  >
                    <input
                      type="radio"
                      name="viewingType"
                      checked={requestForm.preference === 'Virtual Viewing'}
                      onChange={() =>
                        setRequestForm((prev) => ({ ...prev, preference: 'Virtual Viewing' }))
                      }
                    />
                    <span>Live Virtual Tour</span>
                  </label>
                </div>
              </div>
              <div className="ll-vw-field-grid">
                <label className="ll-vw-field">
                  <span>Applicant Name</span>
                  <input
                    type="text"
                    value={requestForm.tenantName}
                    onChange={(e) =>
                      setRequestForm((prev) => ({ ...prev, tenantName: e.target.value }))
                    }
                  />
                </label>
                <label className="ll-vw-field">
                  <span>Applicant Phone</span>
                  <input
                    type="tel"
                    value={requestForm.tenantPhone}
                    onChange={(e) =>
                      setRequestForm((prev) => ({ ...prev, tenantPhone: e.target.value }))
                    }
                  />
                </label>
              </div>
              <label className="ll-vw-field">
                <span>Applicant Email</span>
                <input
                  type="email"
                  value={requestForm.tenantEmail}
                  onChange={(e) =>
                    setRequestForm((prev) => ({ ...prev, tenantEmail: e.target.value }))
                  }
                />
              </label>
              <label className="ll-vw-field">
                <span>Special Instructions or Notes</span>
                <textarea
                  rows={2}
                  placeholder="e.g. Please bring floorplans, tenant interested in 12-month AST with break clause..."
                  value={requestForm.notes}
                  onChange={(e) => setRequestForm((prev) => ({ ...prev, notes: e.target.value }))}
                />
              </label>
            </div>
            <div className="ll-vw-modal-footer">
              <button
                type="button"
                className="ll-vw-modal-secondary"
                onClick={() => setIsRequestModalOpen(false)}
                disabled={isProcessing}
              >
                Cancel
              </button>
              <button
                type="button"
                className="ll-vw-modal-cta"
                onClick={handleRequestViewingSubmit}
                disabled={isProcessing}
              >
                {isProcessing ? 'Submitting…' : 'Submit Viewing Request'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Event Appointment Dossier Modal */}
      {isEventDetailOpen && selectedViewing && (
        <div
          className="ll-vw-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onClick={() => setIsEventDetailOpen(false)}
        >
          <div className="ll-vw-modal" onClick={(e) => e.stopPropagation()}>
            <div className="ll-vw-modal-head">
              <div className="ll-vw-modal-head-copy">
                <span className={`ll-vw-event-dot is-${selectedViewing.status}`} />
                <div>
                  <h3>Viewing Appointment</h3>
                  <p>{selectedViewing.property.street}</p>
                </div>
              </div>
              <button
                type="button"
                className="ll-vw-modal-close"
                onClick={() => setIsEventDetailOpen(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="ll-vw-modal-body">
              <div className="ll-vw-event-summary">
                <div>
                  <span>Date</span>
                  <strong>{formatLongDate(selectedViewing.viewingDetails?.date || '')}</strong>
                </div>
                <div>
                  <span>Time Slot</span>
                  <strong>{formatTime(selectedViewing.viewingDetails?.time || '')}</strong>
                </div>
                <div>
                  <span>Status</span>
                  <em className={`ll-vw-event-status is-${selectedViewing.status}`}>
                    {statusDisplayLabel(selectedViewing.status)}
                  </em>
                </div>
              </div>

              <div className="ll-vw-field">
                <span>Applicant</span>
                <div className="ll-vw-agent-card">
                  <div className="ll-vw-agent-avatar">
                    {(selectedViewing.viewingDetails?.userDetails?.fullName || 'TN')
                      .split(' ')
                      .map((part) => part[0])
                      .join('')
                      .slice(0, 2)
                      .toUpperCase()}
                  </div>
                  <div>
                    <strong>
                      {selectedViewing.viewingDetails?.userDetails?.fullName || 'Not provided'}
                    </strong>
                    <span>
                      {selectedViewing.viewingDetails?.userDetails?.email || 'No email'}
                      {selectedViewing.viewingDetails?.userDetails?.phoneNumber
                        ? ` · ${selectedViewing.viewingDetails.userDetails.phoneNumber}`
                        : ''}
                    </span>
                  </div>
                </div>
              </div>

              {(() => {
                // Set when the tenant answers from the link in their viewing email.
                const reply = (selectedViewing as any).tenantResponse as string | undefined;
                const ask = (selectedViewing as any).rescheduleRequest as
                  | { date?: string; time?: string; message?: string }
                  | undefined;
                if (!reply) return null;
                const text =
                  reply === 'attending'
                    ? 'Confirmed they will attend'
                    : reply === 'cancelled'
                      ? 'Cancelled the viewing'
                      : reply === 'reschedule_requested' && ask?.date
                        ? `Asked to move it to ${formatLongDate(ask.date)} at ${formatTime(ask.time || '')}`
                        : 'Asked for a different time';
                return (
                  <div className="ll-vw-field">
                    <span>Tenant reply</span>
                    <strong>{text}</strong>
                    {ask?.message && reply === 'reschedule_requested' && <p>“{ask.message}”</p>}
                  </div>
                );
              })()}

              <div className="ll-vw-field">
                <span>Assigned Lettings Agent</span>
                <div className="ll-vw-agent-card">
                  <div className="ll-vw-agent-avatar is-agent">
                    {(managerName || selectedViewing.property.agent?.name || 'AG')
                      .split(' ')
                      .map((part) => part[0])
                      .join('')
                      .slice(0, 2)
                      .toUpperCase()}
                  </div>
                  <div>
                    <strong>{managerName || selectedViewing.property.agent?.name || 'Agent'}</strong>
                    <span>
                      {managerEmail || selectedViewing.property.agent?.email || 'No email on file'}
                      {selectedViewing.property.agent?.phone
                        ? ` · ${selectedViewing.property.agent.phone}`
                        : ''}
                    </span>
                  </div>
                </div>
              </div>

              <div
                className="ll-vw-modal-footer is-split"
                style={{ padding: 0, border: 0, background: 'transparent' }}
              >
                <button
                  type="button"
                  className="ll-vw-modal-secondary"
                  onClick={() => handleOpenReschedule(selectedViewing)}
                  disabled={isProcessing}
                >
                  Reschedule
                </button>
                {selectedViewing.status !== 'confirmed' && selectedViewing.status !== 'completed' && (
                  <button
                    type="button"
                    className="ll-vw-modal-primary"
                    onClick={async () => {
                      await handleConfirmViewing(selectedViewing);
                      setIsEventDetailOpen(false);
                    }}
                    disabled={isProcessing}
                  >
                    Check In
                  </button>
                )}
                {(selectedViewing.status === 'confirmed' ||
                  selectedViewing.status === 'rescheduled') && (
                  <button
                    type="button"
                    className="ll-vw-modal-primary"
                    onClick={() => {
                      setIsEventDetailOpen(false);
                      handleOpenCancel(selectedViewing);
                    }}
                    disabled={isProcessing}
                  >
                    Cancel Appointment
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Portfolio Insights Modal */}
      {isInsightsModalOpen && (
        <div
          className="ll-vw-modal-backdrop"
          role="dialog"
          aria-modal="true"
          onClick={() => setIsInsightsModalOpen(false)}
        >
          <div className="ll-vw-modal" onClick={(e) => e.stopPropagation()}>
            <div className="ll-vw-modal-head is-insights">
              <div className="ll-vw-modal-head-copy">
                <div className="ll-vw-modal-icon is-insights">
                  <Sparkles size={16} />
                </div>
                <div>
                  <h3>Portfolio Insights</h3>
                  <p>Algorithmic viewing demand telemetry</p>
                </div>
              </div>
              <button
                type="button"
                className="ll-vw-modal-close"
                onClick={() => setIsInsightsModalOpen(false)}
              >
                <X size={16} />
              </button>
            </div>
            <div className="ll-vw-modal-body">
              <div className="ll-vw-insights-banner">
                <strong>
                  {activeProperties[0]
                    ? `${propertyStreet(activeProperties[0].address)} is generating elevated inquiry volume`
                    : 'Viewing demand is tracking above baseline'}
                </strong>{' '}
                this month, with {incomingRequests.length} open request
                {incomingRequests.length === 1 ? '' : 's'} and {stats.upcoming} upcoming appointment
                {stats.upcoming === 1 ? '' : 's'} across the portfolio.
              </div>
              <div className="ll-vw-insights-grid">
                <div>
                  <span>Average Inquiries / Day</span>
                  <strong>
                    {(Math.max(incomingRequests.length, bookings.length) / 7).toFixed(1)} inquiries
                  </strong>
                </div>
                <div>
                  <span>Viewing-to-Offer Rate</span>
                  <strong>
                    {bookings.length
                      ? `${
                          Math.round(
                            (bookings.filter((b) => b.status === 'completed').length /
                              Math.max(bookings.length, 1)) *
                              1000,
                          ) / 10
                        }%`
                      : '0%'}
                  </strong>
                </div>
              </div>
            </div>
            <div className="ll-vw-modal-footer">
              {onViewInsights && (
                <button
                  type="button"
                  className="ll-vw-modal-secondary"
                  onClick={() => {
                    setIsInsightsModalOpen(false);
                    onViewInsights();
                  }}
                >
                  Open full insights
                </button>
              )}
              <button
                type="button"
                className="ll-vw-modal-primary"
                onClick={() => setIsInsightsModalOpen(false)}
              >
                Got it
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default ViewingsPage;