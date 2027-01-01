import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";
import { RegPayment } from "../models/RegPayment.js";
import { Registration } from "../models/registration.js";
import { Counter } from "../models/Counter.js";
import { Income } from "../models/Income.js";

export const fmtInvoiceSeq = (prefix, seq) =>
  `${prefix}${String(seq).padStart(3, "0")}`;

export const normalizeInvoiceMode = (mode) =>
  String(mode || "").trim().toLowerCase() === "online" ? "Online" : "Offline";

const extractNumericSuffix = (invoiceNo) => {
  const match = /(\d+)$/.exec(String(invoiceNo || "").trim());
  return match ? parseInt(match[1], 10) : Number.MAX_SAFE_INTEGER;
};

const getPrefixRegex = (mode) =>
  mode === "Online" ? /^ONL-(\d+)$/i : /^OFF-(\d+)$/i;

/**
 * Computes a deterministic, chronological invoice migration plan for Offline & Online RegPayments.
 * If all existing payments already use the proper mode prefix and both persistent counters exist,
 * preserves existing invoice numbers (respecting legitimate deletion gaps) and only ensures counters
 * are at least max(count, highestExistingSeq).
 */
export const buildSeparateInvoicePlan = ({ payments = [], members = [], counters = [] }) => {
  const memberModeMap = new Map(
    members.map((m) => [String(m._id), normalizeInvoiceMode(m.membershipMode)])
  );

  const counterMap = new Map(counters.map((c) => [c.id, Number(c.seq) || 0]));
  const hasOfflineCounter = counterMap.has("invoiceNo_offline");
  const hasOnlineCounter = counterMap.has("invoiceNo_online");

  const sortedPayments = [...payments].sort((a, b) => {
    const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    if (timeA !== timeB) return timeA - timeB;
    const numA = extractNumericSuffix(a.invoiceNo);
    const numB = extractNumericSuffix(b.invoiceNo);
    if (numA !== numB) return numA - numB;
    return String(a._id).localeCompare(String(b._id));
  });

  const resolveMode = (payment) => {
    const key = String(payment.registrationId || "");
    if (memberModeMap.has(key)) return memberModeMap.get(key);
    return /^ONL-/i.test(String(payment.invoiceNo || "").trim()) ? "Online" : "Offline";
  };

  let allMatchTargetPrefix = true;
  let existingOffCount = 0;
  let existingOnlCount = 0;
  let existingOffMax = 0;
  let existingOnlMax = 0;

  for (const p of sortedPayments) {
    const mode = resolveMode(p);
    const inv = String(p.invoiceNo || "").trim();
    const m = getPrefixRegex(mode).exec(inv);
    if (!m) {
      allMatchTargetPrefix = false;
    } else {
      const seqVal = parseInt(m[1], 10);
      if (mode === "Online") {
        existingOnlCount += 1;
        if (seqVal > existingOnlMax) existingOnlMax = seqVal;
      } else {
        existingOffCount += 1;
        if (seqVal > existingOffMax) existingOffMax = seqVal;
      }
    }
  }

  let offSeq = 0;
  let onlSeq = 0;
  const mappings = [];

  for (const p of sortedPayments) {
    const mode = resolveMode(p);
    const seq = mode === "Online" ? ++onlSeq : ++offSeq;
    const newInvoiceNo = fmtInvoiceSeq(mode === "Online" ? "ONL-" : "OFF-", seq);
    const oldInvoiceNo = String(p.invoiceNo || "").trim();
    mappings.push({
      paymentId: String(p._id),
      memberName: p.memberName,
      registrationId: String(p.registrationId || ""),
      mode,
      createdAt: p.createdAt,
      oldInvoiceNo,
      newInvoiceNo,
      oldPdfUrl: p.pdfUrl || "",
      changed: oldInvoiceNo !== newInvoiceNo,
    });
  }

  const alreadyMigrated = allMatchTargetPrefix && hasOfflineCounter && hasOnlineCounter;
  const targetOfflineSeq = alreadyMigrated
    ? Math.max(counterMap.get("invoiceNo_offline") || 0, existingOffCount, existingOffMax)
    : offSeq;
  const targetOnlineSeq = alreadyMigrated
    ? Math.max(counterMap.get("invoiceNo_online") || 0, existingOnlCount, existingOnlMax)
    : onlSeq;

  const changedMappings = alreadyMigrated ? [] : mappings.filter((m) => m.changed);
  const countersNeedUpdate =
    !hasOfflineCounter ||
    !hasOnlineCounter ||
    counterMap.get("invoiceNo_offline") !== targetOfflineSeq ||
    counterMap.get("invoiceNo_online") !== targetOnlineSeq;

  return {
    total: sortedPayments.length,
    offlineCount: offSeq,
    onlineCount: onlSeq,
    alreadyMigrated,
    needsAction: changedMappings.length > 0 || countersNeedUpdate,
    changedMappings,
    mappings,
    targetOfflineSeq,
    targetOnlineSeq,
    previousOfflineSeq: counterMap.get("invoiceNo_offline") ?? null,
    previousOnlineSeq: counterMap.get("invoiceNo_online") ?? null,
  };
};

/**
 * Applies the separate-invoice migration plan with an in-DB backup (+ optional file backup)
 * and two-phase temporary unique key swap to avoid duplicate-key collisions.
 */
