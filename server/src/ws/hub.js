function nowIso() {
  return new Date().toISOString();
}

function isNonEmptyString(x) {
  return typeof x === "string" && x.trim().length > 0;
}

function safeJsonParse(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (err) {
    return { ok: false, error: err };
  }
}

/**
 * WS hub: join handshake + room-scoped broadcasts.
 *
 * Protocol:
 * - client -> server: { type:"join", roomId, name, participantId }
 * - client -> server: { type:"chat_message", roomId, participantId, text }
 *
 * server -> client:
 * - participants_list: { type:"participants_list", roomId, participants:[{id,name,joined_at}] }
 * - user_joined: { type:"user_joined", roomId, participant:{id,name,joined_at} }
 * - user_left: { type:"user_left", roomId, participantId, left_at }
 * - chat_message: { type:"chat_message", roomId, message:{id,from:{participantId,name},text,ts} }
 *
 * @param {{ wss: import("ws").WebSocketServer, repo: import("../store/repo.js").Repo }} deps
 */
export function attachWsHub({ wss, repo }) {
  /** @type {Map<string, Set<any>>} */
  const roomToClients = new Map();
  /** @type {WeakMap<any, { joined: boolean, roomId?: string, participantId?: string, name?: string }>} */
  const clientMeta = new WeakMap();

  function getRoomSet(roomId) {
    let set = roomToClients.get(roomId);
    if (!set) {
      set = new Set();
      roomToClients.set(roomId, set);
    }
    return set;
  }

  function cleanupRoom(roomId) {
    const set = roomToClients.get(roomId);
    if (set && set.size === 0) roomToClients.delete(roomId);
  }

  function wsSend(ws, payload) {
    if (ws.readyState !== ws.OPEN) return;
    ws.send(JSON.stringify(payload));
  }

  function broadcast(roomId, payload, { except } = {}) {
    const set = roomToClients.get(roomId);
    const count = set?.size ?? 0;
    // eslint-disable-next-line no-console
    console.log(`[ws] broadcast type=${payload?.type} roomId=${roomId} clients=${count}`);
    if (!set) return;
    for (const ws of set) {
      if (except && ws === except) continue;
      wsSend(ws, payload);
    }
  }

  function closeRoomConnections(roomId, { code = 1000, reason = "Room closed" } = {}) {
    const set = roomToClients.get(roomId);
    const count = set?.size ?? 0;
    // eslint-disable-next-line no-console
    console.log(`[ws] closeRoom roomId=${roomId} clients=${count} code=${code} reason=${reason}`);
    if (!set) return;
    for (const ws of set) {
      disconnect(ws, code, reason);
    }
    roomToClients.delete(roomId);
  }

  function broadcastUserLeft(roomId, participantId, left_at) {
    broadcast(roomId, { type: "user_left", roomId, participantId, left_at });
  }

  function disconnect(ws, code, reason) {
    try {
      ws.close(code, reason);
    } catch {
      // ignore
    }
  }

  async function handleJoin(ws, msg) {
    const roomId = msg?.roomId;
    const participantId = msg?.participantId;
    const name = msg?.name;

    if (!isNonEmptyString(roomId) || !isNonEmptyString(participantId) || !isNonEmptyString(name)) {
      wsSend(ws, {
        type: "error",
        error: "ValidationError",
        message: "join requires non-empty roomId, participantId, name",
      });
      return disconnect(ws, 1008, "Invalid join");
    }

    // Validate room existence and participant is currently active in that room.
    try {
      await repo.getRoom(roomId);
      const active = await repo.listActiveParticipants(roomId);
      const participant = active.find((p) => p.id === participantId);
      if (!participant) {
        wsSend(ws, {
          type: "error",
          error: "Conflict",
          message: "Participant is not active in this room",
        });
        return disconnect(ws, 1008, "Participant inactive");
      }

      clientMeta.set(ws, {
        joined: true,
        roomId,
        participantId,
        name: participant.name,
      });

      const set = getRoomSet(roomId);
      set.add(ws);

      // eslint-disable-next-line no-console
      console.log(
        `[ws] join roomId=${roomId} participantId=${participantId} clientsInRoom=${set.size}`,
      );

      wsSend(ws, {
        type: "participants_list",
        roomId,
        participants: active.map((p) => ({ id: p.id, name: p.name, joined_at: p.joined_at })),
      });

      broadcast(roomId, {
        type: "user_joined",
        roomId,
        participant: { id: participant.id, name: participant.name, joined_at: participant.joined_at },
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error("[ws] join error", err);
      wsSend(ws, { type: "error", error: "InternalError", message: "Failed to join" });
      disconnect(ws, 1011, "Join failed");
    }
  }

  async function handleChatMessage(ws, msg) {
    const meta = clientMeta.get(ws);
    if (!meta?.joined || !isNonEmptyString(meta.roomId) || !isNonEmptyString(meta.participantId)) {
      wsSend(ws, { type: "error", error: "Conflict", message: "Must join before chat" });
      return;
    }

    const roomId = msg?.roomId;
    const participantId = msg?.participantId;
    const text = msg?.text;

    if (roomId !== meta.roomId || participantId !== meta.participantId) {
      wsSend(ws, {
        type: "error",
        error: "ValidationError",
        message: "roomId/participantId mismatch",
      });
      return;
    }

    if (!isNonEmptyString(text)) {
      wsSend(ws, { type: "error", error: "ValidationError", message: "text must be non-empty" });
      return;
    }

    try {
      const created = await repo.addMessage(roomId, { participantId, text });
      broadcast(roomId, {
        type: "chat_message",
        roomId,
        message: {
          id: created.id,
          from: created.from,
          text: created.text,
          ts: created.ts,
        },
      });
    } catch (err) {
      const code = err && typeof err === "object" && typeof err.code === "string" ? err.code : null;
      wsSend(ws, {
        type: "error",
        error: code ?? "InternalError",
        message: err?.message ?? "Failed to send message",
      });
    }
  }

  wss.on("connection", (ws, req) => {
    const remote = req.socket.remoteAddress || "unknown";
    clientMeta.set(ws, { joined: false });

    // eslint-disable-next-line no-console
    console.log(`[ws] connection remote=${remote}`);

    const joinDeadline = setTimeout(() => {
      const meta = clientMeta.get(ws);
      if (!meta?.joined) {
        wsSend(ws, {
          type: "error",
          error: "Conflict",
          message: "join handshake timeout",
        });
        disconnect(ws, 1008, "Join required");
      }
    }, 10_000);

    ws.on("message", (data) => {
      const parsed = safeJsonParse(data.toString());
      if (!parsed.ok) {
        wsSend(ws, {
          type: "error",
          error: "ValidationError",
          message: "Invalid JSON",
        });
        return;
      }

      const msg = parsed.value;
      const type = msg?.type;

      // eslint-disable-next-line no-console
      console.log(`[ws] recv type=${type} remote=${remote}`);

      if (type === "join") {
        const meta = clientMeta.get(ws);
        if (meta?.joined) {
          wsSend(ws, { type: "error", error: "Conflict", message: "Already joined" });
          return;
        }
        void handleJoin(ws, msg);
        return;
      }

      if (type === "chat_message") {
        void handleChatMessage(ws, msg);
        return;
      }

      wsSend(ws, {
        type: "error",
        error: "ValidationError",
        message: `Unknown message type: ${String(type)}`,
      });
    });

    ws.on("close", () => {
      clearTimeout(joinDeadline);

      const meta = clientMeta.get(ws);
      if (!meta?.joined || !isNonEmptyString(meta.roomId) || !isNonEmptyString(meta.participantId)) {
        // eslint-disable-next-line no-console
        console.log(`[ws] close remote=${remote} (not joined)`);
        return;
      }

      const set = roomToClients.get(meta.roomId);
      if (set) {
        set.delete(ws);
        cleanupRoom(meta.roomId);
      }

      // eslint-disable-next-line no-console
      console.log(
        `[ws] close roomId=${meta.roomId} participantId=${meta.participantId} clientsInRoom=${set?.size ?? 0}`,
      );
    });
  });

  return {
    /**
     * Broadcast a freshly-created message (e.g. created via REST).
     * @param {string} roomId
     * @param {{ id: string, from: { participantId: string, name: string }, text: string, ts: string }} message
     */
    broadcastChatMessage(roomId, message) {
      broadcast(roomId, { type: "chat_message", roomId, message });
    },

    /**
     * Broadcast a participant left (invoked from REST leave).
     * @param {string} roomId
     * @param {{ participantId: string, left_at: string }} payload
     */
    broadcastUserLeft(roomId, payload) {
      broadcastUserLeft(roomId, payload.participantId, payload.left_at);
    },

    /**
     * Close all sockets in a room (invoked from REST close/delete).
     * @param {string} roomId
     * @param {{ code?: number, reason?: string }} opts
     */
    closeRoomConnections(roomId, opts) {
      closeRoomConnections(roomId, opts);
    },
  };
}

