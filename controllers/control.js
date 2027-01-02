import { Registration } from "../models/registration.js";
import { User } from "../models/User.js";
import bcrypt from "bcryptjs";
import { WeightHistory } from "../models/WeightHistory.js";
import { MemberProgress } from "../models/MemberProgress.js";
import { HealthRecord } from "../models/HealthRecord.js";
import { ProgressPhotoSession } from "../models/ProgressPhotoSession.js";
import { moveToRecycleBin } from "../utils/recycle.js";
import { resumeMemberHold } from "./memberHoldController.js";
import {
  computeMembershipStatus,
  parseDobParts,
  isFutureDob,
  calculateAgeFromDOB,
  applyDynamicAge,
} from "../utils/helpers.js";

const normalizeMembershipMode = (val) =>
  String(val || "").trim().toLowerCase() === "online" ? "Online" : "Offline";

const BATCH_OPTIONS_BY_MODE = {
  Online: ["Morning", "Mid Morning", "Evening"],
  Offline: ["Morning", "Evening", "Both"],
};

const normalizeBatch = (val, mode) => {
  const clean = String(val || "").trim();
  if (!clean) return { valid: true, value: "" };
  const allowed = BATCH_OPTIONS_BY_MODE[mode] || BATCH_OPTIONS_BY_MODE.Offline;
  const matched = allowed.find((b) => b.toLowerCase() === clean.toLowerCase());
  return matched ? { valid: true, value: matched } : { valid: false, value: "" };
};

const normalizeUnit = (val, allowed, fallback) => {
  const clean = String(val || "").trim().toLowerCase();
  return allowed.includes(clean) ? clean : fallback;
};

