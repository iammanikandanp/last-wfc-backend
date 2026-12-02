import mongoose from "mongoose";

const regPaymentSchema = new mongoose.Schema(
  {
    registrationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Registra",
      required: true,
    },
    memberName:  { type: String, required: true },
    memberPhone: { type: String },
    memberEmail: { type: String },
    package:     { type: String, required: true },
    amount:      { type: Number, required: true },
    discount:    { type: Number, default: 0 },
    finalAmount: { type: Number, required: true },
    paymentMode: {
      type: String,
      enum: ["cash", "upi", "card"],
      required: true,
    },
    paymentStatus: {
      type: String,
      enum: ["completed", "pending", "failed"],
      default: "completed",
    },
    renewalDate: { type: Date },
    duration: { type: Number },
    invoiceNo:   { type: String, unique: true },
    startDate:   { type: Date },
    endDate:     { type: Date },
    issuedDate:  { type: Date },
    pdfUrl:        { type: String, default: "" }, // Cloudinary PDF URL
    paymentType:   { type: String, enum: ["full", "partly"], default: "full" },
    isRenewal: { type: Boolean, default: false },
    advanceAmount: { type: Number, default: 0 },  // amount paid now
    balanceAmount: { type: Number, default: 0 },  // remaining due
    transactionId: { type: String },
    writtenOff:           { type: Boolean, default: false }, // balance permanently waived
    writtenOffAt:         { type: Date },
    writtenOffAmount:     { type: Number, default: 0 },      // written-off balance preserved on restore
    restoredFromWriteOff: { type: Boolean, default: false },
    restoredAt:           { type: Date },
    nextDueDate:   { type: Date },
    dueDate:       { type: Date },
    paymentHistory: [
      {
        amount: { type: Number, required: true },
        type: { type: String, enum: ["payment", "writeoff", "restore"], default: "payment" },
        paymentMode: { type: String, required: true },
        date: { type: Date, default: Date.now },
        recordedAt: { type: Date, default: Date.now },
        recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        note: { type: String, default: "" },
      }
    ],
  },
  { timestamps: true }
);

export const RegPayment = mongoose.model("RegPayment", regPaymentSchema);