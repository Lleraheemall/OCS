export type ApiError = { error: string; message: string };

export type Room = {
  id: string;
  name: string;
  created_at: string;
  closed_at?: string | null;
  deleted_at?: string | null;
};

export type Participant = {
  id: string;
  room_id: string;
  name: string;
  joined_at: string;
  left_at?: string | null;
};

export type Message = {
  id: string;
  room_id: string;
  participant_id: string;
  text: string;
  ts: string;
  from?: { participantId: string; name: string }; // server also returns `from` for convenience
};

export function defaultApiBase(): string {
  const env = (import.meta as any).env as { VITE_API_BASE?: string } | undefined;
  if (env?.VITE_API_BASE && env.VITE_API_BASE.trim()) return env.VITE_API_BASE.trim().replace(/\/+$/, "");

  // dev default: same host as current page, but backend is commonly on :8787
  const url = new URL(window.location.href);
  const isLocal =
    url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
  if (isLocal) return `${url.protocol}//${url.hostname}:8787`;
  return `${url.protocol}//${url.host}`;
}

async function readJsonOrText(res: Response): Promise<any> {
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) return await res.json();
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export async function apiFetch<T>(
  base: string,
  path: string,
  init?: RequestInit,
): Promise<T> {
  const url = `${base}${path.startsWith("/") ? "" : "/"}${path}`;
  const res = await fetch(url, init);
  if (res.status === 204) return undefined as T;
  const body = await readJsonOrText(res);
  if (!res.ok) {
    const err = (body && typeof body === "object" ? body : null) as ApiError | null;
    const message =
      (err && typeof err.message === "string" && err.message) ||
      (typeof body === "string" ? body : "") ||
      `HTTP ${res.status}`;
    throw new Error(message);
  }
  return body as T;
}

export const RoomsApi = {
  list: (base: string) => apiFetch<Room[]>(base, "/rooms"),
  create: (base: string, name: string) =>
    apiFetch<Room>(base, "/rooms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    }),
  get: (base: string, roomId: string) => apiFetch<Room>(base, `/rooms/${roomId}`),
  join: (base: string, roomId: string, name: string) =>
    apiFetch<Participant>(base, `/rooms/${roomId}/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    }),
  leave: (base: string, roomId: string, participantId: string) =>
    apiFetch<Participant>(base, `/rooms/${roomId}/leave`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ participantId }),
    }),
  participants: (base: string, roomId: string) =>
    apiFetch<Array<{ id: string; name: string; joined_at: string }>>(base, `/rooms/${roomId}/participants`),
  messages: (base: string, roomId: string, limit = 50) =>
    apiFetch<Message[]>(base, `/rooms/${roomId}/messages?limit=${encodeURIComponent(String(limit))}`),
  addMessageHttp: (base: string, roomId: string, participantId: string, text: string) =>
    apiFetch<Message>(base, `/rooms/${roomId}/messages`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ participantId, text }),
    }),
};

