import jwt from "jsonwebtoken";
import { Counter } from "../models/Counter.js";
import { RegPayment } from "../models/RegPayment.js";
import { Invoice } from "../models/Invoice.js";
import { Payment } from "../models/Payment.js";
import {
  waitForSeparateInvoiceMigration,
  INVOICE_SEQUENCE_EPOCH,
} from "./migrateSeparateInvoices.js";

export const generateToken = (id) => {
  return jwt.sign({ id }, process.env.JWT_SECRET || "your-secret-key", {
    expiresIn: "5h",
  });
};

// Calculate BMI
export const calculateBMI = (weight, height) => {
  // weight in kg, height in cm
  const heightInMeters = height / 100;
  return parseFloat((weight / (heightInMeters * heightInMeters)).toFixed(1));
};

// Get fitness category based on BMI
export const getFitnessCategory = (bmi) => {
  if (bmi < 18.5) return "Underweight";
  if (bmi < 25) return "Normal";
  if (bmi < 30) return "Overweight";
  return "Obese";
};

// Calculate waist-hip ratio
export const calculateWaistHipRatio = (waist, hip) => {
  return parseFloat((waist / hip).toFixed(2));
};

const counterInitPromises = new Map();

const normalizeInvoiceMode = (mode) =>
  String(mode || "").trim().toLowerCase() === "online" ? "Online" : "Offline";

/**
 * Ensures the persistent MongoDB Counter document exists for the given mode ('Online' | 'Offline').
 * Uses an in-process promise lock + atomic $setOnInsert so restarts and concurrent requests are safe.
 */
const ensureInvoiceCounterInitialized = async (targetMode) => {
  await waitForSeparateInvoiceMigration();

  const mode = normalizeInvoiceMode(targetMode);
  const counterId = mode === "Online" ? "invoiceNo_online" : "invoiceNo_offline";
  const prefix = mode === "Online" ? "ONL-" : "OFF-";

  if (!counterInitPromises.has(counterId)) {
    counterInitPromises.set(
      counterId,
      (async () => {
        const existingCounter = await Counter.findOne({ id: counterId }).lean();
        if (existingCounter) return;

        // Calculate actual existing post-epoch invoice count and highest invoice number for this mode
        const prefixRegex = new RegExp(`^${prefix}(\\d+)$`, "i");
        const regPayments = await RegPayment.find(
          { createdAt: { $gte: INVOICE_SEQUENCE_EPOCH } },
          "invoiceNo"
        ).lean();
        let maxSeq = 0;
        let matchingCount = 0;
        for (const p of regPayments) {
          const m = prefixRegex.exec(String(p.invoiceNo || "").trim());
          if (m) {
            matchingCount += 1;
            const num = parseInt(m[1], 10);
            if (num > maxSeq) maxSeq = num;
          }
        }
        const initialSeq = Math.max(maxSeq, matchingCount);

        await Counter.updateOne(
          { id: counterId },
          { $setOnInsert: { id: counterId, seq: initialSeq } },
          { upsert: true }
        );
      })().catch((err) => {
        counterInitPromises.delete(counterId);
        throw err;
      })
    );
  }

  await counterInitPromises.get(counterId);
  return { counterId, prefix };
};

// Generate sequential mode-specific invoice number (OFF-001... / ONL-001...)
export const getNextInvoiceNumber = async (membershipMode = "Offline") => {
  const { counterId, prefix } = await ensureInvoiceCounterInitialized(membershipMode);

  const updated = await Counter.findOneAndUpdate(
    { id: counterId },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  );

  return `${prefix}${String(updated.seq).padStart(3, "0")}`;
};

// Format date
export const formatDate = (date) => {
  return new Date(date).toLocaleDateString("en-IN", {
    year: "numeric",
    month: "long",
    day: "numeric",
  });
};

// Parses a date into local Date object (year, month, day at 00:00:00 local time)
export const parseLocalDate = (d) => {
  if (!d) return null;
  if (typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d)) {
    const [y, m, day] = d.split("-").map(Number);
    return new Date(y, m - 1, day);
  }
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return null;
  return new Date(dt.getFullYear(), dt.getMonth(), dt.getDate());
};

// Formats date into local 'YYYY-MM-DD'
export const toLocalDateStr = (dt) => {
  if (!dt) return "";
  const d = dt instanceof Date ? dt : new Date(dt);
  if (isNaN(d.getTime())) return "";
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
};

// Adds calendar months with proper month-end clamping and leap-year handling
export const addCalendarMonths = (dateInput, months) => {
  const d = parseLocalDate(dateInput);
  if (!d || isNaN(d.getTime())) return "";
  const numMonths = Number(months);
  if (isNaN(numMonths) || numMonths <= 0) return toLocalDateStr(d);

  const startDay = d.getDate();
  const startMonth = d.getMonth();
  const startYear = d.getFullYear();

  const totalMonths = startMonth + numMonths;
  const targetYear = startYear + Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;

  const daysInTargetMonth = new Date(targetYear, targetMonth + 1, 0).getDate();
  const targetDay = Math.min(startDay, daysInTargetMonth);

  return toLocalDateStr(new Date(targetYear, targetMonth, targetDay));
};

