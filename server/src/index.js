import http from "node:http";
import cors from 'cors';
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer } from "ws";
import { JsonDb } from "./store/db.js";
import { Repo } from "./store/repo.js";
import { errorHandler, notFoundHandler } from "./http/errors.js";
import { roomsRouter } from "./routes/rooms.js";
import { attachWsHub } from "./ws/hub.js";

const PORT = Number(process.env.PORT || 8787);

const app = express();
app.use(express.json());
app.use(cors());

app.get("/health", (_req, res) => {
  res.status(200).json({ ok: true });
});

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const dbFilePath = path.join(__dirname, "..", "data", "db.json");
const db = new JsonDb({ filePath: dbFilePath });
const repo = new Repo({ db });

app.get("/", (_req, res) => {
  res.status(200).type("text/plain").send("Conference rooms service (REST + WS).");
});

const server = http.createServer(app);

const wss = new WebSocketServer({ server, path: "/ws" });
const wsHub = attachWsHub({ wss, repo });

// REST routes can broadcast to WS clients in the same room.
app.use(roomsRouter({ repo, wsHub }));

app.use(notFoundHandler);
app.use(errorHandler);

server.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`Server listening on http://localhost:${PORT}`);
  // eslint-disable-next-line no-console
  console.log(`WebSocket on ws://localhost:${PORT}/ws`);
});

