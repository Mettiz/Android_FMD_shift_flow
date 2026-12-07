
/**
 * Final ShiftFlow - Production Roster v1.0.1
 * Cloud-synchronized production roster application
 */
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import { Dashboard } from './components/Dashboard';
import { GeminiChatbot, ExternalChatPromptRequest } from './components/GeminiChatbot';
import { PersonalReportModal } from './components/PersonalReportModal';
import { DataManagement } from './components/DataManagement';
import { ProcessSettings } from './components/ProcessSettings';
import { PWAInstallButton, UserSettingsButton, OfflineIndicator } from './components/AndroidAppModal';
import { ShiftSwapButton, SwapActionResult } from './components/ShiftSwapModal';
import { SCHEDULE_DATA, INITIAL_PERSONNEL, SKILL_LEVEL_LABELS } from './constants';
import { INITIAL_STAFF, generateNextMonth, getDaysInPersianMonth, validateSwap } from './utils/scheduler';
import { ShiftEntry, Personnel, AppData, PublishedRange, DailyProcessMap, ProcessDefinition, ShiftSwapRequest, FairnessBalancingAction, PinnedShiftSlot, SkillLevel } from './types';
import { Settings, Plus, Trash2, Save, ArrowUp, ArrowDown, UserCog, Users, ArrowRightLeft, AlertCircle, AlertTriangle, CheckCircle2, Edit, Calendar as CalendarIcon, List, Table as TableIcon, Check, Lock, X, KeyRound, CalendarPlus, Crown, LogOut, ShieldCheck, Palette, Cloud, CloudUpload, Wifi, RefreshCw, UserPlus, Sun, Moon, Sparkles, FlaskConical, Server, SlidersHorizontal } from 'lucide-react';
import { getTodayPersianParts, getDayNameForJalali, toPersianDigits, getNextJalaliDate, getPayrollMonthKeyForDate, getPayrollMonthRange } from './utils/persianDate';
import { getNextPersonnelColor, getPersonColor, ensureUniquePersonnelColors, upgradeToVibrantPersonnel } from './utils/personnelColors';
import { subscribeToCloudRoster, saveCloudRoster, resetCloudRoster, subscribeSyncStatus, SyncStatusDetails, getSyncApiBase, setLocalScheduleFingerprint, fetchLatestCloudRosterNow, CloudRosterState, getScheduleHash, LEGACY_STALE_SCHEDULE_HASH, hasPendingCloudSync } from './utils/firebase';
import { unifyPersonnelAndShifts } from './utils/customFormatHandler';
import { DEFAULT_PROCESS_DEFINITIONS, generateFullBioprocessCampaign } from './utils/bioprocessData';
import { dispatchScheduleChangeNotifications, dispatchSwapRequestNotifications, getCoveredShiftKeysFromApprovedSwaps } from './utils/shiftNotifications';
import { checkAssignmentConflicts, scanScheduleConflicts, getConflictCellKey, ShiftConflict } from './utils/shiftConflicts';
import { applySwapRequestToSchedule } from './utils/shiftConflictGuard';

const MONTHS = [
    { name: 'فروردین', code: '01' },
    { name: 'اردیبهشت', code: '02' },
    { name: 'خرداد', code: '03' },
    { name: 'تیر', code: '04' },
    { name: 'مرداد', code: '05' },
    { name: 'شهریور', code: '06' },
    { name: 'مهر', code: '07' },
    { name: 'آبان', code: '08' },
    { name: 'آذر', code: '09' },
    { name: 'دی', code: '10' },
    { name: 'بهمن', code: '11' },
    { name: 'اسفند', code: '12' }
];

const STORAGE_KEYS = {
  SCHEDULE: 'shiftflow_schedule_v2',
  PERSONNEL: 'shiftflow_personnel_v2',
  LOCKED: 'shiftflow_locked_v2',
  PASSWORD: 'shiftflow_admin_password',
  PUBLISHED_RANGE: 'shiftflow_published_range_v2',
  IS_OWNER: 'shiftflow_is_owner_authenticated',
  DAILY_PROCESSES: 'shiftflow_daily_processes_v2',
  PROCESS_DEFINITIONS: 'shiftflow_process_definitions_v2',
  SHOW_PROCESS_SCHEDULE: 'shiftflow_show_process_schedule_v2',
  SWAP_REQUESTS: 'shiftflow_swap_requests_v1',
  SETTINGS_SUBTAB: 'shiftflow_settings_subtab_v2',
  UPDATED_AT: 'shiftflow_updated_at',
  PINNED_SLOTS: 'shiftflow_pinned_slots_v1',
  LOCKED_PAYROLL: 'shiftflow_locked_payroll_v1'
};

