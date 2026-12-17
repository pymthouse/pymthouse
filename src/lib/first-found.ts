/**
 * The first answer that is not null, without waiting for slower ones. Null only
 * when every answer is: one that failed could have had it, so that throws.
 */
export async function firstFound<T>(
  answers: Promise<T | null>[],
): Promise<T | null> {
  const nothing = new Error("Nothing found");
  try {
    return await Promise.any(
      answers.map(async (answer) => {
        const found = await answer;
        if (found === null) {
          throw nothing;
        }
        return found;
      }),
    );
  } catch (err) {
    const { errors } = err as AggregateError;
    const failure = errors.find((reason) => reason !== nothing);
    if (failure) {
      throw failure;
    }
    return null;
  }
}
