// Pokemon Fireline — servidor
// Cadastro/login (MySQL), presença no mapa, chat, batalhas e loja.
require("dotenv").config();
const express = require("express");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const bcrypt = require("bcryptjs");
const mysql = require("mysql2/promise");
const { WebSocketServer } = require("ws");
const fs = require("fs");
const { patchSave } = require("./save-patcher");

const PORT = process.env.PORT || 9610;
const app = express();
app.set("trust proxy", 1);
app.disable("x-powered-by");
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (req.secure) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  next();
});
app.use(express.json({ limit: "64kb" }));

// Limite de tentativas por IP (login/cadastro) — anti força bruta e anti spam de contas
const attempts = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  const list = (attempts.get(key) || []).filter((t) => now - t < windowMs);
  list.push(now);
  attempts.set(key, list);
  return list.length <= max;
}
app.use(express.static(path.join(__dirname, "public")));

// ---------- Banco de dados (MySQL) ----------
let pool = null;
let dbReady = false;

async function initDb() {
  try {
    pool = mysql.createPool({
      host: process.env.MYSQL_HOST || "localhost",
      port: Number(process.env.MYSQL_PORT || 3306),
      user: process.env.MYSQL_USER || "fireline",
      password: process.env.MYSQL_PASSWORD || "",
      database: process.env.MYSQL_DATABASE || "pokemon_fireline",
      waitForConnections: true,
      connectionLimit: 10,
    });
    await pool.query("SELECT 1");
    const [cols] = await pool.query(
      "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'role'");
    if (!cols[0].n)
      await pool.query("ALTER TABLE users ADD COLUMN role ENUM('user','admin') NOT NULL DEFAULT 'user'");
    await pool.query(`CREATE TABLE IF NOT EXISTS map_pokemon (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      species VARCHAR(40) NOT NULL, level INT NOT NULL DEFAULT 5,
      map_group INT NOT NULL DEFAULT 3, map_num INT NOT NULL DEFAULT 0,
      x INT NOT NULL DEFAULT 10, y INT NOT NULL DEFAULT 10,
      created_by BIGINT UNSIGNED NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB`);
    await pool.query(`CREATE TABLE IF NOT EXISTS coin_orders (
      id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
      user_id BIGINT UNSIGNED NOT NULL,
      pack VARCHAR(20) NOT NULL,
      amount_brl DECIMAL(10,2) NOT NULL,
      coins INT NOT NULL,
      provider VARCHAR(30) NOT NULL DEFAULT 'mercadopago',
      provider_payment_id VARCHAR(80) NULL,
      status ENUM('pendente','pago','cancelado','expirado') NOT NULL DEFAULT 'pendente',
      credited_at TIMESTAMP NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_coin_orders_user (user_id),
      INDEX idx_coin_orders_payment (provider_payment_id)) ENGINE=InnoDB`);
    // Primeiro usuário cadastrado vira admin (igual ao dono do servidor)
    await pool.query(
      "UPDATE users SET role = 'admin' WHERE id = (SELECT MIN(id) FROM (SELECT id FROM users) t) AND NOT EXISTS (SELECT 1 FROM (SELECT id FROM users WHERE role = 'admin') a)");
    dbReady = true;
    console.log("[Fireline] MySQL conectado.");
  } catch (err) {
    dbReady = false;
    console.warn("[Fireline] MySQL indisponível (" + err.code + "). " +
      "Suba o banco com: docker compose up -d  (ou ajuste o .env)");
  }
}

