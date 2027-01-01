import { CafeteriaStock } from "../models/CafeteriaStock.js";
import { CafeteriaTransaction } from "../models/CafeteriaTransaction.js";
import { CafeteriaPayment } from "../models/CafeteriaPayment.js";
import { Registration } from "../models/registration.js";
import { moveToRecycleBin } from "../utils/recycle.js";
import { processDailyCafeteriaRevenue } from "../cron/cafeteriaRevenueJob.js";
import { Income } from "../models/Income.js";
import { CafeteriaDailyRevenue } from "../models/CafeteriaDailyRevenue.js";
import {
  round2,
  getLocalDateString,
  parseCafeteriaTimestamp,
  isMemberActive,
  withMemberLock,
  recalculateMemberLedgerUnlocked,
} from "../utils/cafeteriaLedger.js";

const fmtError = (res, err) => res.status(500).json({ success: false, message: err.message || "Server error" });

// Short-lived idempotency cache to block accidental duplicate double-clicks/retries
const recentRequests = new Map();
const IDEMPOTENCY_TTL_MS = 60 * 1000;

const checkIdempotency = (clientRequestId) => {
  if (!clientRequestId) return null;
  const now = Date.now();
  for (const [k, v] of recentRequests.entries()) {
    if (now - v.ts > IDEMPOTENCY_TTL_MS) recentRequests.delete(k);
  }
  const hit = recentRequests.get(String(clientRequestId));
  return hit ? hit.response : null;
};

const saveIdempotency = (clientRequestId, status, body) => {
  if (!clientRequestId) return;
  recentRequests.set(String(clientRequestId), { ts: Date.now(), response: { status, body } });
};

const rollbackStockDeltas = async (appliedDeltas) => {
  for (const { itemId, delta } of appliedDeltas) {
    if (!itemId || !delta) continue;
    await CafeteriaStock.updateOne({ _id: itemId }, { $inc: { quantity: -delta } }).catch(console.error);
  }
};

export const getMemberBalance = async (req, res) => {
  try {
    const { id } = req.params;

    if (req.user?.role === "member" && req.user._id.toString() !== id) {
      return res.status(403).json({ success: false, message: "Not authorized to view this member's balance" });
    }

    const transactions = await CafeteriaTransaction.find({
      member: id,
      transactionType: { $ne: "admin" },
    })
      .sort({ transactionDate: -1, createdAt: -1, _id: -1 })
      .lean();

    let balance = round2(
      transactions.reduce(
        (sum, t) => sum + (t.paidAmount || 0) - (t.previousBalanceUsed || 0) - (t.totalAmount || 0),
        0
      )
    );
    if (Math.abs(balance) < 0.01) balance = 0;

    return res.status(200).json({ success: true, balance, transactions });
  } catch (err) {
    return fmtError(res, err);
  }
};

export const getPendingMembers = async (req, res) => {
  try {
    const aggregation = await CafeteriaTransaction.aggregate([
      {
        $match: {
          transactionType: { $ne: "admin" },
          member: { $ne: null },
        },
      },
      {
        $group: {
          _id: "$member",
          totalPaid: {
            $sum: {
              $subtract: [
                { $ifNull: ["$paidAmount", 0] },
                { $ifNull: ["$previousBalanceUsed", 0] },
              ],
            },
          },
          totalAmount: { $sum: { $ifNull: ["$totalAmount", 0] } },
        },
      },
      {
        $project: {
          pendingAmount: { $subtract: ["$totalAmount", "$totalPaid"] },
        },
      },
      {
        $match: {
          pendingAmount: { $gt: 0.009 },
        },
      },
    ]);

    const memberIds = aggregation.map((a) => a._id).filter(Boolean);
    const populated = await Registration.find({ _id: { $in: memberIds } }, "name phone images.profileImage");

    const isTrainer = req.user?.role === "trainer";
    const result = aggregation
      .filter((a) => a._id)
      .map((a) => {
        const m = populated.find((p) => p._id.toString() === a._id.toString());
        return {
          _id: a._id,
          name: m ? m.name : "Unknown",
          phone: isTrainer ? "" : m ? m.phone : "",
          profileImage: m?.images?.profileImage,
          pendingAmount: round2(a.pendingAmount),
        };
      });

    return res.status(200).json({ success: true, data: result });
  } catch (err) {
    return fmtError(res, err);
  }
};

