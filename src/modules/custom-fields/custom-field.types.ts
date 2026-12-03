export const FIELD_TYPES = ["text", "number", "date", "dropdown", "checkbox", "staff"] as const;
export type FieldType = (typeof FIELD_TYPES)[number];

export const ENTITY_TYPES = ["client"] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];

export const LIMITS = {
  activeFields: 50,
  options: 100,
  listFilters: 10,
  listColumns: 10,
  labelMin: 2,
  labelMax: 60,
  optionLabelMax: 60,
  helpTextMax: 200,
  textMaxLength: 255,
  decimalsMax: 4,
  numberAbsLimit: 1e14,
  dateMin: "1900-01-01",
  dateMax: "2100-12-31",
} as const;

export interface FieldSettings {
  max_length?: number;
  decimals?: number;
  min?: number | null;
  max?: number | null;
}

export interface FieldOption {
  id: number;
  label: string;
  position: number;
  archived: boolean;
}

export interface CustomFieldDefinition {
  id: number;
  key: string;
  label: string;
  type: FieldType;
  help_text: string | null;
  required: boolean;
  settings: FieldSettings;
  options: FieldOption[];
  position: number;
  archived: boolean;
  archived_at: string | null;
  updated_at: string;
}

export type RawValue = string | number | boolean | null;
export type ValueFlag = "archived_option" | "inactive_user" | "out_of_rules";

export interface CustomFieldValue {
  field_id: number;
  value: RawValue;
  display: string | null;
  flags: ValueFlag[];
  updated_at: string | null;
  updated_by: string | null;
}

export interface ValueRow {
  field_id: number;
  value_text: string | null;
  value_number: number | null;
  value_date: string | null;
  value_bool: number | null;
  value_option_id: number | null;
  value_user_id: number | null;
  updated_at: string;
  updated_by_name: string | null;
}

export interface ValueColumns {
  value_text: string | null;
  value_number: number | null;
  value_date: string | null;
  value_bool: boolean | null;
  value_option_id: number | null;
  value_user_id: number | null;
}

export interface StaffOption {
  id: number;
  full_name: string;
  role: string;
  active: boolean;
}

export type ValueOperation = "created" | "updated" | "cleared";
