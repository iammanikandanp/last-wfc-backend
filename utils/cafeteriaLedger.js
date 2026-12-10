import { CafeteriaTransaction } from "../models/CafeteriaTransaction.js";
import { CafeteriaPayment } from "../models/CafeteriaPayment.js";

export const round2 = (n) => {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return Object.is(v, -0) ? 0 : v;
};

export const getLocalDateString = (dateObj = new Date()) => {
  const d = dateObj instanceof Date ? dateObj : new Date(dateObj);
  if (isNaN(d.getTime())) return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
};

/**
 * Parse a date input (ISO timestamp, Date, or YYYY-MM-DD string) into a Date
 * that preserves the current time of day in IST when given a date-only string.
 * This ensures chronological ordering for same-day and backdated transactions.
 */
export const parseCafeteriaTimestamp = (input) => {
  if (!input) return new Date();
  if (input instanceof Date) return isNaN(input.getTime()) ? new Date() : input;

  const str = String(input).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    const now = new Date();
    const todayIST = getLocalDateString(now);
    if (str === todayIST) {
      return now;
    }
    const timeParts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata",
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(now);
    const ms = String(now.getMilliseconds()).padStart(3, "0");
    const parsed = new Date(`${str}T${timeParts}.${ms}+05:30`);
    return isNaN(parsed.getTime()) ? now : parsed;
  }

  const d = new Date(str);
  return isNaN(d.getTime()) ? new Date() : d;
};

export const isMemberActive = (member) => {
  if (!member) return false;
  if (member.status === "blocked") return false;
  if (member.isOnHold || member.status === "hold") return false;
  if (!member.endDate) return false;
  const diffDays = Math.ceil((new Date(member.endDate) - new Date()) / (1000 * 60 * 60 * 24));
  return diffDays > 0;
};

const memberLocks = new Map();

export const withMemberLock = async (memberKey, fn) => {
  const key = String(memberKey || "__global__");
  const prev = memberLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((res) => { release = res; });
  const queued = prev.then(() => current, () => current);
  memberLocks.set(key, queued);

  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (memberLocks.get(key) === queued) {
      memberLocks.delete(key);
    }
  }
};

/**
 * Pure ledger replay function for unit testing and DB reconciliation.
 * Takes a member's non-admin transactions sorted chronologically (oldest -> newest)
 * and a map of { [txId]: { cash: number, latestMode?: string } }.
 */
export const computeMemberLedger = (sortedTxs, cashInfoByTx = {}) => {
  let creditPool = 0;
  let runningBalance = 0;
  const openDebts = [];

  const states = sortedTxs.map((t) => {
    const info = cashInfoByTx[String(t._id)] || {};
    const cash = round2(Math.max(0, info.cash !== undefined ? info.cash : 0));
    const bill = round2(Math.max(0, t.totalAmount || 0));
    return {
      tx: t,
      bill,
      cash,
      latestMode: info.latestMode || t.paymentMode,
      prevUsed: 0,
      directToSelf: 0,
      settledByLater: 0,
      appliedToPriorDues: 0,
      extraAmount: 0,
      resultingBalance: 0,
    };
  });

  // Pass 1: chronological credit carry-forward and FIFO settlement of prior dues
  for (let i = 0; i < states.length; i++) {
    const s = states[i];

    if (creditPool > 0 && s.bill > s.cash) {
      const used = round2(Math.min(creditPool, s.bill - s.cash));
      s.prevUsed = used;
      creditPool = round2(creditPool - used);
    }

    s.directToSelf = round2(Math.min(s.bill - s.prevUsed, s.cash));
    let surplusCash = round2(s.cash - s.directToSelf);
    const dueOnSelf = round2(s.bill - s.prevUsed - s.directToSelf);

    if (dueOnSelf > 0.001) {
      openDebts.push({ idx: i, due: dueOnSelf });
    }

    if (surplusCash > 0.001) {
      while (surplusCash > 0.001 && openDebts.length > 0) {
        const d = openDebts[0];
        const take = round2(Math.min(d.due, surplusCash));
        states[d.idx].settledByLater = round2(states[d.idx].settledByLater + take);
        d.due = round2(d.due - take);
        s.appliedToPriorDues = round2(s.appliedToPriorDues + take);
        surplusCash = round2(surplusCash - take);
        if (d.due <= 0.001) {
          openDebts.shift();
        }
      }

      if (surplusCash > 0.001) {
        s.extraAmount = surplusCash;
        creditPool = round2(creditPool + surplusCash);
      }
    }

    runningBalance = round2(runningBalance + s.cash - s.bill);
    s.resultingBalance = runningBalance;
  }

  let totalBilled = 0;
  let totalCashPaid = 0;
  let totalPending = 0;

  const computed = states.map((s) => {
    const effectiveCovered = round2(s.prevUsed + s.directToSelf + s.settledByLater);
    const remainingAmount = round2(Math.max(0, s.bill - effectiveCovered));
    const paidAmount = round2(effectiveCovered + s.extraAmount);

    let paymentStatus;
    if (s.bill <= 0 || remainingAmount <= 0.001) {
      paymentStatus = "Paid";
    } else if (effectiveCovered > 0.001) {
      paymentStatus = "Partially Paid";
    } else {
      paymentStatus = "Unpaid";
    }

    totalBilled = round2(totalBilled + s.bill);
    totalCashPaid = round2(totalCashPaid + s.cash);
    totalPending = round2(totalPending + remainingAmount);

    return {
      _id: s.tx._id,
      previousBalanceUsed: s.prevUsed,
      newPaymentAmount: s.cash,
      settledByLater: s.settledByLater,
      appliedToPriorDues: s.appliedToPriorDues,
      remainingAmount: remainingAmount <= 0.001 ? 0 : remainingAmount,
      extraAmount: s.extraAmount <= 0.001 ? 0 : s.extraAmount,
      paidAmount,
      resultingBalance: Math.abs(s.resultingBalance) < 0.01 ? 0 : s.resultingBalance,
      paymentStatus,
      paymentMode: s.cash > 0 ? (s.latestMode || s.tx.paymentMode) : s.tx.paymentMode,
    };
  });

  const netBalance = Math.abs(runningBalance) < 0.01 ? 0 : runningBalance;
  return {
    balance: netBalance,
    totalBilled,
    totalCashPaid,
    totalPending: Math.max(0, round2(-netBalance)),
    extraCredit: Math.max(0, round2(netBalance)),
    updates: computed,
  };
};