export const getTransactions = async (req, res) => {
  try {
    const status = req.query.status;
    const filter = {};
    if (status && status !== "All") {
      if (status === "Admin") {
        filter.transactionType = "admin";
      } else {
        filter.transactionType = { $ne: "admin" };
        if (status === "Paid") filter.paymentStatus = "Paid";
        if (status === "Partially Paid") filter.paymentStatus = "Partially Paid";
        if (status === "Unpaid") filter.paymentStatus = "Unpaid";
        if (status === "Extra") filter.extraAmount = { $gt: 0 };
      }
    }

    const records = await CafeteriaTransaction.find(filter)
      .populate("member", "name phone images.profileImage")
      .populate("item", "itemName price costPerUnit")
      .sort({ transactionDate: -1, createdAt: -1, _id: -1 })
      .lean();

    if (req.user?.role === "trainer") {
      records.forEach((r) => {
        if (r.member && r.member.phone) {
          r.member.phone = "";
        }
      });
    }

    // Fetch cash/GPay collection entries linked to non-deleted non-admin transactions
    const validMemberTxIds = await CafeteriaTransaction.find(
      { transactionType: { $ne: "admin" } },
      "_id"
    ).lean();
    const payments = await CafeteriaPayment.find({
      transactionId: { $in: validMemberTxIds.map((t) => t._id) },
      amount: { $gt: 0 },
    })
      .sort({ date: -1, createdAt: -1 })
      .lean();

    return res.status(200).json({ success: true, data: records, payments });
  } catch (err) {
    return fmtError(res, err);
  }
};

