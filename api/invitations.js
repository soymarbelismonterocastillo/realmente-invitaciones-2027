const crypto = require("crypto");

const GITHUB_OWNER = process.env.DB_GITHUB_OWNER || "soymarbelismonterocastillo";
const GITHUB_REPO = process.env.DB_GITHUB_REPO || "realmente-invitaciones-db";
const GITHUB_TOKEN = process.env.DB_GITHUB_TOKEN;
const ADMIN_PIN = process.env.ADMIN_PIN || "RM2027";

const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}

function randomCodePart(len) {
  const bytes = crypto.randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) {
    out += ALPHABET[bytes[i] % ALPHABET.length];
  }
  return out;
}

function normalizePrefix(name) {
  const clean = (name || "INV")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z]/g, "");
  return (clean.slice(0, 4) || "INV").padEnd(3, "X");
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function normalizePhone(phone) {
  const digits = String(phone || "").replace(/\D/g, "");
  return digits.length > 9 ? digits.slice(-9) : digits;
}

function isExpired(expiresAt) {
  if (!expiresAt) return false;
  const ts = Date.parse(expiresAt);
  if (Number.isNaN(ts)) return false;
  return Date.now() > ts;
}

async function readDb() {
  if (!GITHUB_TOKEN) {
    throw new Error("DB_GITHUB_TOKEN no configurado en el servidor.");
  }
  const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/db.json?ref=main`;
  const resp = await fetch(url, {
    headers: {
      Authorization: `token ${GITHUB_TOKEN}`,
      Accept: "application/vnd.github.v3+json",
      "User-Agent": "RealMente-Invitaciones-2027"
    },
    cache: "no-store"
  });
  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`Error leyendo DB (${resp.status}): ${txt}`);
  }
  const file = await resp.json();
  const decoded = Buffer.from(file.content, "base64").toString("utf-8");
  return { db: JSON.parse(decoded), sha: file.sha };
}

async function writeDb(db, sha, message) {
  const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/db.json`;
  const content = Buffer.from(JSON.stringify(db, null, 2), "utf-8").toString("base64");
  const resp = await fetch(url, {
    method: "PUT",
    headers: {
      Authorization: `token ${GITHUB_TOKEN}`,
      Accept: "application/vnd.github.v3+json",
      "Content-Type": "application/json",
      "User-Agent": "RealMente-Invitaciones-2027"
    },
    body: JSON.stringify({
      message: message || "chore: update db.json",
      content,
      sha,
      branch: "main"
    })
  });
  if (resp.status === 409) {
    return { conflict: true };
  }
  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`Error guardando DB (${resp.status}): ${txt}`);
  }
  return { conflict: false };
}

async function mutateDb(mutator, message, maxRetries = 3) {
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    const { db, sha } = await readDb();
    const result = await mutator(db);
    if (result && result.abort) {
      return result.response;
    }
    const writeRes = await writeDb(db, sha, message);
    if (!writeRes.conflict) {
      return result ? result.response : { ok: true };
    }
  }
  throw new Error("Hubo mucha concurrencia en este segundo. Por favor intenta nuevamente.");
}

async function parseBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function checkPin(pin) {
  return String(pin || "").trim() === String(ADMIN_PIN).trim();
}

function createUniqueCode(db, edCode, prefix, buyerId, buyerName, now) {
  const existingSet = new Set(db.codes.map((c) => c.code));
  let code = "";
  do {
    code = `${edCode}-${prefix}-${randomCodePart(4)}`;
  } while (existingSet.has(code));
  return {
    code,
    buyerId,
    buyerName,
    status: "DISPONIBLE",
    allowException: false,
    guestName: null,
    guestEmail: null,
    guestWhatsapp: null,
    confirmedFirstTime: false,
    redeemedAt: null,
    createdAt: now
  };
}

