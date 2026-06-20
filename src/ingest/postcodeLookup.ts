import { isRetryablePostcodeLookupFailure, type Coordinates, type Geocoder } from "./geocoder";

const POSTCODE_LOOKUP_MAX_ATTEMPTS = 3;
const POSTCODE_LOOKUP_BACKOFF_MS = 100;

const wait = async (milliseconds: number): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
};

export const lookupPostcodeWithRetry = async (
  geocoder: Geocoder,
  postcode: string,
): Promise<Coordinates> => {
  for (let attempt = 1; attempt <= POSTCODE_LOOKUP_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await geocoder.lookupPostcode(postcode);
    } catch (error) {
      const shouldRetry =
        attempt < POSTCODE_LOOKUP_MAX_ATTEMPTS && isRetryablePostcodeLookupFailure(error);

      if (!shouldRetry) {
        throw error;
      }

      await wait(POSTCODE_LOOKUP_BACKOFF_MS * attempt);
    }
  }

  throw new Error("Postcode lookup retry loop exhausted unexpectedly.");
};