export const createTransaction = async (req, res) => {
  try {
    const {
      memberId,
      items = [],
      paidAmount = 0,
      paymentMode,
      transactionType = "member",
      transactionDate,
      clientRequestId,
    } = req.body;

    const cached = checkIdempotency(clientRequestId);
    if (cached) {
      return res.status(cached.status).json(cached.body);
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: "Items are required" });
    }

    // Aggregate quantities per itemId and validate positive quantities
    const requestedQtyByItem = new Map();
    const itemEntries = [];
    for (const reqItem of items) {
      const qty = Number(reqItem.quantity);
      if (!reqItem.itemId || !qty || Number.isNaN(qty) || qty <= 0) {
        return res.status(400).json({ success: false, message: "Valid item and quantity greater than 0 are required" });
      }
      const key = String(reqItem.itemId);
      requestedQtyByItem.set(key, (requestedQtyByItem.get(key) || 0) + qty);
      itemEntries.push({ itemId: key, qty });
    }

    // Load all referenced stock items & validate stock availability BEFORE mutating anything
    const stockIds = [...requestedQtyByItem.keys()];
    const stockDocs = await CafeteriaStock.find({ _id: { $in: stockIds } });
    const stockMap = new Map(stockDocs.map((s) => [String(s._id), s]));

    for (const [itemId, totalQty] of requestedQtyByItem.entries()) {
      const stockItem = stockMap.get(itemId);
      if (!stockItem) {
        return res.status(404).json({ success: false, message: `Item ${itemId} not found` });
      }
      if (totalQty > stockItem.quantity) {
        return res.status(400).json({
          success: false,
          message: `Only ${stockItem.quantity} ${stockItem.unit || "units"} of ${stockItem.itemName} available in stock`,
        });
      }
    }

    const txDate = parseCafeteriaTimestamp(transactionDate);

    if (transactionType === "admin") {
      // Atomically deduct stock with rollback on contention
      const deducted = [];
      for (const [itemId, totalQty] of requestedQtyByItem.entries()) {
        const updated = await CafeteriaStock.findOneAndUpdate(
          { _id: itemId, quantity: { $gte: totalQty } },
          { $inc: { quantity: -totalQty } },
          { new: true }
        );
        if (!updated) {
          await rollbackStockDeltas(deducted.map((d) => ({ itemId: d.itemId, delta: -d.qty })));
          const latest = await CafeteriaStock.findById(itemId);
          return res.status(400).json({
            success: false,
            message: latest
              ? `Only ${latest.quantity} ${latest.unit || "units"} of ${latest.itemName} available in stock`
              : "Stock item unavailable",
          });
        }
        deducted.push({ itemId, qty: totalQty });
      }

      const processedItems = itemEntries.map(({ itemId, qty }) => {
        const stockItem = stockMap.get(itemId);
        const itemCost = round2(Number(stockItem.costPerUnit || 0) * qty);
        return {
          itemId: stockItem._id,
          itemName: stockItem.itemName,
          quantity: qty,
          amount: itemCost,
        };
      });

      let transaction;
      try {
        transaction = await CafeteriaTransaction.create({
          transactionType: "admin",
          items: processedItems,
          item: processedItems[0]?.itemId,
          itemName: processedItems[0]?.itemName,
          quantity: processedItems[0]?.quantity,
          itemAmount: processedItems[0]?.amount,
          totalAmount: 0,
          paidAmount: 0,
          extraAmount: 0,
          previousBalanceUsed: 0,
          newPaymentAmount: 0,
          remainingAmount: 0,
          resultingBalance: 0,
          paymentStatus: "Admin",
          transactionDate: txDate,
          recordedBy: req.user._id,
        });
      } catch (createErr) {
        await rollbackStockDeltas(deducted.map((d) => ({ itemId: d.itemId, delta: -d.qty })));
        throw createErr;
      }

      await processDailyCafeteriaRevenue(transaction.transactionDate).catch(console.error);
      const body = { success: true, transaction };
      saveIdempotency(clientRequestId, 201, body);
      return res.status(201).json(body);
    }

    // Member transaction validation BEFORE any stock mutation
    const paidNum = round2(Number(paidAmount));
    if (!memberId) {
      return res.status(400).json({ success: false, message: "Member and items are required" });
    }
    if (Number.isNaN(paidNum) || paidNum < 0) {
      return res.status(400).json({ success: false, message: "Paid amount must be valid" });
    }
    if (paidNum > 0 && !["Cash", "GPay"].includes(paymentMode)) {
      return res.status(400).json({
        success: false,
        message: "Valid payment mode (Cash, GPay) is required when paying an amount",
      });
    }

    const member = await Registration.findById(memberId);
    if (!member) return res.status(404).json({ success: false, message: "Member not found" });
    if (!isMemberActive(member)) return res.status(400).json({ success: false, message: "Member is not active" });

    let globalTotalAmount = 0;
    const processedItems = itemEntries.map(({ itemId, qty }) => {
      const stockItem = stockMap.get(itemId);
      const itemCost = round2(Number(stockItem.costPerUnit || 0) * qty);
      globalTotalAmount = round2(globalTotalAmount + itemCost);
      return {
        itemId: stockItem._id,
        itemName: stockItem.itemName,
        quantity: qty,
        amount: itemCost,
      };
    });

    // Atomically deduct stock per itemId with safe rollback if any fails
    const deducted = [];
    for (const [itemId, totalQty] of requestedQtyByItem.entries()) {
      const updated = await CafeteriaStock.findOneAndUpdate(
        { _id: itemId, quantity: { $gte: totalQty } },
        { $inc: { quantity: -totalQty } },
        { new: true }
      );
      if (!updated) {
        await rollbackStockDeltas(deducted.map((d) => ({ itemId: d.itemId, delta: -d.qty })));
        const latest = await CafeteriaStock.findById(itemId);
        return res.status(400).json({
          success: false,
          message: latest
            ? `Only ${latest.quantity} ${latest.unit || "units"} of ${latest.itemName} available in stock`
            : "Stock item unavailable",
        });
      }
      deducted.push({ itemId, qty: totalQty });
    }

    let finalTransaction;
    try {
      finalTransaction = await withMemberLock(member._id, async () => {
        const created = await CafeteriaTransaction.create({
          transactionType: "member",
          member: member._id,
          memberName: member.name || "Unknown",
          items: processedItems,
          item: processedItems[0]?.itemId,
          itemName: processedItems[0]?.itemName,
          quantity: processedItems[0]?.quantity,
          itemAmount: processedItems[0]?.amount,
          extraAmount: 0,
          previousBalanceUsed: 0,
          newPaymentAmount: paidNum,
          settledByLater: 0,
          appliedToPriorDues: 0,
          remainingAmount: globalTotalAmount,
          resultingBalance: 0,
          paidAmount: paidNum,
          totalAmount: globalTotalAmount,
          paymentStatus: paidNum >= globalTotalAmount ? "Paid" : paidNum > 0 ? "Partially Paid" : "Unpaid",
          paymentMode: paidNum > 0 ? paymentMode : undefined,
          transactionDate: txDate,
          recordedBy: req.user._id,
        });

        if (paidNum > 0) {
          await CafeteriaPayment.create({
            transactionId: created._id,
            member: member._id,
            amount: paidNum,
            mode: paymentMode,
            source: "transaction",
            date: txDate,
          });
        }

        await recalculateMemberLedgerUnlocked(member._id);
        return CafeteriaTransaction.findById(created._id).lean();
      });
    } catch (txErr) {
      await rollbackStockDeltas(deducted.map((d) => ({ itemId: d.itemId, delta: -d.qty })));
      throw txErr;
    }

    await processDailyCafeteriaRevenue(txDate).catch(console.error);
    const body = { success: true, data: finalTransaction };
    saveIdempotency(clientRequestId, 201, body);
    return res.status(201).json(body);
  } catch (err) {
    return fmtError(res, err);
  }
};