// ── Register ──────────────────────────────────────────────────────────────────
export const register = async (req, res) => {
  try {
    const {
      name, age, gender, emails, height, weight, bmi, bloodGroup,
      heightUnit = "cm", weightUnit = "kg", measurementUnit = "cm",
      issues, description = "", profession, phone, address, pincode,
      packages, duration, services, startDate, endDate,
      bodyFat, waist, neck, hip, chest = "", arm = "", thigh = "",
      sugarLevel, bloodPressure, attendanceId = "",
      personalTraining = "", customWorkout = "", customDiet = "", rehabTherapy = "",
      goal = "",
      membershipMode = "Offline",
      batch = "",
      dateOfBirth = "",
    } = req.body;
    // Exclude sensitive data from logs
    const { dateOfBirth: _dob, password: _pw, ...safeBody } = req.body;
    console.log("Register body:", safeBody);
    console.log("Register Request files:", req.files);

    // Image paths from multer
    const profileImage   = req.files?.profileImage?.[0]?.path   || "";
    const frontBodyImage = req.files?.frontBodyImage?.[0]?.path || "";
    const sideBodyImage  = req.files?.sideBodyImage?.[0]?.path  || "";
    const backBodyImage  = req.files?.backBodyImage?.[0]?.path  || "";

    // if (!name || !age || !gender || !emails) {
    //   return res.status(400).json({ message: "Please provide all required details (name, age, gender, email)" });
    // }

    // Normalize phone and check duplicate
    let normalizedPhone = phone || "";
    if (normalizedPhone) {
      normalizedPhone = normalizedPhone.replace(/\s+/g, "");
      const existingRegistration = await Registration.findOne({ phone: normalizedPhone });
      if (existingRegistration) {
        return res.status(400).json({ message: "Mobile number already exists." });
      }
    }

    // Format DOB if it comes as YYYY-MM-DD and validate
    const cleanDob = String(dateOfBirth || "").trim();
    let formattedDOB = cleanDob;
    let resolvedAge;
    if (cleanDob) {
      if (!parseDobParts(cleanDob)) {
        return res.status(400).json({ message: "Please provide a valid Date of Birth" });
      }
      if (isFutureDob(cleanDob)) {
        return res.status(400).json({ message: "Date of Birth cannot be in the future" });
      }
      resolvedAge = calculateAgeFromDOB(cleanDob);
      if (cleanDob.includes("-")) {
        const parts = cleanDob.slice(0, 10).split("-");
        if (parts.length === 3 && parts[0].length === 4) { // YYYY-MM-DD
          formattedDOB = `${parts[2]}/${parts[1]}/${parts[0]}`;
        }
      }
    }

    // Health status (using DOB-derived resolvedAge)
    let statusLevel = "Normal";
    if (gender === "Male"   && ((resolvedAge || 0) > 40 || bmi > 25 || bodyFat > 20)) statusLevel = "High";
    if (gender === "Female" && ((resolvedAge || 0) > 40 || bmi > 24 || bodyFat > 30)) statusLevel = "High";

    // Hash DOB as password
    let hashedPassword = "";
    if (formattedDOB) {
      const salt = await bcrypt.genSalt(10);
      hashedPassword = await bcrypt.hash(formattedDOB, salt);
    }

    const resolvedMode = normalizeMembershipMode(membershipMode);
    const batchCheck = normalizeBatch(batch, resolvedMode);
    if (!batchCheck.valid) {
      return res.status(400).json({ message: `Invalid batch for ${resolvedMode} mode.` });
    }

    const initialStatus = endDate
      ? computeMembershipStatus(startDate, endDate)
      : "new";

    const resolvedHeightUnit = normalizeUnit(heightUnit, ["cm", "m", "ft", "in"], "cm");
    const resolvedWeightUnit = normalizeUnit(weightUnit, ["kg", "lbs", "g"], "kg");
    const resolvedMeasurementUnit = normalizeUnit(measurementUnit, ["cm", "in"], "cm");

    const newUser = new Registration({
      name, age: resolvedAge, gender, emails, height, weight, bmi, bloodGroup,
      heightUnit: resolvedHeightUnit,
      weightUnit: resolvedWeightUnit,
      measurementUnit: resolvedMeasurementUnit,
      issues, description, profession, phone, address, pincode,
      packages: packages || "",
      duration: duration || "",
      services,
      startDate: startDate || undefined,
      endDate: endDate || undefined,
      bodyFat, waist, neck, hip, chest, arm, thigh, sugarLevel, bloodPressure,
      attendanceId,
      personalTraining, customWorkout, customDiet, rehabTherapy,
      statusLevel,
      status: initialStatus,
      goal,
      membershipMode: resolvedMode,
      batch: batchCheck.value,
      images: { profileImage, frontBodyImage, sideBodyImage, backBodyImage },
      phone: normalizedPhone,
      dateOfBirth: formattedDOB,
      password: hashedPassword,
    });

    const savedUser = await newUser.save();

    if (weight !== undefined && weight !== null && weight !== "") {
      await WeightHistory.create({
        registrationId: savedUser._id,
        memberName: name || "",
        weight: Number(weight),
        recordDate: new Date(startDate || Date.now()),
        recordTime: new Date().toTimeString().slice(0, 5),
        notes: "Initial weight recorded at registration",
        recordType: "initial",
        isInitial: true,
      });
    }

    // Auto-create initial MemberProgress record
    if (height || weight || bodyFat || bmi || waist || neck || hip || chest || arm || thigh) {
      await MemberProgress.create({
        registration: savedUser._id,
        date: new Date(startDate || Date.now()),
        weight: weight ? Number(weight) : undefined,
        height: height ? Number(height) : undefined,
        waist: waist ? Number(waist) : undefined,
        hip: hip ? Number(hip) : undefined,
        neck: neck ? Number(neck) : undefined,
        chest: chest ? Number(chest) : undefined,
        arm: arm ? Number(arm) : undefined,
        thigh: thigh ? Number(thigh) : undefined,
        bodyFat: bodyFat ? Number(bodyFat) : undefined,
        bmi: bmi ? Number(bmi) : undefined,
        notes: "Initial measurements at registration",
        isInitial: true,
      });
    }

    // Auto-create initial HealthRecord
    if (bloodPressure || sugarLevel) {
      // Parse BP if possible, though schema stores it as string as well.
      let sys, dia;
      if (bloodPressure && typeof bloodPressure === 'string' && bloodPressure.includes('/')) {
        const parts = bloodPressure.split('/');
        sys = Number(parts[0]);
        dia = Number(parts[1]);
      }
      
      await HealthRecord.create({
        registration: savedUser._id,
        bloodPressure: bloodPressure || "",
        systolic: sys,
        diastolic: dia,
        sugarLevel: sugarLevel ? Number(sugarLevel) : undefined,
        date: new Date(startDate || Date.now()),
        time: new Date().toTimeString().slice(0, 5),
        isInitial: true,
      });
    }

    // Auto-create initial ProgressPhotoSession
    if (profileImage || frontBodyImage || sideBodyImage || backBodyImage) {
      // We only care about progress photos (front/side/back) for progress sessions,
      // but if they uploaded them, create the session.
      if (frontBodyImage || sideBodyImage || backBodyImage) {
        await ProgressPhotoSession.create({
          registration: savedUser._id,
          date: new Date(startDate || Date.now()),
          frontImage: frontBodyImage || "",
          sideImage: sideBodyImage || "",
          backImage: backBodyImage || "",
          notes: "Initial photos at registration",
          isInitial: true,
        });
      }
    }

    // Auto-link: if a User account exists with the same phone, set their registrationId
    if (phone) {
      await User.findOneAndUpdate(
        { phone, registrationId: null },
        { registrationId: savedUser._id }
      );
    }

    return res.status(200).json({ message: "Registered successfully!", data: applyDynamicAge(savedUser) });
  } catch (err) {
    console.error("Registration Error:", err);
    return res.status(500).json({ message: "Internal Server Error", error: err.message });
  }
};

