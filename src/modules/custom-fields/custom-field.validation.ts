import { z } from "zod";
import { settingsSchema } from "./custom-field.rules.js";
import { ENTITY_TYPES, FIELD_TYPES, LIMITS, type FieldSettings } from "./custom-field.types.js";

const label = z
  .string()
  .trim()
  .min(LIMITS.labelMin, `Name must be at least ${LIMITS.labelMin} characters`)
  .max(LIMITS.labelMax, `Name must be at most ${LIMITS.labelMax} characters`);
const optionLabel = z.string().trim().min(1, "Enter an option name").max(LIMITS.optionLabelMax, `Option names can be up to ${LIMITS.optionLabelMax} characters`);
const helpText = z
  .string()
  .trim()
  .max(LIMITS.helpTextMax, `Help text can be up to ${LIMITS.helpTextMax} characters`)
  .nullish()
  .transform((v) => (v ? v : null));
const entity = z.enum(ENTITY_TYPES);
// Shape only here; the per-type rules run in superRefine (create) or the service (patch), once the type is known.
const settings = z.object({}).passthrough() as unknown as z.ZodType<FieldSettings>;

export const definitionCreateSchema = z
  .object({
    entity,
    label,
    type: z.enum(FIELD_TYPES),
    help_text: helpText,
    required: z.boolean().default(false),
    settings: settings.optional(),
    options: z.array(z.object({ label: optionLabel })).max(LIMITS.options, `Up to ${LIMITS.options} options`).optional(),
  })
  .superRefine((v, ctx) => {
    if (v.type === "checkbox" && v.required) {
      ctx.addIssue({ code: "custom", path: ["required"], message: "A checkbox can't be required" });
    }
    if (v.type === "dropdown") {
      if (!v.options || v.options.length < 1) ctx.addIssue({ code: "custom", path: ["options"], message: "Add at least one option" });
    } else if (v.options !== undefined) {
      ctx.addIssue({ code: "custom", path: ["options"], message: "Only dropdown fields have options" });
    }
    if (v.settings !== undefined) {
      const r = settingsSchema(v.type).safeParse(v.settings);
      if (!r.success) {
        for (const issue of r.error.issues) {
          ctx.addIssue({ code: "custom", path: ["settings", ...issue.path], message: issue.message });
        }
      }
    }
  });
export type DefinitionCreateInput = z.infer<typeof definitionCreateSchema>;

export const definitionPatchSchema = z
  .object({
    label: label.optional(),
    help_text: helpText.optional(),
    required: z.boolean().optional(),
    settings: settings.optional(),
    options: z
      .array(z.object({ id: z.number().int().positive().optional(), label: optionLabel, archived: z.boolean().optional() }))
      .max(LIMITS.options, `Up to ${LIMITS.options} options`)
      .optional(),
  })
  .strict();
export type DefinitionPatchInput = z.infer<typeof definitionPatchSchema>;

export const reorderSchema = z.object({
  entity,
  ids: z
    .array(z.number().int().positive())
    .min(1)
    .max(LIMITS.activeFields)
    .refine((ids) => new Set(ids).size === ids.length, "Each field can appear once"),
});
export type ReorderInput = z.infer<typeof reorderSchema>;

export const definitionListQuerySchema = z.object({
  entity: entity.default("client"),
  include_archived: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
});
export type DefinitionListQuery = z.infer<typeof definitionListQuerySchema>;

/**
 * PUT body for a client's values: a partial map of field id to raw value. Per-field rules run in the service once the
 * definitions are loaded. Messages never repeat a key's value.
 */
export const valuesBodySchema = z.object({
  values: z
    .record(z.string().regex(/^[1-9]\d*$/, "Field ids must be whole numbers without leading zeros"), z.unknown())
    .refine((v) => Object.keys(v).length >= 1, "Send at least one field")
    .refine((v) => Object.keys(v).length <= LIMITS.activeFields, `Send at most ${LIMITS.activeFields} fields`),
});
export type ValuesBody = z.infer<typeof valuesBodySchema>;
