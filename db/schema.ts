import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { fields, type Field, type ReplacementField } from "../lib/fields";

export const workflowSettings = sqliteTable("Workflow Settings", {
  owner_id: text("owner_id").primaryKey(),
  filters: text("filters").notNull(),
  created_dates_enabled: integer("created_dates_enabled").notNull(),
  merge_enabled: integer("merge_enabled").notNull(),
  filters_updated_at: text("filters_updated_at"),
  created_dates_updated_at: text("created_dates_updated_at"),
  merge_updated_at: text("merge_updated_at"),
  merge_saved_at: text("merge_saved_at"),
  merge_job: text("merge_job"),
  slots_saved_at: text("slots_saved_at"),
  slots_job: text("slots_job"),
});

export const modelReleaseDates = sqliteTable("Model Release Dates", {
  owner_id: text("owner_id").notNull(),
  model_key: text("model_key").notNull(),
  model: text("model").notNull(),
  release_date: text("release_date"),
  phone_type: text("phone_type"),
  updated_at: text("updated_at"),
}, (table) => [primaryKey({ columns: [table.owner_id, table.model_key] })]);

const serviceColumns = () => ({
  service_center: text("service_center"),
  sr_no: text("sr_no"),
  customer_type: text("customer_type"),
  created_date: text("created_date"),
  customer_name: text("customer_name"),
  model: text("model"),
  barcode: text("barcode"),
  warranty_status: text("warranty_status"),
  display_product: text("display_product"),
  production_date: text("production_date"),
  factory_delivery_date: text("factory_delivery_date"),
  sales_date: text("sales_date"),
  qc_end_date: text("qc_end_date"),
  technician: text("technician"),
  se_name: text("se_name"),
  used_spare_parts: text("used_spare_parts"),
  problems: text("problems"),
  expert_found_problems: text("expert_found_problems"),
  solution: text("solution"),
  customer_comments: text("customer_comments"),
  se_remarks: text("se_remarks"),
  days_service_to_sale: text("days_service_to_sale"),
  days_assign_to_qc: text("days_assign_to_qc"),
  days_delivery_to_service: text("days_delivery_to_service"),
} satisfies Record<Field, ReturnType<typeof text>>);

const replacementColumns = {
  product: text("product"),
  product_grade: text("product_grade"),
  grade_fault: text("grade_fault"),
  order_no: text("order_no"),
  product_receive_date: text("product_receive_date"),
  remarks: text("remarks"),
  service_expert: text("service_expert"),
  service_status: text("service_status"),
  approval_status: text("approval_status"),
  approval_date: text("approval_date"),
  action_date: text("action_date"),
  price: text("price"),
  days_after_activation: text("days_after_activation"),
  item_name: text("item_name"),
  new_imei: text("new_imei"),
  replacement_type: text("replacement_type"),
} satisfies Record<Exclude<ReplacementField, Field>, ReturnType<typeof text>>;

export const repairTable = sqliteTable("Repair Table", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  owner_id: text("owner_id").notNull(),
  source_hash: text("source_hash").notNull(),
  source_path: text("source_path").notNull(),
  source_row: integer("source_row").notNull(),
  imported_at: text("imported_at").notNull(),
  replacement_id: integer("replacement_id"),
  ...serviceColumns(),
}, (table) => [
  uniqueIndex("repair_file_row").on(table.owner_id, table.source_hash, table.source_row),
  index("repair_latest").on(table.owner_id, table.id),
  index("repair_match_ids").on(table.owner_id, table.sr_no, table.barcode),
  uniqueIndex("repair_replacement_row").on(table.owner_id, table.replacement_id),
  index("repair_model_latest").on(table.owner_id, sql`model COLLATE NOCASE`, table.id),
  index("repair_barcode_first").on(table.owner_id, sql`trim(barcode) COLLATE NOCASE`, table.id),
]);

export const activationTable = sqliteTable("Activation Table", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  owner_id: text("owner_id").notNull(),
  source_hash: text("source_hash").notNull(),
  source_path: text("source_path").notNull(),
  source_row: integer("source_row").notNull(),
  imported_at: text("imported_at").notNull(),
  barcode_1: text("barcode_1"),
  barcode_2: text("barcode_2"),
  model: text("model"),
  color: text("color"),
  phone_number: text("phone_number"),
  registration_date: text("registration_date"),
  warranty_months: text("warranty_months"),
  validity_date: text("validity_date"),
  warranty: text("warranty"),
  orders: text("orders"),
  matched_repair_id: integer("matched_repair_id"),
  repair_source_path: text("repair_source_path"),
  repair_source_row: integer("repair_source_row"),
  repair_replacement_id: integer("repair_replacement_id"),
  activation_slot: text("activation_slot"),
  repair_slot: text("repair_slot"),
  age_slot: text("age_slot"),
  ...Object.fromEntries(fields.map(([key]) => [`repair_${key}`, text(`repair_${key}`)])),
}, (table) => [
  uniqueIndex("activation_file_row").on(table.owner_id, table.source_hash, table.source_row),
  index("activation_latest").on(table.owner_id, table.id),
  index("activation_match_ids").on(table.owner_id, table.barcode_1, table.barcode_2),
  index("activation_model_latest").on(table.owner_id, sql`model COLLATE NOCASE`, table.id),
  index("activation_order_latest").on(table.owner_id, sql`orders COLLATE NOCASE`, table.id),
]);

export const replacementTable = sqliteTable("Replacement Table", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  owner_id: text("owner_id").notNull(),
  source_hash: text("source_hash").notNull(),
  source_path: text("source_path").notNull(),
  source_row: integer("source_row").notNull(),
  source_sheet: text("source_sheet").notNull(),
  imported_at: text("imported_at").notNull(),
  ...serviceColumns(),
  ...replacementColumns,
}, (table) => [
  uniqueIndex("replacement_file_row").on(table.owner_id, table.source_hash, table.source_row),
  index("replacement_latest").on(table.owner_id, table.id),
  index("replacement_match_ids").on(table.owner_id, table.sr_no, table.barcode),
]);