// ── Fetch All ─────────────────────────────────────────────────────────────────
export const fetch = async (req, res) => {
  try {
    // Exclude blocked members from general fetch lists — blocked members are only visible via block-list
    const fetchAllRaw = await Registration.find({ status: { $ne: "blocked" } }).lean();
    const fetchAll = fetchAllRaw.map((m) => applyDynamicAge(m));
    if (req.user?.role === "trainer") {
      const sanitized = fetchAll.map(m => ({
        ...m,
        phone: "",
        address: "",
        pincode: "",
        images: {
          profileImage: m.images?.profileImage || "",
          frontBodyImage: "",
          sideBodyImage: "",
          backBodyImage: "",
        }
      }));
      return res.status(200).json({ message: "fetch all data", data: sanitized });
    }
    res.status(200).json({ message: "fetch all data", data: fetchAll });
  } catch (err) {
    console.log("fetch error:", err);
    res.status(500).json({ message: "Internal Server Error", error: err.message });
  }
};

// ── Update ────────────────────────────────────────────────────────────────────
// NOTE: This route must use multer middleware to parse multipart/form-data
export const updatereg = async (req, res) => {
  try {
    const { id } = req.params;

    // Exclude sensitive data from logs
    const { dateOfBirth: _dob, password: _pw, ...safeBody } = req.body;
    console.log("Update body:", safeBody);
    console.log("Update files:", req.files);

    // req.body is parsed by multer — all form fields arrive as strings
    const {
      name, age, gender, emails, height, weight, bmi, bloodGroup,
      heightUnit, weightUnit, measurementUnit,
      issues, description = "", profession, phone, address, pincode,
      packages, duration, services, startDate, endDate,
      bodyFat, waist, neck, hip, chest, arm, thigh, sugarLevel, bloodPressure,
      attendanceId = "",
      personalTraining = "", customWorkout = "", customDiet = "", rehabTherapy = "",
      goal, membershipMode, batch, isTop10, dateOfBirth,
    } = req.body;

    if (!name) {
      return res.status(400).json({ message: "Name is required" });
    }

    // Fetch existing user to keep old images if no new ones uploaded
    const existing = await Registration.findById(id);
    if (!existing) {
      return res.status(404).json({ message: "Member not found" });
    }

    const isTrainer = req.user?.role === "trainer";

    // Prevent trainers from altering isTop10
    if (isTrainer && isTop10 !== undefined) {
      const requestedTop10 = (isTop10 === 'true' || isTop10 === true);
      if (requestedTop10 !== existing.isTop10) {
        return res.status(403).json({ message: "Trainers cannot modify Top 10 status" });
      }
    }

    // Preserve existing phone, address, pincode if trainer
    const finalPhone = isTrainer ? existing.phone : (phone !== undefined ? phone : existing.phone);
    const finalAddress = isTrainer ? existing.address : (address !== undefined ? address : existing.address);
    const finalPincode = isTrainer ? existing.pincode : (pincode !== undefined ? pincode : existing.pincode);
    const finalIsTop10 = isTrainer ? existing.isTop10 : (isTop10 !== undefined ? (isTop10 === 'true' || isTop10 === true) : existing.isTop10);

    // Use new image if uploaded, otherwise keep existing
    const profileImage   = req.files?.profileImage?.[0]?.path   || existing.images?.profileImage   || "";
    const frontBodyImage = req.files?.frontBodyImage?.[0]?.path || existing.images?.frontBodyImage || "";
    const sideBodyImage  = req.files?.sideBodyImage?.[0]?.path  || existing.images?.sideBodyImage  || "";
    const backBodyImage  = req.files?.backBodyImage?.[0]?.path  || existing.images?.backBodyImage  || "";

    // Handle dateOfBirth update & automatic age calculation
    let formattedDOB = existing.dateOfBirth;
    let newPassword = existing.password;
    let resolvedAge = existing.age;

    if (dateOfBirth !== undefined) {
      const cleanDob = String(dateOfBirth || "").trim();
      if (cleanDob !== "") {
        if (!parseDobParts(cleanDob)) {
          return res.status(400).json({ message: "Please provide a valid Date of Birth" });
        }
        if (isFutureDob(cleanDob)) {
          return res.status(400).json({ message: "Date of Birth cannot be in the future" });
        }
        resolvedAge = calculateAgeFromDOB(cleanDob);

        let tempDOB = cleanDob;
        if (tempDOB.includes("-")) {
          const parts = tempDOB.slice(0, 10).split("-");
          if (parts.length === 3 && parts[0].length === 4) { // YYYY-MM-DD
            tempDOB = `${parts[2]}/${parts[1]}/${parts[0]}`;
          }
        }

        if (tempDOB !== existing.dateOfBirth) {
          formattedDOB = tempDOB;
          const salt = await bcrypt.genSalt(10);
          newPassword = await bcrypt.hash(tempDOB, salt);
        }
      } else if (existing.dateOfBirth) {
        // Explicit DOB clear
        formattedDOB = "";
        resolvedAge = null;
      }
    } else if (existing.dateOfBirth) {
      const currentAge = calculateAgeFromDOB(existing.dateOfBirth);
      if (currentAge !== null) resolvedAge = currentAge;
    }

    // Health status recalculate using resolvedAge
    let statusLevel = existing.statusLevel || "Normal";
    if (gender === "Male"   && ((resolvedAge || 0) > 40 || bmi > 25 || bodyFat > 20)) statusLevel = "High";
    if (gender === "Female" && ((resolvedAge || 0) > 40 || bmi > 24 || bodyFat > 30)) statusLevel = "High";

    const finalMode = membershipMode !== undefined && membershipMode !== ""
      ? normalizeMembershipMode(membershipMode)
      : (existing.membershipMode === "Online" ? "Online" : "Offline");

    let finalBatch = existing.batch || "";
    if (batch !== undefined) {
      const batchCheck = normalizeBatch(batch, finalMode);
      if (!batchCheck.valid) {
        return res.status(400).json({ message: `Invalid batch for ${finalMode} mode.` });
      }
      finalBatch = batchCheck.value;
    } else if (finalBatch) {
      const keepCheck = normalizeBatch(finalBatch, finalMode);
      if (!keepCheck.valid) finalBatch = "";
    }

    const updateData = {
      name, age: resolvedAge, gender, emails, height, weight, bmi, bloodGroup,
      heightUnit: heightUnit !== undefined
        ? normalizeUnit(heightUnit, ["cm", "m", "ft", "in"], existing.heightUnit || "cm")
        : (existing.heightUnit || "cm"),
      weightUnit: weightUnit !== undefined
        ? normalizeUnit(weightUnit, ["kg", "lbs", "g"], existing.weightUnit || "kg")
        : (existing.weightUnit || "kg"),
      measurementUnit: measurementUnit !== undefined
        ? normalizeUnit(measurementUnit, ["cm", "in"], existing.measurementUnit || "cm")
        : (existing.measurementUnit || "cm"),
      issues, description, profession,
      phone: finalPhone,
      address: finalAddress,
      pincode: finalPincode,
      packages: packages !== undefined ? packages : existing.packages,
      duration: duration !== undefined ? duration : existing.duration,
      services: services !== undefined ? services : existing.services,
      startDate: startDate !== undefined ? (startDate || undefined) : existing.startDate,
      endDate: endDate !== undefined ? (endDate || undefined) : existing.endDate,
      bodyFat, waist, neck, hip,
      chest: chest !== undefined ? chest : (existing.chest || ""),
      arm: arm !== undefined ? arm : (existing.arm || ""),
      thigh: thigh !== undefined ? thigh : (existing.thigh || ""),
      sugarLevel, bloodPressure,
      attendanceId,
      personalTraining, customWorkout, customDiet, rehabTherapy,
      statusLevel, goal: goal !== undefined ? goal : existing.goal,
      membershipMode: finalMode,
      batch: finalBatch,
      isTop10: finalIsTop10,
      images: { profileImage, frontBodyImage, sideBodyImage, backBodyImage },
      dateOfBirth: formattedDOB,
      password: newPassword,
    };

    const updatedUser = await Registration.findByIdAndUpdate(id, updateData, { new: true });
    const dynamicUpdated = applyDynamicAge(updatedUser);

    if (isTrainer) {
      const userObj = { ...dynamicUpdated };
      userObj.phone = "";
      userObj.address = "";
      userObj.pincode = "";
      if (userObj.images) {
        userObj.images = {
          profileImage: userObj.images.profileImage || "",
          frontBodyImage: "",
          sideBodyImage: "",
          backBodyImage: "",
        };
      }
      return res.status(200).json({ message: "Updated successfully", data: userObj });
    }

    return res.status(200).json({ message: "Updated successfully", data: dynamicUpdated });
  } catch (err) {
    console.error("Update Error:", err);
    return res.status(500).json({ message: "Internal Server Error", error: err.message });
  }
};