export const applySeparateInvoiceMigration = async ({
  backupDir,
  forceRenumber = false,
} = {}) => {
  const [payments, members, counters] = await Promise.all([
    RegPayment.find().lean(),
    Registration.find({}, "membershipMode name").lean(),
    Counter.find().lean(),
  ]);

  const plan = buildSeparateInvoicePlan({ payments, members, counters });
  const changedMappings = forceRenumber
    ? plan.mappings.filter((m) => m.changed)
    : plan.changedMappings;
  const targetOfflineSeq = forceRenumber ? plan.offlineCount : plan.targetOfflineSeq;
  const targetOnlineSeq = forceRenumber ? plan.onlineCount : plan.targetOnlineSeq;

  const countersNeedSync =
    plan.previousOfflineSeq !== targetOfflineSeq ||
    plan.previousOnlineSeq !== targetOnlineSeq;

  if (changedMappings.length === 0 && !countersNeedSync) {
    return { ...plan, applied: false, backupId: null, backupPath: null };
  }

  let backupId = null;
  let backupPath = null;

  if (changedMappings.length > 0) {
    const oldInvs = [...new Set(changedMappings.map((m) => m.oldInvoiceNo).filter(Boolean))];
    const linkedIncomes = oldInvs.length
      ? await Income.find({ description: { $in: oldInvs.map((inv) => `Invoice ${inv}`) } }).lean()
      : [];

    const backupPayload = {
      timestamp: new Date(),
      reason: "separate_online_offline_invoice_migration",
      summary: {
        total: plan.total,
        offlineCount: plan.offlineCount,
        onlineCount: plan.onlineCount,
        changedCount: changedMappings.length,
        targetOfflineSeq,
        targetOnlineSeq,
      },
      counters,
      mappings: plan.mappings,
      linkedIncomes,
    };

    // Persist backup inside MongoDB so it survives ephemeral containers (e.g. Render)
    const backupRes = await mongoose.connection.db
      .collection("invoice_migration_backups")
      .insertOne(backupPayload);
    backupId = String(backupRes.insertedId);

    if (backupDir) {
      try {
        if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
        backupPath = path.join(backupDir, `invoice_mapping_backup_${Date.now()}.json`);
        fs.writeFileSync(backupPath, JSON.stringify(backupPayload, null, 2));
      } catch (fsErr) {
        console.warn("[InvoiceMigration] Optional disk backup skipped:", fsErr.message);
      }
    }

    // Phase 1: Temporary unique placeholder keys to prevent unique index collision during swap
    await RegPayment.bulkWrite(
      changedMappings.map((m) => ({
        updateOne: {
          filter: { _id: new mongoose.Types.ObjectId(m.paymentId) },
          update: { $set: { invoiceNo: `__TMP_MIG_${m.paymentId}` } },
        },
      }))
    );

    // Phase 2: Write separated OFF-XXX / ONL-XXX invoiceNos & clear stale pdfUrl on changed rows
    await RegPayment.bulkWrite(
      changedMappings.map((m) => ({
        updateOne: {
          filter: { _id: new mongoose.Types.ObjectId(m.paymentId) },
          update: { $set: { invoiceNo: m.newInvoiceNo, pdfUrl: "" } },
        },
      }))
    );

    // Phase 3: Keep Income invoice references aligned without altering financial fields
    const incomeOps = changedMappings
      .filter((m) => m.oldInvoiceNo)
      .map((m) => ({
        updateMany: {
          filter: { description: `Invoice ${m.oldInvoiceNo}` },
          update: { $set: { description: `Invoice ${m.newInvoiceNo}` } },
        },
      }));
    if (incomeOps.length > 0) {
      await Income.bulkWrite(incomeOps);
    }
  }

  // Phase 4: Persist independent Offline & Online counters
  await Promise.all([
    Counter.updateOne(
      { id: "invoiceNo_offline" },
      { $set: { id: "invoiceNo_offline", seq: targetOfflineSeq } },
      { upsert: true }
    ),
    Counter.updateOne(
      { id: "invoiceNo_online" },
      { $set: { id: "invoiceNo_online", seq: targetOnlineSeq } },
      { upsert: true }
    ),
  ]);

  return {
    ...plan,
    targetOfflineSeq,
    targetOnlineSeq,
    applied: true,
    backupId,
    backupPath,
  };
};

let activeMigrationPromise = null;

/**
 * Runs idempotent invoice separation automatically on backend startup when unsplit
 * or mixed Online/Offline invoices or missing counters are detected.
 */
export const migrateSeparateInvoicesOnStartup = async () => {
  if (activeMigrationPromise) return activeMigrationPromise;

  activeMigrationPromise = (async () => {
    try {
      const result = await applySeparateInvoiceMigration();
      if (result.applied) {
        console.log(
          `[InvoiceMigration] Completed separate invoice migration: changed=${result.changedMappings.length}, Offline=${result.targetOfflineSeq}, Online=${result.targetOnlineSeq}, backupId=${result.backupId || "none"}`
        );
      } else {
        console.log(
          `[InvoiceMigration] Already separated: Offline=${result.targetOfflineSeq}, Online=${result.targetOnlineSeq}`
        );
      }
      return result;
    } catch (err) {
      console.error("[InvoiceMigration] Startup migration failed:", err);
      throw err;
    }
  })();

  return activeMigrationPromise;
};

/**
 * Awaited by invoice counter initialization so new payments never allocate from pre-migration state.
 */
export const waitForSeparateInvoiceMigration = async () => {
  if (activeMigrationPromise) {
    await activeMigrationPromise.catch(() => {});
  }
};
