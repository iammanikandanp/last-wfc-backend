import mongoose from "mongoose";

const registerSchema = new mongoose.Schema({
  name: { type: String,  },
  age: { type: Number, },
  gender: { type: String,  },
  emails: { type: String, },

  height: { type: Number,  },
  heightUnit: { type: String, enum: ["cm", "m", "ft", "in"], default: "cm" },
  weight: { type: Number,   },
  weightUnit: { type: String, enum: ["kg", "lbs", "g"], default: "kg" },
  measurementUnit: { type: String, enum: ["cm", "in"], default: "cm" },
  startDate: { type: Date,   },
endDate: { type: Date,   },

 bodyFat:{type: String },
  bmi: { type: String }, 
  hip: { type: String }, 
  neck: { type: String }, 
  waist: { type: String }, 
  chest: { type: String, default: "" },
  arm: { type: String, default: "" },
  thigh: { type: String, default: "" },
  bloodPressure: { type: String }, 
  sugarLevel: { type: String }, 
images: {
    profileImage: String,
    frontBodyImage: String,
    sideBodyImage: String,
    backBodyImage: String,
  },
  bloodGroup: { type: String,   },
  statusLevel: { type: String,   },
  status: { type: String, enum: ["new","pending","active","expiring","expired","blocked","hold"], default: "new" },
  isTop10: { type: Boolean, default: false },
  goal: { type: String, default: "" },
  membershipMode: { type: String, enum: ["Online", "Offline"], default: "Offline" },
  batch: { type: String, enum: ["", "Morning", "Mid Morning", "Evening", "Both", "Afternoon", "Night"], default: "" },
  issues: { type: String },
  description: { type: String, default: "" },

  // Hold / Freeze Membership
  isOnHold: { type: Boolean, default: false },
  holdStartDate: { type: Date },
  scheduledResumeDate: { type: Date },
  actualHoldEndDate: { type: Date },
  holdReason: { type: String, default: "" },
  frozenRemainingDays: { type: Number, default: 0 },
  originalEndDateBeforeHold: { type: Date },
  holdHistory: [
    {
      holdStartDate: { type: Date },
      scheduledResumeDate: { type: Date },
      actualHoldEndDate: { type: Date },
      daysHeld: { type: Number },
      frozenRemainingDays: { type: Number },
      reason: { type: String, default: "" },
      newEndDate: { type: Date },
      status: { type: String, enum: ["active", "completed", "cancelled"], default: "active" },
      heldBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      unheldBy: { type: mongoose.Schema.Types.Mixed },
      heldAt: { type: Date, default: Date.now },
      unheldAt: { type: Date },
    },
  ],

  profession: { type: String,   },
  phone: { type: String,   },
  password: { type: String },
  address: { type: String,   },
  pincode: { type: String,   },
  dateOfBirth: { type: String }, // Store actual DOB


  packages: { type: String,   },
  duration: { type: String,   },
  services: { type: String,   },

  personalTraining: { type: String, default: "" },
  customWorkout: { type: String, default: "" },
  customDiet: { type: String, default: "" },
  rehabTherapy: { type: String, default: "" },
  attendanceId: { type: String, default: "" },

},{ timestamps: true });

export const Registration = mongoose.model("Registra", registerSchema);