// ── Delete ────────────────────────────────────────────────────────────────────
export const deletereg = async (req, res) => {
  try {
    const { id } = req.params;
    const existing = await Registration.findById(id);
    if (!existing) return res.status(404).json({ message: "Member not found" });
    
    await moveToRecycleBin(Registration, id, "Registration", req.user?._id);
    res.status(200).json({ message: "Member moved to recycle bin", data: existing });
  } catch (err) {
    console.error("Delete error:", err);
    res.status(500).json({ message: "Internal Server Error", error: err.message });
  }
};

// ── Fetch One ─────────────────────────────────────────────────────────────────
export const fetchOne = async (req, res) => {
  try {
    const { id } = req.params;

    if (
      req.user.role === "member" &&
      (!req.user.registrationId || req.user.registrationId.toString() !== id)
    ) {
      return res.status(403).json({ success: false, message: "Access denied" });
    }

    let user = await Registration.findById(id);
    if (!user) return res.status(404).json({ message: "Member not found" });

    // Auto-resume if 30-day hold period has completed
    if (user.isOnHold && user.scheduledResumeDate && new Date(user.scheduledResumeDate) <= new Date()) {
      user = await resumeMemberHold(user, "system");
    }

    const dynamicUser = applyDynamicAge(user);

    if (req.user?.role === "trainer") {
      const userObj = { ...dynamicUser };
      userObj.phone = "";
      userObj.address = "";
      userObj.pincode = "";
      if (userObj.images) {
        userObj.images = {
          profileImage: userObj.images.profileImage || "",
          frontBodyImage: "",
          sideBodyImage: "",
          backBodyImage: "",
        };
      }
      return res.status(200).json({ message: "fetch one data", data: userObj });
    }

    res.status(200).json({ message: "fetch one data", data: dynamicUser });
  } catch (err) {
    console.error("fetchOne error:", err);
    res.status(500).json({ message: "Internal Server Error", error: err.message });
  }
};