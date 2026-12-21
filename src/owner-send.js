/** Exact native long transport; never round a random_id through Number. */
export function ownerRandomId(value) {
  const invalid = () => {
    const error = new TypeError(
      "randomId must be an exact nonzero signed64 decimal integer",
    );
    error.code = "OWNER_CLIENT_INVALID_ARGUMENT";
    throw error;
  };
  if (typeof value === "number" && !Number.isSafeInteger(value)) invalid();
  if (
    !["number", "string", "bigint", "object"].includes(typeof value) ||
    value === null
  )
    invalid();
  const decimal = String(value);
  if (!/^-?[1-9][0-9]{0,18}$/.test(decimal)) invalid();
  const number = BigInt(decimal);
  if (number < -9223372036854775808n || number > 9223372036854775807n)
    invalid();
  return decimal;
}
