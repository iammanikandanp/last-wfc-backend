import dotenv from "dotenv";
import dns from "dns";
import mongoose from "mongoose";
import fs from "fs";
import path from "path";
import { CafeteriaTransaction } from "../models/CafeteriaTransaction.js";
import { CafeteriaPayment } from "../models/CafeteriaPayment.js";
import { CafeteriaDailyRevenue } from "../models/CafeteriaDailyRevenue.js";
import { computeMemberLedger, recalculateMemberLedger, getLocalDateString, round2 } from "../utils/cafeteriaLedger.js";
import { processDailyCafeteriaRevenue } from "../cron/cafeteriaRevenueJob.js";

dotenv.config();
dns.setServers(["8.8.8.8", "1.1.1.1"]);

const applyChanges = process.argv.includes("--apply");

async function main() {
  await mongoose.connect(process.env.DB);
  console.log(`Connected to DB. Mode: ${applyChanges ? "APPLY" : "DRY-RUN"}`);

  const txs = await CafeteriaTransaction.find({ transactionType: { $ne: "admin" } })
    .sort({ transactionDate: 1, createdAt: 1, _id: 1 })
    .lean();
  const payments = await CafeteriaPayment.find().lean();

  const payByTx = {};
  for (const p of payments) {
    const id = String(p.transactionId);
    if (!payByTx[id]) payByTx[id] = { cash: 0, latestMode: p.mode };
    payByTx[id].cash = round2(payByTx[id].cash + (p.amount || 0));
    payByTx[id].latestMode = p.mode || payByTx[id].latestMode;
  }

  const memberIds = [...new Set(txs.map((t) => (t.member ? String(t.member) : null)).filter(Boolean))];
  console.log(`Found ${txs.length} member transactions across ${memberIds.length} members.`);

  let diffCount = 0;
  for (const mId of memberIds) {
    const mTxs = txs.filter((t) => String(t.member) === mId);
    const name = mTxs[0]?.memberName || mId;
    const oldBal = round2(mTxs.reduce((s, t) => s + (t.paidAmount || 0) - (t.previousBalanceUsed || 0) - (t.totalAmount || 0), 0));
    const oldTxPending = round2(mTxs.reduce((s, t) => s + Math.max(0, (t.totalAmount || 0) - (t.paidAmount || 0)), 0));
    const ledger = computeMemberLedger(mTxs, payByTx);

    const changedRows = [];
    mTxs.forEach((orig, idx) => {
      const next = ledger.updates[idx];
      if (
        round2(orig.paidAmount || 0) !== next.paidAmount ||
        round2(orig.previousBalanceUsed || 0) !== next.previousBalanceUsed ||
        round2(orig.remainingAmount || 0) !== next.remainingAmount ||
        round2(orig.extraAmount || 0) !== next.extraAmount ||
        orig.paymentStatus !== next.paymentStatus
      ) {
        changedRows.push({
          id: String(orig._id).slice(-6),
          tot: orig.totalAmount,
          before: { paid: orig.paidAmount, prevUsed: orig.previousBalanceUsed || 0, extra: orig.extraAmount || 0, st: orig.paymentStatus },
          after: { paid: next.paidAmount, prevUsed: next.previousBalanceUsed, rem: next.remainingAmount, extra: next.extraAmount, st: next.paymentStatus },
        });
      }
    });

    if (changedRows.length > 0 || Math.abs(oldBal - ledger.balance) > 0.01) {
      diffCount++;
      console.log(`\nMember: ${name} (${mId})`);
      console.log(`  Net Balance: old=${oldBal}, true=${ledger.balance} | Old sum(tx remaining)=${oldTxPending}, True pending=${ledger.totalPending}`);
      changedRows.forEach((r) => console.log(`   tx ${r.id} (tot ${r.tot}):`, JSON.stringify(r.before), "->", JSON.stringify(r.after)));
    }
  }

  // Check CafeteriaDailyRevenue vs CafeteriaPayment per payment date
  const dailyPayMap = {};
  for (const p of payments) {
    const day = getLocalDateString(p.date);
    dailyPayMap[day] = round2((dailyPayMap[day] || 0) + (p.amount || 0));
  }
  const existingRevs = await CafeteriaDailyRevenue.find().lean();
  const revDatesToSync = [];
  console.log("\nDaily Revenue Check (dates with CafeteriaPayment records):");
  for (const [day, amt] of Object.entries(dailyPayMap).sort()) {
    const rev = existingRevs.find((r) => r.businessDate === day);
    const revAmt = rev ? rev.totalCollectedAmount : null;
    console.log(`  ${day}: Payments=₹${amt}, Recorded DailyRevenue=${revAmt === null ? "NONE" : `₹${revAmt}`}`);
    if (revAmt === null || Math.abs(revAmt - amt) > 0.01) {
      revDatesToSync.push(day);
    }
  }

  if (applyChanges) {
    const backupDir = process.env.BACKUP_DIR || path.resolve("../.tmp_cafeteria_backup");
    if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
    const backupPath = path.join(backupDir, `cafeteria_backup_${Date.now()}.json`);
    fs.writeFileSync(
      backupPath,
      JSON.stringify({ transactions: txs, dailyRevenues: existingRevs }, null, 2)
    );
    console.log(`\nBackup saved to ${backupPath}. Reconciling member ledgers...`);
    for (const mId of memberIds) {
      await recalculateMemberLedger(mId);
    }
    for (const day of revDatesToSync) {
      await processDailyCafeteriaRevenue(day);
    }
    console.log("Reconciliation complete.");
  } else {
    console.log(`\nDry-run summary: ${diffCount} member(s) have derived transaction mismatches; ${revDatesToSync.length} payment date(s) differ from DailyRevenue.`);
  }

  await mongoose.disconnect();
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