// Returns day immediately after the date as 'YYYY-MM-DD'
export const getDayAfter = (dateInput) => {
  const d = parseLocalDate(dateInput);
  if (!d || isNaN(d.getTime())) return "";
  d.setDate(d.getDate() + 1);
  return toLocalDateStr(d);
};

// Returns difference in whole calendar days
export const getCalendarDiffDays = (endDate, referenceDate = new Date()) => {
  if (!endDate) return null;
  const end = parseLocalDate(endDate);
  const ref = parseLocalDate(toLocalDateStr(referenceDate));
  if (!end || !ref || isNaN(end.getTime()) || isNaN(ref.getTime())) return null;
  return Math.round((end.getTime() - ref.getTime()) / (1000 * 60 * 60 * 24));
};

// Calculates suggested next package start date based on existing membership
export const getSuggestedStartDate = (memberEndDate, memberStatus, referenceDate = new Date(), member = null) => {
  const todayStr = toLocalDateStr(referenceDate);
  const today = parseLocalDate(todayStr);

  if (member?.isOnHold || memberStatus === 'hold') {
    return {
      startDate: todayStr,
      hasActiveMembership: false,
      isOnHold: true,
      remainingDays: member?.frozenRemainingDays || 0,
      existingEndDate: memberEndDate ? toLocalDateStr(memberEndDate) : null,
    };
  }

  if (!memberEndDate || memberStatus === 'blocked') {
    return {
      startDate: todayStr,
      hasActiveMembership: false,
      remainingDays: 0,
      existingEndDate: memberEndDate ? toLocalDateStr(memberEndDate) : null,
    };
  }

  const end = parseLocalDate(memberEndDate);
  if (!end || isNaN(end.getTime())) {
    return {
      startDate: todayStr,
      hasActiveMembership: false,
      remainingDays: 0,
      existingEndDate: null,
    };
  }

  const diffDays = Math.round((end.getTime() - today.getTime()) / (1000 * 60 * 60 * 24));

  if (diffDays >= 0) {
    return {
      startDate: getDayAfter(end),
      hasActiveMembership: true,
      remainingDays: diffDays,
      existingEndDate: toLocalDateStr(end),
    };
  }

  return {
    startDate: todayStr,
    hasActiveMembership: false,
    remainingDays: 0,
    existingEndDate: toLocalDateStr(end),
  };
};

// Check if membership is expiring soon (within 7 days)
export const isExpiringsoon = (expiryDate, member = null) => {
  if (member?.isOnHold || member?.status === 'hold') return false;
  const diffDays = getCalendarDiffDays(expiryDate);
  return diffDays !== null && diffDays >= 0 && diffDays <= 7;
};

// Check if membership is overdue
export const isOverdue = (expiryDate, member = null) => {
  if (member?.isOnHold || member?.status === 'hold') return false;
  const diffDays = getCalendarDiffDays(expiryDate);
  return diffDays !== null && diffDays < 0;
};

// Compute membership status from start/end dates
export const computeMembershipStatus = (startDate, endDate, member = null) => {
  if (typeof endDate === 'object' && endDate !== null && !(endDate instanceof Date) && member === null && (endDate.isOnHold !== undefined || endDate.status !== undefined || endDate._id !== undefined)) {
    member = endDate;
    endDate = startDate;
  }
  if (member?.isOnHold || member?.status === 'hold') return "hold";
  if (!startDate && !endDate) return "new";
  if (!endDate) return "new";
  const diffDays = getCalendarDiffDays(endDate);
  if (diffDays === null) return "new";
  if (diffDays < 0) return "expired";
  if (diffDays <= 7) return "expiring";
  return "active";
};

export const parseMonthDuration = (planName) => {
  const planDurations = {
    "Guest Plan": 1,
    "Basic Plan": 30,
    "Standard Plan": 90,
    "Premium Plan": 180,
  };
  return planDurations[planName] || 0;
};