// ---------- Sessões ----------
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || "").split(";").forEach((part) => {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}

async function userFromRequest(req) {
  const token = parseCookies(req).fireline_session;
  if (!token || !dbReady) return null;
  const [rows] = await pool.query(
    `SELECT u.id, u.username, u.email, u.gender, u.money, u.role
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token = ? AND s.expires_at > NOW()`, [token]);
  return rows[0] || null;
}

async function requireAuth(req, res, next) {
  if (!dbReady) return res.status(503).json({ error: "Banco de dados indisponível. Suba o MySQL." });
  const user = await userFromRequest(req);
  if (!user) return res.status(401).json({ error: "Faça login primeiro." });
  req.user = user;
  next();
}

const STARTERS = {
  Bulbasaur: { hp: 21, attack: 11, defense: 11 },
  Charmander: { hp: 20, attack: 13, defense: 10 },
  Squirtle: { hp: 20, attack: 11, defense: 13 },
};

// ---------- Cadastro e login ----------
app.post("/api/register", async (req, res) => {
  if (!dbReady) return res.status(503).json({ error: "Banco de dados indisponível. Suba o MySQL." });
  if (!rateLimit("register:" + req.ip, 5, 60 * 60 * 1000))
    return res.status(429).json({ error: "Muitos cadastros deste aparelho. Tente de novo em 1 hora." });
  const { username, email, password, gender, starter } = req.body || {};
  if (!/^[A-Za-z0-9_]{3,20}$/.test(String(username || "").trim()))
    return res.status(400).json({ error: "Usuário: 3 a 20 letras, números ou _ (sem espaço)." });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || "").trim()))
    return res.status(400).json({ error: "Email inválido." });
  if (!password || password.length < 8)
    return res.status(400).json({ error: "Senha com no mínimo 8 caracteres." });
  if (!["menino", "menina"].includes(gender))
    return res.status(400).json({ error: "Escolha menino ou menina." });
  const chosen = STARTERS[starter] ? starter : "Charmander";
  try {
    const hash = await bcrypt.hash(password, 10);
    const [[count]] = await pool.query("SELECT COUNT(*) AS n FROM users");
    const role = count.n === 0 ? "admin" : "user"; // primeiro cadastro = dono/admin
    const [result] = await pool.query(
      "INSERT INTO users (username, email, password_hash, gender, role) VALUES (?, ?, ?, ?, ?)",
      [username.trim(), email.trim().toLowerCase(), hash, gender, role]);
    const userId = result.insertId;
    const s = STARTERS[chosen];
    await pool.query(
      "INSERT INTO user_pokemon (user_id, species, level, hp, max_hp, attack, defense) VALUES (?, ?, 5, ?, ?, ?, ?)",
      [userId, chosen, s.hp, s.hp, s.attack, s.defense]);
    await pool.query(
      "INSERT INTO user_items (user_id, item_name, quantity) VALUES (?, 'Poké Bola', 5), (?, 'Poção', 3)",
      [userId, userId]);
    res.json({ ok: true, message: "Conta criada! Faça login." });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY")
      return res.status(409).json({ error: "Usuário ou email já cadastrado." });
    console.error(err);
    res.status(500).json({ error: "Erro ao criar conta." });
  }
});

app.post("/api/login", async (req, res) => {
  if (!dbReady) return res.status(503).json({ error: "Banco de dados indisponível. Suba o MySQL." });
  if (!rateLimit("login:" + req.ip, 10, 15 * 60 * 1000))
    return res.status(429).json({ error: "Muitas tentativas de login. Espere 15 minutos." });
  const { login, password } = req.body || {};
  const [rows] = await pool.query(
    "SELECT * FROM users WHERE username = ? OR email = ?",
    [String(login || "").trim(), String(login || "").trim().toLowerCase()]);
  const user = rows[0];
  if (!user || !(await bcrypt.compare(String(password || ""), user.password_hash)))
    return res.status(401).json({ error: "Usuário ou senha incorretos." });
  const token = crypto.randomBytes(32).toString("hex");
  await pool.query(
    "INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, DATE_ADD(NOW(), INTERVAL 30 DAY))",
    [token, user.id]);
  const secure = req.secure || process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.setHeader("Set-Cookie",
    `fireline_session=${token}; HttpOnly; Path=/; Max-Age=${30 * 24 * 3600}; SameSite=Lax${secure}`);
  res.json({ ok: true, username: user.username, gender: user.gender });
});

app.post("/api/logout", async (req, res) => {
  const token = parseCookies(req).fireline_session;
  if (token && dbReady) await pool.query("DELETE FROM sessions WHERE token = ?", [token]);
  res.setHeader("Set-Cookie", "fireline_session=; HttpOnly; Path=/; Max-Age=0");
  res.json({ ok: true });
});

app.get("/api/me", requireAuth, async (req, res) => {
  const [pokemon] = await pool.query(
    "SELECT * FROM user_pokemon WHERE user_id = ? ORDER BY id", [req.user.id]);
  const [items] = await pool.query(
    "SELECT * FROM user_items WHERE user_id = ? ORDER BY item_name", [req.user.id]);
  res.json({ user: req.user, pokemon, items });
});

// ---------- Loja (outra parte do site: /loja.html) ----------
app.get("/api/shop", requireAuth, async (req, res) => {
  const [rows] = await pool.query(
    `SELECT l.id, l.kind, l.item_name, l.quantity, l.price, l.created_at,
            u.username AS seller, u.id AS seller_id,
            p.species, p.nickname, p.level
       FROM shop_listings l
       JOIN users u ON u.id = l.seller_id
       LEFT JOIN user_pokemon p ON p.id = l.pokemon_id
      WHERE l.status = 'ativa'
      ORDER BY l.created_at DESC`);
  res.json({ listings: rows, me: req.user });
});