export const payCafeteriaBalance = async (req, res) => {
  try {
    const { id: memberId } = req.params;
    const { amount, paymentMode = "Cash", date, clientRequestId } = req.body;

    const cached = checkIdempotency(clientRequestId);
    if (cached) {
      return res.status(cached.status).json(cached.body);
    }

    let paymentAmount = round2(Number(amount));
    if (Number.isNaN(paymentAmount) || paymentAmount <= 0) {
      return res.status(400).json({ success: false, message: "Valid payment amount greater than 0 is required" });
    }

    const rawMode = String(paymentMode || "Cash").trim();
    const mode = rawMode.toLowerCase() === "gpay" ? "GPay" : "Cash";
    const payDate = parseCafeteriaTimestamp(date);
    const initialAmount = paymentAmount;

    const result = await withMemberLock(memberId, async () => {
      // Ensure ledger is up-to-date first
      await recalculateMemberLedgerUnlocked(memberId);

      const allTx = await CafeteriaTransaction.find({
        member: memberId,
        transactionType: { $ne: "admin" },
      }).sort({ transactionDate: 1, createdAt: 1, _id: 1 });

      if (allTx.length === 0) {
        return { error: { status: 404, message: "No cafeteria transactions found for this member" } };
      }

      // Apply FIFO across all open transactions (Unpaid or Partially Paid)
      const plannedPayments = [];
      for (const t of allTx) {
        if (paymentAmount <= 0.001) break;
        const balanceDue = round2(Math.max(0, (t.totalAmount || 0) - (t.paidAmount || 0)));
        if (balanceDue > 0.001) {
          const applyAmount = round2(Math.min(balanceDue, paymentAmount));
          paymentAmount = round2(paymentAmount - applyAmount);
          plannedPayments.push({ transactionId: t._id, amount: applyAmount });
        }
      }

      // If leftover payment remains (overpayment -> advance credit), attach to most recent tx
      if (paymentAmount > 0.001) {
        const mostRecentTx = allTx[allTx.length - 1];
        const existingPlan = plannedPayments.find((p) => String(p.transactionId) === String(mostRecentTx._id));
        if (existingPlan) {
          existingPlan.amount = round2(existingPlan.amount + paymentAmount);
        } else {
          plannedPayments.push({ transactionId: mostRecentTx._id, amount: paymentAmount });
        }
      }

      for (const entry of plannedPayments) {
        await CafeteriaPayment.create({
          transactionId: entry.transactionId,
          member: memberId,
          amount: entry.amount,
          mode,
          source: "balance_payment",
          date: payDate,
        });
      }

      const ledger = await recalculateMemberLedgerUnlocked(memberId);
      return { ledger };
    });

    if (result.error) {
      return res.status(result.error.status).json({ success: false, message: result.error.message });
    }

    await processDailyCafeteriaRevenue(payDate).catch(console.error);

    const body = {
      success: true,
      balance: result.ledger.balance,
      message: `₹${initialAmount.toLocaleString("en-IN")} cafeteria payment recorded successfully`,
    };
    saveIdempotency(clientRequestId, 200, body);
    return res.status(200).json(body);
  } catch (err) {
    return fmtError(res, err);
  }
};

