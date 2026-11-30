import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeftRight,
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  KeyRound,
  Send,
  ShieldAlert,
  Sun,
  Moon,
  Trash2,
  User,
  X,
  XCircle,
} from 'lucide-react';
import { Personnel, ShiftEntry, ShiftSwapRequest, SwapRequestType } from '../types';
import {
  getTodayPersianDateStr,
  toEnglishDigits,
  toPersianDigits,
} from '../utils/persianDate';
import {
  loadUserAndroidSettings,
  saveUserAndroidSettings,
} from '../utils/shiftNotifications';
import {
  applySwapRequestToSchedule,
  detectNewConflictsFromChange,
  ShiftConflictIssue,
} from '../utils/shiftConflictGuard';

export interface SwapActionResult {
  ok: boolean;
  error?: string;
}

interface ShiftSwapButtonProps {
  schedule: ShiftEntry[];
  personnelList: Personnel[];
  shiftWorkers: string[];
  swapRequests: ShiftSwapRequest[];
  isOwner: boolean;
  onOpenOwnerLogin?: () => void;
  onCreateSwapRequest: (req: Omit<ShiftSwapRequest, 'id' | 'createdAt' | 'status'>) => void;
  onApproveSwapRequest: (req: ShiftSwapRequest, reviewerName: string) => SwapActionResult;
  onRejectSwapRequest: (reqId: string, reviewerName: string, note?: string) => void;
  onCancelSwapRequest: (reqId: string) => void;
  onClearResolvedSwapRequests: () => void;
}

interface PersonShiftOption {
  key: string;
  date: string;
  dayName: string;
  shiftType: 'Day' | 'Night';
  label: string;
}

function normName(s?: string): string {
  return (s || '').trim().replace(/ي/g, 'ی').replace(/ك/g, 'ک').replace(/\s+/g, ' ');
}

function normDate(d?: string): string {
  const parts = toEnglishDigits(d || '').trim().split('/');
  if (parts.length !== 3) return toEnglishDigits(d || '').trim();
  return `${parts[0].padStart(4, '0')}/${parts[1].padStart(2, '0')}/${parts[2].padStart(2, '0')}`;
}

function getUpcomingShiftsForPerson(schedule: ShiftEntry[], personName: string): PersonShiftOption[] {
  const pNorm = normName(personName);
  if (!pNorm) return [];
  const todayKey = normDate(getTodayPersianDateStr());
  const options: PersonShiftOption[] = [];

  for (const entry of schedule) {
    if (!entry?.date) continue;
    const dKey = normDate(entry.date);
    if (dKey < todayKey) continue;

    const isDay =
      normName(entry.dayShiftPerson) === pNorm ||
      Boolean(entry.extraDayPersons?.some((x) => normName(x) === pNorm));
    const isNight =
      normName(entry.nightShiftPerson) === pNorm ||
      Boolean(entry.extraNightPersons?.some((x) => normName(x) === pNorm));

    if (isDay) {
      options.push({
        key: `${entry.date}|Day`,
        date: entry.date,
        dayName: entry.dayName,
        shiftType: 'Day',
        label: `${entry.dayName} ${toPersianDigits(entry.date)} — شیفت روز`,
      });
    }
    if (isNight) {
      options.push({
        key: `${entry.date}|Night`,
        date: entry.date,
        dayName: entry.dayName,
        shiftType: 'Night',
        label: `${entry.dayName} ${toPersianDigits(entry.date)} — شیفت شب`,
      });
    }
  }

  return options.slice(0, 60);
}

