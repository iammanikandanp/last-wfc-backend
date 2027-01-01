import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";
import { RegPayment } from "../models/RegPayment.js";
import { Registration } from "../models/registration.js";
import { Counter } from "../models/Counter.js";
import { Income } from "../models/Income.js";

/**
 * WFC started sequential invoice numbering from August 1, 2026 (matching the original
 * production invoice reset). Legacy RegPayment records created before this epoch must
 * NOT be included in the sequential OFF- / ONL- invoice series or inflate the counters.
 */
export const INVOICE_SEQUENCE_EPOCH = new Date("2026-08-01T00:00:00.000Z");
// December 1, 2026 00:00:00 IST (UTC+05:30)
export const DEC1_OFFLINE_CUTOFF = new Date("2026-11-30T18:30:00.000Z");
export const DEC1_EXPECTED_START_SEQ = 80;
export const INVOICE_EPOCH_MARKER_ID = "invoice_migration_v2_epoch_done";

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

const isPrefixedInvoice = (invoiceNo) =>
  /^(OFF|ONL)-\d+$/i.test(String(invoiceNo || "").trim());

const isPostEpochPayment = (payment) => {
  if (!payment?.createdAt) return true;
  return new Date(payment.createdAt).getTime() >= INVOICE_SEQUENCE_EPOCH.getTime();
};

/**
 * Builds an earliest-known pre-migration lookup map from saved backup snapshots
 * so pre-epoch records overwritten with OFF-/ONL- by v1 can be restored to their exact original invoiceNo & pdfUrl.
 */
export const extractLegacyRestoreMap = (backups = []) => {
  const sortedBackups = [...backups].sort(
    (a, b) => new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime()
  );
  const restoreMap = new Map();

  for (const b of sortedBackups) {
    for (const m of b.mappings || []) {
      const pid = String(m.paymentId || "");
      const oldInv = String(m.oldInvoiceNo || "").trim();
      if (!pid || restoreMap.has(pid)) continue;
      if (oldInv && !isPrefixedInvoice(oldInv) && !oldInv.startsWith("__TMP_MIG_")) {
        restoreMap.set(pid, {
          invoiceNo: oldInv,
          pdfUrl: m.oldPdfUrl || "",
        });
      }
    }
  }
  return restoreMap;
};

/**
 * Computes a deterministic, epoch-aware invoice separation & repair plan for Offline & Online RegPayments.
 * - Pre-epoch (< 2026-08-01) records that were mistakenly assigned OFF-/ONL- numbers are restored
 *   from backup (preserving amounts, dates, member details, and transaction history).
 * - Post-epoch (>= 2026-08-01) records are separated chronologically into continuous OFF-001.. and ONL-001.. sequences.
 * - Once v2 epoch migration is marked complete and all post-epoch records match their mode prefix,
 *   future startups preserve existing OFF-/ONL- numbers (respecting legitimate deletion gaps).
 */