export const getDashboard = async (req, res) => {
  try {
    const [items, transactions, allPayments] = await Promise.all([
      CafeteriaStock.find().sort({ itemName: 1 }).lean(),
      CafeteriaTransaction.find().sort({ transactionDate: -1, createdAt: -1, _id: -1 }).lean(),
      CafeteriaPayment.find().lean(),
    ]);

    const memberTxIds = new Set(transactions.filter((t) => t.transactionType !== "admin").map((t) => String(t._id)));
    const validPayments = allPayments.filter((p) => memberTxIds.has(String(p.transactionId)));

    // Per-member net balance (so advance credits never create false pending)
    const memberBalances = {};
    transactions.forEach((t) => {
      if (t.transactionType === "admin" || !t.member) return;
      const key = String(t.member);
      memberBalances[key] = round2((memberBalances[key] || 0) + (t.paidAmount || 0) - (t.previousBalanceUsed || 0) - (t.totalAmount || 0));
    });
    const totalPending = round2(
      Object.values(memberBalances).reduce((s, bal) => s + (bal < -0.009 ? Math.abs(bal) : 0), 0)
    );
    const totalExtraAmount = round2(
      Object.values(memberBalances).reduce((s, bal) => s + (bal > 0.009 ? bal : 0), 0)
    );

    const memberTxs = transactions.filter((t) => t.transactionType !== "admin");
    const summary = {
      totalTransactions: transactions.length,
      paidCount: memberTxs.filter((t) => t.paymentStatus === "Paid").length,
      partiallyPaidCount: memberTxs.filter((t) => t.paymentStatus === "Partially Paid").length,
      unpaidCount: memberTxs.filter((t) => t.paymentStatus === "Unpaid").length,
      totalAmount: round2(memberTxs.reduce((sum, t) => sum + (t.totalAmount || 0), 0)),
      totalCollected: round2(validPayments.reduce((sum, p) => sum + (p.amount || 0), 0)),
      totalPending,
      totalExtraAmount,
      paidVsUnpaid: [
        { label: "Paid", value: memberTxs.filter((t) => t.paymentStatus === "Paid").length },
        { label: "Partially Paid", value: memberTxs.filter((t) => t.paymentStatus === "Partially Paid").length },
        { label: "Unpaid", value: memberTxs.filter((t) => t.paymentStatus === "Unpaid").length },
      ],
      itemConsumption: [],
      itemRevenue: [],
      extraCollected: [],
      dailyRevenue: [],
    };

    const consumptionByItem = {};
    const revenueByItem = {};
    const extraByItem = {};
    const dailyMap = {};

    transactions.forEach((t) => {
      const txItems = Array.isArray(t.items) && t.items.length > 0
        ? t.items
        : t.itemName
        ? [{ itemName: t.itemName, quantity: t.quantity || 0, amount: t.itemAmount || 0 }]
        : [];

      txItems.forEach((it) => {
        if (!it.itemName) return;
        consumptionByItem[it.itemName] = (consumptionByItem[it.itemName] || 0) + (it.quantity || 0);
        if (t.transactionType !== "admin") {
          revenueByItem[it.itemName] = round2((revenueByItem[it.itemName] || 0) + (it.amount || 0));
        }
      });

      if (t.itemName && (t.extraAmount || 0) > 0) {
        extraByItem[t.itemName] = round2((extraByItem[t.itemName] || 0) + (t.extraAmount || 0));
      }
    });

    validPayments.forEach((p) => {
      const dayKey = getLocalDateString(p.date);
      dailyMap[dayKey] = round2((dailyMap[dayKey] || 0) + (p.amount || 0));
    });

    summary.itemConsumption = Object.entries(consumptionByItem).map(([itemName, value]) => ({ itemName, value }));
    summary.itemRevenue = Object.entries(revenueByItem).map(([itemName, value]) => ({ itemName, value }));
    summary.extraCollected = Object.entries(extraByItem).map(([itemName, value]) => ({ itemName, value }));
    summary.dailyRevenue = Object.entries(dailyMap)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, amount]) => ({ date, amount }));

    return res.status(200).json({ success: true, data: { items, transactions, payments: validPayments, summary } });
  } catch (err) {
    return fmtError(res, err);
  }
};