export const ShiftSwapButton: React.FC<ShiftSwapButtonProps> = ({
  schedule,
  shiftWorkers,
  swapRequests,
  isOwner,
  onOpenOwnerLogin,
  onCreateSwapRequest,
  onApproveSwapRequest,
  onRejectSwapRequest,
  onCancelSwapRequest,
  onClearResolvedSwapRequests,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<'new' | 'list'>('new');
  const [listFilter, setListFilter] = useState<'pending' | 'all'>('pending');

  const [selectedUserName, setSelectedUserName] = useState<string>(() => {
    return loadUserAndroidSettings().selectedPerson || '';
  });

  // Form states
  const [requesterName, setRequesterName] = useState<string>('');
  const [requestType, setRequestType] = useState<SwapRequestType>('mutual_swap');
  const [sourceShiftKey, setSourceShiftKey] = useState<string>('');
  const [targetPersonName, setTargetPersonName] = useState<string>('');
  const [targetShiftKey, setTargetShiftKey] = useState<string>('');
  const [reason, setReason] = useState<string>('');
  const [formFeedback, setFormFeedback] = useState<{ type: 'error' | 'success'; text: string } | null>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectNote, setRejectNote] = useState<string>('');

  // Keep selectedUserName synced with UserSettingsButton changes
  useEffect(() => {
    const refreshUser = () => {
      const s = loadUserAndroidSettings();
      setSelectedUserName(s.selectedPerson || '');
    };
    refreshUser();
    window.addEventListener('shiftflow-notifications-updated', refreshUser);
    window.addEventListener('storage', refreshUser);
    return () => {
      window.removeEventListener('shiftflow-notifications-updated', refreshUser);
      window.removeEventListener('storage', refreshUser);
    };
  }, [isOpen]);

  // Strictly Manager-only approval (فقط با تأیید مدیر)
  const canApprove = Boolean(isOwner);

  const reviewerDisplayName = useMemo(() => {
    return selectedUserName ? `مدیر (${selectedUserName})` : 'مدیر سیستم';
  }, [selectedUserName]);

  // Pending count badge on navbar button
  const relevantPendingCount = useMemo(() => {
    const pending = swapRequests.filter((r) => r.status === 'pending');
    if (canApprove) return pending.length;
    const myNorm = normName(selectedUserName);
    if (!myNorm) return 0;
    return pending.filter(
      (r) => normName(r.requesterName) === myNorm || normName(r.targetPersonName) === myNorm
    ).length;
  }, [swapRequests, canApprove, selectedUserName]);

  // Lock body scroll while open
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    // Default tab: manager with pending items lands straight on the pending inbox for 1-click approval
    if (canApprove && relevantPendingCount > 0) {
      setActiveTab('list');
      setListFilter('pending');
    } else {
      setActiveTab('new');
    }

    // Auto-fill requester name from saved user identity if valid shift worker
    if (selectedUserName && shiftWorkers.some((w) => normName(w) === normName(selectedUserName))) {
      setRequesterName(selectedUserName);
    } else if (!requesterName && shiftWorkers.length > 0) {
      setRequesterName(shiftWorkers[0]);
    }
    setFormFeedback(null);

    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isOpen]);

  const requesterShifts = useMemo(
    () => getUpcomingShiftsForPerson(schedule, requesterName),
    [schedule, requesterName]
  );

  const availableTargets = useMemo(
    () => shiftWorkers.filter((w) => normName(w) !== normName(requesterName)),
    [shiftWorkers, requesterName]
  );

  const targetShifts = useMemo(
    () => (requestType === 'mutual_swap' ? getUpcomingShiftsForPerson(schedule, targetPersonName) : []),
    [schedule, targetPersonName, requestType]
  );

  // Auto-pick first valid shift/target when selections change
  useEffect(() => {
    if (requesterShifts.length > 0 && !requesterShifts.some((s) => s.key === sourceShiftKey)) {
      setSourceShiftKey(requesterShifts[0].key);
    } else if (requesterShifts.length === 0) {
      setSourceShiftKey('');
    }
  }, [requesterShifts, sourceShiftKey]);

  useEffect(() => {
    if (availableTargets.length > 0 && !availableTargets.some((t) => normName(t) === normName(targetPersonName))) {
      setTargetPersonName(availableTargets[0]);
    }
  }, [availableTargets, targetPersonName]);

  useEffect(() => {
    if (requestType === 'mutual_swap') {
      if (targetShifts.length > 0 && !targetShifts.some((s) => s.key === targetShiftKey)) {
        setTargetShiftKey(targetShifts[0].key);
      } else if (targetShifts.length === 0) {
        setTargetShiftKey('');
      }
    }
  }, [targetShifts, targetShiftKey, requestType]);

  // Live conflict preview for the form submission
  const formPreviewConflicts = useMemo<ShiftConflictIssue[]>(() => {
    const src = requesterShifts.find((s) => s.key === sourceShiftKey);
    if (!src || !requesterName || !targetPersonName) return [];
    const tgt = requestType === 'mutual_swap' ? targetShifts.find((s) => s.key === targetShiftKey) : undefined;
    if (requestType === 'mutual_swap' && !tgt) return [];

    const { nextSchedule, applied } = applySwapRequestToSchedule(schedule, {
      requestType,
      requesterName,
      targetPersonName,
      sourceDate: src.date,
      sourceShiftType: src.shiftType,
      targetDate: tgt?.date,
      targetShiftType: tgt?.shiftType,
    });
    if (!applied) return [];
    return detectNewConflictsFromChange(schedule, nextSchedule);
  }, [schedule, requesterShifts, sourceShiftKey, requesterName, targetPersonName, requestType, targetShifts, targetShiftKey]);

  const handleSubmitRequest = (e: React.FormEvent) => {
    e.preventDefault();
    setFormFeedback(null);

    const src = requesterShifts.find((s) => s.key === sourceShiftKey);
    if (!requesterName || !src) {
      setFormFeedback({ type: 'error', text: 'لطفاً نام خود و شیفت مبدأ را انتخاب کنید.' });
      return;
    }
    if (!targetPersonName || normName(targetPersonName) === normName(requesterName)) {
      setFormFeedback({ type: 'error', text: 'لطفاً همکار جایگزین معتبری انتخاب کنید.' });
      return;
    }

    let tgt: PersonShiftOption | undefined;
    if (requestType === 'mutual_swap') {
      tgt = targetShifts.find((s) => s.key === targetShiftKey);
      if (!tgt) {
        setFormFeedback({ type: 'error', text: 'برای تعویض دوطرفه، شیفت همکار مقابل را انتخاب کنید.' });
        return;
      }
    }

    // Prevent accidental duplicate pending request on the exact same shift & partner
    const duplicatePending = swapRequests.some(
      (r) =>
        r.status === 'pending' &&
        normName(r.requesterName) === normName(requesterName) &&
        normName(r.targetPersonName) === normName(targetPersonName) &&
        normDate(r.sourceDate) === normDate(src.date) &&
        r.sourceShiftType === src.shiftType &&
        r.requestType === requestType &&
        (!tgt || (normDate(r.targetDate) === normDate(tgt.date) && r.targetShiftType === tgt.shiftType))
    );
    if (duplicatePending) {
      setFormFeedback({
        type: 'error',
        text: 'یک درخواست مشابه در انتظار تأیید مدیر برای همین شیفت قبلاً ثبت شده است.',
      });
      return;
    }

    // Remember user's identity if not set yet so they receive approval/rejection notifications
    const currentSettings = loadUserAndroidSettings();
    if (!currentSettings.selectedPerson) {
      saveUserAndroidSettings({ ...currentSettings, selectedPerson: requesterName });
      setSelectedUserName(requesterName);
    }

    onCreateSwapRequest({
      requesterName,
      targetPersonName,
      requestType,
      sourceDate: src.date,
      sourceDayName: src.dayName,
      sourceShiftType: src.shiftType,
      ...(tgt
        ? {
            targetDate: tgt.date,
            targetDayName: tgt.dayName,
            targetShiftType: tgt.shiftType,
          }
        : {}),
      ...(reason.trim() ? { reason: reason.trim() } : {}),
    });

    setReason('');
    setFormFeedback({
      type: 'success',
      text: 'درخواست جابه‌جایی ثبت شد و اعلان آن برای مدیر ارسال گردید.',
    });
    setActiveTab('list');
    setListFilter('pending');
  };

  const filteredRequests = useMemo(() => {
    const sorted = [...swapRequests].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
    if (listFilter === 'pending') {
      return sorted.filter((r) => r.status === 'pending');
    }
    return sorted;
  }, [swapRequests, listFilter]);

  const resolvedCount = useMemo(
    () => swapRequests.filter((r) => r.status !== 'pending').length,
    [swapRequests]
  );

  const modalContent =
    isOpen && typeof document !== 'undefined'
      ? createPortal(
          <div
            className="fixed inset-0 z-[99990] flex items-start sm:items-center justify-center bg-slate-950/70 backdrop-blur-sm p-2.5 sm:p-4 pt-8 sm:pt-4 overflow-y-auto h-[100dvh]"
            dir="rtl"
            onClick={() => setIsOpen(false)}
          >
            <div
              className="w-full max-w-xl rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden my-auto animate-in fade-in zoom-in-95 duration-150"
              onClick={(e) => e.stopPropagation()}
            >
              {/* Header */}
              <div className="bg-gradient-to-l from-slate-900 via-slate-800 to-emerald-900 p-4 sm:p-5 text-white flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl bg-emerald-500/20 border border-emerald-400/35 flex items-center justify-center shrink-0">
                    <ArrowLeftRight className="w-5 h-5 text-emerald-300" />
                  </div>
                  <div className="min-w-0">
                    <h2 className="text-sm sm:text-base font-black leading-snug">
                      درخواست جابه‌جایی شیفت
                    </h2>
                    <p className="text-[11px] text-slate-300 mt-0.5 truncate">
                      {canApprove
                        ? 'پنل بررسی و تأیید مدیر (تأیید یک‌کلیک + به‌روزرسانی خودکار جدول و ارسال اعلان)'
                        : 'ثبت پیشنهاد تعویض یا واگذاری شیفت (اعمال نهایی فقط با تأیید مدیر)'}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setIsOpen(false)}
                  className="p-2 rounded-xl bg-white/10 hover:bg-white/20 text-white transition cursor-pointer shrink-0"
                  title="بستن"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              {/* Tabs */}
              <div className="grid grid-cols-2 bg-slate-100 p-1.5 border-b border-slate-200 gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setActiveTab('new');
                    setFormFeedback(null);
                  }}
                  className={`py-2 px-3 rounded-xl text-xs font-black transition cursor-pointer flex items-center justify-center gap-1.5 ${
                    activeTab === 'new'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Send className="w-3.5 h-3.5 text-emerald-600" />
                  <span>ثبت درخواست جدید</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('list')}
                  className={`py-2 px-3 rounded-xl text-xs font-black transition cursor-pointer flex items-center justify-center gap-1.5 ${
                    activeTab === 'list'
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  <Clock className="w-3.5 h-3.5 text-indigo-600" />
                  <span>لیست درخواست‌ها</span>
                  {swapRequests.filter((r) => r.status === 'pending').length > 0 && (
                    <span className="px-1.5 py-0.5 rounded-full bg-rose-600 text-white text-[10px] font-black tabular-nums">
                      {toPersianDigits(swapRequests.filter((r) => r.status === 'pending').length)}
                    </span>
                  )}
                </button>
              </div>

              {/* Tab Content */}
              <div className="p-4 sm:p-5 max-h-[72vh] overflow-y-auto bg-white">
                {formFeedback && (
                  <div
                    className={`mb-4 rounded-xl px-3.5 py-2.5 text-xs font-bold border flex items-center gap-2 ${
                      formFeedback.type === 'success'
                        ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                        : 'bg-red-50 border-red-200 text-red-800'
                    }`}
                  >
                    {formFeedback.type === 'success' ? (
                      <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600" />
                    ) : (
                      <AlertTriangle className="w-4 h-4 shrink-0 text-red-600" />
                    )}
                    <span>{formFeedback.text}</span>
                  </div>
                )}

                {activeTab === 'new' ? (
                  <form onSubmit={handleSubmitRequest} className="space-y-4">
                    {/* Swap Mode Selector */}
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setRequestType('mutual_swap')}
                        className={`p-2.5 rounded-xl border text-right transition cursor-pointer ${
                          requestType === 'mutual_swap'
                            ? 'bg-emerald-50 border-emerald-400 text-emerald-950 shadow-2xs'
                            : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
                        }`}
                      >
                        <div className="text-xs font-black">تعویض دوطرفه</div>
                        <div className="text-[10.5px] opacity-80 mt-0.5">جابه‌جایی دو شیفت بین دو نفر</div>
                      </button>
                      <button
                        type="button"
                        onClick={() => setRequestType('handover')}
                        className={`p-2.5 rounded-xl border text-right transition cursor-pointer ${
                          requestType === 'handover'
                            ? 'bg-emerald-50 border-emerald-400 text-emerald-950 shadow-2xs'
                            : 'bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100'
                        }`}
                      >
                        <div className="text-xs font-black">واگذاری یک شیفت</div>
                        <div className="text-[10.5px] opacity-80 mt-0.5">سپاردن شیفت خود به همکار</div>
                      </button>
                    </div>

                    {/* Requester + Source Shift */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] font-black text-slate-700 mb-1">
                          نام درخواست‌دهنده
                        </label>
                        <select
                          value={requesterName}
                          onChange={(e) => setRequesterName(e.target.value)}
                          className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-800 focus:border-emerald-500 focus:outline-none"
                        >
                          {shiftWorkers.map((w) => (
                            <option key={w} value={w}>
                              {w}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div>
                        <label className="block text-[11px] font-black text-slate-700 mb-1">
                          شیفت شما برای جابه‌جایی
                        </label>
                        <select
                          value={sourceShiftKey}
                          onChange={(e) => setSourceShiftKey(e.target.value)}
                          disabled={requesterShifts.length === 0}
                          className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-800 focus:border-emerald-500 focus:outline-none disabled:bg-slate-100"
                        >
                          {requesterShifts.length === 0 ? (
                            <option value="">شیفت آینده‌ای ثبت نشده</option>
                          ) : (
                            requesterShifts.map((opt) => (
                              <option key={opt.key} value={opt.key}>
                                {opt.label}
                              </option>
                            ))
                          )}
                        </select>
                      </div>
                    </div>

                    {/* Target Person + Target Shift */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div>
                        <label className="block text-[11px] font-black text-slate-700 mb-1">
                          همکار جایگزین / طرف تعویض
                        </label>
                        <select
                          value={targetPersonName}
                          onChange={(e) => setTargetPersonName(e.target.value)}
                          className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-800 focus:border-emerald-500 focus:outline-none"
                        >
                          {availableTargets.map((w) => (
                            <option key={w} value={w}>
                              {w}
                            </option>
                          ))}
                        </select>
                      </div>

                      {requestType === 'mutual_swap' && (
                        <div>
                          <label className="block text-[11px] font-black text-slate-700 mb-1">
                            شیفت همکار ({targetPersonName})
                          </label>
                          <select
                            value={targetShiftKey}
                            onChange={(e) => setTargetShiftKey(e.target.value)}
                            disabled={targetShifts.length === 0}
                            className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-800 focus:border-emerald-500 focus:outline-none disabled:bg-slate-100"
                          >
                            {targetShifts.length === 0 ? (
                              <option value="">شیفت آینده‌ای ثبت نشده</option>
                            ) : (
                              targetShifts.map((opt) => (
                                <option key={opt.key} value={opt.key}>
                                  {opt.label}
                                </option>
                              ))
                            )}
                          </select>
                        </div>
                      )}
                    </div>

                    {/* Optional Reason */}
                    <div>
                      <label className="block text-[11px] font-black text-slate-700 mb-1">
                        توضیحات (اختیاری)
                      </label>
                      <input
                        type="text"
                        value={reason}
                        onChange={(e) => setReason(e.target.value)}
                        maxLength={140}
                        placeholder="مثلاً هماهنگ شده با همکار، کار شخصی..."
                        className="w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 focus:border-emerald-500 focus:outline-none"
                      />
                    </div>

                    {/* Live Conflict Preview Banner */}
                    {formPreviewConflicts.length > 0 && (
                      <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 space-y-1.5">
                        <div className="flex items-center gap-1.5 text-xs font-black text-amber-900">
                          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                          <span>
                            هشدار تداخل / خستگی ({toPersianDigits(formPreviewConflicts.length)} مورد)
                          </span>
                        </div>
                        {formPreviewConflicts.map((c) => (
                          <p key={c.id} className="text-[11px] text-amber-900/90 leading-relaxed">
                            • {c.description}
                          </p>
                        ))}
                        <p className="text-[10.5px] font-bold text-red-700 pt-0.5">
                          توجه: اعمال نهایی درخواست‌های دارای تداخل فقط با تأیید مستقیم مدیر انجام می‌شود.
                        </p>
                      </div>
                    )}

                    <button
                      type="submit"
                      disabled={
                        requesterShifts.length === 0 ||
                        (requestType === 'mutual_swap' && targetShifts.length === 0)
                      }
                      className="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white text-xs sm:text-sm font-black flex items-center justify-center gap-2 shadow-sm transition cursor-pointer"
                    >
                      <Send className="w-4 h-4" />
                      <span>ارسال درخواست برای تأیید مدیر</span>
                    </button>
                  </form>
                ) : (
                  <div className="space-y-3">
                    {/* List Filter + Clear Resolved */}
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="inline-flex bg-slate-100 p-1 rounded-xl gap-1">
                        <button
                          type="button"
                          onClick={() => setListFilter('pending')}
                          className={`px-3 py-1 rounded-lg text-[11px] font-black transition cursor-pointer ${
                            listFilter === 'pending'
                              ? 'bg-white text-slate-900 shadow-2xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          در انتظار بررسی ({toPersianDigits(swapRequests.filter((r) => r.status === 'pending').length)})
                        </button>
                        <button
                          type="button"
                          onClick={() => setListFilter('all')}
                          className={`px-3 py-1 rounded-lg text-[11px] font-black transition cursor-pointer ${
                            listFilter === 'all'
                              ? 'bg-white text-slate-900 shadow-2xs'
                              : 'text-slate-600 hover:text-slate-900'
                          }`}
                        >
                          همه ({toPersianDigits(swapRequests.length)})
                        </button>
                      </div>

                      {isOwner && resolvedCount > 0 && (
                        <button
                          type="button"
                          onClick={onClearResolvedSwapRequests}
                          className="inline-flex items-center gap-1 text-[11px] font-bold text-slate-500 hover:text-red-600 px-2.5 py-1 rounded-lg hover:bg-red-50 transition cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                          <span>پاکسازی بررسی‌شده‌ها</span>
                        </button>
                      )}
                    </div>

                    {filteredRequests.length === 0 ? (
                      <div className="text-center py-10 px-4 rounded-2xl border border-dashed border-slate-200 bg-slate-50/70">
                        <ArrowLeftRight className="w-8 h-8 text-slate-300 mx-auto mb-2" />
                        <p className="text-xs font-bold text-slate-500">
                          {listFilter === 'pending'
                            ? 'در حال حاضر هیچ درخواست جابه‌جایی در انتظار بررسی وجود ندارد.'
                            : 'هنوز هیچ درخواست جابه‌جایی ثبت نشده است.'}
                        </p>
                      </div>
                    ) : (
                      <div className="space-y-3">
                        {filteredRequests.map((req) => {
                          const isPending = req.status === 'pending';
                          const isMyRequest =
                            Boolean(selectedUserName) &&
                            normName(selectedUserName) === normName(req.requesterName);

                          // Live conflict check for pending requests
                          let pendingConflicts: ShiftConflictIssue[] = [];
                          if (isPending) {
                            const sim = applySwapRequestToSchedule(schedule, req);
                            if (sim.applied) {
                              pendingConflicts = detectNewConflictsFromChange(schedule, sim.nextSchedule);
                            }
                          }
                          const hasConflicts = pendingConflicts.length > 0;

                          const statusBadge =
                            req.status === 'pending'
                              ? { label: 'در انتظار تأیید', cls: 'bg-amber-100 text-amber-800 border-amber-200' }
                              : req.status === 'approved'
                              ? { label: 'تأیید و اعمال شد', cls: 'bg-emerald-100 text-emerald-800 border-emerald-200' }
                              : req.status === 'rejected'
                              ? { label: 'رد شد', cls: 'bg-red-100 text-red-800 border-red-200' }
                              : { label: 'لغو شده', cls: 'bg-slate-200 text-slate-700 border-slate-300' };

                          return (
                            <div
                              key={req.id}
                              className={`rounded-2xl border p-3.5 space-y-2.5 transition ${
                                isPending
                                  ? 'bg-white border-slate-200 shadow-2xs'
                                  : 'bg-slate-50/80 border-slate-200/80 opacity-90'
                              }`}
                            >
                              {/* Top Row */}
                              <div className="flex items-center justify-between gap-2 flex-wrap">
                                <div className="flex items-center gap-1.5 text-xs font-black text-slate-900">
                                  <User className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
                                  <span>{req.requesterName}</span>
                                  <ArrowLeftRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                                  <span>{req.targetPersonName}</span>
                                </div>
                                <span
                                  className={`text-[10.5px] font-black px-2 py-0.5 rounded-lg border ${statusBadge.cls}`}
                                >
                                  {statusBadge.label}
                                </span>
                              </div>

                              {/* Shift Details */}
                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                                <div className="rounded-xl bg-slate-50 border border-slate-200/80 px-2.5 py-2 flex items-center gap-2">
                                  {req.sourceShiftType === 'Day' ? (
                                    <Sun className="w-4 h-4 text-amber-500 shrink-0" />
                                  ) : (
                                    <Moon className="w-4 h-4 text-indigo-600 shrink-0" />
                                  )}
                                  <div className="min-w-0">
                                    <div className="font-black text-slate-800">
                                      {req.sourceShiftType === 'Day' ? 'شیفت روز' : 'شیفت شب'} •{' '}
                                      {req.sourceDayName} {toPersianDigits(req.sourceDate)}
                                    </div>
                                    <div className="text-[10px] text-slate-500">
                                      از {req.requesterName} به {req.targetPersonName}
                                    </div>
                                  </div>
                                </div>

                                {req.requestType === 'mutual_swap' && req.targetDate && req.targetShiftType ? (
                                  <div className="rounded-xl bg-slate-50 border border-slate-200/80 px-2.5 py-2 flex items-center gap-2">
                                    {req.targetShiftType === 'Day' ? (
                                      <Sun className="w-4 h-4 text-amber-500 shrink-0" />
                                    ) : (
                                      <Moon className="w-4 h-4 text-indigo-600 shrink-0" />
                                    )}
                                    <div className="min-w-0">
                                      <div className="font-black text-slate-800">
                                        {req.targetShiftType === 'Day' ? 'شیفت روز' : 'شیفت شب'} •{' '}
                                        {req.targetDayName} {toPersianDigits(req.targetDate)}
                                      </div>
                                      <div className="text-[10px] text-slate-500">
                                        از {req.targetPersonName} به {req.requesterName}
                                      </div>
                                    </div>
                                  </div>
                                ) : (
                                  <div className="rounded-xl bg-emerald-50/50 border border-emerald-200/70 px-2.5 py-2 flex items-center text-[11px] font-bold text-emerald-800">
                                    واگذاری یک‌طرفه شیفت
                                  </div>
                                )}
                              </div>

                              {req.reason && (
                                <div className="text-[11px] text-slate-600 bg-slate-50 rounded-lg px-2.5 py-1.5">
                                  <span className="font-bold text-slate-700">توضیح:</span> {req.reason}
                                </div>
                              )}

                              {/* Live Conflict Alert on Pending Request */}
                              {isPending && hasConflicts && (
                                <div className="rounded-xl bg-red-50 border border-red-200 p-2.5 space-y-1">
                                  <div className="flex items-center gap-1.5 text-[11px] font-black text-red-800">
                                    <ShieldAlert className="w-3.5 h-3.5 text-red-600 shrink-0" />
                                    <span>
                                      تداخل / خستگی شیفت ({toPersianDigits(pendingConflicts.length)} مورد) — فقط با تأیید مدیر
                                    </span>
                                  </div>
                                  {pendingConflicts.map((c) => (
                                    <div key={c.id} className="text-[10.5px] text-red-900/90 leading-snug">
                                      • {c.description}
                                    </div>
                                  ))}
                                </div>
                              )}

                              {req.reviewedBy && (
                                <div className="text-[10.5px] text-slate-500">
                                  بررسی توسط: <strong>{req.reviewedBy}</strong>
                                  {req.reviewNote ? ` — ${req.reviewNote}` : ''}
                                </div>
                              )}

                              {/* Reject Note Input */}
                              {isPending && rejectingId === req.id && (
                                <div className="flex items-center gap-2 pt-1">
                                  <input
                                    type="text"
                                    value={rejectNote}
                                    onChange={(e) => setRejectNote(e.target.value)}
                                    placeholder="دلیل رد درخواست (اختیاری)..."
                                    className="flex-1 rounded-xl border border-slate-300 px-2.5 py-1.5 text-xs focus:border-red-400 focus:outline-none"
                                  />
                                  <button
                                    type="button"
                                    onClick={() => {
                                      onRejectSwapRequest(req.id, reviewerDisplayName, rejectNote.trim() || undefined);
                                      setRejectingId(null);
                                      setRejectNote('');
                                    }}
                                    className="px-3 py-1.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-black cursor-pointer"
                                  >
                                    ثبت رد
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setRejectingId(null);
                                      setRejectNote('');
                                    }}
                                    className="px-2.5 py-1.5 rounded-xl bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
                                  >
                                    لغو
                                  </button>
                                </div>
                              )}

                              {/* Action Buttons */}
                              {isPending && rejectingId !== req.id && (
                                <div className="flex items-center justify-end gap-2 pt-1 flex-wrap">
                                  {isMyRequest && (
                                    <button
                                      type="button"
                                      onClick={() => onCancelSwapRequest(req.id)}
                                      className="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-bold transition cursor-pointer"
                                    >
                                      لغو درخواست
                                    </button>
                                  )}

                                  {canApprove ? (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setRejectingId(req.id);
                                          setRejectNote('');
                                        }}
                                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 text-[11px] font-black transition cursor-pointer"
                                      >
                                        <XCircle className="w-3.5 h-3.5" />
                                        <span>رد درخواست</span>
                                      </button>

                                      <button
                                        type="button"
                                        onClick={() => {
                                          const res = onApproveSwapRequest(req, reviewerDisplayName);
                                          if (res && !res.ok) {
                                            setFormFeedback({
                                              type: 'error',
                                              text: res.error || 'امکان اعمال جابه‌جایی وجود نداشت.',
                                            });
                                          } else {
                                            setFormFeedback({
                                              type: 'success',
                                              text: `درخواست ${req.requesterName} و ${req.targetPersonName} تأیید شد، جدول خودکار آپدیت گردید و اعلان برای هر دو نفر ارسال شد.`,
                                            });
                                          }
                                        }}
                                        className={`inline-flex items-center gap-1 px-3.5 py-1.5 rounded-xl text-white text-[11px] font-black shadow-2xs transition cursor-pointer ${
                                          hasConflicts
                                            ? 'bg-amber-600 hover:bg-amber-700'
                                            : 'bg-emerald-600 hover:bg-emerald-700'
                                        }`}
                                      >
                                        <Check className="w-3.5 h-3.5" />
                                        <span>{hasConflicts ? 'تأیید مدیر (با وجود هشدار)' : 'تأیید و اعمال در جدول'}</span>
                                      </button>
                                    </>
                                  ) : (
                                    <div className="flex items-center gap-2 text-[10.5px] font-bold text-slate-500">
                                      <span>در انتظار تأیید مدیر</span>
                                      {onOpenOwnerLogin && (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            setIsOpen(false);
                                            onOpenOwnerLogin();
                                          }}
                                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-emerald-50 text-slate-700 hover:text-emerald-700 border border-slate-200 transition cursor-pointer"
                                        >
                                          <KeyRound className="w-3 h-3" />
                                          <span>ورود مدیر</span>
                                        </button>
                                      )}
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          </div>,
          document.body
        )
      : null;

  return (
    <>
      <button
        type="button"
        onClick={() => setIsOpen(true)}
        className="relative flex items-center justify-center gap-1.5 text-xs font-bold text-slate-700 hover:text-emerald-700 bg-slate-50 hover:bg-emerald-50 border border-slate-200 hover:border-emerald-300 w-8 h-8 sm:w-auto sm:h-9 sm:px-2.5 sm:py-1.5 rounded-xl transition shadow-2xs cursor-pointer whitespace-nowrap shrink-0"
        title="درخواست و بررسی جابه‌جایی شیفت"
      >
        <ArrowLeftRight size={14} className="text-emerald-600 shrink-0" />
        <span className="hidden md:inline">جابه‌جایی</span>
        {relevantPendingCount > 0 && (
          <span className="absolute -top-1.5 -right-1.5 min-w-[18px] h-[18px] px-1 rounded-full bg-rose-600 text-white text-[10px] font-black flex items-center justify-center ring-2 ring-white tabular-nums">
            {toPersianDigits(relevantPendingCount)}
          </span>
        )}
      </button>
      {modalContent}
    </>
  );
};