export const buildSeparateInvoicePlan = ({
  payments = [],
  members = [],
  counters = [],
  backups = [],
} = {}) => {
  const memberModeMap = new Map(
    members.map((m) => [String(m._id), normalizeInvoiceMode(m.membershipMode)])
  );
  const legacyRestoreMap = extractLegacyRestoreMap(backups);

  const counterMap = new Map(counters.map((c) => [c.id, Number(c.seq) || 0]));
  const hasOfflineCounter = counterMap.has("invoiceNo_offline");
  const hasOnlineCounter = counterMap.has("invoiceNo_online");
  const hasV2EpochMarker = counterMap.has(INVOICE_EPOCH_MARKER_ID);

  const earliestBackupInvMap = new Map();
  const sortedBackups = [...backups].sort(
    (a, b) => new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime()
  );
  for (const b of sortedBackups) {
    for (const m of b.mappings || []) {
      const pid = String(m.paymentId || "");
      const oldInv = String(m.oldInvoiceNo || "").trim();
      if (pid && oldInv && !earliestBackupInvMap.has(pid)) {
        earliestBackupInvMap.set(pid, oldInv);
      }
    }
  }

  const preEpochPayments = [];
  const postEpochPayments = [];
  for (const p of payments) {
    if (isPostEpochPayment(p)) {
      postEpochPayments.push(p);
    } else {
      preEpochPayments.push(p);
    }
  }

  const sortedPostEpoch = [...postEpochPayments].sort((a, b) => {
    const timeA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const timeB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    if (timeA !== timeB) return timeA - timeB;
    const origInvA = earliestBackupInvMap.get(String(a._id)) || a.invoiceNo;
    const origInvB = earliestBackupInvMap.get(String(b._id)) || b.invoiceNo;
    const numA = extractNumericSuffix(origInvA);
    const numB = extractNumericSuffix(origInvB);
    if (numA !== numB) return numA - numB;
    return String(a._id).localeCompare(String(b._id));
  });

  const resolveMode = (payment) => {
    const key = String(payment.registrationId || "");
    if (memberModeMap.has(key)) return memberModeMap.get(key);
    return /^ONL-/i.test(String(payment.invoiceNo || "").trim()) ? "Online" : "Offline";
  };

  // Detect pre-epoch records wrongly assigned OFF-/ONL- invoice numbers (e.g. from pre-v2 run)
  const reservedInvoiceNos = new Set(
    payments.map((p) => String(p.invoiceNo || "").trim()).filter(Boolean)
  );
  const preEpochRepairs = [];
  const usedLegacyTargets = new Set();

  for (const p of preEpochPayments) {
    const curInv = String(p.invoiceNo || "").trim();
    if (!isPrefixedInvoice(curInv)) continue;

    const pid = String(p._id);
    const backedUp = legacyRestoreMap.get(pid);
    let targetInv = backedUp?.invoiceNo || `LEGACY-${pid}`;
    if (
      usedLegacyTargets.has(targetInv) ||
      (targetInv !== curInv &&
        reservedInvoiceNos.has(targetInv) &&
        !preEpochPayments.some((other) => String(other.invoiceNo || "").trim() === targetInv))
    ) {
      targetInv = `LEGACY-${pid}`;
    }
    usedLegacyTargets.add(targetInv);

    preEpochRepairs.push({
      paymentId: pid,
      memberName: p.memberName,
      registrationId: String(p.registrationId || ""),
      mode: resolveMode(p),
      createdAt: p.createdAt,
      oldInvoiceNo: curInv,
      newInvoiceNo: targetInv,
      oldPdfUrl: p.pdfUrl || "",
      newPdfUrl: backedUp ? backedUp.pdfUrl || "" : p.pdfUrl || "",
      isPreEpochRestore: true,
      changed: curInv !== targetInv,
    });
  }

  // Inspect current post-epoch prefix integrity & stats
  let allPostMatchTargetPrefix = true;
  let existingOffCount = 0;
  let existingOnlCount = 0;
  let existingOffMax = 0;
  let existingOnlMax = 0;

  for (const p of sortedPostEpoch) {
    const mode = resolveMode(p);
    const inv = String(p.invoiceNo || "").trim();
    const m = getPrefixRegex(mode).exec(inv);
    if (!m) {
      allPostMatchTargetPrefix = false;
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

  // Must renumber post-epoch records from 001 whenever:
  // 1) Pre-epoch records had occupied OFF-/ONL- slots (so post-epoch numbers were shifted up), OR
  // 2) Post-epoch records don't all have matching OFF-/ONL- prefixes, OR
  // 3) V2 epoch verification hasn't completed yet AND highest sequence exceeds actual count + 50% safety anomaly check
  //    is handled cleanly by checking preEpochRepairs / missing counters / unsplit prefixes.
  let offSeq = 0;
  let onlSeq = 0;
  const mappings = [];

  for (const p of sortedPostEpoch) {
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
      newPdfUrl: "",
      isPreEpochRestore: false,
      changed: oldInvoiceNo !== newInvoiceNo,
    });
  }

  // Check if post-epoch numbers start shifted (e.g., if pre-epoch records had already been manually cleaned
  // or v1 had pushed post-epoch numbers far above actual post-epoch count before v2 marker existed)
  const postEpochNumbersShifted =
    !hasV2EpochMarker &&
    ((offSeq > 0 && existingOffMax > offSeq && backups.length > 0) ||
      (onlSeq > 0 && existingOnlMax > onlSeq && backups.length > 0));

  const alreadyMigrated =
    preEpochRepairs.length === 0 &&
    allPostMatchTargetPrefix &&
    hasOfflineCounter &&
    hasOnlineCounter &&
    hasV2EpochMarker &&
    !postEpochNumbersShifted;

  const preservePostEpochExisting =
    preEpochRepairs.length === 0 &&
    allPostMatchTargetPrefix &&
    hasOfflineCounter &&
    hasOnlineCounter &&
    !postEpochNumbersShifted &&
    (hasV2EpochMarker || (existingOffMax <= offSeq && existingOnlMax <= onlSeq));

  const targetOfflineSeq = preservePostEpochExisting
    ? Math.max(counterMap.get("invoiceNo_offline") || 0, existingOffCount, existingOffMax)
    : offSeq;
  const targetOnlineSeq = preservePostEpochExisting
    ? Math.max(counterMap.get("invoiceNo_online") || 0, existingOnlCount, existingOnlMax)
    : onlSeq;

  const postEpochChanged = preservePostEpochExisting
    ? []
    : mappings.filter((m) => m.changed);
  const changedMappings = [...preEpochRepairs, ...postEpochChanged];

  const countersNeedUpdate =
    !hasOfflineCounter ||
    !hasOnlineCounter ||
    !hasV2EpochMarker ||
    counterMap.get("invoiceNo_offline") !== targetOfflineSeq ||
    counterMap.get("invoiceNo_online") !== targetOnlineSeq;

  const lastOfflineInvoice =
    targetOfflineSeq > 0 ? fmtInvoiceSeq("OFF-", targetOfflineSeq) : null;
  const lastOnlineInvoice =
    targetOnlineSeq > 0 ? fmtInvoiceSeq("ONL-", targetOnlineSeq) : null;

  // Verify December 1, 2026 Offline anchor (pre-Dec 1 count should be 79 so Dec 1 starts cleanly at 80)
  const offlineMappings = mappings.filter((m) => m.mode === "Offline");
  const preDec1Offline = offlineMappings.filter(
    (m) => !m.createdAt || new Date(m.createdAt).getTime() < DEC1_OFFLINE_CUTOFF.getTime()
  );
  const dec1OnwardOffline = offlineMappings.filter(
    (m) => m.createdAt && new Date(m.createdAt).getTime() >= DEC1_OFFLINE_CUTOFF.getTime()
  );
  const expectedPreDec1Count = DEC1_EXPECTED_START_SEQ - 1; // 79
  const preDec1Count = preDec1Offline.length;
  const dec1OnwardCount = dec1OnwardOffline.length;
  const firstDec1Assigned = dec1OnwardOffline[0]?.newInvoiceNo || null;
  const lastPreDec1Assigned = preDec1Offline[preDec1Offline.length - 1]?.newInvoiceNo || null;
  const dec1AnchorFits = preDec1Count === expectedPreDec1Count;
  const dec1Discrepancy = dec1AnchorFits
    ? null
    : `Expected ${expectedPreDec1Count} post-Aug-1 Offline invoices before Dec 1, 2026 so Dec 1 starts at ${fmtInvoiceSeq(
        "OFF-",
        DEC1_EXPECTED_START_SEQ
      )}, but found ${preDec1Count} post-Aug-1 pre-Dec-1 Offline records (and ${preEpochPayments.length} pre-Aug-1 legacy records). First Dec 1 invoice chronologically maps to ${
        firstDec1Assigned || fmtInvoiceSeq("OFF-", preDec1Count + 1)
      } without forcing artificial gaps.`;

  return {
    total: payments.length,
    preEpochCount: preEpochPayments.length,
    postEpochCount: postEpochPayments.length,
    preEpochRepairsCount: preEpochRepairs.length,
    offlineCount: offSeq,
    onlineCount: onlSeq,
    preDec1OfflineCount: preDec1Count,
    dec1OnwardOfflineCount: dec1OnwardCount,
    lastPreDec1OfflineInvoice: lastPreDec1Assigned,
    firstDec1OfflineInvoice: firstDec1Assigned,
    dec1AnchorFits,
    dec1Discrepancy,
    alreadyMigrated,
    preservePostEpochExisting,
    needsAction: changedMappings.length > 0 || countersNeedUpdate,
    changedMappings,
    mappings,
    preEpochRepairs,
    targetOfflineSeq,
    targetOnlineSeq,
    lastOfflineInvoice,
    lastOnlineInvoice,
    nextOfflineInvoice: fmtInvoiceSeq("OFF-", targetOfflineSeq + 1),
    nextOnlineInvoice: fmtInvoiceSeq("ONL-", targetOnlineSeq + 1),
    previousOfflineSeq: counterMap.get("invoiceNo_offline") ?? null,
    previousOnlineSeq: counterMap.get("invoiceNo_online") ?? null,
  };
};

