import express from "express";
import multer from "multer";
import parser from "../middleware/multer.js";

// ── Auth ──────────────────────────────────────────────────────────────────────
import { protect, authorize } from "../middleware/auth.js";
import {
  registerUser,
  loginUser,
  getCurrentUser,
  forgotPassword,
  resetPassword,
  updateProfile,
  getAllUsers,
} from "../controllers/authController.js";
import { memberLogin } from "../controllers/memberAuthController.js";

// ── Feature Controllers ───────────────────────────────────────────────────────
import { deletereg, fetch, fetchOne, register, updatereg } from "../controllers/control.js";
import { holdMember, unholdMember, getMemberHoldHistory } from "../controllers/memberHoldController.js";
import {
  createRegPayment,
  getAllRegPayments,
  getRegPaymentsByMember,
  getRevenueSummary,
  patchPdfUrl,
  updateRegPayment,
  deleteRegPayment,
  collectPaymentInstallment,
} from "../controllers/regPaymentController.js";
import {
  createRegDietPlan,
  getAllRegDietPlans,
  getRegDietPlanByMember,
  updateRegDietPlan,
  deleteRegDietPlan,
} from "../controllers/regDietPlanController.js";
import {
  importAttendance,
  getAllAttendance,
  getAttendanceByRegistration,
  getAvailableMonths,
  linkAttendanceId,
  deleteAllAttendance,
} from "../controllers/xlsAttendanceController.js";
import { sendInvoiceEmail } from "../controllers/emailController.js";
import { uploadInvoicePdf, pdfUpload } from "../controllers/uploadPdfController.js";
import { viewInvoice } from "../controllers/invoiceViewController.js";
import {
  createLead,
  getAllLeads,
  updateLead,
  deleteLead,
  getLeadStats,
  getLeadStatuses,
  createLeadStatus,
  deleteLeadStatus,
} from "../controllers/leadController.js";
import {
  importDietCSV,
  getDietByMember,
  getAllDietsByMember,
  updateDiet,
  updateDietDay,
  deleteDiet,
} from "../controllers/memberDietController.js";
import {
  createRegWorkoutPlan,
  getAllRegWorkoutPlans,
  getRegWorkoutPlanByMember,
  updateRegWorkoutPlan,
  deleteRegWorkoutPlan,
} from "../controllers/regWorkoutPlanController.js";
import {
  importWorkoutCSV,
  getWorkoutByMember,
  getAllWorkoutsByMember,
  updateWorkout,
  updateWorkoutDay,
  deleteWorkout,
} from "../controllers/memberWorkoutController.js";
import { proxyGSheetCSV } from "../controllers/gsheetProxyController.js";
import {
  createExpense,
  getAllExpenses,
  getExpenseById,
  updateExpense,
  deleteExpense,
  getExpenseSummary,
} from "../controllers/expenseController.js";
import {
  createCategory,
  getAllCategories,
  updateCategory,
  deleteCategory,
} from "../controllers/expenseCategoryController.js";
import {
  createIncomeCategory,
  getAllIncomeCategories,
  updateIncomeCategory,
  deleteIncomeCategory,
} from "../controllers/incomeCategoryController.js";
import {
  createIncome,
  getAllIncomes,
  getIncomeById,
  updateIncome,
  deleteIncome,
} from "../controllers/incomeController.js";
import {
  createBlockEntry,
  getAllBlockEntries,
  deleteBlockEntry,
} from "../controllers/blockListController.js";
import {
  getAllStock,
  createStockItem,
  updateStockItem,
  refillStock,
  getRefillHistory,
  getConsumptionByDate,
  createConsumption,
  getCafeteriaDashboard,
  deleteStockItem,
} from "../controllers/cafeteriaController.js";
import {
  getTransactions,
  createTransaction,
  updateTransaction,
  getDashboard,
  getMemberBalance,
  getPendingMembers,
  deleteTransaction,
  deleteAllTransactions,
  payCafeteriaBalance,
} from "../controllers/cafeteriaNewController.js";
import {
  createProgressRecord,
  getProgressByMember,
  deleteProgressRecord,
} from "../controllers/memberProgressController.js";
import {
  createWeightHistoryEntry,
  getWeightHistoryByMember,
  getLatestWeightHistoryByMember,
  deleteWeightHistoryEntry,
} from "../controllers/weightHistoryController.js";
import {
  createHealthRecord,
  getHealthRecordsByMember,
  getLatestHealthRecordByMember,
  deleteHealthRecord,
} from "../controllers/healthRecordController.js";

import {
  createSession,
  getSessionsByMember,
  deleteSession,
} from "../controllers/progressPhotoSessionController.js";

import {
  getRecycleBin,
  restoreItem,
} from "../controllers/recycleBinController.js";