module.exports = async function handler(req, res) {
  try {
    const urlObj = new URL(req.url, `https://${req.headers.host || "localhost"}`);
    const method = req.method || "GET";

    if (method === "GET") {
      const action = urlObj.searchParams.get("action") || "check";

      if (action === "check") {
        const rawCode = (urlObj.searchParams.get("code") || "").trim().toUpperCase();
        if (!rawCode) {
          return sendJson(res, 400, { ok: false, error: "Ingresa tu código de invitación." });
        }
        const { db } = await readDb();
        const item = db.codes.find((c) => c.code === rawCode);
        if (!item) {
          return sendJson(res, 404, {
            ok: false,
            reason: "not_found",
            error: "No encontramos ese código. Revisa que esté bien escrito o pídele el enlace nuevamente a quien te invitó."
          });
        }
        const expired = isExpired(db.edition.expiresAt) && !item.allowException;
        return sendJson(res, 200, {
          ok: true,
          code: item.code,
          status: item.status,
          kind: item.kind || "gift",
          expired,
          buyerName: item.buyerName,
          edition: {
            code: db.edition.code,
            name: db.edition.name,
            startLabel: db.edition.startLabel,
            expiresAt: db.edition.expiresAt,
            whatsappMarbelis: db.edition.whatsappMarbelis
          }
        });
      }

      if (action === "edition") {
        const { db } = await readDb();
        return sendJson(res, 200, {
          ok: true,
          edition: {
            code: db.edition.code,
            name: db.edition.name,
            startLabel: db.edition.startLabel,
            expiresAt: db.edition.expiresAt,
            welcomeGroupUrl: db.edition.welcomeGroupUrl || "",
            whatsappMarbelis: db.edition.whatsappMarbelis || "5491134035203"
          }
        });
      }

      if (action === "kit") {
        const token = (urlObj.searchParams.get("token") || "").trim();
        if (!token) {
          return sendJson(res, 400, { ok: false, error: "Enlace de regalo incompleto." });
        }
        const { db } = await readDb();
        const buyer = db.buyers.find((b) => b.kitToken === token);
        if (!buyer) {
          return sendJson(res, 404, { ok: false, error: "No encontramos este kit de invitaciones." });
        }
        const passes = db.codes
          .filter((c) => c.buyerId === buyer.id)
          .map((c) => ({
            code: c.code,
            status: c.status,
            guestName: c.guestName || null,
            redeemedAt: c.redeemedAt || null
          }));
        return sendJson(res, 200, {
          ok: true,
          buyer: {
            name: buyer.name,
            ticket: buyer.ticket,
            passesCount: buyer.passesCount
          },
          passes,
          edition: {
            code: db.edition.code,
            name: db.edition.name,
            startLabel: db.edition.startLabel,
            expiresAt: db.edition.expiresAt,
            welcomeGroupUrl: db.edition.welcomeGroupUrl || "",
            whatsappMarbelis: db.edition.whatsappMarbelis || "5491134035203"
          }
        });
      }

      return sendJson(res, 400, { ok: false, error: "Acción no válida." });
    }

    if (method === "POST") {
      const body = await parseBody(req);
      const action = body.action;

      if (action === "redeem") {
        const rawCode = String(body.code || "").trim().toUpperCase();
        const guestName = String(body.guestName || "").trim();
        const guestEmail = normalizeEmail(body.guestEmail);
        const guestWhatsapp = String(body.guestWhatsapp || "").trim();
        const confirmedFirstTime = Boolean(body.confirmedFirstTime);

        if (!rawCode || !guestName || !guestEmail || !guestWhatsapp) {
          return sendJson(res, 400, { ok: false, error: "Por favor completa todos los campos." });
        }
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guestEmail)) {
          return sendJson(res, 400, { ok: false, error: "Ingresa un correo electrónico válido." });
        }
        if (normalizePhone(guestWhatsapp).length < 7) {
          return sendJson(res, 400, { ok: false, error: "Ingresa tu número de WhatsApp con código de país." });
        }
        if (!confirmedFirstTime) {
          return sendJson(res, 400, {
            ok: false,
            error: "Marca la casilla confirmando que es tu primera vez en Diseña tu Año."
          });
        }

        const result = await mutateDb((db) => {
          const item = db.codes.find((c) => c.code === rawCode);
          if (!item) {
            return {
              abort: true,
              response: { status: 404, body: { ok: false, reason: "not_found", error: "Código de invitación no encontrado." } }
            };
          }
          if (item.status === "REVOCADO") {
            return {
              abort: true,
              response: { status: 409, body: { ok: false, reason: "revoked", error: "Esta invitación fue anulada." } }
            };
          }
          if (item.status === "CANJEADO") {
            return {
              abort: true,
              response: {
                status: 409,
                body: {
                  ok: false,
                  reason: "already_used",
                  error: "Esta invitación ya fue activada anteriormente. Cada código es válido para una sola persona."
                }
              }
            };
          }
          if (isExpired(db.edition.expiresAt) && !item.allowException) {
            return {
              abort: true,
              response: {
                status: 410,
                body: {
                  ok: false,
                  reason: "expired",
                  error: "El plazo para activar esta invitación ya cerró. Escríbele a Marbelis por WhatsApp si necesitas ayuda."
                }
              }
            };
          }

          const normPhone = normalizePhone(guestWhatsapp);
          const duplicateGuest = db.codes.find(
            (c) =>
              c.status === "CANJEADO" &&
              (normalizeEmail(c.guestEmail) === guestEmail ||
                (normPhone && normalizePhone(c.guestWhatsapp) === normPhone))
          );
          if (duplicateGuest && !item.allowException && item.kind !== "direct") {
            return {
              abort: true,
              response: {
                status: 409,
                body: {
                  ok: false,
                  reason: "duplicate_guest",
                  error: "Ya registraste una invitación en esta edición. Cada persona nueva puede activar un único pase."
                }
              }
            };
          }

          item.status = "CANJEADO";
          item.guestName = guestName;
          item.guestEmail = guestEmail;
          item.guestWhatsapp = guestWhatsapp;
          item.confirmedFirstTime = true;
          item.redeemedAt = new Date().toISOString();

          return {
            abort: false,
            response: {
              status: 200,
              body: {
                ok: true,
                code: item.code,
                kind: item.kind || "gift",
                guestName: item.guestName,
                buyerName: item.buyerName,
                edition: {
                  name: db.edition.name,
                  startLabel: db.edition.startLabel,
                  welcomeGroupUrl: db.edition.welcomeGroupUrl || "",
                  whatsappMarbelis: db.edition.whatsappMarbelis || "5491134035203"
                }
              }
            }
          };
        }, `feat: redeem invitation ${rawCode}`);

        return sendJson(res, result.status, result.body);
      }

      if (action === "recover") {
        const rawCode = String(body.code || "").trim().toUpperCase();
        const identity = String(body.identity || "").trim();
        if (!rawCode || !identity) {
          return sendJson(res, 400, {
            ok: false,
            error: "Ingresa el correo o WhatsApp con el que te registraste."
          });
        }
        const { db } = await readDb();
        const item = db.codes.find((c) => c.code === rawCode);
        if (!item || item.status !== "CANJEADO") {
          return sendJson(res, 404, {
            ok: false,
            error: "No encontramos un registro activo para este código."
          });
        }
        const normEmail = normalizeEmail(identity);
        const normPhone = normalizePhone(identity);
        const emailMatch = normEmail && item.guestEmail && normalizeEmail(item.guestEmail) === normEmail;
        const phoneMatch = normPhone.length >= 7 && item.guestWhatsapp && normalizePhone(item.guestWhatsapp) === normPhone;
        if (!emailMatch && !phoneMatch) {
          return sendJson(res, 403, {
            ok: false,
            error: "Ese correo o WhatsApp no coincide con el registro de esta invitación."
          });
        }
        return sendJson(res, 200, {
          ok: true,
          code: item.code,
          kind: item.kind || "gift",
          guestName: item.guestName,
          buyerName: item.buyerName,
          edition: {
            name: db.edition.name,
            startLabel: db.edition.startLabel,
            welcomeGroupUrl: db.edition.welcomeGroupUrl || "",
            whatsappMarbelis: db.edition.whatsappMarbelis || "5491134035203"
          }
        });
      }

      // Admin endpoints below
      if (!checkPin(body.pin)) {
        return sendJson(res, 401, { ok: false, error: "Clave incorrecta." });
      }

      if (action === "admin_dashboard") {
        const { db } = await readDb();
        const totalBuyers = db.buyers.length;
        const totalPasses = db.codes.length;
        const redeemedPasses = db.codes.filter((c) => c.status === "CANJEADO").length;
        const availablePasses = db.codes.filter((c) => c.status === "DISPONIBLE").length;
        const revokedPasses = db.codes.filter((c) => c.status === "REVOCADO").length;

        const buyersWithStats = db.buyers
          .slice()
          .reverse()
          .map((b) => {
            const bCodes = db.codes.filter((c) => c.buyerId === b.id);
            return {
              ...b,
              usedCount: bCodes.filter((c) => c.status === "CANJEADO").length,
              codes: bCodes
            };
          });

        return sendJson(res, 200, {
          ok: true,
          edition: db.edition,
          stats: {
            totalBuyers,
            totalPasses,
            redeemedPasses,
            availablePasses,
            revokedPasses
          },
          buyers: buyersWithStats,
          codes: db.codes.slice().reverse()
        });
      }

      if (action === "create_buyer") {
        const name = String(body.name || "").trim();
        const ticket = String(body.ticket || "general").trim();
        const note = String(body.note || "").trim();
        if (!name) {
          return sendJson(res, 400, { ok: false, error: "Escribe el nombre de quien compró." });
        }
        const isDirect = ticket === "solo_acceso";
        const isVip = ticket === "vip" || ticket === "fundadora_vip";
        const passesCount = isDirect ? 1 : (isVip ? 2 : 1);

        const result = await mutateDb((db) => {
          const buyerId = "B-" + randomCodePart(6);
          const kitToken = crypto.randomBytes(12).toString("hex");
          const now = new Date().toISOString();
          const prefix = normalizePrefix(name);
          const edCode = (db.edition.code || "DYA27").toUpperCase();

          const buyer = {
            id: buyerId,
            name,
            ticket,
            kind: isDirect ? "direct" : "gift",
            passesCount,
            kitToken,
            note,
            createdAt: now
          };
          db.buyers.push(buyer);

          const createdCodes = [];
          for (let i = 0; i < passesCount; i++) {
            const codeObj = createUniqueCode(db, edCode, prefix, buyerId, name, now);
            if (isDirect) codeObj.kind = "direct";
            db.codes.push(codeObj);
            createdCodes.push(codeObj);
          }

          return {
            abort: false,
            response: {
              status: 200,
              body: {
                ok: true,
                buyer,
                codes: createdCodes
              }
            }
          };
        }, `feat: add buyer ${name} (${passesCount} passes)`);

        return sendJson(res, result.status, result.body);
      }

      if (action === "upgrade_buyer") {
        const buyerId = String(body.buyerId || "").trim();
        if (!buyerId) {
          return sendJson(res, 400, { ok: false, error: "Compradora requerida." });
        }

        const result = await mutateDb((db) => {
          const buyer = db.buyers.find((b) => b.id === buyerId);
          if (!buyer) {
            return { abort: true, response: { status: 404, body: { ok: false, error: "Compradora no encontrada." } } };
          }
          if (buyer.ticket === "vip" || buyer.ticket === "fundadora_vip") {
            return { abort: true, response: { status: 409, body: { ok: false, error: "Esta compradora ya tiene Ticket VIP." } } };
          }

          buyer.ticket = buyer.ticket === "fundadora_general" ? "fundadora_vip" : "vip";
          const now = new Date().toISOString();
          const prefix = normalizePrefix(buyer.name);
          const edCode = (db.edition.code || "DYA27").toUpperCase();
          const newCode = createUniqueCode(db, edCode, prefix, buyer.id, buyer.name, now);
          db.codes.push(newCode);
          buyer.passesCount = db.codes.filter((c) => c.buyerId === buyer.id).length;

          return {
            abort: false,
            response: { status: 200, body: { ok: true, buyer, newCode } }
          };
        }, `feat: upgrade buyer ${buyerId} to VIP`);

        return sendJson(res, result.status, result.body);
      }

      if (action === "toggle_code") {
        const code = String(body.code || "").trim().toUpperCase();
        const mode = String(body.mode || "");
        if (!code) {
          return sendJson(res, 400, { ok: false, error: "Código requerido." });
        }

        const result = await mutateDb((db) => {
          const item = db.codes.find((c) => c.code === code);
          if (!item) {
            return { abort: true, response: { status: 404, body: { ok: false, error: "Código no encontrado." } } };
          }
          if (mode === "revoke") {
            item.status = "REVOCADO";
          } else if (mode === "restore") {
            item.status = "DISPONIBLE";
            item.guestName = null;
            item.guestEmail = null;
            item.guestWhatsapp = null;
            item.confirmedFirstTime = false;
            item.redeemedAt = null;
          } else if (mode === "exception") {
            item.allowException = !item.allowException;
          }
          return { abort: false, response: { status: 200, body: { ok: true, item } } };
        }, `chore: toggle ${code} (${mode})`);

        return sendJson(res, result.status, result.body);
      }

      if (action === "update_settings") {
        const result = await mutateDb((db) => {
          if (typeof body.welcomeGroupUrl === "string") {
            db.edition.welcomeGroupUrl = body.welcomeGroupUrl.trim();
          }
          if (typeof body.expiresAt === "string" && body.expiresAt.trim()) {
            db.edition.expiresAt = body.expiresAt.trim();
          }
          if (typeof body.startLabel === "string" && body.startLabel.trim()) {
            db.edition.startLabel = body.startLabel.trim();
          }
          if (typeof body.editionCode === "string" && body.editionCode.trim()) {
            db.edition.code = body.editionCode.trim().toUpperCase();
          }
          if (typeof body.editionName === "string" && body.editionName.trim()) {
            db.edition.name = body.editionName.trim();
          }
          return { abort: false, response: { status: 200, body: { ok: true, edition: db.edition } } };
        }, "chore: update edition settings");

        return sendJson(res, result.status, result.body);
      }

      return sendJson(res, 400, { ok: false, error: "Acción desconocida." });
    }

    return sendJson(res, 405, { ok: false, error: "Método no permitido." });
  } catch (err) {
    return sendJson(res, 500, { ok: false, error: err.message || "Error interno del servidor." });
  }
};