/**
 * Applies the separate-invoice migration/repair plan with an in-DB backup (+ optional file backup)
 * and two-phase temporary unique key swap on both RegPayment and Income records.
 */
export const applySeparateInvoiceMigration = async ({
  backupDir,
  forceRenumber = false,
} = {}) => {
  const [payments, members, counters, backups] = await Promise.all([
    RegPayment.find().lean(),
    Registration.find({}, "membershipMode name").lean(),
    Counter.find().lean(),
    mongoose.connection.db.collection("invoice_migration_backups").find().toArray(),
  ]);

  const plan = buildSeparateInvoicePlan({ payments, members, counters, backups });
  const changedMappings = forceRenumber
    ? [...plan.preEpochRepairs, ...plan.mappings.filter((m) => m.changed)]
    : plan.changedMappings;
  const targetOfflineSeq = forceRenumber ? plan.offlineCount : plan.targetOfflineSeq;
  const targetOnlineSeq = forceRenumber ? plan.onlineCount : plan.targetOnlineSeq;

  const countersNeedSync =
    plan.previousOfflineSeq !== targetOfflineSeq ||
    plan.previousOnlineSeq !== targetOnlineSeq ||
    !counters.some((c) => c.id === INVOICE_EPOCH_MARKER_ID);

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
      reason:
        plan.preEpochRepairsCount > 0 || backups.length > 0
          ? "epoch_scope_offline_invoice_repair_v2"
          : "separate_online_offline_invoice_migration",
      summary: {
        total: plan.total,
        preEpochCount: plan.preEpochCount,
        postEpochCount: plan.postEpochCount,
        preEpochRepairsCount: plan.preEpochRepairsCount,
        offlineCount: plan.offlineCount,
        onlineCount: plan.onlineCount,
        changedCount: changedMappings.length,
        targetOfflineSeq,
        targetOnlineSeq,
      },
      counters,
      mappings: [...plan.preEpochRepairs, ...plan.mappings],
      linkedIncomes,
    };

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

    // Phase 1: Temporary unique placeholder keys to prevent unique index collisions
    await RegPayment.bulkWrite(
      changedMappings.map((m) => ({
        updateOne: {
          filter: { _id: new mongoose.Types.ObjectId(m.paymentId) },
          update: { $set: { invoiceNo: `__TMP_MIG_${m.paymentId}` } },
        },
      }))
    );

    // Phase 2: Write final invoiceNos (restoring legacy pre-epoch pdfUrl or clearing stale post-epoch pdfUrl)
    await RegPayment.bulkWrite(
      changedMappings.map((m) => ({
        updateOne: {
          filter: { _id: new mongoose.Types.ObjectId(m.paymentId) },
          update: {
            $set: {
              invoiceNo: m.newInvoiceNo,
              pdfUrl: m.isPreEpochRestore ? m.newPdfUrl || "" : "",
            },
          },
        },
      }))
    );

    // Phase 3: Two-phase swap on matching Income descriptions so swapped numbers never cross-match
    const incomeChanges = changedMappings.filter((m) => m.oldInvoiceNo);
    if (incomeChanges.length > 0) {
      await Income.bulkWrite(
        incomeChanges.map((m) => ({
          updateMany: {
            filter: { description: `Invoice ${m.oldInvoiceNo}` },
            update: { $set: { description: `__TMP_INC_${m.paymentId}` } },
          },
        }))
      );
      await Income.bulkWrite(
        incomeChanges.map((m) => ({
          updateMany: {
            filter: { description: `__TMP_INC_${m.paymentId}` },
            update: { $set: { description: `Invoice ${m.newInvoiceNo}` } },
          },
        }))
      );
    }
  }

  // Phase 4: Persist independent Offline & Online counters + v2 epoch marker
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
    Counter.updateOne(
      { id: INVOICE_EPOCH_MARKER_ID },
      { $set: { id: INVOICE_EPOCH_MARKER_ID, seq: 1 } },
      { upsert: true }
    ),
  ]);

  const lastOfflineInvoice =
    targetOfflineSeq > 0 ? fmtInvoiceSeq("OFF-", targetOfflineSeq) : null;
  const lastOnlineInvoice =
    targetOnlineSeq > 0 ? fmtInvoiceSeq("ONL-", targetOnlineSeq) : null;

  return {
    ...plan,
    targetOfflineSeq,
    targetOnlineSeq,
    lastOfflineInvoice,
    lastOnlineInvoice,
    nextOfflineInvoice: fmtInvoiceSeq("OFF-", targetOfflineSeq + 1),
    nextOnlineInvoice: fmtInvoiceSeq("ONL-", targetOnlineSeq + 1),
    applied: true,
    backupId,
    backupPath,
  };
};

