import cron from "node-cron";
import { CafeteriaPayment } from "../models/CafeteriaPayment.js";
import { CafeteriaDailyRevenue } from "../models/CafeteriaDailyRevenue.js";
import { Income } from "../models/Income.js";
import { IncomeCategory } from "../models/IncomeCategory.js";
import { getLocalDateString, round2, withMemberLock } from "../utils/cafeteriaLedger.js";

export { getLocalDateString };

export const processDailyCafeteriaRevenue = async (targetDateStr = null) => {
  let businessDate;
  if (targetDateStr instanceof Date) {
    businessDate = getLocalDateString(targetDateStr);
  } else if (targetDateStr && /^\d{4}-\d{2}-\d{2}$/.test(String(targetDateStr).trim())) {
    businessDate = String(targetDateStr).trim();
  } else if (targetDateStr) {
    businessDate = getLocalDateString(new Date(targetDateStr));
  } else {
    businessDate = getLocalDateString(new Date());
  }

  return withMemberLock(`rev:${businessDate}`, async () => {
    try {
      const startOfDay = new Date(`${businessDate}T00:00:00+05:30`);
      const endOfDay = new Date(`${businessDate}T23:59:59.999+05:30`);
      const incomeDate = new Date(`${businessDate}T12:00:00+05:30`);

      // Aggregate ACTUAL cash/GPay collections on businessDate from non-deleted, non-admin transactions
      const payAggregation = await CafeteriaPayment.aggregate([
        {
          $match: {
            date: { $gte: startOfDay, $lte: endOfDay },
          },
        },
        {
          $lookup: {
            from: "cafeteriatransactions",
            localField: "transactionId",
            foreignField: "_id",
            as: "tx",
          },
        },
        { $unwind: "$tx" },
        {
          $match: {
            "tx.transactionType": { $ne: "admin" },
          },
        },
        {
          $group: {
            _id: null,
            totalCollected: { $sum: { $ifNull: ["$amount", 0] } },
          },
        },
      ]);

      let todaysRevenue = payAggregation.length > 0 ? round2(payAggregation[0].totalCollected || 0) : 0;
      if (todaysRevenue < 0) {
        console.warn(`[CRON] Warning: Calculated negative revenue (${todaysRevenue}) for Cafeteria on ${businessDate}. Defaulting to 0.`);
        todaysRevenue = 0;
      }

      let existing = await CafeteriaDailyRevenue.findOne({ businessDate, source: "Cafeteria" });

      // Skip creating empty ₹0 records on idle days, but keep updating if one already exists
      if (!existing && todaysRevenue === 0) {
        return { businessDate, totalCollectedAmount: 0, skipped: true };
      }

      // Ensure "Cafeteria Sales" Income Category exists
      let category = await IncomeCategory.findOne({ name: { $regex: /cafeteria/i } });
      if (!category) category = await IncomeCategory.findOne({ name: { $regex: /food/i } });
      if (!category) category = await IncomeCategory.findOne({ name: { $regex: /sales/i } });
      if (!category) {
        category = await IncomeCategory.create({
          name: "Cafeteria Sales",
          description: "Revenue from Cafeteria",
        });
      }

      if (existing) {
        const incomeRecord = existing.incomeRecordId ? await Income.findById(existing.incomeRecordId) : null;
        if (incomeRecord) {
          incomeRecord.amount = todaysRevenue;
          incomeRecord.date = incomeDate;
          await incomeRecord.save();
        } else {
          const newIncomeRecord = await Income.create({
            title: "Today Cafeteria",
            description: `Cafeteria revenue collected for ${businessDate}`,
            amount: todaysRevenue,
            category: category._id,
            type: "income",
            paymentMethod: "cash",
            date: incomeDate,
          });
          existing.incomeRecordId = newIncomeRecord._id;
        }

        existing.totalCollectedAmount = todaysRevenue;
        existing.processedAt = new Date();
        await existing.save();
        console.log(`[SYNC] Updated Cafeteria Revenue for ${businessDate}: ₹${todaysRevenue}`);
        return { businessDate, totalCollectedAmount: todaysRevenue, incomeRecordId: existing.incomeRecordId };
      }

      const incomeRecord = await Income.create({
        title: "Today Cafeteria",
        description: `Cafeteria revenue collected for ${businessDate}`,
        amount: todaysRevenue,
        category: category._id,
        type: "income",
        paymentMethod: "cash",
        date: incomeDate,
      });

      await CafeteriaDailyRevenue.create({
        businessDate,
        source: "Cafeteria",
        description: "Today Cafeteria",
        totalCollectedAmount: todaysRevenue,
        incomeRecordId: incomeRecord._id,
        processedAt: new Date(),
      });
      console.log(`[SYNC] Created Cafeteria Revenue for ${businessDate}: ₹${todaysRevenue}`);
      return { businessDate, totalCollectedAmount: todaysRevenue, incomeRecordId: incomeRecord._id };
    } catch (error) {
      if (error.code === 11000) {
        console.log(`[SYNC] Race condition caught: Cafeteria revenue for ${businessDate} already processed.`);
      } else {
        console.error(`[SYNC] Failed to process daily Cafeteria revenue:`, error);
      }
      return null;
    }
  });
};

export const initCafeteriaRevenueCron = () => {
  cron.schedule("20 23 * * *", () => {
    console.log(`[CRON] Running daily Cafeteria Revenue job at ${new Date().toLocaleString()}`);
    processDailyCafeteriaRevenue();
  }, {
    scheduled: true,
    timezone: "Asia/Kolkata",
  });
  console.log("✅ Cafeteria Revenue Cron Job initialized (Scheduled at 11:20 PM IST).");
};
