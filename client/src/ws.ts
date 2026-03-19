import { LruSet } from "./lru";

export type WsServerError = { type: "error"; error: string; message: string };

export type WsParticipantsList = {
  type: "participants_list";
  roomId: string;
  participants: Array<{ id: string; name: string; joined_at: string }>;
};

export type WsUserJoined = {
  type: "user_joined";
  roomId: string;
  participant: { id: string; name: string; joined_at: string };
};

export type WsUserLeft = {
  type: "user_left";
  roomId: string;
  participantId: string;
  left_at: string;
};

export type WsChatMessage = {
  type: "chat_message";
  roomId: string;
  message: { id: string; from: { participantId: string; name: string }; text: string; ts: string };
};

export type WsServerEvent = WsServerError | WsParticipantsList | WsUserJoined | WsUserLeft | WsChatMessage;

export type WsStatus =
  | { state: "idle" }
  | { state: "connecting"; attempt: number; nextDelayMs?: number }
  | { state: "open"; attempt: number }
  | { state: "closed"; willRetry: boolean; nextDelayMs?: number }
  | { state: "error"; message: string; willRetry: boolean; nextDelayMs?: number };

function defaultWsBaseFromApiBase(apiBase: string): string {
  const u = new URL(apiBase);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.pathname = "/ws";
  u.search = "";
  u.hash = "";
  return u.toString();
}

function safeParseJson(text: string): unknown | null {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

type JoinInfo = { roomId: string; participantId: string; name: string };

export class RoomWsClient {
  private ws: WebSocket | null = null;
  private readonly delays = [1000, 2000, 5000];
  private stopped = true;
  private attempt = 0;
  private timer: number | null = null;
  private joinInfo: JoinInfo | null = null;
  private readonly wsUrl: string;
  private readonly seenMessageIds = new LruSet<string>(1200);

  onEvent: (ev: WsServerEvent) => void = () => {};
  onStatus: (s: WsStatus) => void = () => {};

  constructor(opts: { apiBase: string; wsUrl?: string }) {
    this.wsUrl = opts.wsUrl ?? defaultWsBaseFromApiBase(opts.apiBase);
  }

  get isOpen(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  start(join: JoinInfo): void {
    this.joinInfo = join;
    this.stopped = false;
    this.attempt = 0;
    this.clearTimer();
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.joinInfo = null;
    this.clearTimer();
    this.seenMessageIds.clear();
    try {
      this.ws?.close(1000, "Client stopped");
    } catch {
      // ignore
    }
    this.ws = null;
    this.onStatus({ state: "idle" });
  }

  sendChat(roomId: string, participantId: string, text: string): boolean {
    if (!this.isOpen) return false;
    this.ws!.send(JSON.stringify({ type: "chat_message", roomId, participantId, text }));
    return true;
  }

  private clearTimer() {
    if (this.timer != null) window.clearTimeout(this.timer);
    this.timer = null;
  }

  private scheduleReconnect() {
    if (this.stopped) return;
    const delay = this.delays[this.attempt % this.delays.length];
    this.onStatus({ state: "closed", willRetry: true, nextDelayMs: delay });
    this.timer = window.setTimeout(() => {
      this.attempt += 1;
      this.connect();
    }, delay);
  }

  private connect() {
    if (this.stopped) return;
    if (!this.joinInfo) return;

    this.onStatus({
      state: "connecting",
      attempt: this.attempt,
      nextDelayMs: this.delays[this.attempt % this.delays.length],
    });

    const ws = new WebSocket(this.wsUrl);
    this.ws = ws;

    ws.addEventListener("open", () => {
      if (this.stopped || !this.joinInfo) return;
      this.onStatus({ state: "open", attempt: this.attempt });
      ws.send(
        JSON.stringify({
          type: "join",
          roomId: this.joinInfo.roomId,
          participantId: this.joinInfo.participantId,
          name: this.joinInfo.name,
        }),
      );
    });

    ws.addEventListener("message", (ev) => {
      const raw = typeof ev.data === "string" ? ev.data : "";
      const parsed = safeParseJson(raw);
      if (!parsed || typeof parsed !== "object") return;

      const type = (parsed as any).type;
      if (type === "chat_message") {
        const msgId = (parsed as any)?.message?.id;
        if (typeof msgId === "string") {
          if (this.seenMessageIds.has(msgId)) return;
          this.seenMessageIds.add(msgId);
        }
      }

      this.onEvent(parsed as WsServerEvent);
    });

    ws.addEventListener("close", () => {
      if (this.stopped) return;
      this.scheduleReconnect();
    });

    ws.addEventListener("error", () => {
      if (this.stopped) return;
      const delay = this.delays[this.attempt % this.delays.length];
      this.onStatus({ state: "error", message: "WebSocket error", willRetry: true, nextDelayMs: delay });
      // close will also fire; schedule from close
    });
  }
}