let activeMigrationPromise = null;

/**
 * Runs idempotent epoch-aware invoice separation/repair automatically on backend startup.
 */
export const migrateSeparateInvoicesOnStartup = async () => {
  if (activeMigrationPromise) return activeMigrationPromise;

  activeMigrationPromise = (async () => {
    try {
      const result = await applySeparateInvoiceMigration();
      if (result.applied) {
        console.log(
          `[InvoiceMigration] Applied epoch-aware repair: changed=${result.changedMappings.length}, preEpochRestored=${result.preEpochRepairsCount}, OfflineCount=${result.offlineCount}, OnlineCount=${result.onlineCount}, LastOffline=${result.lastOfflineInvoice || "none"}, NextOffline=${result.nextOfflineInvoice}, LastOnline=${result.lastOnlineInvoice || "none"}, NextOnline=${result.nextOnlineInvoice}, PreDec1Offline=${result.preDec1OfflineCount}, FirstDec1Offline=${result.firstDec1OfflineInvoice || "none"}, Dec1AnchorFits=${result.dec1AnchorFits}, backupId=${result.backupId || "none"}`
        );
      } else {
        console.log(
          `[InvoiceMigration] Already separated: OfflineCount=${result.offlineCount} (seq=${result.targetOfflineSeq}, Next=${result.nextOfflineInvoice}), OnlineCount=${result.onlineCount} (seq=${result.targetOnlineSeq}, Next=${result.nextOnlineInvoice}), PreDec1Offline=${result.preDec1OfflineCount}, FirstDec1Offline=${result.firstDec1OfflineInvoice || "none"}, Dec1AnchorFits=${result.dec1AnchorFits}`
        );
      }
      if (result.dec1Discrepancy) {
        console.warn(`[InvoiceMigration] Dec 1 Alignment Note: ${result.dec1Discrepancy}`);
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