const App: React.FC = () => {
  // State
  const [activeTab, setActiveTab] = useState<'dashboard' | 'settings'>('dashboard');
  const [showAiAssistant, setShowAiAssistant] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('shiftflow_show_ai_assistant');
      return saved !== null ? saved === 'true' : false;
    } catch {
      return false;
    }
  });
  const [settingsSubTab, setSettingsSubTab] = useState<'general' | 'shifts' | 'processes'>(() => {
    try {
      const saved = localStorage.getItem('shiftflow_settings_subtab_v2');
      if (saved === 'general' || saved === 'shifts' || saved === 'processes') {
        return saved;
      }
      return 'general';
    } catch {
      return 'general';
    }
  });

  // Always start from the very top when entering Settings or switching tabs
  useEffect(() => {
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior });
    document.documentElement.scrollTop = 0;
    document.body.scrollTop = 0;
    const raf = requestAnimationFrame(() => {
      window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior });
      document.documentElement.scrollTop = 0;
      document.body.scrollTop = 0;
    });
    return () => cancelAnimationFrame(raf);
  }, [activeTab, settingsSubTab]);

  const handleSelectSettingsSubTab = (tab: 'general' | 'shifts' | 'processes') => {
    setSettingsSubTab(tab);
    try {
      localStorage.setItem('shiftflow_settings_subtab_v2', tab);
    } catch (e) {
      console.error(e);
    }
  };

  // --- PERSISTENCE LAYER ---
  // Capture whether this browser ALREADY had a cached schedule BEFORE any initializer runs,
  // so fresh/cleared browsers reliably wait for cloud hydration and open on the current month.
  const hasInitialCachedScheduleRef = useRef<boolean | null>(null);
  if (hasInitialCachedScheduleRef.current === null) {
    try {
      hasInitialCachedScheduleRef.current = Boolean(localStorage.getItem(STORAGE_KEYS.SCHEDULE));
    } catch {
      hasInitialCachedScheduleRef.current = false;
    }
  }

  const [schedule, setSchedule] = useState<ShiftEntry[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.SCHEDULE);
      const hasSavedSchedule = Boolean(saved);
      let list: ShiftEntry[] = saved ? JSON.parse(saved) : SCHEDULE_DATA;

      // Filter out all 1404 entries
      list = list.filter(s => !s.date.startsWith('1404'));

      // If cached schedule is empty after 1404 purge, or still holds the old legacy hash, upgrade in-memory (and only overwrite storage if it was already cached)
      if (list.length === 0 || getScheduleHash(list) === LEGACY_STALE_SCHEDULE_HASH) {
        list = SCHEDULE_DATA;
        if (hasSavedSchedule) {
          try {
            localStorage.setItem(STORAGE_KEYS.SCHEDULE, JSON.stringify(SCHEDULE_DATA));
          } catch {}
        }
      }

      // Upgrade cached schedule once for Aban 1405 final PDF base changes (ONLY when upgrading an existing cached schedule — never pollute fresh browsers)
      if (hasSavedSchedule) {
        try {
          if (localStorage.getItem('shiftflow_aban_base_v32_applied') !== 'true') {
            const abanPatchDates = new Set(['1405/08/23', '1405/08/26', '1405/08/27', '1405/08/28', '1405/08/29']);
            const baseByDate = new Map(SCHEDULE_DATA.map(s => [s.date, s]));
            list = list.map(entry => {
              if (abanPatchDates.has(entry.date) && baseByDate.has(entry.date)) {
                const baseEntry = baseByDate.get(entry.date)!;
                return {
                  ...entry,
                  dayShiftPerson: baseEntry.dayShiftPerson,
                  nightShiftPerson: baseEntry.nightShiftPerson,
                  onCallPerson: baseEntry.onCallPerson,
                };
              }
              return entry;
            });
            localStorage.setItem(STORAGE_KEYS.SCHEDULE, JSON.stringify(list));
            localStorage.setItem('shiftflow_aban_base_v32_applied', 'true');
          }
        } catch {}
      }

      // Always guarantee each entry's dayName is strictly mathematically accurate for the Iranian calendar
      list = list.map(entry => {
        const parts = entry.date.split('/');
        if (parts.length === 3) {
          const y = parseInt(parts[0], 10);
          const m = parseInt(parts[1], 10);
          const d = parseInt(parts[2], 10);
          if (y && m && d) {
            const correctDay = getDayNameForJalali(y, m, d);
            if (entry.dayName !== correctDay) {
              return { ...entry, dayName: correctDay };
            }
          }
        }
        return entry;
      });

      return list;
    } catch (error) {
      console.error("Failed to load schedule from storage", error);
      return SCHEDULE_DATA;
    }
  });
  
  const [personnelList, setPersonnelList] = useState<Personnel[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.PERSONNEL);
      const list: Personnel[] = saved ? JSON.parse(saved) : INITIAL_PERSONNEL;
      const { updated } = upgradeToVibrantPersonnel(list);
      const { unifiedPersonnel } = unifyPersonnelAndShifts([], updated, []);
      return unifiedPersonnel;
    } catch (error) {
      console.error("Failed to load personnel from storage", error);
      return INITIAL_PERSONNEL;
    }
  });

  const [unlockedMonths, setUnlockedMonths] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.LOCKED);
      return saved ? JSON.parse(saved) : [];
    } catch (error) {
      return [];
    }
  }); // Format: YYYY/MM

  const [lockedPayrollMonths, setLockedPayrollMonths] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.LOCKED_PAYROLL);
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  }); // Format: YYYY/MM (e.g. "1405/10" locks 1405/09/26 .. 1405/10/25)

  // --- OWNER & AUTHENTICATION STATE ---
  const [adminPassword, setAdminPassword] = useState(() => {
      return localStorage.getItem(STORAGE_KEYS.PASSWORD) || '1234';
  });
  const [isOwner, setIsOwner] = useState<boolean>(() => {
    try {
      return localStorage.getItem(STORAGE_KEYS.IS_OWNER) === 'true';
    } catch {
      return false;
    }
  });
  const [isSettingsUnlocked, setIsSettingsUnlocked] = useState(() => {
    try {
      return localStorage.getItem(STORAGE_KEYS.IS_OWNER) === 'true';
    } catch {
      return false;
    }
  });
  const [isPasswordModalOpen, setIsPasswordModalOpen] = useState(false);
  const [settingsPassword, setSettingsPassword] = useState('');
  const [intendedTab, setIntendedTab] = useState<'dashboard' | 'settings'>('dashboard');

  // --- PUBLISHED RANGE STATE (Owner designated range visible to everyone) ---
  const [publishedRange, setPublishedRange] = useState<PublishedRange | null>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.PUBLISHED_RANGE);
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });

  // --- PINNED SHIFT CELLS FOR SMART OPTIMIZER ---
  const [pinnedSlots, setPinnedSlots] = useState<PinnedShiftSlot[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.PINNED_SLOTS);
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });

  const handleTogglePinSlot = (date: string, shiftType: 'Day' | 'Night') => {
    const parts = String(date || '').trim().split('/');
    const normDate = parts.length === 3
      ? `${parts[0]}/${parts[1].padStart(2, '0')}/${parts[2].padStart(2, '0')}`
      : date;
    setPinnedSlots((prev) => {
      const exists = prev.some((p) => p.date === normDate && p.shiftType === shiftType);
      const next = exists
        ? prev.filter((p) => !(p.date === normDate && p.shiftType === shiftType))
        : [...prev, { date: normDate, shiftType }];
      try {
        localStorage.setItem(STORAGE_KEYS.PINNED_SLOTS, JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  // --- DAILY BIOPROCESSES & BIOREACTOR TASKS STATE ---
  const [dailyProcesses, setDailyProcesses] = useState<DailyProcessMap>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.DAILY_PROCESSES);
      if (saved) return JSON.parse(saved);
      return generateFullBioprocessCampaign('1405/05/26');
    } catch {
      return generateFullBioprocessCampaign('1405/05/26');
    }
  });

  const [processDefinitions, setProcessDefinitions] = useState<ProcessDefinition[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.PROCESS_DEFINITIONS);
      if (saved) return JSON.parse(saved);
      return DEFAULT_PROCESS_DEFINITIONS;
    } catch {
      return DEFAULT_PROCESS_DEFINITIONS;
    }
  });

  const handleSaveDailyProcesses = (updated: DailyProcessMap) => {
    hasUserEditedRef.current = true;
    dailyProcessesRef.current = updated;
    setDailyProcesses(updated);
    if (isStagingPreviewRef.current || isResettingRef.current) {
      return;
    }
    pushRosterChangeToCloud(
      { dailyProcesses: updated },
      {
        errorMessage: 'خطا در ثبت تغییرات پروسه در سرور ابری. تغییرات در حافظه مرورگر ذخیره شد و به محض اتصال ارسال می‌شود.'
      }
    );
  };

  const handleSaveProcessDefinitions = (updated: ProcessDefinition[]) => {
    hasUserEditedRef.current = true;
    processDefinitionsRef.current = updated;
    setProcessDefinitions(updated);
    if (isStagingPreviewRef.current || isResettingRef.current) {
      return;
    }
    pushRosterChangeToCloud(
      { processDefinitions: updated },
      {
        errorMessage: 'خطا در ذخیره کتابخانه پروسه‌ها در سرور ابری. تغییرات در حافظه مرورگر ذخیره شد.'
      }
    );
  };

  // --- PROCESS SCHEDULE DISPLAY TOGGLE (Dashboard Visibility) ---
  const [showProcessSchedule, setShowProcessSchedule] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.SHOW_PROCESS_SCHEDULE);
      if (saved !== null) return saved === 'true';
      return true; // Default: enabled
    } catch {
      return true;
    }
  });

  // --- SHIFT SWAP REQUESTS STATE (Staff submit -> Manager 1-click approve) ---
  const [swapRequests, setSwapRequests] = useState<ShiftSwapRequest[]>(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEYS.SWAP_REQUESTS);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed)) return parsed;
      }
      return [];
    } catch {
      return [];
    }
  });

  // Staged Preview Mode flag & live refs so async/debounced cloud writes never read stale closures
  const [isStagingPreview, setIsStagingPreview] = useState(false);
  const isStagingPreviewRef = useRef(false);
  const isResettingRef = useRef(false);
  const scheduleSyncTimeoutRef = useRef<any>(null);
  const colorSyncTimeoutRef = useRef<any>(null);

  const scheduleRef = useRef<ShiftEntry[]>(schedule);
  const personnelListRef = useRef<Personnel[]>(personnelList);
  const unlockedMonthsRef = useRef<string[]>(unlockedMonths);
  const lockedPayrollMonthsRef = useRef<string[]>(lockedPayrollMonths);
  const publishedRangeRef = useRef<PublishedRange | null>(publishedRange);
  const adminPasswordRef = useRef<string>(adminPassword);
  const dailyProcessesRef = useRef<DailyProcessMap>(dailyProcesses);
  const processDefinitionsRef = useRef<ProcessDefinition[]>(processDefinitions);
  const showProcessScheduleRef = useRef<boolean>(showProcessSchedule);
  const swapRequestsRef = useRef<ShiftSwapRequest[]>(swapRequests);
  const isOwnerRef = useRef<boolean>(isOwner);

  useEffect(() => { scheduleRef.current = schedule; }, [schedule]);
  useEffect(() => { personnelListRef.current = personnelList; }, [personnelList]);
  useEffect(() => { unlockedMonthsRef.current = unlockedMonths; }, [unlockedMonths]);
  useEffect(() => { lockedPayrollMonthsRef.current = lockedPayrollMonths; }, [lockedPayrollMonths]);
  useEffect(() => { publishedRangeRef.current = publishedRange; }, [publishedRange]);
  useEffect(() => { adminPasswordRef.current = adminPassword; }, [adminPassword]);
  useEffect(() => { dailyProcessesRef.current = dailyProcesses; }, [dailyProcesses]);
  useEffect(() => { processDefinitionsRef.current = processDefinitions; }, [processDefinitions]);
  useEffect(() => { showProcessScheduleRef.current = showProcessSchedule; }, [showProcessSchedule]);
  useEffect(() => { swapRequestsRef.current = swapRequests; }, [swapRequests]);
  useEffect(() => { isOwnerRef.current = isOwner; }, [isOwner]);
  useEffect(() => { isStagingPreviewRef.current = isStagingPreview; }, [isStagingPreview]);

  useEffect(() => {
    return () => {
      if (scheduleSyncTimeoutRef.current) clearTimeout(scheduleSyncTimeoutRef.current);
      if (colorSyncTimeoutRef.current) clearTimeout(colorSyncTimeoutRef.current);
    };
  }, []);

  const persistAllToLocalStorage = (overrides: Partial<CloudRosterState> = {}, updatedAtIso?: string) => {
    if (isStagingPreviewRef.current || isResettingRef.current) return;
    const nextSchedule = overrides.schedule ?? scheduleRef.current;
    const nextPersonnel = overrides.personnelList ?? personnelListRef.current;
    const nextLocked = overrides.unlockedMonths ?? unlockedMonthsRef.current;
    const nextLockedPayroll = overrides.lockedPayrollMonths ?? lockedPayrollMonthsRef.current;
    const nextPublished = overrides.publishedRange !== undefined ? overrides.publishedRange : publishedRangeRef.current;
    const nextPassword = overrides.adminPassword ?? adminPasswordRef.current;
    const nextDailyProcesses = overrides.dailyProcesses ?? dailyProcessesRef.current;
    const nextProcessDefs = overrides.processDefinitions ?? processDefinitionsRef.current;
    const nextShowProcess = overrides.showProcessSchedule !== undefined ? overrides.showProcessSchedule : showProcessScheduleRef.current;
    const nextSwapRequests = overrides.swapRequests ?? swapRequestsRef.current;
    const timestamp = updatedAtIso || new Date().toISOString();

    try {
      localStorage.setItem(STORAGE_KEYS.SCHEDULE, JSON.stringify(nextSchedule));
      localStorage.setItem(STORAGE_KEYS.PERSONNEL, JSON.stringify(nextPersonnel));
      localStorage.setItem(STORAGE_KEYS.LOCKED, JSON.stringify(nextLocked));
      localStorage.setItem(STORAGE_KEYS.LOCKED_PAYROLL, JSON.stringify(nextLockedPayroll));
      if (nextPublished && nextPublished.isActive) {
        localStorage.setItem(STORAGE_KEYS.PUBLISHED_RANGE, JSON.stringify(nextPublished));
      } else {
        localStorage.removeItem(STORAGE_KEYS.PUBLISHED_RANGE);
      }
      localStorage.setItem(STORAGE_KEYS.PASSWORD, nextPassword);
      localStorage.setItem(STORAGE_KEYS.DAILY_PROCESSES, JSON.stringify(nextDailyProcesses));
      localStorage.setItem(STORAGE_KEYS.PROCESS_DEFINITIONS, JSON.stringify(nextProcessDefs));
      localStorage.setItem(STORAGE_KEYS.SHOW_PROCESS_SCHEDULE, String(nextShowProcess));
      localStorage.setItem(STORAGE_KEYS.SWAP_REQUESTS, JSON.stringify(nextSwapRequests));
      localStorage.setItem(STORAGE_KEYS.UPDATED_AT, timestamp);
    } catch (e) {
      console.error('LocalStorage persist error:', e);
    }
  };

  const buildCloudRosterSnapshot = (overrides: Partial<CloudRosterState> = {}): Partial<CloudRosterState> => ({
    schedule: overrides.schedule ?? scheduleRef.current,
    personnelList: overrides.personnelList ?? personnelListRef.current,
    unlockedMonths: overrides.unlockedMonths ?? unlockedMonthsRef.current,
    lockedPayrollMonths: overrides.lockedPayrollMonths ?? lockedPayrollMonthsRef.current,
    publishedRange: overrides.publishedRange !== undefined ? overrides.publishedRange : publishedRangeRef.current,
    adminPassword: overrides.adminPassword ?? adminPasswordRef.current,
    dailyProcesses: overrides.dailyProcesses ?? dailyProcessesRef.current,
    processDefinitions: overrides.processDefinitions ?? processDefinitionsRef.current,
    showProcessSchedule: overrides.showProcessSchedule !== undefined ? overrides.showProcessSchedule : showProcessScheduleRef.current,
    swapRequests: overrides.swapRequests ?? swapRequestsRef.current,
    _userEdited: true,
    _scheduleEdited: Boolean(overrides.schedule !== undefined || overrides._scheduleEdited || hasUserEditedScheduleRef.current),
  });

  const pushRosterChangeToCloud = (
    overrides: Partial<CloudRosterState> = {},
    options?: { successMessage?: string; errorMessage?: string; successDurationMs?: number }
  ) => {
    if (isStagingPreviewRef.current || isResettingRef.current) {
      return Promise.resolve();
    }
    if (colorSyncTimeoutRef.current) {
      clearTimeout(colorSyncTimeoutRef.current);
      colorSyncTimeoutRef.current = null;
    }
    const localTs = new Date().toISOString();
    persistAllToLocalStorage(overrides, localTs);
    setSyncStatus('syncing');
    return saveCloudRoster(buildCloudRosterSnapshot(overrides))
      .then(() => {
        setSyncStatus('synced');
        if (options?.successMessage) {
          setSaveNotice({ type: 'success', message: options.successMessage });
          setTimeout(() => setSaveNotice(null), options.successDurationMs ?? 4000);
        }
      })
      .catch((err) => {
        console.warn('Cloud sync error:', err);
        setSyncStatus('offline');
        setSaveNotice({
          type: 'error',
          message: options?.errorMessage || 'خطا در همگام‌سازی با سرور ابری؛ تغییرات در حافظه مرورگر ذخیره شد و به محض برقراری ارتباط ارسال می‌شود.'
        });
      });
  };

  const handleSavePublishedRange = (range: PublishedRange | null) => {
    hasUserEditedRef.current = true;
    publishedRangeRef.current = range;
    setPublishedRange(range);

    // During temporary preview mode, only adjust local preview range without modifying cloud/live roster
    if (isStagingPreviewRef.current) {
      return;
    }

    if (scheduleSyncTimeoutRef.current) {
      clearTimeout(scheduleSyncTimeoutRef.current);
      scheduleSyncTimeoutRef.current = null;
    }

    pushRosterChangeToCloud(
      { publishedRange: range },
      {
        errorMessage: 'خطا در ثبت وضعیت انتشار بازه زمانی در سرور ابری. لطفاً دوباره تلاش کنید.'
      }
    );
  };

  const handleToggleProcessSchedule = (enabled: boolean) => {
    hasUserEditedRef.current = true;
    showProcessScheduleRef.current = enabled;
    setShowProcessSchedule(enabled);
    pushRosterChangeToCloud(
      { showProcessSchedule: enabled },
      {
        successMessage: enabled
          ? 'برنامه و جدول پروسه‌ها در داشبورد فعال و در سرور ذخیره شد.'
          : 'برنامه پروسه‌ها از داشبورد برداشته شد و در سرور ثبت گردید.',
        successDurationMs: 3500,
        errorMessage: 'خطا در همگام‌سازی تغییر نمایش پروسه‌ها با سرور ابری.'
      }
    );
  };

  // --- IN-APP CONFIRMATION DIALOG & INLINE ERRORS (IFRAME-SAFE) ---
  const [confirmDialog, setConfirmDialog] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    tone: 'warning' | 'danger' | 'indigo';
    onConfirm: () => void;
  } | null>(null);
  const [passwordModalError, setPasswordModalError] = useState<string | null>(null);
  const [changePwdError, setChangePwdError] = useState<string | null>(null);

  // --- CHANGE PASSWORD MODAL STATE ---
  const [isChangePwdOpen, setChangePwdOpen] = useState(false);
  const [pwdForm, setPwdForm] = useState({ current: '', new: '', confirm: '' });

  // --- ADD PERSONNEL UI TOGGLE STATE ---
  const [isAddingShiftPerson, setIsAddingShiftPerson] = useState(false);
  const [isAddingSupervisor, setIsAddingSupervisor] = useState(false);

  const handleUnlockSettings = () => {
    if (settingsPassword === adminPassword) {
        setPasswordModalError(null);
        setIsOwner(true);
        setIsSettingsUnlocked(true);
        setShowAiAssistant(false);
        try {
          localStorage.setItem(STORAGE_KEYS.IS_OWNER, 'true');
          localStorage.setItem('shiftflow_show_ai_assistant', 'false');
        } catch (e) {
          console.error(e);
        }
        setSettingsPassword('');
        if (intendedTab === 'settings') {
          passwordModalSavedScrollYRef.current = 0;
          setIsPasswordModalOpen(false);
          setActiveTab('settings');
          window.scrollTo({ top: 0, left: 0, behavior: 'instant' as ScrollBehavior });
        } else {
          setIsPasswordModalOpen(false);
        }
        setIntendedTab('dashboard');
    } else {
        setPasswordModalError('رمز عبور وارد شده اشتباه است.');
    }
  };

  const handleLogoutOwner = () => {
    setIsOwner(false);
    setIsSettingsUnlocked(false);
    setActiveTab('dashboard');
    try {
      localStorage.removeItem(STORAGE_KEYS.IS_OWNER);
    } catch (e) {
      console.error(e);
    }
  };

  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const passwordModalSavedScrollYRef = useRef<number>(0);

  // Lock background scroll & prevent mobile browser autoFocus jump-to-bottom when Login modal opens
  useEffect(() => {
    if (!isPasswordModalOpen) return;
    const savedY = window.scrollY || document.documentElement.scrollTop || 0;
    passwordModalSavedScrollYRef.current = savedY;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    // Focus input without scrolling on desktop only; on mobile let user tap input so keyboard never jumps page
    let focusTimer: ReturnType<typeof setTimeout> | null = null;
    if (typeof window !== 'undefined' && window.innerWidth >= 768) {
      focusTimer = setTimeout(() => {
        try {
          passwordInputRef.current?.focus({ preventScroll: true });
        } catch {}
      }, 60);
    }

    return () => {
      if (focusTimer) clearTimeout(focusTimer);
      document.body.style.overflow = prevOverflow;
      requestAnimationFrame(() => {
        if (window.scrollY !== passwordModalSavedScrollYRef.current) {
          window.scrollTo({ top: passwordModalSavedScrollYRef.current, left: 0, behavior: 'instant' as ScrollBehavior });
        }
      });
    };
  }, [isPasswordModalOpen]);

  const handleClosePasswordModal = () => {
      setIsPasswordModalOpen(false);
      setSettingsPassword('');
      setPasswordModalError(null);
      setIntendedTab('dashboard');
  };

  const handleChangePassword = () => {
      if (pwdForm.current !== adminPassword) {
          setChangePwdError('رمز عبور فعلی اشتباه است.');
          return;
      }
      if (pwdForm.new.length < 4) {
          setChangePwdError('رمز عبور باید حداقل ۴ کاراکتر باشد.');
          return;
      }
      if (pwdForm.new !== pwdForm.confirm) {
          setChangePwdError('تکرار رمز عبور با رمز جدید مطابقت ندارد.');
          return;
      }

      hasUserEditedRef.current = true;
      setChangePwdError(null);
      adminPasswordRef.current = pwdForm.new;
      setAdminPassword(pwdForm.new);
      pushRosterChangeToCloud(
        { adminPassword: pwdForm.new },
        {
          successMessage: 'رمز عبور مدیریت با موفقیت تغییر کرد و در سرور ذخیره شد.',
          errorMessage: 'رمز عبور در مرورگر تغییر کرد اما ذخیره ابری ناموفق بود.'
        }
      );
      setChangePwdOpen(false);
      setPwdForm({ current: '', new: '', confirm: '' });
  };

  // --- CLOUD & SERVER DUAL SYNCHRONIZATION ---
  const [syncStatus, setSyncStatus] = useState<'synced' | 'syncing' | 'offline'>(() =>
    hasPendingCloudSync() ? 'offline' : 'syncing'
  );
  const [syncDetails, setSyncDetails] = useState<SyncStatusDetails>(() => ({
    serverConnected: false,
    firestoreConnected: false,
    lastSyncTime: null,
    channel: 'offline',
    hasUnsavedChanges: hasPendingCloudSync(),
  }));
  const [isForceSyncing, setIsForceSyncing] = useState(false);

  useEffect(() => {
    const unsub = subscribeSyncStatus((details) => {
      setSyncDetails(details);
      if (details.hasUnsavedChanges) {
        setSyncStatus('offline');
      } else if (details.firestoreConnected || details.serverConnected) {
        setSyncStatus('synced');
        setSaveNotice((prev) => (prev && prev.type === 'error' ? null : prev));
      } else if (details.isQuotaExhausted) {
        setSyncStatus('offline');
      }
    });
    return unsub;
  }, []);

  const handleForceSync = async () => {
    setIsForceSyncing(true);
    try {
      // If local edits failed to reach cloud earlier, retry uploading them instead of discarding them
      if (syncDetails.hasUnsavedChanges || hasPendingCloudSync()) {
        await handleManualSaveChanges();
        return;
      }
      const cloudData = await fetchLatestCloudRosterNow();
      if (cloudData) {
        let coveredSwapKeys: Set<string> | undefined;
        if (Array.isArray(cloudData.swapRequests)) {
          const prevSwapReqs = swapRequestsRef.current;
          coveredSwapKeys = getCoveredShiftKeysFromApprovedSwaps(prevSwapReqs, cloudData.swapRequests);
          dispatchSwapRequestNotifications(prevSwapReqs, cloudData.swapRequests, {
            personnelList: personnelListRef.current,
            schedule: scheduleRef.current,
            isOwner: isOwnerRef.current,
          });
          swapRequestsRef.current = cloudData.swapRequests;
          setSwapRequests(cloudData.swapRequests);
        }
        if (cloudData.schedule && Array.isArray(cloudData.schedule) && cloudData.schedule.length > 0) {
          const non1404 = cloudData.schedule.filter(s => !s.date.startsWith('1404'));
          const cleanSchedule = non1404.length > 0 ? non1404 : SCHEDULE_DATA;
          const normalizedSchedule = cleanSchedule.map(entry => {
            const parts = entry.date.split('/');
            if (parts.length === 3) {
              const y = parseInt(parts[0], 10);
              const m = parseInt(parts[1], 10);
              const d = parseInt(parts[2], 10);
              if (y && m && d) {
                const correctDay = getDayNameForJalali(y, m, d);
                if (entry.dayName !== correctDay) {
                  return { ...entry, dayName: correctDay };
                }
              }
            }
            return entry;
          });
          const cloudPersonnel = (cloudData.personnelList && Array.isArray(cloudData.personnelList) && cloudData.personnelList.length > 0)
            ? cloudData.personnelList
            : personnelListRef.current;
          const { updated } = upgradeToVibrantPersonnel(cloudPersonnel);
          const { unifiedShifts, unifiedPersonnel } = unifyPersonnelAndShifts(normalizedSchedule, updated, updated);
          dispatchScheduleChangeNotifications(scheduleRef.current, unifiedShifts, {
            personnelList: unifiedPersonnel,
            isOwner: isOwnerRef.current,
            skipShiftKeys: coveredSwapKeys,
          });
          setLocalScheduleFingerprint(unifiedShifts);
          scheduleRef.current = unifiedShifts;
          personnelListRef.current = unifiedPersonnel;
          setSchedule(unifiedShifts);
          setPersonnelList(unifiedPersonnel);
        } else if (cloudData.personnelList && Array.isArray(cloudData.personnelList) && cloudData.personnelList.length > 0) {
          const { updated } = upgradeToVibrantPersonnel(cloudData.personnelList);
          const { unifiedPersonnel } = unifyPersonnelAndShifts([], updated, []);
          personnelListRef.current = unifiedPersonnel;
          setPersonnelList(unifiedPersonnel);
        }
        if (cloudData.unlockedMonths && Array.isArray(cloudData.unlockedMonths)) {
          unlockedMonthsRef.current = cloudData.unlockedMonths;
          setUnlockedMonths(cloudData.unlockedMonths);
        }
        if (Array.isArray(cloudData.lockedPayrollMonths)) {
          lockedPayrollMonthsRef.current = cloudData.lockedPayrollMonths;
          setLockedPayrollMonths(cloudData.lockedPayrollMonths);
        }
        if (cloudData.publishedRange !== undefined) {
          publishedRangeRef.current = cloudData.publishedRange;
          setPublishedRange(cloudData.publishedRange);
        }
        if (cloudData.adminPassword) {
          adminPasswordRef.current = cloudData.adminPassword;
          setAdminPassword(cloudData.adminPassword);
        }
        if (cloudData.dailyProcesses) {
          dailyProcessesRef.current = cloudData.dailyProcesses;
          setDailyProcesses(cloudData.dailyProcesses);
        }
        if (cloudData.processDefinitions) {
          processDefinitionsRef.current = cloudData.processDefinitions;
          setProcessDefinitions(cloudData.processDefinitions);
        }
        if (cloudData.showProcessSchedule !== undefined) {
          showProcessScheduleRef.current = cloudData.showProcessSchedule;
          setShowProcessSchedule(cloudData.showProcessSchedule);
        }
        hasCloudHydratedRef.current = true;
        persistAllToLocalStorage({}, cloudData.updatedAt || new Date().toISOString());
        setSyncStatus('synced');
        setSaveNotice({
          type: 'success',
          message: 'همگام‌سازی مستقیم با سرور با موفقیت انجام شد و جدیدترین داده‌ها دریافت گردید.'
        });
        setTimeout(() => setSaveNotice(null), 4000);
      } else {
        await saveCloudRoster(buildCloudRosterSnapshot());
        setSyncStatus('synced');
        setSaveNotice({
          type: 'success',
          message: 'اتصال با سرور واسط برقرار شد و آخرین اطلاعات برنامه همگام‌سازی گردید.'
        });
        setTimeout(() => setSaveNotice(null), 4000);
      }
    } catch (err) {
      console.warn('Force sync error:', err);
      setSyncStatus('offline');
    } finally {
      setIsForceSyncing(false);
    }
  };

  const [isCloudLoading, setIsCloudLoading] = useState<boolean>(() => !hasInitialCachedScheduleRef.current);
  const isRemoteUpdateRef = useRef(false);
  const isInitialLoadCompletedRef = useRef(false);
  const hasCloudHydratedRef = useRef(false);
  const hasUserEditedRef = useRef(false);
  const hasUserEditedScheduleRef = useRef(false);

  // Safety fallback: Never keep the user waiting longer than 3.5s if network is lagging
  useEffect(() => {
    const timer = setTimeout(() => {
      setIsCloudLoading(false);
      isInitialLoadCompletedRef.current = true;
    }, 3500);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    setLocalScheduleFingerprint(schedule);
  }, []);

  // Subscribe to real-time updates from Server & Firestore
  useEffect(() => {
    const unsubscribe = subscribeToCloudRoster(
      (cloudData) => {
        if (isStagingPreviewRef.current) {
          console.log('Skipping cloud sync override while user is in staging preview');
          return;
        }
        isRemoteUpdateRef.current = true;

        let coveredSwapKeys: Set<string> | undefined;
        if (Array.isArray(cloudData.swapRequests)) {
          const prevSwapReqs = swapRequestsRef.current;
          coveredSwapKeys = getCoveredShiftKeysFromApprovedSwaps(prevSwapReqs, cloudData.swapRequests);
          dispatchSwapRequestNotifications(prevSwapReqs, cloudData.swapRequests, {
            personnelList: personnelListRef.current,
            schedule: scheduleRef.current,
            isOwner: isOwnerRef.current,
          });
          swapRequestsRef.current = cloudData.swapRequests;
          setSwapRequests(cloudData.swapRequests);
          try {
            localStorage.setItem(STORAGE_KEYS.SWAP_REQUESTS, JSON.stringify(cloudData.swapRequests));
          } catch (e) {
            console.error('LocalStorage error', e);
          }
        }

        if (cloudData.schedule && Array.isArray(cloudData.schedule) && cloudData.schedule.length > 0) {
          const non1404 = cloudData.schedule.filter(s => !s.date.startsWith('1404'));
          const cleanSchedule = non1404.length > 0 ? non1404 : SCHEDULE_DATA;

          // Mathematically calculate and normalize dayName for every shift based on exact Jalali date
          const normalizedSchedule = cleanSchedule.map(entry => {
            const parts = entry.date.split('/');
            if (parts.length === 3) {
              const y = parseInt(parts[0], 10);
              const m = parseInt(parts[1], 10);
              const d = parseInt(parts[2], 10);
              if (y && m && d) {
                const correctDay = getDayNameForJalali(y, m, d);
                if (entry.dayName !== correctDay) {
                  return { ...entry, dayName: correctDay };
                }
              }
            }
            return entry;
          });

          const cloudPersonnel = (cloudData.personnelList && Array.isArray(cloudData.personnelList) && cloudData.personnelList.length > 0) 
            ? cloudData.personnelList 
            : personnelListRef.current;
          const { updated } = upgradeToVibrantPersonnel(cloudPersonnel);
          const { unifiedShifts, unifiedPersonnel } = unifyPersonnelAndShifts(normalizedSchedule, updated, updated);
          if (hasCloudHydratedRef.current || hasInitialCachedScheduleRef.current) {
            dispatchScheduleChangeNotifications(scheduleRef.current, unifiedShifts, {
              personnelList: unifiedPersonnel,
              isOwner: isOwnerRef.current,
              skipShiftKeys: coveredSwapKeys,
            });
          }
          setLocalScheduleFingerprint(unifiedShifts);
          scheduleRef.current = unifiedShifts;
          personnelListRef.current = unifiedPersonnel;
          setSchedule(unifiedShifts);
          setPersonnelList(unifiedPersonnel);
          try {
            localStorage.setItem(STORAGE_KEYS.SCHEDULE, JSON.stringify(unifiedShifts));
            localStorage.setItem(STORAGE_KEYS.PERSONNEL, JSON.stringify(unifiedPersonnel));
          } catch (e) {
            console.error('LocalStorage error', e);
          }
        } else if (cloudData.personnelList && Array.isArray(cloudData.personnelList) && cloudData.personnelList.length > 0) {
          const { updated } = upgradeToVibrantPersonnel(cloudData.personnelList);
          const { unifiedPersonnel } = unifyPersonnelAndShifts([], updated, []);
          setPersonnelList(unifiedPersonnel);
          try {
            localStorage.setItem(STORAGE_KEYS.PERSONNEL, JSON.stringify(unifiedPersonnel));
          } catch (e) {
            console.error('LocalStorage error', e);
          }
        }
        if (cloudData.unlockedMonths && Array.isArray(cloudData.unlockedMonths)) {
          unlockedMonthsRef.current = cloudData.unlockedMonths;
          setUnlockedMonths(cloudData.unlockedMonths);
          try {
            localStorage.setItem(STORAGE_KEYS.LOCKED, JSON.stringify(cloudData.unlockedMonths));
          } catch (e) {
            console.error('LocalStorage error', e);
          }
        }
        if (Array.isArray(cloudData.lockedPayrollMonths)) {
          lockedPayrollMonthsRef.current = cloudData.lockedPayrollMonths;
          setLockedPayrollMonths(cloudData.lockedPayrollMonths);
          try {
            localStorage.setItem(STORAGE_KEYS.LOCKED_PAYROLL, JSON.stringify(cloudData.lockedPayrollMonths));
          } catch (e) {
            console.error('LocalStorage error', e);
          }
        }
        if (cloudData.publishedRange !== undefined) {
          publishedRangeRef.current = cloudData.publishedRange;
          setPublishedRange(cloudData.publishedRange);
          try {
            if (cloudData.publishedRange && cloudData.publishedRange.isActive) {
              localStorage.setItem(STORAGE_KEYS.PUBLISHED_RANGE, JSON.stringify(cloudData.publishedRange));
            } else {
              localStorage.removeItem(STORAGE_KEYS.PUBLISHED_RANGE);
            }
          } catch (e) {
            console.error('LocalStorage error', e);
          }
        }
        if (cloudData.adminPassword) {
          adminPasswordRef.current = cloudData.adminPassword;
          setAdminPassword(cloudData.adminPassword);
          try {
            localStorage.setItem(STORAGE_KEYS.PASSWORD, cloudData.adminPassword);
          } catch (e) {
            console.error('LocalStorage error', e);
          }
        }
        if (cloudData.dailyProcesses) {
          dailyProcessesRef.current = cloudData.dailyProcesses;
          setDailyProcesses(cloudData.dailyProcesses);
          try {
            localStorage.setItem(STORAGE_KEYS.DAILY_PROCESSES, JSON.stringify(cloudData.dailyProcesses));
          } catch (e) {
            console.error('LocalStorage error', e);
          }
        }
        if (cloudData.processDefinitions) {
          processDefinitionsRef.current = cloudData.processDefinitions;
          setProcessDefinitions(cloudData.processDefinitions);
          try {
            localStorage.setItem(STORAGE_KEYS.PROCESS_DEFINITIONS, JSON.stringify(cloudData.processDefinitions));
          } catch (e) {
            console.error('LocalStorage error', e);
          }
        }
        if (cloudData.showProcessSchedule !== undefined) {
          showProcessScheduleRef.current = cloudData.showProcessSchedule;
          setShowProcessSchedule(cloudData.showProcessSchedule);
          try {
            localStorage.setItem(STORAGE_KEYS.SHOW_PROCESS_SCHEDULE, String(cloudData.showProcessSchedule));
          } catch (e) {
            console.error('LocalStorage error', e);
          }
        }

        if (cloudData.updatedAt) {
          try {
            localStorage.setItem(STORAGE_KEYS.UPDATED_AT, cloudData.updatedAt);
          } catch {}
        }

        setSyncStatus(hasPendingCloudSync() ? 'offline' : 'synced');
        hasCloudHydratedRef.current = true;
        isInitialLoadCompletedRef.current = true;
        setIsCloudLoading(false);

        // Reset remote update lock after state propagation
        setTimeout(() => {
          isRemoteUpdateRef.current = false;
        }, 150);
      },
      // Never overwrite remote cloud state from an unedited browser tab on initial empty/quota response
      () => {
        isInitialLoadCompletedRef.current = true;
        setIsCloudLoading(false);
        setSyncStatus(hasPendingCloudSync() ? 'offline' : 'synced');
        if (hasUserEditedRef.current && scheduleRef.current && scheduleRef.current.length > 0) {
          saveCloudRoster(buildCloudRosterSnapshot()).catch(() => {});
        }
      },
      (error) => {
        console.warn('Firestore subscription offline or waiting:', error);
        setSyncStatus('offline');
        isInitialLoadCompletedRef.current = true;
        setIsCloudLoading(false);
      }
    );

    return () => {
      unsubscribe();
    };
  }, []);

  // LocalStorage backup whenever state updates (never overwrite empty/new browser storage before hydration/edit, and never leak staging preview or reset states)
  useEffect(() => {
    if (isStagingPreviewRef.current || isStagingPreview || isResettingRef.current) {
      return;
    }
    if (!hasCloudHydratedRef.current && !hasUserEditedRef.current) {
      return;
    }
    persistAllToLocalStorage();
  }, [schedule, personnelList, unlockedMonths, publishedRange, dailyProcesses, processDefinitions, showProcessSchedule, swapRequests, adminPassword, isStagingPreview]);

  // --- MANUAL SAVE & APPLY CHANGES (SETTINGS) ---
  const [isSavingChanges, setIsSavingChanges] = useState(false);
  const [saveNotice, setSaveNotice] = useState<{ type: 'success' | 'error'; message: string } | null>(null);

  const handleManualSaveChanges = async () => {
    hasUserEditedRef.current = true;
    hasUserEditedScheduleRef.current = true;
    setIsSavingChanges(true);
    setSaveNotice(null);
    try {
      // Clear any pending debounced schedule/color timers
      if (scheduleSyncTimeoutRef.current) {
        clearTimeout(scheduleSyncTimeoutRef.current);
        scheduleSyncTimeoutRef.current = null;
      }
      if (colorSyncTimeoutRef.current) {
        clearTimeout(colorSyncTimeoutRef.current);
        colorSyncTimeoutRef.current = null;
      }

      // 1. Ensure distinct non-duplicate colors using live personnelListRef
      const distinctPersonnel = ensureUniquePersonnelColors(personnelListRef.current);
      personnelListRef.current = distinctPersonnel;
      setPersonnelList(distinctPersonnel);

      // 2. Automatically synchronize supervisors with calendar and dashboard
      const activeSupervisors = distinctPersonnel
        .filter(p => p.roles.includes('Supervisor') && p.isActive)
        .map(p => p.name);

      let finalSchedule = scheduleRef.current;
      if (activeSupervisors.length > 0) {
        if (activeSupervisors.length === 1) {
          // If exactly 1 active supervisor, assign them to all shifts in the calendar
          finalSchedule = finalSchedule.map(entry => ({
            ...entry,
            onCallPerson: activeSupervisors[0]
          }));
        } else {
          // If multiple active supervisors, reconcile any missing or obsolete supervisors
          const activeSet = new Set(activeSupervisors);
          const needsSupervisorReconcile = finalSchedule.some(
            s => !s.onCallPerson || !activeSet.has(s.onCallPerson)
          );

          if (needsSupervisorReconcile) {
            let supIndex = 0;
            finalSchedule = finalSchedule.map((entry, idx) => {
              if (entry.dayName === 'شنبه' && idx > 0) {
                supIndex = (supIndex + 1) % activeSupervisors.length;
              }
              return {
                ...entry,
                onCallPerson: activeSet.has(entry.onCallPerson) ? entry.onCallPerson : activeSupervisors[supIndex]
              };
            });
          }
        }
        scheduleRef.current = finalSchedule;
        setSchedule(finalSchedule);
      }

      setLocalScheduleFingerprint(finalSchedule);

      // 3. Immediately persist all state keys to localStorage
      persistAllToLocalStorage({
        schedule: finalSchedule,
        personnelList: distinctPersonnel,
      });

      // 4. Immediately commit to Cloud & Relay
      setSyncStatus('syncing');
      await saveCloudRoster(buildCloudRosterSnapshot({
        schedule: finalSchedule,
        personnelList: distinctPersonnel,
      }));

      setSyncStatus('synced');
      setSaveNotice({
        type: 'success',
        message: 'تمامی تغییرات، رنگ‌های اختصاصی و سرپرستان با موفقیت در فضای ابری ذخیره شده و در داشبورد اعمال گردید.'
      });

      setTimeout(() => {
        setSaveNotice(null);
      }, 5000);
    } catch (err) {
      console.error('Manual save failed:', err);
      setSyncStatus('offline');
      setSaveNotice({
        type: 'error',
        message: 'خطا در برقراری ارتباط با سرور ابری. تغییرات در حافظه مرورگر ذخیره شد، لطفاً اتصال اینترنت را بررسی کنید.'
      });
    } finally {
      setIsSavingChanges(false);
    }
  };


  // Calendar State - Defaults to today's Iranian date
  const [currentYear, setCurrentYear] = useState(() => {
    const today = getTodayPersianParts();
    return today.year || 1405;
  });
  const [monthIndex, setMonthIndex] = useState(() => {
    const today = getTodayPersianParts();
    return today.monthIndex >= 0 ? today.monthIndex : 5;
  });
  const hasUserNavigatedMonthRef = useRef(false);
  
  // Sync calendar to today's Persian month once schedule hydrates from cloud
  // (prevents getting stuck on an older fallback month in fresh/cleared browsers)
  useEffect(() => {
    if (hasUserNavigatedMonthRef.current) return;

    const today = getTodayPersianParts();
    const currentMonthPrefix = `${today.year}/${today.month}/`;
    const hasTodayMonth = schedule.some(s => s.date.startsWith(currentMonthPrefix));

    if (hasTodayMonth) {
      setCurrentYear(today.year);
      setMonthIndex(today.monthIndex);
      return;
    }

    // Fallback 1: If device clock year differs slightly, still prefer the same Persian month if present
    const sameMonthEntries = schedule
      .filter(s => s.date.includes(`/${today.month}/`))
      .sort((a, b) => a.date.localeCompare(b.date));
    if (sameMonthEntries.length > 0) {
      const latestSameMonth = sameMonthEntries[sameMonthEntries.length - 1].date;
      const yNum = parseInt(latestSameMonth.split('/')[0], 10);
      if (yNum) setCurrentYear(yNum);
      setMonthIndex(today.monthIndex);
      return;
    }

    // Fallback 2: Only after cloud loading completes, fall back to the latest available month in schedule
    if (!isCloudLoading && schedule.length > 0) {
      const sorted = [...schedule].sort((a, b) => a.date.localeCompare(b.date));
      const latestDate = sorted[sorted.length - 1].date;
      const [y, m] = latestDate.split('/');
      const yNum = parseInt(y, 10);
      const idx = MONTHS.findIndex(mObj => mObj.code === m);
      if (yNum) setCurrentYear(yNum);
      if (idx !== -1) setMonthIndex(idx);
    }
  }, [schedule, isCloudLoading]);

  const handleNavigateToToday = () => {
    hasUserNavigatedMonthRef.current = true;
    const today = getTodayPersianParts();
    setCurrentYear(today.year);
    setMonthIndex(today.monthIndex);
  };

  const [isReportModalOpen, setIsReportModalOpen] = useState(false);
  
  // Derived
  const currentMonth = MONTHS[monthIndex % MONTHS.length];
  const currentMonthKey = `${currentYear}/${currentMonth.code}`;
  
  // If a month is NOT in the unlocked list, it is LOCKED.
  const isCurrentMonthLocked = !unlockedMonths.includes(currentMonthKey);
  
  // Helpers
  const shiftWorkers = personnelList.filter(p => p.isActive && p.roles.includes('Shift')).map(p => p.name);
  const supervisors = personnelList.filter(p => p.isActive && p.roles.includes('Supervisor')).map(p => p.name);
  // All eligible personnel who can be placed in day or night shifts (including supervisors)
  const allEligibleShiftWorkers = useMemo(() => {
    return Array.from(new Set([...shiftWorkers, ...supervisors]));
  }, [shiftWorkers, supervisors]);

  // Available months across schedule
  const availableMonths = useMemo(() => {
    return Array.from(new Set(schedule.map(s => s.date.substring(0, 7)))).sort();
  }, [schedule]);

  const [openChatSignal, setOpenChatSignal] = useState(0);
  const [externalChatPrompt, setExternalChatPrompt] = useState<ExternalChatPromptRequest | null>(null);
  const [stagingMeta, setStagingMeta] = useState<{ source: string; rangeText?: string } | null>(null);
  const [backupBeforeStaging, setBackupBeforeStaging] = useState<{
    schedule: ShiftEntry[];
    personnel: Personnel[];
    unlockedMonths: string[];
    publishedRange: PublishedRange | null;
  } | null>(null);

  const handleStagePreview = (data: AppData, meta?: { source: string; rangeText?: string }) => {
    // Only take snapshot of original state before the first staging starts
    if (!isStagingPreviewRef.current) {
      setBackupBeforeStaging({
        schedule: scheduleRef.current,
        personnel: personnelListRef.current,
        unlockedMonths: unlockedMonthsRef.current,
        publishedRange: publishedRangeRef.current
      });
    }

    setIsStagingPreview(true);
    isStagingPreviewRef.current = true;
    setStagingMeta(meta || { source: 'فایل ورودی' });

    const rawSched = data.schedule || scheduleRef.current;
    const non1404 = rawSched.filter(s => !s.date.startsWith('1404'));
    const incomingStaff = data.personnel || [];
    const { unifiedShifts, unifiedPersonnel } = unifyPersonnelAndShifts(non1404, incomingStaff, personnelListRef.current);

    if (incomingStaff.length > 0) {
      personnelListRef.current = unifiedPersonnel;
      setPersonnelList(unifiedPersonnel);
    }

    if (unifiedShifts.length > 0) {
      scheduleRef.current = unifiedShifts;
      setSchedule(unifiedShifts);

      // Prefer the explicit range of the newly imported file (from data.publishedRange or meta.rangeText)
      let targetRange: PublishedRange | null = null;
      if (data.publishedRange && data.publishedRange.isActive) {
        targetRange = data.publishedRange;
      } else if (meta?.rangeText) {
        const rangeMatches = meta.rangeText.match(/(\d{4}\/\d{2}\/\d{2})/g);
        if (rangeMatches && rangeMatches.length >= 2) {
          const f = rangeMatches[0].split('/');
          const l = rangeMatches[1].split('/');
          targetRange = {
            isActive: true,
            from: { year: f[0], month: f[1], day: f[2] },
            to: { year: l[0], month: l[1], day: l[2] }
          };
        }
      }

      if (!targetRange) {
        const sortedDates = [...unifiedShifts].sort((a, b) => a.date.localeCompare(b.date));
        const firstDate = sortedDates[0].date.split('/');
        const lastDate = sortedDates[sortedDates.length - 1].date.split('/');

        targetRange = {
          isActive: true,
          from: { year: firstDate[0], month: firstDate[1], day: firstDate[2] },
          to: { year: lastDate[0], month: lastDate[1], day: lastDate[2] }
        };
      }

      publishedRangeRef.current = targetRange;
      setPublishedRange(targetRange);

      const useEndMonth =
        targetRange.from.month !== targetRange.to.month &&
        parseInt(targetRange.from.day, 10) >= 20;
      const focusDate = useEndMonth ? targetRange.to : targetRange.from;
      const yNum = parseInt(focusDate.year, 10);
      const mIdx = MONTHS.findIndex(mObj => mObj.code === focusDate.month);
      hasUserNavigatedMonthRef.current = true;
      if (yNum) setCurrentYear(yNum);
      if (mIdx !== -1) setMonthIndex(mIdx);
    }

    setActiveTab('dashboard');
  };

  const handleSaveStagingFinal = async () => {
    setLocalScheduleFingerprint(scheduleRef.current);
    setIsStagingPreview(false);
    isStagingPreviewRef.current = false;
    setStagingMeta(null);
    setBackupBeforeStaging(null);
    await handleManualSaveChanges();
  };

  const handleCancelStaging = () => {
    if (backupBeforeStaging) {
      scheduleRef.current = backupBeforeStaging.schedule;
      personnelListRef.current = backupBeforeStaging.personnel;
      unlockedMonthsRef.current = backupBeforeStaging.unlockedMonths;
      publishedRangeRef.current = backupBeforeStaging.publishedRange;
      setLocalScheduleFingerprint(backupBeforeStaging.schedule);
      setSchedule(backupBeforeStaging.schedule);
      setPersonnelList(backupBeforeStaging.personnel);
      setUnlockedMonths(backupBeforeStaging.unlockedMonths);
      setPublishedRange(backupBeforeStaging.publishedRange);
    }
    setIsStagingPreview(false);
    isStagingPreviewRef.current = false;
    setStagingMeta(null);
    setBackupBeforeStaging(null);
    setSaveNotice({
      type: 'success',
      message: 'پیش‌نمایش لغو شد و اطلاعات به حالت قبلی بازگشت.'
    });
    setTimeout(() => setSaveNotice(null), 4000);
  };



  // --- SWAP & EDIT TOOL STATE ---
  const [swapTool, setSwapTool] = useState<{
    date: string;
    shiftType: 'Day' | 'Night';
    targetPerson: string;
    supervisorTarget: string;
  }>({
    date: '',
    shiftType: 'Day',
    targetPerson: '',
    supervisorTarget: ''
  });
  
  // New state for 2-step verification
  const [isSwapReady, setIsSwapReady] = useState(false);

  const [editViewMonth, setEditViewMonth] = useState<string>(''); // For full month edit view
  const [swapMessage, setSwapMessage] = useState<{type: 'error' | 'success' | 'info', text: string} | null>(null);

  // Helper to reset swap state when inputs change
  const updateSwapTool = (updates: Partial<typeof swapTool>) => {
    setSwapTool(prev => ({ ...prev, ...updates }));
    setIsSwapReady(false); // Reset readiness
    setSwapMessage(null);  // Clear messages
  };

  // --- PERSONNEL MANAGEMENT ---
  const [newPersonName, setNewPersonName] = useState('');
  
  const handleStartAddingPersonnel = (role: 'Shift' | 'Supervisor') => {
    setNewPersonName('');
    if (role === 'Shift') {
      setIsAddingShiftPerson(true);
      setIsAddingSupervisor(false);
    } else {
      setIsAddingSupervisor(true);
      setIsAddingShiftPerson(false);
    }
  };

  const handleAddPersonnel = (role: 'Shift' | 'Supervisor') => {
    const trimmedName = newPersonName.trim();
    if (!trimmedName) return;
    if (personnelListRef.current.some(p => p.name.trim() === trimmedName)) {
        setSaveNotice({ type: 'error', message: 'این نام قبلا ثبت شده است.' });
        setTimeout(() => setSaveNotice(null), 3500);
        return;
    }
    
    // Automatically assign next distinct non-duplicate color from palette
    const assignedColor = getNextPersonnelColor(personnelList);
    const newPerson: Personnel = {
      name: trimmedName,
      roles: [role],
      isActive: true,
      color: assignedColor
    };

    const updatedList = [...personnelListRef.current, newPerson];
    hasUserEditedRef.current = true;
    personnelListRef.current = updatedList;
    setPersonnelList(updatedList);
    setNewPersonName('');

    let nextSchedOverride: ShiftEntry[] | undefined;

    // Close the add form
    if (role === 'Shift') {
      setIsAddingShiftPerson(false);
    } else {
      setIsAddingSupervisor(false);
      // Auto-assign to schedule if this is the only active supervisor or if existing shifts have missing/orphaned supervisors
      const activeSupervisors = updatedList
        .filter(p => p.roles.includes('Supervisor') && p.isActive)
        .map(p => p.name);

      const prevSched = scheduleRef.current;
      let nextSched = prevSched;
      if (activeSupervisors.length === 1) {
        nextSched = prevSched.map(entry => ({
          ...entry,
          onCallPerson: trimmedName
        }));
      } else {
        nextSched = prevSched.map(entry => {
          if (!entry.onCallPerson || !activeSupervisors.includes(entry.onCallPerson)) {
            return { ...entry, onCallPerson: trimmedName };
          }
          return entry;
        });
      }
      hasUserEditedScheduleRef.current = true;
      scheduleRef.current = nextSched;
      setLocalScheduleFingerprint(nextSched);
      setSchedule(nextSched);
      nextSchedOverride = nextSched;
    }

    pushRosterChangeToCloud(
      nextSchedOverride ? { personnelList: updatedList, schedule: nextSchedOverride } : { personnelList: updatedList }
    );
  };

  const handleColorChange = (name: string, newColor: string) => {
    hasUserEditedRef.current = true;
    const updatedList = personnelListRef.current.map(p => {
      if (p.name === name) {
        return { ...p, color: newColor };
      }
      return p;
    });
    personnelListRef.current = updatedList;
    setPersonnelList(updatedList);
    persistAllToLocalStorage({ personnelList: updatedList });

    if (colorSyncTimeoutRef.current) {
      clearTimeout(colorSyncTimeoutRef.current);
    }
    setSyncStatus('syncing');
    colorSyncTimeoutRef.current = setTimeout(() => {
      colorSyncTimeoutRef.current = null;
      saveCloudRoster(buildCloudRosterSnapshot({ personnelList: personnelListRef.current }))
        .then(() => setSyncStatus('synced'))
        .catch(() => {
          setSyncStatus('offline');
        });
    }, 300);
  };

  const handleSkillLevelChange = (name: string, skillLevel: SkillLevel) => {
    hasUserEditedRef.current = true;
    const updatedList = personnelListRef.current.map((p) =>
      p.name === name ? { ...p, skillLevel } : p
    );
    personnelListRef.current = updatedList;
    setPersonnelList(updatedList);
    persistAllToLocalStorage({ personnelList: updatedList });
    pushRosterChangeToCloud(
      { personnelList: updatedList },
      {
        successMessage: `سطح مهارت ${name} به «${SKILL_LEVEL_LABELS[skillLevel]}» تغییر یافت و ذخیره شد.`,
        successDurationMs: 3500,
      }
    );
  };

  const handleRemovePersonnel = (name: string) => {
    hasUserEditedRef.current = true;
    hasUserEditedScheduleRef.current = true;
    const remainingPersonnel = personnelListRef.current.filter(p => p.name !== name);
    personnelListRef.current = remainingPersonnel;
    setPersonnelList(remainingPersonnel);

    const remainingSupervisors = remainingPersonnel
      .filter(p => p.roles.includes('Supervisor') && p.isActive)
      .map(p => p.name);

    const remainingShiftWorkers = remainingPersonnel
      .filter(p => p.roles.includes('Shift') && p.isActive)
      .map(p => p.name);

    // Automatically reassign shifts so orphaned names never linger in schedule or dashboard
    const nextSched = scheduleRef.current.map(entry => {
      let item = { ...entry };
      if (item.onCallPerson === name) {
        item.onCallPerson = remainingSupervisors.length > 0 ? remainingSupervisors[0] : 'نامشخص';
      }
      if (item.dayShiftPerson === name) {
        item.dayShiftPerson = remainingShiftWorkers.length > 0 ? remainingShiftWorkers[0] : 'نامشخص';
      }
      if (item.nightShiftPerson === name) {
        item.nightShiftPerson = remainingShiftWorkers.length > 0 ? remainingShiftWorkers[0] : 'نامشخص';
      }
      if (item.extraDayPersons && item.extraDayPersons.includes(name)) {
        item.extraDayPersons = item.extraDayPersons.filter(p => p !== name);
      }
      if (item.extraNightPersons && item.extraNightPersons.includes(name)) {
        item.extraNightPersons = item.extraNightPersons.filter(p => p !== name);
      }
      return item;
    });
    scheduleRef.current = nextSched;
    setLocalScheduleFingerprint(nextSched);
    setSchedule(nextSched);

    pushRosterChangeToCloud({
      personnelList: remainingPersonnel,
      schedule: nextSched,
    });
  };
  
  const handleToggleActive = (name: string) => {
      hasUserEditedRef.current = true;
      const updatedList = personnelListRef.current.map(p => 
          p.name === name ? { ...p, isActive: !p.isActive } : p
      );
      personnelListRef.current = updatedList;
      setPersonnelList(updatedList);

      const activeSupervisors = updatedList
        .filter(p => p.roles.includes('Supervisor') && p.isActive)
        .map(p => p.name);

      let nextSchedOverride: ShiftEntry[] | undefined;
      if (activeSupervisors.length > 0) {
        const nextSched = scheduleRef.current.map(entry => {
          if (!activeSupervisors.includes(entry.onCallPerson)) {
            return { ...entry, onCallPerson: activeSupervisors[0] };
          }
          return entry;
        });
        hasUserEditedScheduleRef.current = true;
        scheduleRef.current = nextSched;
        setLocalScheduleFingerprint(nextSched);
        setSchedule(nextSched);
        nextSchedOverride = nextSched;
      }

      pushRosterChangeToCloud(
        nextSchedOverride ? { personnelList: updatedList, schedule: nextSchedOverride } : { personnelList: updatedList }
      );
  };

  const movePersonnel = (name: string, direction: 'up' | 'down', roleFilter: 'Shift' | 'Supervisor') => {
    const prev = personnelListRef.current;
    const relevantNames = prev
      .filter(p => p.roles.includes(roleFilter))
      .map(p => p.name);

    const currentIndexInRelevant = relevantNames.indexOf(name);
    if (currentIndexInRelevant === -1) return;

    if (direction === 'up' && currentIndexInRelevant === 0) return;
    if (direction === 'down' && currentIndexInRelevant === relevantNames.length - 1) return;

    const swapTargetName = direction === 'up' 
      ? relevantNames[currentIndexInRelevant - 1]
      : relevantNames[currentIndexInRelevant + 1];

    const realIndexA = prev.findIndex(p => p.name === name);
    const realIndexB = prev.findIndex(p => p.name === swapTargetName);

    if (realIndexA === -1 || realIndexB === -1) return;

    const newList = [...prev];
    [newList[realIndexA], newList[realIndexB]] = [newList[realIndexB], newList[realIndexA]];
    hasUserEditedRef.current = true;
    personnelListRef.current = newList;
    setPersonnelList(newList);
    pushRosterChangeToCloud({ personnelList: newList });
  };

  // --- SCHEDULING LOGIC ---
  const handleNextMonth = () => {
    const nextIdx = monthIndex + 1;
    const nextMonthObj = MONTHS[nextIdx % MONTHS.length];
    let nextYear = currentYear;
    if (currentMonth.code === '12' && nextMonthObj.code === '01') {
        nextYear = currentYear + 1;
    }
    
    const nextMonthKey = `${nextYear}/${nextMonthObj.code}`;
    const isNextLocked = !unlockedMonths.includes(nextMonthKey);
    const currentSched = scheduleRef.current;
    const existingDays = currentSched.filter(s => s.date.includes(`${nextYear}/${nextMonthObj.code}/`));
    const daysInNextMonth = getDaysInPersianMonth(nextMonthObj.code);

    if (!isNextLocked && existingDays.length < daysInNextMonth) {
             let startDayIndex = 6; 
             if (currentSched.length > 0) {
                 const lastEntry = currentSched[currentSched.length - 1];
                 const lastDayName = lastEntry.dayName;
                 const weekDays = ['شنبه', 'یک‌شنبه', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنج‌شنبه', 'جمعه'];
                 const lastDayIdx = weekDays.indexOf(lastDayName);
                 startDayIndex = (lastDayIdx + 1) % 7;
             }
             const newMonthData = generateNextMonth(
                 currentSched, 
                 nextYear, 
                 nextMonthObj.code, 
                 startDayIndex, 
                 personnelListRef.current,
                 daysInNextMonth
             );
             const updated = [...currentSched, ...newMonthData];
             setSchedule(updated);
             syncUpdatedSchedule(updated);
    }

    hasUserNavigatedMonthRef.current = true;
    setMonthIndex(nextIdx % MONTHS.length);
    if (nextYear !== currentYear) setCurrentYear(nextYear);
  };

  // Manual Generation from Settings
  const handleManualAddNextMonth = () => {
      const currentSched = scheduleRef.current;
      if (currentSched.length === 0) return;

      const sortedSched = [...currentSched].sort((a, b) => a.date.localeCompare(b.date));
      const lastEntry = sortedSched[sortedSched.length - 1];
      const lastDateParts = lastEntry.date.split('/');
      const lastYear = parseInt(lastDateParts[0]);
      const lastMonth = parseInt(lastDateParts[1]);

      let nextYear = lastYear;
      let nextMonth = lastMonth + 1;
      if (nextMonth > 12) {
          nextMonth = 1;
          nextYear++;
      }
      const nextMonthCode = String(nextMonth).padStart(2, '0');
      const nextMonthName = MONTHS.find(m => m.code === nextMonthCode)?.name || 'نامشخص';
      const daysInNextMonth = getDaysInPersianMonth(nextMonthCode);

      const exists = sortedSched.some(s => s.date.startsWith(`${nextYear}/${nextMonthCode}`));
      if (exists) {
          setSaveNotice({ type: 'error', message: 'بخشی از برنامه این ماه قبلا تولید شده است.' });
          setTimeout(() => setSaveNotice(null), 4000);
          return;
      }

      setConfirmDialog({
          title: `تولید برنامه ${nextMonthName} ${toPersianDigits(nextYear)}`,
          message: `آیا می‌خواهید برنامه شیفت برای ماه ${nextMonthName} ${toPersianDigits(nextYear)} به‌صورت هوشمند تولید و در سرور ابری ذخیره شود؟`,
          confirmLabel: 'تولید و ذخیره',
          tone: 'indigo',
          onConfirm: () => {
              const latestSched = [...scheduleRef.current].sort((a, b) => a.date.localeCompare(b.date));
              const latestLast = latestSched[latestSched.length - 1];
              const weekDays = ['شنبه', 'یک‌شنبه', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنج‌شنبه', 'جمعه'];
              const startDayIndex = (weekDays.indexOf(latestLast.dayName) + 1) % 7;

              const newMonthData = generateNextMonth(
                  latestSched,
                  nextYear,
                  nextMonthCode,
                  startDayIndex,
                  personnelListRef.current,
                  daysInNextMonth
              );

              const updated = [...latestSched, ...newMonthData].sort((a, b) => a.date.localeCompare(b.date));
              setSchedule(updated);
              syncUpdatedSchedule(updated, `برنامه ${nextMonthName} ${toPersianDigits(nextYear)} با موفقیت تولید و در سرور ذخیره شد.`);
          }
      });
  };

  // Calculate info for the manual button
  const nextGenInfo = useMemo(() => {
     if (schedule.length === 0) return { label: '---', year: '---' };
     const lastEntry = schedule[schedule.length - 1];
     const lastDateParts = lastEntry.date.split('/');
     let y = parseInt(lastDateParts[0]);
     let m = parseInt(lastDateParts[1]) + 1;
     if (m > 12) { m = 1; y++; }
     const mCode = String(m).padStart(2, '0');
     const mName = MONTHS.find(mo => mo.code === mCode)?.name || '---';
     return { label: mName, year: y };
  }, [schedule]);


  const handlePrevMonth = () => {
       // Logic to move back
       // We can simply loop backward through our MONTHS array or logic
       // Current Month Index
       const currentIndex = monthIndex;
       const newIndex = currentIndex - 1;
       
       // Sync year if we crossed boundary
       const currentM = MONTHS[currentIndex % 12];
       const prevM = MONTHS[(newIndex + 1200) % 12]; // safe mod
       
       let newYear = currentYear;
       if (currentM.code === '01' && prevM.code === '12') {
           newYear = currentYear - 1;
       }
       
       hasUserNavigatedMonthRef.current = true;
       setMonthIndex((newIndex + MONTHS.length) % MONTHS.length);
       setCurrentYear(newYear);
  };

  const syncUpdatedSchedule = (newSchedule: ShiftEntry[], successToast?: string) => {
    hasUserEditedRef.current = true;
    hasUserEditedScheduleRef.current = true;
    scheduleRef.current = newSchedule;
    setLocalScheduleFingerprint(newSchedule);

    // During temporary preview mode, do not overwrite live cloud roster or trigger remote overwrites
    if (isStagingPreviewRef.current || isResettingRef.current) {
      return;
    }

    if (scheduleSyncTimeoutRef.current) {
      clearTimeout(scheduleSyncTimeoutRef.current);
      scheduleSyncTimeoutRef.current = null;
    }

    pushRosterChangeToCloud(
      { schedule: newSchedule },
      {
        successMessage: successToast,
        errorMessage: 'خطا در همگام‌سازی برنامه با سرور ابری؛ تغییرات فعلاً فقط در همین مرورگر ثبت شده است. لطفاً اتصال اینترنت را بررسی کرده و روی تلاش مجدد کلیک کنید.'
      }
    );
  };

  const [pendingShiftConflict, setPendingShiftConflict] = useState<{
    personName: string;
    date: string;
    dayName: string;
    shiftType: 'Day' | 'Night';
    conflicts: ShiftConflict[];
    onConfirm: () => void;
  } | null>(null);

  const isDatePayrollLocked = (dateStr?: string): string | null => {
    if (!dateStr) return null;
    const pKey = getPayrollMonthKeyForDate(dateStr);
    if (!pKey) return null;
    return lockedPayrollMonthsRef.current.includes(pKey) ? pKey : null;
  };

  const notifyPayrollLockedBlock = (dateStr: string, payrollKey: string) => {
    const [py, pm] = payrollKey.split('/');
    const pInfo = getPayrollMonthRange(Number(py), pm);
    setSaveNotice({
      type: 'error',
      message: `تاریخ ${toPersianDigits(dateStr)} داخل «${pInfo.label}» قفل شده (ارسال‌شده به اداری) و قابل ویرایش نیست.`
    });
    setTimeout(() => setSaveNotice(null), 5000);
  };

  const handleUpdateShift = (
    id: number,
    field: 'dayShiftPerson' | 'nightShiftPerson' | 'onCallPerson',
    value: string,
    skipConflictCheck: boolean = false
  ) => {
    const prev = scheduleRef.current;
    const currentEntry = prev.find(item => item.id === id);
    if (!currentEntry) return;
    const lockedKey = isDatePayrollLocked(currentEntry.date);
    if (lockedKey) {
      notifyPayrollLockedBlock(currentEntry.date, lockedKey);
      return;
    }

    if (!skipConflictCheck && (field === 'dayShiftPerson' || field === 'nightShiftPerson')) {
      const targetShiftType: 'Day' | 'Night' = field === 'dayShiftPerson' ? 'Day' : 'Night';
      const conflicts = checkAssignmentConflicts(prev, currentEntry.date, targetShiftType, value, {
        checkAutoRotation: field === 'nightShiftPerson',
      });
      if (conflicts.length > 0) {
        setPendingShiftConflict({
          personName: value,
          date: currentEntry.date,
          dayName: currentEntry.dayName,
          shiftType: targetShiftType,
          conflicts,
          onConfirm: () => handleUpdateShift(id, field, value, true),
        });
        return;
      }
    }

    let newSched = prev;
    if (field === 'nightShiftPerson' && value && value !== 'نامشخص' && currentEntry.date) {
      const targetDate = getNextJalaliDate(currentEntry.date, 2);
      const norm = (d: string) => d.split('/').map(p => p.padStart(2, '0')).join('/');
      const targetNorm = norm(targetDate);

      newSched = prev.map(item => {
        if (item.id === id) {
          return { ...item, nightShiftPerson: value };
        }
        if (norm(item.date) === targetNorm) {
          const cleanedExtras = item.extraDayPersons ? item.extraDayPersons.filter(p => p !== value) : undefined;
          return {
            ...item,
            dayShiftPerson: value,
            ...(cleanedExtras ? { extraDayPersons: cleanedExtras } : {})
          };
        }
        return item;
      });
    } else {
      newSched = prev.map(item => 
        item.id === id ? { ...item, [field]: value } : item
      );
    }

    dispatchScheduleChangeNotifications(prev, newSched, {
      personnelList: personnelListRef.current,
      isOwner: isOwnerRef.current,
    });
    syncUpdatedSchedule(newSched);
    setSchedule(newSched);
  };

  const handleAnalyzeFairnessWithAI = (promptText: string) => {
    setShowAiAssistant(true);
    try {
      localStorage.setItem('shiftflow_show_ai_assistant', 'true');
    } catch {}
    setOpenChatSignal((s) => s + 1);
    setExternalChatPrompt({
      id: Date.now(),
      prompt: promptText,
      roleId: 'shift_analyst',
      modelMode: 'auto',
    });
  };

  const handleApplyFairnessBalancing = (action: FairnessBalancingAction) => {
    const currentEntries = scheduleRef.current;
    const sourceEntry = currentEntries.find((e) => e.id === action.sourceEntryId);
    const targetEntry = action.targetEntryId
      ? currentEntries.find((e) => e.id === action.targetEntryId)
      : undefined;
    const sourceLocked = isDatePayrollLocked(sourceEntry?.date);
    if (sourceLocked && sourceEntry) {
      notifyPayrollLockedBlock(sourceEntry.date, sourceLocked);
      return;
    }
    const targetLocked = isDatePayrollLocked(targetEntry?.date);
    if (targetLocked && targetEntry) {
      notifyPayrollLockedBlock(targetEntry.date, targetLocked);
      return;
    }

    const executeApply = () => {
      hasUserEditedRef.current = true;
      hasUserEditedScheduleRef.current = true;
      const prev = scheduleRef.current;
      const nextSched = prev.map((entry) => {
        if (entry.id === action.sourceEntryId) {
          return action.sourceShiftType === 'Day'
            ? { ...entry, dayShiftPerson: action.toPerson }
            : { ...entry, nightShiftPerson: action.toPerson };
        }
        if (action.kind === 'mutual_swap' && action.targetEntryId && entry.id === action.targetEntryId) {
          return action.targetShiftType === 'Day'
            ? { ...entry, dayShiftPerson: action.fromPerson }
            : { ...entry, nightShiftPerson: action.fromPerson };
        }
        return entry;
      });
      dispatchScheduleChangeNotifications(prev, nextSched, {
        personnelList: personnelListRef.current,
        isOwner: isOwnerRef.current,
      });
      syncUpdatedSchedule(nextSched);
      setSchedule(nextSched);
      setSaveNotice({
        type: 'success',
        message: `${action.summary} با موفقیت در جدول اعمال و همگام‌سازی شد.`,
      });
      setTimeout(() => setSaveNotice(null), 5000);
    };

    setConfirmDialog({
      title: 'تأیید جابه‌جایی عادلانه شیفت',
      message: `${action.summary}. این تغییر بدون تداخل بررسی شده و شکاف تیم را از ${toPersianDigits(action.gapBefore)} به ${toPersianDigits(action.gapAfter)} ساعت وزنی کاهش می‌دهد. آیا اعمال شود؟`,
      confirmLabel: 'تایید و اعمال در جدول',
      tone: 'warning',
      onConfirm: executeApply,
    });
  };

  // --- SHIFT SWAP REQUEST HANDLERS (Staff Submit -> Strictly Manager 1-Click Approval) ---
  const handleCreateSwapRequest = (
    reqInput: Omit<ShiftSwapRequest, 'id' | 'createdAt' | 'status'>
  ) => {
    hasUserEditedRef.current = true;
    const prevRequests = swapRequestsRef.current;
    const newReq: ShiftSwapRequest = {
      ...reqInput,
      id: `swap-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    const nextRequests = [newReq, ...prevRequests].slice(0, 100);
    swapRequestsRef.current = nextRequests;
    setSwapRequests(nextRequests);

    // Notify manager immediately if active on this device
    dispatchSwapRequestNotifications(prevRequests, nextRequests, {
      personnelList: personnelListRef.current,
      schedule: scheduleRef.current,
      isOwner: isOwnerRef.current,
    });

    pushRosterChangeToCloud(
      { swapRequests: nextRequests },
      {
        successMessage: `درخواست جابه‌جایی شیفت ${reqInput.requesterName} ثبت شد و برای تأیید مدیر ارسال گردید.`,
        errorMessage: 'درخواست در مرورگر ثبت شد اما ارسال به سرور ابری ناموفق بود؛ به محض اتصال همگام‌سازی می‌شود.',
      }
    );
  };

  const handleApproveSwapRequest = (
    req: ShiftSwapRequest,
    reviewerName: string
  ): SwapActionResult => {
    // Strict Manager-only guard (فقط با تأیید مدیر)
    if (!isOwnerRef.current) {
      return { ok: false, error: 'فقط مدیر سیستم مجاز به تأیید درخواست جابه‌جایی است.' };
    }

    const prevSchedule = scheduleRef.current;
    const { nextSchedule, applied, error } = applySwapRequestToSchedule(prevSchedule, req);
    if (!applied) {
      return {
        ok: false,
        error: error || 'شیفت مورد نظر در جدول پیدا نشد یا قبلاً تغییر کرده است.',
      };
    }

    hasUserEditedRef.current = true;
    hasUserEditedScheduleRef.current = true;

    const prevRequests = swapRequestsRef.current;
    const reviewedAt = new Date().toISOString();
    const nextRequests = prevRequests.map((item) =>
      item.id === req.id
        ? {
            ...item,
            status: 'approved' as const,
            reviewedAt,
            reviewedBy: reviewerName || 'مدیر سیستم',
          }
        : item
    );

    setLocalScheduleFingerprint(nextSchedule);
    scheduleRef.current = nextSchedule;
    swapRequestsRef.current = nextRequests;
    setSchedule(nextSchedule);
    setSwapRequests(nextRequests);

    // Trigger local notifications if manager is also an involved user;
    // remote devices of BOTH requester & target receive immediate alerts on cloud sync
    const coveredKeys = getCoveredShiftKeysFromApprovedSwaps(prevRequests, nextRequests);
    dispatchSwapRequestNotifications(prevRequests, nextRequests, {
      personnelList: personnelListRef.current,
      schedule: nextSchedule,
      isOwner: isOwnerRef.current,
    });
    dispatchScheduleChangeNotifications(prevSchedule, nextSchedule, {
      personnelList: personnelListRef.current,
      isOwner: isOwnerRef.current,
      skipShiftKeys: coveredKeys,
    });

    pushRosterChangeToCloud(
      {
        schedule: nextSchedule,
        swapRequests: nextRequests,
        _scheduleEdited: true,
      },
      {
        successMessage: `درخواست جابه‌جایی ${req.requesterName} و ${req.targetPersonName} تأیید شد، جدول خودکار آپدیت گردید و اعلان برای هر دو کارشناس ارسال شد.`,
        errorMessage: 'جابه‌جایی در حافظه محلی اعمال شد اما همگام‌سازی ابری ناموفق بود.',
      }
    );

    return { ok: true };
  };

  const handleRejectSwapRequest = (reqId: string, reviewerName: string, note?: string) => {
    if (!isOwnerRef.current) return;
    hasUserEditedRef.current = true;

    const prevRequests = swapRequestsRef.current;
    const reviewedAt = new Date().toISOString();
    const nextRequests = prevRequests.map((item) =>
      item.id === reqId
        ? {
            ...item,
            status: 'rejected' as const,
            reviewedAt,
            reviewedBy: reviewerName || 'مدیر سیستم',
            ...(note ? { reviewNote: note } : {}),
          }
        : item
    );

    swapRequestsRef.current = nextRequests;
    setSwapRequests(nextRequests);

    dispatchSwapRequestNotifications(prevRequests, nextRequests, {
      personnelList: personnelListRef.current,
      schedule: scheduleRef.current,
      isOwner: isOwnerRef.current,
    });

    pushRosterChangeToCloud(
      { swapRequests: nextRequests },
      {
        successMessage: 'درخواست جابه‌جایی رد شد و نتیجه برای کارشناس ثبت گردید.',
        errorMessage: 'تغییر وضعیت در حافظه محلی ذخیره شد اما ارسال به سرور ناموفق بود.',
      }
    );
  };

  const handleCancelSwapRequest = (reqId: string) => {
    hasUserEditedRef.current = true;
    const prevRequests = swapRequestsRef.current;
    const nextRequests = prevRequests.map((item) =>
      item.id === reqId && item.status === 'pending'
        ? {
            ...item,
            status: 'cancelled' as const,
            reviewedAt: new Date().toISOString(),
          }
        : item
    );
    swapRequestsRef.current = nextRequests;
    setSwapRequests(nextRequests);

    pushRosterChangeToCloud(
      { swapRequests: nextRequests },
      {
        successMessage: 'درخواست جابه‌جایی لغو شد.',
        errorMessage: 'لغو درخواست در حافظه محلی ذخیره شد اما ارسال به سرور ناموفق بود.',
      }
    );
  };

  const handleClearResolvedSwapRequests = () => {
    if (!isOwnerRef.current) return;
    hasUserEditedRef.current = true;
    const nextRequests = swapRequestsRef.current.filter((item) => item.status === 'pending');
    swapRequestsRef.current = nextRequests;
    setSwapRequests(nextRequests);

    pushRosterChangeToCloud(
      { swapRequests: nextRequests },
      {
        successMessage: 'درخواست‌های بررسی‌شده پاکسازی شدند.',
        errorMessage: 'پاکسازی در حافظه محلی ذخیره شد اما ارسال به سرور ناموفق بود.',
      }
    );
  };

  const handleAddExtraPerson = (
    id: number,
    shiftType: 'Day' | 'Night',
    personName: string,
    skipConflictCheck: boolean = false
  ) => {
    if (!personName) return;
    const prev = scheduleRef.current;
    const currentEntry = prev.find(item => item.id === id);
    if (currentEntry?.date) {
      const lockedKey = isDatePayrollLocked(currentEntry.date);
      if (lockedKey) {
        notifyPayrollLockedBlock(currentEntry.date, lockedKey);
        return;
      }
    }

    if (!skipConflictCheck && currentEntry?.date) {
      const conflicts = checkAssignmentConflicts(prev, currentEntry.date, shiftType, personName, {
        checkAutoRotation: shiftType === 'Night',
      });
      if (conflicts.length > 0) {
        setPendingShiftConflict({
          personName,
          date: currentEntry.date,
          dayName: currentEntry.dayName,
          shiftType,
          conflicts,
          onConfirm: () => handleAddExtraPerson(id, shiftType, personName, true),
        });
        return;
      }
    }

    const targetDate = currentEntry?.date ? getNextJalaliDate(currentEntry.date, 2) : null;
    const norm = (d: string) => d.split('/').map(p => p.padStart(2, '0')).join('/');
    const targetNorm = targetDate ? norm(targetDate) : null;

    const newSched = prev.map(item => {
      if (item.id === id) {
        if (shiftType === 'Day') {
          const currentExtras = item.extraDayPersons || [];
          if (currentExtras.includes(personName) || item.dayShiftPerson === personName) {
            return item;
          }
          return { ...item, extraDayPersons: [...currentExtras, personName] };
        } else {
          const currentExtras = item.extraNightPersons || [];
          if (currentExtras.includes(personName) || item.nightShiftPerson === personName) {
            return item;
          }
          return { ...item, extraNightPersons: [...currentExtras, personName] };
        }
      }
      if (shiftType === 'Night' && targetNorm && norm(item.date) === targetNorm) {
        const currentDayExtras = item.extraDayPersons || [];
        if (item.dayShiftPerson === personName || currentDayExtras.includes(personName)) {
          return item;
        }
        if (!item.dayShiftPerson || item.dayShiftPerson === 'نامشخص') {
          return { ...item, dayShiftPerson: personName };
        }
        return { ...item, extraDayPersons: [...currentDayExtras, personName] };
      }
      return item;
    });

    dispatchScheduleChangeNotifications(prev, newSched);
    syncUpdatedSchedule(newSched);
    setSchedule(newSched);
  };

  const handleRemoveExtraPerson = (id: number, shiftType: 'Day' | 'Night', personName: string) => {
    const prev = scheduleRef.current;
    const targetEntry = prev.find(item => item.id === id);
    if (targetEntry?.date) {
      const lockedKey = isDatePayrollLocked(targetEntry.date);
      if (lockedKey) {
        notifyPayrollLockedBlock(targetEntry.date, lockedKey);
        return;
      }
    }
    const newSched = prev.map(item => {
      if (item.id === id) {
        if (shiftType === 'Day') {
          const currentExtras = item.extraDayPersons || [];
          return { ...item, extraDayPersons: currentExtras.filter(p => p !== personName) };
        } else {
          const currentExtras = item.extraNightPersons || [];
          return { ...item, extraNightPersons: currentExtras.filter(p => p !== personName) };
        }
      }
      return item;
    });
    dispatchScheduleChangeNotifications(prev, newSched);
    syncUpdatedSchedule(newSched);
    setSchedule(newSched);
  };

  const handleReplaceExtraPerson = (
    id: number,
    shiftType: 'Day' | 'Night',
    oldPerson: string,
    newPerson: string,
    skipConflictCheck: boolean = false
  ) => {
    if (!newPerson) return;
    const prev = scheduleRef.current;
    const currentEntry = prev.find(item => item.id === id);
    if (currentEntry?.date) {
      const lockedKey = isDatePayrollLocked(currentEntry.date);
      if (lockedKey) {
        notifyPayrollLockedBlock(currentEntry.date, lockedKey);
        return;
      }
    }

    if (!skipConflictCheck && currentEntry?.date) {
      const conflicts = checkAssignmentConflicts(prev, currentEntry.date, shiftType, newPerson, {
        checkAutoRotation: shiftType === 'Night',
      });
      if (conflicts.length > 0) {
        setPendingShiftConflict({
          personName: newPerson,
          date: currentEntry.date,
          dayName: currentEntry.dayName,
          shiftType,
          conflicts,
          onConfirm: () => handleReplaceExtraPerson(id, shiftType, oldPerson, newPerson, true),
        });
        return;
      }
    }

    const targetDate = currentEntry?.date ? getNextJalaliDate(currentEntry.date, 2) : null;
    const norm = (d: string) => d.split('/').map(p => p.padStart(2, '0')).join('/');
    const targetNorm = targetDate ? norm(targetDate) : null;

    const newSched = prev.map(item => {
      if (item.id === id) {
        if (shiftType === 'Day') {
          const currentExtras = item.extraDayPersons || [];
          const updated = currentExtras.map(p => p === oldPerson ? newPerson : p);
          return { ...item, extraDayPersons: updated };
        } else {
          const currentExtras = item.extraNightPersons || [];
          const updated = currentExtras.map(p => p === oldPerson ? newPerson : p);
          return { ...item, extraNightPersons: updated };
        }
      }
      if (shiftType === 'Night' && targetNorm && norm(item.date) === targetNorm) {
        if (item.dayShiftPerson === oldPerson) {
          return { ...item, dayShiftPerson: newPerson };
        }
        if (item.extraDayPersons && item.extraDayPersons.includes(oldPerson)) {
          return {
            ...item,
            extraDayPersons: item.extraDayPersons.map(p => p === oldPerson ? newPerson : p)
          };
        }
      }
      return item;
    });

    dispatchScheduleChangeNotifications(prev, newSched);
    syncUpdatedSchedule(newSched);
    setSchedule(newSched);
  };

  const handleToggleHoliday = (id: number) => {
    const prev = scheduleRef.current;
    const targetEntry = prev.find(item => item.id === id);
    if (targetEntry?.date) {
      const lockedKey = isDatePayrollLocked(targetEntry.date);
      if (lockedKey) {
        notifyPayrollLockedBlock(targetEntry.date, lockedKey);
        return;
      }
    }
    const newSched = prev.map(item => 
      item.id === id ? { ...item, isHoliday: !item.isHoliday } : item
    );
    syncUpdatedSchedule(newSched);
    setSchedule(newSched);
  };
  
  const [isUpdateScheduleModalOpen, setIsUpdateScheduleModalOpen] = useState(false);

  const handleToggleLock = () => {
      hasUserEditedRef.current = true;
      const key = currentMonthKey;
      const monthLabel = `${currentMonth.name} ${toPersianDigits(currentYear)}`;
      const wasUnlocked = unlockedMonths.includes(key);
      let newLocked: string[];
      if (wasUnlocked) {
          newLocked = unlockedMonths.filter(m => m !== key);
      } else {
          newLocked = [...unlockedMonths, key];
      }
      unlockedMonthsRef.current = newLocked;
      setUnlockedMonths(newLocked);
      persistAllToLocalStorage({ unlockedMonths: newLocked });
      setSaveNotice({
        type: 'success',
        message: wasUnlocked
          ? `برنامه شیفت ${monthLabel} قفل شد؛ ویرایش‌های دستی غیرفعال گردید تا از تغییرات ناخواسته جلوگیری شود.`
          : `قفل برنامه شیفت ${monthLabel} باز شد؛ اکنون امکان ویرایش شیفت‌ها فعال است.`
      });
      setTimeout(() => setSaveNotice(null), 4000);

      if (!isStagingPreviewRef.current && !isResettingRef.current) {
        setSyncStatus('syncing');
        saveCloudRoster(buildCloudRosterSnapshot({ unlockedMonths: newLocked }))
          .then(() => setSyncStatus('synced'))
          .catch((e) => {
            console.error(e);
            setSyncStatus('offline');
            setSaveNotice({
              type: 'error',
              message: 'خطا در ذخیره وضعیت قفل ماه در سرور ابری.'
            });
          });
      }
  };

  const handleTogglePayrollLock = (payrollKey: string) => {
    if (!isOwnerRef.current) return;
    hasUserEditedRef.current = true;
    const [py, pm] = payrollKey.split('/');
    const pInfo = getPayrollMonthRange(Number(py), pm);
    const prev = lockedPayrollMonthsRef.current;
    const wasLocked = prev.includes(payrollKey);
    const next = wasLocked
      ? prev.filter((k) => k !== payrollKey)
      : [...prev, payrollKey].sort();

    lockedPayrollMonthsRef.current = next;
    setLockedPayrollMonths(next);
    persistAllToLocalStorage({ lockedPayrollMonths: next });
    setSaveNotice({
      type: 'success',
      message: wasLocked
        ? `قفل «${pInfo.label}» باز شد؛ ویرایش شیفت‌های این بازه دوباره امکان‌پذیر است.`
        : `«${pInfo.label}» قفل شد؛ شیفت‌های ارسال‌شده به واحد اداری در برابر تغییر محافظت می‌شوند.`
    });
    setTimeout(() => setSaveNotice(null), 5000);

    if (!isStagingPreviewRef.current && !isResettingRef.current) {
      setSyncStatus('syncing');
      saveCloudRoster(buildCloudRosterSnapshot({ lockedPayrollMonths: next }))
        .then(() => setSyncStatus('synced'))
        .catch((e) => {
          console.error(e);
          setSyncStatus('offline');
        });
    }
  };

  const executeSmartMonthRegenerate = () => {
      const monthCode = currentMonth.code;
      const monthLabel = `${currentMonth.name} ${toPersianDigits(currentYear)}`;
      const yearStr = String(currentYear);
      const filteredSchedule = scheduleRef.current.filter(s => !s.date.startsWith(`${yearStr}/${monthCode}`));
      const monthStartPrefix = `${yearStr}/${monthCode}/01`;
      const priorSchedule = [...filteredSchedule]
        .filter(s => s.date < monthStartPrefix)
        .sort((a, b) => a.date.localeCompare(b.date));

      let startDayIndex = 6;
      if (priorSchedule.length > 0) {
           const lastEntry = priorSchedule[priorSchedule.length - 1];
           const weekDays = ['شنبه', 'یک‌شنبه', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنج‌شنبه', 'جمعه'];
           const idx = weekDays.indexOf(lastEntry.dayName);
           if (idx !== -1) startDayIndex = (idx + 1) % 7;
      } else {
           const weekdayMap = ['یک‌شنبه', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنج‌شنبه', 'جمعه', 'شنبه'];
           const firstDayName = getDayNameForJalali(currentYear, parseInt(monthCode, 10), 1);
           const weekDays = ['شنبه', 'یک‌شنبه', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنج‌شنبه', 'جمعه'];
           const idx = weekDays.indexOf(firstDayName);
           if (idx !== -1) startDayIndex = idx;
           else if (weekdayMap.length) startDayIndex = 6;
      }

      const daysInMonth = getDaysInPersianMonth(monthCode);
      const newData = generateNextMonth(
          priorSchedule,
          currentYear,
          monthCode,
          startDayIndex,
          personnelListRef.current,
          daysInMonth
      );

      const updatedSchedule = [...filteredSchedule, ...newData].sort((a, b) => a.date.localeCompare(b.date));
      setSchedule(updatedSchedule);
      syncUpdatedSchedule(updatedSchedule, `چیدمان هوشمند ${monthLabel} انجام شد و در سرور ابری ذخیره گردید.`);
  };

  const handleRegenerate = () => {
      setIsUpdateScheduleModalOpen(true);
  };

  const handleApplySmartMonthSchedule = (
    targetYear: number,
    targetMonthCode: string,
    nextMonthEntries: ShiftEntry[]
  ) => {
    if (!isOwnerRef.current) return;
    const prefix = `${targetYear}/${targetMonthCode}`;
    const prev = scheduleRef.current;
    const prevByDate = new Map(prev.map((s) => [s.date, s]));
    const guardedEntries = nextMonthEntries.map((entry) => {
      if (isDatePayrollLocked(entry.date)) {
        return prevByDate.get(entry.date) || entry;
      }
      return entry;
    });
    const otherMonths = prev.filter((s) => !s.date.startsWith(prefix));
    const mergedSchedule = [...otherMonths, ...guardedEntries].sort((a, b) =>
      a.date.localeCompare(b.date)
    );
    const mName = MONTHS.find((m) => m.code === targetMonthCode)?.name || targetMonthCode;
    dispatchScheduleChangeNotifications(prev, mergedSchedule, {
      personnelList: personnelListRef.current,
      isOwner: isOwnerRef.current,
    });
    setSchedule(mergedSchedule);
    syncUpdatedSchedule(
      mergedSchedule,
      `برنامه بهینه‌شده ${mName} ${toPersianDigits(targetYear)} با موفقیت روی جدول اعمال و در سرور ابری ذخیره شد.`
    );
  };

  const handleApplyAiGeneratedMonth = (
    targetYear: number,
    targetMonthCode: string,
    newMonthEntries: ShiftEntry[],
    mode: 'apply' | 'preview' = 'apply'
  ) => {
    const prefix = `${targetYear}/${targetMonthCode}`;
    const otherMonths = scheduleRef.current.filter(s => !s.date.startsWith(prefix));
    const mergedSchedule = [...otherMonths, ...newMonthEntries].sort((a, b) => a.date.localeCompare(b.date));

    // Switch calendar to target month & year so manager immediately sees the arranged schedule
    const mIdx = MONTHS.findIndex(m => m.code === targetMonthCode);
    hasUserNavigatedMonthRef.current = true;
    if (targetYear) setCurrentYear(targetYear);
    if (mIdx !== -1) setMonthIndex(mIdx);
    setActiveTab('dashboard');

    const mName = MONTHS.find(m => m.code === targetMonthCode)?.name || targetMonthCode;

    if (mode === 'preview') {
      const nextPreviewRange: PublishedRange = {
        isActive: true,
        from: { year: String(targetYear), month: targetMonthCode, day: '01' },
        to: {
          year: String(targetYear),
          month: targetMonthCode,
          day: String(newMonthEntries.length).padStart(2, '0')
        }
      };
      handleStagePreview(
        {
          schedule: mergedSchedule,
          personnel: personnelListRef.current,
          lockedMonths: unlockedMonthsRef.current,
          publishedRange: nextPreviewRange
        },
        {
          source: `چیدمان هوشمند AI (${mName} ${toPersianDigits(targetYear)})`,
          rangeText: `${toPersianDigits(prefix)}/۰۱ تا ${toPersianDigits(prefix)}/${toPersianDigits(newMonthEntries.length)}`
        }
      );
      // Keep calendar focused on the AI-generated target month instead of first date in schedule
      if (targetYear) setCurrentYear(targetYear);
      if (mIdx !== -1) setMonthIndex(mIdx);
      publishedRangeRef.current = nextPreviewRange;
      setPublishedRange(nextPreviewRange);
    } else {
      const prev = backupBeforeStaging?.schedule ?? scheduleRef.current;
      if (isStagingPreviewRef.current) {
        if (backupBeforeStaging) {
          publishedRangeRef.current = backupBeforeStaging.publishedRange;
          setPublishedRange(backupBeforeStaging.publishedRange);
        }
        setIsStagingPreview(false);
        isStagingPreviewRef.current = false;
        setStagingMeta(null);
        setBackupBeforeStaging(null);
      }
      dispatchScheduleChangeNotifications(prev, mergedSchedule, {
        personnelList: personnelListRef.current,
        isOwner: isOwnerRef.current,
      });
      setSchedule(mergedSchedule);
      syncUpdatedSchedule(mergedSchedule);
      if (targetYear) setCurrentYear(targetYear);
      if (mIdx !== -1) setMonthIndex(mIdx);
      setSaveNotice({
        type: 'success',
        message: `برنامه شیفت ${mName} ${toPersianDigits(targetYear)} توسط دستیار هوشمند با رعایت عدالت و ملاحظات چیده و ذخیره شد.`
      });
      setTimeout(() => setSaveNotice(null), 5000);
    }
  };

  const handleApplyAiScheduleMutation = (
    nextSchedule: ShiftEntry[],
    summaryTitle: string,
    targetFocus?: { year: number; monthCode: string }
  ) => {
    if (!isOwnerRef.current) return;
    const prev = backupBeforeStaging?.schedule ?? scheduleRef.current;
    if (isStagingPreviewRef.current) {
      if (backupBeforeStaging) {
        publishedRangeRef.current = backupBeforeStaging.publishedRange;
        setPublishedRange(backupBeforeStaging.publishedRange);
      }
      setIsStagingPreview(false);
      isStagingPreviewRef.current = false;
      setStagingMeta(null);
      setBackupBeforeStaging(null);
    }
    dispatchScheduleChangeNotifications(prev, nextSchedule, {
      personnelList: personnelListRef.current,
      isOwner: isOwnerRef.current,
    });
    setSchedule(nextSchedule);
    syncUpdatedSchedule(nextSchedule);

    if (targetFocus?.year && targetFocus?.monthCode) {
      const mIdx = MONTHS.findIndex(m => m.code === targetFocus.monthCode);
      hasUserNavigatedMonthRef.current = true;
      setCurrentYear(targetFocus.year);
      if (mIdx !== -1) setMonthIndex(mIdx);
    }

    setSaveNotice({
      type: 'success',
      message: `${summaryTitle} با موفقیت در برنامه اعمال و همگام‌سازی شد.`
    });
    setTimeout(() => setSaveNotice(null), 5000);
  };

  const handleApplyAiProcessesMutation = (
    nextProcesses: DailyProcessMap,
    summaryTitle: string
  ) => {
    if (!isOwnerRef.current) return;
    if (isStagingPreviewRef.current) {
      if (backupBeforeStaging) {
        publishedRangeRef.current = backupBeforeStaging.publishedRange;
        setPublishedRange(backupBeforeStaging.publishedRange);
      }
      setIsStagingPreview(false);
      isStagingPreviewRef.current = false;
      setStagingMeta(null);
      setBackupBeforeStaging(null);
    }
    handleSaveDailyProcesses(nextProcesses);
    setSaveNotice({
      type: 'success',
      message: `${summaryTitle} با موفقیت روی تقویم تولید اعمال و همگام‌سازی شد.`
    });
    setTimeout(() => setSaveNotice(null), 5000);
  };

  const handleApplyAiWorkspaceMutation = (payload: {
    nextSchedule?: ShiftEntry[];
    nextPersonnelList?: Personnel[];
    nextSwapRequests?: ShiftSwapRequest[];
    nextUnlockedMonths?: string[];
    nextPublishedRange?: PublishedRange | null;
    summaryTitle: string;
  }) => {
    if (!isOwnerRef.current) return;

    const prevSchedule = backupBeforeStaging?.schedule ?? scheduleRef.current;
    const prevSwaps = swapRequestsRef.current;

    if (isStagingPreviewRef.current) {
      if (backupBeforeStaging) {
        publishedRangeRef.current = backupBeforeStaging.publishedRange;
        setPublishedRange(backupBeforeStaging.publishedRange);
      }
      setIsStagingPreview(false);
      isStagingPreviewRef.current = false;
      setStagingMeta(null);
      setBackupBeforeStaging(null);
    }

    hasUserEditedRef.current = true;
    const cloudOverrides: Partial<CloudRosterState> = {};

    if (payload.nextPersonnelList !== undefined) {
      personnelListRef.current = payload.nextPersonnelList;
      setPersonnelList(payload.nextPersonnelList);
      cloudOverrides.personnelList = payload.nextPersonnelList;
    }

    if (payload.nextUnlockedMonths !== undefined) {
      unlockedMonthsRef.current = payload.nextUnlockedMonths;
      setUnlockedMonths(payload.nextUnlockedMonths);
      cloudOverrides.unlockedMonths = payload.nextUnlockedMonths;
    }

    if (payload.nextPublishedRange !== undefined) {
      publishedRangeRef.current = payload.nextPublishedRange;
      setPublishedRange(payload.nextPublishedRange);
      cloudOverrides.publishedRange = payload.nextPublishedRange;
    }

    if (payload.nextSwapRequests !== undefined) {
      swapRequestsRef.current = payload.nextSwapRequests;
      setSwapRequests(payload.nextSwapRequests);
      cloudOverrides.swapRequests = payload.nextSwapRequests;
    }

    if (payload.nextSchedule !== undefined) {
      hasUserEditedScheduleRef.current = true;
      setLocalScheduleFingerprint(payload.nextSchedule);
      scheduleRef.current = payload.nextSchedule;
      setSchedule(payload.nextSchedule);
      cloudOverrides.schedule = payload.nextSchedule;
      cloudOverrides._scheduleEdited = true;
    }

    const effectiveSchedule = payload.nextSchedule ?? scheduleRef.current;
    const effectivePersonnel = payload.nextPersonnelList ?? personnelListRef.current;

    if (payload.nextSwapRequests !== undefined) {
      dispatchSwapRequestNotifications(prevSwaps, payload.nextSwapRequests, {
        personnelList: effectivePersonnel,
        schedule: effectiveSchedule,
        isOwner: isOwnerRef.current,
      });
    }

    if (payload.nextSchedule !== undefined) {
      const coveredKeys =
        payload.nextSwapRequests !== undefined
          ? getCoveredShiftKeysFromApprovedSwaps(prevSwaps, payload.nextSwapRequests)
          : undefined;
      dispatchScheduleChangeNotifications(prevSchedule, payload.nextSchedule, {
        personnelList: effectivePersonnel,
        isOwner: isOwnerRef.current,
        ...(coveredKeys ? { skipShiftKeys: coveredKeys } : {}),
      });
    }

    if (Object.keys(cloudOverrides).length > 0) {
      pushRosterChangeToCloud(cloudOverrides, {
        successMessage: `${payload.summaryTitle} با موفقیت اعمال و همگام‌سازی شد.`,
        successDurationMs: 5000,
      });
    } else {
      setSaveNotice({
        type: 'success',
        message: `${payload.summaryTitle} با موفقیت اعمال شد.`
      });
      setTimeout(() => setSaveNotice(null), 5000);
    }
  };
  
  const handleImport = (data: AppData) => {
      hasUserEditedRef.current = true;
      if (data.schedule) {
        hasUserEditedScheduleRef.current = true;
      }
      const rawSched = data.schedule || scheduleRef.current;
      const non1404 = rawSched.filter(s => !s.date.startsWith('1404'));
      const incomingStaff = data.personnel || [];
      const { unifiedShifts, unifiedPersonnel } = unifyPersonnelAndShifts(non1404, incomingStaff, personnelListRef.current);

      const targetSchedule = data.schedule ? unifiedShifts : scheduleRef.current;
      const targetPersonnel = incomingStaff.length > 0 ? unifiedPersonnel : personnelListRef.current;
      const targetLocked = data.lockedMonths || unlockedMonthsRef.current;
      const targetLockedPayroll = data.lockedPayrollMonths || lockedPayrollMonthsRef.current;
      const targetDailyProcesses = data.dailyProcesses || dailyProcessesRef.current;
      const targetProcessDefs = data.processDefinitions || processDefinitionsRef.current;
      const targetPublishedRange = data.publishedRange !== undefined ? data.publishedRange : publishedRangeRef.current;
      const targetShowProcess = data.showProcessSchedule !== undefined ? data.showProcessSchedule : showProcessScheduleRef.current;

      if (data.schedule) {
        scheduleRef.current = unifiedShifts;
        setLocalScheduleFingerprint(unifiedShifts);
        setSchedule(unifiedShifts);
      }
      if (incomingStaff.length > 0) {
        personnelListRef.current = unifiedPersonnel;
        setPersonnelList(unifiedPersonnel);
      }
      if (data.lockedMonths) {
        unlockedMonthsRef.current = data.lockedMonths;
        setUnlockedMonths(data.lockedMonths);
      }
      if (data.lockedPayrollMonths) {
        lockedPayrollMonthsRef.current = data.lockedPayrollMonths;
        setLockedPayrollMonths(data.lockedPayrollMonths);
      }
      if (data.publishedRange !== undefined) {
        publishedRangeRef.current = data.publishedRange;
        setPublishedRange(data.publishedRange);
        if (data.publishedRange && data.publishedRange.isActive) {
          const useEndMonth =
            data.publishedRange.from.month !== data.publishedRange.to.month &&
            parseInt(data.publishedRange.from.day, 10) >= 20;
          const focusDate = useEndMonth ? data.publishedRange.to : data.publishedRange.from;
          const yNum = parseInt(focusDate.year, 10);
          const mIdx = MONTHS.findIndex(mObj => mObj.code === focusDate.month);
          hasUserNavigatedMonthRef.current = true;
          if (yNum) setCurrentYear(yNum);
          if (mIdx !== -1) setMonthIndex(mIdx);
        }
      }
      if (data.dailyProcesses) {
        dailyProcessesRef.current = data.dailyProcesses;
        setDailyProcesses(data.dailyProcesses);
      }
      if (data.processDefinitions) {
        processDefinitionsRef.current = data.processDefinitions;
        setProcessDefinitions(data.processDefinitions);
      }
      if (data.showProcessSchedule !== undefined) {
        showProcessScheduleRef.current = data.showProcessSchedule;
        setShowProcessSchedule(data.showProcessSchedule);
      }

      // Immediately persist imported data to localStorage + cloud as a single atomic snapshot
      pushRosterChangeToCloud(
        {
          schedule: targetSchedule,
          personnelList: targetPersonnel,
          unlockedMonths: targetLocked,
          lockedPayrollMonths: targetLockedPayroll,
          publishedRange: targetPublishedRange,
          dailyProcesses: targetDailyProcesses,
          processDefinitions: targetProcessDefs,
          showProcessSchedule: targetShowProcess,
        },
        {
          successMessage: 'داده‌های جدید با موفقیت جایگزین و در سرور ابری ذخیره شد.',
          successDurationMs: 4500,
          errorMessage: 'فایل بارگذاری شد اما ذخیره در سرور ابری با خطا مواجه شد. لطفاً اتصال اینترنت را بررسی کرده و دوباره ذخیره کنید.'
        }
      );

      setActiveTab('dashboard');
  };

  const handleCloudRestore = (cloudData: CloudRosterState) => {
      isRemoteUpdateRef.current = true;
      hasUserEditedRef.current = true;
      hasUserEditedScheduleRef.current = true;

      const restoredSchedule = Array.isArray(cloudData.schedule) ? cloudData.schedule : scheduleRef.current;
      const restoredPersonnel = Array.isArray(cloudData.personnelList) ? cloudData.personnelList : personnelListRef.current;
      const restoredLocked = Array.isArray(cloudData.unlockedMonths) ? cloudData.unlockedMonths : unlockedMonthsRef.current;
      const restoredLockedPayroll = Array.isArray(cloudData.lockedPayrollMonths) ? cloudData.lockedPayrollMonths : lockedPayrollMonthsRef.current;
      const restoredPublishedRange = cloudData.publishedRange !== undefined ? cloudData.publishedRange : publishedRangeRef.current;
      const restoredDailyProcesses = cloudData.dailyProcesses || dailyProcessesRef.current;
      const restoredProcessDefs = cloudData.processDefinitions || processDefinitionsRef.current;
      const restoredShowProcess = cloudData.showProcessSchedule !== undefined ? cloudData.showProcessSchedule : showProcessScheduleRef.current;

      scheduleRef.current = restoredSchedule;
      setLocalScheduleFingerprint(restoredSchedule);
      setSchedule(restoredSchedule);
      personnelListRef.current = restoredPersonnel;
      setPersonnelList(restoredPersonnel);
      unlockedMonthsRef.current = restoredLocked;
      setUnlockedMonths(restoredLocked);
      lockedPayrollMonthsRef.current = restoredLockedPayroll;
      setLockedPayrollMonths(restoredLockedPayroll);
      publishedRangeRef.current = restoredPublishedRange;
      setPublishedRange(restoredPublishedRange);
      dailyProcessesRef.current = restoredDailyProcesses;
      setDailyProcesses(restoredDailyProcesses);
      processDefinitionsRef.current = restoredProcessDefs;
      setProcessDefinitions(restoredProcessDefs);
      showProcessScheduleRef.current = restoredShowProcess;
      setShowProcessSchedule(restoredShowProcess);

      persistAllToLocalStorage({
        schedule: restoredSchedule,
        personnelList: restoredPersonnel,
        unlockedMonths: restoredLocked,
        lockedPayrollMonths: restoredLockedPayroll,
        publishedRange: restoredPublishedRange,
        dailyProcesses: restoredDailyProcesses,
        processDefinitions: restoredProcessDefs,
        showProcessSchedule: restoredShowProcess,
      });
      if (cloudData.updatedAt) {
        try {
          localStorage.setItem(STORAGE_KEYS.UPDATED_AT, cloudData.updatedAt);
        } catch {}
      }

      setSyncStatus('synced');
      setSaveNotice({ type: 'success', message: 'نسخه انتخاب‌شده با موفقیت از اسنپ‌شات ابری بازگردانی شد.' });
      setTimeout(() => setSaveNotice(null), 5000);
      setTimeout(() => {
        isRemoteUpdateRef.current = false;
      }, 150);
      setActiveTab('dashboard');
  };
  
  const handleReset = () => {
      setConfirmDialog({
          title: 'بازنشانی کلیه اطلاعات',
          message: 'هشدار: با تایید این مرحله، تمام برنامه شیفت‌ها، پرسنل و تنظیمات به حالت پیش‌فرض کارخانه بازمی‌گردد. آیا مطمئن هستید؟',
          confirmLabel: 'بازنشانی کامل',
          tone: 'danger',
          onConfirm: async () => {
              isResettingRef.current = true;
              if (scheduleSyncTimeoutRef.current) {
                clearTimeout(scheduleSyncTimeoutRef.current);
                scheduleSyncTimeoutRef.current = null;
              }
              if (colorSyncTimeoutRef.current) {
                clearTimeout(colorSyncTimeoutRef.current);
                colorSyncTimeoutRef.current = null;
              }

              const defaultDaily = generateFullBioprocessCampaign('1405/05/26');
              const resetTimestamp = new Date().toISOString();
              let preservedCustomSyncUrl: string | null = null;
              try {
                preservedCustomSyncUrl = localStorage.getItem('shiftflow_custom_sync_url');
              } catch {}

              scheduleRef.current = SCHEDULE_DATA;
              personnelListRef.current = INITIAL_STAFF;
              unlockedMonthsRef.current = [];
              lockedPayrollMonthsRef.current = [];
              publishedRangeRef.current = null;
              adminPasswordRef.current = '1234';
              dailyProcessesRef.current = defaultDaily;
              processDefinitionsRef.current = DEFAULT_PROCESS_DEFINITIONS;
              showProcessScheduleRef.current = true;
              swapRequestsRef.current = [];

              setSchedule(SCHEDULE_DATA);
              setPersonnelList(INITIAL_STAFF);
              setUnlockedMonths([]);
              setLockedPayrollMonths([]);
              setPublishedRange(null);
              setAdminPassword('1234');
              setDailyProcesses(defaultDaily);
              setProcessDefinitions(DEFAULT_PROCESS_DEFINITIONS);
              setShowProcessSchedule(true);
              setSwapRequests([]);

              try {
                await resetCloudRoster({
                  schedule: SCHEDULE_DATA,
                  personnelList: INITIAL_STAFF,
                  unlockedMonths: [],
                  lockedPayrollMonths: [],
                  publishedRange: null,
                  adminPassword: '1234',
                  dailyProcesses: defaultDaily,
                  processDefinitions: DEFAULT_PROCESS_DEFINITIONS,
                  showProcessSchedule: true,
                  swapRequests: [],
                  updatedAt: resetTimestamp,
                });
              } catch (e) {
                console.error('Failed to reset cloud roster:', e);
              }

              try {
                localStorage.clear();
                if (preservedCustomSyncUrl) {
                  localStorage.setItem('shiftflow_custom_sync_url', preservedCustomSyncUrl);
                }
                localStorage.setItem('shiftflow_aban_base_v32_applied', 'true');
                localStorage.setItem(STORAGE_KEYS.SCHEDULE, JSON.stringify(SCHEDULE_DATA));
                localStorage.setItem(STORAGE_KEYS.PERSONNEL, JSON.stringify(INITIAL_STAFF));
                localStorage.setItem(STORAGE_KEYS.LOCKED, JSON.stringify([]));
                localStorage.setItem(STORAGE_KEYS.PASSWORD, '1234');
                localStorage.setItem(STORAGE_KEYS.DAILY_PROCESSES, JSON.stringify(defaultDaily));
                localStorage.setItem(STORAGE_KEYS.PROCESS_DEFINITIONS, JSON.stringify(DEFAULT_PROCESS_DEFINITIONS));
                localStorage.setItem(STORAGE_KEYS.SHOW_PROCESS_SCHEDULE, 'true');
                localStorage.setItem(STORAGE_KEYS.SWAP_REQUESTS, JSON.stringify([]));
                localStorage.setItem(STORAGE_KEYS.UPDATED_AT, resetTimestamp);
              } catch (e) {
                console.error('Failed to clean localStorage on reset:', e);
              }

              window.location.reload();
          }
      });
  };
  
  // Step 1: Validate
  const handleValidateSwap = () => {
      if (!swapTool.date || !swapTool.targetPerson) {
          setSwapMessage({ type: 'error', text: 'لطفا تاریخ و شخص جایگزین را انتخاب کنید.' });
          return;
      }
      const result = validateSwap(schedule, swapTool.date, swapTool.targetPerson, swapTool.shiftType);
      if (!result.valid) {
          setSwapMessage({ type: 'error', text: result.reason || 'خطا در جابجایی.' });
          setIsSwapReady(false);
          return;
      }

      setSwapMessage({ type: 'info', text: 'قوانین رعایت شده است. برای اعمال تغییرات دکمه تایید نهایی را بزنید.' });
      setIsSwapReady(true);
  };

  // Step 2: Execute
  const handleApplySwap = () => {
      const prev = scheduleRef.current;
      const entry = prev.find(s => s.date === swapTool.date);
      if (entry) {
          const isDay = swapTool.shiftType === 'Day';
          const targetDate = getNextJalaliDate(entry.date, 2);
          const norm = (d: string) => d.split('/').map(p => p.padStart(2, '0')).join('/');
          const targetNorm = norm(targetDate);

          const newSched = prev.map(item => {
              if (item.id === entry.id) {
                  const updates: Partial<ShiftEntry> = {};
                  if (isDay) {
                      updates.dayShiftPerson = swapTool.targetPerson;
                      if (!item.originalDayShiftPerson && item.dayShiftPerson !== swapTool.targetPerson) {
                          updates.originalDayShiftPerson = item.dayShiftPerson;
                      }
                  } else {
                      updates.nightShiftPerson = swapTool.targetPerson;
                      if (!item.originalNightShiftPerson && item.nightShiftPerson !== swapTool.targetPerson) {
                          updates.originalNightShiftPerson = item.nightShiftPerson;
                      }
                  }
                  return { ...item, ...updates };
              }
              // If Night shift was swapped, automatically update day shift 2 days later
              if (!isDay && swapTool.targetPerson && norm(item.date) === targetNorm) {
                  return { ...item, dayShiftPerson: swapTool.targetPerson };
              }
              return item;
          });
          dispatchScheduleChangeNotifications(prev, newSched);
          syncUpdatedSchedule(newSched);
          setSchedule(newSched);
          setSwapMessage({ type: 'success', text: isDay ? 'جابجایی با موفقیت انجام شد.' : 'جابجایی انجام شد و شیفت روز ۲ روز بعد نیز به‌روزرسانی گردید.' });
          setIsSwapReady(false);
          setTimeout(() => setSwapMessage(null), 3000);
      }
  };

  const handleUpdateSupervisor = () => {
      if (!swapTool.date || !swapTool.supervisorTarget) {
          setSwapMessage({ type: 'error', text: 'لطفا تاریخ و سرپرست جدید را انتخاب کنید.' });
          return;
      }
      const entry = schedule.find(s => s.date === swapTool.date);
      if (entry) {
          handleUpdateShift(entry.id, 'onCallPerson', swapTool.supervisorTarget);
          setSwapMessage({ type: 'success', text: 'سرپرست شیفت تغییر کرد.' });
          setTimeout(() => setSwapMessage(null), 3000);
      }
  };

  const handleToggleHolidaySetting = () => {
      if (!swapTool.date) return;
      const entry = schedule.find(s => s.date === swapTool.date);
      if (entry) {
          handleToggleHoliday(entry.id);
      }
  };

  // Filter current month data for view
  const currentMonthData = schedule.filter(s => s.date.startsWith(`${currentYear}/${currentMonth.code}`));
  // Helper to get current selection stats for Swap Tool
  const currentSwapEntry = swapTool.date ? schedule.find(s => s.date === swapTool.date) : null;

  if (isCloudLoading) {
    return (
      <div className="min-h-screen bg-slate-900 flex flex-col items-center justify-center p-6 text-white font-sans dir-rtl select-none">
        <div className="w-16 h-16 relative flex items-center justify-center mb-6">
          <div className="absolute inset-0 rounded-full border-4 border-emerald-500/20 animate-ping"></div>
          <div className="w-12 h-12 rounded-full border-4 border-emerald-500 border-t-transparent animate-spin"></div>
        </div>
        <div className="bg-emerald-600 text-white px-3.5 py-1.5 rounded-xl font-black text-xl mb-3 shadow-lg shadow-emerald-950/40" style={{ fontFamily: '"Times New Roman", Times, serif' }}>
          FMD
        </div>
        <h2 className="text-lg sm:text-xl font-black mb-2 text-slate-100">سامانه شیفت تولید</h2>
        <p className="text-xs sm:text-sm text-slate-400 text-center max-w-xs leading-relaxed">
          در حال بارگذاری و دریافت آخرین نسخه ثبت‌شده از سرور ابری...
        </p>
      </div>
    );
  }

  return (
    <div className="min-h-screen pb-12">
      {/* Navbar */}
      <nav className="main-navbar bg-white/95 backdrop-blur-md border-b border-slate-200 sticky top-0 z-50 no-print shadow-xs transition-all">
        <div className="max-w-7xl mx-auto px-2 sm:px-6 lg:px-8">
          <div className="flex justify-between items-center h-14 sm:h-16 gap-1.5 sm:gap-4">
            
            {/* Branding & Status Info */}
            <div className="flex items-center gap-1.5 sm:gap-3 min-w-0 flex-1 overflow-hidden">
              <div className="bg-emerald-600 text-white px-1.5 sm:px-2 py-0.5 sm:py-1 rounded-lg min-w-[32px] sm:min-w-[42px] h-8 sm:h-9 flex items-center justify-center shadow-xs shrink-0">
                 <span className="font-bold text-xs sm:text-lg leading-none" style={{ fontFamily: '"Times New Roman", Times, serif' }}>FMD</span>
              </div>
              <div className="min-w-0 flex-1 overflow-hidden">
                <h1 className="text-xs sm:text-base md:text-lg font-black text-slate-800 tracking-tight leading-tight truncate">
                  سامانه شیفت تولید
                </h1>
                <div className="flex items-center gap-1 sm:gap-1.5 mt-0.5 overflow-hidden whitespace-nowrap">
                  {isOwner ? (
                    <span className="inline-flex items-center gap-1 bg-amber-50 text-amber-800 text-[9px] sm:text-[10px] font-black px-1.5 py-0.5 rounded-full border border-amber-200 whitespace-nowrap shrink-0">
                       <Crown size={10} className="text-amber-600 shrink-0" />
                       <span className="hidden sm:inline">مدیر پنل</span>
                       <span className="sm:hidden">مدیر</span>
                    </span>
                  ) : (
                    <span className="hidden sm:inline text-[10px] text-slate-400 font-medium whitespace-nowrap">
                       سامانه مشاهده شیفت‌ها
                    </span>
                  )}

                  {/* Cloud & Server Sync Live Status Indicator */}
                  {syncStatus === 'synced' ? (
                    <span 
                      className="inline-flex items-center gap-1 sm:gap-1.5 text-[9px] sm:text-[10px] font-bold text-emerald-800 bg-emerald-50 px-1.5 sm:px-2.5 py-0.5 rounded-full border border-emerald-200/90 whitespace-nowrap shrink-0 shadow-2xs" 
                      title={`${syncDetails.serverConnected ? 'سرور واسط: متصل' : 'حالت مستقیم ابری'}${syncDetails.firestoreConnected ? ' | دیتابیس ابری فایربیس: متصل' : ''}${syncDetails.lastSyncTime ? ' | آخرین همگام‌سازی: ' + syncDetails.lastSyncTime : ''}`}
                    >
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse shrink-0"></span>
                      <Server size={10} className="text-emerald-600 shrink-0 hidden xs:inline" />
                      <span className="hidden md:inline">
                        {syncDetails.serverConnected && syncDetails.firestoreConnected
                          ? 'همگام (سرور + فایربیس)'
                          : syncDetails.serverConnected
                          ? 'همگام مستقیم (بدون فیلتر)'
                          : syncDetails.firestoreConnected
                          ? 'همگام (فایربیس آنلاین)'
                          : 'همگام'}
                      </span>
                      <span className="md:hidden">همگام</span>
                    </span>
                  ) : syncStatus === 'syncing' ? (
                    <span className="inline-flex items-center gap-1 text-[9px] sm:text-[10px] font-bold text-amber-700 bg-amber-50 px-1.5 sm:px-2 py-0.5 rounded-full border border-amber-200 animate-pulse whitespace-nowrap shrink-0" title="در حال ذخیره و انتشار تغییرات در سرور و دیتابیس ابری...">
                      <CloudUpload size={10} className="text-amber-600 shrink-0" />
                      <span className="hidden sm:inline">در حال ذخیره...</span>
                      <span className="sm:hidden">ذخیره...</span>
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={handleForceSync}
                      disabled={isForceSyncing}
                      className="inline-flex items-center gap-1 text-[9px] sm:text-[10px] font-bold text-rose-700 bg-rose-50 hover:bg-rose-100 px-1.5 sm:px-2 py-0.5 rounded-full border border-rose-200 whitespace-nowrap shrink-0 cursor-pointer transition"
                      title={
                        syncDetails.isQuotaExhausted
                          ? 'سهمیه رایگان روزانه دیتابیس تمام شده است؛ برای تلاش مجدد کلیک کنید'
                          : 'عدم دسترسی به دیتابیس ابری (در ایران ممکن است بدون سرور واسط به فیلترشکن نیاز باشد) — برای تلاش مجدد کلیک کنید'
                      }
                    >
                      <Cloud size={10} className="text-rose-500 shrink-0" />
                      <span>{isForceSyncing ? 'در حال بررسی...' : 'آفلاین (تلاش مجدد)'}</span>
                    </button>
                  )}
                </div>
              </div>
            </div>
            
            {/* Navigation Tabs & Actions */}
            <div className="flex items-center gap-1 sm:gap-2 shrink-0">
              {/* Segmented Tab Pill - Only visible when Manager is logged in */}
              {isOwner && (
                <div className="flex items-center bg-slate-100 p-0.5 sm:p-1 rounded-xl border border-slate-200/80 animate-in fade-in duration-150">
                  <button 
                    onClick={() => setActiveTab('dashboard')}
                    className={`px-1.5 sm:px-3 py-1 sm:py-1.5 rounded-lg text-[11px] sm:text-sm font-bold transition-all cursor-pointer whitespace-nowrap ${
                      activeTab === 'dashboard' 
                        ? 'bg-white text-slate-900 shadow-xs' 
                        : 'text-slate-500 hover:text-slate-900'
                    }`}
                  >
                    داشبورد
                  </button>
                  <button 
                    onClick={() => setActiveTab('settings')}
                    className={`px-1.5 sm:px-3 py-1 sm:py-1.5 rounded-lg text-[11px] sm:text-sm font-bold transition-all cursor-pointer whitespace-nowrap ${
                      activeTab === 'settings' 
                        ? 'bg-white text-slate-900 shadow-xs' 
                        : 'text-slate-500 hover:text-slate-900'
                    }`}
                  >
                    تنظیمات
                  </button>
                </div>
              )}

              {/* 3 Settings Subtabs in Top Navbar on Medium+ Screens */}
              {activeTab === 'settings' && isOwner && (
                <div className="hidden lg:grid grid-cols-3 items-center bg-slate-100 p-1 rounded-xl border border-slate-200/80 animate-in fade-in duration-150 min-w-[290px]">
                  <button
                    onClick={() => handleSelectSettingsSubTab('general')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer whitespace-nowrap text-center ${
                      settingsSubTab === 'general'
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-500 hover:text-slate-900'
                    }`}
                  >
                    تنظیمات جنرال
                  </button>
                  <button
                    onClick={() => handleSelectSettingsSubTab('shifts')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer whitespace-nowrap text-center ${
                      settingsSubTab === 'shifts'
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-500 hover:text-slate-900'
                    }`}
                  >
                    شیفت‌ها
                  </button>
                  <button
                    onClick={() => handleSelectSettingsSubTab('processes')}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer whitespace-nowrap text-center ${
                      settingsSubTab === 'processes'
                        ? 'bg-white text-slate-900 shadow-xs'
                        : 'text-slate-500 hover:text-slate-900'
                    }`}
                  >
                    پروسه‌ها
                  </button>
                </div>
              )}

              {/* Android / Mobile App Latest Release Button (Icon-only on mobile) */}
              <PWAInstallButton schedule={schedule} />

              {/* Shift Swap Request & Manager 1-Click Approval Button */}
              <ShiftSwapButton
                schedule={schedule}
                personnelList={personnelList}
                shiftWorkers={shiftWorkers}
                swapRequests={swapRequests}
                isOwner={isOwner}
                onOpenOwnerLogin={() => {
                  setIntendedTab('dashboard');
                  setIsPasswordModalOpen(true);
                }}
                onCreateSwapRequest={handleCreateSwapRequest}
                onApproveSwapRequest={handleApproveSwapRequest}
                onRejectSwapRequest={handleRejectSwapRequest}
                onCancelSwapRequest={handleCancelSwapRequest}
                onClearResolvedSwapRequests={handleClearResolvedSwapRequests}
              />

              {/* User Settings & Smart Shift Notification Center (For All Users) */}
              <UserSettingsButton
                schedule={schedule}
                personnelList={personnelList}
                dailyProcesses={dailyProcesses}
                swapRequests={swapRequests}
                currentMonthName={currentMonth.name}
                currentYear={currentYear}
                currentMonthCode={currentMonth.code}
                isOwner={isOwner}
              />

              {/* AI Assistant Toggle for Manager */}
              {isOwner && (
                <button
                  type="button"
                  onClick={() => setShowAiAssistant(prev => {
                    const nextVal = !prev;
                    try { localStorage.setItem('shiftflow_show_ai_assistant', String(nextVal)); } catch {}
                    return nextVal;
                  })}
                  className={`flex items-center justify-center gap-1 text-xs font-bold w-8 h-8 sm:w-auto sm:h-9 sm:px-2.5 sm:py-1.5 rounded-xl transition shadow-2xs cursor-pointer whitespace-nowrap shrink-0 border ${
                    showAiAssistant 
                      ? 'bg-indigo-50 border-indigo-200 text-indigo-700 hover:bg-indigo-100'
                      : 'bg-slate-100 border-slate-200 text-slate-500 hover:bg-slate-200 hover:text-slate-800'
                  }`}
                  title={showAiAssistant ? 'برای بستن و پنهان‌سازی دستیار هوش مصنوعی کلیک کنید' : 'برای فعال‌سازی دستیار هوش مصنوعی کلیک کنید'}
                >
                  <Sparkles size={14} className={showAiAssistant ? 'text-indigo-600' : 'text-slate-400'} />
                  <span className="hidden lg:inline">دستیار هوش مصنوعی:</span>
                  <span className="hidden sm:inline">{showAiAssistant ? 'روشن' : 'خاموش'}</span>
                </button>
              )}

              {/* Login / Logout Action */}
              {isOwner ? (
                <button
                  onClick={handleLogoutOwner}
                  className="flex items-center justify-center gap-1 text-xs font-bold text-red-600 hover:text-red-700 bg-red-50 hover:bg-red-100 border border-red-200 w-8 h-8 sm:w-auto sm:h-9 sm:px-2.5 sm:py-1.5 rounded-xl transition shadow-2xs cursor-pointer whitespace-nowrap shrink-0"
                  title="خروج از حساب مدیر پنل"
                >
                  <LogOut size={14} className="shrink-0" />
                  <span className="hidden sm:inline">خروج مدیر</span>
                </button>
              ) : (
                <button
                  onClick={() => {
                    setIntendedTab('dashboard');
                    setIsPasswordModalOpen(true);
                  }}
                  className="flex items-center justify-center gap-1 text-xs font-bold text-slate-700 hover:text-emerald-700 bg-slate-50 hover:bg-emerald-50 border border-slate-200 hover:border-emerald-300 h-8 sm:h-9 px-2 sm:px-2.5 py-1 sm:py-1.5 rounded-xl transition shadow-2xs cursor-pointer whitespace-nowrap shrink-0"
                  title="ورود به پنل مدیریت"
                >
                  <KeyRound size={13} className="text-emerald-600 shrink-0" />
                  <span className="text-[11px] sm:text-xs">ورود</span>
                </button>
              )}
            </div>
          </div>
        </div>
      </nav>

      {/* Staged Preview Sticky Banner */}
      {isStagingPreview && (
        <div className="bg-amber-500 text-slate-900 border-b-2 border-amber-600 px-4 py-2.5 sticky top-14 sm:top-16 z-40 shadow-md animate-in fade-in slide-in-from-top-2 no-print">
          <div className="max-w-7xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-2.5 text-xs">
            <div className="flex items-center gap-2 font-bold text-right">
              <span className="flex h-2.5 w-2.5 relative shrink-0">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-white opacity-75"></span>
                <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-white"></span>
              </span>
              <span>
                پیش‌نمایش موقت ورودی: <b>{stagingMeta?.source || 'فایل ورودی'}</b> {stagingMeta?.rangeText ? `(${stagingMeta.rangeText})` : ''} — این تغییرات در داشبورد شما بارگذاری شده اما هنوز ذخیره نهایی نشده است.
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {isOwner && (
                <button
                  type="button"
                  onClick={() => {
                    setShowAiAssistant(true);
                    try { localStorage.setItem('shiftflow_show_ai_assistant', 'true'); } catch {}
                    setOpenChatSignal(prev => prev + 1);
                  }}
                  className="bg-indigo-700 hover:bg-indigo-800 active:scale-95 text-white font-black px-3 py-1.5 rounded-lg shadow-sm transition flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                >
                  <Sparkles size={14} className="shrink-0" />
                  <span>ویرایش با چت هوشمند</span>
                </button>
              )}
              <button
                type="button"
                onClick={handleSaveStagingFinal}
                disabled={isSavingChanges}
                className="bg-emerald-700 hover:bg-emerald-800 active:scale-95 text-white font-black px-3.5 py-1.5 rounded-lg shadow-sm transition flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
              >
                <Save size={14} className="shrink-0" />
                <span>{isSavingChanges ? 'در حال ذخیره...' : 'ذخیره و انتشار نهایی'}</span>
              </button>
              <button
                type="button"
                onClick={handleCancelStaging}
                className="bg-amber-800 hover:bg-amber-900 text-white font-bold px-3 py-1.5 rounded-lg transition flex items-center gap-1 cursor-pointer whitespace-nowrap"
              >
                <X size={14} className="shrink-0" />
                <span>انصراف</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Content */}
      <main className="main-content max-w-7xl mx-auto px-3 sm:px-6 lg:px-8 py-4 sm:py-8">
        {/* Global Save / Sync Status Notification (visible across BOTH Dashboard & Settings) */}
        {saveNotice && (
          <div className={`mb-4 p-3.5 sm:p-4 rounded-xl shadow-md flex flex-wrap items-center justify-between gap-3 animate-in fade-in slide-in-from-top-2 no-print ${
            saveNotice.type === 'success' ? 'bg-emerald-600 text-white' : 'bg-rose-600 text-white'
          }`}>
            <div className="flex items-center gap-2.5 font-bold text-xs sm:text-sm">
              {saveNotice.type === 'success' ? (
                <CheckCircle2 size={18} className="shrink-0 text-emerald-100" />
              ) : (
                <AlertCircle size={18} className="shrink-0 text-rose-100" />
              )}
              <span>{saveNotice.message}</span>
            </div>
            <div className="flex items-center gap-2">
              {saveNotice.type === 'error' && (
                <button
                  type="button"
                  onClick={handleManualSaveChanges}
                  disabled={isSavingChanges}
                  className="bg-white/95 hover:bg-white text-rose-700 font-black text-xs px-3 py-1.5 rounded-lg shadow-xs transition cursor-pointer whitespace-nowrap"
                >
                  {isSavingChanges ? 'در حال ارسال...' : 'تلاش مجدد ذخیره ابری'}
                </button>
              )}
              <button
                type="button"
                onClick={() => setSaveNotice(null)}
                className="text-white/80 hover:text-white p-1 cursor-pointer"
                aria-label="بستن اعلان"
              >
                <X size={18} />
              </button>
            </div>
          </div>
        )}
        {activeTab === 'dashboard' || !isOwner ? (
          <Dashboard 
            scheduleData={currentMonthData}
            fullSchedule={schedule}
            shiftWorkers={shiftWorkers}
            supervisors={supervisors}
            personnelList={personnelList}
            monthName={currentMonth.name}
            monthCode={currentMonth.code}
            year={currentYear}
            onPrevMonth={handlePrevMonth}
            onNextMonth={handleNextMonth}
            onUpdateShift={handleUpdateShift}
            onToggleHoliday={handleToggleHoliday}
            onOpenReport={() => setIsReportModalOpen(true)}
            onAddExtraPerson={handleAddExtraPerson}
            onRemoveExtraPerson={handleRemoveExtraPerson}
            onReplaceExtraPerson={handleReplaceExtraPerson}
            isLocked={isCurrentMonthLocked}
            onToggleLock={handleToggleLock}
            lockedPayrollMonths={lockedPayrollMonths}
            onTogglePayrollLock={handleTogglePayrollLock}
            onRegenerate={handleRegenerate}
            onNavigateToToday={handleNavigateToToday}
            isOwner={isOwner}
            onOpenOwnerLogin={() => setIsPasswordModalOpen(true)}
            onLogoutOwner={handleLogoutOwner}
            publishedRange={publishedRange}
            onSavePublishedRange={handleSavePublishedRange}
            dailyProcesses={dailyProcesses}
            onSaveDailyProcesses={handleSaveDailyProcesses}
            processDefinitions={processDefinitions}
            showProcessSchedule={showProcessSchedule}
            onApplyFairnessBalancing={handleApplyFairnessBalancing}
            onAnalyzeFairnessWithAI={handleAnalyzeFairnessWithAI}
            onApplySmartMonthSchedule={handleApplySmartMonthSchedule}
            pinnedSlots={pinnedSlots}
            onTogglePinSlot={handleTogglePinSlot}
          />
        ) : (
          <div className="relative min-h-[80vh]">
             {/* 1. Transparent Interceptor Layer (Invisible Shield) */}
             {!isSettingsUnlocked && (
                 <div 
                    className="absolute inset-0 z-40 cursor-pointer"
                    onClick={() => setIsPasswordModalOpen(true)}
                    title="برای ایجاد تغییرات کلیک کنید"
                 ></div>
             )}
             
             {/* 3. CHANGE PASSWORD MODAL */}
             {isChangePwdOpen && (
                 <div 
                    className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] flex items-center justify-center p-4 animate-in fade-in duration-200"
                    onClick={() => setChangePwdOpen(false)}
                 >
                     <div 
                         className="bg-white p-6 rounded-2xl shadow-2xl border border-slate-200 w-full max-w-sm animate-in zoom-in-95 relative" 
                         onClick={e => e.stopPropagation()}
                     >
                         <div className="flex justify-between items-center mb-4 border-b pb-3">
                             <h3 className="font-bold text-slate-800 text-lg flex items-center gap-2">
                                 <KeyRound size={20} className="text-emerald-500" />
                                 تغییر رمز عبور تنظیمات
                             </h3>
                             <button onClick={() => setChangePwdOpen(false)} className="text-slate-400 hover:text-slate-600"><X size={20} /></button>
                         </div>
                         
                         <div className="space-y-3">
                             <div>
                                 <label className="text-xs font-bold text-slate-800 mb-1 block">رمز فعلی</label>
                                 <input 
                                    type="password"
                                    className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-sm focus:ring-1 focus:ring-emerald-500 outline-none text-center dir-ltr text-slate-900 font-bold"
                                    value={pwdForm.current}
                                    onChange={e => setPwdForm({...pwdForm, current: e.target.value})}
                                 />
                             </div>
                             <div>
                                 <label className="text-xs font-bold text-slate-800 mb-1 block">رمز جدید</label>
                                 <input 
                                    type="password"
                                    className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-sm focus:ring-1 focus:ring-emerald-500 outline-none text-center dir-ltr text-slate-900 font-bold"
                                    value={pwdForm.new}
                                    onChange={e => setPwdForm({...pwdForm, new: e.target.value})}
                                 />
                             </div>
                             <div>
                                 <label className="text-xs font-bold text-slate-800 mb-1 block">تکرار رمز جدید</label>
                                 <input 
                                    type="password"
                                    className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-sm focus:ring-1 focus:ring-emerald-500 outline-none text-center dir-ltr text-slate-900 font-bold"
                                    value={pwdForm.confirm}
                                    onChange={e => setPwdForm({...pwdForm, confirm: e.target.value})}
                                 />
                             </div>

                             {changePwdError && (
                               <div className="bg-rose-50 border border-rose-200 text-rose-700 rounded-lg px-3 py-2 text-xs font-bold flex items-center gap-1.5">
                                 <AlertCircle size={14} className="shrink-0" />
                                 <span>{changePwdError}</span>
                               </div>
                             )}

                             <div className="flex gap-2 mt-4 pt-2">
                                 <button 
                                    onClick={() => { setChangePwdOpen(false); setChangePwdError(null); }}
                                    className="flex-1 bg-slate-100 hover:bg-slate-200 text-slate-700 px-3 py-2 rounded-lg text-sm font-bold transition"
                                 >
                                     انصراف
                                 </button>
                                 <button 
                                    onClick={handleChangePassword}
                                    className="flex-1 bg-emerald-600 text-white px-3 py-2 rounded-lg text-sm font-bold hover:bg-emerald-700 transition shadow-md"
                                 >
                                     تغییر رمز
                                 </button>
                             </div>
                         </div>
                     </div>
                 </div>
             )}

             {/* 4. Settings Content (Visible but covered by shield if locked) */}
             <div className="max-w-4xl mx-auto space-y-6">
                
                {/* Top Sticky Header with the 3 Segmented Tabs (styled like the top of the app) and Save Actions */}
                <div className="bg-white/95 backdrop-blur-md rounded-2xl shadow-xs border border-slate-200 p-2.5 sm:p-3.5 flex flex-col md:flex-row items-center justify-between gap-3 sticky top-14 sm:top-16 z-30 transition-all">
                    {/* The 3 Tabs - Symmetrical 3-column grid */}
                    <div className="w-full md:w-auto">
                        <div className="grid grid-cols-3 items-center bg-slate-100 p-1 rounded-xl border border-slate-200/80 w-full md:min-w-[340px]">
                            <button
                                type="button"
                                onClick={() => handleSelectSettingsSubTab('general')}
                                className={`h-9 px-3 sm:px-4 rounded-lg text-xs sm:text-sm font-bold transition-all cursor-pointer whitespace-nowrap flex items-center justify-center text-center ${
                                    settingsSubTab === 'general'
                                        ? 'bg-white text-slate-900 shadow-xs'
                                        : 'text-slate-500 hover:text-slate-900'
                                }`}
                            >
                                تنظیمات جنرال
                            </button>

                            <button
                                type="button"
                                onClick={() => handleSelectSettingsSubTab('shifts')}
                                className={`h-9 px-3 sm:px-4 rounded-lg text-xs sm:text-sm font-bold transition-all cursor-pointer whitespace-nowrap flex items-center justify-center text-center ${
                                    settingsSubTab === 'shifts'
                                        ? 'bg-white text-slate-900 shadow-xs'
                                        : 'text-slate-500 hover:text-slate-900'
                                }`}
                            >
                                شیفت‌ها
                            </button>

                            <button
                                type="button"
                                onClick={() => handleSelectSettingsSubTab('processes')}
                                className={`h-9 px-3 sm:px-4 rounded-lg text-xs sm:text-sm font-bold transition-all cursor-pointer whitespace-nowrap flex items-center justify-center text-center ${
                                    settingsSubTab === 'processes'
                                        ? 'bg-white text-slate-900 shadow-xs'
                                        : 'text-slate-500 hover:text-slate-900'
                                }`}
                            >
                                پروسه‌ها
                            </button>
                        </div>
                    </div>

                    {/* Quick Actions (Password & Save) */}
                    <div className="grid grid-cols-2 sm:flex items-center gap-2 w-full md:w-auto justify-end shrink-0">
                        <button 
                            type="button"
                            onClick={() => setChangePwdOpen(true)}
                            className="h-9 flex items-center justify-center gap-1.5 text-xs text-slate-700 hover:text-emerald-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 transition font-bold px-3.5 rounded-xl cursor-pointer shadow-2xs whitespace-nowrap"
                            title="تغییر رمز عبور مدیریت"
                        >
                            <KeyRound size={14} className="text-emerald-600 shrink-0" />
                            <span>تغییر رمز</span>
                        </button>

                        <button 
                            type="button"
                            id="btn-save-settings-top"
                            onClick={handleManualSaveChanges}
                            disabled={isSavingChanges}
                            className="h-9 flex items-center justify-center gap-1.5 bg-emerald-600 hover:bg-emerald-700 active:scale-95 disabled:bg-slate-400 text-white font-black text-xs sm:text-sm px-4 sm:px-5 rounded-xl shadow-xs transition-all cursor-pointer whitespace-nowrap"
                        >
                            {isSavingChanges ? (
                                <>
                                    <RefreshCw size={14} className="animate-spin shrink-0" />
                                    <span>در حال ذخیره...</span>
                                </>
                            ) : (
                                <>
                                    <Save size={15} className="shrink-0" />
                                    <span>ذخیره تغییرات</span>
                                </>
                            )}
                        </button>
                    </div>
                </div>

                {/* Notice banner moved to top of <main> so it is visible across all tabs */}

                {/* --- TAB 1: تنظیمات جنرال --- */}
                {settingsSubTab === 'general' && (
                    <div className="space-y-6 animate-in fade-in duration-200">
                        {/* Network & Dual Sync Status Card */}
                <div className="bg-white rounded-2xl shadow-xs border border-slate-200/90 p-4 sm:p-5">
                    <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
                        <div className="flex items-start gap-3">
                            <div className="w-10 h-10 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center shrink-0 border border-blue-100">
                                <Server size={20} />
                            </div>
                            <div>
                                <div className="flex items-center gap-2 flex-wrap">
                                    <h3 className="text-sm sm:text-base font-bold text-slate-900">وضعیت همگام‌سازی شبکه (Direct Server Sync)</h3>
                                    <span className="inline-flex items-center gap-1 text-[10px] font-bold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200">
                                        <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
                                        سرور مستقیم فعال است (بدون فیلترشکن)
                                    </span>
                                </div>
                                <p className="text-xs text-slate-500 mt-1 leading-relaxed">
                                    جهت رفع اختلال مسدود بودن فایربیس روی شبکه برخی همکاران، همگام‌سازی مستقیماً از طریق سرور اختصاصی برنامه انجام می‌شود و پرسنل بدون فیلترشکن به جدیدترین نسخه شیفت‌ها دسترسی دارند.
                                </p>
                                <div className="flex items-center gap-3 mt-2 text-[11px] text-slate-600 flex-wrap">
                                    <span className="inline-flex items-center gap-1">
                                        <span className={`w-2 h-2 rounded-full ${syncDetails.serverConnected ? 'bg-emerald-500' : 'bg-slate-400'}`}></span>
                                        سرور داخلی برنامه: <strong>{syncDetails.serverConnected ? 'متصل و زنده' : 'آماده به کار'}</strong>
                                    </span>
                                    <span className="text-slate-300">•</span>
                                    <span className="inline-flex items-center gap-1">
                                        <span className={`w-2 h-2 rounded-full ${syncDetails.firestoreConnected ? 'bg-emerald-500' : (syncDetails.isQuotaExhausted ? 'bg-amber-400' : 'bg-slate-400')}`}></span>
                                        دیتابیس ابری فایربیس: <strong>{syncDetails.firestoreConnected ? 'متصل' : (syncDetails.isQuotaExhausted ? 'سهمیه روزانه تکمیل (سرور مستقیم فعال است)' : 'قفل شبکه (سرور مستقیم فعال است)')}</strong>
                                    </span>
                                    {syncDetails.lastSyncTime && (
                                        <>
                                            <span className="text-slate-300">•</span>
                                            <span>آخرین همگام‌سازی: <strong>{syncDetails.lastSyncTime}</strong></span>
                                        </>
                                    )}
                                </div>
                            </div>
                        </div>

                        <button
                            type="button"
                            onClick={handleForceSync}
                            disabled={isForceSyncing}
                            className="w-full md:w-auto flex items-center justify-center gap-1.5 text-xs text-slate-700 hover:text-blue-700 bg-slate-50 hover:bg-blue-50/60 border border-slate-200 hover:border-blue-200 transition font-bold px-3.5 py-2 rounded-xl cursor-pointer shadow-2xs whitespace-nowrap shrink-0"
                            title="دریافت آنی آخرین وضعیت شیفت‌ها از سرور"
                        >
                            <RefreshCw size={14} className={isForceSyncing ? 'animate-spin text-blue-600' : 'text-slate-500'} />
                            <span>{isForceSyncing ? 'در حال همگام‌سازی...' : 'بروزرسانی از سرور'}</span>
                        </button>
                    </div>
                </div>

                        {/* 4. Next Month Generation (Manual) */}
                <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden">
                    <div className="p-6 border-b border-slate-100 bg-slate-50 flex justify-between items-center">
                        <h2 className="text-lg font-bold text-slate-800 flex items-center gap-2">
                            <CalendarPlus className="text-purple-500" size={20} />
                            تولید تقویم آینده
                        </h2>
                        <span className="text-xs bg-white border px-2 py-1 rounded text-slate-500">هوشمند</span>
                    </div>
                    
                    <div className="p-6 flex flex-col md:flex-row items-center justify-between gap-4">
                        <div className="text-sm text-slate-600 leading-6">
                            <p>اگر می‌خواهید برنامه ماه‌های آینده را از هم‌اکنون تولید کنید، از این بخش استفاده کنید.</p>
                            <p className="text-xs text-slate-400">سیستم به صورت خودکار آخرین ماه موجود را شناسایی کرده و ماه بعد از آن را تولید می‌کند.</p>
                        </div>
                        <button 
                            onClick={handleManualAddNextMonth}
                            className="bg-purple-600 hover:bg-purple-700 text-white px-6 py-3 rounded-xl font-bold transition shadow-md flex items-center gap-2 whitespace-nowrap"
                        >
                            <CalendarPlus size={18} />
                            ایجاد برنامه {nextGenInfo.label} {nextGenInfo.year}
                        </button>
                    </div>
                </div>

                        <DataManagement 
                    currentData={{ schedule, personnel: personnelList, lockedMonths: unlockedMonths, lockedPayrollMonths, publishedRange, dailyProcesses, processDefinitions, showProcessSchedule }} 
                    onImport={handleImport}
                    onCloudRestore={handleCloudRestore}
                    onStagePreview={handleStagePreview}
                    onReset={handleReset}
                    onTogglePayrollLock={handleTogglePayrollLock}
                    isOwner={isOwner}
                />
                    </div>
                )}

                {/* --- TAB 2: شیفت --- */}
                {settingsSubTab === 'shifts' && (
                    <div className="space-y-6 animate-in fade-in duration-200">
                        {/* 1. Experts Section */}
                <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden">
                    <div className="p-6 border-b border-slate-100 bg-slate-50 flex justify-between items-center">
                        <h2 className="text-lg font-bold text-slate-800 flex items-center gap-2">
                            <Users className="text-amber-500" size={20} />
                            لیست کارشناسان
                        </h2>
                        <span className="text-xs bg-white border px-2 py-1 rounded text-slate-500">کارشناس</span>
                    </div>
                    
                    <div className="p-4 sm:p-6 space-y-6">
                        {/* Toggle Add Form */}
                        {!isAddingShiftPerson ? (
                             <button 
                                onClick={() => handleStartAddingPersonnel('Shift')}
                                className="w-full py-3 border-2 border-dashed border-slate-300 rounded-xl text-slate-500 font-bold hover:border-amber-400 hover:text-amber-600 hover:bg-amber-50 transition flex items-center justify-center gap-2"
                             >
                                <Plus size={20} />
                                افزودن کارشناس جدید
                             </button>
                        ) : (
                            <div className="flex gap-2 p-3.5 bg-slate-50 border border-slate-200 rounded-xl animate-in fade-in slide-in-from-top-2">
                                <input 
                                    autoFocus
                                    type="text" 
                                    placeholder="نام کارشناس جدید..." 
                                    className="flex-1 border border-slate-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-amber-500 outline-none text-slate-900 bg-white"
                                    value={newPersonName}
                                    onChange={(e) => setNewPersonName(e.target.value)}
                                    onKeyDown={(e) => e.key === 'Enter' && handleAddPersonnel('Shift')}
                                />
                                <button 
                                    onClick={() => { setIsAddingShiftPerson(false); setNewPersonName(''); }}
                                    className="bg-slate-200 hover:bg-slate-300 text-slate-600 px-3 py-2 rounded-lg transition"
                                    title="انصراف"
                                >
                                    <X size={18} />
                                </button>
                                <button 
                                    onClick={() => handleAddPersonnel('Shift')}
                                    className="bg-amber-500 hover:bg-amber-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 transition font-bold text-sm"
                                >
                                    <Check size={18} />
                                    تایید
                                </button>
                            </div>
                        )}

                        {/* List */}
                        <div className="space-y-2">
                            {personnelList.filter(p => p.roles.includes('Shift')).map((person) => (
                                <div key={person.name} className="flex flex-wrap items-center justify-between gap-2 p-3 bg-white border border-slate-100 rounded-xl hover:border-amber-200 hover:shadow-sm transition-all group relative">
                                    <div className="flex items-center gap-3 min-w-0">
                                        <div className={`w-2 h-2 rounded-full ${person.isActive ? 'bg-emerald-500' : 'bg-slate-300'}`}></div>
                                        
                                        {/* Distinct Vibrant Color Indicator with direct customization */}
                                        <label className="relative cursor-pointer group/color shrink-0" title="تغییر رنگ اختصاصی در نمودار">
                                            <div 
                                                className="w-4 h-4 rounded-full border border-black/15 shadow-xs shrink-0 ring-2 ring-white group-hover/color:scale-125 transition-transform"
                                                style={{ backgroundColor: person.color || getPersonColor(person.name, personnelList) }}
                                            />
                                            <input 
                                                type="color" 
                                                value={person.color || getPersonColor(person.name, personnelList)}
                                                onChange={(e) => handleColorChange(person.name, e.target.value)}
                                                className="absolute inset-0 opacity-0 cursor-pointer w-full h-full pointer-events-auto"
                                            />
                                        </label>

                                        <span className={`font-medium ${person.isActive ? 'text-slate-800' : 'text-slate-400 line-through'}`}>
                                            {person.name}
                                        </span>
                                    </div>
                                    <div className="flex items-center gap-2 flex-wrap">
                                        <select
                                            value={person.skillLevel || 'specialist'}
                                            onChange={(e) => handleSkillLevelChange(person.name, e.target.value as SkillLevel)}
                                            className="h-8 bg-slate-50 border border-slate-200 rounded-lg px-2 text-xs font-semibold text-slate-700 cursor-pointer"
                                            title="سطح مهارت و صلاحیت شیفت"
                                        >
                                            <option value="specialist">{SKILL_LEVEL_LABELS.specialist}</option>
                                            <option value="technician">{SKILL_LEVEL_LABELS.technician}</option>
                                            <option value="trainee">{SKILL_LEVEL_LABELS.trainee}</option>
                                        </select>
                                        <div className="flex items-center gap-1.5 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity">
                                            <button 
                                                onClick={() => movePersonnel(person.name, 'up', 'Shift')}
                                                className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded"
                                                title="بالا"
                                            >
                                                <ArrowUp size={16} />
                                            </button>
                                            <button 
                                                onClick={() => movePersonnel(person.name, 'down', 'Shift')}
                                                className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded"
                                                title="پایین"
                                            >
                                                <ArrowDown size={16} />
                                            </button>
                                            <div className="w-px h-4 bg-slate-200 mx-1"></div>
                                            <button 
                                                onClick={() => handleToggleActive(person.name)}
                                                className="text-xs px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-600 rounded"
                                            >
                                                {person.isActive ? 'غیرفعال' : 'فعال'}
                                            </button>
                                            <button 
                                                onClick={() => handleRemovePersonnel(person.name)}
                                                className="p-1.5 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded"
                                            >
                                                <Trash2 size={16} />
                                            </button>
                                        </div>
                                    </div>
                                </div>
                            ))}
                        </div>
                    </div>
                </div>

                {/* 2. Supervisors Section */}
                <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden">
                    <div className="p-6 border-b border-slate-100 bg-slate-50 flex justify-between items-center">
                        <h2 className="text-lg font-bold text-slate-800 flex items-center gap-2">
                            <UserCog className="text-emerald-500" size={20} />
                            لیست سرپرستان
                        </h2>
                        <span className="text-xs bg-white border px-2 py-1 rounded text-slate-500">سرپرست</span>
                    </div>
                    
                    <div className="p-4 sm:p-6 space-y-6">
                        {/* Toggle Add Form */}
                        {!isAddingSupervisor ? (
                             <button 
                                onClick={() => handleStartAddingPersonnel('Supervisor')}
                                className="w-full py-3 border-2 border-dashed border-slate-300 rounded-xl text-slate-500 font-bold hover:border-emerald-400 hover:text-emerald-600 hover:bg-emerald-50 transition flex items-center justify-center gap-2"
                             >
                                <Plus size={20} />
                                افزودن سرپرست جدید
                             </button>
                        ) : (
                            <div className="flex gap-2 p-3.5 bg-slate-50 border border-slate-200 rounded-xl animate-in fade-in slide-in-from-top-2">
                                <input 
                                    autoFocus
                                    type="text" 
                                    placeholder="نام سرپرست جدید..." 
                                    className="flex-1 border border-slate-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-emerald-500 outline-none text-slate-900 bg-white"
                                    value={newPersonName}
                                    onChange={(e) => setNewPersonName(e.target.value)}
                                    onKeyDown={(e) => e.key === 'Enter' && handleAddPersonnel('Supervisor')}
                                />
                                <button 
                                    onClick={() => { setIsAddingSupervisor(false); setNewPersonName(''); }}
                                    className="bg-slate-200 hover:bg-slate-300 text-slate-600 px-3 py-2 rounded-lg transition"
                                    title="انصراف"
                                >
                                    <X size={18} />
                                </button>
                                <button 
                                    onClick={() => handleAddPersonnel('Supervisor')}
                                    className="bg-emerald-500 hover:bg-emerald-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 transition font-bold text-sm"
                                >
                                    <Check size={18} />
                                    تایید
                                </button>
                            </div>
                        )}

                        {/* List */}
                        <div className="space-y-2">
                            {personnelList.filter(p => p.roles.includes('Supervisor')).map((person) => (
                                <div key={person.name} className="flex items-center justify-between p-3 bg-white border border-slate-100 rounded-xl hover:border-emerald-200 hover:shadow-sm transition-all group relative">
                                    <div className="flex items-center gap-3">
                                        <div className={`w-2 h-2 rounded-full ${person.isActive ? 'bg-emerald-500' : 'bg-slate-300'}`}></div>
                                        
                                        {/* Distinct Vibrant Color Indicator with direct customization */}
                                        <label className="relative cursor-pointer group/color shrink-0" title="تغییر رنگ اختصاصی در نمودار">
                                            <div 
                                                className="w-4 h-4 rounded-full border border-black/15 shadow-xs shrink-0 ring-2 ring-white group-hover/color:scale-125 transition-transform"
                                                style={{ backgroundColor: person.color || getPersonColor(person.name, personnelList) }}
                                            />
                                            <input 
                                                type="color" 
                                                value={person.color || getPersonColor(person.name, personnelList)}
                                                onChange={(e) => handleColorChange(person.name, e.target.value)}
                                                className="absolute inset-0 opacity-0 cursor-pointer w-full h-full pointer-events-auto"
                                            />
                                        </label>

                                        <span className={`font-medium ${person.isActive ? 'text-slate-800' : 'text-slate-400 line-through'}`}>
                                            {person.name}
                                        </span>
                                    </div>
                                    <div className="flex items-center gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
                                        <button 
                                            onClick={() => movePersonnel(person.name, 'up', 'Supervisor')}
                                            className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded"
                                            title="بالا"
                                        >
                                            <ArrowUp size={16} />
                                        </button>
                                        <button 
                                            onClick={() => movePersonnel(person.name, 'down', 'Supervisor')}
                                            className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded"
                                            title="پایین"
                                        >
                                            <ArrowDown size={16} />
                                        </button>
                                        <div className="w-px h-4 bg-slate-200 mx-1"></div>
                                        <button 
                                            onClick={() => handleToggleActive(person.name)}
                                            className="text-xs px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-600 rounded"
                                        >
                                            {person.isActive ? 'غیرفعال' : 'فعال'}
                                        </button>
                                        <button 
                                            onClick={() => handleRemovePersonnel(person.name)}
                                            className="p-1.5 text-slate-400 hover:text-red-500 hover:bg-red-50 rounded"
                                        >
                                            <Trash2 size={16} />
                                        </button>
                                    </div>
                                </div>
                            ))}
                        </div>
                    </div>
                </div>

                {/* 3. Shift Management Tool (Combined Swap + Edit) */}
                <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden">
                    <div className="p-6 border-b border-slate-100 bg-slate-50 flex justify-between items-center">
                        <h2 className="text-lg font-bold text-slate-800 flex items-center gap-2">
                            <Edit className="text-blue-500" size={20} />
                            مدیریت و ویرایش شیفت‌ها
                        </h2>
                        <span className="text-xs bg-white border px-2 py-1 rounded text-slate-500 font-medium">جابجایی، ویرایش و شیفت‌های چندنفره</span>
                    </div>
                    
                    <div className="p-6 space-y-8">
                        {/* SECTION A: Single Date Edit */}
                        <div className="space-y-4">
                            <h3 className="text-sm font-bold text-slate-700 flex items-center gap-2 border-b pb-2">
                                <CalendarIcon size={16} />
                                مدیریت و تنظیمات روزانه شیفت‌ها (جابجایی، سرپرست و نفرات کمکی)
                            </h3>
                            <div>
                                <label className="block text-xs font-medium text-slate-500 mb-1">انتخاب تاریخ</label>
                                <div className="flex items-center gap-2">
                                    <select 
                                        className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-blue-500 outline-none font-bold"
                                        value={swapTool.date}
                                        onChange={(e) => updateSwapTool({date: e.target.value, targetPerson: '', supervisorTarget: ''})}
                                    >
                                        <option value="">انتخاب کنید...</option>
                                        {currentMonthData.map(s => {
                                            const totalExtras = (s.extraDayPersons?.length || 0) + (s.extraNightPersons?.length || 0);
                                            return (
                                                <option key={s.id} value={s.date}>
                                                    {s.dayName} - {toPersianDigits(s.date)} {totalExtras > 0 ? `⭐ [چندنفره: ${toPersianDigits(totalExtras + 2)} نفر]` : ''}
                                                </option>
                                            );
                                        })}
                                    </select>
                                </div>
                                {currentMonthData.filter(s => (s.extraDayPersons?.length || 0) + (s.extraNightPersons?.length || 0) > 0).length > 0 && (
                                    <div className="flex flex-wrap items-center gap-1.5 mt-2.5 pt-2 border-t border-slate-100">
                                        <span className="text-[11px] font-bold text-slate-500 flex items-center gap-1">
                                            <Users size={12} className="text-indigo-600" />
                                            <span>روزهای دارای شیفت چندنفره در این ماه:</span>
                                        </span>
                                        {currentMonthData.filter(s => (s.extraDayPersons?.length || 0) + (s.extraNightPersons?.length || 0) > 0).map(d => (
                                            <button
                                                key={d.id}
                                                type="button"
                                                onClick={() => updateSwapTool({date: d.date, targetPerson: '', supervisorTarget: ''})}
                                                className={`text-[11px] font-bold px-2 py-0.5 rounded border transition cursor-pointer flex items-center gap-1 ${
                                                    swapTool.date === d.date
                                                        ? 'bg-indigo-600 text-white border-indigo-700 shadow-2xs'
                                                        : 'bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border-indigo-200'
                                                }`}
                                            >
                                                <span>{toPersianDigits(d.date.split('/').slice(1).join('/'))}</span>
                                                <span className="text-[9px] opacity-85 font-black">
                                                    ({toPersianDigits((d.extraDayPersons?.length || 0) + (d.extraNightPersons?.length || 0) + 2)}نفر)
                                                </span>
                                            </button>
                                        ))}
                                    </div>
                                )}
                            </div>

                            {swapTool.date && currentSwapEntry && (
                                <div className="space-y-6 animate-in fade-in slide-in-from-top-2 bg-slate-50 p-4 rounded-xl border border-slate-100">
                                    <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                                        {/* 3.1 Smart Swap (Day/Night) */}
                                        <div className="space-y-4">
                                            <h3 className="font-bold text-slate-700 text-sm flex items-center gap-2">
                                                <ArrowRightLeft size={16} className="text-amber-500"/>
                                                جابجایی شیفت (هوشمند)
                                            </h3>
                                            
                                            <div className="flex bg-white p-1 rounded-lg border border-slate-200">
                                                <button 
                                                    onClick={() => updateSwapTool({shiftType: 'Day'})}
                                                    className={`flex-1 py-1.5 text-xs rounded-md transition font-medium ${swapTool.shiftType === 'Day' ? 'bg-amber-100 text-amber-900' : 'text-slate-500'}`}
                                                >
                                                    شیفت روز
                                                </button>
                                                <button 
                                                    onClick={() => updateSwapTool({shiftType: 'Night'})}
                                                    className={`flex-1 py-1.5 text-xs rounded-md transition font-medium ${swapTool.shiftType === 'Night' ? 'bg-indigo-100 text-indigo-900' : 'text-slate-500'}`}
                                                >
                                                    شیفت شب
                                                </button>
                                            </div>

                                            <div className="text-xs space-y-2">
                                                <div className="flex justify-between text-slate-600">
                                                    <span>شخص فعلی:</span>
                                                    <span className="font-bold">{swapTool.shiftType === 'Day' ? currentSwapEntry.dayShiftPerson : currentSwapEntry.nightShiftPerson}</span>
                                                </div>
                                                 <div className="flex items-center gap-2">
                                                    <span className="whitespace-nowrap">جایگزین:</span>
                                                    <select 
                                                        className="w-full bg-white text-slate-900 border border-slate-300 rounded-md px-2 py-1 focus:ring-1 focus:ring-blue-500 outline-none"
                                                        value={swapTool.targetPerson}
                                                        onChange={(e) => updateSwapTool({targetPerson: e.target.value})}
                                                    >
                                                        <option value="">انتخاب...</option>
                                                        {allEligibleShiftWorkers.map(name => (
                                                            <option key={name} value={name}>{name}</option>
                                                        ))}
                                                    </select>
                                                </div>
                                            </div>

                                            {!isSwapReady ? (
                                                <button 
                                                    onClick={handleValidateSwap}
                                                    className="w-full bg-blue-600 hover:bg-blue-700 text-white text-xs font-medium py-2 rounded-lg transition"
                                                >
                                                    بررسی قوانین
                                                </button>
                                            ) : (
                                                <div className="flex gap-2">
                                                    <button 
                                                        onClick={() => setIsSwapReady(false)}
                                                        className="flex-1 bg-slate-200 hover:bg-slate-300 text-slate-700 text-xs font-medium py-2 rounded-lg transition"
                                                    >
                                                        انصراف
                                                    </button>
                                                    <button 
                                                        onClick={handleApplySwap}
                                                        className="flex-1 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium py-2 rounded-lg transition flex items-center justify-center gap-1"
                                                    >
                                                        <Check size={14} />
                                                        تایید نهایی
                                                    </button>
                                                </div>
                                            )}
                                        </div>

                                        {/* 3.2 Other Edits (Supervisor & Holiday) */}
                                        <div className="space-y-4">
                                            {/* Supervisor Edit */}
                                            <div className="space-y-3">
                                                <h3 className="font-bold text-slate-700 text-sm flex items-center gap-2">
                                                    <UserCog size={16} className="text-emerald-500"/>
                                                    تغییر سرپرست
                                                </h3>
                                                <div className="text-xs space-y-2">
                                                    <div className="flex justify-between text-slate-600">
                                                        <span>سرپرست فعلی:</span>
                                                        <span className="font-bold">{currentSwapEntry.onCallPerson}</span>
                                                    </div>
                                                    <div className="flex items-center gap-2">
                                                        <select 
                                                            className="w-full bg-white text-slate-900 border border-slate-300 rounded-md px-2 py-1 focus:ring-1 focus:ring-emerald-500 outline-none"
                                                            value={swapTool.supervisorTarget}
                                                            onChange={(e) => setSwapTool({...swapTool, supervisorTarget: e.target.value})}
                                                        >
                                                            <option value="">انتخاب سرپرست جدید...</option>
                                                            {supervisors.map(s => (
                                                                <option key={s} value={s}>{s}</option>
                                                            ))}
                                                        </select>
                                                    </div>
                                                </div>
                                                <button 
                                                    onClick={handleUpdateSupervisor}
                                                    className="w-full bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-medium py-2 rounded-lg transition"
                                                >
                                                    تغییر سرپرست
                                                </button>
                                            </div>

                                            {/* Holiday Toggle */}
                                            <div className="flex items-center justify-between pt-4 border-t border-slate-200">
                                                <div>
                                                    <h3 className="font-bold text-slate-700 text-sm">وضعیت تعطیلی</h3>
                                                    <p className={`text-xs mt-1 font-medium ${currentSwapEntry.isHoliday ? 'text-red-500' : 'text-slate-500'}`}>
                                                        {currentSwapEntry.isHoliday ? 'تعطیل است' : 'روز کاری عادی'}
                                                    </p>
                                                </div>
                                                <button 
                                                    onClick={handleToggleHolidaySetting}
                                                    className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition ${
                                                        currentSwapEntry.isHoliday 
                                                        ? 'bg-white border-red-200 text-red-600 hover:bg-red-50' 
                                                        : 'bg-red-50 border-red-200 text-red-600 hover:bg-red-100'
                                                    }`}
                                                >
                                                    {currentSwapEntry.isHoliday ? 'حذف تعطیلی' : 'تنظیم به عنوان تعطیل'}
                                                </button>
                                            </div>
                                        </div>
                                    </div>

                                    {/* 3.3 Multi-person Shift Assignment (2-person or 3-person shifts) */}
                                    <div className="pt-5 border-t border-slate-200">
                                        <div className="bg-gradient-to-r from-orange-50/70 via-white to-indigo-50/70 p-4 rounded-xl border border-slate-200">
                                            <div className="flex items-center justify-between mb-3">
                                                <div className="flex items-center gap-2">
                                                    <div className="w-8 h-8 rounded-lg bg-indigo-600 text-white flex items-center justify-center shadow-xs">
                                                        <UserPlus size={18} />
                                                    </div>
                                                    <div>
                                                        <h4 className="font-bold text-slate-800 text-sm">تنظیم شیفت چندنفره (۲ یا ۳ نفره)</h4>
                                                        <p className="text-[11px] text-slate-500">افزودن یا حذف نفر دوم و سوم برای شیفت روز یا شب در تاریخ {currentSwapEntry.date}</p>
                                                    </div>
                                                </div>
                                            </div>

                                            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mt-2">
                                                {/* Day shift multi-person */}
                                                <div className="bg-white p-3 rounded-lg border border-orange-200/80 shadow-2xs space-y-2.5">
                                                    <div className="flex items-center justify-between border-b border-orange-100 pb-2">
                                                        <span className="text-xs font-bold text-orange-950 flex items-center gap-1.5">
                                                            <span className="w-2 h-2 rounded-full bg-orange-500"></span>
                                                            شیفت روز:
                                                        </span>
                                                        <span className="text-xs font-black text-orange-900 bg-orange-50 px-2 py-0.5 rounded border border-orange-200">
                                                            اصلی: {currentSwapEntry.dayShiftPerson}
                                                        </span>
                                                    </div>

                                                    {/* Extra day members */}
                                                    <div className="space-y-1.5 min-h-[32px]">
                                                        {currentSwapEntry.extraDayPersons && currentSwapEntry.extraDayPersons.length > 0 ? (
                                                            currentSwapEntry.extraDayPersons.map((extraPerson, extraIdx) => (
                                                                <div key={extraIdx} className="flex items-center justify-between bg-orange-50/80 border border-orange-200 px-2 py-1 rounded text-xs">
                                                                    <div className="flex items-center gap-1.5">
                                                                        <span className="font-bold text-orange-950">{extraPerson}</span>
                                                                        <span className="text-[10px] text-orange-700 bg-orange-200/70 px-1.5 rounded-full font-black">
                                                                            {extraIdx === 0 ? 'نفر دوم' : 'نفر سوم'}
                                                                        </span>
                                                                    </div>
                                                                    <button
                                                                        onClick={() => handleRemoveExtraPerson(currentSwapEntry.id, 'Day', extraPerson)}
                                                                        className="text-red-500 hover:text-red-700 p-0.5 rounded hover:bg-red-50 transition"
                                                                        title="حذف از شیفت"
                                                                    >
                                                                        <X size={14} />
                                                                    </button>
                                                                </div>
                                                            ))
                                                        ) : (
                                                            <p className="text-[11px] text-slate-400 italic py-1 text-center">در حال حاضر تک‌نفره است.</p>
                                                        )}
                                                    </div>

                                                    {/* Add extra person select */}
                                                    {(!currentSwapEntry.extraDayPersons || currentSwapEntry.extraDayPersons.length < 2) && (
                                                        <div className="pt-1.5 border-t border-slate-100">
                                                            <div className="flex items-center gap-1.5">
                                                                <select 
                                                                    id="select-add-extra-day"
                                                                    className="flex-1 bg-white text-slate-900 border border-slate-300 rounded-md px-2 py-1 text-xs outline-none focus:ring-1 focus:ring-orange-400"
                                                                    defaultValue=""
                                                                    onChange={(e) => {
                                                                        if (e.target.value) {
                                                                            handleAddExtraPerson(currentSwapEntry.id, 'Day', e.target.value);
                                                                            e.target.value = "";
                                                                        }
                                                                    }}
                                                                >
                                                                    <option value="" disabled>+ افزودن نفر کمکی به روز...</option>
                                                                    {allEligibleShiftWorkers
                                                                        .filter(p => p !== currentSwapEntry.dayShiftPerson && !(currentSwapEntry.extraDayPersons || []).includes(p))
                                                                        .map(p => (
                                                                            <option key={p} value={p}>{p}</option>
                                                                        ))
                                                                    }
                                                                </select>
                                                            </div>
                                                        </div>
                                                    )}
                                                </div>

                                                {/* Night shift multi-person */}
                                                <div className="bg-white p-3 rounded-lg border border-indigo-200/80 shadow-2xs space-y-2.5">
                                                    <div className="flex items-center justify-between border-b border-indigo-100 pb-2">
                                                        <span className="text-xs font-bold text-indigo-950 flex items-center gap-1.5">
                                                            <span className="w-2 h-2 rounded-full bg-indigo-600"></span>
                                                            شیفت شب:
                                                        </span>
                                                        <span className="text-xs font-black text-indigo-900 bg-indigo-50 px-2 py-0.5 rounded border border-indigo-200">
                                                            اصلی: {currentSwapEntry.nightShiftPerson}
                                                        </span>
                                                    </div>

                                                    {/* Extra night members */}
                                                    <div className="space-y-1.5 min-h-[32px]">
                                                        {currentSwapEntry.extraNightPersons && currentSwapEntry.extraNightPersons.length > 0 ? (
                                                            currentSwapEntry.extraNightPersons.map((extraPerson, extraIdx) => (
                                                                <div key={extraIdx} className="flex items-center justify-between bg-indigo-50/80 border border-indigo-200 px-2 py-1 rounded text-xs">
                                                                    <div className="flex items-center gap-1.5">
                                                                        <span className="font-bold text-indigo-950">{extraPerson}</span>
                                                                        <span className="text-[10px] text-indigo-700 bg-indigo-200/70 px-1.5 rounded-full font-black">
                                                                            {extraIdx === 0 ? 'نفر دوم' : 'نفر سوم'}
                                                                        </span>
                                                                    </div>
                                                                    <button
                                                                        onClick={() => handleRemoveExtraPerson(currentSwapEntry.id, 'Night', extraPerson)}
                                                                        className="text-red-500 hover:text-red-700 p-0.5 rounded hover:bg-red-50 transition"
                                                                        title="حذف از شیفت"
                                                                    >
                                                                        <X size={14} />
                                                                    </button>
                                                                </div>
                                                            ))
                                                        ) : (
                                                            <p className="text-[11px] text-slate-400 italic py-1 text-center">در حال حاضر تک‌نفره است.</p>
                                                        )}
                                                    </div>

                                                    {/* Add extra person select */}
                                                    {(!currentSwapEntry.extraNightPersons || currentSwapEntry.extraNightPersons.length < 2) && (
                                                        <div className="pt-1.5 border-t border-slate-100">
                                                            <div className="flex items-center gap-1.5">
                                                                <select 
                                                                    id="select-add-extra-night"
                                                                    className="flex-1 bg-white text-slate-900 border border-slate-300 rounded-md px-2 py-1 text-xs outline-none focus:ring-1 focus:ring-indigo-400"
                                                                    defaultValue=""
                                                                    onChange={(e) => {
                                                                        if (e.target.value) {
                                                                            handleAddExtraPerson(currentSwapEntry.id, 'Night', e.target.value);
                                                                            e.target.value = "";
                                                                        }
                                                                    }}
                                                                >
                                                                    <option value="" disabled>+ افزودن نفر کمکی به شب...</option>
                                                                    {allEligibleShiftWorkers
                                                                        .filter(p => p !== currentSwapEntry.nightShiftPerson && !(currentSwapEntry.extraNightPersons || []).includes(p))
                                                                        .map(p => (
                                                                            <option key={p} value={p}>{p}</option>
                                                                        ))
                                                                    }
                                                                </select>
                                                            </div>
                                                        </div>
                                                    )}
                                                </div>
                                            </div>
                                        </div>
                                    </div>
                                    {swapMessage && (
                                        <div className={`p-3 rounded-lg text-sm flex items-center gap-2 ${swapMessage.type === 'error' ? 'bg-red-50 text-red-700' : (swapMessage.type === 'info' ? 'bg-blue-50 text-blue-700' : 'bg-green-50 text-green-700')}`}>
                                            {swapMessage.type === 'error' ? <AlertCircle size={18} /> : (swapMessage.type === 'info' ? <AlertCircle size={18} /> : <CheckCircle2 size={18} />)}
                                            {swapMessage.text}
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>

                        {/* SECTION B: Batch Edit (Month Table) */}
                        <div className="space-y-4 pt-6 border-t border-slate-200">
                            <h3 className="text-sm font-bold text-slate-700 flex items-center gap-2">
                                <TableIcon size={16} />
                                ویرایش گروهی (نمای ماهانه)
                            </h3>
                            <div>
                                <label className="block text-xs font-medium text-slate-500 mb-1">انتخاب ماه جهت نمایش لیست کامل</label>
                                <select 
                                    className="w-full bg-white text-slate-900 border border-slate-300 rounded-lg px-3 py-2 text-sm focus:ring-2 focus:ring-indigo-500 outline-none"
                                    value={editViewMonth}
                                    onChange={(e) => setEditViewMonth(e.target.value)}
                                >
                                    <option value="">انتخاب ماه...</option>
                                    {availableMonths.map(m => (
                                        <option key={m} value={m}>{m}</option>
                                    ))}
                                </select>
                            </div>
                            
                            {editViewMonth && (() => {
                                const editMonthRows = schedule.filter(s => s.date.startsWith(editViewMonth));
                                const editMonthConflictReport = scanScheduleConflicts(schedule, editMonthRows);
                                return (
                                <div className="space-y-3">
                                    <div className="flex items-center gap-2 bg-indigo-50/90 text-indigo-900 border border-indigo-200/90 rounded-xl p-2.5 text-xs shadow-2xs">
                                        <Sparkles size={16} className="text-indigo-600 shrink-0" />
                                        <span><strong>چرخش خودکار:</strong> با انتخاب نام کارشناس برای شیفت شب، نام ایشان به صورت خودکار برای شیفت روزِ ۲ روز بعد تنظیم می‌شود (کاملاً قابل ویرایش و تعویض دستی).</span>
                                    </div>
                                    {editMonthConflictReport.conflicts.length > 0 && (
                                        <div className="bg-rose-50 border border-rose-200 rounded-xl p-3 space-y-1.5 text-xs text-rose-900">
                                            <div className="font-black flex items-center gap-1.5 text-rose-800">
                                                <AlertTriangle size={15} className="text-rose-600 shrink-0" />
                                                <span>هشدار تداخل و خستگی شیفت ({toPersianDigits(editMonthConflictReport.conflicts.length)} مورد در این ماه):</span>
                                            </div>
                                            <ul className="space-y-1 text-[11px] font-medium pr-5 list-disc">
                                                {editMonthConflictReport.conflicts.map((c, idx) => (
                                                    <li key={`${c.code}-${c.date}-${c.personName}-${idx}`}>{c.message}</li>
                                                ))}
                                            </ul>
                                        </div>
                                    )}
                                    <div className="overflow-x-auto max-h-[500px] rounded-lg border border-slate-200">
                                    <table className="w-full text-xs text-center border-collapse">
                                        <thead className="bg-slate-50 text-slate-700 sticky top-0 z-10 shadow-sm">
                                            <tr>
                                                <th className="p-2 border-b">روز</th>
                                                <th className="p-2 border-b">تاریخ</th>
                                                <th className="p-2 border-b">شیفت روز</th>
                                                <th className="p-2 border-b">شیفت شب</th>
                                                <th className="p-2 border-b">سرپرست</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y divide-slate-100 bg-white">
                                            {editMonthRows.map(entry => {
                                                const rowDayConflicts = editMonthConflictReport.cellMap[getConflictCellKey(entry.date, 'Day')] || [];
                                                const rowNightConflicts = editMonthConflictReport.cellMap[getConflictCellKey(entry.date, 'Night')] || [];
                                                return (
                                                <tr key={entry.id} className="hover:bg-slate-50 transition">
                                                    <td className={`p-2 ${entry.dayName === 'جمعه' || entry.isHoliday ? 'text-red-500 font-bold' : ''}`}>
                                                        {entry.dayName}
                                                    </td>
                                                    <td className="p-2 font-mono text-slate-500">{entry.date}</td>
                                                    <td className={`p-1 ${rowDayConflicts.length > 0 ? 'bg-rose-50/70' : ''}`}>
                                                        <div className="space-y-1">
                                                            <select 
                                                                className={`w-full p-1 text-slate-900 border rounded outline-none text-xs ${
                                                                    rowDayConflicts.length > 0
                                                                        ? 'bg-rose-50 border-rose-400 focus:border-rose-500 font-bold'
                                                                        : 'bg-white border-slate-200 focus:border-amber-400'
                                                                }`}
                                                                value={entry.dayShiftPerson}
                                                                onChange={(e) => handleUpdateShift(entry.id, 'dayShiftPerson', e.target.value)}
                                                            >
                                                                {allEligibleShiftWorkers.map(s => <option key={s} value={s}>{s}</option>)}
                                                            </select>
                                                            {rowDayConflicts.length > 0 && (
                                                                <div
                                                                    title={rowDayConflicts.map(c => c.message).join('\n')}
                                                                    className="inline-flex items-center gap-0.5 text-[9.5px] font-black text-rose-700 bg-rose-100 border border-rose-200 rounded px-1.5 py-0.5"
                                                                >
                                                                    <AlertTriangle size={10} className="shrink-0" />
                                                                    <span>{rowDayConflicts[0].shortLabel}</span>
                                                                </div>
                                                            )}
                                                            {entry.extraDayPersons && entry.extraDayPersons.map((extra, idx) => (
                                                                <div key={idx} className="flex items-center justify-between bg-orange-50 border border-orange-200 rounded px-1.5 py-0.5 text-[10px]">
                                                                    <span className="font-bold text-orange-900 truncate">{extra} ({idx === 0 ? 'نفر ۲' : 'نفر ۳'})</span>
                                                                    <button
                                                                        onClick={() => handleRemoveExtraPerson(entry.id, 'Day', extra)}
                                                                        className="text-red-500 hover:text-red-700 ml-1"
                                                                        title="حذف"
                                                                    >
                                                                        ×
                                                                    </button>
                                                                </div>
                                                            ))}
                                                        </div>
                                                    </td>
                                                    <td className={`p-1 ${rowNightConflicts.length > 0 ? 'bg-rose-50/70' : ''}`}>
                                                        <div className="space-y-1">
                                                            <select 
                                                                className={`w-full p-1 text-slate-900 border rounded outline-none text-xs ${
                                                                    rowNightConflicts.length > 0
                                                                        ? 'bg-rose-50 border-rose-400 focus:border-rose-500 font-bold'
                                                                        : 'bg-white border-slate-200 focus:border-indigo-400'
                                                                }`}
                                                                value={entry.nightShiftPerson}
                                                                onChange={(e) => handleUpdateShift(entry.id, 'nightShiftPerson', e.target.value)}
                                                            >
                                                                {allEligibleShiftWorkers.map(s => <option key={s} value={s}>{s}</option>)}
                                                            </select>
                                                            {rowNightConflicts.length > 0 && (
                                                                <div
                                                                    title={rowNightConflicts.map(c => c.message).join('\n')}
                                                                    className="inline-flex items-center gap-0.5 text-[9.5px] font-black text-rose-700 bg-rose-100 border border-rose-200 rounded px-1.5 py-0.5"
                                                                >
                                                                    <AlertTriangle size={10} className="shrink-0" />
                                                                    <span>{rowNightConflicts[0].shortLabel}</span>
                                                                </div>
                                                            )}
                                                            {entry.extraNightPersons && entry.extraNightPersons.map((extra, idx) => (
                                                                <div key={idx} className="flex items-center justify-between bg-indigo-50 border border-indigo-200 rounded px-1.5 py-0.5 text-[10px]">
                                                                    <span className="font-bold text-indigo-900 truncate">{extra} ({idx === 0 ? 'نفر ۲' : 'نفر ۳'})</span>
                                                                    <button
                                                                        onClick={() => handleRemoveExtraPerson(entry.id, 'Night', extra)}
                                                                        className="text-red-500 hover:text-red-700 ml-1"
                                                                        title="حذف"
                                                                    >
                                                                        ×
                                                                    </button>
                                                                </div>
                                                            ))}
                                                        </div>
                                                    </td>
                                                    <td className="p-1">
                                                        <select 
                                                            className="w-full p-1 bg-white text-slate-900 border border-slate-200 rounded focus:border-emerald-400 outline-none"
                                                            value={entry.onCallPerson}
                                                            onChange={(e) => handleUpdateShift(entry.id, 'onCallPerson', e.target.value)}
                                                        >
                                                            {supervisors.map(s => <option key={s} value={s}>{s}</option>)}
                                                        </select>
                                                    </td>
                                                </tr>
                                                );
                                            })}
                                        </tbody>
                                    </table>
                                </div>
                                </div>
                                );
                            })()}
                        </div>
                    </div>
                </div>
                    </div>
                )}

                {/* --- TAB 3: پروسه --- */}
                {settingsSubTab === 'processes' && (
                    <div className="space-y-6 animate-in fade-in duration-200">
                        {/* 5. Process Module Visibility & Toggle Setting */}
                        <div className="bg-white rounded-2xl shadow-sm border border-slate-200 overflow-hidden">
                            <div className="p-4 sm:p-5 border-b border-slate-100 bg-slate-50/80 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                                <div className="flex items-center gap-3">
                                    <div className="w-10 h-10 rounded-xl bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0 border border-emerald-200/70">
                                        <FlaskConical size={20} />
                                    </div>
                                    <div>
                                        <div className="flex items-center gap-2 flex-wrap">
                                            <h2 className="text-sm sm:text-base font-black text-slate-900">
                                                نمایش برنامه پروسه‌ها در داشبورد
                                            </h2>
                                            <span className={`text-[11px] px-2.5 py-0.5 rounded-lg font-bold border transition-colors ${
                                                showProcessSchedule 
                                                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200' 
                                                    : 'bg-rose-50 text-rose-700 border-rose-200'
                                            }`}>
                                                {showProcessSchedule ? 'فعال در داشبورد' : 'پنهان از داشبورد'}
                                            </span>
                                        </div>
                                        <p className="text-xs text-slate-500 mt-0.5">
                                            کنترل نمایش یا پنهان‌سازی بخش فرآیندهای تولید، بیوراکتورها و جدول پروسه‌ها در صفحه اصلی
                                        </p>
                                    </div>
                                </div>

                                {/* Balanced Switch Control Box */}
                                <div className="flex items-center justify-between sm:justify-end gap-3 bg-white px-3.5 py-2 rounded-xl border border-slate-200/90 shadow-2xs shrink-0">
                                    <span className={`text-xs font-black whitespace-nowrap ${showProcessSchedule ? 'text-emerald-700' : 'text-slate-500'}`}>
                                        {showProcessSchedule ? 'وضعیت: روشن' : 'وضعیت: خاموش'}
                                    </span>
                                    <button
                                        type="button"
                                        role="switch"
                                        aria-checked={showProcessSchedule}
                                        onClick={() => handleToggleProcessSchedule(!showProcessSchedule)}
                                        className={`w-14 h-8 flex items-center rounded-full p-1 cursor-pointer transition-all duration-200 shadow-inner shrink-0 ${
                                            showProcessSchedule 
                                                ? 'bg-emerald-600 justify-end ring-2 ring-emerald-500/20' 
                                                : 'bg-slate-300 justify-start'
                                        }`}
                                        title={showProcessSchedule ? 'برای برداشتن برنامه پروسه‌ها از داشبورد کلیک کنید' : 'برای فعال‌سازی و بازگرداندن برنامه پروسه‌ها به داشبورد کلیک کنید'}
                                    >
                                        <span className="bg-white w-6 h-6 rounded-full shadow-sm flex items-center justify-center transition-all">
                                            {showProcessSchedule ? (
                                                <Check size={13} className="text-emerald-600 stroke-[3]" />
                                            ) : (
                                                <X size={13} className="text-slate-400 stroke-[3]" />
                                            )}
                                        </span>
                                    </button>
                                </div>
                            </div>
                            
                            <div className="p-4 sm:p-5 grid grid-cols-1 md:grid-cols-2 gap-3.5 items-stretch">
                                <div className="bg-slate-50/80 border border-slate-200/80 rounded-xl p-3.5 flex flex-col justify-center space-y-1.5">
                                    <p className="font-bold text-slate-800 text-xs sm:text-sm">
                                        نحوه عملکرد کلید نمایش پروسه‌ها
                                    </p>
                                    <p className="text-xs text-slate-500 leading-6">
                                        با خاموش کردن این کلید، جدول فرآیندهای روزانه در پایین داشبورد، بنر پروسه امروز در وضعیت زنده و نشانگرهای فرآیند روی روزهای تقویم پنهان می‌شوند تا صفحه تنها به شیفت‌ها و ساعات کارکرد اختصاص یابد.
                                    </p>
                                </div>

                                <div className="bg-emerald-50/70 border border-emerald-200/80 rounded-xl p-3.5 flex items-start gap-2.5">
                                    <div className="w-8 h-8 rounded-lg bg-emerald-600 text-white flex items-center justify-center shrink-0 mt-0.5">
                                        <Sparkles size={15} />
                                    </div>
                                    <div className="space-y-1">
                                        <p className="font-black text-emerald-950 text-xs sm:text-sm">
                                            حفظ کامل اطلاعات در دیتابیس ابری
                                        </p>
                                        <p className="text-xs text-emerald-900/90 leading-6">
                                            با خاموش کردن این گزینه هیچ داده یا تنظیمی حذف نمی‌شود؛ تمامی فرآیندهای ثبت‌شده در سرور باقی مانده و با روشن کردن مجدد کلید، بلافاصله در داشبورد نمایش داده می‌شوند.
                                        </p>
                                    </div>
                                </div>
                            </div>
                        </div>

                        {/* Industrial Bioprocess & Bioreactor Definition Settings */}
                        <ProcessSettings 
                            processDefinitions={processDefinitions}
                            onSaveDefinitions={handleSaveProcessDefinitions}
                            isUnlocked={isSettingsUnlocked}
                            onOpenUnlockModal={() => setIsPasswordModalOpen(true)}
                        />
                    </div>
                )}

                {/* Bottom Action Panel */}
                <div className="bg-white rounded-2xl shadow-sm border border-slate-200 p-5 sm:p-6 flex flex-col sm:flex-row items-center justify-between gap-4">
                    <div className="text-right">
                        <h3 className="font-black text-base text-slate-800 flex items-center gap-2">
                            <Save className="text-emerald-600" size={20} />
                            اعمال و ذخیره نهایی کلیه تغییرات
                        </h3>
                        <p className="text-xs text-slate-500 mt-1">
                            با کلیک روی این دکمه، تمام تنظیمات و جابجایی‌ها به صورت آنی در دیتابیس ابری ثبت شده و به همه بازدیدکنندگان نمایش داده می‌شود.
                        </p>
                    </div>

                    <button 
                        type="button"
                        id="btn-save-settings-bottom"
                        onClick={handleManualSaveChanges}
                        disabled={isSavingChanges}
                        className="w-full sm:w-auto flex items-center justify-center gap-2.5 bg-emerald-600 hover:bg-emerald-700 active:scale-95 disabled:bg-slate-400 text-white font-black text-sm px-8 py-3.5 rounded-xl shadow-lg hover:shadow-emerald-600/25 transition-all cursor-pointer whitespace-nowrap"
                    >
                        {isSavingChanges ? (
                            <>
                                <RefreshCw size={19} className="animate-spin" />
                                <span>در حال ذخیره و اعمال تغییرات...</span>
                            </>
                        ) : (
                            <>
                                <CheckCircle2 size={19} />
                                <span>ذخیره کلیه تغییرات</span>
                            </>
                        )}
                    </button>
                </div>
             </div>
          </div>
        )}
      </main>

      {/* Modals */}
      <PersonalReportModal 
        isOpen={isReportModalOpen} 
        onClose={() => setIsReportModalOpen(false)}
        schedule={currentMonthData}
        fullSchedule={schedule}
        staffList={shiftWorkers}
        monthName={`${currentMonth.name} ${currentYear.toLocaleString('fa-IR', {useGrouping:false})}`}
      />

      {/* Universal Owner Login Password Modal (Portaled to document.body to prevent mobile scroll-to-bottom) */}
      {isPasswordModalOpen && typeof document !== 'undefined' && createPortal(
          <div 
             className="fixed inset-0 z-[99999] h-[100dvh] bg-black/50 backdrop-blur-[2px] flex items-start sm:items-center justify-center pt-16 sm:pt-4 p-4 overflow-y-auto"
             onClick={handleClosePasswordModal}
          >
              <div 
                  className="bg-white p-6 rounded-2xl shadow-2xl border border-slate-200 text-center max-w-sm w-full relative" 
                  onClick={e => e.stopPropagation()}
              >
                  <button 
                      type="button"
                      onClick={handleClosePasswordModal}
                      className="absolute top-3 left-3 text-slate-400 hover:text-slate-600 p-1 rounded-lg hover:bg-slate-100 transition cursor-pointer"
                  >
                      <X size={20} />
                  </button>

                  <div className="w-14 h-14 bg-amber-50 text-amber-600 rounded-2xl flex items-center justify-center mx-auto mb-4 border border-amber-200 shadow-xs">
                      <Crown size={28} className="text-amber-600" />
                  </div>
                  <h3 className="font-extrabold text-slate-900 text-lg mb-1">ورود</h3>
                  <p className="text-slate-600 text-xs mb-4">
                     جهت دسترسی به تنظیمات و محدودسازی بازه نمایش عمومی، لطفا رمز عبور مدیریت را وارد کنید.
                  </p>
                  
                  <div className="space-y-3">
                      <input 
                         ref={passwordInputRef}
                         id="settings-pwd-input"
                         type="password"
                         inputMode="numeric"
                         autoComplete="current-password"
                         className="w-full bg-slate-50 border border-slate-300 text-slate-900 placeholder-slate-400 text-center rounded-xl px-3 py-2.5 text-base focus:ring-2 focus:ring-blue-500 focus:bg-white outline-none dir-ltr tracking-widest font-black transition"
                         placeholder="****"
                         value={settingsPassword}
                         onChange={e => { setSettingsPassword(e.target.value); if (passwordModalError) setPasswordModalError(null); }}
                         onKeyDown={e => e.key === 'Enter' && handleUnlockSettings()}
                      />
                      {passwordModalError && (
                        <div className="bg-rose-50 border border-rose-200 text-rose-700 rounded-xl px-3 py-2 text-xs font-bold flex items-center justify-center gap-1.5">
                          <AlertCircle size={14} className="shrink-0" />
                          <span>{passwordModalError}</span>
                        </div>
                      )}
                      <div className="flex gap-2">
                          <button 
                             type="button"
                             onClick={handleClosePasswordModal}
                             className="flex-1 bg-slate-100 hover:bg-slate-200 text-slate-700 px-3 py-2.5 rounded-xl text-xs font-bold transition cursor-pointer"
                          >
                              انصراف
                          </button>
                          <button 
                             type="button"
                             onClick={handleUnlockSettings}
                             className="flex-1 bg-slate-900 text-white px-3 py-2.5 rounded-xl text-xs font-bold hover:bg-black transition shadow-md cursor-pointer"
                          >
                              ورود به عنوان مدیر
                          </button>
                      </div>
                  </div>
              </div>
          </div>,
          document.body
      )}

      {/* In-App Iframe-Safe Confirmation Modal */}
      {confirmDialog && (
        <div
          className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] flex items-center justify-center p-4 animate-in fade-in duration-200"
          onClick={() => setConfirmDialog(null)}
        >
          <div
            className="bg-white p-6 rounded-2xl shadow-2xl border border-slate-200 max-w-sm w-full animate-in zoom-in-95 text-right"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start gap-3 mb-4">
              <div className={`w-11 h-11 rounded-xl flex items-center justify-center shrink-0 border ${
                confirmDialog.tone === 'danger'
                  ? 'bg-rose-50 text-rose-600 border-rose-200'
                  : confirmDialog.tone === 'warning'
                  ? 'bg-amber-50 text-amber-600 border-amber-200'
                  : 'bg-indigo-50 text-indigo-600 border-indigo-200'
              }`}>
                <AlertTriangle size={22} />
              </div>
              <div className="min-w-0 flex-1">
                <h3 className="font-black text-slate-900 text-base">{confirmDialog.title}</h3>
                <p className="text-xs text-slate-600 mt-1.5 leading-relaxed">{confirmDialog.message}</p>
              </div>
            </div>
            <div className="flex items-center gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmDialog(null)}
                className="flex-1 bg-slate-100 hover:bg-slate-200 text-slate-700 px-3 py-2.5 rounded-xl text-xs font-bold transition cursor-pointer"
              >
                انصراف
              </button>
              <button
                type="button"
                onClick={() => {
                  const action = confirmDialog.onConfirm;
                  setConfirmDialog(null);
                  action();
                }}
                className={`flex-1 text-white px-3 py-2.5 rounded-xl text-xs font-black transition shadow-md cursor-pointer ${
                  confirmDialog.tone === 'danger'
                    ? 'bg-rose-600 hover:bg-rose-700'
                    : confirmDialog.tone === 'warning'
                    ? 'bg-amber-600 hover:bg-amber-700'
                    : 'bg-indigo-600 hover:bg-indigo-700'
                }`}
              >
                {confirmDialog.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
      {/* Practical Update & Cloud Sync Schedule Modal */}
      {isUpdateScheduleModalOpen && (
        <div
          className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[2px] flex items-center justify-center p-4 animate-in fade-in duration-200 no-print"
          onClick={() => setIsUpdateScheduleModalOpen(false)}
        >
          <div
            className="bg-white p-5 sm:p-6 rounded-2xl shadow-2xl border border-slate-200 max-w-md w-full animate-in zoom-in-95 text-right space-y-4"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div className="flex items-center gap-2.5">
                <div className="w-10 h-10 rounded-xl bg-amber-50 text-amber-600 border border-amber-200 flex items-center justify-center shrink-0">
                  <RefreshCw size={20} />
                </div>
                <div>
                  <h3 className="font-black text-slate-900 text-sm sm:text-base">
                    آپدیت و بروزرسانی برنامه {currentMonth.name} {toPersianDigits(currentYear)}
                  </h3>
                  <p className="text-[11px] text-slate-500 font-bold mt-0.5">
                    عملیات مورد نظر برای بروزرسانی برنامه شیفت را انتخاب کنید
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsUpdateScheduleModalOpen(false)}
                className="text-slate-400 hover:text-slate-600 p-1.5 rounded-lg hover:bg-slate-100 transition cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="space-y-2.5">
              {/* Option 1: Save & Publish Current Schedule to Cloud */}
              <button
                type="button"
                disabled={isSavingChanges}
                onClick={async () => {
                  setIsUpdateScheduleModalOpen(false);
                  await handleManualSaveChanges();
                }}
                className="w-full p-3.5 rounded-xl border border-emerald-200 bg-emerald-50/70 hover:bg-emerald-100/80 text-right transition flex items-start gap-3 cursor-pointer group"
              >
                <div className="w-9 h-9 rounded-xl bg-emerald-600 text-white flex items-center justify-center shrink-0 mt-0.5 shadow-2xs">
                  <Save size={18} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="font-black text-emerald-950 text-xs sm:text-sm">
                    ذخیره و آپدیت تغییرات فعلی در سرور ابری
                  </div>
                  <p className="text-[11px] text-emerald-800/90 mt-0.5 leading-relaxed">
                    تمام ویرایش‌های دستی، نفرات کمکی و سرپرستان فعلی را فوراً برای همه مرورگرها و دستگاه‌ها تثبیت می‌کند.
                  </p>
                </div>
              </button>

              {/* Option 2: Fetch Latest From Cloud Server */}
              <button
                type="button"
                disabled={isForceSyncing}
                onClick={async () => {
                  setIsUpdateScheduleModalOpen(false);
                  await handleForceSync();
                }}
                className="w-full p-3.5 rounded-xl border border-blue-200 bg-blue-50/60 hover:bg-blue-100/70 text-right transition flex items-start gap-3 cursor-pointer group"
              >
                <div className="w-9 h-9 rounded-xl bg-blue-600 text-white flex items-center justify-center shrink-0 mt-0.5 shadow-2xs">
                  <Cloud size={18} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="font-black text-blue-950 text-xs sm:text-sm">
                    دریافت آخرین نسخه ثبت‌شده از سرور
                  </div>
                  <p className="text-[11px] text-blue-800/90 mt-0.5 leading-relaxed">
                    اطلاعات صفحه را مستقیماً با آخرین نسخه ذخیره‌شده در پایگاه داده ابری همگام‌سازی می‌کند.
                  </p>
                </div>
              </button>

              {/* Option 3: Smart Auto-Layout / Regenerate Month */}
              <button
                type="button"
                onClick={() => {
                  setIsUpdateScheduleModalOpen(false);
                  const monthLabel = `${currentMonth.name} ${toPersianDigits(currentYear)}`;
                  setConfirmDialog({
                    title: `چیدمان مجدد هوشمند ${monthLabel}`,
                    message: isCurrentMonthLocked
                      ? `ماه ${monthLabel} در حال حاضر قفل است. در صورت تایید، برنامه این ماه بر اساس الگوریتم چرخش خودکار از نو چیده شده و جایگزین شیفت‌های فعلی می‌شود.`
                      : `آیا از چیدمان مجدد خودکار ${monthLabel} اطمینان دارید؟ تمام تغییرات دستی این ماه با الگوریتم چرخش استاندارد جایگزین خواهد شد.`,
                    confirmLabel: 'تایید و چیدمان مجدد ماه',
                    tone: 'warning',
                    onConfirm: executeSmartMonthRegenerate
                  });
                }}
                className="w-full p-3.5 rounded-xl border border-amber-200 bg-amber-50/60 hover:bg-amber-100/70 text-right transition flex items-start gap-3 cursor-pointer group"
              >
                <div className="w-9 h-9 rounded-xl bg-amber-500 text-white flex items-center justify-center shrink-0 mt-0.5 shadow-2xs">
                  <Sparkles size={18} />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="font-black text-amber-950 text-xs sm:text-sm">
                    چیدمان مجدد خودکار کل ماه ({currentMonth.name})
                  </div>
                  <p className="text-[11px] text-amber-900/80 mt-0.5 leading-relaxed">
                    چیدمان خودکار شیفت‌های این ماه از ابتدا بر اساس لیست پرسنل فعال و الگوریتم نوبت‌دهی.
                  </p>
                </div>
              </button>
            </div>

            <div className="pt-1 flex justify-end">
              <button
                type="button"
                onClick={() => setIsUpdateScheduleModalOpen(false)}
                className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold transition cursor-pointer"
              >
                بستن
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Floating Gemini AI Chatbot (Manager Only) */}
      {isOwner && showAiAssistant && (
        <GeminiChatbot
          schedule={schedule}
          personnelList={personnelList}
          currentYear={currentYear}
          currentMonthCode={currentMonth.code}
          currentMonthName={currentMonth.name}
          dailyProcesses={dailyProcesses}
          swapRequests={swapRequests}
          unlockedMonths={unlockedMonths}
          publishedRange={publishedRange}
          openChatSignal={openChatSignal}
          externalPromptRequest={externalChatPrompt}
          onApplyGeneratedMonth={handleApplyAiGeneratedMonth}
          onApplyScheduleMutation={handleApplyAiScheduleMutation}
          onApplyProcessesMutation={handleApplyAiProcessesMutation}
          onApplyWorkspaceMutation={handleApplyAiWorkspaceMutation}
          onClose={() => {
            setShowAiAssistant(false);
            try { localStorage.setItem('shiftflow_show_ai_assistant', 'false'); } catch {}
          }}
        />
      )}
      {/* Smart Shift Conflict & Fatigue Confirmation Modal (Batch Edit / Extra Personnel) */}
      {pendingShiftConflict && typeof document !== 'undefined' && createPortal(
        <div
          className="fixed inset-0 z-[99999] h-[100dvh] w-screen bg-slate-950/60 backdrop-blur-xs flex items-start pt-16 sm:items-center sm:pt-0 justify-center p-4 overflow-y-auto print:hidden"
          dir="rtl"
          onClick={() => setPendingShiftConflict(null)}
        >
          <div
            className="bg-white rounded-2xl shadow-2xl border-2 border-rose-200 w-full max-w-md overflow-hidden animate-in fade-in zoom-in-95 duration-150"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-4 sm:p-5 bg-rose-50 border-b border-rose-200 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-10 h-10 rounded-xl bg-rose-600 text-white flex items-center justify-center shrink-0 shadow-xs">
                  <AlertTriangle size={20} />
                </div>
                <div className="min-w-0">
                  <h3 className="text-sm sm:text-base font-black text-rose-950">
                    هشدار تداخل و خستگی شیفت
                  </h3>
                  <p className="text-xs font-bold text-rose-800/85 truncate">
                    {pendingShiftConflict.personName} • {pendingShiftConflict.shiftType === 'Day' ? 'شیفت روز' : 'شیفت شب'} ({pendingShiftConflict.dayName} {toPersianDigits(pendingShiftConflict.date)})
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPendingShiftConflict(null)}
                className="p-1.5 rounded-lg text-rose-400 hover:text-rose-700 hover:bg-rose-100 transition cursor-pointer shrink-0"
              >
                <X size={18} />
              </button>
            </div>

            <div className="p-4 sm:p-5 space-y-3">
              <ul className="space-y-2 text-xs sm:text-[13px] font-bold text-slate-800 leading-relaxed">
                {pendingShiftConflict.conflicts.map((c, idx) => (
                  <li key={`${c.code}-${idx}`} className="flex items-start gap-2 bg-rose-50/70 border border-rose-200/80 rounded-xl p-2.5">
                    <span className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${c.severity === 'critical' ? 'bg-rose-600' : 'bg-amber-500'}`} />
                    <span>{c.message}</span>
                  </li>
                ))}
              </ul>
              <p className="text-[11px] text-slate-500 font-medium">
                در صورت بروز خطای سهوی روی «انصراف» بزنید تا شیفت قبلی بدون تغییر باقی بماند.
              </p>
            </div>

            <div className="p-3.5 sm:p-4 bg-slate-50 border-t border-slate-100 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setPendingShiftConflict(null)}
                className="px-4 py-2.5 rounded-xl bg-white hover:bg-slate-100 text-slate-700 border border-slate-200 text-xs font-black transition cursor-pointer"
              >
                انصراف (حفظ قبلی)
              </button>
              <button
                type="button"
                onClick={() => {
                  const action = pendingShiftConflict.onConfirm;
                  setPendingShiftConflict(null);
                  action();
                }}
                className="px-4 py-2.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white text-xs font-black transition shadow-xs cursor-pointer"
              >
                ثبت با وجود هشدار
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}

      <OfflineIndicator />
    </div>
  );
};

export default App;