// Calculates effective membership duration from start and end dates
export const calculateDurationFromDates = (startDateInput, endDateInput) => {
  const start = parseLocalDate(startDateInput);
  const end = parseLocalDate(endDateInput);
  if (!start || !end || isNaN(start.getTime()) || isNaN(end.getTime()) || end <= start) {
    return {
      months: 0,
      days: 0,
      durationStr: "0 Months",
      durationNumber: 0,
    };
  }

  const startStr = toLocalDateStr(start);
  const endStr = toLocalDateStr(end);

  const diffMs = end.getTime() - start.getTime();
  const diffDays = Math.round(diffMs / (1000 * 60 * 60 * 24));

  // 1. Check exact calendar months match using addCalendarMonths
  const rawMonths = (end.getFullYear() - start.getFullYear()) * 12 + (end.getMonth() - start.getMonth());
  let matchedMonths = null;

  for (let m = Math.max(1, rawMonths - 1); m <= rawMonths + 2; m++) {
    if (addCalendarMonths(startStr, m) === endStr) {
      matchedMonths = m;
      break;
    }
  }

  // 2. If not exact day match, check within 1 day (e.g. month-end variations or leap years)
  if (matchedMonths === null) {
    for (let m = Math.max(1, rawMonths - 1); m <= rawMonths + 2; m++) {
      const targetStr = addCalendarMonths(startStr, m);
      const target = parseLocalDate(targetStr);
      if (target) {
        const dDiff = Math.abs(Math.round((end.getTime() - target.getTime()) / (1000 * 60 * 60 * 24)));
        if (dDiff <= 1) {
          matchedMonths = m;
          break;
        }
      }
    }
  }

  // 3. Approximate based on average calendar month length (30.4375)
  if (matchedMonths === null && diffDays >= 25) {
    const approx = Math.round(diffDays / 30.4375);
    if (approx >= 1 && Math.abs(diffDays - Math.round(approx * 30.4375)) <= 3) {
      matchedMonths = approx;
    }
  }

  if (matchedMonths !== null && matchedMonths > 0) {
    return {
      months: matchedMonths,
      days: diffDays,
      durationStr: `${matchedMonths} Month${matchedMonths !== 1 ? "s" : ""}`,
      durationNumber: matchedMonths,
    };
  }

  return {
    months: 0,
    days: diffDays,
    durationStr: `${diffDays} Day${diffDays !== 1 ? "s" : ""}`,
    durationNumber: Math.max(1, Math.round(diffDays / 30)),
  };
};

// Automatically adjusts package name when duration changes
export const recalculatePackageName = (existingPackage, newMonths, newDurationStr) => {
  const pkg = (existingPackage || "").trim();
  if (!pkg) return newDurationStr;

  // If the package contains a pattern like "4 Months", "4 Month", "4months", "3 months", etc.
  if (/\b\d+\s*months?\b/i.test(pkg)) {
    return pkg.replace(/\b\d+\s*months?\b/i, newDurationStr);
  }

  // If the package is just a number e.g. "4"
  if (/^\d+$/.test(pkg)) {
    return newDurationStr;
  }

  // If it was a preset package label whose duration was changed:
  const presetMonths = {
    basic: 1,
    standard: 3,
    premium: 6,
    offer: 12,
  };
  const lower = pkg.toLowerCase();
  if (presetMonths[lower] !== undefined) {
    if (newMonths === 1) return "Basic";
    if (newMonths === 3) return "Standard";
    if (newMonths === 6) return "Premium";
    if (newMonths === 12) return "Offer";
    return `${pkg} (${newDurationStr})`;
  }

  return pkg;
};

/**
 * Parses Date of Birth strings ('YYYY-MM-DD', 'DD/MM/YYYY', or ISO string) into calendar { year, month, day }.
 * Returns null if empty or not a real calendar date.
 */
export const parseDobParts = (dobInput) => {
  if (!dobInput) return null;
  const raw = String(dobInput).trim();
  if (!raw) return null;

  let year, month, day;
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) {
    const [y, m, d] = raw.slice(0, 10).split("-").map(Number);
    year = y; month = m; day = d;
  } else if (/^\d{1,2}\/\d{1,2}\/\d{4}$/.test(raw)) {
    const [d, m, y] = raw.split("/").map(Number);
    year = y; month = m; day = d;
  } else {
    const parsed = new Date(raw);
    if (Number.isNaN(parsed.getTime())) return null;
    year = parsed.getFullYear();
    month = parsed.getMonth() + 1;
    day = parsed.getDate();
  }

  if (!year || !month || !day || year < 1900 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  const check = new Date(year, month - 1, day);
  if (check.getFullYear() !== year || check.getMonth() !== month - 1 || check.getDate() !== day) {
    return null;
  }
  return { year, month, day };
};

export const isFutureDob = (dobInput, referenceDate = new Date()) => {
  const parts = parseDobParts(dobInput);
  if (!parts) return false;
  const refYear = referenceDate.getFullYear();
  const refMonth = referenceDate.getMonth() + 1;
  const refDay = referenceDate.getDate();
  if (parts.year > refYear) return true;
  if (parts.year === refYear && parts.month > refMonth) return true;
  if (parts.year === refYear && parts.month === refMonth && parts.day > refDay) return true;
  return false;
};

export const calculateAgeFromDOB = (dobInput, referenceDate = new Date()) => {
  const parts = parseDobParts(dobInput);
  if (!parts || isFutureDob(dobInput, referenceDate)) return null;
  const refYear = referenceDate.getFullYear();
  const refMonth = referenceDate.getMonth() + 1;
  const refDay = referenceDate.getDate();
  let age = refYear - parts.year;
  if (refMonth < parts.month || (refMonth === parts.month && refDay < parts.day)) {
    age -= 1;
  }
  return age >= 0 ? age : null;
};

export const applyDynamicAge = (memberDoc, referenceDate = new Date()) => {
  if (!memberDoc) return memberDoc;
  const obj = typeof memberDoc.toObject === "function" ? memberDoc.toObject() : { ...memberDoc };
  if (obj.dateOfBirth) {
    const dynamicAge = calculateAgeFromDOB(obj.dateOfBirth, referenceDate);
    if (dynamicAge !== null) {
      obj.age = dynamicAge;
    }
  }
  return obj;
};