app.post("/api/shop/list", requireAuth, async (req, res) => {
  const { kind, itemName, quantity, pokemonId, price } = req.body || {};
  const priceInt = Number(price) | 0;
  if (priceInt <= 0) return res.status(400).json({ error: "Preço inválido." });

  if (kind === "item") {
    const qty = Math.max(1, Number(quantity) | 0);
    const [rows] = await pool.query(
      "SELECT quantity FROM user_items WHERE user_id = ? AND item_name = ?",
      [req.user.id, itemName]);
    if (!rows[0] || rows[0].quantity < qty)
      return res.status(400).json({ error: "Você não tem essa quantidade do item." });
    await pool.query(
      "UPDATE user_items SET quantity = quantity - ? WHERE user_id = ? AND item_name = ?",
      [qty, req.user.id, itemName]);
    await pool.query(
      "INSERT INTO shop_listings (seller_id, kind, item_name, quantity, price) VALUES (?, 'item', ?, ?, ?)",
      [req.user.id, itemName, qty, priceInt]);
    return res.json({ ok: true });
  }

  if (kind === "pokemon") {
    const [rows] = await pool.query(
      "SELECT id FROM user_pokemon WHERE id = ? AND user_id = ?", [pokemonId, req.user.id]);
    if (!rows[0]) return res.status(400).json({ error: "Pokémon não é seu." });
    const [count] = await pool.query(
      "SELECT COUNT(*) AS total FROM user_pokemon WHERE user_id = ?", [req.user.id]);
    if (count[0].total <= 1)
      return res.status(400).json({ error: "Você não pode vender seu único Pokémon." });
    await pool.query(
      "INSERT INTO shop_listings (seller_id, kind, pokemon_id, price) VALUES (?, 'pokemon', ?, ?)",
      [req.user.id, pokemonId, priceInt]);
    return res.json({ ok: true });
  }

  res.status(400).json({ error: "Tipo de anúncio inválido." });
});

app.post("/api/shop/buy/:id", requireAuth, async (req, res) => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query(
      "SELECT * FROM shop_listings WHERE id = ? AND status = 'ativa' FOR UPDATE", [req.params.id]);
    const listing = rows[0];
    if (!listing) throw new Error("Anúncio não está mais disponível.");
    if (listing.seller_id === req.user.id) throw new Error("Você não pode comprar seu próprio anúncio.");
    const [buyer] = await conn.query("SELECT money FROM users WHERE id = ? FOR UPDATE", [req.user.id]);
    if (buyer[0].money < listing.price) throw new Error("Dinheiro insuficiente.");

    await conn.query("UPDATE users SET money = money - ? WHERE id = ?", [listing.price, req.user.id]);
    await conn.query("UPDATE users SET money = money + ? WHERE id = ?", [listing.price, listing.seller_id]);

    if (listing.kind === "item") {
      await conn.query(
        `INSERT INTO user_items (user_id, item_name, quantity) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity)`,
        [req.user.id, listing.item_name, listing.quantity]);
    } else {
      await conn.query("UPDATE user_pokemon SET user_id = ? WHERE id = ?",
        [req.user.id, listing.pokemon_id]);
    }
    await conn.query("UPDATE shop_listings SET status = 'vendida' WHERE id = ?", [listing.id]);
    await conn.commit();
    res.json({ ok: true });
  } catch (err) {
    await conn.rollback();
    res.status(400).json({ error: err.message });
  } finally {
    conn.release();
  }
});

app.post("/api/shop/cancel/:id", requireAuth, async (req, res) => {
  const [rows] = await pool.query(
    "SELECT * FROM shop_listings WHERE id = ? AND seller_id = ? AND status = 'ativa'",
    [req.params.id, req.user.id]);
  const listing = rows[0];
  if (!listing) return res.status(404).json({ error: "Anúncio não encontrado." });
  if (listing.kind === "item") {
    await pool.query(
      `INSERT INTO user_items (user_id, item_name, quantity) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity)`,
      [req.user.id, listing.item_name, listing.quantity]);
  }
  await pool.query("UPDATE shop_listings SET status = 'cancelada' WHERE id = ?", [listing.id]);
  res.json({ ok: true });
});




