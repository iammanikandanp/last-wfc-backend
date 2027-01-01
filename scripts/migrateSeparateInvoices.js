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
    const [payments, members, counters] = await Promise.all([
      RegPayment.find().lean(),
      Registration.find({}, "membershipMode name").lean(),
      Counter.find().lean(),
    ]);

    const plan = buildSeparateInvoicePlan({ payments, members, counters });
    const previewChanged = forceRenumber
      ? plan.mappings.filter((m) => m.changed)
      : plan.changedMappings;

    console.log(
      `Summary: total=${plan.total}, Offline=${plan.offlineCount}, Online=${plan.onlineCount}, changesNeeded=${previewChanged.length}, alreadyMigrated=${plan.alreadyMigrated}`
    );
    console.log("Existing counters:", counters);
    console.log(
      "Target counters:",
      {
        invoiceNo_offline: forceRenumber ? plan.offlineCount : plan.targetOfflineSeq,
        invoiceNo_online: forceRenumber ? plan.onlineCount : plan.targetOnlineSeq,
      }
    );
    console.log(
      "Sample preview (first 5):",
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
    `Migration ${result.applied ? "complete" : "skipped (already up-to-date)"}! Backup ID: ${result.backupId || "none"}, Counters: Offline=${result.targetOfflineSeq}, Online=${result.targetOnlineSeq}`
  );
  if (result.backupPath) console.log(`Disk backup written to ${result.backupPath}`);
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
