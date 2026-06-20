import { lookupPostcode } from "../providers/idealpostcodes";

export type Coordinates = {
  longitude: number;
  latitude: number;
};

export type Geocoder = {
  lookupPostcode(postcode: string): Promise<Coordinates>;
};

const isTransientPostcodeStatusCode = (statusCode: number): boolean =>
  statusCode === 408 || statusCode === 429 || statusCode >= 500;

export class PostcodeLookupError extends Error {
  public constructor(
    message: string,
    public readonly statusCode: number | undefined,
    public readonly retryable: boolean,
  ) {
    super(message);
    this.name = "PostcodeLookupError";
  }
}

// Unknown errors are treated as retryable so transient network/runtime failures are not dropped after one attempt.
export const isRetryablePostcodeLookupFailure = (error: unknown): boolean =>
  error instanceof PostcodeLookupError ? error.retryable : true;

export const idealPostcodesGeocoder: Geocoder = {
  async lookupPostcode(postcode) {
    const response = await lookupPostcode(postcode);

    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new PostcodeLookupError(
        `Postcode lookup failed with status ${response.statusCode}`,
        response.statusCode,
        isTransientPostcodeStatusCode(response.statusCode),
      );
    }

    if (!response.body) {
      throw new PostcodeLookupError(
        `Postcode lookup succeeded without coordinates for status ${response.statusCode}`,
        response.statusCode,
        true,
      );
    }

    return response.body;
  },
};
