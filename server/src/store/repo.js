import crypto from "node:crypto";

function nowIso() {
  return new Date().toISOString();
}

function clampInt(n, min, max) {
  const x = Number(n);
  if (!Number.isFinite(x)) return min;
  return Math.max(min, Math.min(max, Math.trunc(x)));
}

function requireNonEmptyString(value, field) {
  if (typeof value !== "string" || value.trim().length === 0) {
    const err = new Error(`${field} must be a non-empty string`);
    err.code = "ValidationError";
    throw err;
  }
  return value.trim();
}

function notFound(message) {
  const err = new Error(message);
  err.code = "NotFound";
  return err;
}

function conflict(message) {
  const err = new Error(message);
  err.code = "Conflict";
  return err;
}

function isActiveParticipant(p) {
  return p && p.left_at == null;
}

function assertRoomOpen(room) {
  if (room.deleted_at != null) throw conflict("Room is deleted");
  if (room.closed_at != null) throw conflict("Room is closed");
}

export class Repo {
  /**
   * @param {{ db: import("./db.js").JsonDb }} opts
   */
  constructor({ db }) {
    this.db = db;
  }

  async listRooms() {
    const db = await this.db.read();
    // Hide soft-deleted rooms from listings.
    return db.rooms.filter((r) => r.deleted_at == null);
  }

  async getRoom(roomId) {
    const db = await this.db.read();
    const room = db.rooms.find((r) => r.id === roomId);
    if (!room || room.deleted_at != null) throw notFound("Room not found");
    return room;
  }

  async createRoom({ name }) {
    const trimmed = requireNonEmptyString(name, "name");
    const room = {
      id: crypto.randomUUID(),
      name: trimmed,
      created_at: nowIso(),
      closed_at: null,
      deleted_at: null,
    };

    await this.db.transact((db) => {
      db.rooms.push(room);
    });

    return room;
  }

  async closeRoom(roomId) {
    return await this.db.transact((db) => {
      const room = db.rooms.find((r) => r.id === roomId);
      if (!room || room.deleted_at != null) throw notFound("Room not found");
      if (room.closed_at != null) throw conflict("Room is already closed");
      room.closed_at = nowIso();
      return room;
    });
  }

  async softDeleteRoom(roomId) {
    await this.db.transact((db) => {
      const room = db.rooms.find((r) => r.id === roomId);
      if (!room) throw notFound("Room not found");
      if (room.deleted_at != null) throw conflict("Room is already deleted");
      if (room.closed_at != null) throw conflict("Room is closed");
      room.deleted_at = nowIso();
    });
  }

  async joinRoom(roomId, { name }) {
    const trimmed = requireNonEmptyString(name, "name");
    const participant = {
      id: crypto.randomUUID(),
      room_id: roomId,
      name: trimmed,
      joined_at: nowIso(),
      left_at: null,
    };

    return await this.db.transact((db) => {
      const room = db.rooms.find((r) => r.id === roomId);
      if (!room) throw notFound("Room not found");
      assertRoomOpen(room);
      db.participants.push(participant);
      return participant;
    });
  }

  async leaveRoom(roomId, { participantId }) {
    requireNonEmptyString(participantId, "participantId");

    return await this.db.transact((db) => {
      const room = db.rooms.find((r) => r.id === roomId);
      if (!room || room.deleted_at != null) throw notFound("Room not found");

      const participant = db.participants.find(
        (p) => p.id === participantId && p.room_id === roomId,
      );
      if (!participant) throw notFound("Participant not found");
      if (participant.left_at != null)
        throw conflict("Participant already left");

      participant.left_at = nowIso();
      return participant;
    });
  }

  async listActiveParticipants(roomId) {
    const db = await this.db.read();
    const room = db.rooms.find((r) => r.id === roomId);
    if (!room || room.deleted_at != null) throw notFound("Room not found");
    return db.participants
      .filter((p) => p.room_id === roomId)
      .filter(isActiveParticipant);
  }

  async listMessages(roomId, { limit = 50 } = {}) {
    const db = await this.db.read();
    const room = db.rooms.find((r) => r.id === roomId);
    if (!room || room.deleted_at != null) throw notFound("Room not found");

    const lim = clampInt(limit, 1, 200);
    const msgs = db.messages.filter((m) => m.room_id === roomId);
    return msgs.slice(Math.max(0, msgs.length - lim));
  }

  async addMessage(roomId, { participantId, text }) {
    requireNonEmptyString(participantId, "participantId");
    const trimmedText = requireNonEmptyString(text, "text");

    return await this.db.transact((db) => {
      const room = db.rooms.find((r) => r.id === roomId);
      if (!room) throw notFound("Room not found");
      assertRoomOpen(room);

      const participant = db.participants.find(
        (p) => p.id === participantId && p.room_id === roomId,
      );
      if (!participant) throw notFound("Participant not found");
      if (participant.left_at != null)
        throw conflict("Participant already left");

      const message = {
        id: crypto.randomUUID(),
        room_id: roomId,
        participant_id: participantId,
        text: trimmedText,
        ts: nowIso(),
      };

      db.messages.push(message);

      return {
        id: message.id,
        room_id: message.room_id,
        participant_id: message.participant_id,
        text: message.text,
        ts: message.ts,
        from: { participantId, name: participant.name },
      };
    });
  }
}

