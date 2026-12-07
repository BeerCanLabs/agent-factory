export const AWS_SDK_TIMEOUT_MS = 30_000;

/** Run an AWS SDK call with an AbortController and explicit promise timeout so stalled streams or mocks cannot hang. */
export async function sendWithSdkTimeout<T>(
  label: string,
  fn: (abortSignal: AbortSignal) => Promise<T>,
  timeoutMs = AWS_SDK_TIMEOUT_MS,
): Promise<T> {
  const abort = new AbortController();
  return await new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = Object.assign(new Error(`${label} timed out after ${timeoutMs}ms`), { name: 'TimeoutError' });
      abort.abort(err);
      reject(err);
    }, timeoutMs);
    fn(abort.signal).then(
      (res) => {
        clearTimeout(timer);
        resolve(res);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
