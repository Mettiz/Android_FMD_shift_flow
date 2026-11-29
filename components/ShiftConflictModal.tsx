import React, { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { AlertTriangle, ShieldAlert, ShieldCheck, KeyRound, X } from 'lucide-react';
import { ShiftConflictIssue } from '../utils/shiftConflictGuard';
import { toPersianDigits } from '../utils/persianDate';

interface ShiftConflictModalProps {
  isOpen: boolean;
  issues: ShiftConflictIssue[];
  actionSummary?: string;
  isOwner: boolean;
  onConfirmOverride: () => void;
  onCancel: () => void;
  onOpenOwnerLogin?: () => void;
}

/**
 * Manager-Only Conflict & Fatigue Guard Modal:
 * Blocks accidental double-shifts, 0-rest Night->Next-Day sequences, consecutive nights,
 * or 3-day consecutive streaks unless explicitly approved by the Manager (isOwner).
 */
export const ShiftConflictModal: React.FC<ShiftConflictModalProps> = ({
  isOpen,
  issues,
  actionSummary,
  isOwner,
  onConfirmOverride,
  onCancel,
  onOpenOwnerLogin,
}) => {
  useEffect(() => {
    if (!isOpen || typeof document === 'undefined') return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isOpen]);

  if (!isOpen || issues.length === 0 || typeof document === 'undefined') {
    return null;
  }

  const hasCritical = issues.some((i) => i.severity === 'critical');

  return createPortal(
    <div
      className="fixed inset-0 z-[100000] flex items-start sm:items-center justify-center bg-slate-950/75 backdrop-blur-sm p-3 sm:p-4 pt-12 sm:pt-4 overflow-y-auto h-[100dvh]"
      dir="rtl"
      onClick={onCancel}
    >
      <div
        className="w-full max-w-lg rounded-2xl bg-white shadow-2xl border border-slate-200 overflow-hidden animate-in fade-in zoom-in-95 duration-150 my-auto"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div
          className={`p-4 sm:p-5 text-white flex items-center justify-between gap-3 ${
            hasCritical
              ? 'bg-gradient-to-l from-red-700 via-red-600 to-rose-600'
              : 'bg-gradient-to-l from-amber-600 via-amber-500 to-orange-500'
          }`}
        >
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-xl bg-white/15 border border-white/25 flex items-center justify-center shrink-0">
              {hasCritical ? <ShieldAlert className="w-5 h-5" /> : <AlertTriangle className="w-5 h-5" />}
            </div>
            <div className="min-w-0">
              <h3 className="text-sm sm:text-base font-black leading-snug">
                هشدار تداخل و خستگی شیفت
              </h3>
              <p className="text-[11px] text-white/90 mt-0.5">
                {toPersianDigits(issues.length)} مورد تداخل یا فشار کاری شناسایی شد — ادامه فقط با تأیید مدیر
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            className="p-2 rounded-xl bg-white/15 hover:bg-white/25 text-white transition cursor-pointer shrink-0"
            title="انصراف"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-4 sm:p-5 space-y-3.5 max-h-[68vh] overflow-y-auto bg-white">
          {actionSummary && (
            <div className="text-xs font-bold text-slate-700 bg-slate-50 border border-slate-200 rounded-xl px-3.5 py-2.5">
              تغییر درخواستی: <span className="text-slate-900">{actionSummary}</span>
            </div>
          )}

          <div className="space-y-2.5">
            {issues.map((issue) => {
              const isCrit = issue.severity === 'critical';
              return (
                <div
                  key={issue.id}
                  className={`rounded-xl p-3.5 border ${
                    isCrit
                      ? 'bg-red-50/90 border-red-200 text-red-950'
                      : 'bg-amber-50/90 border-amber-200 text-amber-950'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 flex-wrap mb-1">
                    <span className="text-xs font-black flex items-center gap-1.5">
                      {isCrit ? (
                        <ShieldAlert className="w-4 h-4 text-red-600 shrink-0" />
                      ) : (
                        <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                      )}
                      <span>{issue.title}</span>
                    </span>
                    <span
                      className={`text-[10px] font-black px-2 py-0.5 rounded-md ${
                        isCrit ? 'bg-red-600 text-white' : 'bg-amber-500 text-white'
                      }`}
                    >
                      {isCrit ? 'تداخل بحرانی' : 'هشدار خستگی'}
                    </span>
                  </div>
                  <p className="text-xs leading-relaxed opacity-90 font-medium">
                    {issue.description}
                  </p>
                </div>
              );
            })}
          </div>

          {!isOwner && (
            <div className="rounded-xl bg-slate-900 text-white p-3.5 text-xs leading-relaxed flex items-start gap-2.5">
              <KeyRound className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <div>
                <div className="font-black text-amber-300 mb-0.5">نیازمند تأیید مستقیم مدیر</div>
                <p className="text-slate-200">
                  ثبت یا تأیید شیفت‌هایی که باعث تداخل یا کارکرد پشت‌سرهم می‌شوند، فقط با ورود و تأیید مدیر سامانه مجاز است.
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="p-3.5 sm:p-4 bg-slate-50 border-t border-slate-200 flex flex-col-reverse sm:flex-row items-stretch sm:items-center justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            className="px-4 py-2.5 rounded-xl bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 text-xs font-bold transition cursor-pointer"
          >
            انصراف و بازگشت
          </button>

          {isOwner ? (
            <button
              type="button"
              onClick={onConfirmOverride}
              className={`px-4 py-2.5 rounded-xl text-white text-xs font-black flex items-center justify-center gap-1.5 shadow-sm transition cursor-pointer active:scale-[0.99] ${
                hasCritical
                  ? 'bg-red-600 hover:bg-red-700'
                  : 'bg-amber-600 hover:bg-amber-700'
              }`}
            >
              <ShieldCheck className="w-4 h-4 shrink-0" />
              <span>تأیید مدیر و ثبت با وجود تداخل</span>
            </button>
          ) : onOpenOwnerLogin ? (
            <button
              type="button"
              onClick={() => {
                onCancel();
                onOpenOwnerLogin();
              }}
              className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black flex items-center justify-center gap-1.5 shadow-sm transition cursor-pointer"
            >
              <KeyRound className="w-4 h-4 shrink-0" />
              <span>ورود به حساب مدیر</span>
            </button>
          ) : null}
        </div>
      </div>
    </div>,
    document.body
  );
};