/**
 * Recompute and persist all ledger-derived fields for a member's non-admin transactions.
 * Must be called inside withMemberLock(memberId, ...) when mutating.
 */
export const recalculateMemberLedgerUnlocked = async (memberId) => {
  if (!memberId) return { balance: 0, totalBilled: 0, totalCashPaid: 0, totalPending: 0, extraCredit: 0, updates: [] };

  const txs = await CafeteriaTransaction.find({
    member: memberId,
    transactionType: { $ne: "admin" },
  })
    .sort({ transactionDate: 1, createdAt: 1, _id: 1 })
    .lean();

  if (txs.length === 0) {
    return { balance: 0, totalBilled: 0, totalCashPaid: 0, totalPending: 0, extraCredit: 0, updates: [] };
  }

  const txIds = txs.map((t) => t._id);
  const payments = await CafeteriaPayment.find({ transactionId: { $in: txIds } })
    .sort({ date: 1, createdAt: 1, _id: 1 })
    .lean();

  const cashInfoByTx = {};
  for (const p of payments) {
    const id = String(p.transactionId);
    if (!cashInfoByTx[id]) cashInfoByTx[id] = { cash: 0, count: 0, latestMode: null };
    cashInfoByTx[id].cash = round2(cashInfoByTx[id].cash + (p.amount || 0));
    cashInfoByTx[id].count += 1;
    if (p.mode) cashInfoByTx[id].latestMode = p.mode;
  }

  for (const t of txs) {
    const id = String(t._id);
    if (!cashInfoByTx[id]) {
      // Fallback only when no CafeteriaPayment row exists (e.g., fixture or unmigrated legacy tx)
      const fallbackCash =
        t.newPaymentAmount !== undefined
          ? Math.max(0, Number(t.newPaymentAmount || 0))
          : Math.max(0, Number(t.paidAmount || 0) - Number(t.previousBalanceUsed || 0));
      cashInfoByTx[id] = { cash: round2(fallbackCash), count: 0, latestMode: t.paymentMode };
    }
  }

  const ledger = computeMemberLedger(txs, cashInfoByTx);

  const bulkOps = [];
  for (let i = 0; i < txs.length; i++) {
    const orig = txs[i];
    const next = ledger.updates[i];
    const changed =
      round2(orig.previousBalanceUsed || 0) !== next.previousBalanceUsed ||
      round2(orig.newPaymentAmount || 0) !== next.newPaymentAmount ||
      round2(orig.settledByLater || 0) !== next.settledByLater ||
      round2(orig.appliedToPriorDues || 0) !== next.appliedToPriorDues ||
      round2(orig.remainingAmount || 0) !== next.remainingAmount ||
      round2(orig.extraAmount || 0) !== next.extraAmount ||
      round2(orig.paidAmount || 0) !== next.paidAmount ||
      round2(orig.resultingBalance || 0) !== next.resultingBalance ||
      orig.paymentStatus !== next.paymentStatus ||
      (next.paymentMode && orig.paymentMode !== next.paymentMode);

    if (changed) {
      const $set = {
        previousBalanceUsed: next.previousBalanceUsed,
        newPaymentAmount: next.newPaymentAmount,
        settledByLater: next.settledByLater,
        appliedToPriorDues: next.appliedToPriorDues,
        remainingAmount: next.remainingAmount,
        extraAmount: next.extraAmount,
        paidAmount: next.paidAmount,
        resultingBalance: next.resultingBalance,
        paymentStatus: next.paymentStatus,
      };
      if (next.paymentMode) $set.paymentMode = next.paymentMode;
      bulkOps.push({
        updateOne: {
          filter: { _id: orig._id },
          update: { $set },
        },
      });
    }
  }

  if (bulkOps.length > 0) {
    await CafeteriaTransaction.bulkWrite(bulkOps);
  }

  return ledger;
};

export const recalculateMemberLedger = async (memberId) => {
  return withMemberLock(memberId, () => recalculateMemberLedgerUnlocked(memberId));
};