// ---------- Save inicial: nasce no quarto, sem Prof. Carvalho ----------
// O admin envia UMA vez um save-modelo (criado jogando até o quarto e salvando).
// Cada jogador baixa a cópia com o próprio nome, gênero e rival "Gary".
const SAVE_TEMPLATE = path.join(__dirname, "private", "save-modelo.sav");
app.post("/api/admin/save-template", requireAuth, requireAdmin,
  express.raw({ type: "*/*", limit: "256kb" }), async (req, res) => {
    try {
      patchSave(req.body, { username: "Teste", gender: "menino" }); // valida o modelo
      fs.mkdirSync(path.dirname(SAVE_TEMPLATE), { recursive: true });
      fs.writeFileSync(SAVE_TEMPLATE, req.body);
      res.json({ ok: true, message: "Save-modelo guardado. Jogadores já podem baixar o save inicial." });
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  });
app.get("/api/save-inicial", requireAuth, async (req, res) => {
  if (!fs.existsSync(SAVE_TEMPLATE))
    return res.status(503).json({
      error: "Save inicial ainda não configurado pelo admin (falta o save-modelo).",
    });
  try {
    const save = patchSave(fs.readFileSync(SAVE_TEMPLATE), {
      username: req.user.username, gender: req.user.gender, rivalName: "Gary",
    });
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition",
      `attachment; filename="fireline-${req.user.username}.sav"`);
    res.send(save);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ---------- Moeda do jogo por Pix (Mercado Pago) ----------
// Itens/pokémons da loja já são pagos com a moeda do jogo (₽).
// Aqui o jogador compra ₽ pagando em reais via Pix. Precisa do
// MERCADOPAGO_ACCESS_TOKEN da conta do dono no .env para funcionar de verdade.
const COIN_PACKS = {
  p5:  { brl: 5.00,  coins: 5000,  label: "5.000 ₽" },
  p10: { brl: 10.00, coins: 11000, label: "11.000 ₽" },
  p20: { brl: 20.00, coins: 24000, label: "24.000 ₽" },
  p50: { brl: 50.00, coins: 65000, label: "65.000 ₽" },
};
async function mpRequest(pathname, options = {}) {
  const res = await fetch("https://api.mercadopago.com" + pathname, {
    ...options,
    headers: {
      Authorization: "Bearer " + process.env.MERCADOPAGO_ACCESS_TOKEN,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.message || "Erro no Mercado Pago.");
  return data;
}
async function creditOrder(order) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [[fresh]] = await conn.query(
      "SELECT * FROM coin_orders WHERE id = ? FOR UPDATE", [order.id]);
    if (fresh.status === "pago" && fresh.credited_at) {
      await conn.commit();
      return false;
    }
    await conn.query(
      "UPDATE coin_orders SET status = 'pago', credited_at = NOW() WHERE id = ?", [order.id]);
    await conn.query("UPDATE users SET money = money + ? WHERE id = ?",
      [fresh.coins, fresh.user_id]);
    await conn.commit();
    return true;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

app.get("/api/coins/packs", requireAuth, async (req, res) => {
  res.json({ packs: COIN_PACKS, pixReady: Boolean(process.env.MERCADOPAGO_ACCESS_TOKEN) });
});

app.post("/api/coins/order", requireAuth, async (req, res) => {
  if (!rateLimit("coins:" + req.ip, 10, 60 * 60 * 1000))
    return res.status(429).json({ error: "Muitos pedidos. Espere um pouco." });
  const pack = COIN_PACKS[(req.body || {}).pack];
  if (!pack) return res.status(400).json({ error: "Pacote inválido." });
  if (!process.env.MERCADOPAGO_ACCESS_TOKEN)
    return res.status(503).json({
      error: "Pix ainda não ativado pelo dono do servidor (falta o token do Mercado Pago).",
    });
  const [result] = await pool.query(
    "INSERT INTO coin_orders (user_id, pack, amount_brl, coins) VALUES (?, ?, ?, ?)",
    [req.user.id, req.body.pack, pack.brl, pack.coins]);
  const orderId = result.insertId;
  try {
    const payment = await mpRequest("/v1/payments", {
      method: "POST",
      headers: { "X-Idempotency-Key": "fireline-order-" + orderId },
      body: JSON.stringify({
        transaction_amount: pack.brl,
        description: `Pokemon Fireline — ${pack.label}`,
        payment_method_id: "pix",
        external_reference: String(orderId),
        payer: { email: req.user.email },
      }),
    });
    await pool.query("UPDATE coin_orders SET provider_payment_id = ? WHERE id = ?",
      [String(payment.id), orderId]);
    const tx = payment.point_of_interaction?.transaction_data || {};
    res.json({
      orderId, coins: pack.coins, amountBrl: pack.brl,
      qrCode: tx.qr_code || null,
      qrCodeBase64: tx.qr_code_base64 || null,
      ticketUrl: tx.ticket_url || null,
    });
  } catch (err) {
    await pool.query("UPDATE coin_orders SET status = 'cancelado' WHERE id = ?", [orderId]);
    res.status(502).json({ error: err.message });
  }
});

app.get("/api/coins/order/:id", requireAuth, async (req, res) => {
  const [[order]] = await pool.query(
    "SELECT * FROM coin_orders WHERE id = ? AND user_id = ?", [req.params.id, req.user.id]);
  if (!order) return res.status(404).json({ error: "Pedido não encontrado." });
  if (order.status === "pendente" && order.provider_payment_id &&
      process.env.MERCADOPAGO_ACCESS_TOKEN) {
    try {
      const payment = await mpRequest("/v1/payments/" + order.provider_payment_id);
      if (payment.status === "approved") {
        await creditOrder(order);
        order.status = "pago";
      } else if (["cancelled", "rejected"].includes(payment.status)) {
        await pool.query("UPDATE coin_orders SET status = 'cancelado' WHERE id = ?", [order.id]);
        order.status = "cancelado";
      }
    } catch { /* mantém pendente; tenta de novo na próxima consulta */ }
  }
  const [[user]] = await pool.query("SELECT money FROM users WHERE id = ?", [req.user.id]);
  res.json({ orderId: order.id, status: order.status, coins: order.coins, money: user.money });
});

// Webhook do Mercado Pago: confirma pagamento mesmo com o jogador fora do site
app.post("/api/coins/webhook", async (req, res) => {
  res.json({ ok: true });
  try {
    const paymentId = req.body?.data?.id || req.query["data.id"];
    if (!paymentId || !process.env.MERCADOPAGO_ACCESS_TOKEN || !dbReady) return;
    const payment = await mpRequest("/v1/payments/" + paymentId);
    if (payment.status !== "approved") return;
    const [[order]] = await pool.query(
      "SELECT * FROM coin_orders WHERE provider_payment_id = ?", [String(paymentId)]);
    if (order) await creditOrder(order);
  } catch (err) {
    console.error("[Fireline] webhook Pix:", err.message);
  }
});

// ---------- Administração (igual ao Romwebs: role admin + área UserMaster) ----------
function requireAdmin(req, res, next) {
  if (req.user.role !== "admin")
    return res.status(403).json({ error: "Acesso restrito à administração." });
  next();
}

app.get("/api/admin/stats", requireAuth, requireAdmin, async (req, res) => {
  const [[u]] = await pool.query("SELECT COUNT(*) AS users FROM users");
  const [[pk]] = await pool.query("SELECT COUNT(*) AS pokemon FROM user_pokemon");
  const [[mp]] = await pool.query("SELECT COUNT(*) AS mapPokemon FROM map_pokemon");
  const [[bt]] = await pool.query("SELECT COUNT(*) AS battles FROM battles");
  const [[sh]] = await pool.query("SELECT COUNT(*) AS listings FROM shop_listings WHERE status = 'ativa'");
  res.json({ users: u.users, pokemon: pk.pokemon, mapPokemon: mp.mapPokemon,
             battles: bt.battles, listings: sh.listings, online: online.size });
});

app.get("/api/admin/users", requireAuth, requireAdmin, async (req, res) => {
  const q = "%" + String(req.query.q || "").slice(0, 40) + "%";
  const [rows] = await pool.query(
    `SELECT u.id, u.username, u.email, u.gender, u.money, u.role, u.created_at,
            (SELECT COUNT(*) FROM user_pokemon p WHERE p.user_id = u.id) AS pokemon_count
       FROM users u WHERE u.username LIKE ? OR u.email LIKE ?
      ORDER BY u.id LIMIT 200`, [q, q]);
  res.json({ users: rows });
});

app.patch("/api/admin/users/:id/role", requireAuth, requireAdmin, async (req, res) => {
  const role = req.body && req.body.role;
  if (!["user", "admin"].includes(role))
    return res.status(400).json({ error: "Cargo inválido." });
  if (Number(req.params.id) === req.user.id && role !== "admin")
    return res.status(400).json({ error: "Você não pode remover seu próprio acesso administrativo." });
  const [[admins]] = await pool.query("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'");
  const [[target]] = await pool.query("SELECT role FROM users WHERE id = ?", [req.params.id]);
  if (!target) return res.status(404).json({ error: "Usuário não encontrado." });
  if (target.role === "admin" && role === "user" && admins.n <= 1)
    return res.status(409).json({ error: "Não é possível remover o último administrador." });
  await pool.query("UPDATE users SET role = ? WHERE id = ?", [role, req.params.id]);
  res.json({ ok: true });
});

app.post("/api/admin/users/:id/reset-password", requireAuth, requireAdmin, async (req, res) => {
  const password = String((req.body || {}).password || "");
  if (password.length < 8)
    return res.status(400).json({ error: "Nova senha com no mínimo 8 caracteres." });
  const hash = await bcrypt.hash(password, 10);
  const [r] = await pool.query("UPDATE users SET password_hash = ? WHERE id = ?", [hash, req.params.id]);
  if (!r.affectedRows) return res.status(404).json({ error: "Usuário não encontrado." });
  await pool.query("DELETE FROM sessions WHERE user_id = ?", [req.params.id]);
  res.json({ ok: true });
});

app.delete("/api/admin/users/:id", requireAuth, requireAdmin, async (req, res) => {
  if (Number(req.params.id) === req.user.id)
    return res.status(400).json({ error: "Você não pode excluir sua própria conta de administrador." });
  const [[target]] = await pool.query("SELECT role FROM users WHERE id = ?", [req.params.id]);
  if (!target) return res.status(404).json({ error: "Usuário não encontrado." });
  const [[admins]] = await pool.query("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'");
  if (target.role === "admin" && admins.n <= 1)
    return res.status(409).json({ error: "Não é possível excluir o último administrador." });
  await pool.query("DELETE FROM users WHERE id = ?", [req.params.id]);
  res.json({ ok: true });
});

// Dar pokémon ou item (na quantidade que o admin quiser) e dinheiro
app.post("/api/admin/users/:id/give", requireAuth, requireAdmin, async (req, res) => {
  const { kind, species, itemName, quantity, level, money } = req.body || {};
  const qty = Math.min(999, Math.max(1, Number(quantity) | 0 || 1));
  const [[target]] = await pool.query("SELECT id, username FROM users WHERE id = ?", [req.params.id]);
  if (!target) return res.status(404).json({ error: "Usuário não encontrado." });
  if (kind === "pokemon") {
    const name = String(species || "").trim().slice(0, 40);
    if (!name) return res.status(400).json({ error: "Informe o pokémon." });
    const lv = Math.min(100, Math.max(1, Number(level) | 0 || 5));
    const hp = 15 + lv * 2;
    for (let i = 0; i < qty; i++)
      await pool.query(
        "INSERT INTO user_pokemon (user_id, species, level, hp, max_hp, attack, defense) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [target.id, name, lv, hp, hp, 8 + lv, 8 + lv]);
    return res.json({ ok: true, message: `${qty}x ${name} Nv ${lv} entregue(s) para ${target.username}.` });
  }
  if (kind === "item") {
    const name = String(itemName || "").trim().slice(0, 60);
    if (!name) return res.status(400).json({ error: "Informe o item." });
    await pool.query(
      `INSERT INTO user_items (user_id, item_name, quantity) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE quantity = quantity + VALUES(quantity)`,
      [target.id, name, qty]);
    return res.json({ ok: true, message: `${qty}x ${name} entregue(s) para ${target.username}.` });
  }
  if (kind === "money") {
    const amount = Number(money) | 0;
    if (!amount) return res.status(400).json({ error: "Informe o valor." });
    await pool.query("UPDATE users SET money = GREATEST(0, money + ?) WHERE id = ?", [amount, target.id]);
    return res.json({ ok: true, message: `₽${amount} para ${target.username}.` });
  }
  res.status(400).json({ error: "Tipo inválido." });
});

// Pokémons selvagens no mapa (admin coloca, jogador clica pra tentar capturar)
app.get("/api/map-pokemon", requireAuth, async (req, res) => {
  const [rows] = await pool.query(
    "SELECT id, species, level, map_group AS mapGroup, map_num AS mapNum, x, y FROM map_pokemon ORDER BY id DESC LIMIT 200");
  res.json({ pokemon: rows });
});
app.post("/api/admin/map-pokemon", requireAuth, requireAdmin, async (req, res) => {
  const { species, level, mapGroup, mapNum, x, y, quantity } = req.body || {};
  const name = String(species || "").trim().slice(0, 40);
  if (!name) return res.status(400).json({ error: "Informe o pokémon." });
  const qty = Math.min(50, Math.max(1, Number(quantity) | 0 || 1));
  const lv = Math.min(100, Math.max(1, Number(level) | 0 || 5));
  for (let i = 0; i < qty; i++)
    await pool.query(
      "INSERT INTO map_pokemon (species, level, map_group, map_num, x, y, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [name, lv, Number(mapGroup) | 0, Number(mapNum) | 0,
       (Number(x) | 0) + i, Number(y) | 0, req.user.id]);
  broadcastMapPokemon();
  res.json({ ok: true, message: `${qty}x ${name} Nv ${lv} colocado(s) no mapa.` });
});
app.delete("/api/admin/map-pokemon/:id", requireAuth, requireAdmin, async (req, res) => {
  await pool.query("DELETE FROM map_pokemon WHERE id = ?", [req.params.id]);
  broadcastMapPokemon();
  res.json({ ok: true });
});

// ---------- Tempo real: presença no mapa, chat e batalhas ----------
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 16 * 1024 });
const online = new Map(); // userId -> { ws, player }
const battles = new Map(); // battleId -> estado
let nextBattleId = 1;

function broadcast(obj) {
  const msg = JSON.stringify(obj);
  for (const { ws } of online.values()) if (ws.readyState === 1) ws.send(msg);
}

async function broadcastMapPokemon() {
  if (!dbReady) return;
  const [rows] = await pool.query(
    "SELECT id, species, level, map_group AS mapGroup, map_num AS mapNum, x, y FROM map_pokemon ORDER BY id DESC LIMIT 200");
  broadcast({ type: "map_pokemon", pokemon: rows });
}
function broadcastPlayers() {
  broadcast({ type: "players", players: [...online.values()].map((o) => o.player) });
}

function sendTo(userId, obj) {
  const entry = online.get(userId);
  if (entry && entry.ws.readyState === 1) entry.ws.send(JSON.stringify(obj));
}

async function partyOf(userId) {
  const [rows] = await pool.query(
    "SELECT id, species, nickname, level, hp, max_hp, attack, defense FROM user_pokemon WHERE user_id = ? ORDER BY id",
    [userId]);
  return rows;
}

wss.on("connection", async (ws, req) => {
  const user = dbReady ? await userFromRequest(req) : null;
  if (!user) { ws.close(4001, "login necessário"); return; }

  const player = {
    id: user.id, name: user.username, gender: user.gender,
    mapGroup: -1, mapNum: -1, x: 0, y: 0, dir: "down",
  };
  online.set(user.id, { ws, player });
  ws.send(JSON.stringify({ type: "welcome", me: player }));
  broadcastMapPokemon();
  broadcast({ type: "chat", from: "Servidor", message: `${user.username} entrou no jogo.` });
  broadcastPlayers();

  let lastChat = 0, lastPos = 0;
  ws.on("message", async (data) => {
    let msg;
    try { msg = JSON.parse(data.toString()); } catch { return; }

    if (msg.type === "pos") {
      if (Date.now() - lastPos < 100) return;
      lastPos = Date.now();
      player.mapGroup = Number(msg.mapGroup) | 0;
      player.mapNum = Number(msg.mapNum) | 0;
      player.x = Number(msg.x) | 0;
      player.y = Number(msg.y) | 0;
      player.dir = ["up", "down", "left", "right"].includes(msg.dir) ? msg.dir : "down";
      broadcastPlayers();
    }

    if (msg.type === "chat") {
      if (Date.now() - lastChat < 800) return;
      lastChat = Date.now();
      const text = String(msg.message || "").slice(0, 500).trim();
      if (!text) return;
      await pool.query("INSERT INTO chat_messages (user_id, message) VALUES (?, ?)", [user.id, text]);
      broadcast({ type: "chat", from: user.username, gender: user.gender, message: text });
    }

    if (msg.type === "catch") {
      const [[wild]] = await pool.query("SELECT * FROM map_pokemon WHERE id = ?", [Number(msg.id)]);
      if (!wild) return;
      const near = player.mapGroup === wild.map_group && player.mapNum === wild.map_num &&
        Math.abs(player.x - wild.x) <= 3 && Math.abs(player.y - wild.y) <= 3;
      if (!near) {
        ws.send(JSON.stringify({ type: "chat", from: "Servidor", message: "Chegue mais perto pra capturar!" }));
        return;
      }
      if (Math.random() < 0.65) {
        const hp = 15 + wild.level * 2;
        await pool.query(
          "INSERT INTO user_pokemon (user_id, species, level, hp, max_hp, attack, defense) VALUES (?, ?, ?, ?, ?, ?, ?)",
          [user.id, wild.species, wild.level, hp, hp, 8 + wild.level, 8 + wild.level]);
        await pool.query("DELETE FROM map_pokemon WHERE id = ?", [wild.id]);
        broadcast({ type: "chat", from: "Servidor", message: `${user.username} capturou um ${wild.species} Nv ${wild.level}!` });
        broadcastMapPokemon();
      } else {
        ws.send(JSON.stringify({ type: "chat", from: "Servidor", message: `O ${wild.species} escapou da Poké Bola!` }));
      }
    }

    // Desafio de batalha: A chama B; B aceita e abre a cena pros dois.
    if (msg.type === "battle_challenge") {
      const targetId = Number(msg.targetId);
      if (!online.has(targetId) || targetId === user.id) return;
      sendTo(targetId, { type: "battle_invite", fromId: user.id, fromName: user.username });
    }

    if (msg.type === "battle_accept") {
      const challengerId = Number(msg.fromId);
      const challenger = online.get(challengerId);
      if (!challenger) return;
      const [partyA, partyB] = await Promise.all([partyOf(challengerId), partyOf(user.id)]);
      if (!partyA.length || !partyB.length) return;
      const battleId = String(nextBattleId++);
      const state = {
        id: battleId,
        players: [
          { id: challengerId, name: challenger.player.name, gender: challenger.player.gender, pokemon: { ...partyA[0] } },
          { id: user.id, name: user.username, gender: user.gender, pokemon: { ...partyB[0] } },
        ],
        turn: challengerId,
      };
      battles.set(battleId, state);
      await pool.query("INSERT INTO battles (player1_id, player2_id) VALUES (?, ?)", [challengerId, user.id]);
      for (const p of state.players) sendTo(p.id, { type: "battle_start", battle: state });
    }

    if (msg.type === "battle_decline") {
      sendTo(Number(msg.fromId), { type: "battle_declined", fromName: user.username });
    }

    if (msg.type === "battle_move") {
      const state = battles.get(String(msg.battleId));
      if (!state || state.turn !== user.id) return;
      const me = state.players.find((p) => p.id === user.id);
      const foe = state.players.find((p) => p.id !== user.id);
      const move = ["ataque", "ataque_forte", "curar"].includes(msg.move) ? msg.move : "ataque";
      let log = "";
      if (move === "curar") {
        const heal = Math.min(10, me.pokemon.max_hp - me.pokemon.hp);
        me.pokemon.hp += heal;
        log = `${me.name} usou Poção e curou ${heal} de HP.`;
      } else {
        const power = move === "ataque_forte" ? 1.6 : 1.0;
        const hitChance = move === "ataque_forte" ? 0.75 : 0.95;
        if (Math.random() > hitChance) {
          log = `${me.pokemon.species} errou o ataque!`;
        } else {
          const dmg = Math.max(1, Math.round(
            (me.pokemon.attack * power) - foe.pokemon.defense * 0.4 + Math.random() * 4));
          foe.pokemon.hp = Math.max(0, foe.pokemon.hp - dmg);
          log = `${me.pokemon.species} causou ${dmg} de dano em ${foe.pokemon.species}!`;
        }
      }
      if (foe.pokemon.hp <= 0) {
        log += ` ${foe.pokemon.species} desmaiou. ${me.name} venceu!`;
        for (const p of state.players)
          sendTo(p.id, { type: "battle_end", battle: state, winnerId: me.id, log });
        await pool.query(
          "UPDATE battles SET winner_id = ?, finished_at = NOW() WHERE player1_id IN (?, ?) AND player2_id IN (?, ?) AND finished_at IS NULL ORDER BY id DESC LIMIT 1",
          [me.id, state.players[0].id, state.players[1].id, state.players[0].id, state.players[1].id]);
        const pairKey = [state.players[0].id, state.players[1].id].sort().join(":");
        if (rateLimit("prize:" + pairKey, 1, 60 * 60 * 1000))
          await pool.query("UPDATE users SET money = money + 500 WHERE id = ?", [me.id]);
        battles.delete(state.id);
      } else {
        state.turn = foe.id;
        for (const p of state.players)
          sendTo(p.id, { type: "battle_update", battle: state, log });
      }
    }
  });

  ws.on("close", () => {
    online.delete(user.id);
    broadcast({ type: "chat", from: "Servidor", message: `${user.username} saiu do jogo.` });
    broadcastPlayers();
  });
});

initDb().then(() => {
  server.listen(PORT, () => {
    console.log(`[Fireline] Servidor em http://localhost:${PORT}`);
  });
});
