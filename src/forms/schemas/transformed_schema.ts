import { z } from "zod";

export const transformedFormSchema = z
  .object({
    sessionId: z.string().min(1),
    applicationReference: z.string().min(1),
    firstName: z.string().min(1),
    lastName: z.string().min(1),
    email: z.email(),
    gender: z.enum(["male", "female", "prefer-not-to-say"]),
    dateOfBirth: z.date(),
    phoneNumber: z.string().optional(),
    mobileNumber: z.string().min(1),
    addressLine1: z.string().min(1),
    addressLine2: z.string().min(1),
    addressLine3: z.string().optional(),
    postcode: z.string().min(1),
    country: z.string().min(1),
    longitude: z.number(),
    latitude: z.number(),
  })
  .strict();

export type TransformedFormSchema = z.infer<typeof transformedFormSchema>;
