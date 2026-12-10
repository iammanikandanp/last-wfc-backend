import cron from "node-cron";
import { CafeteriaStockRefill } from "../models/CafeteriaStockRefill.js";
import { Expense } from "../models/Expense.js";
import { ExpenseCategory } from "../models/ExpenseCategory.js";
import { getLocalDateString, round2, withMemberLock } from "../utils/cafeteriaLedger.js";

export const processDailyCafeteriaExpense = async (targetDateStr = null) => {
  const businessDate = targetDateStr || getLocalDateString(new Date());

  return withMemberLock(`exp:${businessDate}`, async () => {
    try {
      const startOfDay = new Date(`${businessDate}T00:00:00+05:30`);
      const endOfDay = new Date(`${businessDate}T23:59:59.999+05:30`);
      const expenseDate = new Date(`${businessDate}T12:00:00+05:30`);
      const description = `Daily consolidated cafeteria stock refill expense for ${businessDate}`;

      const unpostedRefills = await CafeteriaStockRefill.find({
        expensePosted: false,
        createdAt: { $gte: startOfDay, $lte: endOfDay },
      });

      if (unpostedRefills.length === 0) {
        console.log(`[CRON] No unposted cafeteria refills found for ${businessDate}. Skipping.`);
        return { businessDate, totalExpense: 0, skipped: true };
      }

      const totalExpense = round2(
        unpostedRefills.reduce((sum, refill) => sum + Number(refill.totalRefillAmount ?? refill.totalCost ?? 0), 0)
      );

      if (totalExpense <= 0) {
        console.log(`[CRON] Total unposted refill amount is 0. Marking as posted. ${businessDate}`);
        await CafeteriaStockRefill.updateMany(
          { _id: { $in: unpostedRefills.map((r) => r._id) } },
          { $set: { expensePosted: true } }
        );
        return { businessDate, totalExpense: 0 };
      }

      let category = await ExpenseCategory.findOne({ name: { $regex: /cafeteria/i } });
      if (!category) {
        category = await ExpenseCategory.create({
          name: "Cafeteria",
          description: "Cafeteria stock and related expenses",
        });
      }

      // Prevent duplicate daily Expense rows if invoked more than once for the same businessDate
      let expenseDoc = await Expense.findOne({
        title: "Cafeteria Stock Refill",
        description,
      });

      if (expenseDoc) {
        expenseDoc.amount = round2((expenseDoc.amount || 0) + totalExpense);
        expenseDoc.date = expenseDate;
        await expenseDoc.save();
      } else {
        expenseDoc = await Expense.create({
          title: "Cafeteria Stock Refill",
          description,
          amount: totalExpense,
          category: category._id,
          paymentMethod: "cash",
          date: expenseDate,
        });
      }

      await CafeteriaStockRefill.updateMany(
        { _id: { $in: unpostedRefills.map((r) => r._id) } },
        { $set: { expensePosted: true } }
      );

      console.log(`[CRON] Successfully processed Cafeteria Refill Expense for ${businessDate}: ₹${totalExpense}`);
      return { businessDate, totalExpense, expenseId: expenseDoc._id };
    } catch (error) {
      console.error(`[CRON] Failed to process daily Cafeteria refill expense:`, error);
      return null;
    }
  });
};

export const initCafeteriaExpenseCron = () => {
  cron.schedule("20 23 * * *", () => {
    console.log(`[CRON] Running daily Cafeteria Expense job at ${new Date().toLocaleString()}`);
    processDailyCafeteriaExpense();
  }, {
    scheduled: true,
    timezone: "Asia/Kolkata",
  });
  console.log("✅ Cafeteria Expense Cron Job initialized (Scheduled at 11:20 PM IST).");
};
