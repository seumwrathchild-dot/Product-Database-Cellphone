import type { RepairCreatedDate } from "./repair-created-date";

export const fields = [
  ["service_center","Service Center"],
  ["sr_no","SR No"],
  ["customer_type","Customer Type"],
  ["created_date","Created Date"],
  ["customer_name","Customer Name"],
  ["model","Model"],
  ["barcode","Barcode"],
  ["warranty_status","Warranty Status"],
  ["display_product","Display Product"],
  ["production_date","Production Date"],
  ["factory_delivery_date","Factory Delivery Date"],
  ["sales_date","Sales Date"],
  ["qc_end_date","Qc End Date"],
  ["technician","Technician"],
  ["se_name","SE Name"],
  ["used_spare_parts","Used Spare Parts"],
  ["problems","Problems"],
  ["expert_found_problems","Expert Found Problems"],
  ["solution","Solution"],
  ["customer_comments","Customer Comments"],
  ["se_remarks","SE Remarks"],
  ["days_service_to_sale","DIF Between Service Date and Sale Date"],
  ["days_assign_to_qc","DIF Between Assign Date and Qc Date"],
  ["days_delivery_to_service","DIF Between Fac DLV Date and Service Date"],
] as const;

export type Field = (typeof fields)[number][0];
export type MatchedRepair = Record<Field, string | null> & {
  id: number;
  source_path: string;
  source_row: number;
  replacement_id: number | null;
  release_date: string | null;
  created_date_resolution: RepairCreatedDate;
};

export type WorkbookRow = Record<Field | ActivationField | ReplacementField, string | null> & {
  id: number;
  source_path: string;
  source_row: number;
  source_sheet?: string | null;
  replacement_id?: number | null;
  release_date?: string | null;
  created_date_resolution?: RepairCreatedDate;
  matched_repair?: MatchedRepair | null;
  activation_model?: string | null;
  imported_at: string;
} & Partial<Record<SlotField, string | null>>;

export const visibleFields: Field[] = [
  "sr_no", "model", "barcode", "created_date", "qc_end_date", "problems",
];

export const activationFields = [
  ["barcode_1", "BarCode1"],
  ["barcode_2", "BarCode2"],
  ["model", "Model"],
  ["color", "Color"],
  ["phone_number", "PhoneNumber"],
  ["registration_date", "RegistrationDate"],
  ["warranty_months", "WarrantyMonths"],
  ["validity_date", "Validity"],
  ["warranty", "Warranty"],
  ["orders", "Orders"],
] as const;

export type ActivationField = (typeof activationFields)[number][0];

export const activationVisibleFields: ActivationField[] = [
  "barcode_1", "barcode_2", "model", "registration_date", "orders",
];

export const slotFields = [
  ["activation_slot", "Activation Slot"],
  ["repair_slot", "Repair Slot"],
  ["age_slot", "Age Slot"],
] as const;
type SlotField = (typeof slotFields)[number][0];

export const replacementFields = [
  ...fields,
  ["product", "Product"],
  ["product_grade", "Product Grade"],
  ["grade_fault", "Grade Fault"],
  ["order_no", "Order No"],
  ["product_receive_date", "Product Receive Date"],
  ["remarks", "Remarks"],
  ["service_expert", "Service Expert"],
  ["service_status", "Service Status"],
  ["approval_status", "Approval Status"],
  ["approval_date", "Approval Date"],
  ["action_date", "Action Date"],
  ["price", "Price"],
  ["days_after_activation", "Day Passed After Activation"],
  ["item_name", "Item Name"],
  ["new_imei", "New IMEI"],
  ["replacement_type", "Replacement Type"],
] as const;

export type ReplacementField = (typeof replacementFields)[number][0];

export const replacementVisibleFields: ReplacementField[] = [
  "sr_no", "model", "barcode", "new_imei", "action_date", "replacement_type",
];

export const importBatchLimits = { repair: 160, activation: 800, replacement: 160 } as const;
export type ImportKind = keyof typeof importBatchLimits;
