function toAppError(err) {
  if (err && typeof err === "object" && typeof err.code === "string") return err;
  return err ?? new Error("Unknown error");
}

export function asyncRoute(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

export function notFoundHandler(_req, res) {
  res.status(404).json({ error: "NotFound", message: "Route not found" });
}

export function errorHandler(err, _req, res, _next) {
  const e = toAppError(err);

  const code = typeof e.code === "string" ? e.code : "InternalError";
  const message =
    typeof e.message === "string" && e.message.trim().length > 0
      ? e.message
      : "Internal error";

  /** @type {Record<string, number>} */
  const codeToStatus = {
    ValidationError: 400,
    NotFound: 404,
    Conflict: 409,
    InternalError: 500,
  };

  const status = codeToStatus[code] ?? 500;
  const safeCode = codeToStatus[code] ? code : "InternalError";

  if (status >= 500) {
    // eslint-disable-next-line no-console
    console.error(e);
  }

  res.status(status).json({ error: safeCode, message });
}

