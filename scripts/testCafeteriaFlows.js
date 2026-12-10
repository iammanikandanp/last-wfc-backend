import assert from "assert";
import dotenv from "dotenv";
import dns from "dns";
import mongoose from "mongoose";

import { Registration } from "../models/registration.js";
import { User } from "../models/user.js";
import { CafeteriaStock } from "../models/CafeteriaStock.js";
import { CafeteriaStockRefill } from "../models/CafeteriaStockRefill.js";
import { CafeteriaTransaction } from "../models/CafeteriaTransaction.js";
import { CafeteriaPayment } from "../models/CafeteriaPayment.js";
import { CafeteriaDailyRevenue } from "../models/CafeteriaDailyRevenue.js";
import { Income } from "../models/Income.js";
import { Expense } from "../models/Expense.js";
import { RecycleBin } from "../models/RecycleBin.js";

import { createStockItem, updateStockItem, refillStock, getRefillHistory } from "../controllers/cafeteriaController.js";
import {
  getMemberBalance,
  getPendingMembers,
  getTransactions,
  createTransaction,
  payCafeteriaBalance,
  getDashboard,
  deleteTransaction,
  updateTransaction,
} from "../controllers/cafeteriaNewController.js";
import { processDailyCafeteriaRevenue } from "../cron/cafeteriaRevenueJob.js";
import { processDailyCafeteriaExpense } from "../cron/cafeteriaExpenseCron.js";

dotenv.config();
dns.setServers(["8.8.8.8", "1.1.1.1"]);

const makeRes = () => {
  const out = { statusCode: 200, body: null };
  return {
    out,
    status(code) {
      out.statusCode = code;
      return this;
    },
    json(data) {
      out.body = data;
      return this;
    },
  };
};

const callCtrl = async (fn, { body = {}, params = {}, query = {}, user }) => {
  const res = makeRes();
  await fn({ body, params, query, user }, res);
  return res.out;
};

