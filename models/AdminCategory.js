const mongoose = require("mongoose");

const customFieldSchema = new mongoose.Schema({
  field_id: { type: String, required: true },
  label:    { type: String, required: true },
  type:     { type: String, enum: ["text", "number", "select"], default: "text" },
  options:  { type: [String], default: [] },
  required: { type: Boolean, default: false },
}, { _id: false });

const subcategorySchema = new mongoose.Schema({
  id:            { type: String, required: true },
  label:         { type: String, required: true },
  price_min:     { type: Number, default: null },
  price_max:     { type: Number, default: null },
  custom_fields: { type: [customFieldSchema], default: [] },
}, { _id: false });

const adminCategorySchema = new mongoose.Schema(
  {
    category_id:    { type: String, required: true, unique: true },
    label:          { type: String, required: true },
    // icon can hold either an emoji (e.g. "📦") or a PNG icon URL path
    icon:           { type: String, default: "📦" },
    // Dowry / marketplace placeholder image (relative path under CategoryPlaceholders/ in the storage root)
    placeholder_image: { type: String, default: "" },
    subcategories:  { type: [subcategorySchema], default: [] },
    price_min:      { type: Number, default: 1000 },
    price_max:      { type: Number, default: 500000 },
    is_active:      { type: Boolean, default: true },
    deleted_at:     { type: Date, default: null },
    // Which storefront this category belongs to: 'new', 'thrift', or 'both'
    storefront:     { type: String, enum: ["new", "thrift", "both"], default: "both" },
  },
  { timestamps: { createdAt: "created_at", updatedAt: "updated_at" } }
);

module.exports = mongoose.model("AdminCategory", adminCategorySchema);
