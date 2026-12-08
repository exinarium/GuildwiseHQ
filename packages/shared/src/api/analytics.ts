import { z } from 'zod';

/** A GA4 Measurement ID (public, not a secret): `G-` and 4 to 16 upper-case letters or digits. */
export const MEASUREMENT_ID_RE = /^G-[A-Z0-9]{4,16}$/;

/** Whether a value is a Measurement ID. No trimming and no case folding. */
export const isMeasurementId = (v: unknown): v is string =>
  typeof v === 'string' && MEASUREMENT_ID_RE.test(v);

export const MEASUREMENT_ID_MESSAGE =
  'enter a Google Analytics Measurement ID like G-ABC123XYZ (G- and 4 to 16 capital letters or digits)';

/** 400 of turning Google Analytics on without a Measurement ID, or clearing the ID while it is on. */
export const ANALYTICS_ID_REQUIRED = 'analytics_id_required';

/** A Measurement ID as entered in the settings: trimmed; an empty string clears it. */
export const MeasurementIdInputSchema = z
  .string()
  .max(64)
  .trim()
  .refine((v) => v === '' || MEASUREMENT_ID_RE.test(v), MEASUREMENT_ID_MESSAGE);
