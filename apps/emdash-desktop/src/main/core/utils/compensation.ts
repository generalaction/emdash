export async function withCompensation<T>({
  action,
  compensate,
  onCompensationError,
}: {
  action: () => Promise<T>;
  compensate: () => Promise<void>;
  onCompensationError: (error: unknown) => void;
}): Promise<T> {
  try {
    return await action();
  } catch (error) {
    try {
      await compensate();
    } catch (compensationError) {
      onCompensationError(compensationError);
    }
    throw error;
  }
}
