import mongoose from "mongoose";

const onlineMessageSchema = new mongoose.Schema(
  {
    key: { type: String, default: "default", unique: true },
    message: { type: String, default: "" },
    updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  { timestamps: true }
);

export const OnlineMessage = mongoose.model("OnlineMessage", onlineMessageSchema);