import {
  getOnlineMessage,
  upsertOnlineMessage,
  deleteOnlineMessage,
} from "../controllers/onlineMessageController.js";

const router = express.Router();

// Multer for receipt image uploads (memory storage → manual Cloudinary upload)
const receiptUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB
  fileFilter: (_req, file, cb) => {
    const ok = /^image\/(jpeg|jpg|png|webp|gif)$/i.test(file.mimetype);
    ok ? cb(null, true) : cb(new Error("Only image files are allowed for receipts"), false);
  },
});

// CSV files → in-memory buffer
const csvUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
  fileFilter: (_req, file, cb) => {
    if (file.mimetype === "text/csv" || file.originalname.endsWith(".csv")) {
      cb(null, true);
    } else {
      cb(new Error("Only .csv files are allowed"), false);
    }
  },
});

// ─────────────────────────────────────────────────────────────────────────────
// PUBLIC ROUTES  (no token required)
// ─────────────────────────────────────────────────────────────────────────────

// ── Auth ──────────────────────────────────────────────────────────────────────
router.post("/auth/register",       registerUser);
router.post("/auth/login",          loginUser);
router.post("/member/auth/login",   memberLogin);
router.post("/auth/forgot-password", forgotPassword);
router.post("/auth/reset-password", resetPassword);

// ── Public invoice viewer (shared via WhatsApp) ───────────────────────────────
router.get("/invoice/:id", viewInvoice);


// ─────────────────────────────────────────────────────────────────────────────
// PROTECTED ROUTES  (Bearer token required on every request below)
// ─────────────────────────────────────────────────────────────────────────────
router.use(protect);   // ← all routes defined after this line require a valid JWT

// ── Auth (current user) ───────────────────────────────────────────────────────
router.get("/auth/me",              getCurrentUser);
router.put("/auth/profile",         parser.single("profilePhoto"), updateProfile);
router.get("/auth/users",           authorize("admin"), getAllUsers);

// ── Registration ──────────────────────────────────────────────────────────────
router.post(
  "/register",
  authorize("admin", "trainer"),
  parser.fields([
    { name: "profileImage",   maxCount: 1 },
    { name: "frontBodyImage", maxCount: 1 },
    { name: "sideBodyImage",  maxCount: 1 },
    { name: "backBodyImage",  maxCount: 1 },
  ]),
  register
);
router.get("/fetch",        authorize("admin", "trainer"), fetch);
router.get("/fetchone/:id", fetchOne);   // controller enforces member ownership
router.post(
  "/update/:id",
  authorize("admin", "trainer"),
  parser.fields([
    { name: "profileImage",   maxCount: 1 },
    { name: "frontBodyImage", maxCount: 1 },
    { name: "sideBodyImage",  maxCount: 1 },
    { name: "backBodyImage",  maxCount: 1 },
  ]),
  updatereg
);
router.post("/delete/:id", authorize("admin"), deletereg);
router.post("/members/:id/hold", authorize("admin"), holdMember);
router.post("/members/:id/unhold", authorize("admin"), unholdMember);
router.get("/members/:id/hold-history", authorize("admin", "trainer"), getMemberHoldHistory);

// ── Payments ──────────────────────────────────────────────────────────────────
router.post("/reg-payments", (req, res, next) => {
  if (req.user.role === "admin") return next();
  if (req.user.role === "trainer" && req.user.canManagePayments) return next();
  return res.status(403).json({ success: false, message: "Not authorized to create payments" });
}, createRegPayment);
router.get("/reg-payments",                 authorize("admin", "trainer"), getAllRegPayments);
router.get("/reg-payments/revenue/summary", authorize("admin"),            getRevenueSummary);
router.get("/reg-payments/member/:id",      getRegPaymentsByMember);  // controller enforces member ownership
router.patch("/reg-payments/pdf/:id",       authorize("admin", "trainer"), patchPdfUrl);
router.put("/reg-payments/:id", (req, res, next) => {
  if (req.user.role === "admin") return next();
  if (req.user.role === "trainer" && req.user.canManagePayments) return next();
  return res.status(403).json({ success: false, message: "Not authorized to update payments" });
}, updateRegPayment);
router.post("/reg-payments/:id/collect", authorize("admin"), collectPaymentInstallment);
router.delete("/reg-payments/:id",          authorize("admin"), deleteRegPayment);

// ── RegDiet Plans ─────────────────────────────────────────────────────────────
router.post("/reg-diet-plans",           authorize("admin", "trainer"), createRegDietPlan);
router.get("/reg-diet-plans",            authorize("admin", "trainer"), getAllRegDietPlans);
router.get("/reg-diet-plans/member/:id", getRegDietPlanByMember);
router.put("/reg-diet-plans/:id",        authorize("admin", "trainer"), updateRegDietPlan);
router.delete("/reg-diet-plans/:id",     authorize("admin", "trainer"), deleteRegDietPlan);

