import "./styles.css";
import { RoomsApi, defaultApiBase, type Room } from "./api";
import { LruSet } from "./lru";
import { RoomWsClient, type WsServerEvent } from "./ws";

type View = { kind: "rooms" } | { kind: "room"; roomId: string };

type Session = { roomId: string; participantId: string; name: string };

type ParticipantMini = { id: string; name: string; joined_at: string };

type ChatItem = { id: string; from: { participantId: string; name: string }; text: string; ts: string };

const LS_SESSION_KEY = "cr:lastSession";

function qs<T extends Element>(root: ParentNode, sel: string): T {
  const el = root.querySelector(sel);
  if (!el) throw new Error(`Missing element: ${sel}`);
  return el as T;
}

function clamp(n: number, min: number, max: number) {
  return Math.max(min, Math.min(max, n));
}

function fmtTs(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString();
}

function roomBadges(r: Room): string {
  const bits: string[] = [];
  if (r.closed_at) bits.push(`<span class="badge closed">closed</span>`);
  if (r.deleted_at) bits.push(`<span class="badge deleted">deleted</span>`);
  return bits.join("");
}

function loadSession(): Session | null {
  try {
    const raw = localStorage.getItem(LS_SESSION_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<Session>;
    if (!v.roomId || !v.participantId || !v.name) return null;
    return { roomId: String(v.roomId), participantId: String(v.participantId), name: String(v.name) };
  } catch {
    return null;
  }
}

function saveSession(s: Session | null) {
  if (!s) {
    localStorage.removeItem(LS_SESSION_KEY);
    return;
  }
  localStorage.setItem(LS_SESSION_KEY, JSON.stringify(s));
}

function makeToast() {
  const el = document.createElement("div");
  el.className = "toast";
  document.body.appendChild(el);
  let t: number | null = null;
  return {
    show(message: string, detail?: string) {
      el.innerHTML = `<div>${message}</div>${detail ? `<div class="muted">${detail}</div>` : ""}`;
      el.classList.add("show");
      if (t) window.clearTimeout(t);
      t = window.setTimeout(() => el.classList.remove("show"), 3800);
    },
  };
}

const toast = makeToast();

const app = document.querySelector<HTMLDivElement>("#app");
if (!app) throw new Error("Missing #app");

let apiBase = defaultApiBase();
let view: View = { kind: "rooms" };

let rooms: Room[] = [];
let activeRoom: Room | null = null;
let session: Session | null = loadSession();

let participants = new Map<string, ParticipantMini>();
let chat: ChatItem[] = [];
const seenChatIds = new LruSet<string>(1600);

const ws = new RoomWsClient({ apiBase });
let wsStateText = "idle";
let lastSyncedAttempt = -1;

async function syncRoomAfterReconnect(roomId: string) {
  const s = session;
  if (!s || s.roomId !== roomId) return;
  try {
    const [ps, msgs] = await Promise.all([
      RoomsApi.participants(apiBase, roomId),
      RoomsApi.messages(apiBase, roomId, 50),
    ]);

    participants = new Map(ps.map((p) => [p.id, p]));

    // Merge messages into current chat with dedup.
    for (const m of msgs) {
      const id = m.id;
      if (seenChatIds.has(id)) continue;
      const from =
        (m as any).from && typeof (m as any).from?.participantId === "string"
          ? (m as any).from
          : { participantId: m.participant_id, name: participants.get(m.participant_id)?.name ?? "Unknown" };
      seenChatIds.add(id);
      chat.push({ id, from, text: m.text, ts: m.ts });
    }

    render({ scrollChatToBottom: true });
  } catch (e: any) {
    toast.show("Resync failed", e?.message || String(e));
  }
}

ws.onStatus = (s) => {
  if (s.state === "idle") wsStateText = "idle";
  if (s.state === "connecting") wsStateText = `connecting (attempt ${s.attempt + 1})`;
  if (s.state === "open") {
    wsStateText = "open";
    // On reconnect, refresh participants + recent messages from REST (dedup protects from duplicates).
    if (view.kind === "room" && session && session.roomId === view.roomId && s.attempt > 0 && lastSyncedAttempt !== s.attempt) {
      lastSyncedAttempt = s.attempt;
      void syncRoomAfterReconnect(view.roomId);
    }
  }
  if (s.state === "closed") wsStateText = s.willRetry ? `closed (reconnect in ${s.nextDelayMs}ms)` : "closed";
  if (s.state === "error")
    wsStateText = s.willRetry ? `error (reconnect in ${s.nextDelayMs}ms)` : `error (${s.message})`;
  render();
};

ws.onEvent = (ev: WsServerEvent) => {
  if (ev.type === "participants_list") {
    participants = new Map(ev.participants.map((p) => [p.id, p]));
    render();
    return;
  }
  if (ev.type === "user_joined") {
    participants.set(ev.participant.id, ev.participant);
    render();
    return;
  }
  if (ev.type === "user_left") {
    participants.delete(ev.participantId);
    render();
    return;
  }
  if (ev.type === "chat_message") {
    const id = ev.message.id;
    if (seenChatIds.has(id)) return;
    seenChatIds.add(id);
    chat.push({ id, from: ev.message.from, text: ev.message.text, ts: ev.message.ts });
    render({ scrollChatToBottom: true });
    return;
  }
  if (ev.type === "error") {
    toast.show("Server error", `${ev.error}: ${ev.message}`);
    return;
  }
};

function setView(next: View) {
  view = next;
  render();
}

async function refreshRooms() {
  rooms = await RoomsApi.list(apiBase);
  render();
}

async function enterRoom(roomId: string, s: Session) {
  session = s;
  saveSession(session);
  setView({ kind: "room", roomId });
  lastSyncedAttempt = -1;

  activeRoom = await RoomsApi.get(apiBase, roomId);

  // REST sync (useful after reconnects)
  const [ps, msgs] = await Promise.all([
    RoomsApi.participants(apiBase, roomId),
    RoomsApi.messages(apiBase, roomId, 50),
  ]);

  participants = new Map(ps.map((p) => [p.id, p]));

  chat = [];
  seenChatIds.clear();
  for (const m of msgs) {
    // repo currently returns `{ id, room_id, participant_id, text, ts, from }`
    const id = m.id;
    const from =
      (m as any).from && typeof (m as any).from?.participantId === "string"
        ? (m as any).from
        : { participantId: m.participant_id, name: participants.get(m.participant_id)?.name ?? "Unknown" };
    if (seenChatIds.has(id)) continue;
    seenChatIds.add(id);
    chat.push({ id, from, text: m.text, ts: m.ts });
  }

  ws.start({ roomId, participantId: s.participantId, name: s.name });
  render({ scrollChatToBottom: true });
}

async function leaveRoom() {
  const s = session;
  if (!s) return;

  try {
    await RoomsApi.leave(apiBase, s.roomId, s.participantId);
  } catch (e: any) {
    toast.show("Leave failed", e?.message || String(e));
  }

  ws.stop();
  session = null;
  saveSession(null);
  activeRoom = null;
  participants = new Map();
  chat = [];
  seenChatIds.clear();
  lastSyncedAttempt = -1;
  await refreshRooms();
  setView({ kind: "rooms" });
}

function render(opts?: { scrollChatToBottom?: boolean }) {
  const pillDot =
    wsStateText === "open" ? "dot ok" : wsStateText.startsWith("connecting") ? "dot warn" : wsStateText === "idle" ? "dot" : "dot bad";

  app.innerHTML = `
    <div class="wrap">
      <div class="topbar">
        <div class="title">
          <h1>Conference rooms</h1>
          <div class="subtitle">
            API: <code>${apiBase}</code>
            <span style="opacity:.65">·</span>
            WS: <code>${new URL(apiBase).protocol === "https:" ? "wss" : "ws"}://…/ws</code>
          </div>
        </div>
        <div class="pill" title="WebSocket state">
          <span class="${pillDot}"></span>
          <span>${wsStateText}</span>
        </div>
      </div>

      <div class="grid">
        <div class="card">
          <div class="hd">
            <h2>Rooms</h2>
            <div class="row" style="flex:0; gap:8px;">
              <button class="btn-ghost" data-act="refreshRooms">Refresh</button>
            </div>
          </div>
          <div class="bd">
            <div class="row" style="margin-bottom:10px;">
              <input data-el="newRoomName" placeholder="New room name…" />
              <button data-act="createRoom">Create</button>
            </div>
            <div class="small" style="margin-bottom:10px;">
              Tip: click a room to join. Closed/deleted rooms will reject join with 409.
            </div>
            <div class="list" data-el="roomsList"></div>
          </div>
        </div>

        <div class="card">
          <div class="hd">
            <h2>${view.kind === "room" ? `Room` : "Preview"}</h2>
            <div class="row" style="flex:0; gap:8px;">
              ${
                view.kind === "room"
                  ? `<button class="btn-danger" data-act="leaveRoom">Leave</button>`
                  : `<button class="btn-ghost" data-act="resumeLast" ${session ? "" : "disabled"}>Resume</button>`
              }
            </div>
          </div>
          <div class="bd" data-el="rightPane"></div>
        </div>
      </div>
    </div>
  `;

  const roomsList = qs<HTMLDivElement>(app, `[data-el="roomsList"]`);
  if (!rooms.length) {
    roomsList.innerHTML = `<div class="small">No rooms yet. Create the first one.</div>`;
  } else {
    roomsList.innerHTML = rooms
      .map(
        (r) => `
          <div class="item">
            <div class="meta">
              <div class="name">${escapeHtml(r.name)}</div>
              <div class="small"><code>${r.id}</code> · created ${escapeHtml(fmtTs(r.created_at))}</div>
              <div class="badges">${roomBadges(r)}</div>
            </div>
            <div class="row" style="flex:0; gap:8px;">
              <button data-act="openJoin" data-room="${escapeAttr(r.id)}">Join</button>
            </div>
          </div>
        `,
      )
      .join("");
  }

  const rightPane = qs<HTMLDivElement>(app, `[data-el="rightPane"]`);

  if (view.kind !== "room") {
    rightPane.innerHTML = `
      <div class="split">
        <div>
          <div class="small" style="margin-bottom:8px;">Join flow</div>
          <div class="row" style="margin-bottom:10px;">
            <input data-el="manualRoomId" placeholder="Room id…" />
            <button data-act="openJoinManual">Join</button>
          </div>
          <div class="small">
            If you already joined before, use “Resume” to re-open the last session (and WS will reconnect automatically).
          </div>
        </div>
        <div>
          <div class="small" style="margin-bottom:8px;">Settings</div>
          <div class="row" style="margin-bottom:10px;">
            <input data-el="apiBaseInput" value="${escapeAttr(apiBase)}" />
            <button class="btn-ghost" data-act="setApiBase">Apply</button>
          </div>
          <div class="small">You can also set <code>VITE_API_BASE</code> in Vite env.</div>
        </div>
      </div>
    `;
  } else {
    const roomId = view.roomId;
    const s = session;
    const title = activeRoom ? escapeHtml(activeRoom.name) : roomId;
    const myName = s ? escapeHtml(s.name) : "—";
    const myPid = s ? `<code>${escapeHtml(s.participantId)}</code>` : "—";

    rightPane.innerHTML = `
      <div style="display:flex; flex-direction:column; gap:12px;">
        <div class="item" style="align-items:flex-start;">
          <div class="meta">
            <div class="name">${title}</div>
            <div class="small">roomId: <code>${escapeHtml(roomId)}</code></div>
            <div class="small">you: <b>${myName}</b> · participantId: ${myPid}</div>
          </div>
          <div class="badges">${activeRoom ? roomBadges(activeRoom) : ""}</div>
        </div>

        <div class="split">
          <div class="card" style="box-shadow:none;">
            <div class="hd"><h2>Participants</h2></div>
            <div class="bd">
              <div class="list">
                ${
                  participants.size
                    ? Array.from(participants.values())
                        .sort((a, b) => a.name.localeCompare(b.name))
                        .map((p) => `<div class="item"><div class="meta"><div class="name">${escapeHtml(p.name)}</div><div class="small"><code>${escapeHtml(p.id)}</code></div></div></div>`)
                        .join("")
                    : `<div class="small">No active participants.</div>`
                }
              </div>
            </div>
          </div>

          <div class="card" style="box-shadow:none;">
            <div class="hd"><h2>Chat</h2></div>
            <div class="bd" style="display:flex; flex-direction:column; gap:10px;">
              <div class="chatlog" data-el="chatlog">
                ${
                  chat.length
                    ? chat
                        .map(
                          (m) => `
                            <div class="msg">
                              <div class="top">
                                <div class="from">${escapeHtml(m.from.name)}</div>
                                <div class="ts">${escapeHtml(fmtTs(m.ts))}</div>
                              </div>
                              <div class="text">${escapeHtml(m.text)}</div>
                            </div>
                          `,
                        )
                        .join("")
                    : `<div class="small">No messages yet. Say hi.</div>`
                }
              </div>
              <div class="row">
                <textarea data-el="chatText" placeholder="Message… (Enter to send, Shift+Enter for newline)"></textarea>
                <button data-act="sendChat" ${s ? "" : "disabled"}>Send</button>
              </div>
              <div class="small">Send uses WS when connected, otherwise falls back to HTTP.</div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  wireHandlers();

  if (opts?.scrollChatToBottom) {
    const log = app.querySelector<HTMLDivElement>(`[data-el="chatlog"]`);
    if (log) log.scrollTop = log.scrollHeight;
  }
}

function wireHandlers() {
  const on = (sel: string, fn: (e: Event, el: HTMLElement) => void) => {
    for (const el of Array.from(app.querySelectorAll<HTMLElement>(sel))) {
      el.addEventListener("click", (e) => fn(e, el));
    }
  };

  on(`[data-act="refreshRooms"]`, async () => {
    try {
      await refreshRooms();
    } catch (e: any) {
      toast.show("Failed to load rooms", e?.message || String(e));
    }
  });

  on(`[data-act="createRoom"]`, async () => {
    const input = app.querySelector<HTMLInputElement>(`[data-el="newRoomName"]`);
    const name = input?.value?.trim() ?? "";
    if (!name) return toast.show("Room name required");
    try {
      await RoomsApi.create(apiBase, name);
      if (input) input.value = "";
      await refreshRooms();
      toast.show("Room created");
    } catch (e: any) {
      toast.show("Create failed", e?.message || String(e));
    }
  });

  on(`[data-act="openJoin"]`, (_e, el) => {
    const roomId = el.getAttribute("data-room") || "";
    openJoinDialog(roomId);
  });

  on(`[data-act="openJoinManual"]`, () => {
    const input = app.querySelector<HTMLInputElement>(`[data-el="manualRoomId"]`);
    const roomId = input?.value?.trim() ?? "";
    if (!roomId) return toast.show("Room id required");
    openJoinDialog(roomId);
  });

  on(`[data-act="setApiBase"]`, async () => {
    const input = app.querySelector<HTMLInputElement>(`[data-el="apiBaseInput"]`);
    const next = (input?.value || "").trim().replace(/\/+$/, "");
    if (!next) return toast.show("API base required");
    apiBase = next;
    // restart WS if in-room
    ws.stop();
    wsStateText = "idle";
    render();
    try {
      await refreshRooms();
      toast.show("API base updated");
    } catch (e: any) {
      toast.show("API base updated", "But loading rooms failed — check server URL.");
    }
  });

  on(`[data-act="resumeLast"]`, async () => {
    const s = loadSession();
    if (!s) return toast.show("No previous session");
    try {
      await enterRoom(s.roomId, s);
      toast.show("Resumed");
    } catch (e: any) {
      toast.show("Resume failed", e?.message || String(e));
    }
  });

  on(`[data-act="leaveRoom"]`, async () => {
    await leaveRoom();
    toast.show("Left room");
  });

  on(`[data-act="sendChat"]`, async () => {
    await doSendChat();
  });

  const ta = app.querySelector<HTMLTextAreaElement>(`[data-el="chatText"]`);
  if (ta) {
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        void doSendChat();
      }
    });
  }
}

async function doSendChat() {
  if (view.kind !== "room") return;
  if (!session) return toast.show("Not joined");

  const ta = app.querySelector<HTMLTextAreaElement>(`[data-el="chatText"]`);
  const text = (ta?.value ?? "").trim();
  if (!text) return;

  const ok = ws.sendChat(session.roomId, session.participantId, text);
  if (!ok) {
    try {
      await RoomsApi.addMessageHttp(apiBase, session.roomId, session.participantId, text);
    } catch (e: any) {
      toast.show("Send failed", e?.message || String(e));
      return;
    }
  }

  if (ta) ta.value = "";
}

function openJoinDialog(roomId: string) {
  const overlay = document.createElement("div");
  overlay.style.position = "fixed";
  overlay.style.inset = "0";
  overlay.style.background = "rgba(0,0,0,.55)";
  overlay.style.display = "grid";
  overlay.style.placeItems = "center";
  overlay.style.padding = "18px";

  const card = document.createElement("div");
  card.className = "card";
  card.style.width = "min(520px, 100%)";
  card.innerHTML = `
    <div class="hd">
      <h2>Join room</h2>
      <button class="btn-ghost" data-act="close">Close</button>
    </div>
    <div class="bd" style="display:flex; flex-direction:column; gap:10px;">
      <div class="small">roomId</div>
      <input data-el="roomId" value="${escapeAttr(roomId)}" />
      <div class="small">Your name</div>
      <input data-el="name" placeholder="e.g. Alice" />
      <div class="row" style="margin-top:6px;">
        <button class="btn-ghost" data-act="cancel">Cancel</button>
        <button data-act="join">Join</button>
      </div>
      <div class="small">This calls <code>POST /rooms/:roomId/join</code>, then opens WS and sends <code>{type:"join"…}</code>.</div>
    </div>
  `;

  overlay.appendChild(card);
  document.body.appendChild(overlay);

  const close = () => overlay.remove();
  card.querySelector(`[data-act="close"]`)?.addEventListener("click", close);
  card.querySelector(`[data-act="cancel"]`)?.addEventListener("click", close);
  overlay.addEventListener("click", (e) => {
    if (e.target === overlay) close();
  });

  const nameEl = card.querySelector<HTMLInputElement>(`[data-el="name"]`);
  nameEl?.focus();

  card.querySelector(`[data-act="join"]`)?.addEventListener("click", async () => {
    const rid = (card.querySelector<HTMLInputElement>(`[data-el="roomId"]`)?.value || "").trim();
    const name = (card.querySelector<HTMLInputElement>(`[data-el="name"]`)?.value || "").trim();
    if (!rid) return toast.show("Room id required");
    if (!name) return toast.show("Name required");

    try {
      const p = await RoomsApi.join(apiBase, rid, name);
      close();
      await enterRoom(rid, { roomId: rid, participantId: p.id, name: p.name });
      toast.show("Joined", `${p.name}`);
    } catch (e: any) {
      toast.show("Join failed", e?.message || String(e));
    }
  });
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeAttr(s: string): string {
  return escapeHtml(s);
}

async function bootstrap() {
  try {
    await refreshRooms();
  } catch (e: any) {
    toast.show("Failed to reach server", e?.message || String(e));
  }

  // If there is a stored session, show Resume button; don't auto-join without user intent.
  render();
}

void bootstrap();

