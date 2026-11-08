export async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label}: timed out after ${ms}ms`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}
export function abortError(): Error { return new DOMException('Operation cancelled', 'AbortError'); }
export const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
