import express from "express";
import { asyncRoute } from "../http/errors.js";

/**
 * @param {{ repo: import("../store/repo.js").Repo, wsHub?: any }} deps
 */
export function roomsRouter({ repo, wsHub }) {
  const router = express.Router();

  router.post(
    "/rooms",
    asyncRoute(async (req, res) => {
      const room = await repo.createRoom({ name: req.body?.name });
      res.status(201).json(room);
    }),
  );

  router.get(
    "/rooms",
    asyncRoute(async (_req, res) => {
      const rooms = await repo.listRooms();
      res.status(200).json(rooms);
    }),
  );

  router.get(
    "/rooms/:roomId",
    asyncRoute(async (req, res) => {
      const room = await repo.getRoom(req.params.roomId);
      res.status(200).json(room);
    }),
  );

  router.post(
    "/rooms/:roomId/close",
    asyncRoute(async (req, res) => {
      const room = await repo.closeRoom(req.params.roomId);
      wsHub?.closeRoomConnections?.(req.params.roomId, { code: 1000, reason: "Room closed" });
      res.status(200).json(room);
    }),
  );

  router.delete(
    "/rooms/:roomId",
    asyncRoute(async (req, res) => {
      await repo.softDeleteRoom(req.params.roomId);
      wsHub?.closeRoomConnections?.(req.params.roomId, { code: 1000, reason: "Room deleted" });
      res.status(204).end();
    }),
  );

  router.post(
    "/rooms/:roomId/join",
    asyncRoute(async (req, res) => {
      const participant = await repo.joinRoom(req.params.roomId, {
        name: req.body?.name,
      });
      res.status(201).json(participant);
    }),
  );

  router.post(
    "/rooms/:roomId/leave",
    asyncRoute(async (req, res) => {
      const participant = await repo.leaveRoom(req.params.roomId, {
        participantId: req.body?.participantId,
      });
      if (participant?.left_at) {
        wsHub?.broadcastUserLeft?.(req.params.roomId, {
          participantId: participant.id,
          left_at: participant.left_at,
        });
      }
      res.status(200).json(participant);
    }),
  );

  router.get(
    "/rooms/:roomId/participants",
    asyncRoute(async (req, res) => {
      const participants = await repo.listActiveParticipants(req.params.roomId);
      res.status(200).json(participants);
    }),
  );

  router.get(
    "/rooms/:roomId/messages",
    asyncRoute(async (req, res) => {
      const messages = await repo.listMessages(req.params.roomId, {
        limit: req.query?.limit,
      });
      res.status(200).json(messages);
    }),
  );

  router.post(
    "/rooms/:roomId/messages",
    asyncRoute(async (req, res) => {
      const message = await repo.addMessage(req.params.roomId, {
        participantId: req.body?.participantId,
        text: req.body?.text,
      });
      wsHub?.broadcastChatMessage?.(req.params.roomId, {
        id: message.id,
        from: message.from,
        text: message.text,
        ts: message.ts,
      });
      res.status(201).json(message);
    }),
  );

  return router;
}

