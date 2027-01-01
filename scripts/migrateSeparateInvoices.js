import dotenv from "dotenv";
import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";
import connectDb from "../database/db.js";
import { RegPayment } from "../models/RegPayment.js";
import { Registration } from "../models/registration.js";
import { Counter } from "../models/Counter.js";
import { Income } from "../models/Income.js";

dotenv.config();

const applyChanges = process.argv.includes("--apply");

const fmtSeq = (prefix, seq) => `${prefix}${String(seq).padStart(3, "0")}`;

async function main() {
  await connectDb();
  console.log(`Connected. Mode: ${applyChanges ? "APPLY" : "DRY-RUN"}`);

  const [payments, members, counters] = await Promise.all([
    RegPayment.find().sort({ createdAt: 1, _id: 1 }).lean(),
    Registration.find({}, "membershipMode name").lean(),
    Counter.find().lean(),
  ]);

  const memberModeMap = new Map(
    members.map((m) => [String(m._id), m.membershipMode === "Online" ? "Online" : "Offline"])
  );

  let offSeq = 0;
  let onlSeq = 0;
  const mappings = [];

  for (const p of payments) {
    const mode = memberModeMap.get(String(p.registrationId)) || "Offline";
    const newInvoiceNo =
      mode === "Online" ? fmtSeq("ONL-", ++onlSeq) : fmtSeq("OFF-", ++offSeq);
    mappings.push({
      paymentId: String(p._id),
      memberName: p.memberName,
      registrationId: String(p.registrationId),
      mode,
      createdAt: p.createdAt,
      oldInvoiceNo: p.invoiceNo || "",
      newInvoiceNo,
      oldPdfUrl: p.pdfUrl || "",
      changed: p.invoiceNo !== newInvoiceNo,
    });
  }

  const changedMappings = mappings.filter((m) => m.changed);
  console.log(
    `Summary: total=${payments.length}, Offline=${offSeq}, Online=${onlSeq}, changesNeeded=${changedMappings.length}`
  );
  console.log("Existing counters:", counters);

  if (!applyChanges) {
    console.log("Sample preview (first 5):", mappings.slice(0, 5).map(({ oldInvoiceNo, newInvoiceNo, mode, memberName }) => ({ memberName, mode, oldInvoiceNo, newInvoiceNo })));
    if (onlSeq > 0) {
      console.log("Online sample:", mappings.filter((m) => m.mode === "Online").slice(0, 5).map(({ oldInvoiceNo, newInvoiceNo, memberName }) => ({ memberName, oldInvoiceNo, newInvoiceNo })));
    }
    console.log("Dry-run finished. Pass --apply to persist changes.");
    await mongoose.disconnect();
    return;
  }

  // Backup existing invoice mappings & counters before modifying DB
  const backupDir = process.env.BACKUP_DIR || path.resolve("../.tmp_invoice_backup");
  if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
  const backupPath = path.join(backupDir, `invoice_mapping_backup_${Date.now()}.json`);
  const oldInvs = [...new Set(changedMappings.map((m) => m.oldInvoiceNo).filter(Boolean))];
  const linkedIncomes = oldInvs.length
    ? await Income.find({ description: { $in: oldInvs.map((inv) => `Invoice ${inv}`) } }).lean()
    : [];

  fs.writeFileSync(
    backupPath,
    JSON.stringify({ timestamp: new Date().toISOString(), counters, mappings, linkedIncomes }, null, 2)
  );
  console.log(`Backup written to ${backupPath}`);

  if (changedMappings.length > 0) {
    // Phase 1: Assign temporary unique placeholder invoiceNos to avoid collisions during in-place renumbering
    await RegPayment.bulkWrite(
      changedMappings.map((m) => ({
        updateOne: {
          filter: { _id: new mongoose.Types.ObjectId(m.paymentId) },
          update: { $set: { invoiceNo: `__TMP_MIG_${m.paymentId}` } },
        },
      }))
    );

    // Phase 2: Assign final OFF-XXX / ONL-XXX invoiceNos and clear cached pdfUrl so new PDFs render updated invoice numbers
    await RegPayment.bulkWrite(
      changedMappings.map((m) => ({
        updateOne: {
          filter: { _id: new mongoose.Types.ObjectId(m.paymentId) },
          update: { $set: { invoiceNo: m.newInvoiceNo, pdfUrl: "" } },
        },
      }))
    );

    // Phase 3: Update matching Income descriptions
    const incomeOps = [];
    for (const m of changedMappings) {
      if (m.oldInvoiceNo) {
        incomeOps.push({
          updateMany: {
            filter: { description: `Invoice ${m.oldInvoiceNo}` },
            update: { $set: { description: `Invoice ${m.newInvoiceNo}` } },
          },
        });
      }
    }
    if (incomeOps.length > 0) {
      await Income.bulkWrite(incomeOps);
    }
  }

  // Phase 4: Persist independent Offline & Online counters
  await Counter.updateOne(
    { id: "invoiceNo_offline" },
    { $set: { id: "invoiceNo_offline", seq: offSeq } },
    { upsert: true }
  );
  await Counter.updateOne(
    { id: "invoiceNo_online" },
    { $set: { id: "invoiceNo_online", seq: onlSeq } },
    { upsert: true }
  );

  console.log(`Migration complete! Counters set: Offline=${offSeq}, Online=${onlSeq}`);
  await mongoose.disconnect();
}

main().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
