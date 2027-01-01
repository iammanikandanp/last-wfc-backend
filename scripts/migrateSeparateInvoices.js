import dotenv from "dotenv";
import path from "node:path";
import mongoose from "mongoose";
import connectDb from "../database/db.js";
import { RegPayment } from "../models/RegPayment.js";
import { Registration } from "../models/registration.js";
import { Counter } from "../models/Counter.js";
import {
  buildSeparateInvoicePlan,
  applySeparateInvoiceMigration,
} from "../utils/migrateSeparateInvoices.js";

dotenv.config();

const applyChanges = process.argv.includes("--apply");
const forceRenumber = process.argv.includes("--force-renumber");

async function main() {
  await connectDb();
  console.log(`Connected. Mode: ${applyChanges ? "APPLY" : "DRY-RUN"}`);

  if (!applyChanges) {
    const [payments, members, counters, backups] = await Promise.all([
      RegPayment.find().lean(),
      Registration.find({}, "membershipMode name").lean(),
      Counter.find().lean(),
      mongoose.connection.db.collection("invoice_migration_backups").find().toArray(),
    ]);

    const plan = buildSeparateInvoicePlan({ payments, members, counters, backups });
    const previewChanged = forceRenumber
      ? [...plan.preEpochRepairs, ...plan.mappings.filter((m) => m.changed)]
      : plan.changedMappings;

    console.log(
      `Summary: total=${plan.total}, preEpochLegacy=${plan.preEpochCount}, postEpoch=${plan.postEpochCount}, Offline=${plan.offlineCount}, Online=${plan.onlineCount}, preEpochRestores=${plan.preEpochRepairsCount}, changesNeeded=${previewChanged.length}, alreadyMigrated=${plan.alreadyMigrated}`
    );
    console.log("Verified Sequence Projections:", {
      offlineCount: plan.offlineCount,
      onlineCount: plan.onlineCount,
      preDec1OfflineCount: plan.preDec1OfflineCount,
      dec1OnwardOfflineCount: plan.dec1OnwardOfflineCount,
      lastPreDec1Offline: plan.lastPreDec1OfflineInvoice || "none",
      firstDec1Offline: plan.firstDec1OfflineInvoice || "none",
      dec1AnchorFits: plan.dec1AnchorFits,
      lastValidOffline: plan.lastOfflineInvoice || "none",
      nextOffline: plan.nextOfflineInvoice,
      lastValidOnline: plan.lastOnlineInvoice || "none",
      nextOnline: plan.nextOnlineInvoice,
    });
    if (plan.dec1Discrepancy) {
      console.warn("Dec 1 Discrepancy:", plan.dec1Discrepancy);
    }
    console.log("Existing counters:", counters);
    if (plan.preEpochRepairsCount > 0) {
      console.log(
        "Pre-epoch restore sample (first 5):",
        plan.preEpochRepairs.slice(0, 5).map(({ oldInvoiceNo, newInvoiceNo, createdAt, memberName }) => ({
          memberName,
          createdAt,
          oldInvoiceNo,
          newInvoiceNo,
        }))
      );
    }
    console.log(
      "Post-epoch sample preview (first 5):",
      plan.mappings.slice(0, 5).map(({ oldInvoiceNo, newInvoiceNo, mode, memberName }) => ({
        memberName,
        mode,
        oldInvoiceNo,
        newInvoiceNo,
      }))
    );
    if (plan.onlineCount > 0) {
      console.log(
        "Online sample:",
        plan.mappings
          .filter((m) => m.mode === "Online")
          .slice(0, 10)
          .map(({ oldInvoiceNo, newInvoiceNo, memberName }) => ({
            memberName,
            oldInvoiceNo,
            newInvoiceNo,
          }))
      );
    }
    console.log("Dry-run finished. Pass --apply to persist changes.");
    await mongoose.disconnect();
    return;
  }

  const backupDir = process.env.BACKUP_DIR || path.resolve("../.tmp_invoice_backup");
  const result = await applySeparateInvoiceMigration({ backupDir, forceRenumber });

  console.log(
    `Migration ${result.applied ? "complete" : "skipped (already up-to-date)"}! Backup ID: ${result.backupId || "none"}`
  );
  console.log("Final Counters & Verification:", {
    offlineCount: result.offlineCount,
    onlineCount: result.onlineCount,
    offlineSeq: result.targetOfflineSeq,
    onlineSeq: result.targetOnlineSeq,
    preDec1OfflineCount: result.preDec1OfflineCount,
    dec1OnwardOfflineCount: result.dec1OnwardOfflineCount,
    lastPreDec1Offline: result.lastPreDec1OfflineInvoice || "none",
    firstDec1Offline: result.firstDec1OfflineInvoice || "none",
    dec1AnchorFits: result.dec1AnchorFits,
    lastValidOffline: result.lastOfflineInvoice || "none",
    nextOffline: result.nextOfflineInvoice,
    lastValidOnline: result.lastOnlineInvoice || "none",
    nextOnline: result.nextOnlineInvoice,
  });
  if (result.dec1Discrepancy) {
    console.warn("Dec 1 Discrepancy:", result.dec1Discrepancy);
  }
  if (result.backupPath) console.log(`Disk backup written to ${result.backupPath}`);
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