export const deleteTransaction = async (req, res) => {
  try {
    const existing = await CafeteriaTransaction.findById(req.params.id).lean();
    if (!existing) return res.status(404).json({ success: false, message: "Transaction not found" });

    const lockKey = existing.member ? String(existing.member) : "__admin__";
    const affectedBusinessDates = new Set();

    await withMemberLock(lockKey, async () => {
      const transaction = await CafeteriaTransaction.findById(req.params.id);
      if (!transaction) return;

      const deletedPayments = await CafeteriaPayment.find({ transactionId: transaction._id }).lean();
      if (transaction.transactionDate) affectedBusinessDates.add(getLocalDateString(transaction.transactionDate));
      deletedPayments.forEach((p) => {
        if (p.date) affectedBusinessDates.add(getLocalDateString(p.date));
      });

      // Refund stock atomically to inventory
      if (Array.isArray(transaction.items) && transaction.items.length > 0) {
        for (const reqItem of transaction.items) {
          if (reqItem.itemId && (reqItem.quantity || 0) > 0) {
            await CafeteriaStock.updateOne({ _id: reqItem.itemId }, { $inc: { quantity: reqItem.quantity } });
          }
        }
      } else if (transaction.item && (transaction.quantity || 0) > 0) {
        await CafeteriaStock.updateOne({ _id: transaction.item }, { $inc: { quantity: transaction.quantity } });
      }

      await CafeteriaPayment.deleteMany({ transactionId: transaction._id });
      await moveToRecycleBin(CafeteriaTransaction, transaction._id, "CafeteriaTransaction", req.user?._id);

      if (transaction.member && transaction.transactionType !== "admin") {
        await recalculateMemberLedgerUnlocked(transaction.member);
      }
    });

    for (const bDate of affectedBusinessDates) {
      await processDailyCafeteriaRevenue(bDate).catch(console.error);
    }

    return res.status(200).json({ success: true, message: "Transaction deleted successfully" });
  } catch (err) {
    return fmtError(res, err);
  }
};

export const deleteAllTransactions = async (req, res) => {
  try {
    const transactions = await CafeteriaTransaction.find();

    const stockRefunds = {};
    for (const t of transactions) {
      if (t.items && t.items.length > 0) {
        for (const reqItem of t.items) {
          if (reqItem.itemId) {
            stockRefunds[reqItem.itemId] = (stockRefunds[reqItem.itemId] || 0) + (reqItem.quantity || 0);
          }
        }
      } else if (t.item) {
        stockRefunds[t.item] = (stockRefunds[t.item] || 0) + (t.quantity || 0);
      }
    }

    const bulkOps = Object.keys(stockRefunds).map((itemId) => ({
      updateOne: {
        filter: { _id: itemId },
        update: { $inc: { quantity: stockRefunds[itemId] } },
      },
    }));
    if (bulkOps.length > 0) {
      await CafeteriaStock.bulkWrite(bulkOps);
    }

    await CafeteriaPayment.deleteMany({});
    await CafeteriaTransaction.deleteMany({});

    const revs = await CafeteriaDailyRevenue.find();
    const incomeIds = revs.map((r) => r.incomeRecordId);
    await Income.deleteMany({ _id: { $in: incomeIds } });
    await CafeteriaDailyRevenue.deleteMany({});

    return res.status(200).json({ success: true, message: "All transaction history deleted successfully" });
  } catch (err) {
    return fmtError(res, err);
  }
};