// ── Member Diet CSV ───────────────────────────────────────────────────────────
router.post("/member-diet/import",              authorize("admin", "trainer"), csvUpload.single("file"), importDietCSV);
router.get("/member-diet/member/:memberId",     getDietByMember);
router.get("/member-diet/member/:memberId/all", getAllDietsByMember);
router.put("/member-diet/:id",                  authorize("admin", "trainer"), updateDiet);
router.put("/member-diet/:id/day/:dayId",       authorize("admin", "trainer"), updateDietDay);
router.delete("/member-diet/:id",               authorize("admin", "trainer"), deleteDiet);

// ── RegWorkout Plans ──────────────────────────────────────────────────────────
router.post("/reg-workout-plans",           authorize("admin", "trainer"), createRegWorkoutPlan);
router.get("/reg-workout-plans",            authorize("admin", "trainer"), getAllRegWorkoutPlans);
router.get("/reg-workout-plans/member/:id", getRegWorkoutPlanByMember);
router.put("/reg-workout-plans/:id",        authorize("admin", "trainer"), updateRegWorkoutPlan);
router.delete("/reg-workout-plans/:id",     authorize("admin", "trainer"), deleteRegWorkoutPlan);

// ── Google Sheet CSV Proxy ────────────────────────────────────────────────────
router.get("/proxy/gsheet-csv", proxyGSheetCSV);

// ── Attendance ────────────────────────────────────────────────────────────────
router.post("/xls-attendance/import",    authorize("admin", "trainer"), importAttendance);
router.get("/xls-attendance",            authorize("admin", "trainer"), getAllAttendance);
router.get("/xls-attendance/months",     authorize("admin", "trainer"), getAvailableMonths);
router.get("/xls-attendance/member/:id", getAttendanceByRegistration);
router.post("/xls-attendance/link",      authorize("admin", "trainer"), linkAttendanceId);
router.delete("/xls-attendance",         authorize("admin"),            deleteAllAttendance);

// ── Member Workout CSV ────────────────────────────────────────────────────────
router.post("/member-workout/import",              authorize("admin", "trainer"), csvUpload.single("file"), importWorkoutCSV);
router.get("/member-workout/member/:memberId",     getWorkoutByMember);
router.get("/member-workout/member/:memberId/all", getAllWorkoutsByMember);
router.put("/member-workout/:id",                  authorize("admin", "trainer"), updateWorkout);
router.put("/member-workout/:id/day/:dayId",       authorize("admin", "trainer"), updateWorkoutDay);
router.delete("/member-workout/:id",               authorize("admin", "trainer"), deleteWorkout);

// ── Leads ─────────────────────────────────────────────────────────────────────
router.post("/leads",       authorize("admin", "trainer"), parser.single("profileImage"), createLead);
router.get("/leads/stats",  authorize("admin", "trainer"), getLeadStats);
router.get("/leads/statuses",  authorize("admin", "trainer"), getLeadStatuses);
router.post("/leads/statuses", authorize("admin", "trainer"), createLeadStatus);
router.delete("/leads/statuses/:name", authorize("admin", "trainer"), deleteLeadStatus);
router.get("/leads",        authorize("admin", "trainer"), getAllLeads);
router.put("/leads/:id",    authorize("admin", "trainer"), parser.single("profileImage"), updateLead);
router.delete("/leads/:id", authorize("admin"),            deleteLead);

// ── Email ─────────────────────────────────────────────────────────────────────
router.post("/send-email", authorize("admin", "trainer"), sendInvoiceEmail);

// ── PDF Upload (signed Cloudinary upload via backend) ─────────────────────────
router.post("/upload-pdf", authorize("admin", "trainer"), pdfUpload.single("file"), uploadInvoicePdf);

// ── Expense Categories ────────────────────────────────────────────────────────
router.post("/expense-categories",       authorize("admin"), createCategory);
router.get("/expense-categories",        authorize("admin"), getAllCategories);
router.put("/expense-categories/:id",    authorize("admin"), updateCategory);
router.delete("/expense-categories/:id", authorize("admin"), deleteCategory);

// ── Expenses ──────────────────────────────────────────────────────────────────
router.get("/expenses/summary",  authorize("admin"), getExpenseSummary);
router.get("/expenses",          authorize("admin"), getAllExpenses);
router.get("/expenses/:id",      authorize("admin"), getExpenseById);
router.post("/expenses",         authorize("admin"), receiptUpload.single("receipt"), createExpense);
router.put("/expenses/:id",      authorize("admin"), receiptUpload.single("receipt"), updateExpense);
router.delete("/expenses/:id",   authorize("admin"), deleteExpense);

