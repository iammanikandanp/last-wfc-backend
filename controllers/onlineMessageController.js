import { OnlineMessage } from "../models/OnlineMessage.js";

/**
 * Retrieve the single persistent Online Members broadcast message/link.
 */
export const getOnlineMessage = async (_req, res) => {
  try {
    const doc = await OnlineMessage.findOne({ key: "default" }).lean();
    return res.status(200).json({
      success: true,
      data: { message: doc?.message || "", updatedAt: doc?.updatedAt || null },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * Save or update the persistent Online Members message/link.
 */
export const upsertOnlineMessage = async (req, res) => {
  try {
    const cleanMessage = String(req.body?.message ?? "").trim();
    if (!cleanMessage) {
      return res.status(400).json({ success: false, message: "Message cannot be empty" });
    }

    const doc = await OnlineMessage.findOneAndUpdate(
      { key: "default" },
      { $set: { message: cleanMessage, updatedBy: req.user?._id || null } },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    ).lean();

    return res.status(200).json({
      success: true,
      data: { message: doc.message, updatedAt: doc.updatedAt },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * Delete/clear the saved Online Members message/link.
 */
export const deleteOnlineMessage = async (_req, res) => {
  try {
    await OnlineMessage.deleteOne({ key: "default" });
    return res.status(200).json({
      success: true,
      data: { message: "" },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};
