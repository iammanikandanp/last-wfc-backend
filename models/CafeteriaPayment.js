import mongoose from "mongoose";

const cafeteriaPaymentSchema = new mongoose.Schema(
  {
    transactionId: { type: mongoose.Schema.Types.ObjectId, ref: "CafeteriaTransaction", required: true },
    member: { type: mongoose.Schema.Types.ObjectId, ref: "Registra" },
    amount: { type: Number, required: true, min: 0 },
    mode: { type: String, enum: ["Cash", "GPay"], required: true },
    source: { type: String, enum: ["transaction", "edit", "balance_payment"], default: "transaction" },
    date: { type: Date, default: Date.now }
  },
  { timestamps: true }
);

cafeteriaPaymentSchema.index({ transactionId: 1 });
cafeteriaPaymentSchema.index({ date: -1 });

export const CafeteriaPayment = mongoose.model("CafeteriaPayment", cafeteriaPaymentSchema);