export const updateTransaction = async (req, res) => {
  try {
    const { items: rawItems, quantity, additionalPayment, paymentMode, paymentDate, clientRequestId } = req.body;
    const cached = checkIdempotency(clientRequestId);
    if (cached) {
      return res.status(cached.status).json(cached.body);
    }

    const existing = await CafeteriaTransaction.findById(req.params.id).lean();
    if (!existing) return res.status(404).json({ success: false, message: "Transaction not found" });

    const lockKey = existing.member ? String(existing.member) : "__admin__";
    const affectedBusinessDates = new Set();

    const outcome = await withMemberLock(lockKey, async () => {
      const transaction = await CafeteriaTransaction.findById(req.params.id);
      if (!transaction) return { error: { status: 404, message: "Transaction not found" } };

      const isAdminTx = transaction.transactionType === "admin" || transaction.paymentStatus === "Admin";
      if (transaction.transactionDate) affectedBusinessDates.add(getLocalDateString(transaction.transactionDate));

      // Validate payment BEFORE mutating stock
      let addedPayment = 0;
      if (additionalPayment !== undefined && additionalPayment !== "" && additionalPayment !== null) {
        addedPayment = round2(Number(additionalPayment));
        if (Number.isNaN(addedPayment) || addedPayment < 0) {
          return { error: { status: 400, message: "Invalid additional payment amount" } };
        }
        if (addedPayment > 0) {
          if (isAdminTx) {
            return { error: { status: 400, message: "Admin consumption transactions cannot receive payments" } };
          }
          if (!["Cash", "GPay"].includes(paymentMode)) {
            return { error: { status: 400, message: "Valid payment mode (Cash, GPay) is required when paying an amount" } };
          }
        }
      }

      // Resolve item updates (supports full `items` array OR legacy single-item `quantity`)
      let targetItemSpecs = null;
      if (Array.isArray(rawItems)) {
        if (rawItems.length === 0) {
          return { error: { status: 400, message: "Transaction must contain at least one item" } };
        }
        targetItemSpecs = [];
        for (const it of rawItems) {
          const qty = Number(it.quantity);
          if (!it.itemId || !qty || Number.isNaN(qty) || qty <= 0) {
            return { error: { status: 400, message: "All items must have a valid quantity greater than 0" } };
          }
          targetItemSpecs.push({ itemId: String(it.itemId), qty });
        }
      } else if (quantity !== undefined) {
        const newQty = Number(quantity);
        if (!newQty || Number.isNaN(newQty) || newQty <= 0) {
          return { error: { status: 400, message: "Quantity must be greater than 0" } };
        }
        if (Array.isArray(transaction.items) && transaction.items.length > 0) {
          targetItemSpecs = transaction.items.map((it, idx) => ({
            itemId: String(it.itemId),
            qty: idx === 0 ? newQty : Number(it.quantity),
          }));
        } else if (transaction.item) {
          targetItemSpecs = [{ itemId: String(transaction.item), qty: newQty }];
        } else {
          return { error: { status: 400, message: "Associated stock item not found" } };
        }
      }

      if (targetItemSpecs) {
        // Compute old quantities and unit prices per item
        const oldQtyByItem = new Map();
        const oldUnitPriceByItem = new Map();
        if (Array.isArray(transaction.items) && transaction.items.length > 0) {
          for (const it of transaction.items) {
            const id = String(it.itemId);
            oldQtyByItem.set(id, (oldQtyByItem.get(id) || 0) + Number(it.quantity || 0));
            if (it.quantity > 0 && !oldUnitPriceByItem.has(id)) {
              oldUnitPriceByItem.set(id, Number(it.amount || 0) / Number(it.quantity));
            }
          }
        } else if (transaction.item) {
          const id = String(transaction.item);
          oldQtyByItem.set(id, Number(transaction.quantity || 0));
          if ((transaction.quantity || 0) > 0) {
            oldUnitPriceByItem.set(id, Number(transaction.itemAmount ?? transaction.totalAmount ?? 0) / Number(transaction.quantity));
          }
        }

        const newQtyByItem = new Map();
        for (const spec of targetItemSpecs) {
          newQtyByItem.set(spec.itemId, (newQtyByItem.get(spec.itemId) || 0) + spec.qty);
        }

        // Check if items and quantities are completely unchanged (allows payment-only edits even if stock item was later deleted)
        const itemsUnchanged =
          oldQtyByItem.size === newQtyByItem.size &&
          [...oldQtyByItem.entries()].every(([id, q]) => newQtyByItem.get(id) === q);

        if (!itemsUnchanged) {
          const allIds = [...new Set([...oldQtyByItem.keys(), ...newQtyByItem.keys()])];
          const stockDocs = await CafeteriaStock.find({ _id: { $in: allIds } });
          const stockMap = new Map(stockDocs.map((s) => [String(s._id), s]));

          // Compute stock deltas (+delta means deduct more from stock; -delta means return to stock)
          const deltas = [];
          for (const id of allIds) {
            const oldQ = oldQtyByItem.get(id) || 0;
            const newQ = newQtyByItem.get(id) || 0;
            const delta = newQ - oldQ;
            const stockItem = stockMap.get(id);
            if (newQ > 0 && !stockItem) {
              return { error: { status: 404, message: `Associated stock item ${id} not found` } };
            }
            if (delta > 0 && stockItem.quantity < delta) {
              return {
                error: {
                  status: 400,
                  message: `Only ${stockItem.quantity} ${stockItem.unit || "units"} of ${stockItem.itemName} available in stock`,
                },
              };
            }
            if (delta !== 0 && stockItem) {
              deltas.push({ itemId: id, delta });
            }
          }

          // Apply atomic stock adjustments with compensating rollback on failure
          const applied = [];
          for (const { itemId, delta } of deltas) {
            if (delta > 0) {
              const updated = await CafeteriaStock.findOneAndUpdate(
                { _id: itemId, quantity: { $gte: delta } },
                { $inc: { quantity: -delta } },
                { new: true }
              );
              if (!updated) {
                await rollbackStockDeltas(applied.map((a) => ({ itemId: a.itemId, delta: -a.delta })));
                const latest = await CafeteriaStock.findById(itemId);
                return {
                  error: {
                    status: 400,
                    message: latest
                      ? `Only ${latest.quantity} ${latest.unit || "units"} of ${latest.itemName} available in stock`
                      : "Stock item unavailable",
                  },
                };
              }
              applied.push({ itemId, delta: -delta }); // stock delta applied was -delta
            } else {
              await CafeteriaStock.updateOne({ _id: itemId }, { $inc: { quantity: Math.abs(delta) } });
              applied.push({ itemId, delta: Math.abs(delta) });
            }
          }

          // Build updated processedItems & totalAmount
          let newTotal = 0;
          const nextItems = targetItemSpecs.map(({ itemId, qty }) => {
            const stockItem = stockMap.get(itemId);
            const unitPrice = oldUnitPriceByItem.has(itemId)
              ? oldUnitPriceByItem.get(itemId)
              : Number(stockItem.costPerUnit || 0);
            const amt = round2(unitPrice * qty);
            newTotal = round2(newTotal + amt);
            return {
              itemId: stockItem._id,
              itemName: stockItem.itemName,
              quantity: qty,
              amount: amt,
            };
          });

          transaction.items = nextItems;
          transaction.item = nextItems[0]?.itemId;
          transaction.itemName = nextItems[0]?.itemName;
          transaction.quantity = nextItems[0]?.quantity;
          transaction.itemAmount = nextItems[0]?.amount;
          transaction.totalAmount = isAdminTx ? 0 : newTotal;
          await transaction.save();
        }
      }

      if (addedPayment > 0) {
        const payDate = parseCafeteriaTimestamp(paymentDate);
        affectedBusinessDates.add(getLocalDateString(payDate));
        await CafeteriaPayment.create({
          transactionId: transaction._id,
          member: transaction.member,
          amount: addedPayment,
          mode: paymentMode,
          source: "edit",
          date: payDate,
        });
      }

      if (!isAdminTx && transaction.member) {
        await recalculateMemberLedgerUnlocked(transaction.member);
      }

      const fresh = await CafeteriaTransaction.findById(transaction._id).lean();
      return { data: fresh };
    });

    if (outcome.error) {
      return res.status(outcome.error.status).json({ success: false, message: outcome.error.message });
    }

    for (const bDate of affectedBusinessDates) {
      await processDailyCafeteriaRevenue(bDate).catch(console.error);
    }

    const body = { success: true, data: outcome.data };
    saveIdempotency(clientRequestId, 200, body);
    return res.status(200).json(body);
  } catch (err) {
    return fmtError(res, err);
  }
};
