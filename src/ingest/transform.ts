import type { Coordinates } from "./geocoder";
import type { IngestedFormSchema } from "../forms/schemas/ingested_schema";
import {
  transformedFormSchema,
  type TransformedFormSchema,
} from "../forms/schemas/transformed_schema";

export class TransformError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "TransformError";
  }
}

const parseDateOfBirth = (value: string): Date => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new TransformError("date_of_birth must be in YYYY-MM-DD format");
  }

  const date = new Date(`${value}T00:00:00.000Z`);

  // Guard against JavaScript normalizing invalid calendar dates, e.g. 1990-02-31.
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new TransformError("date_of_birth must be a real calendar date");
  }

  return date;
};

// The provider sends a single full-name field; keep the first token as first name and preserve the rest as last name.
const splitName = (name: string): { firstName: string; lastName: string } => {
  const parts = name.trim().split(/\s+/);

  if (parts.length < 2) {
    throw new TransformError("name must include at least a first name and last name");
  }

  const [firstName, ...lastNameParts] = parts;
  return {
    firstName,
    lastName: lastNameParts.join(" "),
  };
};

export const transformForm = (
  form: IngestedFormSchema,
  coordinates: Coordinates,
): TransformedFormSchema => {
  const { firstName, lastName } = splitName(form.name);

  const transformed = {
    sessionId: form.session_id,
    applicationReference: form.application_reference,
    firstName,
    lastName,
    email: form.email,
    gender: form.gender === "other" ? "prefer-not-to-say" : form.gender,
    dateOfBirth: parseDateOfBirth(form.date_of_birth),
    phoneNumber: form.phone_number,
    mobileNumber: form.mobile_number,
    addressLine1: form.address.address_line_1,
    addressLine2: form.address.address_line_2,
    addressLine3: form.address.address_line_3,
    postcode: form.address.postcode,
    country: form.address.country,
    longitude: coordinates.longitude,
    latitude: coordinates.latitude,
  };

  // Validate mapped output before it is persisted.
  return transformedFormSchema.parse(transformed);
};
