export async function readApiJson(res: Response) {
  const contentType = res.headers.get('content-type') || '';
  const message = res.ok
    ? 'The server returned an unexpected response. Please try again later.'
    : `The server is unavailable (HTTP ${res.status}). Please try again later.`;

  if (!contentType.includes('application/json')) {
    throw new Error(message);
  }

  try {
    const data = await res.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      throw new Error(message);
    }
    return data;
  } catch {
    throw new Error(message);
  }
}