async function runTests() {
  await mongoose.connect(process.env.DB);
  console.log("Connected to DB for 12-scenario Cafeteria integration test suite.\n");

  const tag = `TEST_CAF_${Date.now()}`;
  const futureEndDate = new Date(Date.now() + 60 * 86400000);
  // Use a dedicated isolated past test date (2024-02-15) so real dates & cron income/expense docs are untouched
  const testBusinessDate = "2024-02-15";
  const testNextDate = "2024-02-16";

  const createdStockIds = [];
  const createdMemberIds = [];
  let adminUser = null;

  try {
    adminUser = await User.findOne({ role: "admin" }).lean();
    assert(adminUser, "Admin user required in DB for test user reference");

    // Create 5 isolated active test members
    const testMembers = [];
    for (let i = 1; i <= 5; i++) {
      const m = await Registration.create({
        name: `${tag}_Member_${i}`,
        phone: `999000${String(Date.now()).slice(-3)}${i}`,
        emails: `${tag.toLowerCase()}_${i}@example.com`,
        endDate: futureEndDate,
        status: "active",
      });
      createdMemberIds.push(m._id);
      testMembers.push(m);
    }
    const [m1, m2, m3, m4, m5] = testMembers;

    // ── Scenario 10a: Add items & refill stock multiple times ──
    console.log("Running Scenario 10 (Stock add, update, refill, validation)...");
    const s1Res = await callCtrl(createStockItem, {
      user: adminUser,
      body: { itemName: `${tag}_Egg`, unit: "Piece", quantity: 50, lowStockThreshold: 3, costPerUnit: 15 },
    });
    assert.strictEqual(s1Res.statusCode, 201);
    const stockEgg = s1Res.body.data;
    createdStockIds.push(stockEgg._id);

    const s2Res = await callCtrl(createStockItem, {
      user: adminUser,
      body: { itemName: `${tag}_Shake`, unit: "Scoop", quantity: 0, lowStockThreshold: 2, costPerUnit: 50 },
    });
    assert.strictEqual(s2Res.statusCode, 201);
    const stockShake = s2Res.body.data;
    createdStockIds.push(stockShake._id);

    // Negative quantity guard
    const negRes = await callCtrl(updateStockItem, {
      user: adminUser,
      params: { id: stockShake._id },
      body: { quantity: -5 },
    });
    assert.strictEqual(negRes.statusCode, 400);

    // Refill Shake x10 for ₹300, then x5 for ₹150
    const r1 = await callCtrl(refillStock, {
      user: adminUser,
      params: { id: stockShake._id },
      body: { quantity: 10, totalRefillAmount: 300 },
    });
    assert.strictEqual(r1.statusCode, 201);
    assert.strictEqual(r1.body.data.stock.quantity, 10);

    const r2 = await callCtrl(refillStock, {
      user: adminUser,
      params: { id: stockShake._id },
      body: { quantity: 5, totalRefillAmount: 150 },
    });
    assert.strictEqual(r2.statusCode, 201);
    assert.strictEqual(r2.body.data.stock.quantity, 15);

    const histRes = await callCtrl(getRefillHistory, {
      user: adminUser,
      query: { stockId: stockShake._id },
    });
    assert.strictEqual(histRes.body.data.length, 2);
    assert.strictEqual(histRes.body.data[0].quantity, 5); // newest refill first

    // ── Scenario 1: Member consumes items and pays FULL amount ──
    console.log("Running Scenario 1 (Full payment)...");
    const tx1Res = await callCtrl(createTransaction, {
      user: adminUser,
      body: {
        memberId: m1._id,
        items: [{ itemId: stockEgg._id, quantity: 2 }], // 2 * 15 = 30
        paidAmount: 30,
        paymentMode: "Cash",
        transactionDate: `${testBusinessDate}T10:00:00+05:30`,
      },
    });
    assert.strictEqual(tx1Res.statusCode, 201, JSON.stringify(tx1Res.body));
    const tx1 = tx1Res.body.data;
    assert.strictEqual(tx1.totalAmount, 30);
    assert.strictEqual(tx1.paidAmount, 30);
    assert.strictEqual(tx1.remainingAmount, 0);
    assert.strictEqual(tx1.extraAmount, 0);
    assert.strictEqual(tx1.paymentStatus, "Paid");
    assert.strictEqual((await CafeteriaStock.findById(stockEgg._id)).quantity, 48);

    // ── Scenario 2: Member consumes items and pays PARTIAL amount ──
    console.log("Running Scenario 2 (Partial payment)...");
    const tx2Res = await callCtrl(createTransaction, {
      user: adminUser,
      body: {
        memberId: m2._id,
        items: [{ itemId: stockShake._id, quantity: 2 }], // 2 * 50 = 100
        paidAmount: 40,
        paymentMode: "GPay",
        transactionDate: `${testBusinessDate}T10:05:00+05:30`,
      },
    });
    assert.strictEqual(tx2Res.statusCode, 201);
    const tx2 = tx2Res.body.data;
    assert.strictEqual(tx2.totalAmount, 100);
    assert.strictEqual(tx2.paidAmount, 40);
    assert.strictEqual(tx2.remainingAmount, 60);
    assert.strictEqual(tx2.paymentStatus, "Partially Paid");

    // ── Scenario 3: Member consumes items WITHOUT paying ──
    console.log("Running Scenario 3 (Unpaid transaction)...");
    const tx3Res = await callCtrl(createTransaction, {
      user: adminUser,
      body: {
        memberId: m3._id,
        items: [{ itemId: stockEgg._id, quantity: 4 }], // 4 * 15 = 60
        paidAmount: 0,
        transactionDate: `${testBusinessDate}T10:10:00+05:30`,
      },
    });
    assert.strictEqual(tx3Res.statusCode, 201);
    const tx3 = tx3Res.body.data;
    assert.strictEqual(tx3.totalAmount, 60);
    assert.strictEqual(tx3.paidAmount, 0);
    assert.strictEqual(tx3.remainingAmount, 60);
    assert.strictEqual(tx3.paymentStatus, "Unpaid");

    // ── Scenario 4: Member pays existing outstanding balance (partial then full) ──
    console.log("Running Scenario 4 (Pay outstanding balance - partial then full)...");
    const payPartRes = await callCtrl(payCafeteriaBalance, {
      user: adminUser,
      params: { id: m2._id },
      body: { amount: 25, paymentMode: "Cash", date: `${testNextDate}T09:00:00+05:30` },
    });
    assert.strictEqual(payPartRes.statusCode, 200);
    assert.strictEqual(payPartRes.body.balance, -35);

    const m2BalMid = await callCtrl(getMemberBalance, { user: adminUser, params: { id: m2._id } });
    assert.strictEqual(m2BalMid.body.balance, -35);
    assert.strictEqual(m2BalMid.body.transactions[0].paymentStatus, "Partially Paid");
    assert.strictEqual(m2BalMid.body.transactions[0].remainingAmount, 35);

    const payFullRes = await callCtrl(payCafeteriaBalance, {
      user: adminUser,
      params: { id: m2._id },
      body: { amount: 35, paymentMode: "GPay", date: `${testNextDate}T11:00:00+05:30` },
    });
    assert.strictEqual(payFullRes.statusCode, 200);
    assert.strictEqual(payFullRes.body.balance, 0);

    const m2BalDone = await callCtrl(getMemberBalance, { user: adminUser, params: { id: m2._id } });
    assert.strictEqual(m2BalDone.body.balance, 0);
    assert.strictEqual(m2BalDone.body.transactions[0].paymentStatus, "Paid");
    assert.strictEqual(m2BalDone.body.transactions[0].remainingAmount, 0);

    // ── Scenario 5: Member makes extra payment + consumes using advance credit ──
    console.log("Running Scenario 5 (Extra payment / advance balance)...");
    const tx5aRes = await callCtrl(createTransaction, {
      user: adminUser,
      body: {
        memberId: m4._id,
        items: [{ itemId: stockShake._id, quantity: 1 }], // 50
        paidAmount: 200, // 150 extra credit
        paymentMode: "GPay",
        transactionDate: `${testBusinessDate}T11:00:00+05:30`,
      },
    });
    assert.strictEqual(tx5aRes.body.data.extraAmount, 150);
    assert.strictEqual(tx5aRes.body.data.resultingBalance, 150);
    assert.strictEqual(tx5aRes.body.data.paymentStatus, "Paid");

    // Next consumption with 0 cash uses previousBalanceUsed=50, remains Paid with 100 credit!
    const tx5bRes = await callCtrl(createTransaction, {
      user: adminUser,
      body: {
        memberId: m4._id,
        items: [{ itemId: stockShake._id, quantity: 1 }], // 50
        paidAmount: 0,
        transactionDate: `${testBusinessDate}T11:30:00+05:30`,
      },
    });
    assert.strictEqual(tx5bRes.body.data.previousBalanceUsed, 50);
    assert.strictEqual(tx5bRes.body.data.paidAmount, 50);
    assert.strictEqual(tx5bRes.body.data.remainingAmount, 0);
    assert.strictEqual(tx5bRes.body.data.paymentStatus, "Paid");
    assert.strictEqual(tx5bRes.body.data.resultingBalance, 100);

    // Also test debt + overpayment settling prior Unpaid tx! (Like R. VIJAY case)
    const tx3bRes = await callCtrl(createTransaction, {
      user: adminUser,
      body: {
        memberId: m3._id, // currently owes 60 on tx3
        items: [{ itemId: stockEgg._id, quantity: 1 }], // 15
        paidAmount: 100, // 15 covers this + 60 settles tx3 + 25 extra credit!
        paymentMode: "Cash",
        transactionDate: `${testNextDate}T12:00:00+05:30`,
      },
    });
    assert.strictEqual(tx3bRes.body.data.resultingBalance, 25);
    assert.strictEqual(tx3bRes.body.data.appliedToPriorDues, 60);
    assert.strictEqual(tx3bRes.body.data.extraAmount, 25);
    const tx3Fresh = await CafeteriaTransaction.findById(tx3._id).lean();
    assert.strictEqual(tx3Fresh.paymentStatus, "Paid");
    assert.strictEqual(tx3Fresh.remainingAmount, 0);
    // Ensure m3 is NOT in pending members!
    const pendingResMid = await callCtrl(getPendingMembers, { user: adminUser });
    assert(!pendingResMid.body.data.some((p) => String(p._id) === String(m3._id)), "m3 should have 0 pending after settlement");
    assert(!pendingResMid.body.data.some((p) => String(p._id) === String(m4._id)), "m4 credit must never appear as pending");

    // ── Scenario 6 & 7: Same member multiple visits interleaved with 4 other members on SAME date ──
    console.log("Running Scenarios 6 & 7 (Chronological newest-first same-day ordering across visits)...");
    const sameDay = "2024-02-17";
    const visitA1 = (await callCtrl(createTransaction, {
      user: adminUser,
      body: { memberId: m5._id, items: [{ itemId: stockEgg._id, quantity: 1 }], paidAmount: 15, paymentMode: "Cash", transactionDate: `${sameDay}T09:00:00+05:30` },
    })).body.data;
    const visitB1 = (await callCtrl(createTransaction, {
      user: adminUser,
      body: { memberId: m1._id, items: [{ itemId: stockEgg._id, quantity: 1 }], paidAmount: 15, paymentMode: "Cash", transactionDate: `${sameDay}T09:05:00+05:30` },
    })).body.data;
    const visitB2 = (await callCtrl(createTransaction, {
      user: adminUser,
      body: { memberId: m2._id, items: [{ itemId: stockEgg._id, quantity: 1 }], paidAmount: 15, paymentMode: "Cash", transactionDate: `${sameDay}T09:10:00+05:30` },
    })).body.data;
    const visitB3 = (await callCtrl(createTransaction, {
      user: adminUser,
      body: { memberId: m3._id, items: [{ itemId: stockEgg._id, quantity: 1 }], paidAmount: 0, transactionDate: `${sameDay}T09:15:00+05:30` },
    })).body.data; // uses 15 of m3's 25 credit!
    assert.strictEqual(visitB3.previousBalanceUsed, 15);
    assert.strictEqual(visitB3.paymentStatus, "Paid");
    assert.strictEqual(visitB3.resultingBalance, 10);
    const visitB4 = (await callCtrl(createTransaction, {
      user: adminUser,
      body: { memberId: m4._id, items: [{ itemId: stockEgg._id, quantity: 1 }], paidAmount: 0, transactionDate: `${sameDay}T09:20:00+05:30` },
    })).body.data;
    const visitA2 = (await callCtrl(createTransaction, {
      user: adminUser,
      body: { memberId: m5._id, items: [{ itemId: stockEgg._id, quantity: 1 }], paidAmount: 0, transactionDate: `${sameDay}T09:25:00+05:30` },
    })).body.data;

    // Check YYYY-MM-DD date-only string ordering + clientRequestId idempotency
    const dOnlyIdempKey = `idem_${Date.now()}`;
    const dOnly1 = (await callCtrl(createTransaction, {
      user: adminUser,
      body: { memberId: m1._id, items: [{ itemId: stockEgg._id, quantity: 1 }], paidAmount: 15, paymentMode: "Cash", transactionDate: sameDay, clientRequestId: dOnlyIdempKey },
    })).body.data;
    const dOnlyDup = (await callCtrl(createTransaction, {
      user: adminUser,
      body: { memberId: m1._id, items: [{ itemId: stockEgg._id, quantity: 1 }], paidAmount: 15, paymentMode: "Cash", transactionDate: sameDay, clientRequestId: dOnlyIdempKey },
    })).body.data;
    assert.strictEqual(String(dOnlyDup._id), String(dOnly1._id), "Idempotent retry must not create duplicate tx");
    await new Promise(r => setTimeout(r, 25));
    const dOnly2 = (await callCtrl(createTransaction, {
      user: adminUser,
      body: { memberId: m2._id, items: [{ itemId: stockEgg._id, quantity: 1 }], paidAmount: 15, paymentMode: "Cash", transactionDate: sameDay },
    })).body.data;

    const txOrderRes = await callCtrl(getTransactions, { user: adminUser });
    const sameDayList = txOrderRes.body.data.filter(
      (t) => [visitA1._id, visitB1._id, visitB2._id, visitB3._id, visitB4._id, visitA2._id, dOnly1._id, dOnly2._id].some((id) => String(id) === String(t._id))
    );
    // dOnly1 & dOnly2 had sameDay (2024-02-17) + current IST time (~20:5x IST), which is > 09:25 IST, so dOnly2 is #1, dOnly1 is #2, followed by visitA2..visitA1!
    assert.deepStrictEqual(
      sameDayList.map((t) => String(t._id)),
      [dOnly2._id, dOnly1._id, visitA2._id, visitB4._id, visitB3._id, visitB2._id, visitB1._id, visitA1._id].map(String),
      "Newest visit must be first across both ISO timestamps and YYYY-MM-DD date-only strings"
    );

    // ── Scenario 11: Multi-item transaction + insufficient stock atomic guard ──
    console.log("Running Scenario 11 (Multi-item transaction & insufficient stock atomicity)...");
    const eggBeforeFail = (await CafeteriaStock.findById(stockEgg._id)).quantity;
    const shakeBeforeFail = (await CafeteriaStock.findById(stockShake._id)).quantity;
    const failMultiRes = await callCtrl(createTransaction, {
      user: adminUser,
      body: {
        memberId: m1._id,
        items: [
          { itemId: stockEgg._id, quantity: 1 },
          { itemId: stockShake._id, quantity: 9999 }, // exceeds stock!
        ],
        paidAmount: 0,
      },
    });
    assert.strictEqual(failMultiRes.statusCode, 400);
    // Egg stock MUST remain untouched!
    assert.strictEqual((await CafeteriaStock.findById(stockEgg._id)).quantity, eggBeforeFail);
    assert.strictEqual((await CafeteriaStock.findById(stockShake._id)).quantity, shakeBeforeFail);

    const multiRes = await callCtrl(createTransaction, {
      user: adminUser,
      body: {
        memberId: m1._id,
        items: [
          { itemId: stockEgg._id, quantity: 1 },   // 15
          { itemId: stockShake._id, quantity: 2 }, // 100
        ],
        paidAmount: 65,
        paymentMode: "Cash",
        transactionDate: `${testNextDate}T14:00:00+05:30`,
      },
    });
    assert.strictEqual(multiRes.statusCode, 201);
    const multiTx = multiRes.body.data;
    assert.strictEqual(multiTx.totalAmount, 115);
    assert.strictEqual(multiTx.paidAmount, 65);
    assert.strictEqual(multiTx.remainingAmount, 50);
    assert.strictEqual(multiTx.paymentStatus, "Partially Paid");
    assert.strictEqual((await CafeteriaStock.findById(stockEgg._id)).quantity, eggBeforeFail - 1);
    assert.strictEqual((await CafeteriaStock.findById(stockShake._id)).quantity, shakeBeforeFail - 2);

    // ── Scenario 8: Editing an old multi-item transaction adjusts ONLY that tx, stock delta, and balances ──
    console.log("Running Scenario 8 (Edit old transaction items/quantities & balance recalculation)...");
    const eggPreEdit = (await CafeteriaStock.findById(stockEgg._id)).quantity;
    const shakePreEdit = (await CafeteriaStock.findById(stockShake._id)).quantity;
    const editRes = await callCtrl(updateTransaction, {
      user: adminUser,
      params: { id: multiTx._id },
      body: {
        items: [
          { itemId: stockEgg._id, quantity: 2 },   // +1 Egg (cost 30)
          { itemId: stockShake._id, quantity: 1 }, // -1 Shake (cost 50) -> new total = 80
        ],
        additionalPayment: 15, // total paid becomes 80 -> Paid!
        paymentMode: "GPay",
        paymentDate: `${testNextDate}T15:00:00+05:30`,
      },
    });
    assert.strictEqual(editRes.statusCode, 200);
    assert.strictEqual(editRes.body.data.totalAmount, 80);
    assert.strictEqual(editRes.body.data.paidAmount, 80);
    assert.strictEqual(editRes.body.data.remainingAmount, 0);
    assert.strictEqual(editRes.body.data.paymentStatus, "Paid");
    assert.strictEqual((await CafeteriaStock.findById(stockEgg._id)).quantity, eggPreEdit - 1);
    assert.strictEqual((await CafeteriaStock.findById(stockShake._id)).quantity, shakePreEdit + 1);

    // ── Scenario 9: Delete transaction reverses stock & financial effects without touching sibling txs ──
    console.log("Running Scenario 9 (Delete transaction & ledger reversal)...");
    // Delete tx3b (where m3 paid 100 on a 15 bill, clearing tx3's 60 debt + leaving 25 credit)
    const eggPreDel = (await CafeteriaStock.findById(stockEgg._id)).quantity;
    const delRes = await callCtrl(deleteTransaction, {
      user: adminUser,
      params: { id: tx3bRes.body.data._id },
    });
    assert.strictEqual(delRes.statusCode, 200);
    assert.strictEqual((await CafeteriaStock.findById(stockEgg._id)).quantity, eggPreDel + 1);
    // m3's earlier tx3 MUST revert to Unpaid, and visitB3 (15) also becomes Unpaid (-75 total balance)!
    const m3AfterDel = await callCtrl(getMemberBalance, { user: adminUser, params: { id: m3._id } });
    assert.strictEqual(m3AfterDel.body.balance, -75);
    assert.strictEqual((await CafeteriaTransaction.findById(tx3._id)).paymentStatus, "Unpaid");

    // ── Scenario 12: Dashboard & Daily Income/Expense synchronization totals check ──
    console.log("Running Scenario 12 (Dashboard, Income, Expense sync totals check)...");
    // Re-sync testBusinessDate and testNextDate
    const rev1 = await processDailyCafeteriaRevenue(testBusinessDate);
    const rev1Again = await processDailyCafeteriaRevenue(testBusinessDate); // duplicate run guard
    // On testBusinessDate: tx1 (30) + tx2 (40) + tx3 (0) + tx5a (200) + tx5b (0) = ₹270 actual cash collected! (NOT 30+100+60+50+50=290 or 320!)
    assert.strictEqual(rev1.totalCollectedAmount, 270);
    assert.strictEqual(rev1Again.totalCollectedAmount, 270);
    const incDocsForDate1 = await Income.find({ description: `Cafeteria revenue collected for ${testBusinessDate}` });
    assert.strictEqual(incDocsForDate1.length, 1, "Duplicate daily income must not be created");
    assert.strictEqual(incDocsForDate1[0].amount, 270);

    const rev2 = await processDailyCafeteriaRevenue(testNextDate);
    // On testNextDate: m2 payPart (25) + m2 payFull (35) + multiTx initial (65) + multiTx edit (15) = 140 (tx3b's 100 was deleted!)
    assert.strictEqual(rev2.totalCollectedAmount, 140);

    // Check stock refill expense consolidation for today (tag refills created today)
    const expDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    // Note: Only test our expense logic safely using a custom past date refill!
    await CafeteriaStockRefill.collection.updateMany(
      { stock: { $in: createdStockIds } },
      { $set: { createdAt: new Date(`${testBusinessDate}T14:00:00+05:30`), expensePosted: false } }
    );
    const expRes = await processDailyCafeteriaExpense(testBusinessDate);
    const expResDuplicate = await processDailyCafeteriaExpense(testBusinessDate);
    // Expected refill expense: Egg initial (50 * 15 = 750) + Shake refill 1 (300) + Shake refill 2 (150) = ₹1200
    assert.strictEqual(expRes.totalExpense, 1200);
    assert.strictEqual(expResDuplicate.skipped, true);
    const expDocs = await Expense.find({ description: `Daily consolidated cafeteria stock refill expense for ${testBusinessDate}` });
    assert.strictEqual(expDocs.length, 1);
    assert.strictEqual(expDocs[0].amount, 1200);

    // Verify Dashboard aggregation & getDashboard item totals
    const dashRes = await callCtrl(getDashboard, { user: adminUser });
    assert.strictEqual(dashRes.statusCode, 200);
    assert(dashRes.body.data.summary.totalPending >= 0);
    // Check pending members contains m3 (-75) and m5 (-15) and NOT m1 (0), m2 (0), m4 (+100)
    const pendAfter = (await callCtrl(getPendingMembers, { user: adminUser })).body.data;
    const pM3 = pendAfter.find((x) => String(x._id) === String(m3._id));
    const pM5 = pendAfter.find((x) => String(x._id) === String(m5._id));
    assert.strictEqual(pM3?.pendingAmount, 75);
    assert.strictEqual(pM5?.pendingAmount, 15);
    assert(!pendAfter.some((x) => [m1._id, m2._id, m4._id].some((id) => String(id) === String(x._id))));

    console.log("\n✅ ALL 12 CAFETERIA TEST SCENARIOS PASSED SUCCESSFULLY!");
  } finally {
    // Clean up ONLY test records created by this test suite
    console.log("\nCleaning up isolated test fixtures...");
    const testTxs = await CafeteriaTransaction.find({ member: { $in: createdMemberIds } }).lean();
    const txIds = testTxs.map((t) => t._id);
    await CafeteriaPayment.deleteMany({ transactionId: { $in: txIds } });
    await CafeteriaTransaction.deleteMany({ _id: { $in: txIds } });
    await RecycleBin.deleteMany({ originalCollection: "CafeteriaTransaction", "data.member": { $in: createdMemberIds } });
    await CafeteriaStockRefill.deleteMany({ stock: { $in: createdStockIds } });
    await CafeteriaStock.deleteMany({ _id: { $in: createdStockIds } });
    await Registration.deleteMany({ _id: { $in: createdMemberIds } });
    for (const d of [testBusinessDate, testNextDate, "2024-02-17"]) {
      const rev = await CafeteriaDailyRevenue.findOneAndDelete({ businessDate: d, source: "Cafeteria" });
      if (rev?.incomeRecordId) await Income.findByIdAndDelete(rev.incomeRecordId);
      await Income.deleteMany({ description: `Cafeteria revenue collected for ${d}` });
      await Expense.deleteMany({ description: `Daily consolidated cafeteria stock refill expense for ${d}` });
    }
    await mongoose.disconnect();
  }
}

runTests().catch((err) => {
  console.error("\n❌ TEST SUITE FAILED:", err);
  process.exit(1);
});