// ── Income Categories ─────────────────────────────────────────────────────────
router.post("/income-categories",       authorize("admin"), createIncomeCategory);
router.get("/income-categories",        authorize("admin"), getAllIncomeCategories);
router.put("/income-categories/:id",    authorize("admin"), updateIncomeCategory);
router.delete("/income-categories/:id", authorize("admin"), deleteIncomeCategory);

// ── Incomes ───────────────────────────────────────────────────────────────────
router.get("/incomes",      authorize("admin"), getAllIncomes);
router.get("/incomes/:id",  authorize("admin"), getIncomeById);
router.post("/incomes",     authorize("admin"), createIncome);
router.put("/incomes/:id",  authorize("admin"), updateIncome);
router.delete("/incomes/:id", authorize("admin"), deleteIncome);

// ── Block List ────────────────────────────────────────────────────────────────
router.post("/block-list",       authorize("admin", "trainer"), createBlockEntry);
router.get("/block-list",        authorize("admin", "trainer"), getAllBlockEntries);
router.delete("/block-list/:id", authorize("admin", "trainer"), deleteBlockEntry);

// ── Cafeteria ─────────────────────────────────────────────────────────────────

router.get("/cafeteria/transactions",       authorize("admin", "trainer"), getTransactions);
router.post("/cafeteria/transactions",      authorize("admin", "trainer"), createTransaction);
router.put("/cafeteria/transactions/:id",   authorize("admin", "trainer"), updateTransaction);
router.delete("/cafeteria/transactions",    authorize("admin"), deleteAllTransactions);
router.delete("/cafeteria/transactions/:id",authorize("admin"), deleteTransaction);
router.get("/cafeteria/dashboard",          authorize("admin", "trainer"), getDashboard);
router.get("/cafeteria/member-balance/:id", getMemberBalance);
router.get("/cafeteria/pending-members",    authorize("admin", "trainer"), getPendingMembers);
router.post("/cafeteria/member-payment/:id", authorize("admin", "trainer"), payCafeteriaBalance);
// Stock management (cafeteriaController)
router.get("/cafeteria/stock",                      authorize("admin", "trainer"), getAllStock);
router.post("/cafeteria/stock",                     authorize("admin", "trainer"), createStockItem);
router.put("/cafeteria/stock/:id",                  authorize("admin", "trainer"), updateStockItem);
router.delete("/cafeteria/stock/:id",               authorize("admin"), deleteStockItem);
router.post("/cafeteria/stock/:id/refill",          authorize("admin", "trainer"), refillStock);
router.get("/cafeteria/stock/refill-history",       authorize("admin", "trainer"), getRefillHistory);
router.get("/cafeteria/consumption",                authorize("admin", "trainer"), getConsumptionByDate);
router.post("/cafeteria/consumption",               authorize("admin", "trainer"), createConsumption);

// ── Member Progress ───────────────────────────────────────────────────────────
router.post("/member-progress",             authorize("admin", "trainer"), createProgressRecord);
router.get("/member-progress/member/:id",   getProgressByMember); // controller enforces member ownership
router.delete("/member-progress/:id",       authorize("admin", "trainer"), deleteProgressRecord);

// ── Progress Photo Sessions ───────────────────────────────────────────────────
router.post(
  "/progress-photo-session",
  authorize("admin", "trainer"),
  parser.fields([
    { name: "frontImage", maxCount: 1 },
    { name: "sideImage", maxCount: 1 },
    { name: "backImage", maxCount: 1 },
  ]),
  createSession
);
router.get("/progress-photo-session/member/:id", getSessionsByMember);
router.delete("/progress-photo-session/:id", authorize("admin"), deleteSession);

// ── Weight History ───────────────────────────────────────────────────────────
router.post("/weight-history",             authorize("admin", "trainer"), createWeightHistoryEntry);
router.get("/weight-history/member/:id",   getWeightHistoryByMember);
router.get("/weight-history/latest/:id",   getLatestWeightHistoryByMember);
router.delete("/weight-history/:id",       authorize("admin", "trainer"), deleteWeightHistoryEntry);

// ── Health Records (Blood Pressure / Sugar) ──────────────────────────────────
router.post("/health-records",                 authorize("admin", "trainer"), createHealthRecord);
router.get("/health-records/member/:id",       getHealthRecordsByMember);
router.get("/health-records/member/latest/:id", getLatestHealthRecordByMember);
router.delete("/health-records/:id",           authorize("admin", "trainer"), deleteHealthRecord);

// ── Recycle Bin ───────────────────────────────────────────────────────────────
router.get("/recycle-bin",           authorize("admin"), getRecycleBin);
router.post("/recycle-bin/:id/restore", authorize("admin"), restoreItem);

// ── Online Members Message ───────────────────────────────────────────────────
router.get("/online-message",    authorize("admin"), getOnlineMessage);
router.put("/online-message",    authorize("admin"), upsertOnlineMessage);
router.delete("/online-message", authorize("admin"), deleteOnlineMessage);

export default router;
